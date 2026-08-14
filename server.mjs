#!/usr/bin/env node
// ig-signal — MCP server giving an agent Instagram research with no API key and no scraper bill.
//
// WHY THIS EXISTS. Every agent framework that wants Instagram data reaches for a paid
// scraping actor. Instagram's own web client fetches the same data from an endpoint that
// needs no token: /api/v1/users/web_profile_info/ with the public web app-id. It returns the
// profile plus the last 12 posts WITH like and comment counts.
//
// WHY AN MCP SERVER AND NOT A HOSTED API. Instagram blocks datacenter ranges. A version of
// this on Vercel or Lambda 401s on the first call from the first cold IP. Running inside the
// agent, on the user's own residential connection, is not a limitation of this design — it
// is the entire reason the design works.
//
// THE REAL ENGINEERING PROBLEM IS THE RATE LIMIT, not the fetch. Measured 2026-08-14: after
// roughly 80 profile fetches from one IP the endpoint starts answering every request, for
// every username, with HTTP 401 and {"message":"Please wait a few minutes before you try
// again.","require_login":true}. It is per-IP and it is temporary. A naive client reads 401
// as "private account" or "banned" and either lies to the agent or gives up. So this server
// does three things instead: it spaces requests, it caches every success to disk so a repeat
// question costs nothing, and when it is throttled it says exactly that and how long to wait
// — an honest "ask me in 6 minutes" is worth more to an agent than a confident wrong answer.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';

const execFileP = promisify(execFile);
const CACHE_DIR = process.env.IG_SIGNAL_CACHE || join(homedir(), '.ig-signal-cache');
mkdirSync(CACHE_DIR, { recursive: true });

const CACHE_TTL_MS = Number(process.env.IG_SIGNAL_TTL_MIN || 180) * 60_000;
const MIN_GAP_MS = Number(process.env.IG_SIGNAL_GAP_MS || 1500);
const APP_ID = '936619743392459';

let lastFetch = 0;
let throttledUntil = 0;
let throttleStrikes = 0;

// MEASURED 2026-08-14, and the reason this is not a flat 6 minutes: after a bulk crawl from
// this IP the last successful fetch was 14:07:27Z and the endpoint was still answering 401
// at 15:57Z — at least 110 minutes, not the "few minutes" Instagram's own message claims.
// Retrying on a fixed short timer during a cooldown that long is just re-tripping it, so
// each consecutive throttle doubles the wait: 6m, 12m, 24m, 48m, capped at 2h. Any success
// resets the ladder.
const BACKOFF_MS = [6, 12, 24, 48, 120].map((m) => m * 60_000);
const backoffFor = (strikes) => BACKOFF_MS[Math.min(strikes, BACKOFF_MS.length - 1)];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cachePath = (u) => join(CACHE_DIR, `${u.toLowerCase().replace(/[^a-z0-9._-]/g, '_')}.json`);

function readCache(username, maxAgeMs = CACHE_TTL_MS) {
  try {
    const c = JSON.parse(readFileSync(cachePath(username), 'utf8'));
    if (Date.now() - c.at > maxAgeMs) return null;
    return c;
  } catch { return null; }
}

/**
 * Fetch a profile. Returns {user} | {throttled, retryAfterSec, stale?} | {notFound} | {error}.
 * Uses curl rather than fetch(): measured on Windows, Node's client gets 401'd by this
 * endpoint noticeably more often than curl with the same headers.
 */
async function fetchProfile(username, { allowStale = true } = {}) {
  const fresh = readCache(username);
  if (fresh) return { user: fresh.user, cached: true, cachedAt: fresh.at };

  if (Date.now() < throttledUntil) {
    const stale = allowStale ? readCache(username, Infinity) : null;
    return { throttled: true, retryAfterSec: Math.ceil((throttledUntil - Date.now()) / 1000),
             ...(stale ? { user: stale.user, stale: true, cachedAt: stale.at } : {}) };
  }

  const gap = MIN_GAP_MS - (Date.now() - lastFetch);
  if (gap > 0) await sleep(gap);
  lastFetch = Date.now();

  let body;
  try {
    const { stdout } = await execFileP('curl', ['-s', '-m', '25',
      '-H', `x-ig-app-id: ${APP_ID}`,
      '-H', 'Accept: */*',
      '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
    ], { maxBuffer: 32 * 1024 * 1024 });
    body = stdout;
  } catch (e) { return { error: `fetch failed: ${String(e.message || e).slice(0, 200)}` }; }

  let j; try { j = JSON.parse(body); } catch { return { error: 'instagram returned a non-JSON body' }; }

  // The throttle answers for EVERY username, so treat it as a global cooldown rather than a
  // fact about this account. Calling it "not found" would be the confident wrong answer.
  if (j?.require_login || /wait a few minutes/i.test(j?.message || '')) {
    const wait = backoffFor(throttleStrikes++);
    throttledUntil = Date.now() + wait;
    const stale = allowStale ? readCache(username, Infinity) : null;
    return { throttled: true, retryAfterSec: Math.ceil(wait / 1000),
             ...(stale ? { user: stale.user, stale: true, cachedAt: stale.at } : {}) };
  }
  const user = j?.data?.user;
  if (!user) return { notFound: true };

  throttleStrikes = 0;   // a success means the cooldown is genuinely over

  try { writeFileSync(cachePath(username), JSON.stringify({ at: Date.now(), user })); } catch {}
  return { user };
}

const postsOf = (user) => (user.edge_owner_to_timeline_media?.edges || []).map(({ node: n = {} }) => ({
  url: `https://www.instagram.com/p/${n.shortcode}/`,
  shortcode: n.shortcode,
  likes: n.edge_media_preview_like?.count ?? 0,
  comments: n.edge_media_to_comment?.count ?? 0,
  views: n.video_view_count ?? null,
  is_video: !!n.is_video,
  posted: n.taken_at_timestamp ? new Date(n.taken_at_timestamp * 1000).toISOString().slice(0, 10) : null,
  caption: (n.edge_media_to_caption?.edges?.[0]?.node?.text || '').replace(/\s+/g, ' ').slice(0, 300),
}));

const summarize = (user) => ({
  username: user.username,
  full_name: user.full_name,
  followers: user.edge_followed_by?.count ?? null,
  following: user.edge_follow?.count ?? null,
  posts_total: user.edge_owner_to_timeline_media?.count ?? null,
  is_verified: !!user.is_verified,
  is_private: !!user.is_private,
  category: user.category_name || null,
  biography: user.biography || '',
  external_url: user.external_url || null,
});

// ---- tools -------------------------------------------------------------------
const TOOLS = [
  { name: 'ig_profile',
    description: 'Public Instagram profile stats for a username: followers, following, post count, bio, verified, category. No API key needed.',
    inputSchema: { type: 'object', properties: { username: { type: 'string', description: 'handle without the @' } }, required: ['username'] } },
  { name: 'ig_recent_posts',
    description: 'The last ~12 public posts for a username with like counts, comment counts and video views. No API key needed.',
    inputSchema: { type: 'object', properties: { username: { type: 'string' }, min_likes: { type: 'number', description: 'only return posts at or above this like count' } }, required: ['username'] } },
  { name: 'ig_outperformers',
    description: "Posts that beat the account's own size — likes divided by follower count, highest first. This is the signal you actually want when researching what made something spread, because raw like counts just re-rank everyone by audience size.",
    inputSchema: { type: 'object', properties: { username: { type: 'string' }, min_ratio: { type: 'number', description: 'minimum likes/followers, default 1' } }, required: ['username'] } },
  { name: 'ig_compare',
    description: 'Compare several accounts side by side: followers, median likes, best post and its likes-to-follower ratio. Useful for sizing up a niche or a competitor set.',
    inputSchema: { type: 'object', properties: { usernames: { type: 'array', items: { type: 'string' }, description: '2-10 handles' } }, required: ['usernames'] } },
];

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

// Every tool funnels its non-answers through here, so an agent gets one consistent, literal
// story about why there is no data rather than four different shapes of silence.
function problem(r, username) {
  if (r.throttled && !r.user) return { error: 'rate_limited', message: `Instagram is rate-limiting this IP — it answers every username with 401, and measured 2026-08-14 the cooldown ran over 110 minutes despite the "few minutes" in Instagram's own message. Retry in about ${r.retryAfterSec}s, and do not poll faster than that; polling appears to extend it. This is temporary and per-IP; it is not a fact about @${username}.`, retry_after_seconds: r.retryAfterSec };
  if (r.notFound) return { error: 'not_found', message: `No public profile for @${username}. It may not exist, or it may have been renamed.` };
  if (r.error) return { error: 'fetch_failed', message: r.error };
  return null;
}
const staleNote = (r) => (r.stale ? { note: `Instagram is currently rate-limiting; these figures are from cache at ${new Date(r.cachedAt).toISOString()} and may be out of date.` } : r.cached ? { cached_at: new Date(r.cachedAt).toISOString() } : {});

async function callTool(name, args = {}) {
  if (name === 'ig_compare') {
    const list = (args.usernames || []).slice(0, 10);
    if (list.length < 1) return { error: 'bad_input', message: 'usernames must contain at least one handle' };
    const rows = [];
    for (const u of list) {
      const r = await fetchProfile(u);
      const p = problem(r, u);
      if (p) { rows.push({ username: u, ...p }); continue; }
      const posts = postsOf(r.user);
      const s = summarize(r.user);
      const best = posts.slice().sort((a, b) => b.likes - a.likes)[0] || null;
      rows.push({ username: s.username, followers: s.followers,
        median_likes: median(posts.map((x) => x.likes)),
        best_post: best ? { url: best.url, likes: best.likes, ratio: Number((best.likes / (s.followers || 1)).toFixed(2)) } : null,
        ...staleNote(r) });
    }
    // Every row failing has to surface as a tool-level error. Returning {accounts:[...]} with
    // isError false while each entry inside says rate_limited reads as success to any agent
    // branching on isError — caught doing exactly that on a live throttled run 2026-08-14.
    const dead = rows.filter((x) => x.error);
    if (dead.length === rows.length && rows.length) {
      const limited = dead.filter((x) => x.error === 'rate_limited');
      return { error: limited.length ? 'rate_limited' : 'fetch_failed',
               message: `No account could be fetched. ${dead[0].message}`,
               ...(limited.length ? { retry_after_seconds: limited[0].retry_after_seconds } : {}),
               accounts: rows };
    }
    return { accounts: rows, ...(dead.length ? { partial: true, failed: dead.length } : {}) };
  }

  const username = String(args.username || '').replace(/^@/, '').trim();
  if (!username) return { error: 'bad_input', message: 'username is required' };
  const r = await fetchProfile(username);
  const p = problem(r, username);
  if (p) return p;

  const s = summarize(r.user);
  const posts = postsOf(r.user);

  if (name === 'ig_profile') return { ...s, ...staleNote(r) };
  if (name === 'ig_recent_posts') {
    const min = Number(args.min_likes) || 0;
    return { username: s.username, followers: s.followers, posts: posts.filter((x) => x.likes >= min), ...staleNote(r) };
  }
  if (name === 'ig_outperformers') {
    const minRatio = args.min_ratio == null ? 1 : Number(args.min_ratio);
    const out = posts.map((x) => ({ ...x, ratio: Number((x.likes / (s.followers || 1)).toFixed(2)) }))
      .filter((x) => x.ratio >= minRatio).sort((a, b) => b.ratio - a.ratio);
    return { username: s.username, followers: s.followers, min_ratio: minRatio,
      outperformers: out,
      note: out.length ? undefined : `None of the last ${posts.length} posts reached ${minRatio}x @${s.username}'s follower count.`,
      ...staleNote(r) };
  }
  return { error: 'unknown_tool', message: name };
}

// ---- MCP stdio transport (JSON-RPC 2.0, newline-delimited) --------------------
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize')
    return ok(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} },
                    serverInfo: { name: 'ig-signal', version: '0.1.0' } });
  if (method === 'tools/list') return ok(id, { tools: TOOLS });
  if (method === 'tools/call') {
    try {
      const out = await callTool(params?.name, params?.arguments || {});
      // isError marks the throttle/not-found cases so the agent can branch on them instead
      // of having to parse prose out of a success payload.
      return ok(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], isError: !!out.error });
    } catch (e) {
      return ok(id, { content: [{ type: 'text', text: JSON.stringify({ error: 'server_error', message: String(e.message || e) }) }], isError: true });
    }
  }
  if (id != null) ok(id, {});   // notifications need no reply
}

let buf = '';
process.stdin.setEncoding('utf8');
// The drain loop is SYNCHRONOUS on purpose. It used to be an async handler that awaited
// callTool() mid-loop, so a second 'data' event could re-enter and mutate `buf` between the
// slice and the resume — silently dropping whichever request was in flight. That bites
// hardest here, because ig_compare holds the await for seconds per account while a client
// keeps sending. Consume the buffer with no await in the loop, then dispatch; responses
// carry their id, so JSON-RPC permits them to return out of order.
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

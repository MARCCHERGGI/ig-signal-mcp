# ig-signal-mcp

Instagram research for AI agents. No API key, no scraping bill, no signup.

Four tools over MCP: profile stats, recent posts with like counts, **outperformer detection**, and multi-account comparison.

```json
{
  "mcpServers": {
    "ig-signal": { "command": "npx", "args": ["-y", "ig-signal-mcp"] }
  }
}
```

Or clone and point at `server.mjs`. Zero dependencies — Node 18+ and `curl`, both of which you already have.

## Why this exists

Every agent framework that wants Instagram data reaches for a paid scraping actor. Instagram's own web client gets the same data from an endpoint that takes no token: it returns the profile plus the last ~12 posts **with like and comment counts**.

This wraps that endpoint honestly, and handles the one thing that actually makes it hard.

## The interesting tool: `ig_outperformers`

Raw like counts are close to useless for research, because they just re-rank every account by audience size. A 50k-like post from a 12M-follower account is not a signal; it is arithmetic.

`ig_outperformers` divides likes by follower count and sorts by that. It surfaces the posts that beat their own account — the ones where something about the post, not the audience, did the work.

```
ig_outperformers(username: "someone", min_ratio: 1)
→ posts where likes ≥ followers, highest ratio first
```

That is the question you were actually asking.

## Tools

| tool | what you get |
|---|---|
| `ig_profile` | followers, following, post count, bio, category, verified, external url |
| `ig_recent_posts` | last ~12 posts: likes, comments, views, caption, date. Optional `min_likes` |
| `ig_outperformers` | posts sorted by likes ÷ followers. Optional `min_ratio` (default 1) |
| `ig_compare` | 2–10 accounts side by side: followers, median likes, best post + ratio |

Public accounts only. Private profiles return stats but no posts, because Instagram does not serve them.

## The rate limit, stated plainly

After roughly 80 profile fetches from one IP, Instagram starts answering **every** request, for **every** username, with HTTP 401 and `{"message":"Please wait a few minutes before you try again.","require_login":true}`.

It is per-IP and it is temporary, but **the "few minutes" in that message is wrong by more than an order of magnitude.**

Measured 2026-08-14, from this repo's own IP:

| | |
|---|---|
| last successful fetch | `14:07:27Z` |
| still returning 401 | `15:57Z` |
| still returning 401 | `17:30Z` |
| **cooldown observed** | **≥ 3h 23m, and still running when I stopped measuring** |

Verified with plain `curl` and no server in the path, so this is Instagram's behaviour and not a client artifact. Two earlier figures in this README — "a few minutes", then "over 10 minutes" — were each just the point at which I stopped watching. This one is a **lower bound too**: the cooldown had not ended when I stopped polling, deliberately, because polling appears to extend it.

The trigger was roughly 80 profile fetches at ~1s spacing. Treat that as the ceiling, not a target.

The server **escalates its own backoff** on each consecutive throttle — 6m, 12m, 24m, 48m, capped at 2h — and resets the ladder the moment a fetch succeeds. It never retries while throttled; it hands the throttle straight back to your agent and leaves the endpoint alone.

**Plan for this.** A workload needing hundreds of profiles does not fit in one IP-day, and no amount of retry logic changes that. Space your crawls, cache aggressively (this server does, 3h by default), and treat a throttle as a scheduling problem rather than an error to retry through.

This matters because a naive client reads that 401 as "private account" or "no such user" and hands your agent a confident wrong answer. This server does not:

- **Spaces requests** — 1.5s minimum gap by default.
- **Caches every success to disk** (`~/.ig-signal-cache`, 3h TTL), so repeat questions cost nothing and don't count against the limit.
- **Names the throttle** when it hits, with a retry-after, and returns `isError: true` so your agent can branch on it.
- **Falls back to stale cache** while throttled, clearly labelled with the timestamp, rather than pretending it has nothing.

An honest "ask me again in 6 minutes" is worth more to an agent than a fabricated answer.

## Why it's an MCP server and not a hosted API

Instagram blocks datacenter ranges. A hosted version of this on Vercel or Lambda 401s on the first call from a cold cloud IP.

Running inside the agent, on the user's own connection, isn't a limitation of the design — it's the reason the design works at all.

## Config

| env | default | |
|---|---|---|
| `IG_SIGNAL_CACHE` | `~/.ig-signal-cache` | cache directory |
| `IG_SIGNAL_TTL_MIN` | `180` | cache lifetime, minutes |
| `IG_SIGNAL_GAP_MS` | `1500` | minimum gap between live fetches |

Raise the gap and the TTL if you're doing bulk work. The limit is generous if you're polite to it.

## Scope

Reads public data that Instagram serves to any logged-out browser. It does not log in, does not post, does not touch DMs, and holds no credentials. If you need private data or heavy bulk throughput, you want a paid provider — that is a different tool, and this one won't pretend otherwise.

MIT.

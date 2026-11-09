# Server load report: before and after the speed and scalability work

Measured 2026-11-09 on the development machine. "Old" is `main` at `1faedd5` (before the
speed and scalability work); "new" is `perf/speed-and-data` at `fdb42b9`. Both were run as
the same kind of container, one after the other, against the same databases and the same live
BTCUSDT feed. Raw results: [`loadtest/2026-11-09.jsonl`](loadtest/2026-11-09.jsonl). To run
it again: `backend/scripts/loadtest.sh` (see "How it was measured").

## Summary

| What | Old | New | Change |
|---|---:|---:|---|
| **One API process, 10 terminals:** CPU | 87% of a core | 13% | 6.7× less |
| ClickHouse queries/s (10 terminals) | 57 | 2.3 | 25× fewer |
| Rows read from ClickHouse per minute (10 terminals) | 128 M | 23 M | 5.6× fewer |
| Full chart load, median (10 terminals) | 23.0 s | 0.53 s | 43× faster |
| Live trade delay added by the server, p95 (10 terminals) | 2,316 ms | 108 ms | 21× lower |
| **50 terminals** | collapsed: 135 failed requests, responses 43–90 s, trades 2 s late (p50) | 28% CPU, 0 errors, full load 0.36 s, trades 94 ms (p50) | old unusable, new comfortable |
| **500 live connections:** delivered | 6,446 msg/s (ceiling, some sockets got nothing) | 8,076 msg/s, every socket served | old saturated |
| Delay added, p50 / p95 (500 connections) | 3,009 / 7,633 ms | 122 / 333 ms | 23–25× lower |
| Redis connections per live user | 1 | 0 (one per process) | — |
| CPU per 1,000 messages/s | 10.7–16.8% of a core | 3.8–5.2% | about 3× less |
| **Per open terminal (browser, measured in Chrome):** API requests per minute | 89 | 10.7 | 8× fewer |
| Data per minute (compressed) | 803 KB | 83 KB | 9.7× less |
| Frame time p95 / p99 | 32.8 / 83 ms | 17.6 / 17.7 ms | smooth 59 fps |

In one line: a single API process now serves **50 terminals at a quarter of one CPU core with
sub-second responses**. The old one was already slow at 10 terminals (multi-second responses)
and fell over at 50.

## How it was measured

- **Targets.** For each version, a read-only API container (`INGEST_ENABLED=false`: it records
  nothing and evaluates no alerts) was started on the compose network from that version's
  image. One process, no gateway in front, so only the code differs. The live recorder kept
  running untouched and fed both through Redis.
- **Load.** `backend/scripts/loadtest.py` simulates users. Each opens the live WebSocket and,
  except in the sockets-only runs, makes the HTTP requests its terminal version really makes,
  on that version's own timers:
  - *old terminal:* every 2 s the newest 2 candles, the heatmap, signals and big trades; every
    60 s the whole 100-bar window (footprint, heatmap, signals, big trades, gaps). A request
    group is skipped while the previous one is still pending, as in the browser.
  - *new terminal:* the forming candle comes from the stream; the live snapshot every 30 s,
    signals and big trades every 10 s, the whole window every 60 s.
  All users ask for the same view (BTCUSDT, 5m, $10 rows, 100 bars), connect over 5 s, and
  the load lasts 60 s after a 15 s warm-up.
- **Server delay.** Each generator process also subscribes to the trades channel in Redis
  directly. For every trade, the time from "reached Redis" to "delivered by the socket" is
  what the API adds. Binance's own delay swings with market activity and is not part of it.
- **Server cost.** CPU and memory come from `docker stats` on the target container. ClickHouse
  work comes from ClickHouse's own query log, filtered to the target container's IP: number of
  SELECTs, their total time, bytes and rows read. Redis connections come from `INFO clients`.
- **Validity check.** Users are spread over several generator processes (20 each), and each
  process measures its own event-loop lag. A lagging generator would make delays unreliable.
  It stayed at p99 20–92 ms everywhere except the 500-socket runs (116 and 158 ms; see limits).
- **Recording was not disturbed by the tests.** One stall happened at 07:12:50–07:13:37,
  during a market burst (5,426 BTC trades in a minute against about 1,300 normally). The trade
  stream reconnected and all missing trades were re-fetched by ID within 13 s; order-book
  snapshots continued through those minutes. It was right as an old-build smoke test was
  finishing, so a link cannot be fully ruled out, but the recorder was not CPU-starved (the
  machine has 10 cores).

## Results

### 1. Live connections only (no HTTP)

| Connections | Old: CPU | New: CPU | Old: msg/s delivered | New: msg/s | Old: delay p50 / p95 / p99 | New: delay p50 / p95 / p99 | Old: Redis connections | New |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 50 | 48% | 12% | 2,869 | 2,404 | 36 / 1,379 / 2,352 ms | 83 / 117 / 211 ms | +50 | 0 |
| 200 | 71% | 29% | 6,646 | 7,614 | 1,055 / 4,868 / 6,143 ms | 99 / 177 / 797 ms | +200 | 0 |
| 500 | 70% | 39% | 6,446 | 8,076 | 3,009 / 7,633 / 9,615 ms | 122 / 333 / 675 ms | +138 of 500 | 0 |

- **Old:** sends every message the moment it arrives, so with few users its median is low
  (36 ms). But each socket has its own Redis connection, polled every 20 ms, and every
  message is its own WebSocket frame (57 frames per socket per second at 50 users). The
  process tops out at about 6,500 messages/s: 200 and 500 connections got the same total. At
  500 connections some sockets received no trades at all, and only 138 managed to subscribe.
- **New:** one Redis subscription per process fans out to all sockets. Messages are batched
  into one frame per 100 ms (4–6 frames per socket per second, so the median is about 80–120 ms
  by design). Book snapshots are conflated to the newest, and trades are trimmed to the six
  fields the terminal uses before fan-out. Still at 39% CPU with 500 connections.

### 2. Real terminals (each version's own polling on its own server)

| Terminals | Old: CPU | New: CPU | Old: ClickHouse q/s | New | Old: rows read/min | New | Old: full load p50 / p95 | New | Old: trade delay p95 | New | Old: errors | New |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 87% | 13% | 57 | 2.3 | 128 M | 23 M | 23.0 / 31.9 s | 0.53 / 1.16 s | 2,316 ms | 108 ms | 0 | 0 |
| 25 | 104% | 24% | 79 | 2.7 | 233 M | 28 M | 26.8 / 52.9 s | 0.40 / 2.14 s | 1,807 ms | 116 ms | 2 | 0 |
| 50 | 113% | 28% | 42 | 2.6 | 266 M | 29 M | 75.5 / 93.9 s | 0.36 / 1.08 s | 12,895 ms | 158 ms | 135 | 0 |

- **Old:** each terminal asks for about 120 requests a minute but got only 30 at 10 users, 16 at
  25 and 8 at 50. Requests were so slow that most timer ticks found the previous one still
  pending. Every request opened a new ClickHouse client (a connection plus settings queries,
  about 20 ms each, several per request), hence about 13 ClickHouse queries per HTTP request.
- **New:** ClickHouse work stays flat (2.3–2.7 queries/s) whether 10 or 50 terminals are open.
  Identical live requests within a second share one computation, the forming candle needs no
  polling, and the heatmap is not fetched while it is not drawn. 0.2–0.9 ClickHouse queries
  per HTTP request, fewer the more users share a view.

### 3. The old polling on the new server (what the server changes did alone)

| Terminals | Server | CPU | Requests served per terminal/min | ClickHouse q/s | Rows read/min | Newest-candles request p50 / p95 | Full load p50 / p95 |
|---:|---|---:|---:|---:|---:|---:|---:|
| 10 | old | 87% | 30 (of 120) | 57 | 128 M | 5.4 / 22.0 s | 23.0 / 31.9 s |
| 10 | new | 41% | 118 (of 120) | 8.2 | 49 M | 0.14 / 1.08 s | 1.4 / 3.1 s |
| 25 | new | 59% | 108 (of 120) | 8.5 | 54 M | 0.27 / 2.13 s | 2.0 / 4.3 s |

Even when hammered with the old terminal's 2-second polling, the new server answers nearly
4× as many requests at half the CPU and a seventh of the ClickHouse queries. The rest of the
gain comes from the new terminal not polling like that any more.

## What changed, and how each change helped

| Change | Where | What it removed | Seen in |
|---|---|---|---|
| **One Redis subscription per process** (`LiveHub`) instead of one per socket polled every 20 ms | `backend/app/live.py` | N Redis connections and N polling loops per process | Redis connections +500 → 0; CPU per message 3× lower; no ceiling at 6,500 msg/s |
| **100 ms batching**: one frame per socket per 100 ms, book snapshots conflated, trades trimmed to six fields once per process | `live.py` | One WebSocket frame and one JSON copy per message per socket | 57 → 6 frames per socket per second; delay p95 flat as users grow |
| **Slow-socket cutoff**: a socket 20,000 messages behind is closed (1013) and reconnects | `live.py` | One stuck browser slowing the process | No unbounded memory; old memory grew to 332 MiB at 50 terminals, new stayed about 100 MiB |
| **Forming candle built in the browser** from streamed trades on a stored snapshot (exact, self-checked), instead of re-reading the newest candles every 2 s | `frontend/app/components/live-bar.ts`, `GET /api/v1/footprint/live` | 30 footprint and 30 heatmap requests per terminal per minute | Requests per terminal 89 → 10.7/min (browser); 120 → 16/min (simulated) |
| **Request sharing**: identical live requests within a second compute once | `live.py` `shared_when_live` | Duplicate ClickHouse queries when many users watch the same view | ClickHouse q/s flat at about 2.5 from 10 to 50 terminals; 50 identical requests → 1 query |
| **One pooled ClickHouse client per process** instead of a new client per request | `backend/app/api.py` `client()` | A connection plus settings queries (about 20 ms) several times per request | Old 13 ClickHouse queries per request → new 0.2–0.9 |
| **Heatmap only while drawn** (liquidity map or depth pane) | terminal page | About 740 KB/min per terminal in footprint view | Browser traffic 803 → 83 KB/min |
| **Hidden tabs stop polling** and reload when shown | terminal page, second chart | All requests from background tabs | Not in these numbers (tabs were simulated as visible) |
| **Separate roles**: one recorder, N stateless `api` copies behind a least-connections gateway, `research` on its own | `docker-compose.yml`, `deploy/Caddyfile` | Backtests slowing the live terminal; a single process as the ceiling | Capacity scales by adding `api` copies (`--scale api=N`) |
| **Trades-only socket** for a second chart of another market | `api.py` `market_channels` | A second book stream and duplicate alerts per user | Second chart costs one trades channel, not a full socket |
| **Metrics on every process**, published every 5 s, `/status` page | `backend/app/metrics.py`, `frontend/app/status` | Guessing | Live view of CPU, loop lag, requests, ClickHouse, sockets, feeds |

## How many users

**Measured, one `api` process, everyone on the same view:**
- 50 terminals: 28% of one core, trades delivered 94 ms (p50) / 158 ms (p95) after Redis, full
  chart load 0.36 s median, no errors.
- 500 live connections: 39% of one core, 122 / 333 ms.
- The old process was already degraded at 10 terminals and failed at 50.

**Estimate, not measured:** one `api` process should carry roughly 200–300 terminals on the same
view before delay p95 passes about 300 ms. More users are served by adding `api` copies; the
gateway spreads live connections by least connections. Two things limit that:

1. **Different views share less.** Request sharing helps only identical requests. Users on
   different coins, intervals or row sizes each cost their own queries. ClickHouse load grows
   with the number of distinct views in use, not with users; the old-polling run (section 3)
   shows the per-request cost when little is shared.
2. **One event loop per process.** Building a footprint is Python work on the same loop that
   sends live frames, so a burst of full loads delays the stream. The fix is more `api`
   copies (supported now), and later moving footprint building off the loop.

## Limits of this test

- All users asked for the same view, so request sharing is at its best case here.
- Users connected within 5 s and all reloaded on the same minute, which is harsher than real
  arrivals for full loads and kinder for sharing.
- Market activity differed between runs (about 700–3,400 trades per socket per minute), so socket
  CPU is compared per delivered message as well.
- In the 500-connection runs the generator itself lagged at times (p99 116 / 158 ms, maximum
  2.2 s). Its delays are less precise; some trades also reached the socket in the same instant
  the reference saw them and are counted as 0 ms (1.5% of trades in the new 500 run). The
  ceiling of the old process (same total at 200 and 500) does not depend on this.
- One machine (Docker on a Mac, 10 CPUs, 8 GB): absolute numbers will differ on a server; the
  ratios are the point.
- Not measured beyond 50 terminals or 500 connections, or with several `api` copies.

## Remaining bottlenecks (next steps)

1. **Cold heavy footprints.** BTC 5m × 100 bars at $1 rows took 10–20 s when not cached (under
   4 s cached). Candidates: warm the cache for common views, or limit rows per request at fine
   row sizes.
2. **Full reload every 60 s.** The 100-bar reload is the biggest remaining cost per terminal
   (p95 1–2 s at 25–50 terminals). Fetching only bars that changed would cut most of it.
3. **Footprint building on the event loop.** As above: more copies now, a worker pool later.
4. **Repeat with varied views and several `api` copies** to replace the estimate with a
   measurement.

## Appendix: all measurements

Generated by `python backend/scripts/loadtest_report.py docs/loadtest/2026-11-09.jsonl`. CPU is
% of one core (above 100% means threads on several cores); MB per user are uncompressed bytes.

### Live sockets only

| Run | Sockets | CPU avg (% core) | CPU peak | Memory peak (MiB) | Redis conns added | Frames/socket/s | Trades/socket (min–max) | Duplicates | Server delay p50 / p95 / p99 (ms) | Failed / closed | Generator lag p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sockets-old-50 | 50 | 48.1 | 180.7 | 85 | 50 | 57.4 | 3050–3449 | 0 | 36 / 1379 / 2352 | 0 / 0 | 39.3 |
| sockets-new-50 | 50 | 12.4 | 76.0 | 82 | 0 | 6.1 | 2509–2836 | 0 | 83 / 117 / 211 | 0 / 0 | 45.8 |
| sockets-old-200 | 200 | 71.1 | 169.2 | 130 | 200 | 33.2 | 1707–1936 | 0 | 1055 / 4868 / 6143 | 0 / 0 | 51.8 |
| sockets-new-200 | 200 | 29.0 | 143.6 | 91 | 0 | 4.9 | 1939–2244 | 0 | 99 / 177 / 797 | 0 / 0 | 72.1 |
| sockets-old-500 | 500 | 69.5 | 141.0 | 147 | 138 | 12.9 | 0–1534 | 0 | 3009 / 7633 / 9615 | 0 / 0 | 116.4 |
| sockets-new-500 | 500 | 39.1 | 102.6 | 93 | 0 | 3.7 | 721–855 | 0 | 122 / 333 / 675 | 0 / 0 | 158.0 |

### Simulated terminals

| Run | Users | CPU avg (% core) | CPU peak | Memory peak (MiB) | Requests/user/min | MB/user/min | HTTP errors | ClickHouse queries/s | ClickHouse query time (s) | Read (MB) | Server delay p50 / p95 / p99 (ms) | Wall (s) | Generator lag p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| terminal-old-10 | 10 | 86.6 | 172.3 | 156 | 29.8 | 1.94 | 0 | 57.4 | 337.9 | 5334.0 | 212 / 2316 / 2832 | 68.7 | 42.4 |
| terminal-new-10 | 10 | 13.0 | 64.8 | 101 | 16.0 | 0.61 | 0 | 2.3 | 11.7 | 941.2 | 75 / 108 / 182 | 62.9 | 20.0 |
| terminal-old-25 | 25 | 104.1 | 216.5 | 221 | 16.0 | 1.81 | 2 | 78.8 | 186.5 | 9566.7 | 516 / 1807 / 4161 | 69.9 | 27.6 |
| terminal-new-25 | 25 | 24.2 | 101.6 | 106 | 16.0 | 0.62 | 0 | 2.7 | 18.6 | 1120.7 | 91 / 116 / 163 | 64.1 | 43.7 |
| terminal-old-50 | 50 | 112.5 | 467.5 | 332 | 8.1 | 1.24 | 135 | 41.6 | 328.7 | 10640.9 | 1998 / 12895 / 16871 | 102.8 | 49.3 |
| terminal-new-50 | 50 | 27.5 | 110.7 | 104 | 16.0 | 0.6 | 0 | 2.6 | 15.3 | 1140.4 | 94 / 158 / 282 | 64.5 | 91.4 |
| oldschedule-newserver-10 | 10 | 40.9 | 234.1 | 119 | 117.8 | 2.81 | 0 | 8.2 | 62.3 | 1991.1 | 94 / 208 / 604 | 63.7 | 31.0 |
| oldschedule-newserver-25 | 25 | 58.5 | 169.3 | 145 | 107.9 | 3.01 | 0 | 8.5 | 70.9 | 2159.6 | 104 / 548 / 823 | 63.4 | 74.7 |

### Request latency by endpoint (p50 / p95 ms)

| Run | footprint_full | footprint_recent | gaps | heatmap_full | heatmap_recent | large_full | large_recent | live | signals_full | signals_recent |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| terminal-old-10 | 22956 / 31852 | 5384 / 22022 | 12962 / 28952 | 16734 / 29085 | 3727 / 21508 | 11204 / 24239 | 2383 / 25326 | — | 20021 / 31264 | 5155 / 27230 |
| terminal-new-10 | 532 / 1164 | — | 99 / 873 | — | — | 103 / 874 | 17 / 346 | 63 / 448 | 57 / 1088 | 15 / 674 |
| terminal-old-25 | 26791 / 52895 | 9990 / 57348 | 20568 / 47952 | 22174 / 50024 | 8010 / 56377 | 19683 / 47585 | 5809 / 55969 | — | 26323 / 52398 | 9331 / 57076 |
| terminal-new-25 | 401 / 2142 | — | 105 / 1465 | — | — | 105 / 1470 | 12 / 186 | 38 / 456 | 266 / 2311 | 14 / 336 |
| terminal-old-50 | 75514 / 93863 | 85986 / 93364 | 42819 / 93522 | 59720 / 93213 | 85276 / 93038 | 51203 / 93212 | 89581 / 93033 | — | 71380 / 94148 | 89907 / 93360 |
| terminal-new-50 | 360 / 1080 | — | 118 / 634 | — | — | 145 / 682 | 17 / 562 | 29 / 365 | 532 / 1316 | 20 / 925 |
| oldschedule-newserver-10 | 1400 / 3118 | 140 / 1075 | 407 / 1851 | 1984 / 3450 | 139 / 987 | 765 / 1833 | 89 / 556 | — | 1351 / 3031 | 132 / 947 |
| oldschedule-newserver-25 | 2021 / 4341 | 266 / 2128 | 1156 / 3110 | 3232 / 5157 | 255 / 2349 | 860 / 2856 | 143 / 1476 | — | 2619 / 5399 | 226 / 2130 |

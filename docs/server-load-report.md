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

**At 100–1,000 users at once (part 2):** the old build could not serve 100 users at all. Its
load starved the recorder, and at 500 and 1,000 it accepted under 10% of connections, with every
request failing. The new build kept accepting connections and delivering live trades (0.3–1.1 s
median) up to 500 users on one process, but charts slowed to 25–90 s and a single process cannot
accept 1,000 users. The measured limits are per-user JSON encoding and compression of each chart,
one core per process, and a ClickHouse shared with the recorder. A ranked list of fixes is in
part 2. The heavy runs also cost about two minutes of order-book history (trades complete).

**After the fixes (part 3):** ClickHouse idles at 73% CPU instead of 526%, and the recorder writes 2.2
times a second instead of 8.5. API reads can no longer starve the recorder. At 500 users one process
now loads charts 4× faster with live-delay p95 3.7× lower (688 ms vs 2,555 ms). 1,000 users still
saturate one process. More workers do not help until live results are shared across processes.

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

**Correction (see part 2):** an earlier version of this section estimated 200–300 terminals per
process. The 100–1,000 user series measured otherwise: one process saturates at about 100 full
terminals on this machine, mainly because every user's chart is JSON-encoded and gzipped
separately (about 58 ms of event-loop time per full chart). More users are served by adding
`api` copies, and part 2 lists the fixes that raise the per-process limit. Two further limits:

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

# Part 2: 100, 200, 500 and 1,000 users at once

Run 2026-11-09 08:48–09:32 UTC. Same method as part 1, with these differences:
- Every user is a full terminal (live connection plus that version's request timers) for 120 s
  (two full-reload cycles), connecting over 10 s.
- 60 "probe" users decode and time every message; the others count traffic without parsing, so
  the generator can simulate 1,000 users.
- Each test container has a 2 GB memory cap.
- A watchdog stops a run if the live recorder stores no BTC trade for 20 s.
- The new build is the current one, which also reports its event-loop lag.
- 1,000 users were also spread over 2 and 4 API copies.
Raw results: [`loadtest/2026-11-09-highload.jsonl`](loadtest/2026-11-09-highload.jsonl).

## Results

| Users | Build | Live connections opened | Requests served per user/min | Failed requests | Full chart load p50 | Live delay p50 / p95 | Server CPU | Event-loop stalls (p99) |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | new | 1 / 1 | — | 0 | 0.48 s | 89 / 105 ms | 11% | 24 ms |
| 100 | old | — | — | — | — | — | — | **stopped: recorder starved 75 s** |
| 100 | new | 100 / 100 | 13.6 | 79 (2.9%) | 25 s | 0.5 / 7.7 s | 101% | 4.6 s |
| 200 | old | — | — | — | — | — | — | **stopped: recorder starved 70 s** |
| 200 | new | 200 / 200 | 10.2 | 374 (9.2%) | 33 s | 1.1 / 9.8 s | 108% | 3.4 s |
| 500 | old | 45 / 500 | 4.5 | 4,497 (all) | timed out (120 s) | 20 / 74 s | 91% | not reported |
| 500 | new | 499 / 500 | 8.6 | 139 (1.6%) | 68 s | 0.5 / 3.0 s | 108% | 2.3 s |
| 1,000 | old | 77 / 1,000 | 4.5 | 8,996 (all) | timed out (120 s) | 0.5 / 69 s | 91% | not reported |
| 1,000 | new, 1 copy | 541 / 1,000 | 5.0 | 3,719 (37%) | 89 s | 0.3 / 1.6 s | 97% | 1.6 s |
| 1,000 | new, 2 copies | 936 / 1,000 | 5.8 | 3,009 (26%) | 78 s | 0.5 / 3.3 s | 200% (2 copies) | 3.0 s |
| 1,000 | new, 4 copies | — | — | — | — | — | — | **stopped: recorder starved 31 s** |

## What this shows

1. **The old build cannot serve 100 users at all.** At 100 and 200 its request storm (every
   terminal re-reading candles and heatmap every 2 s, with a new database client per request)
   overloaded ClickHouse until the recorder could not write, and the watchdog stopped the run.
   At 500 and 1,000 it was so stuck that it barely reached the database: it accepted 45 and 77
   live connections and every HTTP request failed or timed out.
2. **The new build keeps working, degraded, up to 500 users on one process.** Every live
   connection was accepted (499 of 500), and trades kept arriving with a 0.5 s median delay. But
   chart loads took 25–70 s and 2–9% of requests failed. One process is past its limit from
   about 100 full terminals on this machine.
3. **At 1,000 users one process cannot accept everyone:** 459 connections timed out during the
   handshake. Two copies accepted 936. Four copies sent so many concurrent queries to ClickHouse
   that the recorder starved again and the run was stopped.
4. **The new build's live delivery is the part that holds up.** The 1-second shared live data and
   the batched socket fan-out kept the median delay at 0.3–1.1 s even while the process was
   overloaded. The long tails (p95 3–10 s) come from the event loop being blocked by
   chart-building work, not from the live path itself.

## Where the limits are, measured

| Limit | Evidence | Effect |
|---|---|---|
| **Each user's chart is encoded and compressed separately.** Request sharing computes a chart once, but FastAPI's default encoder turns it into JSON and the gzip middleware compresses it again for every user, on the event loop | A 100-bar chart (330 kB of JSON): 37 ms to encode with FastAPI's default, 21 ms to gzip at level 9, i.e. **58 ms per user per full load**; orjson encodes it in 0.4 ms, gzip level 5 takes 3 ms | 100 users reloading within 10 s cost about 6 s of event-loop time: the 1.5–4.6 s stalls seen above, which delay live frames too |
| **One process uses one core.** Each API container runs one uvicorn process, so a container tops out at 100% CPU however many cores the machine has | Server CPU 97–108% in every single-copy run from 100 users up | Per-container capacity is capped by one core |
| **ClickHouse is shared with the recorder, with no priority.** Heavy reads delay the recorder's writes | Average query time rose from 0.06 s (1 user) to 1.2–1.4 s (100–200 users). Three runs stopped by the watchdog; about two minutes of order-book snapshots lost (trades all recovered, IDs verified) | The live recording is at risk under read load |
| **ClickHouse already spends about 5 of 10 cores at idle** on merging tiny inserts (the recorder writes as soon as anything arrives: about 7 inserts a second averaging 21 trades) and on trace-level logging (7 GB text log, 2.5 GB processor profiles) | 1,796 merges in 5 minutes (about 2 cores); ClickHouse 200–700% CPU with no queries running | Leaves little headroom for users; makes every query slower |
| **The test machine itself.** Everything (ClickHouse, recorder, test servers, up to 25 generator processes) shares one 10-core laptop VM | Generator loop lag p99 220–950 ms at 500–1,000 users | Delays and latencies at 500–1,000 users are approximate. The failures (connections refused, timeouts, recorder starvation) are real |

## Incident during the series

The watchdog stopped three runs (old at 100 and 200 users, new 1,000 users on 4 copies) after the
recorder had gone 75, 70 and 31 s without storing a trade. Afterwards:
- **Trades:** complete. 49,652 BTC and 50,316 ETH trades in the window, every trade ID present,
  no duplicates. They were queued during the stall and written after.
- **Order book:** snapshots dropped to 7–8 a minute at 08:52 and 09:02 (normally about 95) and ran
  thinner in some other minutes: roughly two minutes of order-book history missing. Order books
  cannot be re-fetched.
- **Cause:** read load from the tests on the same ClickHouse the recorder writes to. Load tests
  above about 50 users must not run against the live database (see the fixes below).

## What to change, in order of value

| # | Change | Why (measured above) | Expected effect | Risk / cost |
|---|---|---|---|---|
| 1 | **Protect the recorder in ClickHouse:** a separate ClickHouse user for API reads with limits (concurrent queries, threads per query, lower priority), so reads can never starve writes | Recorder starved three times; order books lost | Recording safe at any user count; reads queue instead | Config plus two connection settings; ClickHouse restart |
| 2 | **Encode each shared result once:** orjson as the response encoder, and the shared live results cached as already-encoded, compressed bytes; gzip level 5 instead of 9 | 58 ms per user per full chart, on the event loop | Per-user cost of a full chart from about 58 ms to about 1 ms; the 1.5–4.6 s stalls should disappear | Small code change in the API; needs tests for Decimal encoding |
| 3 | **Batch the recorder's inserts** (for example every second) and **lower ClickHouse logging to warnings** (config files are ready in `deploy/clickhouse/`, not applied) | About 5 cores busy at idle; 7 GB of logs | Most of those cores back; faster queries for everyone | Recorder restart (a few seconds of order-book gap); a config reload |
| 4 | **Several processes per container** (uvicorn `--workers`) or more `api` copies per server | Every container stuck at one core | Capacity scales with cores; one Redis subscription per process stays cheap | Low |
| 5 | **Incremental chart reloads:** the terminal asks only for bars that changed instead of all 100 every minute | Full loads dominate the remaining work per user | Most per-minute load per user gone | Moderate: client and API change |
| 6 | **Chart building off the event loop** (a worker pool), so live frames never wait behind it | Live delay p95 rose to 3–10 s only because of loop stalls | Live delay flat under any HTTP load | Moderate |
| 7 | **Repeat this test against a separate copy of ClickHouse** (or a staging server) | The live database is not a test bed | Trustworthy numbers at 500–1,000 users, no risk to recording | Needs a second ClickHouse or a server |

## Capacity today, honestly

- **Old build:** under 50 terminals per process; at 100 it endangers recording.
- **New build, one process, this machine:** comfortable at 50 full terminals (part 1); degraded
  from about 100 (live data keeps flowing, charts slow); over 500 it cannot accept every
  connection.
- **1,000 users today** would need roughly 10–20 API processes and ClickHouse on cores it does not
  share with test traffic, with change 1 in place first. After changes 2–4, one process per core
  should carry several times more. That is to be measured, not assumed.

# Part 3: after the fixes (2026-11-09, 10:20–11:30 UTC)

Fixes 1–4 and 7 from part 2 were implemented. Each was measured on the live system (idle cost) and in a
before/after load series against a **test copy of ClickHouse** (`backend/scripts/test_clickhouse.sh`:
the last 24 h of data, 2 CPUs), never the live one. The test servers were capped at 3 CPUs and the
generator at 3, so the live services kept their cores, and the watchdog limit was 8 s. No run was
stopped and no trades were lost (trade IDs verified for the whole period). Raw results:
[`loadtest/2026-11-09-fixes.jsonl`](loadtest/2026-11-09-fixes.jsonl).

## What was changed

| # | Fix | Where |
|---|---|---|
| 1 | API reads go through a limited ClickHouse user `api_reader`: read-only; 4 threads, 60 s and 2 GB per query; at most 32 at once across all processes. Each process also runs at most 8 reads at once (`CLICKHOUSE_READ_CONCURRENCY`) and queues the rest. The recorder keeps the unrestricted default user | `deploy/clickhouse/users.d/api-reader.xml`, `api.client()`, `_timed` |
| 2 | Market-data responses are encoded with orjson at the HTTP layer instead of FastAPI's encoder and response validation, with identical JSON (tested on a real footprint); gzip level 5 instead of 9 | `backend/app/encoding.py`, `main.py` |
| 3 | The recorder collects rows for about 1 s and writes them in one insert (up to 5,000 rows), through a reusable insert context, so there is no DESCRIBE before each insert. The terminal reads a closed candle back after 2.5 s instead of 1.5 s to match | `storage.py`, terminal |
| — | ClickHouse logging at warnings instead of "trace"; processor profiles and per-insert view logs off; system logs expire after 7–14 days | `deploy/clickhouse/` |
| 4 | `API_WORKERS` processes per `api` container. **Default left at 1** (see below) | `docker-compose.yml` |
| 7 | A test copy of ClickHouse for load tests; the runner takes `TARGET_CLICKHOUSE`, CPU caps, worker counts and extra settings | `backend/scripts/test_clickhouse.sh`, `loadtest.sh` |

## Live system, idle (recorder running, a few users)

| | Before | After |
|---|---:|---:|
| ClickHouse CPU | 526% | **73%** |
| Recorder CPU | about 40% | 18% |
| Recorder inserts | 8.5 per second | 2.2 per second |
| DESCRIBE queries before inserts | 8.5 per second | 0 |
| Background merges (market tables) | 12.4 per second, 2.0 cores | 4.8 per second, 0.76 cores |
| ClickHouse log lines written | constant (trace) | none in 5 minutes |

The logging change alone took ClickHouse from 526% to about 315%; batching the inserts did the rest.
Freeing roughly four and a half cores at idle is the biggest single gain of the day.

## Load series: pre-fix build vs fixed build (one process, test database)

| Users | Build | Full chart p50 / p95 | Live snapshot p50 | Failed requests | Live delay p50 / p95 / p99 | Server CPU | Loop lag p99 |
|---:|---|---:|---:|---:|---:|---:|---:|
| 100 | pre-fix | 92 ms / 1.3 s | 19 ms | 0 | 99 / 161 / 262 ms | 25% | 126 ms |
| 100 | fixed (8 read slots) | 412 ms / 2.2 s | 31 ms | 0 | 96 / 224 / 347 ms | 24% | 304 ms |
| 100 | fixed, 16 read slots | **32 ms / 566 ms** | 12 ms | 0 | 98 / 117 / 159 ms | 22% | 85 ms |
| 200 | pre-fix | 1.3 s / 8.4 s | 131 ms | 0 | 104 / 347 / 715 ms | 41% | 219 ms |
| 200 | fixed | **241 ms / 2.1 s** | 27 ms | 0 | 98 / 295 / 405 ms | 33% | 357 ms |
| 500 | pre-fix | 18.9 s / 31.5 s | 3.5 s | 186 (1.2%) | 187 / 2,555 / 2,844 ms | 105% (saturated) | 947 ms |
| 500 | fixed | **4.7 s / 22.9 s** | 685 ms | 112 (0.7%) | 128 / 688 / 1,209 ms | 68% | 445 ms |
| 500 | fixed, 16 read slots | 9.1 s / 31.9 s | 4.3 s | 522 | 147 / 1,352 / 2,162 ms | 78% | 738 ms |
| 1,000 | pre-fix | 42 s / 121 s | 37 s | 2,033 (11%); 776 of 1,000 connected | 289 / 1,619 / 2,765 ms | 107% | 1.4 s |
| 1,000 | fixed | 46 s / 120 s | 21 s | 981 (5%); **922 of 1,000 connected** | 267 / 2,388 / 2,903 ms | 90% | 1.4 s |
| 500 | fixed, 4 workers | 11.8 s / 17.4 s | 3.8 s | 383 | 197 / 2,279 / 2,988 ms | 125% | 1.8 s |
| 1,000 | fixed, 4 workers | 45 s / 121 s | 20 s | 1,957; 823 connected | 632 / 3,846 / 6,207 ms | 189% | 3.1 s |

What it shows:

1. **At 200–500 users the fixes clearly help.** At 500: chart loads 4× faster, the live snapshot 5×
   faster, live-delay p95 3.7× lower, fewer failures, and CPU down from saturated to 68%. ClickHouse
   also read 28% less (8.0 GB vs 11.1 GB), because queued reads share more.
2. **The read limit is a trade-off.** At 100 users, 8 slots queue bursts the database could have
   taken at once (412 ms vs 92 ms chart loads); 16 slots were the best result at 100 (32 ms) but the
   worst at 500 (522 errors). The right number depends on ClickHouse's cores; this test database had
   2. The default stays 8 and is a setting. The live ClickHouse has far more cores, so 8 limits it less.
3. **At 1,000 users one process is still saturated.** The fixed build connects more users (922 vs
   776) with half the failures, but charts take 45 s. One process plus a 2-CPU database is not
   enough for 1,000 terminals.
4. **More workers made things worse here.** Request sharing works within one process, so 4 workers
   compute every view 4 times and send 4× the concurrent reads to a database that was already the
   limit: at 500 users chart loads went from 4.7 s to 11.8 s and ClickHouse query time rose 10×.
   **`API_WORKERS` therefore defaults to 1** (it was briefly 4 on the live system today). Extra
   workers or containers only help while ClickHouse has spare cores, until results are shared
   across processes (next step 1 below).
5. **Variance:** each configuration was run once (the first 100-user pair was re-run because the
   test database was still merging its freshly copied data). Differences under about 20% between
   single runs should not be read as real.

## Next steps (updated)

1. **Share live results across processes** (Redis: one computation per view per second for all
   processes and containers). This is what makes more workers and containers add capacity instead of
   database load.
2. **Incremental chart reloads:** fetch only bars that changed, not all 100 every minute. Full loads
   are the biggest remaining per-user cost.
3. **Chart building off the event loop:** live-delay p99 still follows loop stalls (0.3–1.4 s at 200+ users).
4. **Read-slot count from ClickHouse's cores** (or adaptive), instead of a fixed 8.
5. **Repeat at 1,000 users with a ClickHouse on its own cores** (a server, not this laptop).

# Part 4: shared results across processes, a separate stream role, event-driven reloads

Implemented 2026-11-09 after part 3 (next steps 1–3 there):

| Change | What it does | Where |
|---|---|---|
| **Live results shared across processes** | A request to a live view (no time range) is answered from the newest result for its exact parameters if it is at most 1 s old. Otherwise one caller computes it: within a process concurrent callers share one task; across processes and containers a Redis lock (`live:l:<key>`) lets one compute while the others poll for the value (`live:v:<key>`, the encoded JSON, expiring after 1 s). A holder that dies stops blocking others when its lock expires (20 s); if Redis is down, each process computes for itself. A failure is never stored | `backend/app/sharing.py`, `encoding.py` |
| **`stream` role** | The gateway sends `/ws/*` to its own service, so chart building in `api` can never delay live frames; a process opens its Redis subscription only when its first socket connects | `deploy/Caddyfile`, `docker-compose.yml`, `live.py` |
| **Event-driven chart reloads** | After a backfill the recorder waits until those trades are stored, then publishes `data_changed` with the time span on `data:<exchange>:<symbol>`; live sockets (trades-only ones too) forward it. Charts read the whole window on open, after a reconnect, when a change touches their window (several notices within a second cause one reload), and every 15 minutes as a safety net; in between they re-read only the newest 3 bars and the session profile every minute (before: all 100 bars every minute) | `storage.py`, `providers/binance.py`, terminal, second chart |

**Checked on the live system:** `stream` holds the browser's socket and receives live data; `api`
holds none and never subscribed. A `data_changed` inside the chart's window caused exactly one
full reload (also for two notices at once); one outside the window caused none. The recorder's
real backfill after its restart was announced.

**Load test (test copy of ClickHouse, 500 and 1,000 users):** only ClickHouse's own accounting is
usable. The generator, capped so the live services kept their cores, was saturated (its loop lag
p99 0.5–7.3 s), so latencies from this series are not reported. What it shows:

| Build | Processes | ClickHouse queries (500 users, 2 min) | Data read |
|---|---|---:|---:|
| sharing per process (part 3) | 1 | 1,084 | 8.0 GB |
| sharing per process (part 3) | 4 | 1,984 | 12.5 GB |
| shared across processes | 1 | 890 | 8.8 GB |
| shared across processes | 4 | **488** | **4.2 GB** |

With sharing across processes, 4 workers cost ClickHouse no more than 1 (here less); before, they
nearly doubled it. The first run of this series (the part-3 build, 4 workers) was stopped by the
watchdog: the laptop was saturated and the recorder's inserts fell more than 8 s behind. Nothing
was lost (trade IDs complete; longest order-book gap 3.4 s).

**Not decided here:** whether more workers or a separate stream copy improve latency. That needs
a machine where the generator is not the bottleneck; `API_WORKERS` stays 1 until then.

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


### Part 2 measurements


### Users, copies and server health

| Run | Users | API copies | CPU avg / peak (% core, all copies) | Memory peak (MiB) | Server loop lag p99, median / worst (ms) | Requests/user/min served | HTTP errors | Sockets open / failed | Server delay p50 / p95 / p99 (ms) | Generator lag p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| single-new | 1 | 1 | 10.8 / 64.0 | 98 | 24.0 / 24.0 | 18.0 | 0 | 1 / 0 | 89 / 105 / 120 | 72.7 |
| new-1copy-100 | 100 | 1 | 100.6 / 379.3 | 153 | 4624.0 / 6239.0 | 13.6 | 79 | 100 / 0 | 530 / 7663 / 9501 | 349.0 |
| new-1copy-200 | 200 | 1 | 108.3 / 345.3 | 184 | 3390.0 / 7123.0 | 10.2 | 374 | 200 / 0 | 1096 / 9772 / 12302 | 535.5 |
| old-1copy-500 | 500 | 1 | 91.1 / 180.6 | 699 | not reported | 4.5 | 4497 | 45 / 455 | 20124 / 74386 / 83801 | 262.5 |
| new-1copy-500 | 500 | 1 | 107.8 / 211.0 | 210 | 2297.0 / 4106.0 | 8.6 | 139 | 499 / 1 | 491 / 3017 / 3901 | 221.4 |
| old-1copy-1000 | 1000 | 1 | 90.9 / 155.4 | 719 | not reported | 4.5 | 8996 | 77 / 923 | 475 / 69383 / 78316 | 280.0 |
| new-1copy-1000 | 1000 | 1 | 96.8 / 320.2 | 182 | 1565.0 / 1850.0 | 5.0 | 3719 | 541 / 459 | 284 / 1623 / 2315 | 397.4 |
| new-2copies-1000 | 1000 | 2 | 200.1 / 553.7 | 380 | 2992.0 / 4785.0 | 5.8 | 3009 | 936 / 64 | 468 / 3291 / 4750 | 953.7 |

### Simulated terminals

| Run | Users | CPU avg (% core) | CPU peak | Memory peak (MiB) | Requests/user/min | MB/user/min | HTTP errors | ClickHouse queries/s | ClickHouse query time (s) | Read (MB) | Server delay p50 / p95 / p99 (ms) | Wall (s) | Generator lag p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| single-new | 1 | 10.8 | 64.0 | 98 | 18.0 | 1.01 | 0 | 0.9 | 1.7 | 240.2 | 89 / 105 / 120 | 32.7 | 72.7 |
| new-1copy-100 | 100 | 100.6 | 379.3 | 153 | 13.6 | 0.51 | 79 | 1.5 | 358.2 | 1924.8 | 530 / 7663 / 9501 | 168.3 | 349.0 |
| new-1copy-200 | 200 | 108.3 | 345.3 | 184 | 10.2 | 0.46 | 374 | 2.3 | 445.0 | 3064.8 | 1096 / 9772 / 12302 | 163.6 | 535.5 |
| old-1copy-500 | 500 | 91.1 | 180.6 | 699 | 4.5 | 0.0 | 4497 | 11.3 | 520.4 | 5845.1 | 20124 / 74386 / 83801 | 152.4 | 262.5 |
| new-1copy-500 | 500 | 107.8 | 211.0 | 210 | 8.6 | 0.36 | 139 | 8.0 | 250.8 | 10771.2 | 491 / 3017 / 3901 | 160.1 | 221.4 |
| old-1copy-1000 | 1000 | 90.9 | 155.4 | 719 | 4.5 | 0.0 | 8996 | 10.1 | 714.8 | 5696.3 | 475 / 69383 / 78316 | 172.9 | 280.0 |
| new-1copy-1000 | 1000 | 96.8 | 320.2 | 182 | 5.0 | 0.17 | 3719 | 5.3 | 401.1 | 8209.9 | 284 / 1623 / 2315 | 178.6 | 397.4 |
| new-2copies-1000 | 1000 | 200.1 | 553.7 | 380 | 5.8 | 0.24 | 3009 | 5.5 | 1249.2 | 7871.3 | 468 / 3291 / 4750 | 171.6 | 953.7 |

### Request latency by endpoint (p50 / p95 ms)

| Run | footprint_full | footprint_recent | gaps | heatmap_full | heatmap_recent | large_full | large_recent | live | signals_full | signals_recent |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| single-new | 480 / 480 | — | 317 / 317 | — | — | 276 / 276 | 245 / 245 | 275 / 275 | 916 / 916 | 359 / 359 |
| new-1copy-100 | 25344 / 40709 | — | 15743 / 39436 | — | — | 15046 / 40477 | 3095 / 32199 | 10206 / 37285 | 25136 / 41839 | 6515 / 34883 |
| new-1copy-200 | 32848 / 82668 | — | 30643 / 83111 | — | — | 32911 / 81992 | 19262 / 69611 | 22176 / 78195 | 37369 / 82471 | 22759 / 64950 |
| old-1copy-500 | 120602 / 121032 | 120629 / 121044 | 120599 / 121048 | 120603 / 121046 | 120641 / 121042 | 120607 / 121046 | 120641 / 121046 | — | 120602 / 121041 | 120640 / 121048 |
| new-1copy-500 | 67890 / 110403 | — | 72363 / 110705 | — | — | 72108 / 109895 | 9096 / 104307 | 27927 / 97028 | 72473 / 111052 | 6983 / 104347 |
| old-1copy-1000 | 120660 / 121301 | 120640 / 121228 | 120660 / 121309 | 120661 / 121313 | 120632 / 121265 | 120660 / 121298 | 120619 / 121274 | — | 120660 / 121314 | 120625 / 121267 |
| new-1copy-1000 | 88651 / 120951 | — | 89990 / 120957 | — | — | 89714 / 120958 | 113693 / 120918 | 66100 / 120850 | 91287 / 120954 | 113630 / 120914 |
| new-2copies-1000 | 78275 / 120722 | — | 81497 / 120568 | — | — | 81642 / 120546 | 47680 / 120861 | 85321 / 118333 | 80742 / 120660 | 23932 / 120867 |


### Part 3 measurements


### Users, copies and server health

| Run | Users | API copies | CPU avg / peak (% core, all copies) | Memory peak (MiB) | Server loop lag p99, median / worst (ms) | Requests/user/min served | HTTP errors | Sockets open / failed | Server delay p50 / p95 / p99 (ms) | Generator lag p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prefix-1proc-100 | 100 | 1 | 24.5 / 173.7 | 113 | 126.0 / 259.0 | 17.5 | 0 | 100 / 0 | 99 / 161 / 262 | 27.0 |
| fixed-1proc-100 | 100 | 1 | 24.3 / 144.6 | 127 | 304.0 / 585.0 | 17.5 | 0 | 100 / 0 | 96 / 224 / 347 | 42.8 |
| prefix-1proc-200 | 200 | 1 | 40.7 / 221.7 | 155 | 219.0 / 418.0 | 17.5 | 0 | 200 / 0 | 104 / 347 / 715 | 26.2 |
| fixed-1proc-200 | 200 | 1 | 33.4 / 167.1 | 136 | 357.0 / 851.0 | 17.5 | 0 | 200 / 0 | 98 / 295 / 405 | 17.8 |
| prefix-1proc-500 | 500 | 1 | 104.6 / 195.8 | 199 | 947.0 / 1323.0 | 15.6 | 186 | 500 / 0 | 187 / 2555 / 2844 | 75.2 |
| fixed-1proc-500 | 500 | 1 | 67.9 / 128.6 | 214 | 445.0 / 1301.0 | 16.4 | 112 | 500 / 0 | 128 / 688 / 1209 | 57.5 |
| prefix-1proc-1000 | 1000 | 1 | 107.4 / 202.2 | 214 | 1414.0 / 2018.0 | 9.0 | 2033 | 776 / 224 | 289 / 1619 / 2765 | 217.5 |
| fixed-1proc-1000 | 1000 | 1 | 90.4 / 169.8 | 260 | 1379.0 / 2760.0 | 9.4 | 981 | 922 / 78 | 267 / 2388 / 2903 | 206.8 |
| fixed-4workers-500 | 500 | 1 | 125.1 / 302.6 | 625 | 1827.0 / 4879.0 | 16.7 | 383 | 500 / 0 | 197 / 2279 / 2988 | 224.0 |
| fixed-4workers-1000 | 1000 | 1 | 188.5 / 308.5 | 583 | 3114.0 / 4603.0 | 9.0 | 1957 | 823 / 177 | 632 / 3846 / 6207 | 1124.7 |
| fixed16-1proc-100 | 100 | 1 | 21.9 / 86.5 | 116 | 85.0 / 205.0 | 17.5 | 0 | 100 / 0 | 98 / 117 / 159 | 21.9 |
| fixed16-1proc-500 | 500 | 1 | 77.6 / 158.4 | 205 | 738.0 / 2302.0 | 16.1 | 522 | 500 / 0 | 147 / 1352 / 2162 | 110.7 |

### Simulated terminals

| Run | Users | CPU avg (% core) | CPU peak | Memory peak (MiB) | Requests/user/min | MB/user/min | HTTP errors | ClickHouse queries/s | ClickHouse query time (s) | Read (MB) | Server delay p50 / p95 / p99 (ms) | Wall (s) | Generator lag p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prefix-1proc-100 | 100 | 24.5 | 173.7 | 113 | 17.5 | 0.45 | 0 | 5.7 | 35.2 | 4460.5 | 99 / 161 / 262 | 123.2 | 27.0 |
| fixed-1proc-100 | 100 | 24.3 | 144.6 | 127 | 17.5 | 0.45 | 0 | 5.3 | 47.7 | 3984.3 | 96 / 224 / 347 | 122.0 | 42.8 |
| prefix-1proc-200 | 200 | 40.7 | 221.7 | 155 | 17.5 | 0.48 | 0 | 6.0 | 46.4 | 4826.7 | 104 / 347 / 715 | 123.8 | 26.2 |
| fixed-1proc-200 | 200 | 33.4 | 167.1 | 136 | 17.5 | 0.47 | 0 | 6.0 | 37.9 | 4756.4 | 98 / 295 / 405 | 123.2 | 17.8 |
| prefix-1proc-500 | 500 | 104.6 | 195.8 | 199 | 15.6 | 0.47 | 186 | 10.4 | 97.7 | 11090.0 | 187 / 2555 / 2844 | 136.0 | 75.2 |
| fixed-1proc-500 | 500 | 67.9 | 128.6 | 214 | 16.4 | 0.47 | 112 | 8.3 | 74.0 | 7959.5 | 128 / 688 / 1209 | 131.4 | 57.5 |
| prefix-1proc-1000 | 1000 | 107.4 | 202.2 | 214 | 9.0 | 0.28 | 2033 | 9.3 | 164.5 | 15169.6 | 289 / 1619 / 2765 | 197.5 | 217.5 |
| fixed-1proc-1000 | 1000 | 90.4 | 169.8 | 260 | 9.4 | 0.34 | 981 | 9.4 | 166.0 | 14188.3 | 267 / 2388 / 2903 | 186.6 | 206.8 |
| fixed-4workers-500 | 500 | 125.1 | 302.6 | 625 | 16.7 | 0.45 | 383 | 14.1 | 759.3 | 12470.2 | 197 / 2279 / 2988 | 140.4 | 224.0 |
| fixed-4workers-1000 | 1000 | 188.5 | 308.5 | 583 | 9.0 | 0.3 | 1957 | 9.6 | 2192.4 | 13074.5 | 632 / 3846 / 6207 | 185.9 | 1124.7 |
| fixed16-1proc-100 | 100 | 21.9 | 86.5 | 116 | 17.5 | 0.45 | 0 | 6.1 | 31.4 | 4854.2 | 98 / 117 / 159 | 122.4 | 21.9 |
| fixed16-1proc-500 | 500 | 77.6 | 158.4 | 205 | 16.1 | 0.45 | 522 | 8.4 | 98.2 | 8473.6 | 147 / 1352 / 2162 | 133.3 | 110.7 |

### Request latency by endpoint (p50 / p95 ms)

| Run | footprint_full | gaps | large_full | large_recent | live | signals_full | signals_recent |
|---|---:|---:|---:|---:|---:|---:|---:|
| prefix-1proc-100 | 92 / 1320 | 36 / 671 | 53 / 833 | 6 / 157 | 19 / 490 | 99 / 1635 | 7 / 307 |
| fixed-1proc-100 | 412 / 2223 | 147 / 1607 | 203 / 1629 | 6 / 273 | 31 / 1267 | 543 / 2680 | 7 / 642 |
| prefix-1proc-200 | 1302 / 8402 | 939 / 7600 | 1057 / 8328 | 5 / 2836 | 131 / 6533 | 1216 / 8367 | 5 / 3265 |
| fixed-1proc-200 | 241 / 2061 | 147 / 1717 | 165 / 1732 | 5 / 125 | 27 / 1059 | 449 / 2169 | 6 / 220 |
| prefix-1proc-500 | 18933 / 31492 | 19712 / 31301 | 18945 / 31344 | 317 / 24479 | 3481 / 30238 | 18659 / 31444 | 319 / 23735 |
| fixed-1proc-500 | 4738 / 22944 | 6806 / 22933 | 6263 / 23040 | 41 / 11392 | 685 / 22865 | 5992 / 23214 | 63 / 10619 |
| prefix-1proc-1000 | 42161 / 120709 | 61137 / 120728 | 61155 / 120751 | 5077 / 83106 | 37403 / 120512 | 57812 / 120739 | 4863 / 81090 |
| fixed-1proc-1000 | 45702 / 120419 | 53644 / 120577 | 52628 / 120606 | 9025 / 78896 | 20802 / 112151 | 49078 / 120568 | 8315 / 77251 |
| fixed-4workers-500 | 11772 / 17403 | 9093 / 13869 | 9553 / 16455 | 55 / 9232 | 3787 / 11176 | 12720 / 19350 | 178 / 10633 |
| fixed-4workers-1000 | 45464 / 120945 | 39784 / 120941 | 43985 / 120944 | 5163 / 109728 | 20028 / 111577 | 47824 / 120940 | 8446 / 99518 |
| fixed16-1proc-100 | 32 / 566 | 17 / 271 | 22 / 349 | 6 / 71 | 12 / 181 | 34 / 744 | 7 / 318 |
| fixed16-1proc-500 | 9146 / 31873 | 14860 / 31710 | 13451 / 31734 | 354 / 16686 | 4285 / 30941 | 10127 / 31769 | 381 / 16450 |

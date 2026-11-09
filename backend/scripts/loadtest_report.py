"""Markdown tables from loadtest.sh result lines (one JSON object per line).

    python backend/scripts/loadtest_report.py results.jsonl > tables.md
"""

from __future__ import annotations

import json
import sys


def load(path: str) -> dict[str, dict]:
    runs = {}
    with open(path) as handle:
        for line in handle:
            line = line.strip()
            if line.startswith("{"):
                run = json.loads(line)
                runs[run["label"]] = run
    aborted = {label: run for label, run in runs.items() if "aborted" in run}
    for label, run in aborted.items():
        print(f"- **{label}** ({run['users']} users) was stopped by the watchdog: {run['aborted']}", file=sys.stderr)
    runs = {label: run for label, run in runs.items() if "aborted" not in run}
    return runs


def delays(run: dict) -> str:
    delay = run["sockets"]["server_delay"]
    return f'{delay["p50_ms"]} / {delay["p95_ms"]} / {delay["p99_ms"]}'


def table(headers: list[str], rows: list[list[object]]) -> str:
    lines = ["| " + " | ".join(headers) + " |", "|" + "|".join("---:" if index else "---" for index in range(len(headers))) + "|"]
    lines += ["| " + " | ".join(str(cell) for cell in row) + " |" for row in rows]
    return "\n".join(lines)


def main() -> None:
    runs = load(sys.argv[1])
    out: list[str] = []

    sockets = [run for run in runs.values() if run["profile"] == "sockets"]
    if sockets:
        out.append("### Live sockets only\n")
        out.append(table(
            ["Run", "Sockets", "CPU avg (% core)", "CPU peak", "Memory peak (MiB)", "Redis conns added", "Frames/socket/s", "Trades/socket (min–max)", "Duplicates", "Server delay p50 / p95 / p99 (ms)", "Failed / closed", "Generator lag p99 (ms)"],
            [[run["label"], run["users"], run["container"]["cpu_avg_pct"], run["container"]["cpu_peak_pct"], run["container"]["mem_peak_mib"],
              run["redis_connections_added"], round(run["sockets"]["frames"] / max(1, run["users"]) / run["seconds"], 1),
              f'{run["sockets"]["trades_per_socket_min"]}–{run["sockets"]["trades_per_socket_max"]}', run["sockets"]["duplicates"],
              delays(run), f'{run["sockets"]["failed"]} / {run["sockets"]["closed_by_server"]}', run["generator_lag_ms"]["p99"]] for run in sockets],
        ))
    terminals = [run for run in runs.values() if run["profile"] in ("old", "new")]
    if terminals and any("copies" in run for run in terminals):
        out.append("\n### Users, copies and server health\n")
        out.append(table(
            ["Run", "Users", "API copies", "CPU avg / peak (% core, all copies)", "Memory peak (MiB)", "Server loop lag p99, median / worst (ms)",
             "Requests/user/min served", "HTTP errors", "Sockets open / failed", "Server delay p50 / p95 / p99 (ms)", "Generator lag p99 (ms)"],
            [[run["label"], run["users"], run.get("copies", 1), f'{run["container"]["cpu_avg_pct"]} / {run["container"]["cpu_peak_pct"]}', run["container"]["mem_peak_mib"],
              (f'{run["server_loop_lag"]["p99_median_ms"]} / {run["server_loop_lag"]["p99_max_ms"]}' if run.get("server_loop_lag") else "not reported"),
              run["http"]["requests_per_user_minute"], run["http"]["errors"], f'{run["sockets"]["open"]} / {run["sockets"]["failed"]}',
              delays(run), run["generator_lag_ms"]["p99"]] for run in terminals],
        ))
    if terminals:
        out.append("\n### Simulated terminals\n")
        out.append(table(
            ["Run", "Users", "CPU avg (% core)", "CPU peak", "Memory peak (MiB)", "Requests/user/min", "MB/user/min", "HTTP errors", "ClickHouse queries/s", "ClickHouse query time (s)", "Read (MB)", "Server delay p50 / p95 / p99 (ms)", "Wall (s)", "Generator lag p99 (ms)"],
            [[run["label"], run["users"], run["container"]["cpu_avg_pct"], run["container"]["cpu_peak_pct"], run["container"]["mem_peak_mib"],
              run["http"]["requests_per_user_minute"], run["http"]["mb_per_user_minute"], run["http"]["errors"],
              run["clickhouse"]["queries_per_second"], round(run["clickhouse"]["query_ms"] / 1000, 1), run["clickhouse"]["read_mb"],
              delays(run), run["wall_seconds"], run["generator_lag_ms"]["p99"]] for run in terminals],
        ))
        out.append("\n### Request latency by endpoint (p50 / p95 ms)\n")
        kinds = sorted({kind for run in terminals for kind in run["http"]["endpoints"]})
        out.append(table(["Run", *kinds], [[run["label"], *(
            f'{run["http"]["endpoints"][kind]["p50_ms"]} / {run["http"]["endpoints"][kind]["p95_ms"]}' if kind in run["http"]["endpoints"] else "—" for kind in kinds)] for run in terminals]))
    print("\n".join(out))


if __name__ == "__main__":
    main()

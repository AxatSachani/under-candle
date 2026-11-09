"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ApiError, apiJson, failureMessage } from "../lib/api";

// Snapshots are published every 5 s; five minutes of them are kept here for the sparklines.
const REFRESH_MS = 5_000;
const HISTORY = 60;
// Past these the event loop is late enough to delay live sockets and requests.
const LAG_WARN_MS = 50;
const LAG_BAD_MS = 250;

type Route = { count: number; errors: number; p50_ms: number; p95_ms: number };
type Feed = { connected?: boolean; last_trade_time?: string | null; gaps_detected?: number; backfill_pending_ranges?: number; last_error?: string | null };
type Writer = { queue_depth?: number; queue_capacity?: number; inserted?: number; insert_failures?: number };
type Snapshot = {
  id: string;
  role: string;
  host: string;
  pid: number;
  uptime_s: number;
  at: number;
  rss_mib: number | null;
  loop_lag_ms: { p50: number; p99: number; max: number };
  http: { in_flight: number; requests: number; errors: number; routes: Record<string, Route> };
  clickhouse: { queries: number; errors: number; seconds: number };
  sockets: { open: number; opened: number; closed_behind: number };
  shared: { hits: number; misses: number };
  rates: { requests_per_s?: number; errors_per_s?: number; queries_per_s?: number; query_load?: number; cpu_pct?: number; shared_hits_per_s?: number };
  live?: { received: number; delivered: number; channels: number };
  storage?: Writer & { publish_failures?: number; orderbook?: Writer & { dropped?: number }; depth?: Writer & { dropped?: number } };
  feeds?: Record<string, Feed>;
};
type Point = { at: number; cpu: number; requests: number; lag: number; queries: number; inserted: number | null };

const number = (value: number | null | undefined, digits = 0) => (value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }));
const uptime = (seconds: number) => (seconds < 3_600 ? `${Math.floor(seconds / 60)} min` : seconds < 172_800 ? `${(seconds / 3_600).toFixed(1)} h` : `${Math.floor(seconds / 86_400)} d`);
const age = (iso: string | null | undefined) => (iso ? Math.max(0, (Date.now() - Date.parse(iso)) / 1000) : null);

/** A small line of the last five minutes; the latest value is printed beside it. */
function Sparkline({ values: all, label, unit, warn }: { values: (number | null)[]; label: string; unit: string; warn?: boolean }) {
  // A rate needs two snapshots: until then a value is unknown, not zero.
  const values = all.filter((value): value is number => value !== null);
  const width = 120;
  const height = 28;
  const max = Math.max(1e-9, ...values);
  const points = values.map((value, index) => `${values.length < 2 ? width : (index / (values.length - 1)) * width},${height - 2 - (value / max) * (height - 4)}`).join(" ");
  const latest = values.at(-1);
  return (
    <div className={`status-spark${warn ? " warn" : ""}`}>
      <span>{label}</span>
      <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`${label}: ${number(latest, 1)} ${unit} now, peak ${number(max, 1)} ${unit} in the last five minutes`}>
        {values.length > 1 ? (
          <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        ) : (
          <text x={width / 2} y={height / 2 + 3} textAnchor="middle" className="status-spark-wait">collecting…</text>
        )}
      </svg>
      <b>{number(latest, latest !== undefined && latest < 10 ? 1 : 0)}<small> {unit}</small></b>
    </div>
  );
}

function ProcessCard({ process, history }: { process: Snapshot; history: Point[] }) {
  const routes = Object.entries(process.http.routes).sort(([, left], [, right]) => right.count - left.count).slice(0, 8);
  const lag = process.loop_lag_ms;
  const lagTone = lag.p99 >= LAG_BAD_MS ? "bad" : lag.p99 >= LAG_WARN_MS ? "warn" : "ok";
  const storage = process.storage;
  const writers: [string, (Writer & { dropped?: number }) | undefined][] = storage ? [["Trades", storage], ["Order book", storage.orderbook], ["Depth", storage.depth]] : [];
  return (
    <article className="status-card">
      <header>
        <b className={`status-role ${process.role}`}>{process.role}</b>
        <span className="muted">{process.host} · pid {process.pid} · up {uptime(process.uptime_s)}</span>
        <span className={`status-pill ${lagTone}`} data-tip="How late the event loop wakes up (99th percentile over the last minute). Live sockets and requests wait this long on top of their own work.">
          loop lag p99 {number(lag.p99, 1)} ms
        </span>
      </header>
      <div className="status-sparks">
        <Sparkline values={history.map((point) => point.cpu)} label="CPU" unit="% core" />
        <Sparkline values={history.map((point) => point.requests)} label="Requests" unit="/s" />
        <Sparkline values={history.map((point) => point.queries)} label="ClickHouse" unit="q/s" />
        <Sparkline values={history.map((point) => point.lag)} label="Loop lag p99" unit="ms" warn={lagTone !== "ok"} />
        {process.role === "ingester" && <Sparkline values={history.map((point) => point.inserted)} label="Trades stored" unit="/s" />}
      </div>
      <dl className="status-facts">
        <div><dt>Memory</dt><dd>{number(process.rss_mib)} MiB</dd></div>
        <div><dt>Live sockets</dt><dd>{number(process.sockets.open)}{process.sockets.closed_behind ? ` · ${process.sockets.closed_behind} closed behind` : ""}</dd></div>
        <div><dt>In flight</dt><dd>{number(process.http.in_flight)} requests</dd></div>
        <div><dt>Errors</dt><dd className={process.http.errors ? "warn" : ""}>{number(process.http.errors)} server · {number(process.clickhouse.errors)} ClickHouse</dd></div>
        <div><dt>Shared results</dt><dd data-tip="Identical live requests answered from one computation (counted since start).">{number(process.shared.hits)} of {number(process.shared.hits + process.shared.misses)}</dd></div>
        {process.live && <div><dt>Live messages</dt><dd>{number(process.live.received)} in · {number(process.live.delivered)} out</dd></div>}
      </dl>
      {process.feeds && Object.keys(process.feeds).length > 0 && (
        <table className="status-table">
          <thead><tr><th>Market</th><th>Feed</th><th>Last trade</th><th>Gaps</th><th>Backfill</th></tr></thead>
          <tbody>
            {Object.entries(process.feeds).map(([market, feed]) => {
              const last = age(feed.last_trade_time);
              return (
                <tr key={market}>
                  <td>{market.split(":")[1] ?? market}</td>
                  <td className={feed.connected ? "ok" : "bad"}>{feed.connected ? "connected" : "disconnected"}</td>
                  <td className={last !== null && last > 15 ? "warn" : ""}>{last === null ? "—" : `${number(last, 1)} s ago`}</td>
                  <td>{number(feed.gaps_detected)}</td>
                  <td>{feed.backfill_pending_ranges ? `${feed.backfill_pending_ranges} pending` : "none"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {writers.length > 0 && (
        <table className="status-table">
          <thead><tr><th>Writer</th><th>Queue</th><th>Stored</th><th>Failures</th><th>Dropped</th></tr></thead>
          <tbody>
            {writers.map(([name, writer]) => (
              <tr key={name}>
                <td>{name}</td>
                <td className={(writer?.queue_depth ?? 0) > (writer?.queue_capacity ?? Infinity) * 0.5 ? "warn" : ""}>{number(writer?.queue_depth)} / {number(writer?.queue_capacity)}</td>
                <td>{number(writer?.inserted)}</td>
                <td className={writer?.insert_failures ? "warn" : ""}>{number(writer?.insert_failures)}</td>
                <td className={writer?.dropped ? "warn" : ""}>{writer?.dropped === undefined ? "—" : number(writer.dropped)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {routes.length > 0 && (
        <table className="status-table">
          <thead><tr><th>Route</th><th>Requests</th><th>p50</th><th>p95</th><th>5xx</th></tr></thead>
          <tbody>
            {routes.map(([route, stats]) => (
              <tr key={route}>
                <td className="mono">{route}</td>
                <td>{number(stats.count)}</td>
                <td>{number(stats.p50_ms)} ms</td>
                <td className={stats.p95_ms > 1_000 ? "warn" : ""}>{number(stats.p95_ms)} ms</td>
                <td className={stats.errors ? "warn" : ""}>{number(stats.errors)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}

/** Every backend process's load and health, refreshed every 5 s. Admins only. */
export default function StatusPage() {
  const [processes, setProcesses] = useState<Snapshot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [updated, setUpdated] = useState<Date | null>(null);
  const history = useRef(new Map<string, Point[]>());
  // The ingester's stored-trade counter at the previous snapshot, for its rate.
  const insertedBefore = useRef(new Map<string, { total: number; at: number }>());

  useEffect(() => {
    let active = true;
    const load = () => {
      if (document.hidden) return;
      apiJson<{ processes: Snapshot[] }>("/api/v1/admin/metrics", { cache: "no-store" })
        .then((body) => {
          if (!active) return;
          for (const process of body.processes) {
            const points = history.current.get(process.id) ?? [];
            const previous = points.at(-1);
            if (previous?.at === process.at) continue;
            const insertedTotal = process.storage?.inserted;
            const before = insertedBefore.current.get(process.id);
            const inserted = insertedTotal !== undefined && before ? (insertedTotal - before.total) / Math.max(1, process.at - before.at) : null;
            if (insertedTotal !== undefined) insertedBefore.current.set(process.id, { total: insertedTotal, at: process.at });
            points.push({ at: process.at, cpu: process.rates.cpu_pct ?? 0, requests: process.rates.requests_per_s ?? 0, lag: process.loop_lag_ms.p99, queries: process.rates.queries_per_s ?? 0, inserted });
            history.current.set(process.id, points.slice(-HISTORY));
          }
          setProcesses(body.processes);
          setError(null);
          setUpdated(new Date());
        })
        .catch((reason: unknown) => {
          if (!active) return;
          if (reason instanceof ApiError && reason.status === 403) setForbidden(true);
          else setError(failureMessage(reason, "status"));
        });
    };
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const list = processes ?? [];
  const total = (pick: (process: Snapshot) => number | undefined) => list.reduce((sum, process) => sum + (pick(process) ?? 0), 0);
  const worstLag = Math.max(0, ...list.map((process) => process.loop_lag_ms.p99));

  return (
    <main className="status-page">
      <header className="status-head">
        <div>
          <Link href="/terminal" className="muted">← Terminal</Link>
          <h1>System status</h1>
          <p className="muted">Every backend process, refreshed every 5 s{updated ? ` · updated ${updated.toLocaleTimeString([], { hour12: false })}` : ""}. Sparklines show the last five minutes.</p>
        </div>
      </header>
      {forbidden ? (
        <p className="status-note">This page is for admins. An account becomes an admin through <code>ADMIN_EMAILS</code> in the server&apos;s <code>.env</code> (or the <code>admin</code> role).</p>
      ) : (
        <>
          {error && <p className="status-note warn">{error}</p>}
          <section className="status-tiles" aria-label="Totals">
            <div><span>Processes</span><b>{processes ? list.length : "—"}</b><small>{list.map((process) => process.role).join(" · ")}</small></div>
            <div><span>Requests</span><b>{number(total((process) => process.rates.requests_per_s), 1)}<small>/s</small></b><small>{number(total((process) => process.rates.errors_per_s), 2)} errors/s</small></div>
            <div><span>Live sockets</span><b>{number(total((process) => process.sockets.open))}</b><small>across api copies</small></div>
            <div><span>ClickHouse</span><b>{number(total((process) => process.rates.queries_per_s), 1)}<small> q/s</small></b><small>{number(total((process) => process.rates.query_load), 2)} cores waiting</small></div>
            <div className={worstLag >= LAG_BAD_MS ? "bad" : worstLag >= LAG_WARN_MS ? "warn" : ""}><span>Worst loop lag</span><b>{number(worstLag, 1)}<small> ms</small></b><small>p99, last minute</small></div>
          </section>
          {processes && !list.length && <p className="status-note">No process has published a snapshot yet (they do every 5 s).</p>}
          <div className="status-grid">
            {list.map((process) => <ProcessCard key={process.id} process={process} history={history.current.get(process.id) ?? []} />)}
          </div>
        </>
      )}
    </main>
  );
}

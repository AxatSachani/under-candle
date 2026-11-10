"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { EquityChart } from "../components/equity-chart";
import { UserMenu } from "../components/user-menu";
import { apiFetch, apiJson, failureMessage } from "../lib/api";
import { SIGNAL_LABELS, isMarketList, rowSizeLabel, toLocalInput } from "../components/footprint-data";
import type { Market, SignalKind } from "../components/footprint-types";
import { isTuningText, tuningLabel, type Tunable } from "../components/signal-tuning";
import { loadTunables } from "../components/signal-tuning-dialog";

const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h"] as const;
const KINDS = Object.keys(SIGNAL_LABELS) as SignalKind[];
const PRESETS = [
  { label: "24 h", hours: 24 },
  { label: "3 days", hours: 72 },
  { label: "7 days", hours: 168 },
  { label: "30 days", hours: 720 },
];

type Interval95 = [number, number] | null;
type HorizonStats = {
  count: number;
  hit_rate: number | null;
  hit_rate_95: Interval95;
  mean_move: number | null;
  mean_move_95: Interval95;
  median_move: number | null;
  mean_move_bps: number | null;
  mean_mfe: number | null;
  mean_mae: number | null;
  small_sample: boolean;
};
type SignalStats = {
  coverage: Coverage;
  horizons: number[];
  method: string;
  disclaimer: string;
  groups: { kind: SignalKind | "all"; direction: "bullish" | "bearish"; signals: number; horizons: Record<string, HorizonStats> }[];
  baseline: Record<"bullish" | "bearish", Record<string, HorizonStats>>;
};
type Coverage = { start: string; end: string; bars: number; traded_bars: number; data_gaps: number; data_gap_seconds: number; gap_detection: string };
type Summary = {
  trades: number;
  wins: number;
  losses: number;
  win_rate: number | null;
  win_rate_95: Interval95;
  gross: string;
  fees: string;
  net: string;
  average_risk: string | null;
  average_net: string | null;
  average_win: string | null;
  average_loss: string | null;
  profit_factor: string | null;
  expectancy_r: number | null;
  expectancy_r_95: Interval95;
  max_drawdown: string;
  max_drawdown_r: number;
  longest_losing_streak: number;
  average_bars_held: number | null;
  exit_reasons: Record<string, number>;
  small_sample: boolean;
};
type GroupRow = { group: string; trades: number; win_rate: number | null; win_rate_95: Interval95; net: string; expectancy_r: number | null; profit_factor: string | null; small_sample: boolean };
type TradeRow = {
  signal_kind: SignalKind;
  signal_time: string;
  signal_price: string;
  mtf: string;
  side: "long" | "short";
  entry_time: string;
  entry_price: string;
  stop: string;
  target: string | null;
  exit_time: string;
  exit_price: string;
  exit_reason: string;
  risk: string;
  net: string;
  r: string;
  mfe: string;
  mae: string;
  bars_held: number;
};
type Backtest = {
  coverage: Coverage;
  signals_in_range: number;
  signals_considered: number;
  skipped: Record<string, number>;
  summary: Summary;
  breakdown: Record<"kind" | "side" | "mtf", GroupRow[]>;
  equity_curve: { time: string; net: string; r: string }[];
  trades: TradeRow[];
  trades_truncated: boolean;
  assumptions: string[];
  disclaimer: string;
};

const percent = (value: number | null | undefined) => (value === null || value === undefined ? "—" : `${(value * 100).toFixed(1)}%`);
const range95 = (value: Interval95, format: (item: number) => string) => (value ? `${format(value[0])} – ${format(value[1])}` : "—");
const money = (value: string | number | null | undefined, digits = 0) => {
  if (value === null || value === undefined) return "—";
  const number = Number(value);
  return `${number > 0 ? "+" : number < 0 ? "−" : ""}$${Math.abs(number).toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits })}`;
};
const plain = (value: number | null | undefined, digits = 2) => (value === null || value === undefined ? "—" : value.toFixed(digits));
const timeFormat = new Intl.DateTimeFormat([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const SKIP_TEXT: Record<string, string> = {
  already_in_position: "a position was already open",
  data_gap: "the holding window overlaps a data gap",
  not_enough_data_after: "not enough data after the signal",
  no_trade_after_signal: "no trade in the bar after the signal",
  entry_beyond_stop: "entry was already beyond the stop",
  signal_bar_missing: "signal bar had no trades",
};
const KIND_LABEL = (kind: string) => (kind === "all" ? "All signals" : SIGNAL_LABELS[kind as SignalKind]?.name ?? kind);

type BacktestRequestBody = {
  exchange: string;
  /** Absent in runs saved before several markets were recorded (BTCUSDT). */
  symbol?: string;
  interval: string;
  aggregation: string;
  start: string;
  end: string;
  kinds: SignalKind[];
  sides: ("long" | "short")[];
  mtf_filter: "any" | "with" | "not_against";
  stop_mode: "signal" | "fixed";
  stop_distance: string;
  target_r: string;
  target_fill: "through" | "touch";
  max_hold_bars: number;
  fee_bps: string;
  slippage_ticks: number;
  /** The signal thresholds (absent in runs saved before signal tuning: the defaults). */
  tuning?: string;
};

type SavedRun = { id: string; name: string; created_at: string; request: BacktestRequestBody; summary: Record<string, unknown> & { trades?: number; win_rate?: number; expectancy_r?: number; net?: string } };

export default function Research() {
  const [markets, setMarkets] = useState<Market[]>([]);
  const [exchange, setExchange] = useState("BINANCE_USDM");
  const [symbol, setSymbol] = useState("BTCUSDT");
  const asset = symbol.replace(/(USDT|USDC|BUSD|USD)$/, "") || symbol;
  const [interval, setIntervalValue] = useState<(typeof INTERVALS)[number]>("5m");
  const [aggregation, setAggregation] = useState("1");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [tab, setTab] = useState<"stats" | "backtest">("backtest");
  const [horizons, setHorizons] = useState("1,3,5,10,20");
  const [kinds, setKinds] = useState<SignalKind[]>(KINDS);
  const [sides, setSides] = useState<("long" | "short")[]>(["long", "short"]);
  const [mtf, setMtf] = useState<"any" | "with" | "not_against">("any");
  const [stopMode, setStopMode] = useState<"signal" | "fixed">("signal");
  const [stopDistance, setStopDistance] = useState("10");
  const [targetR, setTargetR] = useState("2");
  const [targetFill, setTargetFill] = useState<"through" | "touch">("through");
  const [maxHold, setMaxHold] = useState("10");
  const [feeBps, setFeeBps] = useState("5");
  const [slippage, setSlippage] = useState("0");
  // The signal thresholds: the account's (set in the terminal), or a restored run's.
  const [tuning, setTuning] = useState("");
  const [accountTuning, setAccountTuning] = useState("");
  const [tunables, setTunables] = useState<Tunable[]>([]);
  const [stats, setStats] = useState<SignalStats | null>(null);
  const [backtest, setBacktest] = useState<Backtest | null>(null);
  const [equityUnit, setEquityUnit] = useState<"$" | "R">("R");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedRun[]>([]);
  const [saving, setSaving] = useState(false);

  const loadSaved = async () => {
    try {
      const response = await apiFetch("/api/v1/me/backtests", { cache: "no-store" });
      if (response.ok) setSaved(((await response.json()) as { backtests: SavedRun[] }).backtests);
    } catch {
      // Saved runs are optional.
    }
  };
  useEffect(() => {
    void loadSaved();
    void apiJson<{ settings?: { signalTuning?: unknown } }>("/api/v1/me/settings", { cache: "no-store" })
      .then((body) => {
        const saved = body.settings?.signalTuning;
        if (isTuningText(saved)) {
          setTuning(saved);
          setAccountTuning(saved);
        }
      })
      .catch((failure: unknown) => failureMessage(failure, "settings"));
    loadTunables().then(setTunables).catch(() => undefined);
  }, []);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (query.get("exchange")) setExchange(query.get("exchange") as string);
    if (query.get("symbol")) setSymbol((query.get("symbol") as string).toUpperCase());
    const linked = query.get("interval") as (typeof INTERVALS)[number] | null;
    if (linked && INTERVALS.includes(linked)) setIntervalValue(linked);
    if (query.get("aggregation")) setAggregation(query.get("aggregation") as string);
    const now = Date.now();
    setEnd(toLocalInput(now));
    setStart(toLocalInput(now - 72 * 3_600_000));
    // The market list is needed for every request: retried (2 s, 4 s, … up to 15 s apart) until it arrives.
    let active = true;
    let timer = 0;
    const loadMarkets = async (attempt: number) => {
      try {
        const body = await apiJson<{ markets?: unknown }>(`/api/v1/markets`, { cache: "no-store" });
        if (active && isMarketList(body.markets)) setMarkets(body.markets);
      } catch (failure) {
        failureMessage(failure, "markets");
        if (active) timer = window.setTimeout(() => void loadMarkets(attempt + 1), Math.min(15_000, 2_000 * 2 ** attempt));
      }
    };
    void loadMarkets(0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  const market = markets.find((item) => item.exchange === exchange && item.symbol === symbol);
  // A link to a market that is no longer recorded falls back to the first one.
  useEffect(() => {
    if (markets.length && !market) {
      setExchange(markets[0].exchange);
      setSymbol(markets[0].symbol);
    }
  }, [markets, market]);
  useEffect(() => {
    if (market && !market.display_aggregations.includes(aggregation)) setAggregation(market.display_aggregation_default);
  }, [market, aggregation]);

  const toggle = <T,>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((value) => value !== item) : [...list, item]);
  const iso = (local: string) => new Date(local).toISOString();

  const backtestRequest = (): BacktestRequestBody => ({
    exchange, symbol, interval, aggregation, start: iso(start), end: iso(end), kinds, sides, mtf_filter: mtf,
    stop_mode: stopMode, stop_distance: stopDistance, target_r: targetR, target_fill: targetFill,
    max_hold_bars: Number(maxHold), fee_bps: feeBps, slippage_ticks: Number(slippage), tuning,
  });

  const saveRun = async () => {
    if (!backtest) return;
    setSaving(true);
    try {
      const request = backtestRequest();
      const name = `${interval} · ${kinds.length === KINDS.length ? "all signals" : kinds.map((kind) => SIGNAL_LABELS[kind].name).join(", ")} · ${targetR}R`;
      await apiJson("/api/v1/me/backtests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, request, summary: backtest.summary }),
      });
      await loadSaved();
    } catch (failure) {
      setError(`Couldn't save the run. ${failureMessage(failure, "save run")}`);
    } finally {
      setSaving(false);
    }
  };

  const applyRun = (request: BacktestRequestBody) => {
    setTab("backtest");
    setExchange(request.exchange);
    setSymbol(request.symbol ?? "BTCUSDT");
    if (INTERVALS.includes(request.interval as (typeof INTERVALS)[number])) setIntervalValue(request.interval as (typeof INTERVALS)[number]);
    setAggregation(request.aggregation);
    setTuning(request.tuning ?? "");
    setStart(toLocalInput(Date.parse(request.start)));
    setEnd(toLocalInput(Date.parse(request.end)));
    setKinds(request.kinds);
    setSides(request.sides);
    setMtf(request.mtf_filter);
    setStopMode(request.stop_mode);
    setStopDistance(String(request.stop_distance));
    setTargetR(String(request.target_r));
    setTargetFill(request.target_fill);
    setMaxHold(String(request.max_hold_bars));
    setFeeBps(String(request.fee_bps));
    setSlippage(String(request.slippage_ticks));
  };

  const deleteRun = async (id: string) => {
    await apiFetch(`/api/v1/me/backtests/${id}`, { method: "DELETE" }).catch(() => undefined);
    await loadSaved();
  };

  const run = async () => {
    if (!start || !end) return;
    setBusy(true);
    setError(null);
    try {
      if (tab === "stats") {
        const parameters = new URLSearchParams({ exchange, symbol, interval, aggregation, start: iso(start), end: iso(end), horizons });
        if (tuning) parameters.set("tuning", tuning);
        setStats(await apiJson<SignalStats>(`/api/v1/research/signal-stats?${parameters.toString()}`, { cache: "no-store" }));
      } else {
        setBacktest(await apiJson<Backtest>(`/api/v1/research/backtest`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(backtestRequest()),
        }));
      }
    } catch (failure) {
      setError(failureMessage(failure, "research"));
    } finally {
      setBusy(false);
    }
  };

  const equity = useMemo(
    () =>
      (backtest?.equity_curve ?? []).map((point, index) => {
        const trade = backtest?.trades[backtest.trades.length - backtest.equity_curve.length + index];
        return {
          time: point.time,
          value: Number(equityUnit === "R" ? point.r : point.net),
          label: trade ? `${SIGNAL_LABELS[trade.signal_kind].name} ${trade.side} · ${trade.exit_reason} ${Number(trade.r) > 0 ? "+" : ""}${Number(trade.r).toFixed(2)}R` : "",
        };
      }),
    [backtest, equityUnit],
  );
  const replayLink = (trade: TradeRow) =>
    `/terminal?exchange=${exchange}&symbol=${symbol}&interval=${interval}&aggregation=${aggregation}&replay=${encodeURIComponent(trade.entry_time)}&price=${trade.signal_price}`;

  return (
    <main className="research">
      <header className="research-head">
        <div>
          <a className="nav-link" href="/terminal">← Terminal</a>
          <h1>Research</h1>
          <p className="muted">Signal statistics and rule-based backtests on stored trades. Past results only; nothing here is advice and no orders are placed.</p>
        </div>
        <UserMenu />
      </header>

      <section className="research-panel">
        <div className="research-row">
          <label>Market
            <select
              value={`${exchange}:${symbol}`}
              onChange={(event) => {
                const [nextExchange, nextSymbol] = event.target.value.split(":");
                setExchange(nextExchange);
                setSymbol(nextSymbol);
              }}
            >
              {(markets.length ? markets : [{ exchange, symbol, label: exchange } as Market]).map((item) => (
                <option key={`${item.exchange}:${item.symbol}`} value={`${item.exchange}:${item.symbol}`}>{item.symbol} · {item.label}</option>
              ))}
            </select>
          </label>
          <label>Bars
            <select value={interval} onChange={(event) => setIntervalValue(event.target.value as (typeof INTERVALS)[number])}>
              {INTERVALS.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <label title="Footprint row size used by the signal detectors">Row size
            <select value={aggregation} onChange={(event) => setAggregation(event.target.value)}>
              {(market?.display_aggregations ?? [aggregation]).map((value) => <option key={value} value={value}>{rowSizeLabel(value)}</option>)}
            </select>
          </label>
          <label>From<input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} /></label>
          <label>To<input type="datetime-local" value={end} max={toLocalInput(Date.now())} onChange={(event) => setEnd(event.target.value)} /></label>
          <div className="segmented" role="group" aria-label="Range presets">
            {PRESETS.map((preset) => (
              <button key={preset.label} type="button" onClick={() => { const now = Date.now(); setEnd(toLocalInput(now)); setStart(toLocalInput(now - preset.hours * 3_600_000)); }}>
                {preset.label}
              </button>
            ))}
          </div>
        </div>
        <div className="segmented research-tabs" role="tablist">
          <button role="tab" type="button" aria-selected={tab === "backtest"} className={tab === "backtest" ? "active" : ""} onClick={() => setTab("backtest")}>Strategy backtest</button>
          <button role="tab" type="button" aria-selected={tab === "stats"} className={tab === "stats" ? "active" : ""} onClick={() => setTab("stats")}>Signal statistics</button>
        </div>
        <p className="research-tuning" data-tip={tuning ? tuningLabel(tuning, tunables) || tuning : undefined}>
          Signal settings: {tuning ? <strong>tuned</strong> : "default"}
          {tuning && tunables.length > 0 && <span> · {tuningLabel(tuning, tunables)}</span>}
          {tuning !== accountTuning
            ? <> · from the restored run <button type="button" className="link-button" onClick={() => setTuning(accountTuning)}>use my current settings</button></>
            : <> · set them in the terminal (Signals → Tune…)</>}
        </p>

        {tab === "backtest" ? (
          <div className="research-form">
            <fieldset className="chips">
              <legend>Enter on</legend>
              {KINDS.map((kind) => (
                <button key={kind} type="button" aria-pressed={kinds.includes(kind)} className={kinds.includes(kind) ? "active" : ""} onClick={() => setKinds((list) => toggle(list, kind))}>{SIGNAL_LABELS[kind].name}</button>
              ))}
            </fieldset>
            <fieldset className="chips">
              <legend>Sides</legend>
              {(["long", "short"] as const).map((value) => (
                <button key={value} type="button" aria-pressed={sides.includes(value)} className={sides.includes(value) ? "active" : ""} onClick={() => setSides((list) => toggle(list, value))}>
                  {value === "long" ? "Long (bullish signals)" : "Short (bearish signals)"}
                </button>
              ))}
            </fieldset>
            <div className="research-row">
              <label title="Higher-timeframe delta of the previous completed higher bar">Higher timeframe
                <select value={mtf} onChange={(event) => setMtf(event.target.value as typeof mtf)}>
                  <option value="any">any</option>
                  <option value="not_against">not against</option>
                  <option value="with">with only</option>
                </select>
              </label>
              <label>Stop
                <select value={stopMode} onChange={(event) => setStopMode(event.target.value as typeof stopMode)}>
                  <option value="signal">beyond signal bar</option>
                  <option value="fixed">fixed from entry</option>
                </select>
              </label>
              <label>{stopMode === "signal" ? "Buffer ($)" : "Distance ($)"}<input inputMode="decimal" value={stopDistance} onChange={(event) => setStopDistance(event.target.value)} /></label>
              <label title="0 = no target (time exit only)">Target (R)<input inputMode="decimal" value={targetR} onChange={(event) => setTargetR(event.target.value)} /></label>
              <label title="Through: a trade must print beyond the target (queue position is unknown)">Target fill
                <select value={targetFill} onChange={(event) => setTargetFill(event.target.value as typeof targetFill)}>
                  <option value="through">trade-through</option>
                  <option value="touch">touch</option>
                </select>
              </label>
              <label>Max hold (bars)<input inputMode="numeric" value={maxHold} onChange={(event) => setMaxHold(event.target.value)} /></label>
              <label title="Charged on entry and on exit, as basis points of notional. Set it to your own fee tier.">Fee / side (bps)<input inputMode="decimal" value={feeBps} onChange={(event) => setFeeBps(event.target.value)} /></label>
              <label title="Adverse ticks added to entries and stop/time exits">Slippage (ticks)<input inputMode="numeric" value={slippage} onChange={(event) => setSlippage(event.target.value)} /></label>
            </div>
          </div>
        ) : (
          <div className="research-row">
            <label title="Bars after the signal at which the move is measured">Horizons (bars)<input value={horizons} onChange={(event) => setHorizons(event.target.value)} /></label>
          </div>
        )}
        <div className="research-actions">
          <button type="button" className="run" onClick={() => void run()} disabled={busy || !kinds.length || !sides.length}>
            {busy ? "Running…" : tab === "backtest" ? "Run backtest" : "Compute statistics"}
          </button>
          {tab === "backtest" && backtest && (
            <button type="button" className="secondary" onClick={() => void saveRun()} disabled={saving}>{saving ? "Saving…" : "Save run"}</button>
          )}
          {error && <span className="form-error" role="alert">{error}</span>}
        </div>
      </section>

      {tab === "backtest" && saved.length > 0 && (
        <section className="research-panel saved-runs">
          <h2>Saved runs</h2>
          <table>
            <thead><tr><th>Name</th><th>Period</th><th>Trades</th><th>Win rate</th><th>Expectancy</th><th>Net $/coin</th><th /></tr></thead>
            <tbody>
              {saved.map((item) => (
                <tr key={item.id}>
                  <td>{item.name || "Backtest"}<small>{new Date(item.created_at).toLocaleString([], { hour12: false })}{item.request.tuning ? " · tuned signals" : ""}</small></td>
                  <td>{new Date(item.request.start).toLocaleDateString()} – {new Date(item.request.end).toLocaleDateString()}</td>
                  <td>{String(item.summary.trades ?? "—")}</td>
                  <td>{typeof item.summary.win_rate === "number" ? `${(item.summary.win_rate * 100).toFixed(1)}%` : "—"}</td>
                  <td>{typeof item.summary.expectancy_r === "number" ? `${item.summary.expectancy_r.toFixed(2)}R` : "—"}</td>
                  <td>{String(item.summary.net ?? "—")}</td>
                  <td className="actions">
                    <button type="button" onClick={() => applyRun(item.request)}>Load</button>
                    <button type="button" onClick={() => void deleteRun(item.id)} aria-label="Delete saved run">✕</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {tab === "backtest" && backtest && <BacktestResults result={backtest} equity={equity} unit={equityUnit} setUnit={setEquityUnit} replayLink={replayLink} asset={asset} />}
      {tab === "stats" && stats && <StatsResults stats={stats} />}
    </main>
  );
}

function CoverageNote({ coverage }: { coverage: Coverage }) {
  const hours = coverage.data_gap_seconds / 3600;
  return (
    <p className="muted">
      {timeFormat.format(new Date(coverage.start))} – {timeFormat.format(new Date(coverage.end))} · {coverage.bars} bars ({coverage.traded_bars} with trades) ·{" "}
      {coverage.data_gaps ? `${coverage.data_gaps} data gaps (${hours >= 1 ? `${hours.toFixed(1)} h` : `${Math.round(coverage.data_gap_seconds)} s`}) excluded` : "no data gaps"} · gaps: {coverage.gap_detection}
    </p>
  );
}

function BacktestResults({ result, equity, unit, setUnit, replayLink, asset }: {
  asset: string;
  result: Backtest;
  equity: { time: string; value: number; label: string }[];
  unit: "$" | "R";
  setUnit: (unit: "$" | "R") => void;
  replayLink: (trade: TradeRow) => string;
}) {
  const summary = result.summary;
  const skipped = Object.entries(result.skipped);
  return (
    <section className="research-results">
      <CoverageNote coverage={result.coverage} />
      {summary.small_sample && (
        <p className="warning-banner">Only {summary.trades} trades: too few to tell skill from luck. Treat these numbers as anecdotes, and test a longer range.</p>
      )}
      <div className="tiles">
        <div><label>Trades</label><b>{summary.trades}</b><small>{summary.wins} won · {summary.losses} lost</small></div>
        <div><label>Win rate</label><b>{percent(summary.win_rate)}</b><small>95%: {range95(summary.win_rate_95, (item) => percent(item))}</small></div>
        <div><label>Expectancy</label><b className={(summary.expectancy_r ?? 0) >= 0 ? "green" : "red"}>{summary.expectancy_r === null ? "—" : `${summary.expectancy_r > 0 ? "+" : ""}${summary.expectancy_r.toFixed(2)}R`}</b><small>95%: {range95(summary.expectancy_r_95, (item) => `${item.toFixed(2)}R`)}</small></div>
        <div><label>Net / 1 {asset}</label><b className={Number(summary.net) >= 0 ? "green" : "red"}>{money(summary.net)}</b><small>gross {money(summary.gross)} · fees −${Math.round(Number(summary.fees)).toLocaleString("en-US")}</small></div>
        <div><label>Profit factor</label><b>{summary.profit_factor ? Number(summary.profit_factor).toFixed(2) : "—"}</b><small>avg win {money(summary.average_win)} · loss {money(summary.average_loss)}</small></div>
        <div><label>Max drawdown</label><b>{money(-Number(summary.max_drawdown))}</b><small>{summary.max_drawdown_r.toFixed(1)}R · {summary.longest_losing_streak} losses in a row</small></div>
        <div><label>Average risk</label><b>{summary.average_risk ? `$${Number(summary.average_risk).toFixed(1)}` : "—"}</b><small>held {plain(summary.average_bars_held, 1)} bars on average</small></div>
        <div><label>Exits</label><b>{Object.entries(summary.exit_reasons).map(([reason, count]) => `${count} ${reason}`).join(" · ") || "—"}</b><small>{result.signals_considered} of {result.signals_in_range} signals matched</small></div>
      </div>

      <div className="research-card">
        <header>
          <h2>Cumulative result</h2>
          <div className="segmented" role="radiogroup" aria-label="Unit">
            {(["R", "$"] as const).map((value) => (
              <button key={value} type="button" role="radio" aria-checked={unit === value} className={unit === value ? "active" : ""} onClick={() => setUnit(value)}>{value === "R" ? "R multiples" : `$ per ${asset}`}</button>
            ))}
          </div>
        </header>
        <EquityChart points={equity} unit={unit} />
      </div>

      {skipped.length > 0 && (
        <p className="muted">Not traded: {skipped.map(([reason, count]) => `${count} because ${SKIP_TEXT[reason] ?? reason}`).join(" · ")}.</p>
      )}

      <div className="research-grid">
        {(["kind", "side", "mtf"] as const).map((name) => (
          <div className="research-card" key={name}>
            <h2>By {name === "kind" ? "signal" : name === "side" ? "side" : "higher-timeframe agreement"}</h2>
            <table className="data-table">
              <thead><tr><th>{name === "mtf" ? "HTF flow" : name}</th><th>Trades</th><th>Win rate</th><th>Exp.</th><th>Net</th></tr></thead>
              <tbody>
                {result.breakdown[name].map((row) => (
                  <tr key={row.group} className={row.small_sample ? "small" : ""}>
                    <td>{name === "kind" ? KIND_LABEL(row.group) : row.group}</td>
                    <td>{row.trades}</td>
                    <td title={`95%: ${range95(row.win_rate_95, (item) => percent(item))}`}>{percent(row.win_rate)}</td>
                    <td className={(row.expectancy_r ?? 0) >= 0 ? "green" : "red"}>{row.expectancy_r === null ? "—" : `${row.expectancy_r.toFixed(2)}R`}</td>
                    <td>{money(row.net)}</td>
                  </tr>
                ))}
                {!result.breakdown[name].length && <tr><td colSpan={5}>No trades</td></tr>}
              </tbody>
            </table>
          </div>
        ))}
      </div>
      <p className="muted">Faded rows have fewer than 30 trades.</p>

      <div className="research-card">
        <h2>Trades{result.trades_truncated ? " (latest 2,000)" : ""}</h2>
        <div className="table-scroll">
          <table className="data-table trades">
            <thead>
              <tr><th>Signal</th><th>Side</th><th>Entry</th><th>Price</th><th>Stop</th><th>Target</th><th>Exit</th><th>Price</th><th>Why</th><th>R</th><th>Net $</th><th>MFE / MAE</th><th /></tr>
            </thead>
            <tbody>
              {[...result.trades].reverse().map((trade) => (
                <tr key={`${trade.signal_time}|${trade.signal_kind}|${trade.side}`}>
                  <td>{SIGNAL_LABELS[trade.signal_kind].name}<small>HTF {trade.mtf}</small></td>
                  <td className={trade.side === "long" ? "green" : "red"}>{trade.side}</td>
                  <td>{timeFormat.format(new Date(trade.entry_time))}</td>
                  <td>{Number(trade.entry_price).toFixed(1)}</td>
                  <td>{Number(trade.stop).toFixed(1)}</td>
                  <td>{trade.target ? Number(trade.target).toFixed(1) : "—"}</td>
                  <td>{timeFormat.format(new Date(trade.exit_time))}</td>
                  <td>{Number(trade.exit_price).toFixed(1)}</td>
                  <td>{trade.exit_reason}</td>
                  <td className={Number(trade.r) >= 0 ? "green" : "red"}>{Number(trade.r).toFixed(2)}</td>
                  <td>{money(trade.net, 1)}</td>
                  <td>{Number(trade.mfe).toFixed(0)} / {Number(trade.mae).toFixed(0)}</td>
                  <td><a href={replayLink(trade)} title="Open the terminal paused at the entry; press Play to watch the trade">Replay ↗</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <details className="research-card">
        <summary>Assumptions</summary>
        <ul>{result.assumptions.map((item) => <li key={item}>{item}</li>)}</ul>
      </details>
      <p className="muted">{result.disclaimer}</p>
    </section>
  );
}

function StatsResults({ stats }: { stats: SignalStats }) {
  const horizons = stats.horizons.map(String);
  const cell = (item: HorizonStats | undefined, baseline: HorizonStats | undefined) => {
    if (!item || !item.count) return <td className="small">—</td>;
    const difference = item.hit_rate !== null && baseline?.hit_rate !== null && baseline?.hit_rate !== undefined ? item.hit_rate - baseline.hit_rate : null;
    // Only call it out when the 95% interval of the hit rate does not contain the baseline rate.
    const beyond = item.hit_rate_95 && baseline?.hit_rate !== null && baseline?.hit_rate !== undefined && (item.hit_rate_95[0] > baseline.hit_rate || item.hit_rate_95[1] < baseline.hit_rate);
    return (
      <td className={item.small_sample ? "small" : ""} title={`n=${item.count} · hit 95%: ${range95(item.hit_rate_95, (value) => percent(value))} · mean move ${plain(item.mean_move, 1)} (95%: ${range95(item.mean_move_95, (value) => value.toFixed(1))}) · median ${plain(item.median_move, 1)} · MFE ${plain(item.mean_mfe, 1)} / MAE ${plain(item.mean_mae, 1)}`}>
        <b>{percent(item.hit_rate)}</b>
        {difference !== null && <span className={beyond ? (difference > 0 ? "green" : "red") : "muted-inline"}> {difference >= 0 ? "+" : ""}{(difference * 100).toFixed(0)}pp</span>}
        <small>{item.mean_move !== null ? `${item.mean_move > 0 ? "+" : ""}${item.mean_move.toFixed(1)} $ · n ${item.count}` : ""}</small>
      </td>
    );
  };
  return (
    <section className="research-results">
      <CoverageNote coverage={stats.coverage} />
      <div className="research-card">
        <h2>How often price moved the signal&apos;s way</h2>
        <p className="muted">Each cell: hit rate after h bars, its difference from the baseline (coloured only when the 95% interval excludes the baseline), mean signed move in $ and the sample size. Hover a cell for intervals, median, MFE and MAE.</p>
        <div className="table-scroll">
          <table className="data-table stats-table">
            <thead><tr><th>Signal</th><th>Signals</th>{horizons.map((horizon) => <th key={horizon}>{horizon} bar{horizon === "1" ? "" : "s"}</th>)}</tr></thead>
            <tbody>
              {[...stats.groups].sort((left, right) => Number(right.kind === "all") - Number(left.kind === "all")).map((group) => (
                <tr key={`${group.kind}|${group.direction}`} className={group.kind === "all" ? "total" : ""}>
                  <td>{KIND_LABEL(group.kind)} <span className={group.direction === "bullish" ? "green" : "red"}>{group.direction === "bullish" ? "▲" : "▼"}</span></td>
                  <td>{group.signals}</td>
                  {horizons.map((horizon) => <Fragment key={horizon}>{cell(group.horizons[horizon], stats.baseline[group.direction][horizon])}</Fragment>)}
                </tr>
              ))}
              {(["bullish", "bearish"] as const).map((direction) => (
                <tr key={direction} className="baseline">
                  <td>Baseline: any bar, {direction === "bullish" ? "up" : "down"}</td>
                  <td>—</td>
                  {horizons.map((horizon) => <Fragment key={horizon}>{cell(stats.baseline[direction][horizon], undefined)}</Fragment>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <p className="muted">{stats.method}</p>
      <p className="muted">{stats.disclaimer}</p>
    </section>
  );
}

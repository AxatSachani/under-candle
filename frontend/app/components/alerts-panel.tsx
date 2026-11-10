"use client";

import { memo, useEffect, useState } from "react";
import { apiJson, failureMessage } from "../lib/api";
import { SIGNAL_LABELS } from "./footprint-data";
import type { AlertEvent, AlertRule, AlertRuleType, SignalKind } from "./footprint-types";

const TYPES: { value: AlertRuleType; label: string }[] = [
  { value: "price", label: "Price crosses a level" },
  { value: "large_order", label: "Large aggressive order" },
  { value: "signal", label: "Order-flow signal (bar close)" },
  { value: "bar_delta", label: "Bar delta (bar close)" },
  { value: "feed", label: "Feed goes silent" },
];
const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h"];
const KINDS = Object.keys(SIGNAL_LABELS) as SignalKind[];
const timeFormat = new Intl.DateTimeFormat([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export type AlertDraft = { type: AlertRuleType; price?: string };

/** BTCUSDT -> BTC: the unit a rule's quantities are counted in. */
const unitOf = (rule: AlertRule) => (rule.symbol ?? "BTCUSDT").replace(/(USDT|USDC|BUSD|USD)$/, "") || "BTC";

export function describeRule(rule: AlertRule): string {
  switch (rule.type) {
    case "price":
      return `Price ${rule.direction === "cross" ? "crosses" : `crosses ${rule.direction}`} ${rule.price}`;
    case "large_order":
      return `${rule.side === "BUY" ? "Buy" : rule.side === "SELL" ? "Sell" : "Buy or sell"} order ≥ ${rule.min_quantity} ${unitOf(rule)}`;
    case "signal": {
      const kinds = rule.kinds?.length === KINDS.length ? "Any signal" : (rule.kinds ?? []).map((kind) => SIGNAL_LABELS[kind].name).join(", ");
      const directions = rule.directions?.length === 2 ? "" : ` (${rule.directions?.[0]})`;
      const mtf = rule.mtf_filter === "with" ? " · with HTF only" : rule.mtf_filter === "not_against" ? " · not against HTF" : "";
      return `${kinds}${directions} on ${rule.interval} ${rule.aggregation ? `($${Number(rule.aggregation).toFixed(2)} rows)` : ""}${mtf}${rule.tuning ? " · tuned settings" : ""}`;
    }
    case "bar_delta":
      return `${rule.interval} bar closes with ${rule.side === "positive" ? "delta ≥ +" : rule.side === "negative" ? "delta ≤ −" : "|delta| ≥ "}${rule.threshold} ${unitOf(rule)}`;
    case "feed":
      return `No data for ${rule.stale_seconds}s`;
  }
}

/** Alert rules for the selected market, a form to add one, and the recent alert history. */
export const AlertsPanel = memo(function AlertsPanel({
  exchange,
  symbol,
  marketLabel,
  marketLabels,
  interval,
  aggregation,
  signalTuning = "",
  lastPrice,
  rules,
  events,
  draft,
  onChanged,
  notify,
  onNotifyChange,
}: {
  exchange: string;
  symbol: string;
  marketLabel: string;
  marketLabels: Record<string, string>;
  interval: string;
  aggregation: string;
  /** The terminal's signal thresholds: a new signal alert fires on these. */
  signalTuning?: string;
  lastPrice: number | null;
  rules: AlertRule[];
  events: AlertEvent[];
  /** A form to open pre-filled (e.g. from a right-click on the chart). */
  draft: (AlertDraft & { nonce: number }) | null;
  onChanged: () => void;
  notify: { sound: boolean; desktop: boolean };
  onNotifyChange: (value: { sound: boolean; desktop: boolean }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<AlertRuleType>("price");
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [direction, setDirection] = useState<"cross" | "above" | "below">("cross");
  const [minQuantity, setMinQuantity] = useState("5");
  const [side, setSide] = useState("any");
  const [ruleInterval, setRuleInterval] = useState(interval);
  const [kinds, setKinds] = useState<SignalKind[]>(KINDS);
  const [directions, setDirections] = useState<("bullish" | "bearish")[]>(["bullish", "bearish"]);
  const [mtf, setMtf] = useState<"any" | "with" | "not_against">("any");
  const [threshold, setThreshold] = useState("50");
  const [stale, setStale] = useState("30");
  const [repeat, setRepeat] = useState<"once" | "every">("every");
  const [cooldown, setCooldown] = useState("60");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!draft) return;
    setOpen(true);
    setType(draft.type);
    if (draft.price) {
      setPrice(draft.price);
      setRepeat("once");
    }
  }, [draft]);
  useEffect(() => setRuleInterval(interval), [interval]);

  const marketRules = rules.filter((rule) => rule.exchange === exchange && (rule.symbol ?? "BTCUSDT") === symbol);
  const unit = symbol.replace(/(USDT|USDC|BUSD|USD)$/, "") || symbol;
  const otherRules = rules.length - marketRules.length;

  const request = async (path: string, init: RequestInit) => {
    setBusy(true);
    setError(null);
    try {
      await apiJson(path, { ...init, headers: { "content-type": "application/json" } });
      onChanged();
      return true;
    } catch (failure) {
      setError(failureMessage(failure, "alerts"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    const common = { name: name.trim(), exchange, symbol, repeat, cooldown_seconds: Number(cooldown) || 0, enabled: true };
    const body =
      type === "price" ? { ...common, type, price, direction }
      : type === "large_order" ? { ...common, type, min_quantity: minQuantity, side }
      : type === "signal" ? { ...common, type, interval: ruleInterval, aggregation, kinds, directions, mtf_filter: mtf, tuning: signalTuning }
      : type === "bar_delta" ? { ...common, type, interval: ruleInterval, threshold, side: side === "BUY" ? "positive" : side === "SELL" ? "negative" : "any" }
      : { ...common, type, stale_seconds: Number(stale) || 30 };
    if (await request("/api/v1/alerts/rules", { method: "POST", body: JSON.stringify(body) })) {
      setOpen(false);
      setName("");
    }
  };

  const toggle = (rule: AlertRule) => {
    const { id, version, ...definition } = rule;
    void version;
    void request(`/api/v1/alerts/rules/${id}`, { method: "PUT", body: JSON.stringify({ ...definition, enabled: !rule.enabled }) });
  };

  const toggleItem = <T,>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((value) => value !== item) : [...list, item]);

  return (
    <div className="alerts-panel">
      <div className="alerts-head">
        <b>Alerts · {marketLabel}</b>
        <button type="button" className="primary" onClick={() => { setOpen((value) => !value); if (!price && lastPrice) setPrice(lastPrice.toFixed(1)); }}>
          {open ? "Cancel" : "+ New alert"}
        </button>
      </div>
      {open && (
        <form className="alert-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label>Condition
            <select value={type} onChange={(event) => setType(event.target.value as AlertRuleType)}>
              {TYPES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          {type === "price" && (
            <div className="row">
              <label>Price
                <input inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} required />
              </label>
              <label>When
                <select value={direction} onChange={(event) => setDirection(event.target.value as typeof direction)}>
                  <option value="cross">crosses</option>
                  <option value="above">crosses up</option>
                  <option value="below">crosses down</option>
                </select>
              </label>
            </div>
          )}
          {(type === "large_order" || type === "bar_delta") && (
            <div className="row">
              {type === "large_order" ? (
                <label>Size ≥ ({unit})<input inputMode="decimal" value={minQuantity} onChange={(event) => setMinQuantity(event.target.value)} required /></label>
              ) : (
                <label>|Delta| ≥ ({unit})<input inputMode="decimal" value={threshold} onChange={(event) => setThreshold(event.target.value)} required /></label>
              )}
              <label>Side
                <select value={side} onChange={(event) => setSide(event.target.value)}>
                  <option value="any">either</option>
                  <option value="BUY">{type === "large_order" ? "buy" : "positive"}</option>
                  <option value="SELL">{type === "large_order" ? "sell" : "negative"}</option>
                </select>
              </label>
            </div>
          )}
          {(type === "signal" || type === "bar_delta") && (
            <label>Bar interval
              <select value={ruleInterval} onChange={(event) => setRuleInterval(event.target.value)}>
                {INTERVALS.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          )}
          {type === "signal" && (
            <>
              <fieldset className="chips">
                <legend>Signals (rows ${Number(aggregation).toFixed(2)})</legend>
                {KINDS.map((kind) => (
                  <button key={kind} type="button" aria-pressed={kinds.includes(kind)} className={kinds.includes(kind) ? "active" : ""} onClick={() => setKinds((list) => toggleItem(list, kind))}>
                    {SIGNAL_LABELS[kind].name}
                  </button>
                ))}
              </fieldset>
              <div className="row">
                <fieldset className="chips">
                  <legend>Direction</legend>
                  {(["bullish", "bearish"] as const).map((value) => (
                    <button key={value} type="button" aria-pressed={directions.includes(value)} className={directions.includes(value) ? "active" : ""} onClick={() => setDirections((list) => toggleItem(list, value))}>
                      {value === "bullish" ? "▲ bullish" : "▼ bearish"}
                    </button>
                  ))}
                </fieldset>
                <label>Higher timeframe
                  <select value={mtf} onChange={(event) => setMtf(event.target.value as typeof mtf)}>
                    <option value="any">any</option>
                    <option value="not_against">not against</option>
                    <option value="with">with only</option>
                  </select>
                </label>
              </div>
              <p className="form-note">
                {signalTuning
                  ? "Fires on your tuned signal settings as they are now; changing them later does not change this alert."
                  : "Fires on the default signal settings."}
              </p>
            </>
          )}
          {type === "feed" && (
            <label>Silent for (s)<input inputMode="numeric" value={stale} onChange={(event) => setStale(event.target.value)} /></label>
          )}
          <div className="row">
            <label>Fires
              <select value={repeat} onChange={(event) => setRepeat(event.target.value as typeof repeat)}>
                <option value="every">every time</option>
                <option value="once">once, then off</option>
              </select>
            </label>
            <label data-tip="Minimum time between two alerts from this rule.">Cooldown (s)
              <input inputMode="numeric" value={cooldown} onChange={(event) => setCooldown(event.target.value)} disabled={repeat === "once"} />
            </label>
          </div>
          <label>Name (optional)<input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} placeholder="e.g. Asia high" /></label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="submit" className="primary" disabled={busy || (type === "signal" && (!kinds.length || !directions.length))}>Create alert</button>
        </form>
      )}
      <ul className="rule-list">
        {marketRules.map((rule) => (
          <li key={rule.id} className={rule.enabled ? "" : "off"}>
            <button type="button" className={`switch${rule.enabled ? " on" : ""}`} role="switch" aria-checked={rule.enabled} aria-label={rule.enabled ? "Disable" : "Enable"} onClick={() => toggle(rule)} disabled={busy} />
            <span>
              {rule.name && <b>{rule.name}</b>}
              <span>{describeRule(rule)}</span>
              <small>{rule.repeat === "once" ? "once" : `every time · ${rule.cooldown_seconds}s cooldown`}</small>
            </span>
            <button type="button" className="icon" aria-label="Delete alert" data-tip="Delete this alert" disabled={busy} onClick={() => void request(`/api/v1/alerts/rules/${rule.id}`, { method: "DELETE" })}>✕</button>
          </li>
        ))}
        {!marketRules.length && <li className="empty">No alerts for this market. Right-click the chart to alert at a price.</li>}
      </ul>
      {otherRules > 0 && <p className="muted">{otherRules} more on other markets.</p>}
      <div className="notify">
        <label><input type="checkbox" checked={notify.sound} onChange={(event) => onNotifyChange({ ...notify, sound: event.target.checked })} /> Sound</label>
        <label data-tip="Uses your browser's notification permission.">
          <input
            type="checkbox"
            checked={notify.desktop}
            onChange={async (event) => {
              const wanted = event.target.checked;
              if (wanted && typeof Notification !== "undefined" && Notification.permission !== "granted") {
                const permission = await Notification.requestPermission();
                onNotifyChange({ ...notify, desktop: permission === "granted" });
                return;
              }
              onNotifyChange({ ...notify, desktop: wanted });
            }}
          /> Desktop notifications
        </label>
      </div>
      <h4>Recent alerts</h4>
      <ol className="event-list">
        {events.map((event) => (
          <li key={event.id}>
            <time>{timeFormat.format(new Date(event.fired_at))}</time>
            <span>{event.message}</span>
            <small>{[event.symbol, marketLabels[event.exchange] ?? event.exchange, event.rule_name].filter(Boolean).join(" · ")}</small>
          </li>
        ))}
        {!events.length && <li className="empty">Nothing yet. Alerts appear here and as pop-ups while this page is open.</li>}
      </ol>
      <footer>Alerts are evaluated by the ingesting backend on live data; they describe market activity, not trade instructions.</footer>
    </div>
  );
});

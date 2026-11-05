"use client";
import { useEffect, useMemo, useRef, useState } from "react";

type Row = { price: number; bid: number; ask: number; delta: number; volume: number; buy_imbalance?: boolean; sell_imbalance?: boolean; is_poc?: boolean };
type Bar = { time: string; rows: Row[]; volume: number; delta: number; poc?: number | null };
type ResponseData = { symbol: string; interval: string; price_tick: number; price_tick_verified: boolean; display_aggregation: number; bars: Bar[] };
type Trade = { price: string; quantity: string; aggressor_side: string };
type View = "hybrid" | "cluster";
const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const fmt = (v: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 }).format(v);

function Footprint({ bars, view, aggregation }: { bars: Bar[]; view: View; aggregation: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const prices = useMemo(() => {
    const observed = [...new Set(bars.flatMap(bar => bar.rows.map(row => row.price)))].sort((a, b) => a - b);
    if (!observed.length || !Number.isFinite(aggregation) || aggregation <= 0) return observed;
    const low = observed[0];
    const high = observed[observed.length - 1];
    const count = Math.min(10000, Math.floor((high - low) / aggregation + 1.000001));
    return Array.from({ length: Math.max(1, count) }, (_, index) =>
      Number((low + index * aggregation).toFixed(8))
    );
  }, [bars, aggregation]);
  const levelCount = prices.length;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(rect.width * dpr);
      canvas.height = Math.floor(rect.height * dpr);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const w = rect.width, h = rect.height;
      ctx.fillStyle = "#080d14";
      ctx.fillRect(0, 0, w, h);
      const allRows = bars.flatMap(bar => bar.rows);
      if (!allRows.length || !prices.length) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = "13px Inter, sans-serif";
        ctx.fillText("Waiting for executed trades in this time window…", 18, 28);
        return;
      }

      // Discrete price slots prevent sparse/nearby price levels from overlapping.
      const priceIndex = new Map<number, number>(prices.map((price, index) => [price, index] as const));
      const top = 26, bottom = h - 36;
      const plotH = Math.max(1, bottom - top);
      const axisW = 82, plotW = Math.max(1, w - axisW);
      const colW = plotW / Math.max(bars.length, 1);
      const slotH = plotH / Math.max(prices.length, 1);
      const rowH = Math.max(2, Math.min(18, slotH * 0.82));
      const maxQty = Math.max(...allRows.map(r => Math.max(r.bid, r.ask)), 0.000001);
      const yFor = (price: number) => {
        const index = priceIndex.get(price);
        return index === undefined ? bottom : bottom - (index + 0.5) * slotH;
      };
      const timeLabel = (value: string) =>
        new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

      bars.forEach((bar, i) => {
        const x = i * colW;
        const rowMap = new Map<number, Row>(bar.rows.map(row => [Number(row.price.toFixed(8)), row] as const));
        if (view === "hybrid" && typeof bar.poc === "number" && Number.isFinite(bar.poc) && priceIndex.has(Number(bar.poc.toFixed(8)))) {
          const py = yFor(Number(bar.poc.toFixed(8)));
          ctx.fillStyle = "rgba(245, 190, 70, .13)";
          ctx.fillRect(x, py - rowH / 2, colW, rowH);
        }

        prices.forEach(price => {
          const row = rowMap.get(Number(price.toFixed(8)));
          if (!row) return;
          const y = yFor(price);
          const gap = Math.max(2, Math.min(5, colW * 0.025));
          const half = Math.max(1, (colW - gap * 3) / 2);
          const leftX = x + gap, rightX = x + gap * 2 + half;
          const bidRatio = Math.min(row.bid / maxQty, 1);
          const askRatio = Math.min(row.ask / maxQty, 1);

          if (view === "cluster") {
            ctx.fillStyle = `rgba(239, 76, 91, ${0.12 + bidRatio * 0.78})`;
            ctx.fillRect(leftX, y - rowH / 2, half, rowH - 1);
            ctx.fillStyle = `rgba(16, 185, 129, ${0.12 + askRatio * 0.78})`;
            ctx.fillRect(rightX, y - rowH / 2, half, rowH - 1);
            // Hide text rather than overlap it when the candle/row is too small.
            if (colW >= 86 && rowH >= 14) {
              ctx.font = `${Math.min(10, Math.max(8, rowH * 0.58))}px ui-monospace, monospace`;
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillStyle = "#f3f6fb";
              ctx.fillText(fmt(row.bid), leftX + half / 2, y, Math.max(half - 3, 10));
              ctx.fillText(fmt(row.ask), rightX + half / 2, y, Math.max(half - 3, 10));
            }
          } else {
            const bidWidth = half * bidRatio, askWidth = half * askRatio;
            ctx.fillStyle = "rgba(239, 76, 91, .82)";
            ctx.fillRect(leftX + half - bidWidth, y - rowH * 0.34, bidWidth, rowH * 0.68);
            ctx.fillStyle = "rgba(16, 185, 129, .82)";
            ctx.fillRect(rightX, y - rowH * 0.34, askWidth, rowH * 0.68);
            if (row.buy_imbalance || row.sell_imbalance) {
              ctx.strokeStyle = row.buy_imbalance ? "#25d69b" : "#ff6878";
              ctx.lineWidth = 1.2;
              ctx.strokeRect(x + 1, y - rowH / 2, colW - 2, rowH - 1);
            }
            if (row.is_poc) {
              ctx.strokeStyle = "#f2bd4b";
              ctx.lineWidth = 1.4;
              ctx.beginPath();
              ctx.moveTo(x, y);
              ctx.lineTo(x + colW, y);
              ctx.stroke();
            }
          }
        });

        ctx.strokeStyle = "rgba(148,163,184,.14)";
        ctx.beginPath();
        ctx.moveTo(x + colW, top);
        ctx.lineTo(x + colW, bottom);
        ctx.stroke();
        ctx.fillStyle = "#8b9ab0";
        ctx.font = "10px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(timeLabel(bar.time), x + colW / 2, h - 12);
        if (view === "hybrid" && bar.rows.length) {
          ctx.fillStyle = bar.delta >= 0 ? "#21c58b" : "#f06a78";
          ctx.fillText(`Δ ${fmt(bar.delta)}`, x + colW / 2, 14);
        }
      });

      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#9aa8bc";
      ctx.font = "10px ui-monospace, monospace";
      const labelCount = Math.min(9, prices.length);
      for (let i = 0; i < labelCount; i++) {
        const index = Math.round((prices.length - 1) * (1 - i / Math.max(labelCount - 1, 1)));
        const price = prices[index], y = yFor(price);
        ctx.fillText(fmt(price), w - 7, y);
        ctx.strokeStyle = "rgba(148,163,184,.13)";
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
      }
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [bars, view, prices]);

  const canvasWidth = Math.max(1200, bars.length * 112 + 82);
  const canvasHeight = Math.max(530, levelCount * 20 + 62);
  return (
    <div className="chart-scroll">
      <canvas
        ref={ref}
        className="chart"
        style={{ width: `${canvasWidth}px`, height: `${canvasHeight}px` }}
        aria-label={`${view} footprint chart`}
      />
    </div>
  );
}

export default function Home() {
  const [data, setData] = useState<ResponseData | null>(null);
  const [status, setStatus] = useState("Connecting");
  const [interval, setIntervalValue] = useState("5m");
  const [aggregation, setAggregation] = useState("1");
  const [view, setView] = useState<View>("hybrid");
  const [trade, setTrade] = useState<Trade | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const url = `${API}/api/v1/footprint?symbol=BTCUSDT&interval=${interval}&candles=24&aggregation=${aggregation}`;
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`Footprint API ${response.status}`);
        const result: ResponseData = await response.json();
        if (alive) setData(result);
      } catch {
        if (alive) setStatus("API unavailable");
      }
    };
    setStatus("Connecting");
    load();
    const timer = window.setInterval(load, 3000);
    const ws = new WebSocket(API.replace(/^http/, "ws") + "/ws/market?symbol=BTCUSDT");
    ws.onopen = () => { if (alive) setStatus("Live"); };
    ws.onmessage = event => {
      try {
        const incoming = JSON.parse(event.data);
        if (incoming.price && alive) setTrade(incoming);
      } catch { /* Ignore non-trade messages. */ }
    };
    ws.onerror = () => { if (alive) setStatus("Stream error"); };
    ws.onclose = () => { if (alive) setStatus("Reconnecting"); };
    return () => { alive = false; window.clearInterval(timer); ws.close(); };
  }, [interval, aggregation]);

  const totals = useMemo(() => {
    const rows = data?.bars.flatMap(bar => bar.rows) || [];
    const bid = rows.reduce((sum, row) => sum + row.bid, 0);
    const ask = rows.reduce((sum, row) => sum + row.ask, 0);
    return { bid, ask, delta: ask - bid };
  }, [data]);

  return <main className="shell">
    <header>
      <div><small>ORDER FLOW INTELLIGENCE</small><h1>BTCUSDT <span>PERPETUAL</span></h1></div>
      <div className="actions"><span className={status === "Live" ? "live" : ""}>{status}</span>
        <select aria-label="Candle interval" value={interval} onChange={e => setIntervalValue(e.target.value)}>
          {["1m", "3m", "5m", "15m", "30m", "1h"].map(value => <option key={value}>{value}</option>)}
        </select>
      </div>
    </header>

    <section className="metrics">
      <article><label>AGGRESSIVE BUY / ASK</label><b className="green">{fmt(totals.ask)}</b></article>
      <article><label>AGGRESSIVE SELL / BID</label><b className="red">{fmt(totals.bid)}</b></article>
      <article><label>NET DELTA</label><b className={totals.delta >= 0 ? "green" : "red"}>{totals.delta >= 0 ? "+" : ""}{fmt(totals.delta)}</b></article>
      <article><label>DISPLAY AGGREGATION</label><b>${Number(aggregation).toLocaleString("en-US", { maximumFractionDigits: 2 })} <small>USDT</small></b></article>
    </section>

    <section className="panel chart-panel">
      <div className="panelhead">
        <div><h2>Executed-trade footprint</h2><p>Sell / bid on left · Buy / ask on right · {"$"}{aggregation} USDT display ladder</p></div>
        <em>RAW TRADE DATA · COINSWITCH</em>
      </div>
      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="Footprint visualization">
          <button role="tab" aria-selected={view === "hybrid"} className={view === "hybrid" ? "active" : ""} onClick={() => setView("hybrid")}>Hybrid</button>
          <button role="tab" aria-selected={view === "cluster"} className={view === "cluster" ? "active" : ""} onClick={() => setView("cluster")}>Cluster</button>
        </div>
        <label className="aggregation-control">Display aggregation
          <select value={aggregation} onChange={e => setAggregation(e.target.value)}>
            <option value="0.25">$0.25</option><option value="0.5">$0.50</option><option value="1">$1.00</option><option value="2">$2.00</option><option value="5">$5.00</option><option value="10">$10.00</option><option value="25">$25.00</option>
          </select>
        </label>
      </div>
      <div className="legend"><i className="redDot" /> BID / SELL <i className="greenDot" /> ASK / BUY
        {view === "hybrid" && <><i className="goldDot" /> POC / imbalance</>}
        <span>Quantities in BTC</span>
      </div>
      <Footprint bars={data?.bars || []} view={view} aggregation={Number(aggregation)} />
      <p className="chart-note">{view === "hybrid" ? "Hybrid: proportional bid/ask volume · candle delta · POC · 3:1 same-level imbalance markers" : "Cluster: bid and ask quantities printed side-by-side at each aggregated price level"}</p>
    </section>

    <section className="bottom">
      <article className="panel"><h2>Latest trade</h2>{trade?.price ? <p>{trade.aggressor_side} · {trade.price} · {trade.quantity} BTC</p> : <p>Waiting for live trade stream…</p>}</article>
      <article className="panel"><h2>Data integrity</h2><p>CoinSwitch Futures · EXCHANGE_2</p><p>Side classification: buyer-maker flag</p><p className="warn">Raw trade prices and quantities are retained. Display aggregation only changes visualization grouping. Exchange tick size remains unverified.</p></article>
    </section>
    <footer>Analytics only · No order execution · Verify market data before trading</footer>
  </main>;
}

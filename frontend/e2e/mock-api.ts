/**
 * A fixed backend for screenshot tests: recorded responses of one past window
 * (fixtures/, from backend/scripts/capture_fixtures.py), a frozen clock at its end, and a
 * WebSocket that sends that window's last trades once. Nothing reaches a real server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page, Route } from "@playwright/test";

const FIXTURES = path.join(__dirname, "fixtures");
const cache = new Map<string, unknown>();
export const fixture = <T = unknown>(name: string): T => {
  if (!cache.has(name)) cache.set(name, JSON.parse(readFileSync(path.join(FIXTURES, `${name}.json`), "utf8")));
  return cache.get(name) as T;
};

const windowInfo = () => fixture<{ end: string; symbol: string; exchange: string; rows: string }>("window");
/** The moment the tests run at: just after the recorded window. */
export const fixedNow = () => new Date(Date.parse(windowInfo().end) + 20_000);

// Liquidations and open interest are made up for the recorded window (recorded before these
// were collected), at prices inside it, so the markers and panes have something to draw.
const minutesBeforeEnd = (minutes: number) => new Date(Date.parse(windowInfo().end) - minutes * 60_000).toISOString();
const liquidationsFixture = () => ({
  coverage: "Binance reports at most one liquidation per market per second: totals are a lower bound.",
  range: { start: minutesBeforeEnd(200), end: windowInfo().end },
  liquidations: [
    { event_time: minutesBeforeEnd(42), side: "SELL", liquidated: "long", price: "74480.0", quantity: "1.8" },
    { event_time: minutesBeforeEnd(27), side: "BUY", liquidated: "short", price: "74560.0", quantity: "0.6" },
    { event_time: minutesBeforeEnd(11), side: "SELL", liquidated: "long", price: "74420.0", quantity: "3.2" },
  ],
  bars: [
    { time: minutesBeforeEnd(45), long_usd: "134064", short_usd: "0", long_quantity: "1.8", short_quantity: "0", long_count: 1, short_count: 0 },
    { time: minutesBeforeEnd(30), long_usd: "0", short_usd: "44736", long_quantity: "0", short_quantity: "0.6", long_count: 0, short_count: 1 },
    { time: minutesBeforeEnd(15), long_usd: "238144", short_usd: "0", long_quantity: "3.2", short_quantity: "0", long_count: 1, short_count: 0 },
  ],
});
// Pulled walls, made up the same way: a bid pulled as price fell toward it, an ask as it rose.
const pulledWallsFixture = () => ({
  coverage: "Detected live by the recorder. A pulled wall is evidence, not a verdict.",
  range: { start: minutesBeforeEnd(200), end: windowInfo().end },
  pulled_walls: [
    { event_time: minutesBeforeEnd(24), side: "bid", row_price: "74390", row_size: "1", size_before: "18.4", size_after: "0.4", rested_ms: 41_500, distance_bps: 2.1, formed_distance_bps: 9.8, traded: "0.2", mid_price: "74405.6", rules: "2" },
    { event_time: minutesBeforeEnd(8), side: "ask", row_price: "74490", row_size: "1", size_before: "9.6", size_after: "0", rested_ms: 18_000, distance_bps: 1.4, formed_distance_bps: 6.2, traded: "0", mid_price: "74480.1", rules: "2" },
  ],
});
// A range profile from the recorded bars in [start, end), with the server's value-area rule (70%,
// growing towards the larger neighbour, the lower one on a tie). The prior day lies outside the
// recording, so it is made up at prices inside the window.
const profileFixture = (start: number, end: number) => {
  type Row = { price: number; bid: number; ask: number };
  const bars = fixture<{ bars: { time: string; rows: { price: string; bid: string; ask: string }[] }[] }>("footprint-5m").bars;
  const byPrice = new Map<number, Row>();
  for (const bar of bars.filter((item) => Date.parse(item.time) >= start && Date.parse(item.time) < end)) {
    for (const row of bar.rows) {
      const entry = byPrice.get(Number(row.price)) ?? { price: Number(row.price), bid: 0, ask: 0 };
      entry.bid += Number(row.bid);
      entry.ask += Number(row.ask);
      byPrice.set(entry.price, entry);
    }
  }
  if (!byPrice.size && end <= Date.parse(bars[0].time)) {
    for (const [price, bid, ask] of [[74410, 30, 22], [74420, 41, 38], [74430, 66, 59], [74440, 80, 92], [74450, 71, 64], [74460, 40, 52], [74470, 18, 21]]) byPrice.set(price, { price, bid, ask });
  }
  const rows = [...byPrice.values()].sort((left, right) => left.price - right.price);
  const volume = (row: Row) => row.bid + row.ask;
  const total = rows.reduce((sum, row) => sum + volume(row), 0);
  const pocIndex = rows.reduce((best, row, index) => (volume(row) > volume(rows[best]) ? index : best), 0);
  let [low, high, included] = [pocIndex, pocIndex, rows.length ? volume(rows[pocIndex]) : 0];
  while (included < total * 0.7 && (low > 0 || high < rows.length - 1)) {
    const below = low > 0 ? volume(rows[low - 1]) : -1;
    const above = high < rows.length - 1 ? volume(rows[high + 1]) : -1;
    if (below >= above) included += volume(rows[--low]);
    else included += volume(rows[++high]);
  }
  const text = (value: number) => String(Math.round(value * 1000) / 1000);
  return {
    row_size: "10", range: { start: new Date(start).toISOString(), end: new Date(end).toISOString() }, complete: true,
    volume: text(total), delta: text(rows.reduce((sum, row) => sum + row.ask - row.bid, 0)),
    poc: rows.length ? String(rows[pocIndex].price) : null, vah: rows.length ? String(rows[high].price) : null, val: rows.length ? String(rows[low].price) : null,
    rows: rows.map((row) => ({ price: String(row.price), bid: text(row.bid), ask: text(row.ask), volume: text(volume(row)), delta: text(row.ask - row.bid) })),
  };
};
const derivativesFixture = () => ({
  open_interest_before: "81000",
  bars: Array.from({ length: 40 }, (_, index) => ({
    time: minutesBeforeEnd((40 - index) * 5),
    open_interest: String(81000 + Math.round(Math.sin(index / 4) * 400 + index * 15)),
    mark_price: "74440.3", index_price: "74452.1", funding_rate: "0.0001", next_funding_time: new Date(Date.parse(windowInfo().end) + 2 * 3_600_000).toISOString(),
  })),
  settlements: [],
});

// Perp CVD from the recorded bars; spot made up as a steadier series that diverges late.
const spotPerpFixture = () => {
  const bars = fixture<{ bars: { time: string; delta: string }[] }>("footprint-5m").bars;
  let perp = 0;
  let spot = 0;
  return {
    spot_since: bars[0]?.time ?? null,
    bars: bars.map((bar, index) => {
      const delta = Number(bar.delta);
      perp += delta;
      const spotDelta = delta * 0.35 + (index > bars.length * 0.7 ? 6 : 0);
      spot += spotDelta;
      return { time: bar.time, perp_delta: String(delta), spot_delta: spotDelta.toFixed(3), perp_cvd: perp.toFixed(3), spot_cvd: spot.toFixed(3) };
    }),
  };
};

export type MockOptions = {
  /** Stored terminal settings (merged over the defaults the terminal fills in). */
  settings?: Record<string, unknown>;
  /** Response of /api/v1/admin/metrics; 403 when absent. */
  metrics?: unknown;
  /** Leave the first-run tour closed (default true). */
  tourSeen?: boolean;
};

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

export async function mockBackend(page: Page, options: MockOptions = {}): Promise<void> {
  const { end, exchange, symbol, rows } = windowInfo();
  const settings = { exchange, symbol, interval: "5m", aggregation: rows, history: "100", ...options.settings };
  await page.clock.setFixedTime(fixedNow());
  // The page proxy (proxy.ts) sends visitors without a session cookie to sign-in; the API is mocked,
  // so any placeholder value will do.
  await page.context().addCookies([{ name: "ofi_session", value: "e2e-placeholder", url: "http://127.0.0.1:3100" }]);
  if (options.tourSeen !== false) {
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("orderflow.terminal.tour.v1", "seen");
      } catch {
        // Storage blocked: the tour shows, and the test sees it.
      }
    });
  }

  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const query = url.searchParams;
    const interval = query.get("interval") === "15m" ? "15m" : "5m";
    const method = route.request().method();
    switch (url.pathname) {
      case "/api/v1/auth/me":
        return json(route, { user: { id: "test-user", email: "trader@example.test", name: "Test Trader", picture_url: "", role: "user" } });
      case "/api/v1/me/settings":
        return json(route, method === "GET" ? { settings, updated_at: end } : { settings: route.request().postDataJSON(), updated_at: end });
      case "/api/v1/markets":
        return json(route, fixture("markets"));
      case "/api/v1/footprint": {
        const body = fixture<{ bars: unknown[] }>(`footprint-${interval}`);
        const candles = Number(query.get("candles") ?? body.bars.length);
        return json(route, { ...body, bars: body.bars.slice(-candles) });
      }
      // No live snapshot: the terminal falls back to re-reading the newest candles.
      case "/api/v1/footprint/live":
        return json(route, { detail: "Not Found" }, 404);
      case "/api/v1/heatmap":
        return json(route, fixture("heatmap-5m"));
      case "/api/v1/signals":
        return json(route, fixture(`signals-${interval}`));
      case "/api/v1/trades/large":
        return json(route, fixture("large-5m"));
      case "/api/v1/feed/gaps":
        return json(route, fixture("gaps-5m"));
      case "/api/v1/trades/recent":
        return json(route, fixture("trades-recent"));
      case "/api/v1/orderbook/latest":
        return json(route, fixture("orderbook"));
      case "/api/v1/alerts/rules":
        return json(route, { rules: [] });
      case "/api/v1/alerts/events":
        return json(route, { events: [] });
      case "/api/v1/liquidations":
        return json(route, liquidationsFixture());
      case "/api/v1/derivatives":
        return json(route, derivativesFixture());
      case "/api/v1/pulled-walls":
        return json(route, pulledWallsFixture());
      case "/api/v1/signals/settings":
        return json(route, fixture("signal-settings"));
      case "/api/v1/profile":
        return json(route, profileFixture(Date.parse(url.searchParams.get("start") ?? ""), Date.parse(url.searchParams.get("end") ?? "")));
      case "/api/v1/cvd/spot-perp":
        return json(route, spotPerpFixture());
      case "/api/v1/time":
        return json(route, { server_ms: fixedNow().getTime() });
      case "/api/v1/admin/metrics":
        return options.metrics ? json(route, options.metrics) : json(route, { detail: "admins only" }, 403);
      default:
        if (url.pathname.startsWith("/api/v1/me/drawings/")) return json(route, method === "GET" ? { drawings: [], updated_at: null } : { drawings: route.request().postDataJSON().drawings, updated_at: end });
        return json(route, { detail: "Not Found" }, 404);
    }
  });

  // The stream: subscribed, then the window's last trades in one batch, then quiet.
  await page.routeWebSocket("**/ws/market**", (socket) => {
    const trades = fixture<{ trades: Record<string, unknown>[] }>("trades-recent").trades.slice(0, 40).reverse();
    socket.send(JSON.stringify({ type: "subscribed", channels: [] }));
    socket.send(JSON.stringify({ type: "batch", items: trades.map((trade, index) => ({ ...trade, id: 1_000_000 + index })) }));
    socket.send(JSON.stringify({
      type: "derivatives", exchange, symbol, event_time: end, mark_price: "74440.3", index_price: "74452.1", funding_rate: "0.0001",
      next_funding_time: new Date(Date.parse(end) + 2 * 3_600_000).toISOString(), open_interest: "81612.4", open_interest_time: end,
    }));
  });
}

/** Waits until the chart has drawn the recorded bars and the page has settled. */
export async function chartReady(page: Page): Promise<void> {
  await page.waitForSelector(".chart-wrap canvas");
  await page.waitForFunction(() => !document.querySelector(".chart-panel .loading"));
  await page.waitForTimeout(600);
}

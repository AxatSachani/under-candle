import assert from "node:assert/strict";
import { test } from "node:test";
import { FeedHealth, HEALTH_WINDOW_MS, clockOffset, measureClock } from "../app/components/feed-health.ts";

const at = (ms: number) => new Date(ms).toISOString();
const trade = (eventMs: number, quantity: string, side: "BUY" | "SELL") => ({ event_time: at(eventMs), quantity, aggressor_side: side });

test("the clock offset comes from the shortest round trip, with half of it as the error", () => {
  // The browser is 250 ms behind the server. Round trips of 40, 10 and 90 ms.
  const samples = [
    { sent: 1_000, received: 1_040, server: 1_270 },
    { sent: 2_000, received: 2_010, server: 2_255 },
    { sent: 3_000, received: 3_090, server: 3_300 },
  ];
  assert.deepEqual(clockOffset(samples), { offset: 250, error: 5 });
  assert.equal(clockOffset([]), null);
  assert.equal(clockOffset([{ sent: 10, received: 5, server: 7 }]), null);
});

test("measureClock skips failed requests and still estimates", async () => {
  let call = 0;
  const offset = await measureClock(async () => {
    call += 1;
    if (call === 2) throw new Error("offline");
    return Date.now() + 1_000;
  }, 3);
  assert.equal(call, 3);
  assert.ok(offset && Math.abs(offset.offset - 1_000) <= offset.error + 2);
});

test("latency is measured on the server's clock, not the browser's", () => {
  const health = new FeedHealth();
  const now = 1_000_000;
  // Browser 2 s slow: without the offset every trade would look 2 s older than it is.
  health.setClock({ offset: 2_000, error: 3 });
  health.connected(now - 5_000);
  health.record([trade(now + 2_000 - 80, "1", "BUY"), trade(now + 2_000 - 120, "1", "SELL"), trade(now + 2_000 - 100, "2", "BUY")], now);
  const snapshot = health.snapshot(now);
  assert.equal(snapshot.latency, 100);
  assert.equal(snapshot.clockError, 3);
  assert.equal(snapshot.lastTradeAge, 80);
  assert.equal(snapshot.buyShare, 0.75);
});

test("rates cover only the time since connecting until the window is full, then the window", () => {
  const health = new FeedHealth();
  const start = 50_000;
  health.connected(start);
  assert.equal(health.snapshot(start + 500).tradesPerSecond, null); // under a second: no rate yet
  health.record([trade(start + 1_000, "1", "BUY"), trade(start + 1_000, "1", "BUY")], start + 1_000);
  assert.equal(health.snapshot(start + 2_000).tradesPerSecond, 1); // 2 trades over 2 s
  // Long after: only the trailing window counts, and the old samples are gone.
  health.record([trade(start + 30_000, "3", "SELL")], start + 30_000);
  const later = health.snapshot(start + 30_000);
  assert.equal(later.tradesPerSecond, 1 / (HEALTH_WINDOW_MS / 1_000));
  assert.equal(later.buyShare, 0);
  assert.equal(health.snapshot(start + 30_000 + HEALTH_WINDOW_MS + 1).tradesPerSecond, 0);
});

test("reconnects are counted after the first connection, and a new market starts again", () => {
  const health = new FeedHealth();
  health.connected(1);
  health.disconnected();
  health.connected(2);
  health.disconnected();
  health.connected(3);
  assert.equal(health.snapshot(4).reconnects, 2);
  health.reset();
  health.connected(5);
  assert.equal(health.snapshot(6).reconnects, 0);
  assert.equal(health.snapshot(6).lastTradeAge, null);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRangeProfile, priorSessionLevels, profileKey, profileSpan, profileSummary, sessionDayOf } from "../app/components/range-profiles.ts";

const DAY = Date.UTC(2026, 10, 9);
const body = (extra: Record<string, unknown> = {}) => ({
  row_size: "10", range: { start: "2026-11-08T00:00:00+00:00", end: "2026-11-09T00:00:00" }, complete: true,
  volume: "39", delta: "6", poc: "74520", vah: "74530", val: "74510",
  rows: [
    { price: "74520", bid: "9", ask: "12", volume: "21", delta: "3" },
    { price: "74500", bid: "1", ask: "2" },
    { price: "bad", bid: "1", ask: "1" },
  ],
  ...extra,
});

test("range profile: the response is parsed, rows sorted, zone-less times read as UTC", () => {
  const profile = parseRangeProfile(body())!;
  assert.equal(profile.end, DAY);
  assert.deepEqual(profile.rows.map((row) => [row.price, row.volume, row.delta]), [[74500, 3, 1], [74520, 21, 3]]);
  assert.deepEqual([profile.poc, profile.vah, profile.val, profile.rowSize, profile.complete], [74520, 74530, 74510, 10, true]);
  assert.equal(parseRangeProfile({ rows: [] }), null);
  assert.equal(parseRangeProfile(body({ row_size: "0" })), null);
});

test("range profile: span, cache key and summary", () => {
  assert.deepEqual(profileSpan([{ time: 50 }, { time: 10 }]), [10, 50]);
  assert.equal(profileKey("BINANCE_USDM:BTCUSDT", "10", 1, 2), "BINANCE_USDM:BTCUSDT|10|1|2");
  const profile = parseRangeProfile(body())!;
  const summary = profileSummary(profile, "BTC", (value) => value.toLocaleString("en-US"), String);
  assert.equal(summary, "POC 74,520 · VA 74,510–74,540 · 39 BTC · Δ +6");
  assert.match(profileSummary({ ...profile, complete: false, delta: -2 }, "BTC", String, String), /Δ −2 · live$/);
  assert.equal(profileSummary({ ...profile, rows: [], poc: null }, "BTC", String, String), "No trades in this range");
});

test("prior session: POC, VAH and VAL from the session start; a naked POC on the same row is folded in", () => {
  assert.equal(sessionDayOf(DAY + 5 * 3_600_000), DAY);
  const profile = parseRangeProfile(body())!;
  const { levels, naked } = priorSessionLevels(profile, DAY, [{ price: 74520 }, { price: 74000 }]);
  assert.deepEqual(levels, [
    { price: 74525, label: "pPOC · naked", tone: "poc", from: DAY },
    { price: 74535, label: "pVAH", tone: "value", from: DAY },
    { price: 74515, label: "pVAL", tone: "value", from: DAY },
  ]);
  assert.deepEqual(naked, [{ price: 74000 }]);
  assert.equal(priorSessionLevels(profile, DAY, []).levels[0].label, "pPOC");
  // A profile that is not the session just before this one shows nothing (either way round).
  assert.deepEqual(priorSessionLevels(profile, DAY - 86_400_000, []).levels, []);
  assert.deepEqual(priorSessionLevels(profile, DAY + 86_400_000, []).levels, []);
});

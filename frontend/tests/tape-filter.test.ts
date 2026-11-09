import assert from "node:assert/strict";
import { test } from "node:test";
import { filteredPrints, type GroupedPrint } from "../app/components/footprint-data.ts";

const print = (time: string, quantity: string, side: "BUY" | "SELL" = "BUY", fills = 1): GroupedPrint => ({ event_time: time, price: "100", quantity, aggressor_side: side, fills });

test("streamed orders under the minimum are hidden; stored ones fill the list back, newest first", () => {
  const stored = [print("2026-11-08T10:00:01.000Z", "5"), print("2026-11-08T09:59:00.000Z", "2", "SELL")];
  const recent = [print("2026-11-08T10:00:05.000Z", "0.3"), print("2026-11-08T10:00:04.000Z", "1.5", "SELL")];
  assert.deepEqual(filteredPrints(recent, stored, 1).map((item) => [item.event_time, item.quantity]), [
    ["2026-11-08T10:00:04.000Z", "1.5"],
    ["2026-11-08T10:00:01.000Z", "5"],
    ["2026-11-08T09:59:00.000Z", "2"],
  ]);
});

test("the same order from the stream and from storage is shown once, at its fuller size", () => {
  // Stored order times are ISO with an offset; streamed ones may not be: the key is the instant.
  const stored = [print("2026-11-08T10:00:01+00:00", "3", "BUY", 4)];
  const partial = [print("2026-11-08T10:00:01.000Z", "2", "BUY", 2)];
  assert.deepEqual(filteredPrints(partial, stored, 1).map((item) => [item.quantity, item.fills]), [["3", 4]]);
  const fuller = [print("2026-11-08T10:00:01.000Z", "3.5", "BUY", 5)];
  assert.deepEqual(filteredPrints(fuller, stored, 1).map((item) => [item.quantity, item.fills]), [["3.5", 5]]);
  // Same instant, other side: a different order.
  assert.equal(filteredPrints([print("2026-11-08T10:00:01.000Z", "2", "SELL")], stored, 1).length, 2);
});

test("the list is capped at the limit", () => {
  const many = Array.from({ length: 10 }, (_, index) => print(new Date(Date.UTC(2026, 10, 8, 10, 0, index)).toISOString(), "2"));
  const kept = filteredPrints(many, [], 1, 4);
  assert.equal(kept.length, 4);
  assert.equal(kept[0].event_time, "2026-11-08T10:00:09.000Z");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DRAWINGS, hitDrawing, measureText, moveDrawing, parseDrawings, type ChartMap, type Drawing } from "../app/components/drawings.ts";

// 1 px per second and per dollar, origin at t = 0 and price 1,000 (y grows downward).
const map: ChartMap = {
  xOfTime: (time) => time / 1_000,
  timeOfX: (x) => x * 1_000,
  yOfPrice: (price) => 1_000 - price,
  priceOfY: (y) => 1_000 - y,
  height: 1_000,
};
const hline: Drawing = { id: "h", kind: "hline", points: [{ time: 0, price: 900 }] };
const trend: Drawing = { id: "t", kind: "trend", points: [{ time: 0, price: 900 }, { time: 100_000, price: 800 }] };
const box: Drawing = { id: "b", kind: "box", points: [{ time: 200_000, price: 700 }, { time: 300_000, price: 600 }] };

test("stored drawings are validated: malformed entries and duplicate ids are dropped", () => {
  const stored = [hline, { ...trend, points: trend.points.slice(0, 1) }, { ...box, kind: "circle" }, { ...hline }, { id: "x y", kind: "hline", points: hline.points },
    { id: "n", kind: "hline", points: [{ time: 1, price: Number.NaN }] }, { id: "f", kind: "hline", points: [{ time: 1.5, price: 5 }] }, box];
  assert.deepEqual(parseDrawings(stored).map((drawing) => drawing.id), ["h", "b"]);
  assert.deepEqual(parseDrawings(null), []);
  assert.equal(parseDrawings(Array.from({ length: MAX_DRAWINGS + 5 }, (_, index) => ({ ...hline, id: `d${index}` }))).length, MAX_DRAWINGS);
});

test("hit testing finds lines, box edges and handles, newest first, and leaves the inside of a box to the chart", () => {
  const drawings = [hline, trend, box];
  assert.deepEqual(hitDrawing(drawings, map, 500, 103), { drawing: hline, part: "body" });
  assert.equal(hitDrawing(drawings, map, 50, 150)?.drawing, trend); // the middle of the trend line
  assert.deepEqual(hitDrawing(drawings, map, 101, 199), { drawing: trend, part: { time: 1, price: 1 } });
  assert.deepEqual(hitDrawing(drawings, map, 300, 300), { drawing: box, part: { time: 1, price: 0 } }); // top-right corner
  assert.equal(hitDrawing(drawings, map, 250, 302)?.part, "body"); // top edge
  assert.equal(hitDrawing(drawings, map, 250, 350), null); // inside the box
  assert.equal(hitDrawing(drawings, map, 50, 120), null);
  // The trend line starts on the horizontal line: the newer trend line's handle wins.
  assert.equal(hitDrawing(drawings, map, 0, 100)?.drawing, trend);
});

test("dragging moves the whole drawing or one handle", () => {
  const from = { time: 50_000, price: 850 };
  const to = { time: 60_000, price: 870 };
  assert.deepEqual(moveDrawing(trend, "body", from, to).points, [{ time: 10_000, price: 920 }, { time: 110_000, price: 820 }]);
  // A horizontal line only changes price.
  assert.deepEqual(moveDrawing(hline, "body", from, to).points, [{ time: 0, price: 920 }]);
  // A box corner moves one time edge and one price edge.
  assert.deepEqual(moveDrawing(box, { time: 0, price: 1 }, from, to).points, [{ time: 60_000, price: 700 }, { time: 300_000, price: 870 }]);
  assert.equal(trend.points[0].time, 0); // the original is not mutated
});

test("the measure label reads price change, percent, bars and time", () => {
  assert.equal(measureText({ time: 0, price: 100_000 }, { time: 70 * 60_000, price: 101_250.5 }, 5 * 60_000), "+1,250.5 (+1.25%) · 14 bars · 1h 10m");
  assert.equal(measureText({ time: 0, price: 3_000 }, { time: 60_000, price: 2_997.25 }, 60_000), "−2.75 (−0.09%) · 1 bar · 1m");
  // A box measures a range: no sign.
  assert.equal(measureText({ time: 0, price: 3_000 }, { time: 3 * 86_400_000, price: 3_150 }, 3_600_000, false), "150 (5.00%) · 72 bars · 3d");
});

test("a range profile is kept with its two points and grabbed by its time edges, at any height", () => {
  const profile: Drawing = { id: "p", kind: "profile", points: [{ time: 400_000, price: 500 }, { time: 500_000, price: 500 }] };
  assert.deepEqual(parseDrawings([profile, { ...profile, id: "q", points: profile.points.slice(0, 1) }]), [profile]);
  assert.equal(hitDrawing([profile], map, 400, 20)?.part, "body"); // the left edge, far from its points' price
  assert.equal(hitDrawing([profile], map, 503, 900)?.part, "body"); // the right edge
  assert.equal(hitDrawing([profile], map, 450, 500), null); // inside: the chart still pans
  assert.deepEqual(hitDrawing([profile], map, 500, 500, "p")?.part, { time: 1, price: 1 }); // a handle
  const moved = moveDrawing(profile, { time: 1, price: 1 }, profile.points[1], { time: 560_000, price: 480 });
  assert.equal(moved.points[1].time, 560_000);
});

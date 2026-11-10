/**
 * Chart drawings: horizontal lines, trend lines, boxes and range profiles. Points are a time
 * (epoch ms) and a raw price, so a drawing stays on the same prices and moments across
 * intervals, row sizes and zoom. Saved per user and market (see /api/v1/me/drawings). A range
 * profile uses only its points' times (the span whose volume profile it shows); their prices
 * just place its handles.
 */

export type DrawingKind = "hline" | "trend" | "box" | "profile";
const KINDS: readonly DrawingKind[] = ["hline", "trend", "box", "profile"];
export type DrawingPoint = { time: number; price: number };
export type Drawing = { id: string; kind: DrawingKind; points: DrawingPoint[] };
export type DrawTool = "cursor" | DrawingKind;

/** The server's limit per market. */
export const MAX_DRAWINGS = 200;
export const DRAWING_COLOR = "#22d3ee";
export const DRAWING_NAMES: Record<DrawingKind, string> = { hline: "Horizontal line", trend: "Trend line", box: "Box", profile: "Range profile" };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
// Matches the server's upper bound (year 2100).
const MAX_TIME = 4_102_444_800_000;

/** Points a drawing of this kind has. */
export const pointCount = (kind: DrawingKind) => (kind === "hline" ? 1 : 2);

const isPoint = (value: unknown): value is DrawingPoint => {
  const point = value as DrawingPoint;
  return Boolean(point) && Number.isInteger(point.time) && point.time >= 0 && point.time <= MAX_TIME && Number.isFinite(point.price) && point.price > 0;
};

/** The valid drawings in a stored or fetched list (malformed entries are dropped, ids kept unique). */
export function parseDrawings(value: unknown): Drawing[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const drawings: Drawing[] = [];
  for (const item of value) {
    const drawing = item as Drawing;
    if (!drawing || typeof drawing.id !== "string" || !ID_PATTERN.test(drawing.id) || seen.has(drawing.id)) continue;
    if (!KINDS.includes(drawing.kind)) continue;
    if (!Array.isArray(drawing.points) || drawing.points.length !== pointCount(drawing.kind) || !drawing.points.every(isPoint)) continue;
    seen.add(drawing.id);
    drawings.push({ id: drawing.id, kind: drawing.kind, points: drawing.points.map(({ time, price }) => ({ time, price })) });
    if (drawings.length === MAX_DRAWINGS) break;
  }
  return drawings;
}

export const newDrawingId = () => `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Screen ↔ chart coordinates of the last frame drawn. */
export type ChartMap = {
  xOfTime: (time: number) => number;
  timeOfX: (x: number) => number;
  yOfPrice: (price: number) => number;
  priceOfY: (y: number) => number;
  /** The plot's height (a range profile's edges span it). */
  height: number;
};

/**
 * What a press grabs: the whole drawing, or one handle. A handle takes its time from
 * points[time] and its price from points[price]: a trend line's ends are {0,0} and {1,1};
 * a box's four corners are every combination.
 */
export type DrawingPart = "body" | { time: 0 | 1; price: 0 | 1 };
export type DrawingHit = { drawing: Drawing; part: DrawingPart };

/** Handles of a drawing, in screen coordinates. A horizontal line is moved by its body only. */
export function drawingHandles(drawing: Drawing, map: ChartMap): { x: number; y: number; part: Exclude<DrawingPart, "body"> }[] {
  if (drawing.kind === "hline") return [];
  const corners: Exclude<DrawingPart, "body">[] = drawing.kind === "trend" || drawing.kind === "profile"
    ? [{ time: 0, price: 0 }, { time: 1, price: 1 }]
    : [{ time: 0, price: 0 }, { time: 1, price: 0 }, { time: 0, price: 1 }, { time: 1, price: 1 }];
  return corners.map((part) => ({ x: map.xOfTime(drawing.points[part.time].time), y: map.yOfPrice(drawing.points[part.price].price), part }));
}

/** Distance from (x, y) to the segment a–b. */
export function segmentDistance(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

/**
 * The drawing under (x, y): handles first (of the selected drawing, then any), then lines, box
 * edges and a range profile's two time edges (the plot's full height); the newest
 * drawing wins where they overlap. A box or profile is grabbed by its edges, so the chart
 * inside still pans.
 */
export function hitDrawing(drawings: readonly Drawing[], map: ChartMap, x: number, y: number, selectedId: string | null = null, tolerance = 6): DrawingHit | null {
  const order = [...drawings].reverse();
  const selected = order.find((drawing) => drawing.id === selectedId);
  for (const drawing of selected ? [selected, ...order] : order) {
    const handle = drawingHandles(drawing, map).find((item) => Math.hypot(item.x - x, item.y - y) <= tolerance + 2);
    if (handle) return { drawing, part: handle.part };
  }
  for (const drawing of order) {
    const [a, b] = drawing.points;
    if (drawing.kind === "hline") {
      if (Math.abs(map.yOfPrice(a.price) - y) <= tolerance) return { drawing, part: "body" };
      continue;
    }
    const ax = map.xOfTime(a.time);
    const ay = map.yOfPrice(a.price);
    const bx = map.xOfTime(b.time);
    const by = map.yOfPrice(b.price);
    const edges: [number, number, number, number][] = drawing.kind === "trend"
      ? [[ax, ay, bx, by]]
      : drawing.kind === "profile"
        ? [[ax, 0, ax, map.height], [bx, 0, bx, map.height]]
        : [[ax, ay, bx, ay], [bx, ay, bx, by], [bx, by, ax, by], [ax, by, ax, ay]];
    if (edges.some(([x1, y1, x2, y2]) => segmentDistance(x, y, x1, y1, x2, y2) <= tolerance)) return { drawing, part: "body" };
  }
  return null;
}

/** The drawing after dragging `part` from one chart point to another. */
export function moveDrawing(drawing: Drawing, part: DrawingPart, from: DrawingPoint, to: DrawingPoint): Drawing {
  if (part === "body") {
    const dt = Math.round(to.time - from.time);
    const dp = to.price - from.price;
    // A horizontal line keeps its time: only the price means anything.
    return { ...drawing, points: drawing.points.map((point) => ({ time: drawing.kind === "hline" ? point.time : Math.max(0, point.time + dt), price: Math.max(Number.EPSILON, point.price + dp) })) };
  }
  const points = drawing.points.map((point) => ({ ...point }));
  points[part.time].time = Math.max(0, Math.round(to.time));
  points[part.price].price = Math.max(Number.EPSILON, to.price);
  return { ...drawing, points };
}

const durationText = (ms: number) => {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
};

/** "+1,250.5 (+1.24%) · 14 bars · 1h 10m" from the first point to the second; unsigned for a range. */
export function measureText(a: DrawingPoint, b: DrawingPoint, intervalMs: number, signed = true): string {
  const change = b.price - a.price;
  const sign = !signed ? "" : change >= 0 ? "+" : "−";
  const price = new Intl.NumberFormat("en-US", { maximumFractionDigits: Math.abs(change) < 10 ? 2 : 1 }).format(Math.abs(change));
  const percent = ((Math.abs(change) / a.price) * 100).toFixed(2);
  const bars = Math.round(Math.abs(b.time - a.time) / intervalMs);
  return `${sign}${price} (${sign}${percent}%) · ${bars} bar${bars === 1 ? "" : "s"} · ${durationText(b.time - a.time)}`;
}

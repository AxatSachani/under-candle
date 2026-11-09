/**
 * Pulled walls for the chart (from /api/v1/pulled-walls and the live stream's pull: messages):
 * large resting orders that disappeared as price approached them without being traded. Each one
 * carries its evidence; the terminal never calls it spoofing, since intent cannot be seen in data.
 */

export type PulledWall = {
  time: number;
  side: "bid" | "ask";
  /** The row's lower price and its height. */
  rowPrice: number;
  rowSize: number;
  sizeBefore: number;
  sizeAfter: number;
  restedMs: number;
  distanceBps: number;
  formedDistanceBps: number;
  traded: number;
  mid: number;
};
/** `start`: where the read's time range began. */
export type PulledWalls = { walls: PulledWall[]; coverage: string; start: number };

const number = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
// API times are UTC; one without an offset is read as UTC, not local time.
const ZONELESS = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const time = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Date.parse(ZONELESS.test(value) ? `${value}Z` : value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

function parseWall(item: Record<string, unknown>): PulledWall | null {
  const at = time(item.event_time);
  const fields = [item.row_price, item.row_size, item.size_before, item.size_after, item.rested_ms, item.distance_bps, item.formed_distance_bps, item.traded, item.mid_price].map(number);
  if (at === null || (item.side !== "bid" && item.side !== "ask") || fields.some((value) => value === null)) return null;
  const [rowPrice, rowSize, sizeBefore, sizeAfter, restedMs, distanceBps, formedDistanceBps, traded, mid] = fields as number[];
  if (rowSize <= 0 || sizeBefore <= 0) return null;
  return { time: at, side: item.side, rowPrice, rowSize, sizeBefore, sizeAfter, restedMs, distanceBps, formedDistanceBps, traded, mid };
}

/** /api/v1/pulled-walls, validated; malformed entries are dropped. Null if it is not that response. */
export function parsePulledWalls(body: unknown): PulledWalls | null {
  if (!isObject(body) || !Array.isArray(body.pulled_walls)) return null;
  const walls = body.pulled_walls.filter(isObject).map(parseWall).filter((wall): wall is PulledWall => wall !== null);
  const start = isObject(body.range) ? time(body.range.start) : null;
  return { walls: walls.sort((left, right) => left.time - right.time), coverage: typeof body.coverage === "string" ? body.coverage : "", start: start ?? walls[0]?.time ?? Infinity };
}

/** A pull: message from the stream, or null. */
export function parseLivePulledWall(value: unknown): (PulledWall & { exchange: string; symbol: string }) | null {
  if (!isObject(value) || value.type !== "pulled_wall" || typeof value.exchange !== "string" || typeof value.symbol !== "string") return null;
  const wall = parseWall(value);
  return wall && { ...wall, exchange: value.exchange, symbol: value.symbol };
}

/** A newer read of the end of the window replaces everything from where it began; older walls are
 * kept, and those before `windowStart` (slid out of the window) dropped. */
export function mergePulledWalls(current: PulledWalls | null, incoming: PulledWalls, windowStart: number): PulledWalls {
  if (!current) return incoming;
  return {
    walls: [...current.walls.filter((wall) => wall.time >= windowStart && wall.time < incoming.start), ...incoming.walls],
    coverage: incoming.coverage || current.coverage, start: Math.min(windowStart, current.start),
  };
}

/** Adds streamed walls (a later read of the same span replaces them). */
export function addPulledWalls(current: PulledWalls | null, walls: PulledWall[]): PulledWalls {
  const base = current ?? { walls: [], coverage: "", start: walls[0]?.time ?? Infinity };
  return { ...base, walls: [...base.walls, ...walls].sort((left, right) => left.time - right.time) };
}

/** "Bid wall pulled: 20 BTC → 0.5 at 74,980–74,981" and the evidence lines, for the chart tooltip. */
export function pulledWallLines(wall: PulledWall, unit: string, formatPrice: (value: number) => string, formatQuantity: (value: number) => string): string[] {
  const clock = new Date(wall.time).toLocaleTimeString([], { hour12: false });
  const share = wall.sizeBefore > wall.sizeAfter ? wall.traded / (wall.sizeBefore - wall.sizeAfter) : 0;
  return [
    `${wall.side === "bid" ? "Bid" : "Ask"} wall pulled: ${formatQuantity(wall.sizeBefore)} → ${formatQuantity(wall.sizeAfter)} ${unit} at ${formatPrice(wall.rowPrice)}–${formatPrice(wall.rowPrice + wall.rowSize)}`,
    `  ${clock} · rested ${Math.round(wall.restedMs / 1000)} s · ${wall.formedDistanceBps.toFixed(1)} → ${wall.distanceBps.toFixed(1)} bps from price`,
    `  traded there meanwhile: ${formatQuantity(wall.traded)} ${unit} (${share < 0.1 ? (share * 100).toFixed(1) : Math.round(share * 100)}% of what left) · evidence, not proof of intent`,
  ];
}

/**
 * The scroll film's choreography as plain numbers: where the camera is at each point of the
 * scroll, which chapter is showing and the order book the 3D "liquidity city" is built from.
 * Everything is a pure function of scroll progress p ∈ [0, 1], so scrolling back rewinds.
 */

import { rng } from "../sample-data.ts";

export type Vec3 = [number, number, number];
export type CameraKey = { p: number; pos: Vec3; look: Vec3; pull?: number };

export const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
/** 0 → 1 as p moves from a to b. */
export const span = (p: number, a: number, b: number) => clamp01((p - a) / (b - a));
export const smooth = (t: number) => t * t * (3 - 2 * t);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** Scroll ranges of the chapters (copy panels and scene phases follow these). */
export const CHAPTERS = [
  { id: "hero", label: "Be the market", from: 0, to: 0.1 },
  { id: "footprint", label: "Inside the candle", from: 0.2, to: 0.38 },
  { id: "liquidity", label: "The book", from: 0.41, to: 0.54 },
  { id: "signals", label: "Swept or held", from: 0.56, to: 0.72 },
  { id: "styles", label: "Seven styles", from: 0.74, to: 0.88 },
  { id: "terminal", label: "Your terminal", from: 0.91, to: 1 },
] as const;

/** City layout (world units). The city sits below the footprint grid. */
export const CITY = { nx: 72, nz: 40, cell: 0.26, y: -7, height: 2.4 } as const;
export const CITY_W = CITY.nx * CITY.cell;
export const CITY_D = CITY.nz * CITY.cell;
const ROWS_PER_TOWER = 2;
const HALF_ROWS = (CITY.nz * ROWS_PER_TOWER) / 2;

/** City-space x for normalised time t; z for a price row (rows from the centre). */
export const cityX = (t: number) => (t - 0.5) * CITY_W;
export const cityZ = (row: number) => -(row / HALF_ROWS) * (CITY_D / 2);

/** The designed price path through the city: rises through one wall, stalls into another. */
export function cityPath(t: number): number {
  return -9 + 17 * smooth(span(t, 0.12, 0.6)) - 13 * smooth(span(t, 0.66, 0.97)) + 1.4 * Math.sin(t * 41) + 0.7 * Math.sin(t * 97 + 1.1);
}

export type CityBook = {
  levels: Float32Array; // nx * nz, 0..1, index = ix * nz + iz
  sides: Int8Array; // +1 ask (above the price), -1 bid
  sweep: { t: number; row: number; size: number };
  hold: { t: number; row: number; size: number };
};

/** Time where the path first crosses `row` going up, scanning from t = 0. */
function firstCrossUp(row: number): number {
  let previous = cityPath(0);
  for (let step = 1; step <= 2000; step += 1) {
    const t = step / 2000;
    const value = cityPath(t);
    if (previous < row && value >= row) return t;
    previous = value;
  }
  return 1;
}

/** Highest point of the path and when it happens. */
function pathPeak(): { t: number; row: number } {
  let best = { t: 0, row: -Infinity };
  for (let step = 0; step <= 2000; step += 1) {
    const t = step / 2000;
    const value = cityPath(t);
    if (value > best.row) best = { t, row: value };
  }
  return best;
}

export function buildCityBook(seed = 9): CityBook {
  const random = rng(seed);
  const { nx, nz } = CITY;
  const levels = new Float32Array(nx * nz);
  const sides = new Int8Array(nx * nz);
  const peak = pathPeak();
  const sweepRow = 1;
  const sweep = { t: firstCrossUp(sweepRow), row: sweepRow, size: 412 };
  // The held wall rests just above the high: price touches it and turns.
  const hold = { t: peak.t, row: Math.ceil(peak.row) + 1.2, size: 256 };
  const extras = Array.from({ length: 5 }, () => ({ row: Math.round((random() - 0.5) * 60), from: random() * 0.6, len: 0.2 + random() * 0.4, size: 0.4 + random() * 0.35 }));

  for (let ix = 0; ix < nx; ix += 1) {
    const t = (ix + 0.5) / nx;
    const mid = cityPath(t);
    for (let iz = 0; iz < nz; iz += 1) {
      const row = (iz + 0.5) * ROWS_PER_TOWER - HALF_ROWS;
      const distance = Math.abs(row - mid);
      let value = 0.1 + 0.3 * (1 - Math.exp(-distance / 5)) * Math.exp(-distance / 28) + (random() - 0.5) * 0.07;
      // Walls are uneven along time (size is added and pulled), so they read as ridges.
      const near = (wallRow: number) => Math.max(0, 1 - Math.abs(row - wallRow) / 1.6) * (0.72 + 0.28 * Math.sin(t * 57 + wallRow) ** 2);
      // The swept wall rests until price takes it; the held wall appears before the test and stays.
      if (t > 0.04 && t < sweep.t) value += 0.95 * near(sweep.row);
      if (t > 0.3 && t < 0.92) value += 1.0 * near(hold.row);
      for (const extra of extras) if (t > extra.from && t < extra.from + extra.len && distance > 3) value += extra.size * near(extra.row);
      if (distance < 1.4) value *= distance / 1.4; // inside the spread: taken
      levels[ix * nz + iz] = clamp01(value);
      sides[ix * nz + iz] = row >= mid ? 1 : -1;
    }
  }
  return { levels, sides, sweep, hold };
}

/** Scene drivers derived from progress: everything the shaders and meshes need. */
export function phases(p: number, book: Pick<CityBook, "sweep" | "hold">) {
  const nowA = book.sweep.t - 0.05;
  const nowB = Math.min(0.98, book.hold.t + 0.12);
  const now = p < 0.5 ? mix(0, nowA, smooth(span(p, 0.38, 0.5))) : p < 0.72 ? mix(nowA, nowB, span(p, 0.5, 0.72)) : mix(nowB, 1, span(p, 0.72, 0.9));
  return {
    hero: 1 - span(p, 0.07, 0.12), // game walls and HUD
    candle: 1 - span(p, 0.15, 0.22), // the candle body before it bursts
    burst: span(p, 0.12, 0.26), // candle explosion clock
    assemble: span(p, 0.14, 0.3), // footprint cells flying into place
    drop: span(p, 0.37, 0.47), // cells falling into the city
    cells: 1 - span(p, 0.41, 0.47),
    rise: span(p, 0.38, 0.52),
    now,
    mode: 3 * smooth(span(p, 0.75, 0.88)), // heat → thermal → bid/ask → walls
    flat: smooth(span(p, 0.89, 0.97)),
    dock: smooth(span(p, 0.9, 1)),
  };
}

export type Anchors = { candleY: number; sweep: Vec3; hold: Vec3; portrait: boolean };

/**
 * Camera keyframes; anchors place the shots on the live candle and the two signal events.
 * Portrait screens get their own hero and footprint shots (the copy sits above and below), and
 * `pull` backs the camera away from its target for the wide city shots.
 */
export function cameraKeys({ candleY, sweep, hold, portrait }: Anchors): CameraKey[] {
  const cy = CITY.y;
  const wide = portrait ? 1.5 : 1;
  const hero: CameraKey = portrait ? { p: 0, pos: [0, 1.6, 22], look: [0, 1.6, 0] } : { p: 0, pos: [-2.2, 0.2, 8.6], look: [-2.2, 0.1, 0] };
  const grid: Vec3 = portrait ? [0.7, -1.9, 13] : [-3.8, 0, 16.5]; // portrait: room for the POC callout
  return [
    hero,
    { ...hero, p: 0.08 },
    { p: 0.17, pos: [0, candleY, 1.7], look: [0, candleY, 0] },
    { p: 0.3, pos: grid, look: [grid[0], grid[1], 0] },
    { p: 0.37, pos: [grid[0], grid[1] + 0.2, grid[2] + 0.5], look: [grid[0], grid[1] - 0.2, 0] },
    // The book so far (time up to just before the sweep), seen from its growing edge.
    { p: 0.48, pos: [-0.6, cy + 4.6, 9.8], look: [-5, cy + 0.2, -0.6], pull: wide },
    { p: 0.56, pos: [sweep[0] - 6.5, cy + 2.8, sweep[2] + 6.2], look: [sweep[0], cy + 0.4, sweep[2]], pull: wide },
    { p: 0.7, pos: [hold[0] + 4.2, cy + 2.6, hold[2] + 6.8], look: [hold[0], cy + 0.6, hold[2]], pull: wide },
    { p: 0.78, pos: [9.5, cy + 5.6, 9.5], look: [0, cy, 0], pull: wide },
    { p: 0.87, pos: [-9.5, cy + 5.6, 9.5], look: [0, cy, 0], pull: wide },
    { p: 0.96, pos: [0, cy + 15.5, 0.01], look: [0, cy, 0], pull: portrait ? 1.7 : 1 },
    { p: 1, pos: [0, cy + 15.5, 0.01], look: [0, cy, 0], pull: portrait ? 1.7 : 1 },
  ];
}

/** Camera position and target at progress p (eased between keys). */
export function cameraAt(p: number, keys: CameraKey[]): { pos: Vec3; look: Vec3 } {
  const q = clamp01(p);
  let index = keys.length - 2;
  for (let k = 0; k < keys.length - 1; k += 1) {
    if (q <= keys[k + 1].p) {
      index = k;
      break;
    }
  }
  const a = keys[index];
  const b = keys[index + 1];
  const t = smooth(span(q, a.p, b.p));
  const look: Vec3 = [mix(a.look[0], b.look[0], t), mix(a.look[1], b.look[1], t), mix(a.look[2], b.look[2], t)];
  const pos: Vec3 = [mix(a.pos[0], b.pos[0], t), mix(a.pos[1], b.pos[1], t), mix(a.pos[2], b.pos[2], t)];
  const pull = mix(a.pull ?? 1, b.pull ?? 1, t);
  for (let axis = 0; axis < 3; axis += 1) pos[axis] = look[axis] + (pos[axis] - look[axis]) * pull;
  return { pos, look };
}

/**
 * Fade-in, hold and fade-out keyframes for a scroll slice, kept inside 0..1 with no repeated
 * inputs. Motion runs scroll-linked transforms on the browser's animation engine, which rejects
 * offsets outside 0..1: a slice that starts at 0 is visible from the top, one that ends at 1 stays
 * visible at the bottom.
 */
export function panelKeyframes([fadeInStart, shown, fadeOutStart, hidden]: [number, number, number, number]) {
  const input: number[] = [];
  const opacity: number[] = [];
  const y: number[] = [];
  if (fadeInStart < shown && shown > 0) input.push(Math.max(0, fadeInStart)), opacity.push(0), y.push(40);
  input.push(Math.min(1, Math.max(0, shown)), Math.min(1, fadeOutStart)), opacity.push(1, 1), y.push(0, 0);
  if (hidden <= 1) input.push(hidden), opacity.push(0), y.push(-40);
  return { input, opacity, y };
}

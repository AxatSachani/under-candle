/**
 * "Be the market": the hero's playable candle. The pointer sets a target price; the price moves
 * toward it freely until it meets a resting wall, which it has to eat (aggressive orders hitting
 * the wall) before it can pass. Pure state + step function so it can be tested without a canvas.
 * World units: 1 unit of height = USD_PER_UNIT dollars of price.
 */

import { BASE_PRICE, rng } from "../sample-data.ts";

export const USD_PER_UNIT = 40;
export const RANGE = 2.9; // target is clamped to ±RANGE units around the open
export const FREE_SPEED = 2.8; // units per second when nothing is in the way
export const EAT_SECONDS = 1.1; // a full wall takes this long to eat through
export const RESPAWN_SECONDS = 5;
export const STALL = 0.035; // price rests this far in front of a wall it is eating

export type Side = "ask" | "bid";
export type Wall = { id: number; side: Side; y: number; size: number; left: number; brokenAt: number | null; refilledAt: number };
export type GameState = {
  time: number;
  price: number; // world y, the open is 0
  high: number;
  low: number;
  delta: number; // BTC, buys minus sells
  volume: number; // BTC
  sweptUsd: number;
  broken: number;
  walls: Wall[];
  printClock: number;
  seed: () => number;
};
export type GameEvent =
  | { kind: "print"; side: "buy" | "sell"; y: number; size: number; eating: boolean }
  | { kind: "break"; wall: Wall }
  | { kind: "refill"; wall: Wall };

const LEVELS = [0.85, 1.7, 2.5];

export const priceAt = (y: number) => BASE_PRICE + y * USD_PER_UNIT;

export function createGame(seed = 42): GameState {
  const random = rng(seed);
  const walls: Wall[] = [];
  LEVELS.forEach((level, index) => {
    for (const side of ["ask", "bid"] as const) {
      const size = Math.round(140 + random() * 340);
      walls.push({ id: walls.length, side, y: side === "ask" ? level : -level, size, left: size, brokenAt: null, refilledAt: -10 - index });
    }
  });
  return { time: 0, price: 0, high: 0, low: 0, delta: 0, volume: 0, sweptUsd: 0, broken: 0, walls, printClock: 0, seed: random };
}

/** The first standing wall between the price and the target, in the direction of travel. */
export function blockingWall(state: GameState, target: number): Wall | null {
  const up = target > state.price;
  let best: Wall | null = null;
  for (const wall of state.walls) {
    if (wall.brokenAt !== null || wall.left <= 0) continue;
    if (up && wall.side === "ask" && wall.y > state.price - STALL * 2 && wall.y <= target + STALL) {
      if (!best || wall.y < best.y) best = wall;
    }
    if (!up && wall.side === "bid" && wall.y < state.price + STALL * 2 && wall.y >= target - STALL) {
      if (!best || wall.y > best.y) best = wall;
    }
  }
  return best;
}

/** Advance the game by `dt` seconds toward `target` (world y). Mutates `state`; returns events. */
export function stepGame(state: GameState, rawTarget: number, dt: number): GameEvent[] {
  const events: GameEvent[] = [];
  const step = Math.min(Math.max(dt, 0), 0.1);
  const target = Math.max(-RANGE, Math.min(RANGE, rawTarget));
  state.time += step;

  // Walls that were swept come back after a while: the book refills.
  for (const wall of state.walls) {
    if (wall.brokenAt !== null && state.time - wall.brokenAt >= RESPAWN_SECONDS) {
      const blockedByPrice = wall.side === "ask" ? state.price >= wall.y - STALL * 2 : state.price <= wall.y + STALL * 2;
      if (blockedByPrice) continue; // never refill on top of the price
      wall.size = Math.round(140 + state.seed() * 340);
      wall.left = wall.size;
      wall.brokenAt = null;
      wall.refilledAt = state.time;
      events.push({ kind: "refill", wall });
    }
  }

  const distance = target - state.price;
  if (Math.abs(distance) < 1e-4) return events;
  const direction = Math.sign(distance);
  const wall = blockingWall(state, target);
  const side = direction > 0 ? "buy" : "sell";

  if (wall) {
    const front = wall.y - direction * STALL;
    const toFront = front - state.price;
    if (Math.sign(toFront) === direction && Math.abs(toFront) > 1e-3) {
      // Travel up to the wall first.
      const move = direction * Math.min(Math.abs(toFront), FREE_SPEED * step);
      state.price += move;
      emitTrickle(state, events, side, Math.abs(move));
    } else {
      // At the wall: eat it.
      state.price = front;
      const eaten = Math.min(wall.left, (wall.size / EAT_SECONDS) * step);
      wall.left -= eaten;
      state.volume += eaten;
      state.delta += direction * eaten;
      state.sweptUsd += eaten * priceAt(wall.y);
      state.printClock += step;
      if (state.printClock >= 0.045) {
        state.printClock = 0;
        events.push({ kind: "print", side, y: wall.y, size: eaten / step * 0.045, eating: true });
      }
      if (wall.left <= 1e-6) {
        wall.left = 0;
        wall.brokenAt = state.time;
        state.broken += 1;
        events.push({ kind: "break", wall });
      }
    }
  } else {
    const move = direction * Math.min(Math.abs(distance), FREE_SPEED * step);
    state.price += move;
    emitTrickle(state, events, side, Math.abs(move));
  }

  state.high = Math.max(state.high, state.price);
  state.low = Math.min(state.low, state.price);
  return events;
}

/** Free movement still trades: small prints in the direction of travel. */
function emitTrickle(state: GameState, events: GameEvent[], side: "buy" | "sell", moved: number) {
  state.printClock += moved;
  if (state.printClock < 0.09) return;
  state.printClock = 0;
  const size = Math.round((0.2 + state.seed() * 2.6) * 100) / 100;
  state.volume += size;
  state.delta += side === "buy" ? size : -size;
  events.push({ kind: "print", side, y: state.price, size, eating: false });
}

export function formatUsd(value: number): string {
  if (value >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(0)}K`;
  return `$${value.toFixed(0)}`;
}

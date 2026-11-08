import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAPTERS, buildCityBook, cameraAt, cameraKeys, cityPath, panelKeyframes, phases } from "../app/(site)/_components/film/film-math.ts";
import { EAT_SECONDS, RESPAWN_SECONDS, STALL, createGame, formatUsd, stepGame, type GameEvent } from "../app/(site)/_components/film/market-game.ts";

const run = (state: ReturnType<typeof createGame>, target: number, seconds: number, dt = 1 / 60) => {
  const events: GameEvent[] = [];
  for (let elapsed = 0; elapsed < seconds; elapsed += dt) events.push(...stepGame(state, target, dt));
  return events;
};

test("price moves freely until the first wall, then rests in front of it", () => {
  const game = createGame();
  const wall = game.walls.find((item) => item.side === "ask" && item.y === 0.85)!;
  run(game, 3, 0.5);
  assert.ok(Math.abs(game.price - (wall.y - STALL)) < 1e-9, `price ${game.price} should rest at the wall`);
  assert.ok(wall.left < wall.size, "the wall is being eaten");
  assert.equal(game.broken, 0);
});

test("eating a wall breaks it, books the swept value and lets price through", () => {
  const game = createGame();
  const wall = game.walls.find((item) => item.side === "ask" && item.y === 0.85)!;
  const size = wall.size;
  const events = run(game, 1.2, 0.4 + EAT_SECONDS + 0.3);
  const breaks = events.filter((event) => event.kind === "break");
  assert.equal(breaks.length, 1);
  assert.equal(game.broken, 1);
  assert.equal(wall.left, 0);
  assert.ok(game.price > wall.y, "price passed the swept wall");
  assert.ok(game.sweptUsd >= size * 75_800, "swept value counts the whole wall at its price");
  assert.ok(game.delta > size * 0.99, "buyers ate it: positive delta");
});

test("selling into a bid wall is symmetric", () => {
  const game = createGame();
  run(game, -1.2, 0.4 + EAT_SECONDS + 0.3);
  assert.equal(game.broken, 1);
  assert.ok(game.price < -0.85);
  assert.ok(game.delta < 0);
  assert.ok(game.low < -0.85 && game.high === 0);
});

test("a swept wall refills after the respawn delay, but never on top of the price", () => {
  const game = createGame();
  const wall = game.walls.find((item) => item.side === "ask" && item.y === 0.85)!;
  run(game, 1.2, 0.4 + EAT_SECONDS + 0.3);
  assert.notEqual(wall.brokenAt, null);
  // Price still above the old wall: no refill even after the delay.
  run(game, 1.2, RESPAWN_SECONDS + 0.5);
  assert.notEqual(wall.brokenAt, null);
  // Back below it: the wall comes back with a fresh size.
  const events = run(game, 0, 3);
  assert.ok(events.some((event) => event.kind === "refill" && event.wall === wall));
  assert.equal(wall.brokenAt, null);
  assert.equal(wall.left, wall.size);
});

test("the target is clamped and huge frame gaps do not teleport the price", () => {
  const game = createGame();
  stepGame(game, 50, 5);
  assert.ok(game.price <= 0.85, "price cannot jump over a wall in one long frame");
});

test("formatUsd scales to K, M and B", () => {
  assert.equal(formatUsd(950), "$950");
  assert.equal(formatUsd(31_400), "$31K");
  assert.equal(formatUsd(68_420_000), "$68.4M");
  assert.equal(formatUsd(2_100_000_000), "$2.10B");
});

test("the city path sweeps one wall and only touches the held wall", () => {
  const book = buildCityBook();
  assert.ok(book.sweep.t > 0.2 && book.sweep.t < book.hold.t, "the sweep comes before the hold");
  for (let step = 0; step <= 1000; step += 1) assert.ok(cityPath(step / 1000) < book.hold.row, "price never trades through the held wall");
  assert.ok(cityPath(Math.min(1, book.sweep.t + 0.05)) > book.sweep.row, "price trades through the swept wall");
  // Levels are normalised.
  for (const level of book.levels) assert.ok(level >= 0 && level <= 1);
});

test("chapters are ordered and the scene drivers stay in range", () => {
  for (let index = 1; index < CHAPTERS.length; index += 1) assert.ok(CHAPTERS[index].from >= CHAPTERS[index - 1].to);
  const book = buildCityBook();
  let previousNow = 0;
  for (let step = 0; step <= 200; step += 1) {
    const drivers = phases(step / 200, book);
    for (const [name, value] of Object.entries(drivers)) assert.ok(value >= 0 && value <= (name === "mode" ? 3 : 1), `${name}=${value}`);
    assert.ok(drivers.now >= previousNow - 1e-9, "time in the city never runs backwards while scrolling forward");
    previousNow = drivers.now;
  }
});

test("the camera path is continuous", () => {
  for (const portrait of [false, true]) {
    const keys = cameraKeys({ candleY: 0.4, sweep: [-1.3, -7, 0], hold: [2.2, -7, -1.5], portrait });
    for (let step = 1; step <= 2000; step += 1) {
      const next = cameraAt(step / 2000, keys);
      const before = cameraAt((step - 1) / 2000, keys);
      const jump = Math.hypot(next.pos[0] - before.pos[0], next.pos[1] - before.pos[1], next.pos[2] - before.pos[2]);
      assert.ok(jump < 0.4, `camera jumped ${jump.toFixed(3)} at p=${step / 2000} (portrait ${portrait})`);
    }
    assert.deepEqual(cameraAt(1, keys).look, [0, -7, 0]);
  }
});

test("panel keyframes stay inside 0..1 and strictly increase (Motion runs them on the browser animation engine)", () => {
  const ranges: [number, number, number, number][] = [[0, 0, 0.065, 0.1], [0.9, 0.95, 1, 2], ...CHAPTERS.slice(1, 5).map((item) => [item.from - 0.02, item.from + 0.015, item.to - 0.02, item.to + 0.01] as [number, number, number, number])];
  for (const range of ranges) {
    const { input, opacity, y } = panelKeyframes(range);
    assert.equal(input.length, opacity.length);
    assert.equal(input.length, y.length);
    for (let index = 0; index < input.length; index += 1) {
      assert.ok(input[index] >= 0 && input[index] <= 1, `offset ${input[index]} outside 0..1 for ${range}`);
      if (index) assert.ok(input[index] > input[index - 1], `offsets must increase for ${range}`);
    }
  }
  // The hero is visible at the top; the final panel stays visible at the bottom.
  assert.equal(panelKeyframes([0, 0, 0.065, 0.1]).opacity[0], 1);
  assert.equal(panelKeyframes([0.9, 0.95, 1, 2]).opacity.at(-1), 1);
});

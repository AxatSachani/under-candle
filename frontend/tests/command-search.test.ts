import assert from "node:assert/strict";
import { test } from "node:test";
import { searchCommands, typingInto } from "../app/components/command-search.ts";

const commands = [
  { group: "Interval", label: "1m candles" },
  { group: "Interval", label: "5m candles" },
  { group: "View", label: "Footprint" },
  { group: "View", label: "Liquidity map", keywords: "heatmap order book" },
  { group: "Layers", label: "VWAP" },
  { group: "Panes", label: "Volume pane" },
  { group: "Market", label: "ETHUSDT PERP", keywords: "ethereum" },
];
const labels = (query: string) => searchCommands(commands, query).map((command) => command.label);

test("an empty query lists every command in order", () => {
  assert.deepEqual(labels("  "), commands.map((command) => command.label));
});

test("every word must start a word of the label, group or keywords, in any order", () => {
  assert.deepEqual(labels("5m"), ["5m candles"]);
  assert.deepEqual(labels("candles 1"), ["1m candles"]);
  assert.deepEqual(labels("heat"), ["Liquidity map"]);
  assert.deepEqual(labels("ether"), ["ETHUSDT PERP"]);
  assert.deepEqual(labels("map xyz"), []);
  // Inside a word does not count: "print" is not the start of "Footprint".
  assert.deepEqual(labels("print"), []);
});

test("label matches rank above group or keyword matches, and the first word highest", () => {
  // "v": VWAP and Volume start with it (first word); "View" is only the group of two others.
  assert.deepEqual(labels("v"), ["VWAP", "Volume pane", "Footprint", "Liquidity map"]);
  // "pane": a label word for Volume pane, only the group of nothing else.
  assert.deepEqual(labels("pane"), ["Volume pane"]);
});

test("key presses in fields are not shortcuts", () => {
  assert.equal(typingInto({ tagName: "INPUT", isContentEditable: false } as unknown as EventTarget), true);
  assert.equal(typingInto({ tagName: "SELECT", isContentEditable: false } as unknown as EventTarget), true);
  assert.equal(typingInto({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget), true);
  assert.equal(typingInto({ tagName: "CANVAS", isContentEditable: false } as unknown as EventTarget), false);
  assert.equal(typingInto(null), false);
});

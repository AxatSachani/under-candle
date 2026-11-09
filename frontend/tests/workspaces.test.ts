import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_WORKSPACES, cleanName, currentWorkspace, parseWorkspaces, sameLayout, saveWorkspace, type Workspace } from "../app/components/workspaces.ts";

type Layout = { interval: string; panes: string[] };
const parseLayout = (raw: unknown): Layout => {
  const value = raw as Partial<Layout>;
  return { interval: typeof value.interval === "string" ? value.interval : "5m", panes: Array.isArray(value.panes) ? value.panes : [] };
};
const scalp: Workspace<Layout> = { id: "w1", name: "Scalp", layout: { interval: "1m", panes: ["delta"] } };
const swing: Workspace<Layout> = { id: "w2", name: "Swing", layout: { interval: "1h", panes: ["cvd"] } };

test("stored workspaces are validated: bad ids, empty or duplicate names and missing layouts are dropped", () => {
  const stored = [scalp, { id: "w3", name: "  scalp ", layout: {} }, { id: "bad id", name: "X", layout: {} }, { id: "w4", name: "   ", layout: {} },
    { id: "w5", name: "No layout" }, { id: "w6", name: "  Range   day  ", layout: { interval: 7 } }];
  const parsed = parseWorkspaces(stored, parseLayout);
  assert.deepEqual(parsed.map((workspace) => workspace.name), ["Scalp", "Range day"]);
  // Each layout is re-validated: a bad field falls back to its default.
  assert.deepEqual(parsed[1].layout, { interval: "5m", panes: [] });
  assert.deepEqual(parseWorkspaces("nope", parseLayout), []);
  const many = Array.from({ length: MAX_WORKSPACES + 3 }, (_, index) => ({ id: `w${index}`, name: `L${index}`, layout: {} }));
  assert.equal(parseWorkspaces(many, parseLayout).length, MAX_WORKSPACES);
});

test("names are trimmed, collapsed and capped", () => {
  assert.equal(cleanName("  ETH \n liquidity   map "), "ETH liquidity map");
  assert.equal(cleanName("x".repeat(60)).length, 40);
});

test("saving under an existing name (any case) replaces it in place; a new name is added until the list is full", () => {
  const replaced = saveWorkspace([scalp, swing], "SCALP", { interval: "3m", panes: [] });
  assert.deepEqual(replaced?.list.map((workspace) => [workspace.id, workspace.name, workspace.layout.interval]), [["w1", "SCALP", "3m"], ["w2", "Swing", "1h"]]);
  const added = saveWorkspace([scalp], "Swing", swing.layout, "w9");
  assert.deepEqual(added?.list.map((workspace) => workspace.id), ["w1", "w9"]);
  assert.equal(saveWorkspace([scalp], "   ", swing.layout), null);
  const full = Array.from({ length: MAX_WORKSPACES }, (_, index) => ({ id: `w${index}`, name: `L${index}`, layout: swing.layout }));
  assert.equal(saveWorkspace(full, "One more", swing.layout), null);
  assert.equal(saveWorkspace(full, "l3", scalp.layout)?.list[3].layout, scalp.layout); // replacing still works when full
});

test("the current workspace is the last applied one (modified once changed), else an exact match", () => {
  assert.equal(sameLayout({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true);
  assert.equal(sameLayout({ panes: ["delta", "cvd"] }, { panes: ["cvd", "delta"] }), false);
  assert.deepEqual(currentWorkspace([scalp, swing], scalp.layout, "w1"), { workspace: scalp, modified: false });
  assert.deepEqual(currentWorkspace([scalp, swing], { interval: "5m", panes: ["delta"] }, "w1"), { workspace: scalp, modified: true });
  assert.deepEqual(currentWorkspace([scalp, swing], { panes: ["cvd"], interval: "1h" }, null), { workspace: swing, modified: false });
  assert.equal(currentWorkspace([scalp, swing], { interval: "5m", panes: [] }, "deleted"), null);
});

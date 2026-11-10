import assert from "node:assert/strict";
import { test } from "node:test";
import { isTuningText, parseTunables, parseTuning, tuningLabel, tuningString } from "../app/components/signal-tuning.ts";

const tunables = parseTunables({
  settings: [
    { name: "cooldown_bars", group: "all", label: "Repeat cooldown", help: "h", integer: true, min: "0", max: "10", step: "1", default: "3" },
    { name: "absorption_volume_ratio", group: "absorption", label: "Absorbed volume", help: "h", integer: false, min: "1.5", max: "6", step: "0.1", default: "2.5" },
    { name: "absorption_dominance", group: "absorption", label: "Aggressor dominance", help: "h", integer: false, min: "0.5", max: "0.9", step: "0.01", default: "0.6" },
    { name: "broken", label: "x", min: "a" },
  ],
})!;

test("signal tuning: settings are parsed and malformed ones dropped", () => {
  assert.deepEqual(tunables.map((tunable) => tunable.name), ["cooldown_bars", "absorption_volume_ratio", "absorption_dominance"]);
  assert.equal(tunables[1].default, 2.5);
  assert.equal(parseTunables({ nope: [] }), null);
});

test("signal tuning: the string is canonical like the server's (sorted, on step, defaults dropped)", () => {
  assert.equal(tuningString({ cooldown_bars: 2, absorption_volume_ratio: 3.0000001 }, tunables), "absorption_volume_ratio=3,cooldown_bars=2");
  assert.equal(tuningString({ cooldown_bars: 3, absorption_volume_ratio: 2.5 }, tunables), "");
  assert.equal(tuningString({ absorption_dominance: 0.749999, unknown: 4 }, tunables), "absorption_dominance=0.75");
  assert.equal(tuningString({ absorption_volume_ratio: 99 }, tunables), "absorption_volume_ratio=6"); // clamped to the range
  assert.deepEqual(parseTuning("absorption_volume_ratio=3,cooldown_bars=2,bad"), { absorption_volume_ratio: 3, cooldown_bars: 2 });
  assert.equal(tuningLabel("cooldown_bars=2", tunables), "Repeat cooldown 2 (default 3)");
});

test("signal tuning: only plausible strings are restored from storage", () => {
  assert.ok(isTuningText("") && isTuningText("absorption_volume_ratio=3,cooldown_bars=2"));
  assert.ok(!isTuningText("a=1;drop") && !isTuningText(5) && !isTuningText("x".repeat(401)));
});

/**
 * Signal tuning (see backend app/signal_tuning.py): a compact string of the thresholds that
 * differ from the defaults, "absorption_volume_ratio=3,cooldown_bars=2" (sorted, defaults left
 * out; "" = the defaults). The chart, research and new signal alerts all use the saved one.
 */

export type Tunable = { name: string; group: string; label: string; help: string; integer: boolean; min: number; max: number; step: number; default: number };

export const TUNING_GROUPS: readonly [string, string][] = [
  ["all", "All signals"], ["absorption", "Absorption"], ["exhaustion", "Exhaustion"], ["trapped_traders", "Trapped traders"], ["delta_divergence", "Delta divergence"],
];

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

/** /api/v1/signals/settings, validated; null if it is not that response. */
export function parseTunables(body: unknown): Tunable[] | null {
  if (!isObject(body) || !Array.isArray(body.settings)) return null;
  const tunables: Tunable[] = [];
  for (const item of body.settings) {
    if (!isObject(item) || typeof item.name !== "string" || typeof item.label !== "string") continue;
    const [min, max, step, fallback] = [item.min, item.max, item.step, item.default].map(Number);
    if (![min, max, step, fallback].every(Number.isFinite) || step <= 0 || min > max) continue;
    tunables.push({
      name: item.name, group: typeof item.group === "string" ? item.group : "all", label: item.label, help: typeof item.help === "string" ? item.help : "",
      integer: item.integer === true, min, max, step, default: fallback,
    });
  }
  return tunables;
}

/** A plausible stored tuning string (the server validates it properly). */
export const isTuningText = (value: unknown): value is string => typeof value === "string" && value.length <= 400 && /^[a-z_]+=[0-9.]+(,[a-z_]+=[0-9.]+)*$|^$/.test(value);

/** name -> value of a tuning string; malformed parts are ignored. */
export function parseTuning(text: string): Record<string, number> {
  const values: Record<string, number> = {};
  for (const part of text.split(",")) {
    const [name, raw] = part.split("=");
    const value = Number(raw);
    if (name && raw !== undefined && Number.isFinite(value)) values[name.trim()] = value;
  }
  return values;
}

/** The decimals a step has (0.05 -> 2), to print values exactly. */
const decimals = (step: number) => (String(step).split(".")[1] ?? "").length;
/** A value on its step, as the server prints it ("3", "0.75"). */
export const stepValue = (value: number, tunable: Tunable) => Number(value.toFixed(decimals(tunable.step)));

/** The canonical tuning string: known settings only, on their step and range, defaults dropped, sorted. */
export function tuningString(values: Record<string, number>, tunables: readonly Tunable[]): string {
  return tunables
    .filter((tunable) => values[tunable.name] !== undefined)
    .map((tunable) => [tunable, Math.min(tunable.max, Math.max(tunable.min, stepValue(values[tunable.name], tunable)))] as const)
    .filter(([tunable, value]) => value !== tunable.default)
    .map(([tunable, value]) => `${tunable.name}=${String(value)}`)
    .sort()
    .join(",");
}

/** "Absorbed volume 3 (default 2.5) · Repeat cooldown 2 (default 3)", or "" for the defaults. */
export function tuningLabel(text: string, tunables: readonly Tunable[]): string {
  const values = parseTuning(text);
  return tunables.filter((tunable) => values[tunable.name] !== undefined).map((tunable) => `${tunable.label} ${values[tunable.name]} (default ${tunable.default})`).join(" · ");
}

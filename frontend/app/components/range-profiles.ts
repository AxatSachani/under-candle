/**
 * Range profiles (from /api/v1/profile): the volume profile of a time span, for range-profile
 * drawings and the prior session's levels. Rows are at the chart's row size, so they line up
 * with the footprint.
 */

export type ProfileRow = { price: number; bid: number; ask: number; volume: number; delta: number };
export type RangeProfile = {
  start: number;
  end: number;
  /** Whether the whole span has happened (a running one is refreshed). */
  complete: boolean;
  rowSize: number;
  rows: ProfileRow[];
  poc: number | null;
  vah: number | null;
  val: number | null;
  volume: number;
  delta: number;
};
export type RangeProfileState = { status: "loading" } | { status: "ready"; profile: RangeProfile } | { status: "error"; message: string };

const number = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const ZONELESS = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const time = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Date.parse(ZONELESS.test(value) ? `${value}Z` : value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

/** /api/v1/profile, validated; null if it is not that response. */
export function parseRangeProfile(body: unknown): RangeProfile | null {
  if (!isObject(body) || !Array.isArray(body.rows) || !isObject(body.range)) return null;
  const start = time(body.range.start);
  const end = time(body.range.end);
  const rowSize = number(body.row_size);
  if (start === null || end === null || rowSize === null || rowSize <= 0) return null;
  const rows: ProfileRow[] = [];
  for (const item of body.rows) {
    if (!isObject(item)) continue;
    const price = number(item.price);
    const bid = number(item.bid) ?? 0;
    const ask = number(item.ask) ?? 0;
    if (price === null) continue;
    rows.push({ price, bid, ask, volume: number(item.volume) ?? bid + ask, delta: number(item.delta) ?? ask - bid });
  }
  return {
    start, end, complete: body.complete === true, rowSize, rows: rows.sort((left, right) => left.price - right.price),
    poc: number(body.poc), vah: number(body.vah), val: number(body.val), volume: number(body.volume) ?? 0, delta: number(body.delta) ?? 0,
  };
}

/** The span a range-profile drawing covers, earliest first. */
export const profileSpan = (points: readonly { time: number }[]): [number, number] => {
  const [a, b] = [points[0].time, points[1].time];
  return a <= b ? [a, b] : [b, a];
};

/** The cache key of a profile request. */
export const profileKey = (market: string, rowSize: string, start: number, end: number) => `${market}|${rowSize}|${start}|${end}`;

/** "POC 74,520 · VA 74,510–74,530 · 1,234 BTC · Δ +56" (prices with the row size's decimals). */
export function profileSummary(profile: RangeProfile, unit: string, formatPrice: (value: number) => string, formatQuantity: (value: number) => string): string {
  if (!profile.rows.length || profile.poc === null) return "No trades in this range";
  const delta = `${profile.delta > 0 ? "+" : profile.delta < 0 ? "−" : ""}${formatQuantity(Math.abs(profile.delta))}`;
  const area = profile.val !== null && profile.vah !== null ? ` · VA ${formatPrice(profile.val)}–${formatPrice(profile.vah + profile.rowSize)}` : "";
  return `POC ${formatPrice(profile.poc)}${area} · ${formatQuantity(profile.volume)} ${unit} · Δ ${delta}${profile.complete ? "" : " · live"}`;
}

export const DAY_MS = 86_400_000;
/** The UTC day (the terminal's session) a moment falls in. */
export const sessionDayOf = (time: number) => Math.floor(time / DAY_MS) * DAY_MS;

/** A horizontal reference level on the chart, drawn from `from` to the right edge. */
export type ReferenceLevel = { price: number; label: string; tone: "poc" | "value"; from: number };

/**
 * The prior session's POC, VAH and VAL as reference levels from the current session's start
 * (`sessionStart`), at each row's middle like the naked POCs. A naked POC at the same row is
 * folded in (one line, "pPOC · naked"); `naked` comes back without it.
 */
export function priorSessionLevels<T extends { price: number }>(profile: RangeProfile | null, sessionStart: number, naked: readonly T[]): { levels: ReferenceLevel[]; naked: readonly T[] } {
  // Only the session just before this one (a day change leaves the old profile until the new one loads).
  if (!profile || profile.poc === null || profile.end !== sessionStart) return { levels: [], naked };
  const half = profile.rowSize / 2;
  const nakedPoc = naked.some((level) => level.price === profile.poc);
  const levels: ReferenceLevel[] = [{ price: profile.poc + half, label: nakedPoc ? "pPOC · naked" : "pPOC", tone: "poc", from: sessionStart }];
  if (profile.vah !== null && profile.vah !== profile.poc) levels.push({ price: profile.vah + half, label: "pVAH", tone: "value", from: sessionStart });
  if (profile.val !== null && profile.val !== profile.poc) levels.push({ price: profile.val + half, label: "pVAL", tone: "value", from: sessionStart });
  return { levels, naked: nakedPoc ? naked.filter((level) => level.price !== profile.poc) : naked };
}

/**
 * Saved layouts ("workspaces"): a name and a snapshot of the terminal's layout settings
 * (market, interval, rows, view, panes, layers). Kept in the account's settings document.
 */

export type Workspace<L> = { id: string; name: string; layout: L };

export const MAX_WORKSPACES = 20;
export const WORKSPACE_NAME_MAX = 40;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/** A name as stored: trimmed, inner whitespace collapsed, at most WORKSPACE_NAME_MAX characters. */
export const cleanName = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, WORKSPACE_NAME_MAX).trim();

const sameName = (left: string, right: string) => left.toLocaleLowerCase() === right.toLocaleLowerCase();

/** Valid workspaces from a stored list; each layout goes through `parseLayout`, which validates it. */
export function parseWorkspaces<L>(value: unknown, parseLayout: (raw: unknown) => L): Workspace<L>[] {
  if (!Array.isArray(value)) return [];
  const workspaces: Workspace<L>[] = [];
  for (const item of value) {
    const raw = item as { id?: unknown; name?: unknown; layout?: unknown } | null;
    if (!raw || typeof raw.id !== "string" || !ID_PATTERN.test(raw.id) || typeof raw.name !== "string") continue;
    const name = cleanName(raw.name);
    if (!name || workspaces.some((workspace) => workspace.id === raw.id || sameName(workspace.name, name))) continue;
    if (!raw.layout || typeof raw.layout !== "object") continue;
    workspaces.push({ id: raw.id, name, layout: parseLayout(raw.layout) });
    if (workspaces.length === MAX_WORKSPACES) break;
  }
  return workspaces;
}

/** JSON with object keys sorted, so two layouts compare by content, not key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sameLayout = (left: unknown, right: unknown) => canonical(left) === canonical(right);

export const newWorkspaceId = () => `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * The list after saving `layout` under `name`: a workspace with that name (any case) is
 * replaced in place, otherwise one is added. Null when the name is empty or the list is full.
 */
export function saveWorkspace<L>(list: readonly Workspace<L>[], name: string, layout: L, id: string = newWorkspaceId()): { list: Workspace<L>[]; saved: Workspace<L> } | null {
  const clean = cleanName(name);
  if (!clean) return null;
  const existing = list.find((workspace) => sameName(workspace.name, clean));
  if (existing) {
    const saved = { ...existing, name: clean, layout };
    return { list: list.map((workspace) => (workspace.id === existing.id ? saved : workspace)), saved };
  }
  if (list.length >= MAX_WORKSPACES) return null;
  const saved = { id, name: clean, layout };
  return { list: [...list, saved], saved };
}

/**
 * Which workspace the screen shows: the last one applied, marked modified once the layout has
 * changed since, or else any workspace whose layout matches exactly.
 */
export function currentWorkspace<L>(list: readonly Workspace<L>[], layout: L, lastId: string | null): { workspace: Workspace<L>; modified: boolean } | null {
  const last = list.find((workspace) => workspace.id === lastId);
  if (last) return { workspace: last, modified: !sameLayout(last.layout, layout) };
  const match = list.find((workspace) => sameLayout(workspace.layout, layout));
  return match ? { workspace: match, modified: false } : null;
}

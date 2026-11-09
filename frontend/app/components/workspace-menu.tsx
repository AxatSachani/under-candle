"use client";

import { useEffect, useState } from "react";
import { Popover } from "./popover";
import { MAX_WORKSPACES, WORKSPACE_NAME_MAX, cleanName, type Workspace } from "./workspaces";

const HELP = [
  "Layouts",
  "Save the market, interval, rows, view, panes and layers under a name, and switch between them in one click. Saved to your account.",
] as const;

/**
 * The saved-layouts menu: apply one, update the current one after changing it, save the screen
 * under a new name (an existing name is replaced), or delete one (two clicks).
 */
export function WorkspaceMenu<L>({
  workspaces,
  current,
  describe,
  onApply,
  onSave,
  onDelete,
}: {
  workspaces: Workspace<L>[];
  current: { workspace: Workspace<L>; modified: boolean } | null;
  describe: (layout: L) => string;
  onApply: (workspace: Workspace<L>) => void;
  /** Saves the screen under this name; false when it could not be saved. */
  onSave: (name: string) => boolean;
  onDelete: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  useEffect(() => {
    if (!confirmDelete) return undefined;
    const timer = window.setTimeout(() => setConfirmDelete(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  const clean = cleanName(name);
  const existing = workspaces.find((workspace) => workspace.name.toLocaleLowerCase() === clean.toLocaleLowerCase());
  const full = workspaces.length >= MAX_WORKSPACES && !existing;
  const label = current ? (
    <>Layout: <b className="workspace-name">{current.workspace.name}</b>{current.modified && <i className="workspace-dirty" title="Changed since it was applied">•</i>}</>
  ) : "Layouts";

  return (
    <Popover label={label} help={HELP} align="right" active={Boolean(current)}>
      {(close) => (
        <>
          <div className="menu-section">
            <h3>Saved layouts</h3>
            {workspaces.length ? (
              <ul className="workspace-list">
                {workspaces.map((workspace) => {
                  const active = current?.workspace.id === workspace.id;
                  return (
                    <li key={workspace.id} className={active ? "active" : ""}>
                      <button type="button" className="workspace-apply" aria-current={active ? "true" : undefined} onClick={() => { onApply(workspace); close(); }}>
                        <b>{active && "✓ "}{workspace.name}{active && current?.modified ? " (changed)" : ""}</b>
                        <small>{describe(workspace.layout)}</small>
                      </button>
                      {active && current?.modified && (
                        <button type="button" className="workspace-action" onClick={() => onSave(workspace.name)} data-tip={`Save the screen as it is now into “${workspace.name}”.`}>
                          Update
                        </button>
                      )}
                      <button
                        type="button"
                        className={`workspace-action${confirmDelete === workspace.id ? " confirm" : ""}`}
                        aria-label={confirmDelete === workspace.id ? `Confirm: delete layout ${workspace.name}` : `Delete layout ${workspace.name}`}
                        onClick={() => {
                          if (confirmDelete !== workspace.id) {
                            setConfirmDelete(workspace.id);
                            return;
                          }
                          setConfirmDelete(null);
                          onDelete(workspace.id);
                        }}
                      >
                        {confirmDelete === workspace.id ? "Delete?" : "×"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted workspace-empty">None yet. Set up the chart the way you like it, then save it below.</p>
            )}
          </div>
          <form
            className="menu-section workspace-save"
            onSubmit={(event) => {
              event.preventDefault();
              if (clean && !full && onSave(clean)) setName("");
            }}
          >
            <h3>Save the screen as</h3>
            <div className="workspace-save-row">
              <input
                aria-label="Layout name"
                placeholder="e.g. ETH scalping"
                maxLength={WORKSPACE_NAME_MAX}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <button type="submit" className="primary" disabled={!clean || full}>{existing ? "Replace" : "Save"}</button>
            </div>
            <small className="muted">
              {full
                ? `At most ${MAX_WORKSPACES} layouts; delete one first.`
                : existing
                  ? `Replaces “${existing.name}”.`
                  : "Market, interval, rows, view, panes and layers. Alert sounds and big-trade sizes stay as they are."}
            </small>
          </form>
        </>
      )}
    </Popover>
  );
}

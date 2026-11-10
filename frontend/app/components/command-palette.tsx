"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { searchCommands, type Command } from "./command-search";

/** ⌘ on a Mac, Ctrl elsewhere. */
export const modifierKey = () => (typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl ");

/** A modal over the terminal: closes on Escape or a click outside, and gives focus back on close. */
export function Modal({ label, onClose, className, children }: { label: string; onClose: () => void; className: string; children: ReactNode }) {
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    return () => previous?.focus?.();
  }, []);
  return (
    <div className="modal-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`modal ${className}`} role="dialog" aria-modal="true" aria-label={label} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), onClose())}>
        {children}
      </div>
    </div>
  );
}

/** Search every terminal action by name; arrows choose, Enter runs. */
export function CommandPalette({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const results = useMemo(() => searchCommands(commands, query), [commands, query]);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const active = results[Math.min(selected, results.length - 1)];

  useEffect(() => setSelected(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, results]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };

  return (
    <Modal label="Command palette" onClose={onClose} className="palette">
      <input
        autoFocus
        className="palette-input"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={active ? `${listId}-${active.id}` : undefined}
        aria-label="Search commands"
        placeholder="Search: 5m, liquidity, ETH, VWAP, replay…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            setSelected((current) => (results.length ? (Math.min(current, results.length - 1) + step + results.length) % results.length : 0));
          } else if (event.key === "Enter") {
            event.preventDefault();
            run(active);
          } else if (event.key === "Tab") {
            event.preventDefault();
          }
        }}
      />
      <ul ref={listRef} id={listId} role="listbox" className="palette-list" aria-label="Commands">
        {results.map((command, index) => (
          <li
            key={command.id}
            id={`${listId}-${command.id}`}
            role="option"
            aria-selected={command === active}
            className={command === active ? "selected" : ""}
            onPointerMove={() => index !== selected && setSelected(index)}
            onClick={() => run(command)}
          >
            <span className="palette-check" aria-hidden="true">{command.active ? "✓" : ""}</span>
            <span className="palette-label">{command.label}</span>
            <span className="palette-group">{command.group}</span>
            {command.hint && <kbd>{command.hint}</kbd>}
          </li>
        ))}
        {!results.length && <li className="palette-empty" role="presentation">No command matches “{query}”.</li>}
      </ul>
      <footer className="palette-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> choose</span>
        <span><kbd>Enter</kbd> run</span>
        <span><kbd>Esc</kbd> close</span>
      </footer>
    </Modal>
  );
}

type Swatch = { color: string; label: string; shape?: "box" | "ring" | "line" | "split" | "diamond" };
const COLOUR_KEY: Swatch[] = [
  { color: "#16c784", label: "Aggressive buys (lifting the ask); bold = imbalance" },
  { color: "#ef4458", label: "Aggressive sells (hitting the bid); bold = imbalance" },
  { color: "linear-gradient(90deg, #ff5c70 50%, #2ff0a6 50%)", label: "Stacked imbalances (three or more in a row)", shape: "split" },
  { color: "#f5c542", label: "POC, value area high and low", shape: "ring" },
  { color: "#8b5cf6", label: "Session VWAP", shape: "line" },
  { color: "rgba(56, 132, 255, .75)", label: "Live book: resting bids" },
  { color: "rgba(255, 150, 60, .75)", label: "Live book: resting asks" },
  { color: "#14a86e", label: "Bullish signal (A absorption, E exhaustion, T trapped, S sweep, D divergence)" },
  { color: "#e0435a", label: "Bearish signal" },
  { color: "#ef4458", label: "Long liquidated (diamond; size = value)", shape: "diamond" },
  { color: "#16c784", label: "Short liquidated (diamond)", shape: "diamond" },
];

/** Every keyboard shortcut, the chart's mouse gestures and what the colours mean. */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const mod = modifierKey();
  const alt = mod === "⌘" ? "⌥" : "Alt ";
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => closeRef.current?.focus(), []);
  const sections: [string, [string, string][]][] = [
    ["Anywhere", [[`${mod}K`, "Command palette"], ["?", "This list"], ["1 – 6", "Interval 1m, 3m, 5m, 15m, 30m, 1h"], ["F", "Footprint"], ["L", "Liquidity map"], ["Esc", "Close a dialog or menu"]]],
    ["Chart (click it first)", [["← →", "Pan time (Shift: 10 bars)"], ["↑ ↓", "Pan price"], ["+  −", "Zoom time"], ["Shift +  Shift −", "Zoom price"], ["Home · End · Esc", "Back to the latest bar"]]],
    ["Drawing", [[`${alt}H`, "Horizontal line: click a price"], [`${alt}T`, "Trend line: drag or click twice"], [`${alt}B`, "Box: drag or click two corners"], [`${alt}P`, "Range profile: drag across time"], ["Click a line", "Select it; drag it or its handles"], ["Delete", "Remove the selected drawing"], ["Esc", "Cancel the tool, then the selection"]]],
    ["Mouse", [["Drag", "Pan"], ["Wheel", "Zoom time"], [`${mod}wheel or pinch`, "Zoom price"], ["Drag an axis", "Scale it"], ["Double-click", "Reset the view"], ["Right-click", "Price alert at that level"]]],
  ];
  return (
    <Modal label="Keyboard shortcuts" onClose={onClose} className="shortcuts">
      <header className="shortcuts-head">
        <h2>Shortcuts and colours</h2>
        <button ref={closeRef} type="button" className="tool-button" onClick={onClose} aria-label="Close">Esc</button>
      </header>
      <div className="shortcuts-grid">
        {sections.map(([title, rows]) => (
          <section key={title}>
            <h3>{title}</h3>
            <dl>
              {rows.map(([keys, action]) => (
                <div key={keys}>
                  <dt><kbd>{keys}</kbd></dt>
                  <dd>{action}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <section>
          <h3>Colours</h3>
          <ul className="colour-key">
            {COLOUR_KEY.map((item) => (
              <li key={item.label}>
                <i className={`key-${item.shape ?? "box"}`} style={item.shape === "ring" ? { borderColor: item.color } : { background: item.color }} aria-hidden="true" />
                {item.label}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/** A toolbar button that opens a small panel; closes on outside click or Escape, or when the
 * panel (given as a function) calls `close`. */
export function Popover({ label, help, active = false, children, align = "left", buttonClassName = "tool-button", caret = true }: { label: ReactNode; help?: readonly [string, string]; active?: boolean; children: ReactNode | ((close: () => void) => ReactNode); align?: "left" | "right"; buttonClassName?: string; caret?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div className="popover" ref={ref}>
      <button type="button" className={`${buttonClassName}${active ? " active" : ""}${open ? " open" : ""}`} aria-haspopup="dialog" aria-expanded={open} data-tip-title={help?.[0]} data-tip={open ? undefined : help?.[1]} onClick={() => setOpen((value) => !value)}>
        {label}{caret && <> <span aria-hidden="true">▾</span></>}
      </button>
      {open && <div className={`popover-panel ${align}`} role="dialog">{typeof children === "function" ? children(() => setOpen(false)) : children}</div>}
    </div>
  );
}

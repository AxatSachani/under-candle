"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { apiJson, failureMessage } from "../lib/api";
import { Modal } from "./command-palette";
import { TUNING_GROUPS, parseTunables, parseTuning, stepValue, tuningString, type Tunable } from "./signal-tuning";

// The tunable settings change only with a deploy: read once per page load.
let tunablesRequest: Promise<Tunable[]> | null = null;
export function loadTunables(): Promise<Tunable[]> {
  tunablesRequest ??= apiJson("/api/v1/signals/settings", { cache: "no-store" }).then((body) => {
    const tunables = parseTunables(body);
    if (!tunables) throw new Error("unexpected signal settings response");
    return tunables;
  });
  tunablesRequest.catch(() => {
    tunablesRequest = null; // a failure is tried again next time
  });
  return tunablesRequest;
}

/** The thresholds behind the order-flow signals, applied to the chart as they change. */
export function SignalTuningDialog({ tuning, onChange, onClose, signalCount }: { tuning: string; onChange: (tuning: string) => void; onClose: () => void; signalCount: number }) {
  const [tunables, setTunables] = useState<Tunable[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, number>>(() => parseTuning(tuning));
  const timer = useRef(0);
  const doneRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    loadTunables().then(setTunables).catch((failure: unknown) => setError(failureMessage(failure, "signal settings")));
  }, []);
  useEffect(() => doneRef.current?.focus(), [tunables]);
  // Applied a moment after the last change (a slider drag is one change, not dozens of requests).
  const apply = (next: Record<string, number>) => {
    setValues(next);
    window.clearTimeout(timer.current);
    if (tunables) timer.current = window.setTimeout(() => onChange(tuningString(next, tunables)), 350);
  };
  // Leaving applies what is set at once.
  const close = () => {
    window.clearTimeout(timer.current);
    if (tunables) onChange(tuningString(values, tunables));
    onClose();
  };
  const tuned = tunables ? tuningString(values, tunables) !== "" : false;
  const groups = useMemo(() => TUNING_GROUPS.map(([group, title]) => [title, (tunables ?? []).filter((tunable) => tunable.group === group)] as const).filter(([, items]) => items.length), [tunables]);

  return (
    <Modal label="Signal settings" onClose={close} className="tuning">
      <header className="shortcuts-head">
        <h2>Signal settings</h2>
        <span className="tuning-count">{signalCount} signal{signalCount === 1 ? "" : "s"} in view</span>
      </header>
      <div className="tuning-body">
        {error && <p className="tuning-note error">{error}</p>}
        {!tunables && !error && <p className="tuning-note">Loading…</p>}
        {groups.map(([title, items]) => (
          <section key={title}>
            <h3>{title}</h3>
            {items.map((tunable) => {
              const value = values[tunable.name] ?? tunable.default;
              const changed = stepValue(value, tunable) !== tunable.default;
              const id = `tuning-${tunable.name}`;
              return (
                <div key={tunable.name} className={`tuning-row${changed ? " changed" : ""}`}>
                  <label htmlFor={id}>{tunable.label}</label>
                  <input id={id} type="range" min={tunable.min} max={tunable.max} step={tunable.step} value={value}
                    aria-describedby={`${id}-help`} onChange={(event) => apply({ ...values, [tunable.name]: Number(event.target.value) })} />
                  <output htmlFor={id}>{stepValue(value, tunable)}</output>
                  <button type="button" className="tool-button" disabled={!changed} aria-label={`Reset ${tunable.label} to ${tunable.default}`}
                    data-tip={`Default ${tunable.default}`} onClick={() => apply({ ...values, [tunable.name]: tunable.default })}>↺</button>
                  <p id={`${id}-help`}>{tunable.help} Default {tunable.default}.</p>
                </div>
              );
            })}
          </section>
        ))}
        <p className="tuning-note">Research uses these settings, and new signal alerts keep the settings they were created with. Stricter settings mean fewer, stronger signals; check them in Research before relying on them.</p>
      </div>
      <footer className="tuning-foot">
        <button type="button" className="tool-button" disabled={!tuned} onClick={() => apply({})}>Reset all</button>
        <button ref={doneRef} type="button" className="primary" onClick={close}>Done</button>
      </footer>
    </Modal>
  );
}

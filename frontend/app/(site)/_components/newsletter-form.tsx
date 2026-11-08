"use client";

import { useId, useState } from "react";
import { apiJson, failureMessage } from "../../lib/api";

type State = { kind: "idle" } | { kind: "sending" } | { kind: "done" } | { kind: "error"; message: string };

/** Newsletter sign-up: inline validation, a hidden honeypot field and a real server reply. */
export function NewsletterForm({ source, compact = false }: { source: string; compact?: boolean }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const id = useId();
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid) {
      setState({ kind: "error", message: "Enter a valid email address." });
      return;
    }
    setState({ kind: "sending" });
    try {
      const website = (new FormData(event.currentTarget).get("website") as string) ?? "";
      await apiJson("/api/v1/public/newsletter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: email.trim(), source, website }),
      });
      setState({ kind: "done" });
    } catch (error) {
      setState({ kind: "error", message: failureMessage(error, "newsletter") });
    }
  };

  if (state.kind === "done") {
    return (
      <p className="s-news-done" role="status">
        <span aria-hidden="true">✓</span> You&apos;re on the list. Release notes and research, about twice a month.
      </p>
    );
  }
  return (
    <form className={`s-news${compact ? " compact" : ""}`} onSubmit={submit} noValidate>
      <label htmlFor={id} className="s-sr">Email address</label>
      <div className="s-news-field">
        <input
          id={id}
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder="you@desk.com"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
            if (state.kind === "error") setState({ kind: "idle" });
          }}
          aria-invalid={state.kind === "error"}
          aria-describedby={`${id}-help`}
          required
        />
        {/* Honeypot: hidden from people, filled by bots. */}
        <input type="text" name="website" tabIndex={-1} autoComplete="off" className="s-hp" aria-hidden="true" />
        <button type="submit" className="s-btn s-btn-primary s-btn-sm" disabled={state.kind === "sending"}>
          {state.kind === "sending" ? "Joining" : "Subscribe"}
        </button>
      </div>
      <p id={`${id}-help`} className={`s-news-help${state.kind === "error" ? " error" : ""}`} role={state.kind === "error" ? "alert" : undefined}>
        {state.kind === "error" ? state.message : "Release notes and order-flow research. No spam; unsubscribe any time."}
      </p>
    </form>
  );
}

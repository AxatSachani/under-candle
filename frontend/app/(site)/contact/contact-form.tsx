"use client";

import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { apiJson, failureMessage } from "../../lib/api";

const TOPICS = [
  { value: "general", label: "General question" },
  { value: "sales", label: "Desk / team plan" },
  { value: "support", label: "Help with the terminal" },
  { value: "partnership", label: "Partnership" },
  { value: "press", label: "Press" },
  { value: "privacy", label: "Privacy request" },
] as const;

type Topic = (typeof TOPICS)[number]["value"];
type Errors = Partial<Record<"name" | "email" | "message", string>>;

/**
 * Contact form, styled as an order ticket: a ticket number and clock, the topic picked like an
 * order type and a FILLED stamp when the server accepts it. Inline validation per field,
 * errors beside the field, a real server reply.
 */
export function ContactForm() {
  const [values, setValues] = useState({ name: "", email: "", company: "", topic: "general" as Topic, message: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [status, setStatus] = useState<{ kind: "idle" | "sending" | "sent" } | { kind: "error"; message: string }>({ kind: "idle" });
  const [ticket, setTicket] = useState("······");
  const [clock, setClock] = useState("--:--:--");
  const reduce = useReducedMotion();

  // Ticket number and clock are client-only (they would differ between server and browser).
  useEffect(() => {
    setTicket(Math.random().toString(16).slice(2, 8).toUpperCase());
    const tick = () => setClock(new Date().toISOString().slice(11, 19));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // A link such as /contact?topic=sales preselects the topic.
  useEffect(() => {
    const topic = new URLSearchParams(window.location.search).get("topic");
    if (topic && TOPICS.some((item) => item.value === topic)) setValues((current) => ({ ...current, topic: topic as Topic }));
  }, []);

  const validate = (next = values): Errors => {
    const found: Errors = {};
    if (!next.name.trim()) found.name = "Add your name.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email.trim())) found.email = "Enter a valid email address.";
    if (next.message.trim().length < 10) found.message = "Write at least 10 characters.";
    return found;
  };

  const update = (field: keyof typeof values, value: string) => {
    const next = { ...values, [field]: value };
    setValues(next);
    if (errors[field as keyof Errors]) setErrors(validate(next));
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length) {
      document.getElementById(`contact-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    setStatus({ kind: "sending" });
    try {
      const website = (new FormData(event.currentTarget).get("website") as string) ?? "";
      await apiJson("/api/v1/public/contact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...values, name: values.name.trim(), email: values.email.trim(), website }),
      });
      setStatus({ kind: "sent" });
    } catch (error) {
      setStatus({ kind: "error", message: failureMessage(error, "contact") });
    }
  };

  const state = status.kind === "sent" ? "Filled" : status.kind === "sending" ? "Sending" : status.kind === "error" ? "Rejected" : "Draft";
  const head = (
    <div className="s-ticket-head" aria-hidden="true">
      <span>Ticket <b>#{ticket}</b></span>
      <span className="s-num">{clock} UTC</span>
      <span className={`s-ticket-state ${state.toLowerCase()}`}>{state}</span>
    </div>
  );
  const topicLabel = TOPICS.find((item) => item.value === values.topic)?.label;

  if (status.kind === "sent") {
    return (
      <div className="s-form s-ticket s-glass" role="status">
        {head}
        <motion.span className="s-stamp" initial={reduce ? false : { scale: 2.4, rotate: -24, opacity: 0 }} animate={{ scale: 1, rotate: -12, opacity: 1 }} transition={{ type: "spring", stiffness: 300, damping: 16 }} aria-hidden="true">Filled</motion.span>
        <h2 style={{ fontSize: 26 }}>Message received.</h2>
        <p style={{ color: "var(--muted)" }}>Thanks, {values.name.trim().split(" ")[0]}. We reply from a real inbox, usually within two working days.</p>
        <dl className="s-ticket-summary">
          <div><dt>Ticket</dt><dd>#{ticket}</dd></div>
          <div><dt>Topic</dt><dd>{topicLabel}</dd></div>
          <div><dt>Reply to</dt><dd>{values.email.trim()}</dd></div>
        </dl>
        <button type="button" className="s-btn s-btn-glass" style={{ justifySelf: "start" }} onClick={() => { setValues({ ...values, message: "" }); setStatus({ kind: "idle" }); setTicket(Math.random().toString(16).slice(2, 8).toUpperCase()); }}>Open a new ticket</button>
      </div>
    );
  }

  return (
    <form className="s-form s-ticket s-glass" onSubmit={submit} noValidate aria-describedby="contact-privacy">
      {head}
      <div className="s-form-row">
        <Field id="name" label="Name" error={errors.name}>
          <input id="contact-name" autoComplete="name" value={values.name} onChange={(event) => update("name", event.target.value)} onBlur={() => values.name && setErrors((current) => ({ ...current, name: validate().name }))} aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "contact-name-error" : undefined} required />
        </Field>
        <Field id="email" label="Email" error={errors.email}>
          <input id="contact-email" type="email" inputMode="email" autoComplete="email" value={values.email} onChange={(event) => update("email", event.target.value)} onBlur={() => values.email && setErrors((current) => ({ ...current, email: validate().email }))} aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? "contact-email-error" : undefined} required />
        </Field>
      </div>
      <Field id="company" label="Company" optional>
        <input id="contact-company" autoComplete="organization" value={values.company} onChange={(event) => update("company", event.target.value)} />
      </Field>
      <fieldset className="s-field s-topics">
        <legend>Topic</legend>
        <div className="s-topic-chips">
          {TOPICS.map((topic) => (
            <label key={topic.value} className={values.topic === topic.value ? "on" : undefined}>
              <input type="radio" name="topic" value={topic.value} checked={values.topic === topic.value} onChange={() => update("topic", topic.value)} />
              {topic.label}
            </label>
          ))}
        </div>
      </fieldset>
      <Field id="message" label="Message" error={errors.message}>
        <textarea id="contact-message" value={values.message} onChange={(event) => update("message", event.target.value)} aria-invalid={Boolean(errors.message)} aria-describedby={errors.message ? "contact-message-error" : "contact-message-count"} maxLength={5000} required />
        <span id="contact-message-count" className="s-count s-num">{values.message.length.toLocaleString("en-US")} / 5,000</span>
      </Field>
      <input type="text" name="website" tabIndex={-1} autoComplete="off" className="s-hp" aria-hidden="true" />
      {status.kind === "error" && <p className="s-form-status err" role="alert">{status.message}</p>}
      <div className="s-form-foot">
        <p id="contact-privacy">We use your details only to reply. See the <a href="/legal/privacy" className="s-link">privacy policy</a>.</p>
        <button type="submit" className="s-btn s-btn-primary" disabled={status.kind === "sending"}>{status.kind === "sending" ? "Sending" : "Send ticket"}</button>
      </div>
    </form>
  );
}

function Field({ id, label, error, optional, children }: { id: string; label: string; error?: string; optional?: boolean; children: React.ReactNode }) {
  return (
    <div className="s-field">
      <label htmlFor={`contact-${id}`}>
        {label} {optional && <small>(optional)</small>}
      </label>
      {children}
      {error && <span id={`contact-${id}-error`} className="s-field-error">{error}</span>}
    </div>
  );
}

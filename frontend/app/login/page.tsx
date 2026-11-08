"use client";

import { useEffect, useState } from "react";
import { LogoMark } from "../(site)/_components/logo";

const ERRORS: Record<string, string> = {
  cancelled: "Sign-in was cancelled.",
  expired: "The sign-in link expired. Please try again.",
  google: "Google sign-in failed. Please try again.",
  not_allowed: "This account does not have access yet.",
  disabled: "This account is disabled. Contact support.",
};

export default function LoginPage() {
  const [error, setError] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState("/terminal");
  const [available, setAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const code = query.get("error");
    if (code) setError(ERRORS[code] ?? ERRORS.google);
    const back = query.get("return_to");
    if (back && back.startsWith("/") && !back.startsWith("//")) setReturnTo(back);
    void fetch("/api/v1/auth/config", { cache: "no-store" })
      .then((response) => response.json())
      .then((body: { google?: boolean }) => setAvailable(Boolean(body.google)))
      .catch(() => setAvailable(false));
  }, []);

  return (
    <main className="login-page">
      <section className="login-card">
        <div className="login-brand">
          <span className="login-mark" aria-hidden="true"><LogoMark size={34} /></span>
          <div>
            <h1>Undercandle</h1>
            <p>Footprint, liquidity and order-flow analytics for BTCUSDT perpetual futures.</p>
          </div>
        </div>
        {error && <p className="login-error" role="alert">{error}</p>}
        <a
          className={`google-button${available === false ? " disabled" : ""}`}
          href={available === false ? undefined : `/api/v1/auth/google/login?return_to=${encodeURIComponent(returnTo)}`}
          aria-disabled={available === false}
        >
          <svg viewBox="0 0 18 18" aria-hidden="true" width="18" height="18">
            <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z" />
            <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z" />
            <path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z" />
            <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z" />
          </svg>
          Continue with Google
        </a>
        {available === false && <p className="login-note">Google sign-in is not configured on this server.</p>}
        <p className="login-note">
          Analytics only. The platform never places orders, and nothing here is financial advice.
        </p>
      </section>
    </main>
  );
}

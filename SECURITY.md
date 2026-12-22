# Security policy

## Reporting a vulnerability

**Please don't open a public issue.** Report privately through GitHub:
**Security → Report a vulnerability** on this repository
(<https://github.com/AxatSachani/under-candle/security/advisories/new>).

Include what you found, how to reproduce it, and what an attacker could do with it. You'll
get an acknowledgement within 7 days. Please give us a reasonable time to fix it before
disclosing publicly; we'll credit you in the advisory unless you'd rather not.

## Scope

In scope: the API and ingester (`backend/`), the website and terminal (`frontend/`), and the
deployment files (`docker-compose*.yml`, `deploy/`). Problems in someone's self-hosted copy
that come from this code are in scope.

Especially interesting:
- reading or changing another user's data: settings, drawings, alert rules and fired alerts,
  saved backtests;
- an alert delivered to anyone other than the rule's owner;
- the Google sign-in flow (state, nonce, PKCE, the `return_to` redirect), session theft or
  fixation, and reaching the development sign-in when `ENVIRONMENT=production`;
- bypassing the same-origin check on writes, or cross-site WebSocket hijacking of `/ws/market`;
- query injection through API parameters into ClickHouse or Postgres;
- bypassing the per-user research limit or the per-IP limit on the public forms;
- anything that makes the platform show wrong market data (for example trades counted twice
  or a gap shown as quiet trading).

Out of scope: denial of service by sheer traffic volume, reports from automated scanners
without a working proof, and missing headers that don't lead to an attack.

## What we store (so you know what's sensitive)

- **Accounts (Postgres):** the Google account id, email, name and picture URL; sessions as
  SHA-256 hashes of the token, with the browser's user agent and IP address; terminal settings,
  chart drawings, alert rules and fired alerts, saved backtests.
- **Public website (Postgres):** newsletter sign-ups (email) and contact-form messages. No IP
  addresses are stored for these.
- **Market data (ClickHouse, Redis):** public Binance trades, order books and derivatives data.

The platform never holds exchange API keys and never places orders.

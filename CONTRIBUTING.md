# Contributing to Undercandle

Thanks for helping! Undercandle is open source (Apache-2.0). Anyone can fork it, open
issues and send pull requests. **Only the maintainer (@AxatSachani) can approve and merge
into `main`.**

## Project rules

These apply to every change, whoever (or whatever) writes it:

1. **Analytics only.** The platform never places orders, never holds exchange API keys and
   never gives trading advice. Market data comes from public endpoints only.
2. **No look-ahead.** A signal, statistic or backtest result may only use data up to its own
   candle. Anything computed on a candle that is still forming is marked provisional. Every new
   calculation needs a test that proves this.
3. **Executed trades, not guesses.** Buy/sell volume comes from the exchange's aggressor
   flag (`m`), never from candle direction. Missing data stays missing: gaps are shown and
   excluded, never filled or interpolated.
4. **Every user's data is theirs alone.** Every query on per-user data is scoped by the
   signed-in user's id; alerts go only to the rule owner's channel (`alerts:<user id>`).
   Every data route and the WebSocket need a session; writes must pass the same-origin check.
5. **Migrations are append-only.** Postgres migrations (`backend/pg/`) are checksummed:
   never edit an applied one, add the next number. ClickHouse DDL lives in `backend/sql/`.
6. **No secrets or personal data** in code, fixtures, logs, screenshots or commits. Use
   `example.com` / `example.test` addresses in tests.

## How a change gets in

1. **Open or pick an issue first** for anything bigger than a typo, so we agree on the
   approach before you write code. Comment that you're taking it.
2. **Fork** the repository and create a branch from `main`:
   `feat/short-name`, `fix/short-name`, `docs/short-name` or `chore/short-name`.
3. **Make one focused change.** Keep unrelated formatting or refactors out of it.
4. **Run the checks locally** (below). CI runs the same ones.
5. **Open a pull request** against `main` and fill in the template. Link the issue
   (`Closes #123`). Add before/after screenshots for anything visual.
6. **Review:** the maintainer reviews every PR (CODEOWNERS). Push follow-up commits to the
   same branch and resolve every review thread.
7. **Merge:** when the checks are green and the review is approved, the maintainer
   squash-merges. Nobody else can merge, push to `main`, force-push or delete it.

### Commit messages

Short, imperative summary (≤ 72 characters), then a blank line and the *why* if it isn't
obvious. The PR is squash-merged, so its title becomes the commit on `main`: make the title a
good summary.

## Local setup and checks

Needs Docker, Python 3.12 and Node 26.

```sh
cp .env.example .env              # Google keys are optional locally, see README
docker compose up -d --build      # http://localhost:3000

cd backend
python3.12 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q     # unit and API tests, no databases needed
ORDERFLOW_INTEGRATION=1 .venv/bin/python -m pytest -q tests/test_integration_clickhouse.py   # against the running ClickHouse

cd ../frontend
npm ci
npm run typecheck && npm test && npm run build
npm run e2e                       # Playwright against mocked API responses
```

Without Google keys, sign in locally with a one-time link:
`docker compose exec api python -m app.devtools login-link --email you@example.test`.

CI on every PR runs the backend tests, `pip-audit`, the frontend type check, unit tests,
`npm audit` and production build, a compose and Caddyfile check, both Docker image builds and
a secret scan (gitleaks). All of them must pass.

### Code style

- **Python:** type hints, `from __future__ import annotations`, the standard library first.
  Keep a module's existing style (line length up to ~140).
- **TypeScript:** strict mode (`npm run typecheck`). Pure logic goes in its own module with a
  test in `frontend/tests/`, so it is testable without a browser.
- **Formatting:** follow `.editorconfig` (4 spaces in Python, 2 elsewhere).
- **Dependencies:** a new dependency needs a reason in the PR description.
- **API changes:** update the backend model, the frontend types and the README's API list in
  the same PR.

## Reporting wrong data

If a footprint, delta, CVD or signal disagrees with the exchange's own data, open a
**Wrong data** issue with the market, interval, time (UTC), what Undercandle showed and what
the exchange shows. Data-correctness bugs are the highest priority in this project.

## Security

Never report security problems in public issues. See [SECURITY.md](SECURITY.md).

## Code of conduct

Be kind. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

By contributing you agree that your contribution is licensed under the project's
[Apache License 2.0](LICENSE).

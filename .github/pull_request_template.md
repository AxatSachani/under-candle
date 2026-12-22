## What and why

<!-- One focused change per PR. Link the issue: "Closes #123". -->

## How I checked it

- [ ] `cd backend && python -m pytest -q` passes
- [ ] `cd frontend && npm run typecheck && npm test && npm run build` passes
- [ ] `cd frontend && npm run e2e` passes (UI changes), or I updated the screenshots on purpose
- [ ] Ran it locally (`docker compose up -d --build`) and looked at the change in the browser
- [ ] Screenshots for UI changes (before / after)

## Project rules (CONTRIBUTING.md) — tick what applies

- [ ] Analytics only: no order placement, no exchange keys, no trading advice wording
- [ ] No look-ahead: new calculations only use data up to their candle, with a test proving it
- [ ] Missing data stays missing (gaps shown and excluded, never filled)
- [ ] Per-user data is scoped by the signed-in user's id; alerts reach only the rule owner
- [ ] New Postgres migration is a new numbered file (applied migrations are never edited)
- [ ] API changed: backend model, frontend types and the README API list updated together
- [ ] No secrets, tokens or personal data in code, fixtures, logs or screenshots

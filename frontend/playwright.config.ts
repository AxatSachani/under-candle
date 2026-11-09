import { defineConfig, devices } from "@playwright/test";

// Screenshot tests against recorded data (e2e/mock-api.ts): no backend, no sign-in. Baselines
// live in e2e/__screenshots__ and are made on one machine; refresh them with
// `npm run e2e -- --update-snapshots=all` after an intended visual change (plain --update-snapshots
// only rewrites baselines that fail).
export default defineConfig({
  testDir: "e2e",
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
  fullyParallel: true,
  timeout: 60_000,
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: "disabled", caret: "hide" } },
  use: { baseURL: "http://127.0.0.1:3100", ...devices["Desktop Chrome"], deviceScaleFactor: 1 },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer: { command: "npm run build && npx next start -H 127.0.0.1 -p 3100", url: "http://127.0.0.1:3100/terminal", reuseExistingServer: true, timeout: 240_000 },
});

import { expect, test, type Page } from "@playwright/test";
import { chartReady, mockBackend } from "./mock-api";

/** Nothing sticks out of the page sideways, and the header's last item (the account) is on screen. */
async function expectFitsWidth(page: Page) {
  const layout = await page.evaluate(() => {
    const avatar = document.querySelector(".topbar .toolbar.end > :last-child")?.getBoundingClientRect();
    return { scroll: document.documentElement.scrollWidth, width: window.innerWidth, avatarRight: avatar ? avatar.right : null };
  });
  expect(layout.scroll).toBeLessThanOrEqual(layout.width);
  expect(layout.avatarRight).not.toBeNull();
  expect(layout.avatarRight!).toBeLessThanOrEqual(layout.width);
}

for (const [width, height] of [[1366, 768], [1512, 900], [1920, 1080]]) {
  test(`terminal fits and looks right at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await mockBackend(page);
    await page.goto("/terminal");
    await chartReady(page);
    await expectFitsWidth(page);
    await expect(page).toHaveScreenshot(`terminal-${width}.png`, { fullPage: true });
  });
}

test("liquidity map", async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await mockBackend(page, { settings: { chartView: "liquidity" } });
  await page.goto("/terminal");
  await chartReady(page);
  await expect(page).toHaveScreenshot("liquidity-map.png");
});

test("second chart beside the main one", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mockBackend(page, { settings: { split: { exchange: "BINANCE_USDM", symbol: "BTCUSDT", interval: "15m", aggregation: "10" } } });
  await page.goto("/terminal");
  await chartReady(page);
  await page.waitForFunction(() => !document.querySelector(".second-chart .loading"));
  await expect(page.getByRole("region", { name: "Second chart: BTCUSDT 15m" })).toBeVisible();
  await expectFitsWidth(page);
  await expect(page).toHaveScreenshot("second-chart.png");
});

test("command palette finds settings by name", async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await mockBackend(page);
  await page.goto("/terminal");
  await chartReady(page);
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill("liq");
  await expect(page.getByRole("listbox", { name: "Commands" }).getByRole("option").first()).toContainText("Liquidity map");
  await expect(page.locator(".modal.palette")).toHaveScreenshot("palette.png");
  await page.keyboard.press("Escape");
  await expect(page.locator(".modal.palette")).toHaveCount(0);
});

test("shortcut list and colour key", async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await mockBackend(page);
  await page.goto("/terminal");
  await chartReady(page);
  await page.keyboard.type("?");
  await expect(page.locator(".modal.shortcuts")).toHaveScreenshot("shortcuts.png");
});

test("first-run tour opens once and walks six steps", async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await mockBackend(page, { tourSeen: false });
  await page.goto("/terminal");
  await chartReady(page);
  const card = page.locator(".tour-card");
  await expect(card).toContainText("1 of 6");
  await expect(page).toHaveScreenshot("tour-step-1.png");
  for (let step = 2; step <= 6; step += 1) {
    await page.keyboard.press("Enter");
    await expect(card).toContainText(`${step} of 6`);
  }
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
  await page.reload();
  await chartReady(page);
  await expect(page.locator(".tour-card")).toHaveCount(0);
});

test("drawing a horizontal line saves it for the market", async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await mockBackend(page);
  const saved = page.waitForRequest((request) => request.method() === "PUT" && request.url().includes("/api/v1/me/drawings/BINANCE_USDM/BTCUSDT"));
  await page.goto("/terminal");
  await chartReady(page);
  await page.getByRole("button", { name: "Horizontal line" }).click();
  const chart = page.locator(".chart-panel canvas.chart");
  const box = (await chart.boundingBox())!;
  await chart.click({ position: { x: box.width * 0.4, y: box.height * 0.3 } });
  const body = (await saved).postDataJSON() as { drawings: { kind: string; points: unknown[] }[] };
  expect(body.drawings).toHaveLength(1);
  expect(body.drawings[0].kind).toBe("hline");
  await expect(page.getByRole("button", { name: "Delete the selected drawing" })).toBeEnabled();
});

test("liquidations, open interest and funding", async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await mockBackend(page, { settings: { panes: ["liq", "oi"] } });
  await page.goto("/terminal");
  await chartReady(page);
  await expect(page.locator(".legend")).toContainText("Liquidations (3)");
  // The header follows the stream: funding, time to settlement (2 h at the frozen clock) and open interest.
  const funding = page.locator(".stats > div", { hasText: "Funding · OI" });
  await expect(funding).toContainText("+0.0100%");
  await expect(funding).toContainText("1h 59m");
  await expect(funding).toContainText("81,612");
  await expectFitsWidth(page);
  await expect(page).toHaveScreenshot("liquidations-oi.png");
});

test("pulled walls on the chart", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await mockBackend(page, { settings: { showLiquidations: false } });
  await page.goto("/terminal");
  await chartReady(page);
  await expect(page.locator(".legend")).toContainText("Pulled walls (2)");
  const chart = page.locator(".chart-panel canvas.chart");
  await expect(chart).toHaveScreenshot("pulled-walls.png");
  // Hovering the bid's marker (11:06, 74,390) shows its evidence.
  await chart.hover({ position: { x: 155, y: 281 } });
  await expect(chart).toHaveScreenshot("pulled-walls-evidence.png");
  // The layer chip hides them.
  await page.getByRole("button", { name: "Pulled walls" }).click();
  await expect(page.locator(".legend")).not.toContainText("Pulled walls");
});

test("range profile drawing and prior-day levels", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await mockBackend(page, { settings: { showLiquidations: false, showPulledWalls: false } });
  const saved = page.waitForRequest((request) => request.method() === "PUT" && request.url().includes("/api/v1/me/drawings/BINANCE_USDM/BTCUSDT"));
  // Profile requests start the moment the drawing exists (with the save), so they are collected throughout.
  const profiles: URL[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/profile")) profiles.push(new URL(request.url()));
  });
  await page.goto("/terminal");
  await chartReady(page);
  await page.getByRole("button", { name: "Range profile" }).click();
  const chart = page.locator(".chart-panel canvas.chart");
  const box = (await chart.boundingBox())!;
  // Drag across about five candles.
  await page.mouse.move(box.x + 260, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 420, box.y + 210, { steps: 6 });
  await page.mouse.up();
  const body = (await saved).postDataJSON() as { drawings: { kind: string; points: { time: number }[] }[] };
  expect(body.drawings.map((drawing) => drawing.kind)).toEqual(["profile"]);
  const start = Math.min(...body.drawings[0].points.map((point) => point.time));
  await expect.poll(() => profiles.find((url) => Date.parse(url.searchParams.get("start") ?? "") === start)?.searchParams.get("aggregation")).toBe("10");
  // The prior day (the UTC day before the frozen clock) was read for the levels.
  expect(profiles.some((url) => url.searchParams.get("end") === "2026-11-09T00:00:00.000Z")).toBe(true);
  // Off the chart, so no hover tooltip covers the selected profile's summary.
  await page.mouse.move(box.x + box.width / 2, box.y - 40);
  await expect(chart).toHaveScreenshot("range-profile.png");
});

test("signal settings: tuning reloads the signals with it and is saved", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await mockBackend(page);
  const signalRequests: URL[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/signals?")) signalRequests.push(new URL(request.url()));
  });
  await page.goto("/terminal");
  await chartReady(page);
  await page.getByRole("tab", { name: /Signals/ }).click();
  await expect(page.locator(".signal-tuning-bar")).toContainText("Default settings");
  await page.getByRole("button", { name: "Tune…" }).click();
  const dialog = page.getByRole("dialog", { name: "Signal settings" });
  const slider = dialog.getByRole("slider", { name: "Absorbed volume" });
  await expect(slider).toBeVisible();
  await expect(dialog).toHaveScreenshot("signal-settings.png");
  const saved = page.waitForRequest((request) => request.method() === "PUT" && request.url().includes("/api/v1/me/settings") && (request.postDataJSON() as { signalTuning?: string }).signalTuning === "absorption_volume_ratio=3");
  // Arrow keys move a range input one step: 2.5 -> 3.0.
  await slider.focus();
  for (let step = 0; step < 5; step += 1) await slider.press("ArrowRight");
  await expect(dialog.locator(".tuning-row.changed output")).toHaveText("3");
  await expect.poll(() => signalRequests.some((url) => url.searchParams.get("tuning") === "absorption_volume_ratio=3")).toBe(true);
  await saved;
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".signal-tuning-bar")).toContainText("Tuned settings");
});

test("spot vs perp CVD pane", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await mockBackend(page, { settings: { panes: ["spot", "cvd"] } });
  await page.goto("/terminal");
  await chartReady(page);
  await expectFitsWidth(page);
  await expect(page.locator(".chart-panel canvas.chart")).toHaveScreenshot("spot-perp-cvd.png");
});

import { expect, test } from "@playwright/test";
import { fixedNow, mockBackend } from "./mock-api";

const at = () => fixedNow().getTime() / 1000;
const process = (role: string, host: string, extra: Record<string, unknown> = {}) => ({
  id: `${role}:${host}:1`, role, host, pid: 1, uptime_s: 7_200, at: at(), rss_mib: 182.5, cpu_seconds: 120,
  loop_lag_ms: { p50: 0.4, p99: 3.1, max: 12.0 },
  http: { in_flight: 1, requests: 12_400, errors: 0, routes: { "/api/v1/footprint": { count: 6_100, errors: 0, p50_ms: 38, p95_ms: 140 }, "/api/v1/signals": { count: 4_200, errors: 0, p50_ms: 22, p95_ms: 90 } } },
  clickhouse: { queries: 3_100, errors: 0, seconds: 410 }, sockets: { open: 42, opened: 77, closed_behind: 0 }, shared: { hits: 5_200, misses: 2_900 },
  rates: { requests_per_s: 4.2, errors_per_s: 0, queries_per_s: 1.1, query_load: 0.05, cpu_pct: 6.5, shared_hits_per_s: 1.7 },
  ...extra,
});

test("status page shows each process to admins", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mockBackend(page, {
    metrics: {
      publish_seconds: 5,
      processes: [
        process("api", "api-1"),
        process("ingester", "ingester-1", {
          storage: { queue_depth: 3, queue_capacity: 50_000, inserted: 9_200_000, insert_failures: 0, orderbook: { queue_depth: 0, queue_capacity: 2_000, inserted: 410_000, insert_failures: 0, dropped: 0 }, depth: { queue_depth: 0, queue_capacity: 500, inserted: 98_000, insert_failures: 0, dropped: 0 } },
          feeds: { "BINANCE_USDM:BTCUSDT": { connected: true, last_trade_time: new Date(fixedNow().getTime() - 400).toISOString(), gaps_detected: 2, backfill_pending_ranges: 0 } },
        }),
      ],
    },
  });
  await page.goto("/status");
  await expect(page.locator(".status-card")).toHaveCount(2);
  await expect(page.locator(".status-tiles")).toContainText("84");
  await expect(page).toHaveScreenshot("status.png", { fullPage: true });
});

test("status page explains itself to non-admins", async ({ page }) => {
  await mockBackend(page);
  await page.goto("/status");
  await expect(page.getByText("This page is for admins.")).toBeVisible();
});

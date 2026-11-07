import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, apiJson, failureMessage } from "../app/lib/api.ts";

const respond = (status: number, body: string, contentType = "application/json") => {
  globalThis.fetch = (async () => new Response(body, { status, headers: { "content-type": contentType } })) as typeof fetch;
};

const failure = async (path = "/api/v1/footprint"): Promise<ApiError> => {
  try {
    await apiJson(path);
  } catch (error) {
    assert.ok(error instanceof ApiError);
    return error;
  }
  throw new Error("expected a failure");
};

test("apiJson returns the parsed body", async () => {
  respond(200, '{"bars": []}');
  assert.deepEqual(await apiJson("/api/v1/footprint"), { bars: [] });
});

test("gateway, server and network failures never show a status code or a URL", async () => {
  const unavailable = "The service is temporarily unavailable. Please try again in a moment.";
  respond(502, "<html><body>502 Bad Gateway</body></html>", "text/html");
  const gateway = await failure();
  assert.equal(gateway.message, unavailable);
  assert.equal(gateway.status, 502);
  // The cause stays available for the console.
  assert.match(gateway.detail, /\/api\/v1\/footprint: HTTP 502/);
  respond(500, '{"detail": "Traceback ..."}');
  assert.equal((await failure()).message, unavailable);
  // A 200 that is not JSON (e.g. a proxy page) is treated the same way.
  respond(200, "<html></html>", "text/html");
  assert.equal((await failure()).message, unavailable);
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  const offline = await failure();
  assert.equal(offline.message, unavailable);
  assert.equal(offline.status, null);
});

test("a rejected request keeps the API's explanation as a sentence", async () => {
  respond(422, '{"detail": "end must be after start"}');
  assert.equal((await failure()).message, "End must be after start");
  respond(409, '{"detail": {"message": "at most 50 saved backtests"}}');
  assert.equal((await failure()).message, "At most 50 saved backtests");
  // Request validation names the fields, not the validator's wording.
  respond(422, '{"detail": [{"loc": ["body", "stop_distance"], "msg": "Input should be greater than 0"}, {"loc": ["body", "fee_bps"], "msg": "x"}]}');
  assert.equal((await failure()).message, "Please check: stop distance, fee bps.");
  respond(429, '{"detail": "too many research requests; try again shortly"}');
  assert.equal((await failure()).message, "Too many requests. Please wait a moment and try again.");
});

test("failureMessage logs the cause and returns only the user-facing text", () => {
  const logged: unknown[] = [];
  const original = console.warn;
  console.warn = (...items: unknown[]) => void logged.push(items);
  try {
    assert.equal(failureMessage(new ApiError("Readable", 502, "/x: HTTP 502"), "footprint"), "Readable");
    assert.equal(failureMessage(new SyntaxError("Unexpected token <"), "research"), "The service is temporarily unavailable. Please try again in a moment.");
  } finally {
    console.warn = original;
  }
  assert.deepEqual(logged[0], ["[footprint]", "/x: HTTP 502"]);
});

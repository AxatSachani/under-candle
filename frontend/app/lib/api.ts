// Same-origin API access: the gateway serves the app and /api on one origin, so the session
// cookie is sent automatically and no API URL needs configuring.

/** Send the browser to the sign-in page, returning here afterwards. */
export function redirectToLogin(): void {
  if (typeof window === "undefined" || window.location.pathname === "/login") return;
  const back = window.location.pathname + window.location.search;
  window.location.assign(`/login?return_to=${encodeURIComponent(back)}`);
}

/** fetch() for our API: same-origin credentials, and a signed-out session goes to sign-in. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(path, { credentials: "same-origin", ...init });
  if (response.status === 401) redirectToLogin();
  return response;
}

/**
 * A failed API call. `message` is written for users (never a status code or a URL); the
 * technical cause is in `detail`, which goes to the console only.
 */
export class ApiError extends Error {
  readonly status: number | null;
  readonly detail: string;

  constructor(message: string, status: number | null, detail: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

const UNAVAILABLE = "The service is temporarily unavailable. Please try again in a moment.";

/** A user-facing sentence from the API's error body (FastAPI `detail`), or null. */
function detailMessage(body: unknown): string | null {
  const detail = (body as { detail?: unknown } | null)?.detail;
  const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  if (typeof detail === "string" && detail.trim()) return sentence(detail.trim());
  if (detail && typeof detail === "object" && typeof (detail as { message?: unknown }).message === "string") return sentence((detail as { message: string }).message);
  if (Array.isArray(detail)) {
    // Request validation: name the fields, not the validator's wording.
    const fields = [...new Set(detail.map((item: { loc?: unknown[] }) => String(item.loc?.at(-1) ?? "")).filter(Boolean))].map((field) => field.replace(/_/g, " "));
    return fields.length ? `Please check: ${fields.join(", ")}.` : "Some values are not valid. Please check them and try again.";
  }
  return null;
}

/**
 * JSON from our API, or an ApiError: network failures, gateway errors (an HTML page from the
 * proxy while the backend restarts) and server errors become a "temporarily unavailable"
 * message; a request the API rejected keeps its explanation.
 */
export async function apiJson<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await apiFetch(path, init);
  } catch (error) {
    throw new ApiError(UNAVAILABLE, null, `${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = `${path}: HTTP ${response.status} ${text.slice(0, 200)}`;
    if (response.status === 429) throw new ApiError("Too many requests. Please wait a moment and try again.", 429, detail);
    if (response.status >= 500 || response.status === 401) throw new ApiError(UNAVAILABLE, response.status, detail);
    throw new ApiError(detailMessage(body) ?? "The request could not be completed. Please check the values and try again.", response.status, detail);
  }
  if (body === null && text) throw new ApiError(UNAVAILABLE, response.status, `${path}: response is not JSON`);
  return body as T;
}

/** The user-facing message for any failure, with the technical cause logged to the console. */
export function failureMessage(error: unknown, context: string): string {
  console.warn(`[${context}]`, error instanceof ApiError ? error.detail : error);
  return error instanceof ApiError ? error.message : UNAVAILABLE;
}

export function wsUrl(path: string): string {
  return `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}${path}`;
}

export type SessionUser = { id: string; email: string; name: string; picture_url: string; role: string };

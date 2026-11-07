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

export function wsUrl(path: string): string {
  return `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}${path}`;
}

export type SessionUser = { id: string; email: string; name: string; picture_url: string; role: string };

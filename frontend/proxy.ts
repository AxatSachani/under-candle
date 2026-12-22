import { NextResponse, type NextRequest } from "next/server";

// The terminal and research pages need a session; without the cookie, go straight to sign-in
// (the API still checks the session itself on every request; this only avoids rendering a
// page that cannot load). The marketing site is public and prerendered, so it cannot read the
// HttpOnly session cookie itself: this proxy (Next's request hook, called "middleware" before
// Next 16) mirrors "is there a session" into a readable hint cookie (no token, no personal
// data) that the nav uses to pick "Sign in" or "Open terminal".
// Old terminal links pointed at "/" with chart parameters; they now open the terminal.

const SESSION = "ofi_session";
const SIGNED_IN_HINT = "ofi_signed_in";

export function proxy(request: NextRequest) {
  const { pathname, search, searchParams } = request.nextUrl;
  if (pathname === "/" && (searchParams.has("exchange") || searchParams.has("replay") || searchParams.has("signal"))) {
    return NextResponse.redirect(new URL(`/terminal${search}`, request.url));
  }
  const signedIn = request.cookies.has(SESSION);
  const app = pathname.startsWith("/terminal") || pathname.startsWith("/research");
  if (app && !signedIn) {
    const login = new URL("/login", request.url);
    login.searchParams.set("return_to", pathname + search);
    return NextResponse.redirect(login);
  }
  const response = NextResponse.next();
  const set = signedIn && !request.cookies.has(SIGNED_IN_HINT);
  const clear = !signedIn && request.cookies.has(SIGNED_IN_HINT);
  if (set) response.cookies.set(SIGNED_IN_HINT, "1", { path: "/", sameSite: "lax", secure: request.nextUrl.protocol === "https:", maxAge: 60 * 60 * 24 * 30 });
  if (clear) response.cookies.delete(SIGNED_IN_HINT);
  // A response that changes the cookie is for this visitor only: never store it in a shared cache.
  if (set || clear) response.headers.set("Cache-Control", "private, no-store");
  return response;
}

// Pages only: not the API, build assets, brand files and favicons, share images, sitemap and robots.
export const config = {
  matcher: ["/((?!api/|_next/static|_next/image|brand/|favicon|apple-touch-icon|web-app-manifest-|opengraph-image|twitter-image|robots.txt|sitemap.xml|manifest.webmanifest|sw.js).*)"],
};

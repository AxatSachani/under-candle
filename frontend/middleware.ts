import { NextResponse, type NextRequest } from "next/server";

// Pages need a session; without the cookie, go straight to sign-in (the API still checks
// the session itself on every request — this only avoids rendering a page that cannot load).
export function middleware(request: NextRequest) {
  if (request.cookies.has("ofi_session")) return NextResponse.next();
  const login = new URL("/login", request.url);
  login.searchParams.set("return_to", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.redirect(login);
}

export const config = { matcher: ["/((?!login|api|ws|_next|favicon.ico|robots.txt).*)"] };

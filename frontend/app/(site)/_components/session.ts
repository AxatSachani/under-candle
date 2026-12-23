"use client";

import { useEffect, useState } from "react";

/**
 * Whether the visitor has a session, from the readable hint cookie the proxy (proxy.ts) keeps in step
 * with the HttpOnly session cookie. Pages are prerendered for everyone, so this starts false and
 * updates after mount; no request is made.
 */
export function useSignedIn(): boolean {
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => setSignedIn(/(?:^|;\s*)ofi_signed_in=1(?:;|$)/.test(document.cookie)), []);
  return signedIn;
}

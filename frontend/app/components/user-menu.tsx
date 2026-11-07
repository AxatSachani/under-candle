"use client";

import { useEffect, useRef, useState } from "react";
import { apiFetch, type SessionUser } from "../lib/api";

/** Avatar button with the account's name, email and sign-out. */
export function UserMenu() {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void apiFetch("/api/v1/auth/me", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { user?: SessionUser } | null) => setUser(body?.user ?? null))
      .catch(() => setUser(null));
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const signOut = async () => {
    await fetch("/api/v1/auth/logout", { method: "POST", credentials: "same-origin" });
    window.location.assign("/login");
  };

  const initials = (user?.name || user?.email || "?").slice(0, 1).toUpperCase();
  return (
    <div className="user-menu" ref={ref}>
      <button type="button" className="avatar" onClick={() => setOpen((value) => !value)} aria-haspopup="menu" aria-expanded={open} title={user?.email ?? "Account"}>
        {user?.picture_url ? <img src={user.picture_url} alt="" referrerPolicy="no-referrer" /> : <span>{initials}</span>}
      </button>
      {open && (
        <div className="user-dropdown" role="menu">
          <div className="user-identity">
            <b>{user?.name || "Signed in"}</b>
            <span>{user?.email}</span>
          </div>
          <button type="button" role="menuitem" onClick={() => void signOut()}>Sign out</button>
        </div>
      )}
    </div>
  );
}

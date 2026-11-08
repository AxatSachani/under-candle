"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ActionLink } from "./action-link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Logo } from "./logo";
import { useSignedIn } from "./session";
import { NAV } from "./site-config";

/** Floating glass navigation: condenses on scroll; a full-screen sheet on small screens. */
export function Navbar() {
  const signedIn = useSignedIn();
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const reduce = useReducedMotion();

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    document.body.style.overflow = open ? "hidden" : "";
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const cta = signedIn ? { href: "/terminal", label: "Open terminal" } : { href: "/login?return_to=/terminal", label: "Launch terminal" };

  return (
    <header className={`s-nav-wrap${scrolled ? " scrolled" : ""}`}>
      <nav className="s-nav" aria-label="Main">
        <a href="/" className="s-nav-brand" aria-label="Undercandle home">
          <Logo />
        </a>
        <ul className="s-nav-links">
          {NAV.map((item) => {
            const active = item.href === pathname;
            return (
              <li key={item.href}>
                <a href={item.href} className={active ? "active" : undefined} aria-current={active ? "page" : undefined}>
                  {item.label}
                </a>
              </li>
            );
          })}
        </ul>
        <div className="s-nav-actions">
          {!signedIn && (
            <a href="/login?return_to=/terminal" className="s-nav-signin">
              Sign in
            </a>
          )}
          <ActionLink href={cta.href} label={cta.label} size="sm" />
          <button type="button" className="s-nav-burger" aria-label={open ? "Close menu" : "Open menu"} aria-expanded={open} aria-controls="s-mobile-menu" onClick={() => setOpen((value) => !value)}>
            <span />
            <span />
          </button>
        </div>
      </nav>
      <AnimatePresence>
        {open && (
          <motion.div
            id="s-mobile-menu"
            className="s-mobile-menu"
            initial={reduce ? false : { opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12, transition: { duration: 0.15 } }}
            transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
          >
            <ul>
              {NAV.map((item, index) => (
                <motion.li key={item.href} initial={reduce ? false : { opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.04 * index }}>
                  <a href={item.href}>{item.label}</a>
                </motion.li>
              ))}
            </ul>
            <div className="s-mobile-actions">
              {!signedIn && <ActionLink href="/login?return_to=/terminal" label="Sign in" variant="glass" />}
              <ActionLink href={cta.href} label={cta.label} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

export { Arrow } from "./arrow";

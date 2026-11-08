import type { Metadata } from "next";
import { LogoMark } from "../(site)/_components/logo";

export const metadata: Metadata = { title: "Offline" };

/** Shown by the service worker when a page cannot load. Plain markup: it must work with no network. */
export default function OfflinePage() {
  return (
    <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, background: "#03050a", color: "#eef3fa", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <div style={{ maxWidth: 420 }}>
        <LogoMark size={64} />
        <h1 style={{ margin: "18px 0 8px", fontSize: 26 }}>You are offline</h1>
        <p style={{ margin: 0, color: "#9aa8bc", lineHeight: 1.6 }}>Undercandle needs a connection for live market data. Check your network, then try again.</p>
        <a href="/terminal" style={{ display: "inline-block", marginTop: 22, padding: "12px 22px", borderRadius: 999, background: "#3ad6ff", color: "#021018", fontWeight: 700, textDecoration: "none" }}>Try again</a>
      </div>
    </main>
  );
}

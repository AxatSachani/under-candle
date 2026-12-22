import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { BRAND } from "./(site)/_components/site-config";

export const alt = "Undercandle: see what's under every candle. Footprint charts, liquidity heatmap and order-flow signals for BTC perpetuals.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// The logo's idea as a picture: a row of plain candles with the Undercandle lens over the middle
// one, showing the footprint inside it (bid cells cyan, ask cells green or red, POC boxed in gold).
const CANDLES = [
  { top: 250, height: 150, up: false },
  { top: 205, height: 170, up: true },
  { top: 150, height: 260, up: true },
  { top: 190, height: 140, up: false },
  { top: 160, height: 180, up: true },
];

const ROWS = [
  { bid: 46, ask: 62, hue: "#16c784" },
  { bid: 70, ask: 96, hue: "#16c784", poc: true },
  { bid: 60, ask: 44, hue: "#ef4458" },
  { bid: 34, ask: 22, hue: "#ef4458" },
];

const logo = `data:image/png;base64,${readFileSync(join(/* turbopackIgnore: true */ process.cwd(), BRAND.ogLogo)).toString("base64")}`;

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: "linear-gradient(135deg, #03050a 0%, #071324 60%, #0b1a2e 100%)", color: "#eef3fa", fontFamily: "sans-serif", padding: "64px 72px" }}>
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", width: 640 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={logo} width={Math.round(64 * BRAND.logo.aspect)} height={64} alt="" />
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ fontSize: 72, fontWeight: 700, lineHeight: 1.02, letterSpacing: -2.5 }}>See what&apos;s under every candle.</div>
            <div style={{ marginTop: 26, fontSize: 28, color: "#9aa8bc", lineHeight: 1.35 }}>Footprint charts, a live liquidity heatmap and order-flow signals for BTC perpetuals.</div>
          </div>
          <div style={{ display: "flex", gap: 14, fontSize: 22, color: "#3ad6ff" }}>
            <span>undercandle.com</span>
            <span style={{ color: "#66758b" }}>Free during the beta</span>
          </div>
        </div>
        <div style={{ display: "flex", flex: 1, position: "relative" }}>
          <div style={{ display: "flex", position: "absolute", left: 40, top: 0, gap: 22 }}>
            {CANDLES.map((candle, index) => (
              <div key={index} style={{ display: "flex", flexDirection: "column", alignItems: "center", marginTop: candle.top - 70 }}>
                <div style={{ width: 3, height: 30, background: "#cfe6ff", opacity: 0.7 }} />
                <div style={{ width: 44, height: candle.height, borderRadius: 7, background: candle.up ? "#16c784" : "#ef4458", opacity: 0.8 }} />
                <div style={{ width: 3, height: 26, background: "#cfe6ff", opacity: 0.7 }} />
              </div>
            ))}
          </div>
          {/* the lens: handle first so the ring sits on top of it */}
          <div style={{ position: "absolute", left: 286, top: 330, width: 26, height: 120, borderRadius: 13, background: "#f5c542", transform: "rotate(-45deg)" }} />
          <div style={{ position: "absolute", left: 328, top: 419, width: 110, height: 26, borderRadius: 13, background: "#f5c542" }} />
          <div style={{ position: "absolute", left: 92, top: 120, width: 250, height: 250, borderRadius: 125, border: "26px solid #3ad6ff", background: "#070b13", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12 }}>
            {ROWS.map((row, index) => (
              <div key={index} style={{ display: "flex", gap: 8, padding: "4px 8px", borderRadius: 10, border: row.poc ? "4px solid #f5c542" : "4px solid transparent" }}>
                <div style={{ display: "flex", width: 96, justifyContent: "flex-end" }}>
                  <div style={{ width: row.bid, height: 20, borderRadius: 6, background: "#3ad6ff" }} />
                </div>
                <div style={{ display: "flex", width: 96 }}>
                  <div style={{ width: row.ask, height: 20, borderRadius: 6, background: row.hue }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    ),
    size,
  );
}

import { VelocityMarquee } from "./fx/velocity-marquee";
import { prints, SAMPLE_SIGNALS } from "./sample-data";

/**
 * Two tape rows that react to the scroll: prints (sized by trade size, big ones glowing) and
 * signals, moving in opposite directions and speeding up as you scroll.
 */
export function Ticker() {
  const tape = prints(18);
  return (
    <section id="ticker" className="s-ticker" aria-label="Sample order flow">
      <VelocityMarquee baseSpeed={34}>
        {tape.map((print, index) => (
          <span
            key={index}
            className={`s-tick ${print.side === "BUY" ? "buy" : "sell"}${print.size >= 2 ? " big" : ""}`}
            style={{ fontSize: `${Math.min(17, 12.5 + Math.log10(1 + print.size) * 3).toFixed(1)}px` }}
          >
            <b>{print.side}</b> {print.price.toLocaleString("en-US", { minimumFractionDigits: 1 })} <em>× {print.size}</em>
          </span>
        ))}
      </VelocityMarquee>
      <VelocityMarquee baseSpeed={24} reverse>
        {[...SAMPLE_SIGNALS, ...SAMPLE_SIGNALS].map((signal, index) => (
          <span key={index} className="s-tick signal">
            <i className={`s-chip ${signal.direction === "bullish" ? "bull" : "bear"}`}>{signal.letter}</i>
            {signal.kind} <em>@ {signal.price}</em>
          </span>
        ))}
      </VelocityMarquee>
    </section>
  );
}

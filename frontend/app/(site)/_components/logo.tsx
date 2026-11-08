import Image from "next/image";
import { BRAND, SITE } from "./site-config";

/**
 * The Undercandle symbol: the "c" of candle drawn as a lens with the footprint inside it (bid
 * cells cyan, ask cells green and red, the point of control boxed in gold). Its handle turns into
 * the gold line under "andle" in the wordmark. Same drawing as public/brand/undercandle-symbol.svg.
 */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} className={className} aria-hidden="true">
      <g transform="translate(-9.176 -4.529) scale(1.1765)">
        <circle cx="30" cy="27" r="13.5" fill="#070b13" />
        <rect x="23.92" y="18.86" width="5.1" height="4.13" rx="1.24" fill="#3ad6ff" />
        <rect x="30.97" y="18.86" width="6.68" height="4.13" rx="1.24" fill="#16c784" />
        <rect x="21.49" y="24.93" width="7.53" height="4.13" rx="1.24" fill="#3ad6ff" />
        <rect x="30.97" y="24.93" width="9.48" height="4.13" rx="1.24" fill="#16c784" />
        <rect x="22.35" y="31.01" width="6.68" height="4.13" rx="1.24" fill="#3ad6ff" />
        <rect x="30.97" y="31.01" width="4.86" height="4.13" rx="1.24" fill="#ef4458" />
        <rect x="20.34" y="23.78" width="21.27" height="6.44" rx="1.86" fill="none" stroke="#f5c542" strokeWidth="1" />
        <path d="M46.5 31.11A17 17 0 1 1 40.47 13.6" fill="none" stroke="#3ad6ff" strokeWidth="7" strokeLinecap="round" />
        <path d="M43.75 40.75L56 53H58" fill="none" stroke="#f5c542" strokeWidth="4.34" strokeLinecap="round" strokeLinejoin="round" />
      </g>
    </svg>
  );
}

/** The wordmark ("under" + lens c + "andle"); narrow screens show the symbol alone. */
export function Logo({ height = 28 }: { height?: number }) {
  return (
    <span className="s-logo">
      <Image className="s-logo-word" src={BRAND.logo.dark} alt={SITE.name} width={Math.round(height * BRAND.logo.aspect)} height={height} unoptimized priority />
      <LogoMark size={height + 4} className="s-logo-mark" />
    </span>
  );
}

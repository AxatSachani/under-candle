import type { ReactNode } from "react";
import { LiquidityChart } from "./fx/liquidity-chart";
import { SplitTitle } from "./fx/split-title";
import { Reveal } from "./motion";

export type Crumb = { name: string; path: string };

/**
 * Subpage header: breadcrumbs, a live liquidity map and a headline that rises word by word.
 * The last crumb is the current page (not a link); the trail mirrors the BreadcrumbList schema.
 */
export function PageHero({ kicker, title, crumbs = [], children }: { kicker: string; title: ReactNode; crumbs?: Crumb[]; children?: ReactNode }) {
  const trail = [{ name: "Home", path: "/" }, ...crumbs];
  return (
    <section className="s-page-hero">
      <LiquidityChart className="s-page-chart" />
      <div className="s-container">
        {crumbs.length > 0 && (
          <nav aria-label="Breadcrumb" className="s-crumbs">
            <ol>
              {trail.map((crumb, index) => (
                <li key={crumb.path}>
                  {index < trail.length - 1 ? <a href={crumb.path}>{crumb.name}</a> : <span aria-current="page">{crumb.name}</span>}
                </li>
              ))}
            </ol>
          </nav>
        )}
        <Reveal y={10}>
          <p className="s-kicker">{kicker}</p>
        </Reveal>
        <SplitTitle>{title}</SplitTitle>
        {children && (
          <Reveal delay={0.35}>
            <p>{children}</p>
          </Reveal>
        )}
      </div>
    </section>
  );
}

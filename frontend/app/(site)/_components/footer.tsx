import { DepthChart } from "./fx/depth-chart";
import { InstallApp } from "./install-app";
import { Logo } from "./logo";
import { NewsletterForm } from "./newsletter-form";
import { BUILDER, FOOTER_LINKS, SITE } from "./site-config";

export function Footer() {
  return (
    <footer className="s-footer">
      <div className="s-container">
        <div className="s-footer-top">
          <div className="s-footer-brand">
            <Logo />
            <p>{SITE.description}</p>
            <div className="s-footer-news">
              <h3>Order-flow notes, in your inbox</h3>
              <NewsletterForm source="footer" compact />
            </div>
            <InstallApp />
          </div>
          {FOOTER_LINKS.map((group) => (
            <nav key={group.title} aria-label={group.title} className="s-footer-col">
              <h3>{group.title}</h3>
              <ul>
                {group.links.map((link) => (
                  <li key={link.href}>
                    <a href={link.href}>{link.label}</a>
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
        <div className="s-footer-bottom">
          <span>© {new Date().getFullYear()} {SITE.name}. Analytics only. No order execution. Not financial advice.</span>
          <a href={`mailto:${SITE.contactEmail}`}>{SITE.contactEmail}</a>
          {/* A plain, followed link: the studio that built the product is credited for search engines too. */}
          <a href={BUILDER.url} className="s-builder" title="MoonlightDevs: product design and development studio">
            Powered by <b>{BUILDER.name}</b>
          </a>
        </div>
      </div>
      {/* The sign-off: the wordmark over a live market-depth chart (hover it for sizes). */}
      <div className="s-footer-depth">
        <p className="s-footer-word" aria-hidden="true">UNDERCANDLE</p>
        <DepthChart className="s-footer-chart" />
      </div>
    </footer>
  );
}

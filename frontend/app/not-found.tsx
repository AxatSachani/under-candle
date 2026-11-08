import { ParticleText } from "./(site)/_components/fx/particle-text";
import { ActionLink } from "./(site)/_components/action-link";
import SiteLayout from "./(site)/layout";

export default function NotFound() {
  return (
    <SiteLayout>
      <section className="s-404">
        <div>
          <ParticleText text="404" className="s-404-dots" />
          <h1>This price level doesn&apos;t exist.</h1>
          <p>The page you were looking for was swept, pulled or never rested here. Sweep the wall above with your cursor or click to scatter it.</p>
          <div className="s-hero-ctas" style={{ justifyContent: "center" }}>
            <ActionLink href="/" label="Back to the homepage" />
            <ActionLink href="/contact" label="Report a broken link" variant="glass" />
          </div>
        </div>
      </section>
    </SiteLayout>
  );
}

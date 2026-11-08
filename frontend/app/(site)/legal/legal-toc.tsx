"use client";

import { useEffect, useState } from "react";

/**
 * "On this page" for a legal document: built from its section headings, with the section you
 * are reading highlighted as you scroll.
 */
export function LegalToc() {
  const [sections, setSections] = useState<{ id: string; label: string }[]>([]);
  const [current, setCurrent] = useState("");

  useEffect(() => {
    const headings = Array.from(document.querySelectorAll<HTMLHeadingElement>(".s-prose h2"));
    const found = headings.map((heading) => {
      if (!heading.id) heading.id = heading.textContent!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      return { id: heading.id, label: heading.textContent!.replace(/^\d+\.\s*/, "") };
    });
    setSections(found);
    // The current section is the last heading above the reading line (a third of the way down).
    let raf = 0;
    const update = () => {
      raf = 0;
      const line = window.innerHeight / 3;
      let active = found[0]?.id ?? "";
      for (const heading of headings) if (heading.getBoundingClientRect().top <= line) active = heading.id;
      setCurrent(active);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, []);

  if (!sections.length) return null;
  return (
    <div className="s-toc">
      <p>On this page</p>
      <ol>
        {sections.map((section) => (
          <li key={section.id}>
            <a href={`#${section.id}`} className={section.id === current ? "on" : undefined} aria-current={section.id === current ? "location" : undefined}>
              {section.label}
            </a>
          </li>
        ))}
      </ol>
    </div>
  );
}

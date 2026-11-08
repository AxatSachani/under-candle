import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

/**
 * Guards for the public website (app/(site) and the SEO files at the app root): copy that reads
 * as written by people, and the SEO wiring every page needs. The rules are documented in
 * .claude/skills/undercandle-seo/SKILL.md.
 */

const APP = join(import.meta.dirname, "..", "app");
const ROOT_FILES = ["not-found.tsx", "layout.tsx", "robots.ts", "sitemap.ts", "manifest.ts", "opengraph-image.tsx"];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const files = [...walk(join(APP, "(site)")), ...ROOT_FILES.map((name) => join(APP, name))];
const source = (path: string) => readFileSync(path, "utf8");
const where = (path: string, text: string, index: number) => `${relative(APP, path)}:${text.slice(0, index).split("\n").length}`;

/** Phrases that mark text as machine-written. Financial "leverage(d)" is a real term, so it is allowed. */
export const BANNED = [
  "delve", "seamless", "seamlessly", "robust", "cutting-edge", "game-changer", "game changer", "unlock", "unleash", "empower",
  "elevate", "supercharge", "revolutionize", "revolutionise", "effortless", "effortlessly", "unparalleled", "state-of-the-art",
  "next-level", "best-in-class", "world-class", "in today's", "it's worth noting", "look no further", "whether you're", "dive in",
  "dive into", "at its core", "a testament to", "tapestry", "embark", "harness the power", "navigate the", "ever-evolving",
  "landscape", "comprehensive", "furthermore", "moreover", "in conclusion", "not only", "more than just", "transformative",
];

test("no em dashes, spaced en dashes or unicode ellipses on the website", () => {
  for (const path of files) {
    const text = source(path);
    for (const mark of ["—", " – ", "…"]) {
      const index = text.indexOf(mark);
      if (index !== -1) assert.fail(`${where(path, text, index)} uses "${mark.trim()}"`);
    }
  }
});

test("no comma before 'and' or 'or'", () => {
  for (const path of files) {
    const text = source(path);
    const match = /, (and|or) /.exec(text);
    if (match) assert.fail(`${where(path, text, match.index)}: "${text.slice(match.index - 30, match.index + 12)}"`);
  }
});

test("no stock AI phrases", () => {
  for (const path of files) {
    const text = source(path).toLowerCase();
    for (const phrase of BANNED) {
      const match = new RegExp(`(^|[^a-z])${phrase.replace(/[-']/g, "[-' ]?")}([^a-z]|$)`).exec(text);
      if (match) assert.fail(`${where(path, text, match.index)} contains "${phrase}"`);
    }
  }
});

test("every public page sets canonical metadata and structured data", () => {
  const pages = files.filter((path) => /[\\/]page\.tsx$/.test(path));
  assert.ok(pages.length >= 12, `expected the full set of pages, found ${pages.length}`);
  for (const path of pages) {
    const text = source(path);
    const legal = /legal\/(terms|privacy|risk|cookies)\/page\.tsx$/.test(path);
    assert.match(text, /pageMetadata\(/, `${relative(APP, path)} must export metadata from pageMetadata()`);
    // Legal documents get their JSON-LD and breadcrumbs from the shared LegalPage frame.
    if (!legal) assert.match(text, /<JsonLd /, `${relative(APP, path)} must render JSON-LD`);
  }
});

test("page titles and descriptions fit search result limits", () => {
  const SUFFIX = " | Undercandle".length;
  for (const path of files.filter((file) => /[\\/]page\.tsx$/.test(file))) {
    const text = source(path);
    const absoluteTitle = /absoluteTitle: true/.test(text);
    // The page's own TITLE / DESCRIPTION constants, or the values passed inline to pageMetadata().
    const inline = /pageMetadata\(\{ title: "([^"]+)", description: "([^"]+)"/.exec(text);
    const pairs: [string, string][] = inline ? [["TITLE", inline[1]], ["DESCRIPTION", inline[2]]] : [...text.matchAll(/const (TITLE|DESCRIPTION) = "([^"]+)"/g)].map((match) => [match[1], match[2]]);
    for (const [kind, value] of pairs) {
      if (kind === "TITLE") {
        // As rendered: the layout appends " | Undercandle" unless the page sets an absolute title.
        const rendered = absoluteTitle ? value.length : value.length + SUFFIX;
        if (rendered > 62) assert.fail(`${relative(APP, path)} title renders at ${rendered} characters: ${value}`);
        if (!absoluteTitle && value.includes("Undercandle")) assert.fail(`${relative(APP, path)} title repeats the brand the template adds: ${value}`);
      }
      if (kind === "DESCRIPTION" && (value.length < 60 || value.length > 170)) assert.fail(`${relative(APP, path)} description length ${value.length}: ${value}`);
    }
  }
});

test("the footer credits MoonlightDevs with a followed link", () => {
  const footer = source(join(APP, "(site)", "_components", "footer.tsx"));
  assert.match(footer, /href=\{BUILDER\.url\}/);
  assert.doesNotMatch(footer, /nofollow/);
  assert.match(source(join(APP, "(site)", "_components", "site-config.ts")), /url: "https:\/\/moonlightdevs\.com"/);
});

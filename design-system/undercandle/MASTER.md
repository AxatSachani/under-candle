# Undercandle design system (master)

The source of truth for the marketing site (`frontend/app/(site)`). A page file in
`design-system/undercandle/pages/<page>.md` overrides this file for that page; none exist yet.

How it was made (UI UX Pro Max skill, `.claude/skills/ui-ux-pro-max`, commit 4f2dbb6):

1. `--design-system "fintech trading analytics terminal crypto order flow dark data" --variance 7 --motion 8 --density 5`
   returned Minimalism & Swiss with a gold/purple palette and Orbitron. Rejected in part: purple
   contradicts its own "avoid AI purple gradients" rule and Orbitron is a gaming face.
2. Narrower searches decided the rest: product `Financial Dashboard` (Dark Mode OLED + data-dense,
   "dark bg + red/green + trust blue"), typography `Dashboard Data` (mono for numbers, sans for prose),
   landing `Product Demo + Features`.
3. Taste references (studied, not copied): Linear (precision, weight-510 headings at -0.022em, muted
   two-tone headings, 128px section rhythm) and Stripe (light large type, one confident ease).

## Character

A trading instrument, not a toy. Calm surfaces, exact numbers, one bright accent at a time. The
excitement comes from the product moving (the hero film, live-looking charts), never from decoration.

## Color

The product's own palette. Green and red mean buy and sell everywhere; they are never decoration.

| Token | Value | Use |
|---|---|---|
| `--ink-0` | `#03050a` | Page background (OLED black) |
| `--ink-1` / `--ink-2` | `#070b13` / `#0b111c` | Raised surfaces, table pins |
| `--text` | `#eef3fa` | Primary text (17:1 on ink-0) |
| `--muted` | `#9aa8bc` | Secondary text (8:1) |
| `--dim` | `#7d8ba1` | Labels, captions (5.5:1, AA for small text) |
| `--cyan` | `#3ad6ff` | Brand accent, primary action, focus ring |
| `--blue` | `#2b8cff` | Accent gradient end, liquidity |
| `--gold` | `#f5c542` | POC, walls, one highlight per view |
| `--buy` / `--buy-2` | `#16c784` / `#22e39b` | Buying, positive delta |
| `--sell` / `--sell-2` | `#ef4458` / `#ff5c70` | Selling, negative delta |

Rules: no purple, no pink, no rainbow gradients except the holographic Beta card. Glow is allowed
on the primary action and on live data only.

## Typography

| Role | Face | Setting |
|---|---|---|
| Display (h1, h2) | Inter Tight 500 | tracking -0.035em, line-height 1.0 to 1.05 |
| Body | Inter 400 | 16px, line-height 1.6 |
| Data, labels, kickers | JetBrains Mono 500/600 | tabular numbers, 11px minimum |

Scale (fluid): `--step-hero` 48 to 120px, `--step-h1` 40 to 80px, `--step-h2` 32 to 60px,
`--step-h3` 20 to 26px, `--step-lead` 16 to 19px. Headings are two-tone: a muted lead-in and the
key phrase in `--text`, or the gradient phrase (coloured word by word in animated titles).

## Space and shape

Spacing scale (4px base): `--space-1` 4, `--space-2` 8, `--space-3` 12, `--space-4` 16,
`--space-6` 24, `--space-8` 32, `--space-12` 48, `--space-16` 64. Section rhythm
`--section-y: clamp(72px, 9vw, 128px)`. Content width 1240px with a 20px gutter (16px on phones).

Radii: `--radius-sm` 10px (chips, inputs), `--radius` 18px (cards), `--radius-lg` 26px (feature
frames), pills for buttons.

## Motion

Library: `motion` (import from `motion/react`). One ease for interface motion,
`--ease: cubic-bezier(0.25, 1, 0.5, 1)`; durations `--dur-1` 150ms (press), `--dur-2` 250ms (hover,
colour), `--dur-3` 450ms (reveal). Scroll-linked storytelling (film, exploded terminal, word reveal)
is allowed because the visitor drives it.

Patterns in use, from the Motion example library where free: **Scroll word reveal** (manifesto
statements) and **Rolling text button** (primary and secondary actions). The rest of that library
is Motion+ (paid), so equivalents are built with Motion primitives.

Every animation has a reduced-motion state and pauses off screen. Lite mode (slow network or
low-end device) removes blur and the WebGL film.

## Components

- **Primary action**: cyan gradient pill, 44px min height (54px large), rolling label on hover and
  focus, arrow nudges right. One per view.
- **Secondary action**: glass pill, same height, same rolling label.
- **Card**: glass surface, 1px stroke, `--radius`, 22 to 30px padding, no drop shadow beyond the glass.
- **Input**: 46px, `--radius-sm`, cyan focus ring at 4px spread, error text beside the field.
- **Data label**: mono, uppercase only for kickers, never below 11px.

## Page pattern

Product Demo + Features: hero with the interactive candle, the film as the product demo, feature
breakdown (exploded terminal, signals, X-ray), proof from real system facts, pricing, FAQ, CTA.

## Never

Emoji as icons; fake testimonials, logos or numbers; purple/pink gradients; text under 11px;
hover-only information; motion without a reduced-motion path; layout shift from fonts or images.

## Pre-delivery checklist

- [ ] SVG icons only, `aria-hidden` when decorative
- [ ] Every clickable element shows a pointer and a hover state (150 to 300ms)
- [ ] Visible focus on every control
- [ ] Contrast: body 4.5:1 or better, labels included
- [ ] `prefers-reduced-motion` respected; lite mode checked with `?lite=1`
- [ ] No horizontal scroll at 320, 375, 768, 1024, 1440, 1920
- [ ] Copy passes `frontend/tests/site-copy.test.ts`

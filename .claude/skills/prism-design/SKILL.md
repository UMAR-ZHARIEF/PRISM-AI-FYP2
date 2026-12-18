---
name: prism-design
description: PRISM-AI's construction-paper / school-almanac visual language. Load before writing or editing any CSS, JSX markup, page, or component in PRISM-ai--web, or when asked to style, restyle, or add UI. Covers the palette tokens, the four type families, cut-paper clip-paths, the no-rounded-corners rule, and the shadow system.
---

# PRISM-AI Design Language

The UI is a **construction-paper collage / school almanac** — cut paper, tape,
hard offset shadows, handwriting. It is deliberately not a flat SaaS dashboard.
All tokens live in `PRISM-ai--web/src/index.css` under `:root`.

## Non-negotiables

1. **No rounded corners.** `--radius` and `--radius-lg` are both `0px` on
   purpose. Irregularity comes from `clip-path`, never `border-radius`.
   Writing `border-radius: 8px` breaks the whole visual language.
2. **Never hardcode a hex value.** Always `var(--token)`. If a colour you need
   has no token, add one to `:root` rather than inlining it.
3. **Plain CSS only.** No Tailwind, no CSS-in-JS, no styled-components. One
   `.css` file per page/component, co-located and imported by that file —
   `Students.jsx` ↔ `Students.css`.

## Palette

| Role | Tokens |
|---|---|
| Paper | `--paper #F1E4C8` base · `--paper-light #FAF1DA` cards/inputs · `--paper-deep #E8D9B5` hover |
| Ink | `--ink #1F1A12` · `--ink-soft #4A3F2C` · `--ink-faint #756A4F` |
| Accent | `--red #E04A3F` · `--yellow #F2C744` · `--blue #2F75C9` · `--green #4FA764` · `--orange #EA8534` · `--pink #F49AB6` |
| Deep variants | `--red-deep` `--yellow-deep` `--blue-deep` `--green-deep` — use for borders/pressed states |
| Tape | `--tape` · `--tape-deep` — translucent yellow overlays for "taped down" edges |

Legacy aliases (`--primary`, `--danger`, `--bg`, `--text`, `--border`…) map onto
the above. Existing components use them; both spellings are fine.

## Type — four families, distinct jobs

| Token | Family | Use for |
|---|---|---|
| `--display` | Fraunces (serif) | headings, page titles |
| `--body` | Patrick Hand (hand-drawn) | body copy, labels, buttons — the default |
| `--accent` | Caveat (script) | annotations, asides, margin notes |
| `--mono` | JetBrains Mono | data, IDs, codes — usually with `letter-spacing: 0.16em` |

Helper classes exist: `.serif` `.body` `.accent` `.mono`.

## Shadows — two kinds, don't mix

- `--shadow-paper: 0 6px 0 rgba(31,26,18,0.12)` — **hard offset, zero blur.**
  The default. Reads as paper lifted off paper.
- `--shadow-card: 0 12px 28px -10px rgba(31,26,18,0.18)` — soft, for genuine
  elevation (modals, dropdowns). Use sparingly.

## Cut-paper edges

Five ready-made polygons in `:root`: `--cut-1` … `--cut-4` and `--cut-pill`.
Apply with `clip-path: var(--cut-2);`. Vary which one you use between adjacent
elements so edges don't look machine-repeated. They use pixel corners
(not percentages) so tall containers never get sliced diagonally.

## Accessibility

Everything sits on warm mid-tone paper, so contrast needs checking — pale
accents like `--yellow` and `--pink` fail against `--paper` for body text. Use
them as fills with `--ink` text on top, not as text colours. Keep focus states
visible; `index.css` strips default outlines on `button`/`input`, so any new
interactive element must define its own focus style.

## Before you finish

Run `npm run lint` in `PRISM-ai--web`. Note the bundle is already ~1.8 MB
(over Vite's 500 KB advisory) — don't add heavy dependencies for decoration.

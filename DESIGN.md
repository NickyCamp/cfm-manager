---
name: CFM Manager
description: Front Office, Miami Vice colors — a ocean-blue league ledger under a cream league header band with a pink and teal stripe, with collectible player cards as the fun layer.
colors:
  night: "#0a1224"
  panel: "#101b36"
  rail: "#17264a"
  seam: "#1d2b4f"
  cream: "#fff2ee"
  lavender-dust: "#b9c6e0"
  miami-teal: "#2de2d0"
  flamingo: "#ff5fa8"
  band: "#fdf1e7"
  band-ink: "#0e1a35"
  danger: "#ff7a85"
  ok: "#7ee787"
  warn: "#ffb547"
  trophy-gold: "#ffd54a"
typography:
  display:
    fontFamily: "Josefin Sans, Barlow Condensed, Arial Narrow, system-ui, sans-serif"
    fontWeight: 700
  body:
    fontFamily: "IBM Plex Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "17px"
    lineHeight: 1.5
rounded:
  chip: "4px"
  control: "6px"
  panel: "10px"
---

# Design System: CFM Manager

## Overview

**Creative North Star: "Front Office", in Miami Vice colors**

The league runs from a ledger. The page is ocean blue, panels are flat plates with a hairline seam, and tables are ruled like a cap sheet: a cream rule over the head, thin rules between rows. Over it sits one loud thing, the league header: a cream "white suit" band with the league name set huge in Josefin Sans, and a flamingo-pink and teal stripe along its bottom edge. Everything below the stripe is quiet so the numbers read first.

Teal means "act here" or "you are here" (primary buttons, active chips and segments, focus, links, sort arrows). Always put dark ink on a teal fill, or use teal as small text on a dark surface. Flamingo pink is decorative only: the stripe under the band and brand marks. Never use pink for actions.

The site must never read as a cluttered sportsbook. Markets show odds as plain numbers in tables and tiles.

**Key Characteristics:**
- Dark body (`color-scheme: dark`) with one light exception: the league header band.
- Josefin Sans for names and big numbers; IBM Plex Sans for reading and tables (tabular figures by default).
- Flat plates: panels 10px, controls 6px, chips and tags 4px. No glows, no gradient washes, no panel shadows.
- Player cards are the expressive exception and keep Barlow Condensed lettering and their foil.

## Colors

- **Night** page, **Panel** panels, **Rail** raised/hover and inputs, **Seam** every border.
- **Cream** primary text; **Lavender Dust** secondary text (8:1 on Panel).
- **Miami Teal** the single action accent (12:1 against Night). Fill with Night text on top.
- **Flamingo** decorative stripe only.
- **Band / Band Ink** the cream header band and its text (16:1), with a dusty-mauve secondary text (5.3:1).
- **Status:** Danger, OK, Warn for state only; Trophy Gold for reward moments only. Keep them distinct from teal and pink by always pairing with a sign or label.
- Real NFL team colors identify teams and are exempt from the one-accent rule.

CSS tokens keep their older names (`--field`, `--paper`, `--chalk`, `--goalpost`) so every page picks the palette up; `--field` and `--goalpost` are teal, `--pink` is flamingo, `--on-accent` is the dark ink for text on a teal fill.

## Typography

- **Display:** Josefin Sans 700 (its heaviest weight) for h1, h2, h3, the league name, stat numbers, tabs and week chips, with slightly open letter-spacing.
- **Body:** IBM Plex Sans 400/500/600 for text, table cells and labels.
- **Card lettering:** Barlow Condensed via `--card-display`, used only inside player cards and Discord card images. Cinzel, Bebas Neue, Oswald, Teko and Graduate stay card-only.
- Josefin digits are proportional: use Plex (tabular) for any number in a column.

## Layout

Single centered container (max 1080px, 16px gutters), stacked panels and tile grids, left-aligned. Mobile-first: layouts collapse at 640–760px; tab rows and the league nav scroll sideways; tables scroll inside their panel. Tap targets 48px for buttons and inputs.

## Elevation & Depth

Flat. Depth is Night → Panel → Rail with 1px Seam borders. Shadows are only for things that float (toasts, dropdowns).

## Components

- **Buttons:** 48px, 6px radius. Primary is flat teal with dark text; quiet is a Seam outline.
- **Chips, tags, segments, week chips:** 4px plates; the active one fills teal with dark text.
- **Tables:** cream 3px top rule on the panel, Dust headers over a thin rule, tfoot totals ruled.
- **Stat tile:** Dust label over a 2.15rem Josefin Sans number.
- **League header:** cream band, 700-weight league name, season line in display type, outlined tool chips, tab nav with a 4px Band Ink underline on the current page, pink and teal stripe along the bottom (`.league-head::after`).
- **Site header:** solid Night bar, hairline seam, sticky.
- **Player card:** unchanged (5:7, foil by dev trait, holo on the site only).

## Seasonal looks

The system above is the normal look. A season swaps the tokens for a date range, with no deploy when it ends: the dates are in `src/lib/theme.ts`, the `:root[data-theme="…"]` block and decorations in `globals.css`. Decorations are `aria-hidden`, sit behind content, never take clicks and stop for reduced motion. Current entry: New Year's (midnight and gold, silver and gold stripe, confetti, fireworks, Limelight on titles, menus and team names), through January 7, 2027; its glows and drifting confetti are the season's exception to the flat rule.

## Do's and Don'ts

### Do:
- **Do** keep the cream band as the only light surface.
- **Do** use teal only for action and "you are here".
- **Do** use `--on-accent` for text on a teal fill.
- **Do** use tabular figures (Plex) for columns of numbers.
- **Do** respect `prefers-reduced-motion`.

### Don't:
- **Don't** make it look like a cluttered sportsbook.
- **Don't** add gradients, glows or drop shadows to panels, tiles or tables.
- **Don't** add a second accent hue or use status colors decoratively.
- **Don't** use one-sided accent stripes on rounded boxes (team-color stripes excepted).
- **Don't** use gradient text outside player cards.
- **Don't** use the card-art fonts in site UI.

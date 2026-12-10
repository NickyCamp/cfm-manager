---
name: CFM Manager
description: Front Office — an oxblood-black league ledger under a chalk-white league header band, with collectible player cards as the fun layer.
colors:
  oxblood-black: "#0e090b"
  leather: "#171013"
  rail: "#21171b"
  seam: "#35252b"
  chalk: "#f3ece6"
  dust: "#b3a29a"
  ice: "#8fd0ff"
  band-ink: "#1c0c12"
  band-dust: "#6e5a55"
  danger: "#ff6378"
  ok: "#3ddc97"
  warn: "#ffb547"
  trophy-gold: "#ffd54a"
typography:
  display:
    fontFamily: "Big Shoulders Display, Barlow Condensed, Arial Narrow, system-ui, sans-serif"
    fontWeight: 900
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

**Creative North Star: "Front Office"**

The league runs from a ledger. The page is oxblood-black, panels are flat leather plates with a hairline seam, and tables are ruled like a cap sheet: a chalk rule over the head, thin rules between rows. Over it all sits one loud thing, the league header: a chalk-white band with the league name set huge in Big Shoulders Display and a yard-line ruler along its bottom edge. Everything below the ruler is quiet so the numbers read first.

One accent, ice blue, means "act here" or "you are here" (primary buttons, active chips and segments, focus, links, sort arrows). It is always used with dark ink on top of a fill, or as small text on a dark surface (11:1).

The site must never read as a cluttered sportsbook. Markets show odds as plain numbers in tables and tiles.

**Key Characteristics:**
- Dark body (`color-scheme: dark`) with one light exception: the league header band.
- Big Shoulders Display for names and big numbers; IBM Plex Sans for reading and tables (tabular figures by default).
- Flat plates: panels 10px, controls 6px, chips and tags 4px. No glows, no gradient washes, no panel shadows.
- Player cards are the expressive exception and keep Barlow Condensed lettering and their foil.

## Colors

- **Oxblood Black** page, **Leather** panels, **Rail** raised/hover and inputs, **Seam** every border.
- **Chalk** primary text and the header band; **Dust** secondary text (7:1 on Leather).
- **Ice** the single accent. Fill with Oxblood Black text on top.
- **Band Ink / Band Dust** text on the chalk band (16:1 / 5.5:1).
- **Status:** Danger, OK, Warn for state only; Trophy Gold for reward moments only.
- Real NFL team colors identify teams and are exempt from the one-accent rule.

CSS tokens keep their older names (`--field`, `--paper`, `--chalk`, `--goalpost`) so every page picks the palette up; `--field` and `--goalpost` are ice, `--on-accent` is the dark ink for text on an ice fill.

## Typography

- **Display:** Big Shoulders Display 900 for h1 and the league name, 800 for h2/h3, stat numbers, tabs and week chips.
- **Body:** IBM Plex Sans 400/500/600 for text, table cells and labels.
- **Card lettering:** Barlow Condensed via `--card-display`, used only inside player cards and Discord card images. Cinzel, Bebas Neue, Oswald, Teko and Graduate stay card-only.
- Big Shoulders has proportional digits: use Plex (tabular) for any number in a column.

## Layout

Single centered container (max 1080px, 16px gutters), stacked panels and tile grids, left-aligned. Mobile-first: layouts collapse at 640–760px; tab rows and the league nav scroll sideways; tables scroll inside their panel. Tap targets 48px for buttons and inputs.

## Elevation & Depth

Flat. Depth is Oxblood Black → Leather → Rail with 1px Seam borders. Shadows are only for things that float (toasts, dropdowns).

## Components

- **Buttons:** 48px, 6px radius. Primary is flat ice with dark text; quiet is a Seam outline.
- **Chips, tags, segments, week chips:** 4px plates; the active one fills ice with dark text.
- **Tables:** chalk 3px top rule on the panel, Dust headers over a thin rule, tfoot totals ruled.
- **Stat tile:** Dust label over a 2.15rem Big Shoulders number.
- **League header:** chalk band, 900-weight league name, season line in display type, outlined tool chips, tab nav with a 4px Band Ink underline on the current page, ruler along the bottom (CSS gradients on `.league-head::after`).
- **Site header:** solid Oxblood Black bar, hairline seam, sticky.
- **Player card:** unchanged (5:7, foil by dev trait, holo on the site only).

## Do's and Don'ts

### Do:
- **Do** keep the chalk band as the only light surface.
- **Do** use ice only for action and "you are here".
- **Do** use `--on-accent` for text on an ice fill.
- **Do** use tabular figures (Plex) for columns of numbers.
- **Do** respect `prefers-reduced-motion`.

### Don't:
- **Don't** make it look like a cluttered sportsbook.
- **Don't** add gradients, glows or drop shadows to panels, tiles or tables.
- **Don't** add a second accent hue or use status colors decoratively.
- **Don't** use one-sided accent stripes on rounded boxes (team-color stripes excepted).
- **Don't** use gradient text outside player cards.
- **Don't** use the card-art fonts in site UI.

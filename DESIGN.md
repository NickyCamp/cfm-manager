---
name: CFM Manager
description: League HQ for Madden Connected Franchise leagues — dark, sleek, data-first, with collectible player cards as the fun layer.
colors:
  night: "#070a14"
  panel: "#0d1324"
  rail: "#141b31"
  league-deep: "#0b1022"
  seam: "#222a44"
  ink: "#eceff8"
  ink-soft: "#8a93b2"
  volt-violet: "#6d4dff"
  violet-text: "#a08cff"
  arc-blue: "#3e8bff"
  gradient-blue: "#2a72e6"
  danger: "#ff4d63"
  ok: "#2fd69c"
  warn: "#ffb547"
  trophy-gold: "#ffd54a"
typography:
  display:
    fontFamily: "Barlow Condensed, Arial Narrow, system-ui, sans-serif"
    fontSize: "clamp(2.4rem, 7vw, 4.25rem)"
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: "-0.01em"
  headline:
    fontFamily: "Barlow Condensed, Arial Narrow, system-ui, sans-serif"
    fontSize: "clamp(1.7rem, 4vw, 2.25rem)"
    fontWeight: 700
    lineHeight: 1.05
  title:
    fontFamily: "Barlow Condensed, Arial Narrow, system-ui, sans-serif"
    fontSize: "1.35rem"
    fontWeight: 700
    lineHeight: 1.05
  stat:
    fontFamily: "Barlow Condensed, Arial Narrow, system-ui, sans-serif"
    fontSize: "1.7rem"
    fontWeight: 800
    fontFeature: "tnum"
  body:
    fontFamily: "Barlow, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.5
  table:
    fontFamily: "Barlow, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.95rem"
    fontFeature: "tnum"
  label:
    fontFamily: "Barlow, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.85rem"
    fontWeight: 600
rounded:
  chip: "999px"
  control: "10px"
  panel: "16px"
  card: "10px"
  small: "6px"
spacing:
  gutter: "16px"
  panel: "22px"
  tile: "12px 14px"
  section: "56px"
  container: "1080px"
components:
  button-primary:
    backgroundColor: "{colors.volt-violet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "0 22px"
    height: "48px"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "0 22px"
    height: "48px"
  input:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "12px 14px"
    height: "48px"
  panel:
    backgroundColor: "{colors.panel}"
    rounded: "{rounded.panel}"
    padding: "{spacing.panel}"
  stat-tile:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    typography: "{typography.stat}"
    rounded: "{rounded.panel}"
    padding: "{spacing.tile}"
  chip:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.chip}"
    padding: "1px 7px"
  segment-active:
    backgroundColor: "{colors.volt-violet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.chip}"
---

# Design System: CFM Manager

## Overview

**Creative North Star: "League HQ"**

CFM Manager is the command center a league runs from: commissioners settle disputes here, and every user checks their team here between games. The room is dark and calm, like a front office after hours, so the data reads first. Navy-black surfaces stack in quiet tonal steps, hairline seams separate them, and a single violet-to-blue accent marks the one thing you can act on or where you are.

The feel is sleek and confident rather than loud. Effects are spent sparingly: the league header gets a soft violet glow, primary buttons get a gradient and a low glow, and player cards get their foil and holo. Everything else is flat, tight and legible on a phone held in one hand or a PC during a long trade session.

The site must never read as a cluttered sportsbook. Markets show odds and prices as plain numbers in tables and tiles; no flashing tickers, ad-style banners or casino color.

**Key Characteristics:**
- Dark only (`color-scheme: dark`); no light theme.
- One accent family (violet → blue); status colors only for status.
- Condensed display type for headings and big numbers; tabular figures everywhere numbers line up.
- Depth from tonal layering and hairline seams, not shadows.
- Player cards are the expressive exception: collectible, foil, tier-colored.

## Colors

A navy-black tonal stack with one electric violet-blue accent and strictly functional status colors.

### Primary
- **Volt Violet**: the action and "you are here" color — primary buttons, active tabs and segments, focus rings, meters and bars. Paired with **Gradient Blue** as the end stop of the accent gradient (100°, violet → blue). Both are dark enough that white text stays above 4.5:1.
- **Violet Text**: Volt Violet lifted for small text (links, sort arrows, active sub-tabs); 6:1+ on every surface.

### Secondary
- **Arc Blue**: keyboard focus outline and the blue glow in the league header and hero backgrounds.

### Neutral
- **Night**: page background.
- **Panel**: panels, tiles, game cards, inputs at rest on the page.
- **Rail**: raised and hover surfaces, inputs, chips, menu items.
- **League Deep**: the league header base under its glow.
- **Seam**: every border and table divider.
- **Ink**: primary text and headline numbers (stat values go pure white).
- **Ink Soft**: secondary text, table headers, labels, inactive tabs (6:1 on Panel).

### Status
- **Danger**: errors, over-cap, negative cap bars, losses.
- **OK**: success, on-track, gains.
- **Warn**: at-risk and blocked states.
- **Trophy Gold**: champions, first place, prizes, 99 overall — reward moments only.

### Named Rules
**The One Accent Rule.** Violet-blue means "act here" or "you are here". Never use it for decoration, and never introduce a second accent hue.

**The Status Is Not Decoration Rule.** Red, green, amber and gold appear only when they carry meaning (state, result, reward).

**The Team Color Exception.** Real NFL team primaries and secondaries identify teams (banners, tiles, multi-view stripes, card headers). They are data, not palette, and are exempt from the One Accent Rule.

## Typography

**Display Font:** Barlow Condensed (with Arial Narrow, system-ui)
**Body Font:** Barlow (with system-ui, -apple-system, Segoe UI)

**Character:** A broadcast-graphics condensed face for headings and big numbers over a friendly, highly legible grotesque for everything you read. Both self-hosted via @fontsource.

### Hierarchy
- **Display** (700, clamp 2.4–4.25rem, 1.05): page and league titles.
- **Headline** (700, clamp 1.7–2.25rem, 1.05): section heads.
- **Title** (700, 1.35rem, 1.05): panel and card heads.
- **Stat** (800, 1.7rem, tabular): the big number in a stat tile (cap space, record, balance).
- **Body** (400, 17px, 1.5): running text, capped at 68ch.
- **Table** (0.95rem, tabular): every data table.
- **Label** (600, 0.85rem): tile labels, hints, table headers in Ink Soft.

### Named Rules
**The Figures Line Up Rule.** Any number that sits in a column or is compared against another uses tabular figures.

**The Card Fonts Stay On Cards Rule.** Cinzel, Bebas Neue, Oswald, Teko and Graduate exist only for player-card art and badge lettering. Never use them in site UI.

## Layout

Single centered container (max 1080px, 16px gutters) with stacked panels and responsive grids of tiles. Mobile-first: most layouts collapse to one column at 640–760px; tab rows and the league nav scroll horizontally instead of wrapping; tables scroll inside their panel. The Macro Builder alone opens into a two-pane layout at 1100px+. Rhythm: 20px between panels, 22px panel padding, 12–14px tile padding, 56px section padding on marketing pages. Tap targets for buttons and inputs are 48px tall.

## Elevation & Depth

Flat and layered. Depth comes from stepping Night → Panel → Rail and from 1px Seam borders with a faint inner top highlight (`inset 0 1px 0 rgba(255,255,255,.04)`). Real shadows are reserved for things that float above the page.

### Shadow Vocabulary
- **Accent glow** (`0 6px 20px rgba(80,90,255,.35)`): primary buttons only.
- **Float** (`0 8px 22px rgba(0,0,0,.3)`): toasts.
- **Popover** (`0 16px 40px rgba(0,0,0,.5)`): dropdown and combo lists.
- **Focus halo** (`0 0 0 3px rgba(122,92,255,.35)`): focused inputs and selects.

### Named Rules
**The Flat-At-Rest Rule.** Panels, tiles and tables never cast shadows; hover changes the border to a lighter seam instead.

**The Sticky Glass Header.** The site header is the one translucent surface: Night at 72% with a 14px blur and a 2px accent-gradient seam underneath.

## Shapes

Softly rounded rectangles: 10px on controls (buttons, inputs), 16px on panels, tiles and game cards, full pills on chips, tags, segments and week pickers, 10px on player cards (5:7 aspect). Borders are 1–1.5px Seam. Accent edges are full borders or tints, never a one-sided stripe — except team-color stripes, which identify a team.

## Components

### Buttons
- **Shape:** gently rounded (10px), 48px tall, 22px horizontal padding, bold 1.05rem Barlow.
- **Primary:** accent gradient (Volt Violet → Gradient Blue), white text, accent glow; hover brightens 8%.
- **Quiet:** transparent with a Seam border, inherits text color.
- **Focus:** 2px Arc Blue outline, 2px offset. Disabled: 55% opacity.

### Chips, Tags & Segments
- **Tags/status:** Rail pill, Seam border, Ink Soft text, 0.75–0.85rem bold. Dev-trait and tier tags use their tier tint (bronze, silver, gold, ruby).
- **Segments & week chips:** pill track in Panel; the active option fills with the accent gradient and white text.

### Cards / Containers
- **Panels and tiles:** Panel background, 1px Seam, inner top highlight, 16px radius, no shadow.
- **Stat tile:** Ink Soft label over a big condensed white number.
- **Game cards:** same as tiles; hover lifts the border to a lighter seam.

### Inputs / Fields
- **Style:** Rail background, 1.5px Seam border, 10px radius, 48px tall.
- **Focus:** border turns Volt Violet with a soft violet halo.
- **Error:** notices tint red with a red border; success tints green.

### Navigation
- **Site header:** sticky glass bar, condensed wordmark, text links that fill with Rail on hover.
- **League header:** the one bold moment — League Deep with violet and blue radial glows, big condensed league name, tools row, and a horizontally scrolling tab nav whose active tab gets a 3px gradient underline and white text.
- **Page tabs:** Ink Soft labels; active is white with a Volt Violet underline.

### Player Card (signature)
A 5:7 collectible trading card (MUT-style) with front and back faces that flip in 3D. Border and foil by dev trait: Normal bronze, Star silver, Superstar gold, X-Factor ruby. Animated holo and glare follow the pointer on the site and switch off under reduced motion; Discord renders the same card static with no holo. Gradient gold numerals and the card-art fonts live here and nowhere else.

### Data Tables
Tabular figures, Ink Soft headers, Seam row dividers, a faint violet row hover, sortable headers with a Violet Text arrow. Tables scroll horizontally inside their panel on phones.

## Do's and Don'ts

### Do:
- **Do** keep every surface in the Night → Panel → Rail stack with 1px Seam borders.
- **Do** use the accent gradient only for the primary action and the current selection.
- **Do** use Violet Text, not Volt Violet, for small violet text.
- **Do** use tabular figures for every number in a table, tile or comparison.
- **Do** keep buttons and inputs at 48px tall for thumb use.
- **Do** respect `prefers-reduced-motion` for every animation (holo, foil, flips, meters).
- **Do** let NFL team colors identify teams wherever a team is shown.

### Don't:
- **Don't** make it look like a cluttered sportsbook: no flashing odds, ticker spam, ad-style banners or casino colors on Markets.
- **Don't** add a light theme or light surfaces.
- **Don't** add a second accent hue or use status colors decoratively.
- **Don't** put drop shadows on panels, tiles or tables.
- **Don't** use one-sided accent stripes on rounded boxes (team-color stripes excepted).
- **Don't** use gradient text outside player cards.
- **Don't** use the card-art fonts in site UI.

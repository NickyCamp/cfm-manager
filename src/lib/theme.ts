// The site's seasonal looks, by date. A look is on from `from` (included) to `until` (not included), both written with
// New York's offset; outside every entry the site has its normal look (the :root tokens in globals.css). To add one: an
// entry here, a :root[data-theme="<name>"] block in globals.css, and its decorations.
export type SeasonTheme = { name: string; from: string; until: string; color: string };

/** The normal look's browser bar color (--night). */
export const DEFAULT_COLOR = "#0a1224";

export const SEASON_THEMES: SeasonTheme[] = [
  { name: "newyear", from: "2026-12-26T00:00:00-05:00", until: "2027-01-08T00:00:00-05:00", color: "#070b1c" },
];

/** The look on at this moment (ms since 1970), or null for the normal one. */
export function themeAt(at: number, themes: SeasonTheme[] = SEASON_THEMES): SeasonTheme | null {
  return themes.find((t) => at >= Date.parse(t.from) && at < Date.parse(t.until)) ?? null;
}

/** The script in <head> (layout.tsx) that sets data-theme before the first paint, by the visitor's clock, so a cached
    page still changes on the date. If it fails, the page keeps the normal look. */
export function themeScript(themes: SeasonTheme[] = SEASON_THEMES): string {
  const rows = JSON.stringify(themes.map((t) => [t.name, Date.parse(t.from), Date.parse(t.until)]));
  return `try{var n=Date.now();${rows}.some(function(t){if(n<t[1]||n>=t[2])return false;document.documentElement.setAttribute("data-theme",t[0]);return true})}catch(e){}`;
}

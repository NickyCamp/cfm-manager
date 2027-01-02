import type { NextConfig } from "next";

// Files the Discord pictures read at runtime (Satori / next/og): fonts, ability badge art, card frames,
// overall/position art and the dev-trait marks. Vercel only ships files it can see being imported, so every
// route that draws a picture has to list them here (a local render finds them on disk and won't tell you).
const FONTS = "./assets/fonts/**";
const CARD_ART = ["./public/abilities/**", "./public/frames/**", "./public/ovr/**"];
const DEV_ART = "./public/dev/**";
// Everything any Discord picture reads. The bot now draws its pictures while it handles a command (the interactions
// route) and while it posts or edits game channels (cron, the sync's games hook, and the admin route), so those routes
// carry all of it. The /api/discord/<name> image routes stay as the fallback links when drawing there fails.
const ALL_PICTURES = [FONTS, ...CARD_ART, DEV_ART];

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/api/discord/card": [FONTS, ...CARD_ART],
    "/api/discord/pack": [FONTS, ...CARD_ART],
    "/api/discord/stats": [FONTS, ...CARD_ART],
    "/api/discord/players": [FONTS, DEV_ART],
    "/api/discord/expiring": [FONTS, DEV_ART],
    "/api/discord/power": [FONTS],
    "/api/discord/standings": [FONTS],
    "/api/discord/playoffs": [FONTS],
    "/api/discord/scenario": [FONTS], // the playoff calculator's picture (link preview and download)
    "/api/discord/draftorder": [FONTS],
    "/api/discord/compare": [FONTS, ...CARD_ART],
    "/api/discord/abilityrec": [FONTS], // fonts only: the chart is drawn with CSS, and player art comes from the network or storage
    "/api/discord/matchup": [FONTS, ...CARD_ART],
    "/api/discord/amnesty": [FONTS],
    "/api/discord/log": [FONTS],
    "/api/discord/capcard": [FONTS],
    "/api/leagues/[slug]/redemptions/admin": [FONTS], // posting an event draws the #redemption-info picture
    "/api/leagues/[slug]/trade-proposal": [FONTS, ...CARD_ART],
    // Pictures drawn inside the command (and the game posts), not fetched from a link:
    "/api/discord/interactions": ALL_PICTURES,
    "/api/cron/game-channels": ALL_PICTURES,
    "/api/cron/store-tracker": [FONTS], // the store charts: fonts only (team logos come from the network)
    // the draft board (#draftskips): from the 5-minute cron, the sync's call and the admin panel's Draft tab
    "/api/cron/draft": [FONTS],
    "/api/leagues/[slug]/discord/draft": [FONTS],
    "/api/leagues/[slug]/admin/draft": [FONTS],
    "/api/leagues/[slug]/discord/games": ALL_PICTURES,
    "/api/leagues/[slug]/discord/frenzy": ALL_PICTURES, // the sync's call draws the free agents' cards
    "/api/leagues/[slug]/discord/activity": [FONTS], // the sync's activity call: the season charts and the #activity-payouts table
    "/api/leagues/[slug]/admin/activity-payouts": [FONTS], // a Pay, mark or amount change draws the #activity-payouts table again
    "/api/leagues/[slug]/admin": ALL_PICTURES,
    // The Markets posts draw their odds charts and #how-it-works charts (fonts only: lines and bars drawn with CSS/SVG, logos fetched):
    "/api/leagues/[slug]/markets/discord": [FONTS], // the sync's post-pull call: odds charts in #market-feed and the guide
    "/api/leagues/[slug]/markets/settings": [FONTS], // turning Tickets on or off refreshes the guide
    "/api/leagues/[slug]/markets/chart/[key]": [FONTS],
    "/api/discord/guide-chart": [FONTS],
  },
};

export default nextConfig;

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Fonts, ability badge art and card frames read at runtime by the Discord card image route (next/og).
  outputFileTracingIncludes: {
    "/api/discord/card": ["./assets/fonts/**", "./public/abilities/**", "./public/frames/**", "./public/ovr/**"],
    "/api/discord/pack": ["./assets/fonts/**", "./public/abilities/**", "./public/frames/**", "./public/ovr/**"],
    "/api/discord/stats": ["./assets/fonts/**", "./public/abilities/**", "./public/frames/**", "./public/ovr/**"],
    "/api/discord/players": ["./assets/fonts/**", "./public/dev/**"],
    "/api/discord/power": ["./assets/fonts/**"],
    "/api/discord/standings": ["./assets/fonts/**"],
    "/api/discord/playoffs": ["./assets/fonts/**"],
    "/api/discord/interactions": ["./assets/fonts/**"],
    "/api/discord/compare": ["./assets/fonts/**", "./public/abilities/**", "./public/frames/**", "./public/ovr/**"],
    "/api/discord/abilityrec": ["./assets/fonts/**"], // fonts only: the chart is drawn with CSS, and player art comes from the network or storage
    "/api/discord/matchup": ["./assets/fonts/**", "./public/abilities/**", "./public/frames/**", "./public/ovr/**"],
    "/api/leagues/[slug]/trade-proposal": ["./assets/fonts/**", "./public/abilities/**", "./public/frames/**", "./public/ovr/**"],
  },
};

export default nextConfig;

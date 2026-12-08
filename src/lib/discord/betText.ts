import type { Market } from "@/lib/league/marketTypes";

/** What a bet is actually on, in plain words (Nick, 2026-12-08: #transactions showed "Yes · Philadelphia
 *  Eagles (Steelers at Eagles)" without saying what Yes meant). Returns the pick itself and, separately,
 *  where it is (week + game, or the futures market), so game channels can leave the game out. */
export function betWords(m: Market | undefined, outcomeId: string | undefined, label: string, side: "yes" | "no"): { pick: string; where: string } {
  const yes = side === "yes";
  if (!m) return { pick: `${yes ? "Yes" : "No"} on ${label}`, where: "" };
  const o = m.outcomes.find((x) => x.id === outcomeId);
  const week = (m.subtitle ?? "").split(" · ")[0];
  const game = m.title.split(":")[0];

  if (m.key.startsWith("game-")) {
    const opp = m.outcomes.find((x) => x.id !== outcomeId)?.label ?? "the other team";
    return { pick: yes ? `${label} to beat the ${opp}` : `${label} to lose to the ${opp}`, where: [week, game].filter(Boolean).join(" · ") };
  }
  if (m.key.startsWith("props-")) {
    let pick = label;
    if (!yes) {
      const neg: [RegExp, string][] = [[/ throws an INT$/, " doesn't throw an INT"], [/ throws a TD$/, " doesn't throw a TD"], [/ scores a TD$/, " doesn't score a TD"], [/ gets a sack$/, " doesn't get a sack"]];
      const hit = neg.find(([re]) => re.test(label));
      pick = hit ? label.replace(hit[0], hit[1]) : /(\d+)\+ /.test(label) ? label.replace(/(\d+)\+ /, "under $1 ") : `not: ${label}`;
    }
    return { pick: `${pick} (player prop)`, where: [week, game].filter(Boolean).join(" · ") };
  }
  if (m.key.startsWith("wins-")) {
    const line = /Over ([\d.]+) wins/.exec(o?.sub ?? "")?.[1];
    return { pick: line ? `${label} ${yes ? "over" : "under"} ${line} wins` : `${label} ${yes ? "over" : "under"} their win total`, where: m.title };
  }
  if (m.key.startsWith("po-")) return { pick: `${label} to ${yes ? "make" : "miss"} the playoffs`, where: m.title };
  // one-winner futures: Super Bowl, conference, division, #1 seed, awards, stat leaders, Coach of the Year
  return { pick: `${label} ${yes ? "to be" : "not to be"} ${m.title.replace(/ winner$/, " champion")}`, where: "" };
}

// A real league's saved rules document, as it is in its settings: written before templates, so it says preset "ncl", which
// is no template any more. savedRulesNclExpected.json is what the audits found with it while that preset still existed.
import { parseRules, type LeagueRules } from "../../src/lib/league/rules";
import doc from "./savedRulesNcl.json";

export const SAVED_DOC = doc;
export function savedRules(): LeagueRules {
  const p = parseRules(structuredClone(doc));
  if (!p.ok) throw new Error(p.errors.join(" "));
  return p.rules;
}

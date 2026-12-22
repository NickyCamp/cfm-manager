// NCL's written rules, one section per topic, as part of the NCL preset (Nick, 2026-12-22: a league that
// picks "NCL" gets the whole rulebook with no Discord import). Nothing checks these; what the audits check
// is the settings in rules.ts, so a number that is a setting there isn't the last word here.
//
// Written from a topic map of the Discord rules, not copied from them (the Depth Chart, Bulking Diet and
// Long Snapper sections are the earlier exact text). Where the map names a topic but not the rule, the
// section says so with NCL_UNWRITTEN instead of guessing. Public repo: no member names or nicknames.

/** Ends a section, or a part of one, whose rule text still has to be added. */
export const NCL_UNWRITTEN = "(Wording to be added.)";

const section = (title: string, ...lines: string[]) => ({ title, body: lines.join("\n") });
const covers = (what: string) => `Covers ${what}. ${NCL_UNWRITTEN}`;

export const NCL_SECTIONS: { title: string; body: string }[] = [
  // wording from map; Nick may edit
  section("General Settings and Playbooks", covers("the league's game settings and which playbooks may be used")),
  // wording from map; Nick may edit
  section("Switching and Swapping Teams", covers("moving to another team and swapping teams with another member")),
  // wording from map; Nick may edit
  section("Communication and Scheduling", covers("getting in touch with your opponent and scheduling your game")),
  // wording from map; Nick may edit
  section("Streaming", covers("streaming your games")),
  // wording from map; Nick may edit
  section("Disconnections", covers("what happens when a game disconnects")),
  // wording from map; Nick may edit
  section("Offense Gameplay", covers("motion, playmaker, play flips, insta-scramble, no huddle, player lock and swerve catching")),
  // wording from map; Nick may edit
  section("Offensive Play Calling",
    "- In each half, neither passing nor running may be more than 80% of your plays.",
    "- QB scrambles and sacks on a pass play count as passing.",
    "- The site checks each game's totals, with sacks counted as passes. Madden records scrambles as runs and has no half-by-half totals, so admins judge the per-half rule.",
    "- Change the routes or blocking of at most 3 players on a play.",
    "- At most 1 custom stem.",
    covers("play action and running back use, sub packages, goal line and macros")),
  // wording from map; Nick may edit
  section("Defense", covers("how you may play defense")),
  // wording from map; Nick may edit
  section("Special Teams",
    "- Onside kicks only when you're losing in the 4th quarter.",
    "- At most 1 fake per game, and none when you're up by 9 or more."),
  // wording from map; Nick may edit
  section("4th Down Rules",
    "- You may go for it on 4th and 5 or shorter from your own 40-yard line or beyond.",
    "- You get 1 freebie outside these limits.",
    "- While the mercy rule applies, go for it only on 4th and 1, or in a game-ending situation.",
    `- There are exceptions to these limits. ${NCL_UNWRITTEN}`),
  // wording from map; Nick may edit
  section("Mercy Rule",
    "- No passing touchdowns when you're up by 35 or more, or by 28 or more in the 4th quarter.",
    "- While the mercy rule applies, pass only on 3rd down.",
    "- Kneel out the end of the game.",
    "- No petty timeouts.",
    "- Quitting a game means a ban."),
  // wording from map; Nick may edit
  section("Chew Clock", covers("when and how to run down the clock")),
  // wording from map; Nick may edit
  section("Stat Padding and Breakouts",
    "- The catch and touchdown limits are in this league's game settings.",
    covers("the penalties for breaking them and what to do after an unsimmed game")),
  // wording from map; Nick may edit
  section("Playing the CPU",
    "- Playing your CPU game is optional.",
    "- Stream it if you play it.",
    "- Cheese is allowed.",
    "- The play-calling and stat padding rules still apply, and so do the stat limits against the CPU in this league's settings.",
    "- For a breakout, play the CPU or delay the game, with proof of the breakout."),
  // wording from map; Nick may edit
  section("Roster and Salary Cap",
    "- Keep 53 players on your active roster. Players on injured reserve count toward the 53; the practice squad doesn't.",
    "- Cap space can't be negative from the first regular-season game until the offseason.",
    "- Preseason Week 1: at most 3 free agent signings. Signings the CPU makes for your team count.",
    "- You may take players from other teams' practice squads from Week 2.",
    "- The whole league skips the first stage of free agency."),
  // wording from map; Nick may edit
  section("Cuts and Waivers",
    "- Offseason through the preseason: don't cut a player rated 85 OVR or higher, or a Superstar or X-Factor.",
    "- Weeks 1-10: don't cut a player rated 80 OVR or higher, or a Superstar or X-Factor.",
    "- Week 11 through the postseason: no cuts. A Superstar or X-Factor is never cut after Week 10.",
    "- Admins may allow exceptions.",
    "- Waiver claims from the preseason through Week 3 are decided at random; from Week 4 through Week 10 they're decided by team record.",
    `- How to make a claim, and the rules for a claim you win. ${NCL_UNWRITTEN}`),
  // wording from map; Nick may edit
  section("Cutting and Re-signing",
    "- You can't re-sign a player you cut that season, apart from the injury exception.",
    "- A player cut in the offseason can't be re-signed until the league has advanced to the next stage."),
  // wording from map; Nick may edit
  section("Trading",
    "- Trades are open from the offseason through Week 10.",
    "- At most 5 trades a season. Trades of picks only don't count.",
    "- No team may hold more than three 1st-round picks in a draft.",
    "- Don't trade or cut a player you traded for that season.",
    "- You can't get back a player you traded away until after that season's draft.",
    "- Submit trades on MyMadden. A trade is made only after it's approved.",
    covers("conditional trades and trades involving suspended players")),
  // wording from map; Nick may edit
  section("Position Changes",
    "- Changes follow the allowed moves and timing in this league's position settings.",
    "- A coaching boost can't leave a player breaking a position rule.",
    "- A position change request needs evidence from the official team depth chart.",
    "- Moves from CB to S are tracked."),
  section("Depth Chart/Formation Sub Rules",
    "Whatever position a player is, he must be on your depth chart/formation subs at that position, at any of the slots.",
    "- Example A: Cannot have CB as backup S.",
    "- Example B: Cannot sub in a CB at Slot Safety in Big Nickel.",
    "",
    "The following groups are the only exceptions, where you can have players \"out of position\" in your depth chart:",
    "- OL are interchangeable",
    "- SAM - MIKE - WILL",
    "- DE and DT unless DE is under 280 lbs",
    "- S at SubLB on Depth Chart if 87 speed or slower and 205+ lbs (1 S at SubLB max)",
    "- RB/TE at FB if 86 speed or lower",
    "- FB at TE if 86 speed or lower",
    "- TE at SlotWR",
    "- non-K at K/KOS, if their KPW is 85+",
    "",
    "The following are allowed as formation subs, not allowed on depth chart:",
    "- 6th OL in at TE (must block, cannot run route)",
    "- Sub in DT at FB in Goal Line formation"),
  // wording from map; Nick may edit
  section("Abilities",
    "- Player traits may be changed freely.",
    "- Banned and limited abilities are listed in this league's ability settings.",
    "- Don't sneak a duplicate of a limited ability past the check by changing it back before a sync."),
  // wording from map; Nick may edit
  section("Editing Players",
    "- You may only edit a player's position, jersey number and equipment.",
    "- Jersey numbers follow NFL numbering rules.",
    "- No name changes, apart from the store's Rookie Name item.",
    "- Never change a QB's throwing motion, except with the store's Throwing Motion item."),
  // wording from map; Nick may edit
  section("Scouts and Coordinators",
    "- Hire scouts and coordinators only from the preseason through Week 1.",
    "- Change your offensive coordinator and your defensive coordinator at most once each per season.",
    "- No manipulating staff points.",
    "- Coordinators with a +6 speed perk are banned.",
    "- No more than +2 speed stacked."),
  // wording from map; Nick may edit
  section("Skill Points",
    "- From season 2, no player may go into Week 2 with 10 or more unspent skill points.",
    "- From season 3, no player may go into Week 3 with 5 or more unspent skill points."),
  // wording from map; Nick may edit
  section("Punishments", covers("the penalties for breaking the rules")),
  // wording from map; Nick may edit
  section("Tickets",
    "- 100,000 Tickets per season.",
    "- 15,000 Tickets come off for each miss.",
    "- Bonuses: Game of the Week; contests; a Canadian clean week (1,000); a clean week (2,500); an extreme early advance (10,000)."),
  // wording from map; Nick may edit
  section("Store Items (OTAs and more)",
    "The items, what they do, their prices and their limits are on the league's Store page, which is built from the league's store catalog."),
  section("Bulking Diet Plan",
    "Bulking Diet Plan is available in the store:",
    "- +10 lbs, -1 Speed, +2 Strength",
    "- Can only be applied to each player once per season"),
  section("Long Snapper School",
    "Long Snapper School (store):",
    "- Turns any rookie TE or OL into a LS",
    "- Changes his natural position to LS",
    "- Upgrades Long Snap to 80"),
];

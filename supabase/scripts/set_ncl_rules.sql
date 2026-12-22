-- Give the NCL league the NCL rules preset (Nick, 2026-12-22). A league with nothing saved keeps the
-- site's default audit (the "classic" preset), so only NCL gets play calling, roster and cap checks and
-- the newer position rules. Idempotent: it writes only when the league has no rules document yet.
-- Run in the Supabase SQL editor RIGHT AFTER the deploy and before anyone saves or resets the rules on the
-- site: a save writes a rules document based on the default, and then this changes nothing.
-- It returns one row saying whether it wrote the rules. The JSON is RULE_PRESETS.ncl
-- (src/lib/league/rules.ts); tests/leagueRules.test.ts checks the two match.
with written as (
update public.leagues
set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{rules}', $rules$
{
  "preset": "ncl",
  "abilities": {
    "banned": {
      "on": true,
      "text": "Omaha\nFilm Study\nMind Reader\nBackyard QB\nBackyard HB\nBackyard WR\nBackyard TE\nBazooka unless THP 96\nField General"
    },
    "limited": {
      "on": true,
      "text": "# Offense\nRoute Technician\nAcrobat (per side)\nDeep Elite\nMid Elite\nShort Elite\nQuick Jump (per side)\n# OL\nAll Day\nEdge Protector\nSecure Protector\n# Defense\nEdge Threat / Edge Threat Elite\nDouble Or Nothing\nPass Committed\nOne Step Ahead\nLurker / Lurk Artist\nInside Stuff\nNo Outsiders\nInside Shade\nOutside Shade\nDeep Zone KO\nDeep Route KO\nDeep In Zone KO\nDeep Out Zone KO\nMid Zone KO\nMedium Route KO\nShort Route KO\nFlat Zone KO\nEnforcer Supreme\nInterior Threat"
    },
    "teamCaps": {
      "on": false,
      "total": null,
      "perTier": null,
      "perSide": null
    },
    "duplicates": {
      "on": false,
      "max": 1,
      "scope": "team"
    }
  },
  "positions": {
    "on": true,
    "changes": "OL <-> OL\nLB <-> LB\nEDGE <-> EDGE\nS <-> S\nDT -> EDGE\nEDGE -> DT if WT >= 280\nS -> CB if WT <= 210\nCB -> S if AGE >= 30\nCB -> S (needs approval)",
    "lastWeek": 10,
    "eliteOnce": false,
    "resignStage": {
      "on": true,
      "eliteBlockedIfMovedEarlier": true
    },
    "moveBack": {
      "on": true,
      "requireRules": true,
      "newArrivalException": true
    },
    "longSnapper": {
      "on": true
    }
  },
  "games": {
    "catchGame": {
      "on": true,
      "catches": 10,
      "share": 0.5
    },
    "seasonCatch": {
      "on": true,
      "share": 0.4
    },
    "tdSplit": {
      "on": true,
      "passShare": 0.8
    },
    "playCall": {
      "on": true,
      "share": 0.8
    },
    "includeUnknown": true,
    "includePlayoffs": false
  },
  "roster": {
    "on": true,
    "size": 53
  },
  "cap": {
    "on": true,
    "min": 0,
    "window": {
      "from": "regular",
      "until": "offseason"
    }
  },
  "padding": {
    "blowout": {
      "on": false,
      "margin": 35
    },
    "playerCaps": {
      "on": true,
      "scope": "vsCpuPlayed",
      "caps": {
        "passYds": 405,
        "recYds": 205,
        "rushYds": 205,
        "sacks": 4,
        "ints": 4,
        "passTds": 5,
        "skillTds": 4
      },
      "teamPoints": 49
    },
    "lateLead": {
      "on": false,
      "lead": 17
    },
    "text": ""
  },
  "cuts": {
    "on": true,
    "offseason": {
      "on": true,
      "ovr": 85
    },
    "season": {
      "on": true,
      "ovr": 80
    },
    "late": {
      "on": true
    },
    "lastWeek": 10,
    "elite": true
  },
  "trades": {
    "on": true,
    "window": {
      "on": true,
      "lastWeek": 10
    },
    "seasonLimit": {
      "on": true,
      "max": 5
    },
    "firstRounders": {
      "on": true,
      "max": 3
    },
    "noFlip": {
      "on": true
    },
    "reacquire": {
      "on": true
    }
  },
  "signings": {
    "on": true,
    "resignCut": {
      "on": true
    },
    "preseason": {
      "on": true,
      "max": 3
    }
  },
  "names": {
    "on": true
  },
  "skillPoints": {
    "on": true,
    "limits": [
      {
        "season": 2,
        "week": 2,
        "points": 10
      },
      {
        "season": 3,
        "week": 3,
        "points": 5
      }
    ]
  },
  "sections": [
    {
      "title": "General Settings and Playbooks",
      "body": "Covers the league's game settings and which playbooks may be used. (Wording to be added.)"
    },
    {
      "title": "Switching and Swapping Teams",
      "body": "Covers moving to another team and swapping teams with another member. (Wording to be added.)"
    },
    {
      "title": "Communication and Scheduling",
      "body": "Covers getting in touch with your opponent and scheduling your game. (Wording to be added.)"
    },
    {
      "title": "Streaming",
      "body": "Covers streaming your games. (Wording to be added.)"
    },
    {
      "title": "Disconnections",
      "body": "Covers what happens when a game disconnects. (Wording to be added.)"
    },
    {
      "title": "Offense Gameplay",
      "body": "Covers motion, playmaker, play flips, insta-scramble, no huddle, player lock and swerve catching. (Wording to be added.)"
    },
    {
      "title": "Offensive Play Calling",
      "body": "- In each half, neither passing nor running may be more than 80% of your plays.\n- QB scrambles and sacks on a pass play count as passing.\n- The site checks each game's totals, with sacks counted as passes. Madden records scrambles as runs and has no half-by-half totals, so admins judge the per-half rule.\n- Change the routes or blocking of at most 3 players on a play.\n- At most 1 custom stem.\nCovers play action and running back use, sub packages, goal line and macros. (Wording to be added.)"
    },
    {
      "title": "Defense",
      "body": "Covers how you may play defense. (Wording to be added.)"
    },
    {
      "title": "Special Teams",
      "body": "- Onside kicks only when you're losing in the 4th quarter.\n- At most 1 fake per game, and none when you're up by 9 or more."
    },
    {
      "title": "4th Down Rules",
      "body": "- You may go for it on 4th and 5 or shorter from your own 40-yard line or beyond.\n- You get 1 freebie outside these limits.\n- While the mercy rule applies, go for it only on 4th and 1, or in a game-ending situation.\n- There are exceptions to these limits. (Wording to be added.)"
    },
    {
      "title": "Mercy Rule",
      "body": "- No passing touchdowns when you're up by 35 or more, or by 28 or more in the 4th quarter.\n- While the mercy rule applies, pass only on 3rd down.\n- Kneel out the end of the game.\n- No petty timeouts.\n- Quitting a game means a ban."
    },
    {
      "title": "Chew Clock",
      "body": "Covers when and how to run down the clock. (Wording to be added.)"
    },
    {
      "title": "Stat Padding and Breakouts",
      "body": "- The catch and touchdown limits are in this league's game settings.\nCovers the penalties for breaking them and what to do after an unsimmed game. (Wording to be added.)"
    },
    {
      "title": "Playing the CPU",
      "body": "- Playing your CPU game is optional.\n- Stream it if you play it.\n- Cheese is allowed.\n- The play-calling and stat padding rules still apply, and so do the stat limits against the CPU in this league's settings.\n- For a breakout, play the CPU or delay the game, with proof of the breakout."
    },
    {
      "title": "Roster and Salary Cap",
      "body": "- Keep 53 players on your active roster. Players on injured reserve count toward the 53; the practice squad doesn't.\n- Cap space can't be negative from the first regular-season game until the offseason.\n- Preseason Week 1: at most 3 free agent signings. Signings the CPU makes for your team count.\n- You may take players from other teams' practice squads from Week 2.\n- The whole league skips the first stage of free agency."
    },
    {
      "title": "Cuts and Waivers",
      "body": "- Offseason through the preseason: don't cut a player rated 85 OVR or higher, or a Superstar or X-Factor.\n- Weeks 1-10: don't cut a player rated 80 OVR or higher, or a Superstar or X-Factor.\n- Week 11 through the postseason: no cuts. A Superstar or X-Factor is never cut after Week 10.\n- Admins may allow exceptions.\n- Waiver claims from the preseason through Week 3 are decided at random; from Week 4 through Week 10 they're decided by team record.\n- How to make a claim, and the rules for a claim you win. (Wording to be added.)"
    },
    {
      "title": "Cutting and Re-signing",
      "body": "- You can't re-sign a player you cut that season, apart from the injury exception.\n- A player cut in the offseason can't be re-signed until the league has advanced to the next stage."
    },
    {
      "title": "Trading",
      "body": "- Trades are open from the offseason through Week 10.\n- At most 5 trades a season. Trades of picks only don't count.\n- No team may hold more than three 1st-round picks in a draft.\n- Don't trade or cut a player you traded for that season.\n- You can't get back a player you traded away until after that season's draft.\n- Submit trades on MyMadden. A trade is made only after it's approved.\nCovers conditional trades and trades involving suspended players. (Wording to be added.)"
    },
    {
      "title": "Position Changes",
      "body": "- Changes follow the allowed moves and timing in this league's position settings.\n- A coaching boost can't leave a player breaking a position rule.\n- A position change request needs evidence from the official team depth chart.\n- Moves from CB to S are tracked."
    },
    {
      "title": "Depth Chart/Formation Sub Rules",
      "body": "Whatever position a player is, he must be on your depth chart/formation subs at that position, at any of the slots.\n- Example A: Cannot have CB as backup S.\n- Example B: Cannot sub in a CB at Slot Safety in Big Nickel.\n\nThe following groups are the only exceptions, where you can have players \"out of position\" in your depth chart:\n- OL are interchangeable\n- SAM - MIKE - WILL\n- DE and DT unless DE is under 280 lbs\n- S at SubLB on Depth Chart if 87 speed or slower and 205+ lbs (1 S at SubLB max)\n- RB/TE at FB if 86 speed or lower\n- FB at TE if 86 speed or lower\n- TE at SlotWR\n- non-K at K/KOS, if their KPW is 85+\n\nThe following are allowed as formation subs, not allowed on depth chart:\n- 6th OL in at TE (must block, cannot run route)\n- Sub in DT at FB in Goal Line formation"
    },
    {
      "title": "Abilities",
      "body": "- Player traits may be changed freely.\n- Banned and limited abilities are listed in this league's ability settings.\n- Don't sneak a duplicate of a limited ability past the check by changing it back before a sync."
    },
    {
      "title": "Editing Players",
      "body": "- You may only edit a player's position, jersey number and equipment.\n- Jersey numbers follow NFL numbering rules.\n- No name changes, apart from the store's Rookie Name item.\n- Never change a QB's throwing motion, except with the store's Throwing Motion item."
    },
    {
      "title": "Scouts and Coordinators",
      "body": "- Hire scouts and coordinators only from the preseason through Week 1.\n- Change your offensive coordinator and your defensive coordinator at most once each per season.\n- No manipulating staff points.\n- Coordinators with a +6 speed perk are banned.\n- No more than +2 speed stacked."
    },
    {
      "title": "Skill Points",
      "body": "- From season 2, no player may go into Week 2 with 10 or more unspent skill points.\n- From season 3, no player may go into Week 3 with 5 or more unspent skill points."
    },
    {
      "title": "Punishments",
      "body": "Covers the penalties for breaking the rules. (Wording to be added.)"
    },
    {
      "title": "Tickets",
      "body": "- 100,000 Tickets per season.\n- 15,000 Tickets come off for each miss.\n- Bonuses: Game of the Week; contests; a Canadian clean week (1,000); a clean week (2,500); an extreme early advance (10,000)."
    },
    {
      "title": "Store Items (OTAs and more)",
      "body": "The items, what they do, their prices and their limits are on the league's Store page, which is built from the league's store catalog."
    },
    {
      "title": "Bulking Diet Plan",
      "body": "Bulking Diet Plan is available in the store:\n- +10 lbs, -1 Speed, +2 Strength\n- Can only be applied to each player once per season"
    },
    {
      "title": "Long Snapper School",
      "body": "Long Snapper School (store):\n- Turns any rookie TE or OL into a LS\n- Changes his natural position to LS\n- Upgrades Long Snap to 80"
    }
  ]
}
$rules$::jsonb, true)
where slug = 'ncl'
  and not (coalesce(settings, '{}'::jsonb) ? 'rules')
returning slug
)
select case
  when exists (select 1 from written) then 'UPDATED: the ncl league now has the NCL rules.'
  else 'NOT UPDATED: the ncl league already has saved rules (or there is no league with that slug).'
end as result;

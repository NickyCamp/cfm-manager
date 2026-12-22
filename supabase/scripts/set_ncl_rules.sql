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
    "min": 0
  },
  "padding": {
    "blowout": {
      "on": false,
      "margin": 35
    },
    "playerCaps": {
      "on": false,
      "caps": {
        "passYds": 450,
        "passTds": 6,
        "rushYds": 250,
        "rushTds": 4,
        "recYds": 200,
        "recTds": 4,
        "sacks": 5,
        "ints": 4
      }
    },
    "lateLead": {
      "on": false,
      "lead": 17
    },
    "text": ""
  },
  "sections": [
    {
      "title": "Depth Chart/Formation Sub Rules",
      "body": "Whatever position a player is, he must be on your depth chart/formation subs at that position, at any of the slots.\n- Example A: Cannot have CB as backup S.\n- Example B: Cannot sub in a CB at Slot Safety in Big Nickel.\n\nThe following groups are the only exceptions, where you can have players \"out of position\" in your depth chart:\n- OL are interchangeable\n- SAM - MIKE - WILL\n- DE and DT unless DE is under 280 lbs\n- S at SubLB on Depth Chart if 87 speed or slower and 205+ lbs (1 S at SubLB max)\n- RB/TE at FB if 86 speed or lower\n- FB at TE if 86 speed or lower\n- TE at SlotWR\n- non-K at K/KOS, if their KPW is 85+\n\nThe following are allowed as formation subs, not allowed on depth chart:\n- 6th OL in at TE (must block, cannot run route)\n- Sub in DT at FB in Goal Line formation"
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

-- Brings the ncl league's saved rules up to the full NCL preset (Nick, 2026-12-22): for a league whose
-- rules were saved before the CPU stat limits, the transaction-log rules, the cap window and the full
-- written sections. It adds only what's missing and replaces only what is still the old preset's:
--   * cuts, trades, signings, names, skillPoints and cap.window: added where the saved rules have none.
--   * padding.playerCaps: replaced with NCL's limits against the CPU only if still the old preset's (off,
--     with its made-up numbers). One an admin changed stays, and keeps counting every game ("all").
--   * sections: replaced only if they are exactly the old preset's three.
-- Everything else an admin set stays as it is. Safe to run twice (the second run says NOT UPDATED).
-- Run in the Supabase SQL editor after the deploy. The new JSON is RULE_PRESETS.ncl (src/lib/league/rules.ts);
-- tests/leagueRules.test.ts checks it matches.
with target as (
  select id, settings->'rules' as old_rules
  from public.leagues
  where slug = 'ncl' and jsonb_typeof(settings->'rules') = 'object' and settings->'rules'->>'preset' = 'ncl'
  for update
),
new as (select $new$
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
      "body": "- 48 hour advance.\n- All Madden difficulty.\n- 6 minute quarters.\n- Sim gameplay mode.\n- Accelerated clock off.\n- Play cooldown setting: 4.\n- Play call limit: 3 on offense, 5 on defense.\n- Injuries off.\n- Draft classes fully \"Very Strong\".\n- No custom playbooks.\n- You may use any team-specific playbook (for example, be Baltimore with Atlanta's playbooks) or a Madden default playbook (Run n Gun, West Coast and so on).\n- You must show your playbook to your opponent, or on stream."
    },
    {
      "title": "Switching and Swapping Teams",
      "body": "- Switching teams is allowed, unless you've traded away your current and/or any future 1st-round picks.\n- You get only 1 switch (reboots reset this).\n- A team in high demand gets a waiver period, in order of seniority and activity, generally 24 hours.\n- Swapping teams with another user is allowed if you're both in good activity and punishment standing and an admin approves, and only after Season 3."
    },
    {
      "title": "Communication and Scheduling",
      "body": "- This is a fast-paced league; communication is key.\n- A game thread is created for every game every week. Talk to your opponent there.\n- You must try to schedule before 24 hours remain to the advance to qualify for a force win, and to avoid giving one up.\n- If you both have roughly equal availability but none of it matches, it's a sim.\n- If you can't play your opponent, let them know. It's then their choice: force win, force loss or sim.\n- Admins look at whether a user earned a force win more than at who was available more.\n- If your opponent changes users during the week, or there's no user when the week starts, you're entitled to a force win (you may still play).\n- Starting your game in the 48th hour (9-10 PM ET) is only allowed if that time was set before advance day."
    },
    {
      "title": "Streaming",
      "body": "- All games must be streamed, posted in the game-streams channel and archived.\n- Both teams must stream, to show play-call summaries and to show their playbook choices before starting.\n- Watching your opponent's stream during the game: heavy punishment, possibly removal."
    },
    {
      "title": "Disconnections",
      "body": "- If both users agree, you can always restart the game.\n- A disconnect in the 1st half is restarted, unless a team is up by 28.\n- Users can recreate the situation to decide the force win. For example, after a disconnect around halftime, replay the 1st half as the 2nd half and tell the admins who won.\n- Admins have the final say. If the situation is too hard to recreate: restart, sim or force.\n- A recreated game can never be a fully played game. Don't trade easy long touchdowns to match the score (that's stat padding).\n- Suspicious disconnections can be punished.\n- If you can't agree on a replay or recreation, an admin decides, considering who was responsible (or couldn't stream or prove it). You can't play the CPU in these force decisions.\n- Never hit Concede (it saves the stats as a 2-0 final). When quitting to replay, or to stop a recreation, always close the Madden app instead."
    },
    {
      "title": "Offense Gameplay",
      "body": "- If you motion a player, wait for him to set before snapping.\n- Playmaker is banned.\n- No flipping plays at the line (flipping a run where nobody actually motions is fine).\n- No insta-scrambling with your QB: unless pressure dictates, set your feet in the pocket and make a read first. Goal-to-go doesn't excuse it (a shorter window is allowed). Scrambling is allowed on play action boot plays. A screen designed to let the defense through doesn't give a free instant rollout. Admins' discretion.\n- At most 3 no-huddle plays a game, except in the final 2:00 of each half, when down by 17 or more in the 3rd quarter, or when down by 9 or more in the 4th.\n- No no-huddle when winning by 17 or more, or by 9 or more in the 4th quarter.\n- No no-huddle to call the same play back-to-back.\n- Never use the player-lock feature on offense.\n- No swerve catching (usering your receiver to move the defensive back over while the ball is in the air on streaks, without offensive pass interference or losing speed)."
    },
    {
      "title": "Offensive Play Calling",
      "body": "- Mix up your play calling (formations, concepts, plays).\n- In each half, not just over the whole game, neither passing nor running may be more than 80% of your plays. Extreme situations (up or down big early) are at the admins' discretion.\n- QB scrambles and sacks on pass plays count as pass plays.\n- The site checks each game's totals, with sacks counted as passes. Madden records scrambles as runs and has no half-by-half totals, so admins judge the per-half rule.\n- No audible or hot route on the running back in a play action pass. Hitting R2 mid-play is fine, but if play action is cancelled on a rollout you can't roll out instantly as on a normal rollout.\n- No sub packages that break position rules, including turning on gadget sub packages by hand (gadget players are fine in formations and playsheets that feature them by default). The only exception is a 6th OL at TE.\n- Goal line offense formations only at the 10-yard line or closer (not backed up in your own end).\n- Alter the routes or blocking of at most 3 players per play.\n- A custom stem on only 1 player per play.\n- Those limits include macros: no 4 hot-route adjustments in a macro, and no 3 in a macro plus a 4th by hand."
    },
    {
      "title": "Defense",
      "body": "- Mix up your play calling.\n- No sub packages that break position rules.\n- Rush at least 3 on every play. Blitzing linebackers and defensive backs count; a QB spy doesn't, QB contain does.\n- Goal line formation only when backed up inside your own 10.\n- No field goal or punt block plays unless it's a field goal or punt attempt.\n- You may user 1 defender by hand before the snap, but don't bring your user up to the line between the defensive linemen or near the edge rushers.\n- Menu adjustments are fine (pinch, spread, shift the line and so on).\n- If the offense motions or flips, the 1-user rule resets, but moves aren't banked: it's still just 1."
    },
    {
      "title": "Special Teams",
      "body": "- Onside kicks only when you're losing in the 4th quarter.\n- 1 fake field goal, PAT or punt per game (1 fake in total).\n- A fake can ignore the 4th down rules, but you can't fake when winning by 9 or more."
    },
    {
      "title": "4th Down Rules",
      "body": "- You may go for it on 4th and 5 or shorter from your own 40-yard line or beyond.\n- Exceptions: when you're losing by 9 or more, when you're losing or tied in the 4th quarter, and in overtime.\n- You get 1 freebie per game that breaks the rules.\n- While the mercy rule applies, go for it only on 4th and 1 or shorter, or if it ends the game.\n- You get 1 fake per game in total. It ignores the 4th down rules, isn't allowed when you're up by 9 or more, and isn't your freebie."
    },
    {
      "title": "Mercy Rule",
      "body": "- When you're up by 35 or more at any time, or by 28 or more in the 4th quarter: pass only on 3rd down, and no passing touchdowns.\n- You may then score only by a rushing touchdown, a field goal, a defensive or special teams touchdown (or a returned PAT), or a safety.\n- If the game can be ended by kneeling, you must kneel. No running up stats or the score.\n- If the defense has enough timeouts, the offense may run one play on 1st down so the defense can't just call timeouts. It must be a run, unless it's a one-score game.\n- The defense must call timeout after that 1st down play if it's trying to get the ball back.\n- Petty timeouts: calling a timeout when the offense is forced to kneel is punished. Doing it clearly and deliberately to get the ball back and change the outcome gets that user removed.\n- Quitting a game is an automatic ban. If both sides agree to stop, tell the admins."
    },
    {
      "title": "Chew Clock",
      "body": "Chew clock means the feature itself, or letting the play clock run below 0:10. Either team may use it more than once in a drive when:\n- one team is under the mercy rule;\n- both users agree; or\n- there are under 2 minutes left in a half, the game or overtime."
    },
    {
      "title": "Stat Padding and Breakouts",
      "body": "- The catch and touchdown limits are in this league's game settings.\n- Breaking these rules can lead to losing a breakout, a lower dev trait, fines and/or suspensions.\n- Any unsim behaviour against a user, to tank or to improve your chances of completing or earning a breakout, is punished at the admins' discretion: suspensions, fines or removal of the breakout dev earned.\n- If you have a breakout and get a force that week, play the CPU for the breakout, or delay it a week with a screenshot or clip of the exact breakout scenario and stats.\n- Only open breakout prompts while streaming."
    },
    {
      "title": "Playing the CPU",
      "body": "- Playing the CPU is optional.\n- Stream it, post your stream and use the bot's CPU command to show the attempt.\n- You can play the CPU any number of times, unless you're holding up the advance.\n- You may cheese it (repeat play calls, Playmaker, custom playbooks).\n- The 80/20 play-calling rule and all stat padding rules still apply, plus the CPU stat limits in this league's settings.\n- Breakout with a force that week: play the CPU for the breakout, or delay it to the next week with a screenshot or clip of the exact breakout scenario and stats.\n- Only open breakout prompts while streaming."
    },
    {
      "title": "Roster and Salary Cap",
      "body": "- Field a full 53-man roster. You may be under 53 only because a player was put on injured reserve.\n- Cap space can't be negative from your first regular-season game until the offseason.\n- Preseason Week 1: at most 3 free agent signings, including signings the CPU makes for your team (you may cut CPU-signed players to free up your 3).\n- No signing limit from Preseason Week 2.\n- Practice squad stealing is turned on in Week 2.\n- If the league is full, free agency stage 1 is skipped to shorten the offseason."
    },
    {
      "title": "Cuts and Waivers",
      "body": "- Offseason through the preseason: you can't cut a player rated 85 OVR or higher, or a Superstar or X-Factor, without going through waivers (tell an admin).\n- Weeks 1-10: you can't cut a player rated 80 OVR or higher, or a Superstar or X-Factor, without going through waivers (tell an admin).\n- Week 11 through the postseason: no cuts. Exceptions: cutting to free cap space for a suspension replacement, or cutting a player signed when someone got hurt once that player returns. Only Normal or Star dev players can be cut then. A Superstar or X-Factor can never be cut after Week 10.\n- To claim a player, react with your team logo on his post in the waivers channel.\n- Claims from the preseason through Week 3 are decided at random.\n- Claims from Week 4 through Week 10 are decided by record (the previous year's record, with activity as the tiebreak).\n- Players with the most bids are processed first.\n- If you win a claim: you must sign him, you can't trade him that season, and you can't win another claim that season (unless you're the only bidder). Backing out bans you from waivers for the cycle.\n- Admins may let a cut skip waivers if the player isn't worth one; admins won't pick these players up."
    },
    {
      "title": "Cutting and Re-signing",
      "body": "- A player you cut can't be re-signed by your team in the same season.\n- Exception: if he was signed and cut because of an in-season injury, you may repeat it if another injury happens.\n- A player cut mid-season is fair game once offseason free agency begins.\n- A player cut during the offseason can't be re-signed until the current stage advances."
    },
    {
      "title": "Trading",
      "body": "- Trades can be proposed anytime; they can be made from the start of free agency through Week 10.\n- 5 trades per season (free agency through Week 10). Trades involving only draft picks don't count.\n- At most three 1st-round picks (in any one draft).\n- You can't trade away, or cut, a player you traded for that same season.\n- To get back a player you traded away: no trading for him until after that season's draft (or, if a future pick was in the deal, until after that future draft), and if he's cut mid-season you can't sign him until offseason free agency.\n- Submit trades on the MyMadden website. Make the trade on console only once it goes from ACCEPTED to APPROVED in the trades channel; making it early is punished.\n- It must be a trade transaction, not a sign-and-release. A trade isn't final until it's made on console.\n- New users may trade right away, but major trades can be denied until they're established.\n- Suspended players can't be traded.\n- Conditional trades: right after submitting, one partner must message or tag the committee with the conditions.\n- Conditions can be denied if they're too complicated or unrelated to the game. Approved conditions are posted for review every offseason, and following through is the traders' responsibility.\n- Examples: \"If Player X retires, Team A adds a 3rd\"; \"If Player Y is healthy for the postseason and Team B makes the playoffs, Team A gets a 2nd\"."
    },
    {
      "title": "Position Changes",
      "body": "- Changes follow the allowed moves and timing in this league's position settings.\n- Coaching boosts can't be used to make a player illegal at his position (for example, an 86-speed RB used at FB who gets +2 speed and goes over the limit).\n- If your player is listed at a position he shouldn't be and the rules stop you fixing it, submit a position change request.\n- The only evidence accepted is the player listed at the wanted position on his team's official depth chart.\n- CB to S moves are tracked. Punishments for breaking the CB to S rule can include lowering speed, a fine, a suspension and a lock on cutting."
    },
    {
      "title": "Depth Chart/Formation Sub Rules",
      "body": "Whatever position a player is, he must be on your depth chart/formation subs at that position, at any of the slots.\n- Example A: Cannot have CB as backup S.\n- Example B: Cannot sub in a CB at Slot Safety in Big Nickel.\n\nThe following groups are the only exceptions, where you can have players \"out of position\" in your depth chart:\n- OL are interchangeable\n- SAM - MIKE - WILL\n- DE and DT unless DE is under 280 lbs\n- S at SubLB on Depth Chart if 87 speed or slower and 205+ lbs (1 S at SubLB max)\n- RB/TE at FB if 86 speed or lower\n- FB at TE if 86 speed or lower\n- TE at SlotWR\n- non-K at K/KOS, if their KPW is 85+\n\nThe following are allowed as formation subs, not allowed on depth chart:\n- 6th OL in at TE (must block, cannot run route)\n- Sub in DT at FB in Goal Line formation"
    },
    {
      "title": "Abilities",
      "body": "- Player traits can be changed to anything, with no cost or rules.\n- You pick your own abilities.\n- Banned and limited abilities are in this league's ability settings. Any ability not on the limited list can be duplicated, and banned abilities are always banned.\n- Anyone caught sneaking duplicate abilities on right before or after their game, before the sync picks it up, is banned."
    },
    {
      "title": "Editing Players",
      "body": "- You may only edit a player's position, jersey number and equipment.\n- Jersey numbers follow NFL numbering rules.\n- No name changes, apart from the store's Rookie Name item.\n- Never change a QB's throwing motion, except with the store's Throwing Motion item."
    },
    {
      "title": "Scouts and Coordinators",
      "body": "- Hire and fire scouts and coordinators only from the preseason through Week 1.\n- Change your offensive and defensive coordinators at most once each per season.\n- Firing or hiring coordinators to manipulate staff points is punished.\n- Coordinators with a +6 speed perk are banned (currently Scott Jackson and Michael Gray).\n- Anyone who can stack more than a +2 speed boost on any player is banned."
    },
    {
      "title": "Skill Points",
      "body": "- From season 2, no player may go into Week 2 with 10 or more unspent skill points.\n- From season 3, no player may go into Week 3 with 5 or more unspent skill points.\n- This stops sitting on upgrades while waiting to re-sign to a new contract first."
    },
    {
      "title": "Punishments",
      "body": "- Carrying out your punishment is your responsibility. \"I forgot\" isn't an excuse, and penalties that aren't served are lengthened.\n- If your punishment is to play an admin, you may postpone it to the next week (your choice; not for postseason games). Any force or sim postpones it a week too.\n- While punished you can't trade for a player of the same position. Replace a suspended player from your roster or with a free agent pickup."
    },
    {
      "title": "Tickets",
      "body": "- Every user gets 100,000 Tickets at the start of each season.\n- Each miss costs 15,000 Tickets.\n- In-season bonuses: Game of the Week; side contests and giveaways.\n- 1,000 for a \"Canadian clean week\" (a force win or sim in only 1 game).\n- 2,500 for a clean week (no force wins or sims).\n- 10,000 for an extreme early advance (games played soon enough to move the advance up a day; the last played game must start by 10 PM ET the day before)."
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
$new$::jsonb as n),
old as (select $old$
{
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
$old$::jsonb as o),
-- the groups that are new: a saved key wins over the one added here
step1 as (
  select id, old_rules,
    jsonb_build_object('cuts', n->'cuts', 'trades', n->'trades', 'signings', n->'signings', 'names', n->'names', 'skillPoints', n->'skillPoints') || old_rules as r
  from target, new
),
step2 as (
  select id, old_rules,
    case
      when not r ? 'cap' then jsonb_set(r, '{cap}', n->'cap')
      when jsonb_typeof(r->'cap') = 'object' then jsonb_set(r, '{cap}', jsonb_build_object('window', n->'cap'->'window') || (r->'cap'))
      else r
    end as r
  from step1, new
),
step3 as (
  select id, old_rules,
    case
      when not r ? 'padding' then jsonb_set(r, '{padding}', n->'padding')
      when jsonb_typeof(r->'padding') <> 'object' then r
      when not (r->'padding') ? 'playerCaps' then jsonb_set(r, '{padding,playerCaps}', n->'padding'->'playerCaps')
      -- still the old preset's (a save on the site may have filled in the two new settings from the new preset)
      when (r->'padding'->'playerCaps') - 'scope' - 'teamPoints' = o->'playerCaps'
        and coalesce(r->'padding'->'playerCaps'->'scope', n->'padding'->'playerCaps'->'scope') = n->'padding'->'playerCaps'->'scope'
        and coalesce(r->'padding'->'playerCaps'->'teamPoints', n->'padding'->'playerCaps'->'teamPoints') = n->'padding'->'playerCaps'->'teamPoints'
        then jsonb_set(r, '{padding,playerCaps}', n->'padding'->'playerCaps')
      -- changed by an admin: it keeps meaning what it did
      when jsonb_typeof(r->'padding'->'playerCaps') = 'object'
        then jsonb_set(r, '{padding,playerCaps}', '{"scope": "all", "teamPoints": null}'::jsonb || (r->'padding'->'playerCaps'))
      else r
    end as r
  from step2, new, old
),
step4 as (
  select id, old_rules,
    case
      when not r ? 'sections' or r->'sections' = o->'sections' then jsonb_set(r, '{sections}', n->'sections')
      else r
    end as r
  from step3, new, old
),
written as (
  update public.leagues l
  set settings = jsonb_set(l.settings, '{rules}', step4.r)
  from step4
  where l.id = step4.id and step4.r is distinct from step4.old_rules
  returning l.slug
)
select case
  when exists (select 1 from written) then 'UPDATED: the ncl league''s rules now hold the full NCL preset (anything an admin changed was kept).'
  else 'NOT UPDATED: nothing to add (already up to date, or the ncl league has no saved rules based on the NCL preset).'
end as result;

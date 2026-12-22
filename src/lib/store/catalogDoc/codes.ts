// The rating codes, positions and dev steps the store knows. Fixed by Madden and by what the league data holds, so they stay in code:
// the catalog document may only pick from them.

/** The attributes an OTA can raise by default (everything except THP, SPD, ACC, AGI, COD, STR and JMP). */
export const OTA_ATTRIBUTES: Record<string, string> = {
  AWR: "Awareness", BRK: "Break Tackle", BSH: "Block Shed", BSK: "Break Sack", CAR: "Carry", CAT: "Catch", CIT: "Catch In Traffic",
  DAC: "Deep Accuracy", DRR: "Deep Route Running", FMV: "Finesse Moves", IBK: "Impact Block", JUK: "Juke Move", LBK: "Lead Block",
  MAC: "Medium Accuracy", MCV: "Man Coverage", MRR: "Medium Route Running", PAC: "Play Action", PBF: "Pass Block Finesse",
  PBK: "Pass Block", PBP: "Pass Block Power", PMV: "Power Moves", POW: "Hit Power", PRS: "Press", PUR: "Pursuit",
  RBF: "Run Block Finesse", RBK: "Run Block", RBP: "Run Block Power", REC: "Play Recognition", REL: "Release",
  SAC: "Short Accuracy", SFA: "Stiff Arm", SPC: "Spectacular Catch", SPN: "Spin Move", SRR: "Short Route Running",
  STA: "Stamina", TAK: "Tackle", TOR: "Throw On Run", TRK: "Trucking", TUP: "Throw Under Pressure", ZCV: "Zone Coverage",
};

/** What an OTA can't raise by default (speed, strength and Throw Power come from the Steroid and the Bulking Diet). */
export const OTA_EXCLUDED: Record<string, string> = {
  THP: "Throw Power", SPD: "Speed", ACC: "Acceleration", AGI: "Agility", COD: "Change of Direction", STR: "Strength", JMP: "Jumping",
};

/** Every rating code a catalog may name, with its full name. */
export const RATING_NAMES: Record<string, string> = { ...OTA_EXCLUDED, ...OTA_ATTRIBUTES };
export const isRatingCode = (code: string): boolean => Object.hasOwn(RATING_NAMES, code);

/** The highest rating there is. */
export const MAX_RATING = 99;

/** One OTA can be spread over at most this many players: what the site, the bot and the planner can ask for. */
export const OTA_MAX_PLAYERS = 2;

/** Offensive linemen's positions (Madden: LT, LG, C, RG, RT; "OL" too). */
export const OL_POSITIONS = ["LT", "LG", "C", "RG", "RT", "OL"];

/** Every position a catalog may name. */
export const POSITIONS = [
  "QB", "HB", "FB", "WR", "TE", ...OL_POSITIONS,
  "LE", "RE", "DT", "LEDG", "REDG", "LOLB", "MLB", "ROLB", "SAM", "MIKE", "WILL", "CB", "FS", "SS", "K", "P", "LS",
];

export const normPosition = (position: string): string => position.trim().toUpperCase();

/** The traits a dev upgrade can start from, by level: Normal (0), Star (1), Superstar (2). X-Factor (3) is the top. */
export const DEV_STEPS = ["N", "S", "SS"] as const;
export type DevStepName = (typeof DEV_STEPS)[number];
export const TOP_DEV = DEV_STEPS.length;

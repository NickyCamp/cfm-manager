"""Silver and Gold requirements estimated from league data, for abilities Madden School only lists at Bronze.

input/estimates.json has one line per ability and position: the rating minimums Silver and Gold add to that
position's Bronze requirements (its overall / archetype minimum and slots carry over). Each tier is written into
abilities-data.json marked "estimated", which the site shows as such. Once a line's numbers are checked in game,
change them and add "confirmed": true to it.

"confirmed": true makes those tiers count as published. They then decide what a held ability shows, so the next
sync can change held tiers (and audit tier caps) and post the changes to #ability-changes. Only set it for numbers
tested in game.

After editing the file, run this (it only replaces the tiers it wrote); build.py applies it too.
    python scripts/abilities/estimates.py
"""
import json, os, re

HERE = os.path.dirname(__file__)
ESTIMATES = os.path.join(HERE, "input", "estimates.json")
DATA = os.path.join(HERE, "..", "..", "src", "lib", "league", "abilities-data.json")


def apply(abilities):
    """Adds the tiers to `abilities` (abilities-data.json's "abilities"), replacing what an earlier run added."""
    lines = json.load(open(ESTIMATES))
    for a in abilities.values():
        a["tiers"] = [t for t in a["tiers"] if not t.get("fromEstimates")]
    for x in lines:
        a = abilities[re.sub(r"[^a-z0-9]", "", x["ability"].lower())]
        at = [t for t in a["tiers"] if x["pos"] in t["pos"]]
        bronze = [t for t in at if t["tier"] == "Bronze"]
        # Madden School has since listed a higher tier, or no longer has the Bronze these build on: settle it by hand
        if len(bronze) != 1 or len(at) != 1:
            raise SystemExit(f"estimates.json: {x['ability']} at {x['pos']} needs exactly a Bronze tier to build on")
        for tier in ("silver", "gold"):
            t = {"tier": tier.title(), "pos": [x["pos"]], "slots": bronze[0]["slots"],
                 "reqs": bronze[0]["reqs"] + [["rating", k, v] for k, v in x[tier].items()],
                 "fromEstimates": True}
            if not x.get("confirmed"):
                t["estimated"] = True
            a["tiers"].append(t)


if __name__ == "__main__":
    data = json.load(open(DATA))
    apply(data["abilities"])
    with open(DATA, "w") as f:
        json.dump(data, f, separators=(",", ":"))

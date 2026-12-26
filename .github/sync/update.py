"""Publish only the public fields needed by the RINGO browser client."""
import json
import re
from datetime import datetime, timezone
from pathlib import Path
import sys
import rkf
import pes
import zoo

def read(path, default):
    return json.loads(path.read_text()) if path.exists() else default

def main():
    directory = Path(sys.argv[1])
    directory.mkdir(parents=True, exist_ok=True)
    file = directory / "exhibitions.json"
    old = read(file, {})
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    calendar = rkf.collect(old.get("rkf", {}))
    notices = pes.collect(old.get("pes", []))
    bookings = read(Path(__file__).with_name("bookings.json"), {})
    for key, event in calendar.items():
        if event.get("registration"):
            bookings[key] = event["registration"]
    portal = zoo.collect(bookings, old.get("zoo", {}))
    for key, entry in portal.items():
        if key in calendar:
            for field in ("name", "city", "date"):
                entry[field] = calendar[key][field]
    checked = max((x["checked"] for k, x in calendar.items() if k.isdigit()), default="")
    if not checked or not notices:
        raise SystemExit("No usable RKF calendar or PesIQ announcements. Keeping previous snapshot.")
    if not any(x.get("results") for x in calendar.values()):
        raise SystemExit("No usable RKF protocols. Keeping previous snapshot.")
    for row in notices:
        row["title"] = re.sub(r"\S+@\S+|(?:\+?\d[\s().-]*){10,}", "", row["title"]).strip()
    report = {"updated": now, "rkf": calendar, "pes": notices, "zoo": portal}
    print("RKF", len(calendar), "checked", checked, "PesIQ", len(notices),
          "Zooportal tables", sum(bool(x.get("schedule") or x.get("participants") or x.get("results")) for x in portal.values()))
    print("Results", sum(len(x.get("results", [])) for x in calendar.values()))
    temp = file.with_suffix(".tmp")
    temp.write_text(json.dumps(report, ensure_ascii=False, separators=(",", ":")))
    temp.replace(file)

if __name__ == "__main__":
    main()

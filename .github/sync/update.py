"""Publish only the public fields needed by the RINGO browser client."""
import json
import re
from datetime import datetime, timezone
from pathlib import Path
import sys
import rkf
import pes
import zoo
import gkss

def read(path, default):
    return json.loads(path.read_text()) if path.exists() else default

def write(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    temp.replace(path)


def load_snapshot(directory):
    snapshot = read(directory / "exhibitions.json", {})
    if snapshot.get("protocolFile"):
        protocols = read(directory / snapshot["protocolFile"], {})
        if not protocols or not all(item.get("results") for item in protocols.values()):
            raise ValueError("Missing RKF protocols")
        snapshot["rkf"].update(protocols)
    return snapshot


def publish(directory, report):
    # Load the larger protocol archive only on the results and dog profile screens.
    events = report["rkf"]
    protocols = {key: event for key, event in events.items() if key.startswith("rkfshow-")}
    if not protocols:
        raise ValueError("No protocols to publish")
    for event in protocols.values():
        # The result rows already contain all the catalogue fields.
        event.pop("participants", None)
    report["protocolFile"] = "rkf-results.json"
    report["rkf"] = {key: event for key, event in events.items() if key not in protocols}
    write(directory / report["protocolFile"], protocols)
    write(directory / "exhibitions.json", report)


def main():
    directory = Path(sys.argv[1])
    directory.mkdir(parents=True, exist_ok=True)
    old = load_snapshot(directory)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    calendar = rkf.collect(old.get("rkf", {}))
    notices = pes.collect(old.get("pes", []))
    bookings = read(Path(__file__).with_name("bookings.json"), {})
    for key, event in calendar.items():
        if event.get("registration"):
            bookings[key] = event["registration"]
    portal = zoo.collect(bookings, old.get("zoo", {}))
    portal = gkss.collect(portal)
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
    publish(directory, report)

if __name__ == "__main__":
    main()

"""Optional organizer feed. This is the RINGO import format, not a Zooportal API."""
from datetime import date, datetime, timezone
import json
import logging
import os
import re
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


def _text(value, required=True, *, dog_name=False):
    if not isinstance(value, str):
        raise ValueError("Text expected")
    value = " ".join(value.split())
    # A standalone @ may be part of a registered dog name.
    checked = value.replace(" @ ", " ") if dog_name else value
    if (required and not value) or len(value) > 250 or re.search(r"[@<>]|https?://|\d{7,}", checked):
        raise ValueError("Invalid public field")
    return value


def _fields(row, section):
    breed = _text(row["breed"])
    if section == "schedule":
        start = row["time"]
        if not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", start):
            raise ValueError("Invalid time")
        return dict(time=start, ring=_text(str(row["ring"])), breed=breed,
                    judge=_text(row.get("judge", ""), False))
    number = str(row["number"])
    if not re.fullmatch(r"[0-9]{1,6}", number):
        raise ValueError("Invalid catalogue number")
    dog = dict(number=number, name=_text(row["name"], dog_name=True), breed=breed)
    if section == "results":
        titles = row.get("titles", [])
        if not isinstance(titles, list):
            raise ValueError("Expected a list of awards")
        dog.update(grade=_text(row.get("grade", ""), False), titles=[_text(title) for title in titles])
        if not dog["grade"] and not dog["titles"]:
            raise ValueError("Empty result")
    return dog


def merge(shows, previous, payload):
    """Update complete sections independently, preserving the last good data."""
    if not isinstance(payload, list):
        raise ValueError("Expected an array of exhibitions")
    data = dict(previous)
    for event in payload:
        try:
            show_id = str(event["id"])
            if not re.fullmatch(r"[1-9]\d{0,11}", show_id):
                raise ValueError("Invalid Zooportal ID")
            key = shows.get(show_id, "zoo-" + show_id)
            source = f"https://zooportal.pro/show/{show_id}/"
            entry = dict(data.get(key, {}))
            day = date.fromisoformat(event["date"]).isoformat()
            entry.update(name=_text(event["name"]), city=_text(event["city"]), date=day, source=source)
            checked = datetime.now(timezone.utc).isoformat(timespec="seconds")
            dates = dict(entry.get("sectionDates", {}))
            for section in ("schedule", "participants", "results"):
                if not event.get(section):
                    continue
                try:
                    rows = [_fields(row, section) for row in event[section]]
                    if section != "schedule" and len({row["number"] for row in rows}) != len(rows):
                        raise ValueError("Duplicate catalogue number")
                except (ValueError, KeyError, TypeError, AttributeError):
                    logging.warning("Invalid Zooportal %s section for show %s", section, show_id)
                    continue
                entry[section] = rows
                dates[section] = checked
                if section == "schedule":
                    entry.pop("partial", None)
            if checked in dates.values():
                entry.update(checked=checked, sectionDates=dates)
                data[key] = entry
        except (ValueError, KeyError, TypeError, AttributeError):
            logging.warning("Invalid Zooportal exhibition")
    return data


def collect(shows, previous):
    url = os.environ.get("ZOOPORTAL_EXPORT_URL")
    if not url:
        return None
    try:
        if urlsplit(url).scheme != "https":
            raise ValueError("HTTPS required")
        request = Request(url, headers={"Accept": "application/json", "User-Agent": "RINGO/1.0"})
        with urlopen(request, timeout=30) as response:
            if urlsplit(response.geturl()).scheme != "https":
                raise ValueError("HTTPS required")
            body = response.read(15000001)
        if len(body) > 15000000:
            raise ValueError("Oversized export")
        return merge(shows, previous, json.loads(body))
    except (OSError, ValueError, TypeError):
        logging.warning("Zooportal export unavailable. Keeping previous data.")
        return previous

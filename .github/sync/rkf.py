"""Public RKF calendar and published Shiba breed protocols."""
import html
import json
import re
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from urllib.request import Request, urlopen

CALENDAR = "https://rkf.online/api/Exhibitions/exhibition/public"
SHOWS = "https://lc.rkfshow.ru/RKF/ExhibitionResults/"
# The breed page has no exhibition header. Use the verified RINGO show IDs.
SHIBA_SHOWS = {
    115: ("Евразия. Кубок СНГ 2026", "2026-11-15"),
    113: ("Евразия. Кубок Президента РКФ 2026", "2026-11-14"),
    108: ("Россия. Кубок Москвы 2026", "2026-06-21"),
    109: ("Россия. Кубок РКФ 2026", "2026-06-20"),
}


def _get(url):
    time.sleep(0.5)
    request = Request(url, headers={"User-Agent": "RINGO calendar sync/1.0"})
    with urlopen(request, timeout=12) as response:
        body = response.read(4_000_001)
    if len(body) > 4_000_000:
        raise ValueError("Oversized response")
    return body.decode("utf-8-sig")


def _text(raw):
    value = html.unescape(re.sub(r"<[^>]*>", " ", raw or ""))
    return " ".join(value.split())


def _public(raw):
    value = _text(raw)
    if len(value) > 360 or re.search(
        r"[@<>]|(?:\d[\s()+.\-]*){7}|телефон|тел\.|почт[аы]|контакт|https?://|www\.",
        value, re.I,
    ):
        return ""
    return value


def _event(row, old, checked):
    dates = sorted(row["dates"], key=lambda item: item["date"])
    day = datetime.fromisoformat(dates[0]["date"]).date().isoformat()
    city = _public(row["city"])
    name = _public(row.get("title")) or _public(row.get("exhibition_name"))
    if not city or not name:
        raise ValueError("Incomplete event")
    entry = dict(old, name=name, date=day, city=city, checked=checked,
                 source="https://rkf.online/exhibitions/" + str(row["id"]))
    notes = " ".join(row.get(key) or "" for key in
                     ("comment", "content", "additional_info", "report_status_message"))
    entry["end"] = datetime.fromisoformat(dates[-1]["date"]).date().isoformat()
    for field, key in (("club", "club_name"), ("region", "region_name"), ("venue", "address")):
        value = _public(row.get(key))
        if value:
            entry[field] = value
    rank = ", ".join(filter(None, (_public(item.get("name")) for item in row.get("ranks", []))))
    breeds = [_public(item.get("name")) for item in row.get("breeds", [])]
    groups = sorted({int(x) for x in re.findall(r"\b(10|[1-9])\s*гр\.", rank, re.I)})
    entry.update(rank=rank, groups=groups, breed=", ".join(filter(None, breeds)))
    if row.get("type_id") == 3:
        entry["kind"] = "mono"
    elif groups:
        entry["kind"] = "group"
    elif row.get("type_id") in (1, 2, 8):
        entry["kind"] = "all"
    else:
        entry["kind"] = "other"
    cancelled = re.search(r"отмен[аеы]|отмен[её]н|не состоится", _text(notes), re.I)
    entry["status"] = "cancelled" if cancelled else "listed"
    links = set(re.findall(
        r'https://(?:www\.)?zooportal\.pro/show/[1-9]\d{0,11}/?(?=$|[\s<>"\'])',
        html.unescape(notes), re.I,
    ))
    if cancelled:
        entry.pop("registration", None)
    if len(links) == 1 and not cancelled:
        entry["registration"] = links.pop()
    if not any(item.get("ring") or item.get("breed") for item in old.get("schedule", [])):
        entry.pop("schedule", None)
    start = dates[0].get("time_start") or ""
    if not start or start.startswith("00:00"):
        match = re.search(r"(?:начало (?:выставки|рингов)|открытие выставки)\s*"
                          r"(?:в|—|:|-)?\s*([01]?\d|2[0-3]):([0-5]\d)", _text(notes), re.I)
        start = ":".join(match.groups()) if match else ""
    if re.fullmatch(r"(?:[01]?\d|2[0-3]):[0-5]\d(?::00)?", start) and not cancelled:
        hour, minute, *_ = start.split(":")
        if not entry.get("schedule"):
            entry["schedule"] = [dict(time=hour.zfill(2) + ":" + minute, ring="", breed="", judge="")]
    return entry


def _calendar(output, now, checked):
    params = dict(TypeIds=[1, 2, 3, 8], DateFrom=now.date(),
                  DateTo=now.date() + timedelta(days=90), sortType=4, ElementCount=250)
    offset = 1
    for _ in range(10):
        url = CALENDAR + "?" + urlencode(dict(params, StartElement=offset), doseq=True)
        page = json.loads(_get(url))
        if page.get("returnCode", 200) != 200:
            return
        result = page["result"]
        rows = result["exhibitions"]
        if not rows or len(rows) > 250:
            return
        for row in rows:
            try:
                if type(row["id"]) is int and row["id"] > 0:
                    key = str(row["id"])
                    output[key] = _event(row, output.get(key, {}), checked)
            except (ValueError, KeyError, TypeError, IndexError, AttributeError):
                continue
        offset += len(rows)
        if offset > result["count"]:
            return


def _protocol(body):
    # Only the dog rows contain col-10. The separate title list includes people.
    results = {}
    for block in re.findall(r'<div class="col-10">(.*?)<div class="clearboth"', body, re.S):
        cells = re.findall(r'<div class="col-(\d+)\s*">([^<]*)</div>', block)
        if not cells or cells[0][0] != "5":
            raise ValueError("Missing dog")
        match = re.fullmatch(r"\((\d+)\) (.+)", _text(cells[0][1]))
        fields = [_text(value) for col, value in cells if col == "3"]
        if not match or len(fields) != 2 or match[1] in results:
            raise ValueError("Incomplete protocol")
        grade = fields[0].split(" (")[0]
        place = next((_text(value) for col, value in cells if col == "1"), "")
        if place in ("1", "2", "3", "4"):
            grade += " " + ("I", "II", "III", "IV")[int(place) - 1]
        titles = [title.strip() for title in fields[1].split(",") if title.strip()]
        results[match[1]] = dict(name=match[2], number=match[1], breed="Сиба",
                                 grade=grade, titles=titles)
    return results


def collect(previous: dict) -> dict:
    output = previous.copy()
    now = datetime.now(timezone.utc)
    checked = now.isoformat(timespec="seconds")
    try:
        _calendar(output, now, checked)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    for show, (name, day) in SHIBA_SHOWS.items():
        key = f"rkfshow-{show}"
        old = previous.get(key, {})
        source = SHOWS + f"BreedView?exhibitionId={show}&dogBreedId=231"
        try:
            results = _protocol(_get(source))
            if not results or any(str(row["number"]) not in results for row in old.get("results", [])):
                continue
            participants = [{k: row[k] for k in ("name", "number", "breed")}
                            for row in results.values()]
            output[key] = dict(old, name=name, date=day, city="Москва", source=source,
                               checked=checked, participants=participants, results=list(results.values()))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    return output

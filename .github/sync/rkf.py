"""Public RKF calendar and published breed protocols."""
import argparse
import html
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from urllib.request import Request, urlopen

CALENDAR = "https://rkf.online/api/Exhibitions/exhibition/public"
SHOWS = "https://lc.rkfshow.ru/RKF/ExhibitionResults/"
# The breed page has no exhibition header. Use the verified RINGO show IDs.
PROTOCOL_SHOWS = {
    115: ("Евразия. Кубок СНГ 2026", "2026-11-15"),
    113: ("Евразия. Кубок Президента РКФ 2026", "2026-11-14"),
    108: ("Россия. Кубок Москвы 2026", "2026-06-21"),
    109: ("Россия. Кубок РКФ 2026", "2026-06-20"),
}


def _get(url, data=None):
    time.sleep(0.5)
    headers = {"User-Agent": "RINGO calendar sync/1.0"}
    if url.startswith(SHOWS):
        headers["Cookie"] = "Language=ru-RU"
    if data is not None:
        headers["X-Requested-With"] = "XMLHttpRequest"
    request = Request(url, data=data, headers=headers)
    with urlopen(request, timeout=12) as response:
        body = response.read(4_000_001)
    if len(body) > 4_000_000:
        raise ValueError("Oversized response")
    return body.decode("utf-8-sig")


def _text(raw):
    value = html.unescape(re.sub(r"<[^>]*>", " ", raw or ""))
    return " ".join(value.split())


def _public(raw, dog_name=False):
    value = _text(raw)
    if dog_name and "@" in value:
        if re.search(r"@[^ ]+\.[^ ]+", value):
            return ""
        value_for_check = value.replace("@", "")
    else:
        value_for_check = value
    if len(value) > 360 or re.search(
        r"[@<>]|(?:\d[\s()+.\-]*){7}|телефон|тел\.|почт[аы]|контакт|https?://|www\.",
        value_for_check, re.I,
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
    if isinstance(row.get("judges"), str):
        entry["judges"] = list(dict.fromkeys(filter(None, map(_public, row["judges"].split(",")))))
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


def _calendar(output, now, checked, assignments_only=False):
    params = dict(TypeIds=[1, 2, 3, 8], DateFrom=now.date(),
                  DateTo=now.date() + timedelta(days=90), sortType=4, ElementCount=250)
    offset = 1
    for _ in range(20):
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
                    if assignments_only and not row.get("judges") and key not in output:
                        continue
                    output[key] = _event(row, output.get(key, {}), checked)
            except (ValueError, KeyError, TypeError, IndexError, AttributeError):
                continue
        offset += len(rows)
        if offset > result["count"]:
            return


def _breed(name):
    # Some show listings append the judge after the breed.
    name = re.sub(r" [A-Za-z]+(?: [A-Za-z]+)+$", "", name.strip())
    return re.sub(r" xl$", " XL", name, flags=re.I)


def _index(show):
    url = SHOWS + f"ExhibitionResultListViewRefresh?exhibitionId={show}"
    data = b"page=1&size=0&orderBy=&filter=&groupBy="
    page = json.loads(_get(url, data))
    if not page["data"] or len(page["data"]) != page["total"]:
        raise ValueError("Incomplete breed index")
    breeds = {}
    for group in page["data"]:
        for item in group["Items"]:
            ident = str(item["DogBreedId"])
            name = _breed(_public(item["Name"].partition(" (Specialty)")[0]).capitalize())
            count = item["Count"]
            if not ident.isdigit() or ident in breeds or not name or type(count) is not int or count < 0:
                raise ValueError("Invalid breed index")
            if count:
                breeds[ident] = (name, count)
    return breeds


def _protocol(body, breed="Сиба"):
    results = {}
    blocks = re.findall(r'<div class="col-10">(.*?)<div class="clearboth"', body, re.S)
    for block in blocks:
        cells = re.findall(r'<div class="col-(\d+)\s*">([^<]*)</div>', block)
        if not cells or cells[0][0] != "5":
            raise ValueError("Missing dog")
        match = re.fullmatch(r"\((\d+)\) (.+)", _public(cells[0][1], dog_name=True))
        fields = [_public(value) for col, value in cells if col == "3"]
        if not match or len(fields) != 2 or match[1] in results:
            raise ValueError("Incomplete protocol")
        grade = fields[0].split(" (")[0]
        place = next((_text(value) for col, value in cells if col == "1"), "")
        if place in ("1", "2", "3", "4"):
            grade += " " + ("I", "II", "III", "IV")[int(place) - 1]
        titles = [title.strip() for title in fields[1].split(",") if title.strip()]
        results[match[1]] = dict(name=match[2], number=match[1], breed=breed,
                                 grade=grade, titles=titles)
    # The summary can contain extra awards. Match only by catalogue number.
    for title, number in re.findall(
        r'<div class="col-2">([^<]+)</div>\s*<div class="col-5">\((\d+)\)', body
    ):
        award = _public(title)
        if number in results and award and award not in results[number]["titles"]:
            results[number]["titles"].append(award)
    return results


def _source(show, ident):
    return SHOWS + f"BreedView?exhibitionId={show}&dogBreedId={ident}"


def _fetch(task):
    show, ident, breed, count = task
    source = _source(show, ident)
    try:
        results = _protocol(_get(source), breed)
        if len(results) != count:
            raise ValueError(f"Expected {count}, received {len(results)}")
        return [dict(row, source=source) for row in results.values()]
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        print(f"RKF {show}/{ident}: {exc}", flush=True)
        return []


def _merge(output, task, rows, checked):
    show, ident, breed, count = task
    breed = _breed(breed)
    rows = [dict(row, breed=breed) for row in rows]
    key = f"rkfshow-{show}"
    old = output.get(key, {})
    source = _source(show, ident)
    previous = old.get("results", [])
    numbers = {row["number"] for row in rows}
    kept = []
    for row in previous:
        if row.get("source") == source or (ident == "231" and row.get("breed") == "Сиба"):
            if str(row["number"]) not in numbers:
                return False
        elif str(row["number"]) in numbers:
            return False
        else:
            kept.append(row)
    results = sorted(kept + rows, key=lambda row: int(row["number"]))
    protocols = dict(old.get("protocols", {}))
    protocols[ident] = dict(breed=breed, source=source, checked=checked, count=count)
    name, day = PROTOCOL_SHOWS[show]
    participants = [{k: row[k] for k in ("name", "number", "breed", "source") if k in row}
                    for row in results]
    output[key] = dict(old, name=name, date=day, city="Москва",
                       source=SHOWS + f"ExhibitionResultListView?exhibitionId={show}",
                       checked=checked, participants=participants, results=results, protocols=protocols)
    return True


def _tasks(output, full, completed):
    tasks = []
    for show in PROTOCOL_SHOWS:
        try:
            breeds = _index(show)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            print(f"RKF {show}: {exc}", flush=True)
            continue
        event = output.get(f"rkfshow-{show}", {})
        protocols = event.get("protocols", {})
        for ident, (breed, count) in breeds.items():
            task = (show, ident, breed, count)
            if task in completed:
                continue
            saved = protocols.get(ident, {})
            timestamp = saved.get("checked", "") if saved.get("count") == count else ""
            timestamp = max(timestamp, event.get("retries", {}).get(ident, ""))
            tasks.append((timestamp, task))
    tasks.sort(key=lambda pair: (pair[0], pair[1][1] != "231"))
    return [task for _, task in (tasks if full else tasks[:8])]


def _save(path, value):
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")))
    temp.replace(path)


def _sync(output, checked, checkpoint=None):
    completed = set()
    if checkpoint and checkpoint.exists():
        with checkpoint.open("r+b") as stream:
            while line := stream.readline():
                if not line.endswith(b"\n"):
                    stream.truncate(stream.tell() - len(line))
                    break
                task, rows = json.loads(line)
                if _merge(output, task, rows, checked):
                    task[2] = _breed(task[2])
                    completed.add(tuple(task))
    tasks = _tasks(output, checkpoint is not None, completed)
    print(f"RKF: {len(tasks)} protocols pending", flush=True)
    with ThreadPoolExecutor(max_workers=3) as pool:
        for start in range(0, len(tasks), 12):
            batch = tasks[start:start + 12]
            for task, rows in zip(batch, pool.map(_fetch, batch)):
                if rows and _merge(output, task, rows, checked):
                    completed.add(task)
                    if checkpoint:
                        with checkpoint.open("a") as stream:
                            stream.write(json.dumps([task, rows], ensure_ascii=False) + "\n")
                else:
                    if rows:
                        print(f"RKF {task[0]}/{task[1]}: previous entries preserved", flush=True)
                    key = f"rkfshow-{task[0]}"
                    if key in output:
                        retries = dict(output[key].get("retries", {}))
                        retries[task[1]] = checked
                        output[key] = dict(output[key], retries=retries)
            if checkpoint:
                print(f"RKF: {len(completed)} protocols saved", flush=True)


def collect(previous: dict) -> dict:
    output = previous.copy()
    now = datetime.now(timezone.utc)
    checked = now.isoformat(timespec="seconds")
    try:
        _calendar(output, now, checked)
        # Recheck one additional quarter per run without fetching the entire year every six hours.
        quarter = 1 + (now.date().toordinal() * 4 + now.hour // 6) % 3
        _calendar(output, now + timedelta(days=quarter * 90), checked, assignments_only=True)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    _sync(output, checked)
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Import published RKF breed protocols")
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--checkpoint", type=Path, required=True)
    args = parser.parse_args()
    if args.snapshot.resolve() == args.checkpoint.resolve():
        parser.error("Use separate snapshot and checkpoint paths")
    report = json.loads(args.snapshot.read_text())
    checked = datetime.now(timezone.utc).isoformat(timespec="seconds")
    _sync(report.setdefault("rkf", {}), checked, args.checkpoint)
    _save(args.snapshot, report)

"""Public Zooportal listings. Keep cached rows when a page is unavailable."""

from datetime import datetime, timezone
import logging
import re
import time
import zoo_export
from urllib.request import urlopen


# Event metadata checked in the public search index on 2026-12-26.
ARCHIVE = {
    "17956217": ("Кубок Бранда 2026", "2026-12-06", "Пермь"),
    "17904737": ("Невский победитель-1", "2026-12-12", "Санкт-Петербург, п. Шушары"),
    "18027769": ("Снежная карусель — 2026", "2026-12-13", "Москва"),
}
SHOW = re.compile(r"https://zooportal\.pro/show/(\d+)/?")
TABS = {"schedule": "shedule", "participants": "catalog", "results": "results"}
HEADERS = {
    "time": ("время", "начало"),
    "ring": ("ринг", "№ ринга"),
    "breed": ("порода",),
    "judge": ("судья", "эксперт"),
    "name": ("кличка", "кличка собаки"),
    "number": ("№", "номер", "№ по каталогу", "номер по каталогу"),
    "grade": ("оценка",),
    "titles": ("титулы", "титул"),
}


def _rings(page, show_id):
    rows = []
    for block in page.select(".b1t-spoiler"):
        header = block.select_one(".view-row")
        ring = re.search(r"РИНГ\s*(\d+)", header.get_text(" ", strip=True), re.I) if header else None
        if not ring:
            continue
        active = False
        start = judge = ""
        for row in block.select(".view-row"):
            link = row.select_one(".event a[href]")
            if link:
                active = link["href"].rstrip("/").endswith("/show/" + show_id)
                start = judge = ""
            if not active:
                continue
            clock = row.select_one(".time")
            expert = row.select_one(".expert.visible-xs")
            breed = row.select_one(".exb")
            if clock and clock.get_text(strip=True):
                start = clock.get_text(strip=True)
            if expert:
                judge = expert.get_text(" ", strip=True)
            if breed and re.fullmatch(r"\d{1,2}:\d{2}", start):
                rows.append(dict(ring=ring[1], time=start, judge=judge, breed=breed.get_text(" ", strip=True)))
    return rows


def _rows(page, section):
    fields = {
        "schedule": ("time", "ring", "breed", "judge"),
        "participants": ("name", "breed", "number"),
        "results": ("name", "breed", "number", "grade", "titles"),
    }[section]
    output = []
    for table in page.find_all("table"):
        columns = {}
        for row in table.find_all("tr"):
            cells = [cell.get_text(" ", strip=True)
                     for cell in row.find_all(["th", "td"], recursive=False)]
            headings = {field: index for index, value in enumerate(cells)
                        for field in fields if value.casefold() in HEADERS[field]}
            if all(field in headings for field in fields):
                columns = headings
                continue
            if not columns or len(cells) <= max(columns.values()):
                continue
            item = {field: cells[index] for field, index in columns.items()}
            if section == "schedule":
                if not re.fullmatch(r"\d{1,2}:\d{2}", item["time"]) or not item["breed"]:
                    continue
            elif not item["number"].isdigit() or not item["name"] or not item["breed"]:
                continue
            if section == "results":
                item["titles"] = [part.strip() for part in re.split(r"[,;]", item["titles"])
                                  if part.strip()]
                if not item["grade"] and not item["titles"]:
                    continue
            output.append(item)
    return output


def collect(bookings: dict, previous: dict) -> dict:
    data = dict(previous)
    shows = {}
    for key, url in bookings.items():
        match = SHOW.fullmatch(url)
        if match and str(key).isdigit():
            shows[match[1]] = str(key)
    for show_id, (name, date, city) in ARCHIVE.items():
        if show_id in shows:
            continue
        key = f"zoo-{show_id}"
        shows[show_id] = key
        data.setdefault(key, dict(name=name, date=date, city=city, schedule=[],
                                  participants=[], results=[], checked="2026-12-26",
                                  source=f"https://zooportal.pro/show/{show_id}/"))

    export = zoo_export.collect(shows, data)
    if export is not None:
        return export

    from bs4 import BeautifulSoup
    for show_id, key in shows.items():
        source = f"https://zooportal.pro/show/{show_id}/"
        for section, tab in [*TABS.items(), ("participants", "ecatalog")]:
            if tab == "ecatalog" and data.get(key, {}).get("participants"):
                continue
            url = f"https://zooportal.pro/show/{tab}/{show_id}/"
            try:
                with urlopen(url, timeout=12) as response:
                    html = response.read(5000001)
                if len(html) > 5000000:
                    continue
                page = BeautifulSoup(html, "html.parser")
                if page.select_one('meta[name="robots"][content*="noarchive"]') and not page.title:
                    logging.warning("Zooportal returned a verification page. Keeping cached data.")
                    return data
                rows = _rows(page, section)
                if section == "schedule" and not rows:
                    rows = _rings(page, show_id)
            except OSError as error:
                logging.warning("Zooportal unavailable: %s", error)
                return data
            if rows:
                entry = dict(schedule=[], participants=[], results=[])
                entry.update(data.get(key, {}))
                if len(rows) < len(entry.get(section, [])):
                    continue
                checked = datetime.now(timezone.utc).isoformat(timespec="seconds")
                dates = dict(entry.get("sectionDates", {}))
                dates[section] = checked
                entry.update({section: rows, "source": source, "checked": checked, "sectionDates": dates})
                if section == "schedule":
                    entry.pop("partial", None)
                data[key] = entry
            time.sleep(1)
    return data

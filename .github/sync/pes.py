"""Public PesIQ announcements. The forum index exposes titles and region tags."""

import re
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from http.client import HTTPException
from urllib.request import Request, urlopen

BASE = "https://pesiq.ru/forum/"
MONTHS = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split()
DATE = re.compile(
    r"(?<!\d)(\d{1,2})(?:\s*[-–—]\s*\d{1,2})?"
    r"(?:[./](\d{1,2})[./](20\d{2}|\d{2})\b"
    r"|\s*(" + "|".join(MONTHS) + r")(?:\s+(20\d{2}|\d{2})(?!\d))?)",
    re.I,
)


def _dates(title, today):
    for match in DATE.finditer(title):
        day, month, year, word, short_year = match.groups()
        month = int(month) if month else MONTHS.index(word.lower()) + 1
        year = year or short_year
        if year:
            year = int(year) + (2000 if len(year) == 2 else 0)
        else:
            # Yearless announcements near New Year belong to the nearest season.
            year = today.year + (today.month - month > 6) - (month - today.month > 6)
        try:
            yield date(year, month, int(day)).isoformat()
        except ValueError:
            continue


class _Index(HTMLParser):
    def __init__(self):
        super().__init__()
        self.topics = {}
        self.region = ""
        self.field = None
        self.parts = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "tr":
            self.region = ""
        if tag == "span" and attrs.get("class") == "prfx":
            self.field = "region"
        elif tag == "a" and re.fullmatch(r"thread_title_\d+", attrs.get("id", "")):
            self.field = attrs["id"].split("_")[-1]
        else:
            return
        self.parts = []

    def handle_data(self, data):
        if self.field:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if not self.field or tag != ("span" if self.field == "region" else "a"):
            return
        value = " ".join("".join(self.parts).split())
        if self.field == "region":
            self.region = value
        elif value:
            self.topics[self.field] = (value, self.region)
        self.field = None


def _index(page):
    url = BASE + "forumdisplay.php?f=7"
    if page > 1:
        url += f"&page={page}"
    with urlopen(Request(url, headers={"User-Agent": "RINGO/1.0"}), timeout=12) as response:
        if response.status != 200 or response.geturl() != url:
            raise ValueError("Unexpected PesIQ response")
        today = parsedate_to_datetime(response.headers["Date"]).date()
        html = response.read(2_000_000).decode("cp1251", errors="replace")
    if f"Стр. {page} из " not in html or "</html>" not in html.lower():
        raise ValueError("Incomplete PesIQ index")
    index = _Index()
    index.feed(html)
    index.close()
    return index.topics, today


def collect(previous: list) -> list[dict]:
    events = {(item["url"], item["date"]): item for item in previous}
    checked = datetime.now(timezone.utc).isoformat(timespec="seconds")
    seen = set()
    # The first page includes pinned announcements and the latest discussions.
    for page in (1, 2):
        try:
            topics, today = _index(page)
        except (OSError, ValueError, KeyError, HTTPException):
            break
        for number, (title, region) in topics.items():
            if number in seen:
                continue
            seen.add(number)
            url = BASE + "showthread.php?t=" + number
            for day in _dates(title, today):
                key = (url, day)
                old = events.get(key, {})
                city = region
                if region == "Моск. область":
                    location = re.search(r"\b(Бронницы|Сергиев Посад)\b", title)
                    if location:
                        city = location.group()
                elif not region and re.search(r"\bМосква\b", title):
                    city = "Москва"
                events[key] = {
                    "title": title, "date": day, "url": url, "checked": checked,
                    "city": city or old.get("city", ""),
                    "schedule": old.get("schedule", []),
                    "participants": old.get("participants", []),
                    "results": old.get("results", []),
                }
    return list(events.values())

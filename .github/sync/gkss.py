"""Public catalogues and results from the Saint Petersburg dog club."""
import logging
import re
import subprocess
from collections import Counter
from time import sleep

from bs4 import BeautifulSoup

if __package__:
    from .zoo_export import merge
else:
    from zoo_export import merge

SHOWS = {"17904737": ("2026-12-12", 1), "17904754": ("2026-12-13", 2)}


class _Unavailable(Exception):
    """Stop the entire run when the club asks clients to slow down."""


def _pages(show_id, section, cache):
    base = f"https://gkss.kinolog.org/show/{section}/{show_id}/"

    def fetch(page):
        url = base if page == 1 else f"{base}?PAGEN_1={page}"
        if url not in cache:
            sleep(1)
            response = subprocess.check_output(["curl", "-sS", "--max-time", "25",
                                                "--write-out", "%{http_code}", url])
            status = response[-3:]
            if status in (b"429", b"503"):
                raise _Unavailable(f"HTTP {status.decode()}")
            if status != b"200":
                raise ValueError(f"HTTP {status.decode()}")
            cache[url] = response[:-3]
        body = cache[url]
        soup = BeautifulSoup(body, "html.parser")
        current = soup.select_one("li.active_item")
        end = soup.find("a", string="Конец")
        if not current or current.get_text(strip=True) != str(page):
            raise ValueError(f"Missing page {page}")
        count = int(end["href"].split("PAGEN_1=")[1]) if end else page
        if not page <= count <= 100:
            raise ValueError("Invalid page count")
        return count, soup

    total, first = fetch(1)
    yield first
    for page in range(2, total + 1):
        count, soup = fetch(page)
        if count != total:
            raise ValueError("Changed page count")
        yield soup


def _text(node):
    return " ".join(node.get_text(" ", strip=True).split())


def _schedule(soup):
    rows = []
    counts = Counter()
    for ring in soup.select("td.ring"):
        number = _text(ring).split()[1]
        judge = _text(ring.find_next("td"))
        for tr in ring.find_parent("tr").find_next_siblings("tr"):
            if tr.select_one("td.ring"):
                break
            time = tr.select_one("td.time")
            if not time:
                continue
            cell = time.find_next_sibling("td")
            for br in cell.select("br"):
                br.replace_with("\n")
            for line in cell.get_text().splitlines():
                line = " ".join(line.split())
                if not line or line == "ОБЕД":
                    continue
                match = re.match(r"(.+?) / .+? \((\d+)\)", line)
                row_judge = judge
                if match:
                    breed = match[1]
                    counts[breed.casefold()] += int(match[2])
                elif line.startswith("КОНКУРС"):
                    breed = line.split(".")[0]
                    row_judge = line.partition("СУДЬЯ:")[2].strip()
                else:
                    raise ValueError(f"Unexpected schedule at ring {number}")
                rows.append(dict(time=_text(time), ring=number, judge=row_judge, breed=breed))
    return rows, counts


def _catalogue(show_id, cache, event):
    dogs = {}
    counts = Counter()
    schedule = []
    scheduled = Counter()
    for soup in _pages(show_id, "ecatalog", cache):
        if soup.select_one("td.ring"):
            rows, totals = _schedule(soup)
            schedule.extend(rows)
            scheduled.update(totals)
        for tr in soup.select("tr:has(td.range-cell)"):
            breed = tr.select_one("td.breed-cell .text-ru")
            if breed:
                counts[_text(breed).casefold()] += int(_text(tr.select_one("td.quantity-cell")))
        for tr in soup.select("tr:has(td.request-cell)"):
            number = _text(tr.select_one("td.number-cell")).lstrip("0")
            breed = _text(tr.find_previous("span", class_="breed")).split(" / ")[0]
            name = _text(tr.select_one("td.request-cell .name"))
            if number in dogs:
                raise ValueError("Duplicate catalogue number")
            dogs[number] = dict(number=number, name=name, breed=breed)
    if counts and scheduled == counts:
        event["schedule"] = schedule
    actual = Counter(row["breed"].casefold() for row in dogs.values())
    if counts and actual == counts:
        event["participants"] = list(dogs.values())
    else:
        logging.warning("Incomplete catalogue: %s/%s", sum(actual.values()), sum(counts.values()))


def _results(show_id, dogs, cache):
    rows = []
    seen = set()
    for soup in _pages(show_id, "results", cache):
        for tr in soup.select("tr.action-container"):
            number = _text(tr.td).lstrip("0")
            if number in seen or number not in dogs:
                raise ValueError(f"Unexpected result number {number}")
            seen.add(number)
            grade = _text(tr.select_one(".result-assessment"))
            titles = [item.strip() for item in _text(tr.select_one(".result-titles")).split(",") if item.strip() not in ("", "~")]
            if grade or titles:
                rows.append(dict(dogs[number], grade=grade, titles=titles))
    if seen != dogs.keys():
        raise ValueError("Incomplete results")
    return rows


def collect(previous: dict, *, cache=None, checkpoint=None) -> dict:
    data = dict(previous)
    if cache is None:
        cache = {}
    for show_id, (day, edition) in SHOWS.items():
        key = "zoo-" + show_id
        event = dict(id=show_id, name=f"Невский победитель-{edition}", city="Санкт-Петербург",
                     date=day)
        stop = False
        try:
            _catalogue(show_id, cache, event)
        except _Unavailable as error:
            logging.warning("GKSS %s: %s. Stopping requests.", show_id, error)
            stop = True
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError, IndexError) as error:
            logging.warning("GKSS %s catalogue: %s", show_id, error)
        for section in ("schedule", "participants"):
            if len(event.get(section, [])) < len(data.get(key, {}).get(section, [])):
                event.pop(section, None)
        data = merge({}, data, [event])
        if checkpoint:
            checkpoint(data)
        if stop:
            break
        dogs = {row["number"]: row for row in data.get(key, {}).get("participants", [])}
        if not dogs:
            continue
        try:
            results = _results(show_id, dogs, cache)
            if len(results) >= len(data[key].get("results", [])):
                data = merge({}, data, [dict(id=show_id, name=event["name"], city=event["city"],
                                            date=day, results=results)])
                if checkpoint:
                    checkpoint(data)
        except _Unavailable as error:
            logging.warning("GKSS %s: %s. Stopping requests.", show_id, error)
            break
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError, IndexError) as error:
            logging.warning("GKSS %s results: %s", show_id, error)
    return data

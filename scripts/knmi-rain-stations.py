# /// script
# requires-python = ">=3.11"
# dependencies = ["netCDF4"]
# ///
"""
Dev-only generator for src/sources/knmi/rain-stations.json: KNMI's rain-gauge stations (neerslagstations) with position.

Why it exists: the monv/reeksen script service gives station numbers and names, no coordinates. KNMI does publish them
indirectly: every file of its gridded daily rain dataset (Rd1 v5, CC BY 4.0, KNMI Data Platform) has a `stations`
layer with the station number in the 1 km cell the gauge stands in. So a position is a cell centre, at most about
0.7 km off, which is enough to pick the nearest station. The grids start in 1951 and leave out about a hundred
closed stations: those, and the ones closed before 1951, have no position (lat and lon null). Every open one has.

Python because the grids are NetCDF. Names and periods come from KNMI's station page and the script service's header.
The Data Platform needs a key: set KNMI_API_KEY, or the script uses the anonymous key KNMI publishes for unregistered
use (shared, so often 429: it waits and retries; 5 to 40 minutes in all). No key is written anywhere.

Run: uv run scripts/knmi-rain-stations.py [cache-dir]     (from the repository root; the cache dir keeps the grids)
Refresh: when the live test `rain stations: ...` reports a station that is not in the seed, and at least once a year.
"""

import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import date, timedelta
from html import unescape
from pathlib import Path

import netCDF4
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "src/sources/knmi/rain-stations.json"
AGENT = "station-seed-script/1.0"
PAGE = "https://www.knmi.nl/nederland-nu/klimatologie/monv/reeksen"
SERVICE = "https://www.daggegevens.knmi.nl/klimatologie/monv/reeksen"
KEY_PAGE = "https://developer.dataplatform.knmi.nl/open-data-api"
FILES = "https://api.dataplatform.knmi.nl/open-data/v1/datasets/Rd1/versions/5/files"
PROVINCES = "https://cartomap.github.io/nl/wgs84/provincie_2027.geojson"
FIRST_GRID = date(1951, 1, 2)


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def get(url: str, headers: dict[str, str] | None = None, tries: int = 40) -> bytes:
    for attempt in range(1, tries + 1):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": AGENT, **(headers or {})}), timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == tries:
                raise
            time.sleep(45)
    raise RuntimeError("unreachable")


def strip(html: str) -> str:
    return re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", " ", html))).strip()


def day(s: str) -> date:
    return date(int(s[:4]), int(s[4:6]), int(s[6:8]))


def periods() -> dict[int, tuple[date, date]]:
    """Station number -> first and last day, from the tables of KNMI's station page."""
    out: dict[int, tuple[date, date]] = {}
    for tr in re.findall(r"(?s)<tr[^>]*>(.*?)</tr>", get(PAGE).decode()):
        cells = [strip(c) for c in re.findall(r"(?s)<td[^>]*>(.*?)</td>", tr)]
        m = re.fullmatch(r"(\d{8}) t/m (\d{8})", cells[2]) if len(cells) == 3 else None
        if m:
            out[int(cells[1])] = (day(m[1]), day(m[2]))
    return out


def names() -> dict[int, str]:
    """The stations the script service answers for (its header): the page lists a few it refuses."""
    text = get(f"{SERVICE}?stns=ALL&vars=RD&start=20240701&end=20240701").decode()
    return {int(m[1]): m[2].strip() for m in re.finditer(r"(?m)^# +(\d+) +(\S.*)$", text)}


def last_values(codes: list[int], newest: date) -> dict[int, date | None]:
    """
    The page gives every station it calls open the same last day, also ones that stopped (542 has nothing
    after 2026-08-10): for each without a row in the last 60 days, the last day the service really has a value for, or
    None when it has no value at all (437).
    """
    since = f"{newest - timedelta(days=60):%Y%m%d}"
    recent = get(f"{SERVICE}?stns=ALL&vars=RD&start={since}&end={newest:%Y%m%d}").decode()
    seen = {int(m[1]) for m in re.finditer(r"(?m)^ *(\d+),\d{8}, *\d+", recent)}
    out: dict[int, date | None] = {}
    for c in codes:
        if c in seen:
            continue
        time.sleep(1)
        rows = get(f"{SERVICE}?stns={c}&vars=RD&start=18500101&end={newest:%Y%m%d}").decode()
        found = re.findall(r"(?m)^ *\d+,(\d{8}), *\d+", rows)
        out[c] = day(found[-1]) if found else None
    return out


def grid_days(spans: list[tuple[date, date]]) -> list[date]:
    """Fewest days that hit every span (greedy, by end), so each station is on at least one grid."""
    out: list[date] = []
    for van, tot in sorted(spans, key=lambda s: s[1]):
        if not out or out[-1] < van:
            out.append(tot)
    return out


def api_key() -> str:
    if os.environ.get("KNMI_API_KEY"):
        return os.environ["KNMI_API_KEY"]
    text = strip(get(KEY_PAGE).decode())
    m = re.search(r"following key is available.*?([A-Za-z0-9._=-]{40,})", text)
    if not m:
        raise SystemExit("no anonymous key on the page: set KNMI_API_KEY")
    return m[1]


def grid(d: date, key: str, cache: Path) -> Path:
    """The grid of the 24 hours that end on day d at 08 UTC."""
    file = cache / f"rd1-{d:%Y%m%d}.nc"
    if file.exists():
        return file
    auth = {"Authorization": key}
    prefix = f"INTER_OPER_R___RD1_____L3__{d - timedelta(days=1):%Y%m%d}"
    listed = json.loads(get(f"{FILES}?maxKeys=1&startAfterFilename={prefix}", auth))["files"]
    if not listed or not listed[0]["filename"].startswith(prefix):
        raise SystemExit(f"no Rd1 grid for {d}: {listed}")
    url = json.loads(get(f"{FILES}/{listed[0]['filename']}/url", auth))["temporaryDownloadUrl"]
    file.write_bytes(get(url))
    return file


def cells(file: Path) -> dict[int, tuple[float, float]]:
    d = netCDF4.Dataset(file)
    layer = np.ma.filled(d["stations"][0], 0)
    lat, lon = d["lat"][:], d["lon"][:]
    return {int(layer[y, x]): (round(float(lat[y, x]), 3), round(float(lon[y, x]), 3)) for y, x in zip(*np.nonzero(layer))}


def in_ring(lon: float, lat: float, ring: list) -> bool:
    inside = False
    for (xi, yi), (xj, yj) in zip(ring, ring[-1:] + ring[:-1]):
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
            inside = not inside
    return inside


def ring_distance(lon: float, lat: float, ring: list) -> float:
    return min(math.hypot((x - lon) * 0.61, y - lat) for x, y in ring)


def province(lat: float, lon: float, shapes: list[tuple[str, list]]) -> str:
    """The province that holds the point; a coastal cell just outside every (simplified) border takes the nearest."""
    for name, rings in shapes:
        if any(in_ring(lon, lat, r) for r in rings):
            return name
    return min(shapes, key=lambda s: min(ring_distance(lon, lat, r) for r in s[1]))[0]


def province_shapes() -> list[tuple[str, list]]:
    out = []
    for f in json.loads(get(PROVINCES))["features"]:
        g = f["geometry"]
        polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        name = f["properties"]["statnaam"]
        out.append(("Friesland" if name.startswith("Frysl") else name, [p[0] for p in polys]))
    return out


def main() -> None:
    cache = Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp())
    cache.mkdir(parents=True, exist_ok=True)
    span, name = periods(), names()
    unknown = sorted(set(name) - set(span))
    if unknown:
        raise SystemExit(f"stations without a period on {PAGE}: {unknown}")
    newest = max(tot for _, tot in span.values())
    stopped = last_values([c for c in name if span[c][1] == newest], newest)
    log(f"open on the page, no recent data: {({c: str(d) for c, d in stopped.items()})}")
    empty = sorted(c for c, d in stopped.items() if d is None)
    for c in empty:
        del name[c]
    days = grid_days([(max(van, FIRST_GRID), tot) for c, (van, tot) in span.items() if c in name and tot >= FIRST_GRID])
    log(f"{len(name)} stations, {len(days)} grids: {', '.join(map(str, days))}")
    key = api_key()
    at: dict[int, tuple[float, float]] = {}
    # oldest first, so the newest grid that has a station decides its position
    for d in days:
        found = cells(grid(d, key, cache))
        at.update(found)
        log(f"{d}: {len(found)} stations on the grid, {len(at)} in all")
    shapes = province_shapes()
    rows = []
    for c in sorted(name):
        van, tot = span[c]
        end = stopped.get(c, None if tot == newest else tot)
        lat, lon = at.get(c, (None, None))
        prov = None if lat is None or lon is None else province(lat, lon, shapes)
        rows.append([c, name[c], lat, lon, prov, van.isoformat(), end and end.isoformat()])
    lost = [r[0] for r in rows if r[2] is None and (r[6] is None or r[6] >= FIRST_GRID.isoformat())]
    log(f"{sum(r[2] is not None for r in rows)} with a position; without one although open after 1950: {lost}")
    head = {"checked": date.today().isoformat(), "empty": empty, "columns": ["code", "naam", "lat", "lon", "provincie", "van", "tot"]}
    body = ",\n".join("    " + json.dumps(r, ensure_ascii=False) for r in rows)
    OUT.write_text(json.dumps(head, ensure_ascii=False)[:-1] + ',\n  "stations": [\n' + body + "\n  ]\n}\n")
    log(f"wrote {OUT}")


main()

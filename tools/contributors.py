#!/usr/bin/env python3
"""Generate contributor charts and pages from registry/leaderboards.json.

Each board has a cumulative 30-day SVG. The interactive HTML page lets readers
choose a time window, and docs/contributors.md lists the entries for each person.
Use --write to regenerate these files or --check to verify the committed snapshot.
"""
from __future__ import annotations

import argparse
import datetime
import json
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RECORD = ROOT / "registry" / "leaderboards.json"
DETAILS = ROOT / "docs" / "contributors.md"
# Embed cached avatars so charts render offline.
AVATARS = ROOT / ".github" / "assets" / "avatars"
FIGURES = {board: ROOT / ".github" / "assets" / f"contributors-{board}.svg"
           for board in ("harness", "method", "benchmark")}
PAGE = ROOT / "docs" / "contributors.html"

SITE = "https://zjunlp.github.io/HarnessGrad/contributors.html"
LIVE = "https://zjunlp.github.io/HarnessGrad/contributors.html"

BOARDS = ("harness", "method", "benchmark")
KIND_COLOURS = {
    "benchmark": "#2f6f8f",
    "method": "#8a5a9e",
    "harness": "#5c8a57",
    "platform": "#b08930",
    "result": "#a04a6b",
}
KIND_ORDER = ("harness", "method", "benchmark", "platform", "result")
#: One colour per person when a board has more than one line; a single line uses the board's
#: own colour, so "benchmarks" reads blue everywhere it appears.
PALETTE = ("#2f6f8f", "#c2603a", "#5c8a57", "#8a5a9e", "#b08930", "#a04a6b")


# ------------------------------------------------------------------ the record ---

def declared_benchmarks() -> list[str]:
    return sorted(path.stem for path in (ROOT / "data" / "datasets").glob("*.py")
                  if path.stem != "__init__")


def record() -> dict:
    return json.loads(RECORD.read_text(encoding="utf-8"))


def entries(record: dict) -> list[dict]:
    """Every credited entry, with its kind attached."""
    out = []
    for board in BOARDS:
        for entry in record["boards"][board]:
            out.append({**entry, "kind": board})
    for entry in record.get("platform") or []:
        out.append({**entry, "kind": "platform"})
    for entry in (record.get("results") or {}).get("entries") or []:
        out.append({"name": f"{entry['benchmark']}·{entry['metric']}", "kind": "result",
                    "contributor": entry["contributor"], "since": entry.get("since", ""),
                    "note": f"{entry.get('method', '?')} on {entry.get('harness', '?')}"})
    return out


def problems(record: dict) -> list[str]:
    found: list[str] = []
    people = {person["handle"] for person in record.get("people") or []}
    if not people:
        found.append("no people are listed")
    credited = {entry["contributor"] for entry in entries(record)}
    for handle in sorted(credited - people):
        found.append(f"a credit names @{handle}, who is not in `people`")
    for handle in sorted(people - credited):
        found.append(f"@{handle} is listed with no credit")

    for board in BOARDS:
        listed = {entry["name"] for entry in record["boards"][board]}
        if board == "benchmark":
            missing = sorted(set(declared_benchmarks()) - listed)
            if missing:
                found.append(f"benchmark: declared but not credited: {missing}")
            extra = sorted(listed - set(declared_benchmarks()))
            if extra:
                found.append(f"benchmark: credited but not declared: {extra}")
    for entry in record.get("platform") or []:
        path = ROOT / entry["path"]
        if not path.exists():
            found.append(f"platform/{entry.get('name')}: path does not exist: {entry['path']}")
    try:
        datetime.date.fromisoformat(record.get("updated", ""))
    except (TypeError, ValueError):
        found.append("invalid updated date")
    for entry in entries(record):
        try:
            value = entry.get("since", "")
            if len(value) != 10 or datetime.date.fromisoformat(value).isoformat() != value:
                raise ValueError
        except (TypeError, ValueError):
            found.append(f"{entry['kind']}/{entry.get('name')}: invalid since date")
    for person in record.get("people") or []:
        if not person.get("handle") or not person.get("name"):
            found.append("a person has no handle or no name")
    return found


# ------------------------------------------------------------------ rendering ---

def months(items: list[dict]) -> list[str]:
    values = sorted({entry["since"][:7] for entry in items if entry.get("since")})
    if not values:
        return []
    first, last = values[0], values[-1]
    year, month = (int(part) for part in first.split("-"))
    out = []
    while True:
        current = f"{year:04d}-{month:02d}"
        out.append(current)
        if current == last:
            break
        month += 1
        if month == 13:
            year, month = year + 1, 1
    return out


def totals(items: list[dict]) -> list[tuple[str, int]]:
    counts = Counter(entry["contributor"] for entry in items)
    return sorted(counts.items(), key=lambda item: (-item[1], item[0].lower()))


def _kind_counts(items: list[dict]) -> Counter:
    return Counter(entry["kind"] for entry in items)


WINDOW_DAYS = 30


def _window(record: dict, as_of: str | None = None) -> list[str]:
    """Thirty inclusive days ending at as_of, or the record date if unspecified.

    Fixed rather than data-driven: a chart whose axis ends where the data ends cannot show a
    quiet week, and a reader comparing two months needs the same window in both. Entries dated
    before the window are included in the first day's cumulative value.
    """
    end = datetime.date.fromisoformat(as_of or record["updated"])
    start = end - datetime.timedelta(days=WINDOW_DAYS - 1)
    return [(start + datetime.timedelta(days=offset)).isoformat()
            for offset in range(WINDOW_DAYS)]


def cumulative_series(items: list[dict], days: list[str]) -> dict[str, list[int]]:
    """Cumulative credits as of each day, including credits before the window."""
    if not days:
        return {}
    eligible = [entry for entry in items if entry['since'][:10] <= days[-1]]
    result = {}
    for handle, _ in totals(eligible):
        dates = Counter(entry['since'][:10] for entry in eligible if entry['contributor'] == handle)
        running = sum(count for date, count in dates.items() if date < days[0])
        points = []
        for date in days:
            running += dates[date]
            points.append(running)
        result[handle] = points
    return result


def avatar_data_uri(handle: str) -> str | None:
    """The cached avatar as a data URI, or None when this person has no cached image."""
    for suffix in (".png", ".jpg", ".jpeg"):
        path = AVATARS / f"{handle}{suffix}"
        if path.is_file():
            import base64
            kind = "jpeg" if suffix in (".jpg", ".jpeg") else "png"
            return f"data:image/{kind};base64," + base64.b64encode(path.read_bytes()).decode()
    return None


def _avatar(handle: str, cx: float, cy: float, radius: float, colour: str) -> str:
    """A round avatar, with the initial underneath as the fallback.

    The image is a data URI from the cache (see `AVATARS` for why not a URL). The circle and
    the initial are drawn first and stay visible if this person has no cached image, so a
    missing avatar degrades to a letter rather than to a hole.
    """
    size = radius * 2
    base = (f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{radius:.1f}" fill="{colour}" '
            f'opacity="0.18"/>'
            f'<text x="{cx:.1f}" y="{cy + radius * 0.4:.1f}" font-size="{radius:.1f}" '
            f'text-anchor="middle" fill="{colour}">{handle[:1].upper()}</text>')
    uri = avatar_data_uri(handle)
    if uri is None:
        return f"<g>{base}</g>"
    return (f'<g>{base}<image href="{uri}" x="{cx - radius:.1f}" y="{cy - radius:.1f}" '
            f'width="{size:.1f}" height="{size:.1f}" '
            f'clip-path="circle({radius:.1f}px at {radius:.1f}px {radius:.1f}px)"/></g>')


#: Two label rows closer than this overlap once the avatar and the handle are drawn.
LABEL_GAP = 30.0


def _label_layout(rows: list[tuple[str, float, int, str]],
                  top: float, bottom: float) -> list[tuple[str, float, float, int, str]]:
    """Place right-hand labels without overlap, keeping each tied to its curve's end.

    `rows` is (handle, end-of-curve y, total, colour); the result is (handle, point y, label y,
    total, colour), top to bottom. A label is pushed down until it clears the previous one, and
    the whole stack is shifted back inside `[top, bottom]` afterwards, so a crowded panel stays
    legible instead of spilling into the footnote. The leader line drawn from a point to its
    label is what keeps a moved label honest.
    """
    ordered = sorted(rows, key=lambda row: row[1])
    placed: list[list] = []
    previous = float("-inf")
    for handle, point_y, total, colour in ordered:
        label_y = max(point_y, previous + LABEL_GAP)
        placed.append([handle, point_y, label_y, total, colour])
        previous = label_y
    overflow = placed[-1][2] - bottom
    if overflow > 0:
        for row in placed:
            row[2] -= overflow
    if placed[0][2] < top:
        delta = top - placed[0][2]
        for row in placed:
            row[2] += delta
    return [tuple(row) for row in placed]


def render_svg(record: dict, board: str, as_of: str | None = None) -> str:
    """One board as a growth curve: cumulative entries per contributor over time.

    A calendar says *when* something landed but reading growth out of it means counting
    squares. A cumulative line says growth directly — the shape a star-history chart has —
    and a flat segment is a true statement ("nobody added to this board for a week").
    """
    items = [entry for entry in entries(record) if entry["kind"] == board]
    days = _window(record, as_of)
    items = [entry for entry in items if entry['since'][:10] <= days[-1]]
    series = cumulative_series(items, days)
    people = list(series)
    if not people:
        return (f'<svg xmlns="http://www.w3.org/2000/svg" data-as-of="{days[-1]}" width="640" height="120">'
                f'<text x="16" y="40" font-size="12" fill="#6e7781">No entries as of {days[-1]}.</text></svg>')
    colour = KIND_COLOURS[board]
    title = {"harness": "Harnesses", "method": "RSI methods", "benchmark": "Benchmarks"}[board]
    total = max(points[-1] for points in series.values()) or 1

    left, top, right, bottom = 52, 58, 132, 46
    width, height = 900, 300
    plot_w, plot_h = width - left - right, height - top - bottom
    def x_of(index: int) -> float:
        return left + plot_w * (index / max(len(days) - 1, 1))
    def y_of(value: int) -> float:
        return top + plot_h * (1 - value / total)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" data-as-of="{days[-1]}" width="{width}" height="{height}" '
             f'viewBox="0 0 {width} {height}" font-family="-apple-system,Segoe UI,Helvetica,'
             f'Arial,sans-serif" role="img" aria-label="{title} growth">',
             f'<rect width="{width}" height="{height}" fill="#ffffff"/>',
             f'<text x="16" y="28" font-size="13" font-weight="600" fill="#1f2328">{title} '
             f'— cumulative contributions</text>',
             f'<text x="16" y="44" font-size="11" fill="#6e7781">{len(items)} entries; steps are '
             f'days, so a flat segment means nothing landed</text>']
    # grid + y labels at 0, half, max
    for value in (0, total // 2, total):
        y = y_of(value)
        parts.append(f'<line x1="{left}" y1="{y:.1f}" x2="{left + plot_w}" y2="{y:.1f}" '
                     f'stroke="#e6e8eb" stroke-width="1"/>')
        parts.append(f'<text x="{left - 8}" y="{y + 4:.1f}" font-size="10" fill="#6e7781" '
                     f'text-anchor="end">{value}</text>')
    for index, day in enumerate(days):
        if day[8:10] != "01":
            continue
        parts.append(f'<text x="{x_of(index):.1f}" y="{top + plot_h + 18}" font-size="10" '
                     f'fill="#6e7781" text-anchor="middle">{day[:7]}</text>')
    # Rows are drawn first, then the right-hand labels, because two contributors whose curves
    # end close together would otherwise print on top of each other: 9 and 8 entries are two
    # pixels apart on a 300 px panel, and "crepuscular-drizzle" is wider than that.
    label_rows: list[tuple[str, float, int, str]] = []
    for rank, handle in enumerate(people):
        values = series[handle]
        points = " ".join(f"{x_of(i):.1f},{y_of(v):.1f}" for i, v in enumerate(values))
        shade = colour if len(people) == 1 else PALETTE[rank % len(PALETTE)]
        parts.append(f'<polyline points="{points}" fill="none" stroke="{shade}" '
                     f'stroke-width="2" stroke-linejoin="round"/>')
        for index, value in enumerate(values):
            if index and value == values[index - 1]:
                continue
            if not value:
                continue
            parts.append(f'<g><title>{days[index]} · @{handle} · cumulative {value} of '
                         f'{len(items)}</title><circle cx="{x_of(index):.1f}" '
                         f'cy="{y_of(value):.1f}" r="3" fill="{shade}"/></g>')
        label_rows.append((handle, y_of(values[-1]), values[-1], shade))
    # Labels are laid out top to bottom with a minimum gap; a label that had to move keeps a
    # leader line back to its curve's end, so the association is never guessed.
    placed = _label_layout(label_rows, top + 10, height - 44)
    label_x = left + plot_w + 14
    for handle, point_y, label_y, total, shade in placed:
        parts.append(f'<line x1="{left + plot_w + 2}" y1="{point_y:.1f}" '
                     f'x2="{label_x + 2}" y2="{label_y:.1f}" stroke="{shade}" '
                     f'stroke-width="1" opacity="0.5"/>')
        parts.append(_avatar(handle, label_x + 8, label_y - 3, 8, shade))
        parts.append(f'<text x="{label_x + 20}" y="{label_y + 4:.1f}" font-size="11" '
                     f'fill="#1f2328">{handle}</text>')
        parts.append(f'<text x="{label_x + 20}" y="{label_y + 17:.1f}" font-size="10" '
                     f'fill="#6e7781">{total} entries</text>')
    parts.append(f'<text x="16" y="{height - 8}" font-size="10" fill="#6e7781">'
                 f'30 days ending {days[-1]} (from {days[0]}); the date is when an entry was adopted into the '
                 f'record. The website has a draggable window.</text>')
    parts.append("</svg>")
    return "\n".join(parts)


def render_html(record: dict) -> str:
    """Embed the record and draw the selected date range in the browser."""
    payload = json.dumps({
        "people": [{"handle": person["handle"], "name": person.get("name", "")}
                   for person in record["people"]],
        "avatars": {person["handle"]: avatar_data_uri(person["handle"])
                    for person in record["people"]
                    if avatar_data_uri(person["handle"])},
        "updated": record.get("updated"),
        "entries": [{"name": entry["name"], "kind": entry["kind"],
                     "contributor": entry["contributor"], "since": entry["since"][:10],
                     "note": entry.get("note", "")} for entry in entries(record)],
    }, ensure_ascii=False)
    return """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HarnessGrad — contributions</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 28px 32px; font: 14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;
         background: Canvas; color: CanvasText; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.sub { margin: 0 0 18px; opacity: .7; font-size: 13px; }
  .bar { display: flex; gap: 18px; align-items: center; margin: 0 0 22px; flex-wrap: wrap; }
  .bar label { font-size: 13px; opacity: .8; }
  select, input[type=range] { font: inherit; }
  .panel { margin: 0 0 26px; }
  .panel h2 { font-size: 15px; margin: 0 0 6px; }
  .panel svg { width: 100%; height: auto; display: block; }
  .tip { position: fixed; pointer-events: none; background: Canvas; color: CanvasText;
         border: 1px solid rgba(128,128,128,.35); border-radius: 8px; padding: 8px 10px;
         font-size: 12px; box-shadow: 0 6px 20px rgba(0,0,0,.12); opacity: 0; transition: opacity .08s;
         max-width: 320px; z-index: 10; }
  .tip b { font-weight: 600; }
  .legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; opacity: .8; margin: 6px 0 0; }
  .legend span { display: inline-flex; gap: 6px; align-items: center; }
  .swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
</style></head><body>
<h1>HarnessGrad — who contributed what</h1>
<p class="sub" id="sub"></p>
<div class="bar">
  <label>Window
    <select id="win">
      <option value="30" selected>last 30 days</option>
      <option value="90">last 90 days</option>
      <option value="180">last 180 days</option>
      <option value="0">everything</option>
    </select>
  </label>
  <label>Ends at <input id="end" type="date"></label>
  <label>Board
    <select id="board">
      <option value="all">all three</option>
      <option value="harness">harnesses</option>
      <option value="method">RSI methods</option>
      <option value="benchmark">benchmarks</option>
    </select>
  </label>
</div>
<div id="panels"></div>
<div class="tip" id="tip"></div>
<script id="data" type="application/json">__DATA__</script>
<script>
const DATA = JSON.parse(document.getElementById('data').textContent);
const KINDS = [['harness','Harnesses','#5c8a57'],['method','RSI methods','#8a5a9e'],
               ['benchmark','Benchmarks','#2f6f8f']];
const person = Object.fromEntries(DATA.people.map(p => [p.handle, p]));
const tip = document.getElementById('tip');
document.getElementById('sub').textContent =
  DATA.entries.length + ' credited entries · record updated ' + DATA.updated +
  ' · hover a point for the entries it counted';

const day = s => new Date(s + 'T00:00:00Z');
const iso = d => d.toISOString().slice(0, 10);

function windowDays() {
  const span = +document.getElementById('win').value;
  const days = [...new Set(DATA.entries.map(e => e.since))].sort();
  const end = document.getElementById('end').value || days[days.length - 1];
  const last = day(end);
  const start = span ? new Date(last.getTime() - (span - 1) * 86400000) : day(days.length && days[0] < end ? days[0] : end);
  const out = [];
  for (let d = start; d <= last; d = new Date(d.getTime() + 86400000)) out.push(iso(d));
  return out;
}

function draw() {
  const days = windowDays();
  const boards = document.getElementById('board').value === 'all' ? KINDS : KINDS.filter(k => k[0] === document.getElementById('board').value);
  const host = document.getElementById('panels');
  host.innerHTML = '';
  for (const [kind, title, colour] of boards) {
    const items = DATA.entries.filter(e => e.kind === kind && e.since <= days[days.length - 1]);
    const people = [...new Set(items.map(e => e.contributor))];
    const panel = document.createElement('div'); panel.className = 'panel';
    const h = document.createElement('h2'); h.textContent = title + ' — ' + items.length + ' entries'; panel.appendChild(h);
    if (!people.length) {
      const p = document.createElement('p'); p.textContent = 'nothing in this window'; p.className = 'sub';
      panel.appendChild(p); host.appendChild(panel); continue;
    }
    const W = 920, H = 90 + 34 * people.length, L = 44, R = 190, T = 18, B = 28;
    const pw = W - L - R, ph = H - T - B;
    const totals = Object.fromEntries(people.map(p => [p, items.filter(e => e.contributor === p).length]));
    const maxTotal = Math.max(1, ...Object.values(totals));
    const X = i => L + pw * (i / Math.max(days.length - 1, 1));
    const Y = v => T + ph * (1 - v / maxTotal);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const add = (tag, attrs) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]); svg.appendChild(n); return n; };
    for (const v of [0, Math.round(maxTotal / 2), maxTotal]) {
      add('line', {x1: L, y1: Y(v), x2: L + pw, y2: Y(v), stroke: '#e6e8eb'});
      add('text', {x: L - 8, y: Y(v) + 4, 'font-size': 10, 'text-anchor': 'end', fill: '#6e7781'}).textContent = v;
    }
    const labels = [];
    people.forEach((handle, row) => {
      let running = items.filter(e => e.contributor === handle && e.since < days[0]).length;
      const pts = [];
      const counts = [], cumulative = [];
      days.forEach((d, i) => { const n = items.filter(e => e.contributor === handle && e.since === d).length;
        running += n; pts.push([X(i), Y(running)]); counts.push(n); cumulative.push(running); });
      const poly = add('path', {d: pts.map((p, i) => (i ? 'L' : 'M') + p[0] + ' ' + p[1]).join(' '),
                                fill: 'none', stroke: colour, 'stroke-width': 2});
      if (people.length > 1) poly.setAttribute('stroke-dasharray', ['', '5 3', '2 3'][row % 3]);
      days.forEach((d, i) => { if (counts[i] || (i === 0 && cumulative[i])) {
        const c = add('circle', {cx: pts[i][0], cy: pts[i][1], r: 3.2, fill: colour});
        const names = items.filter(e => e.contributor === handle && e.since === d).map(e => e.name);
        c.addEventListener('mousemove', ev => {
          tip.style.opacity = 1; tip.style.left = (ev.clientX + 12) + 'px'; tip.style.top = (ev.clientY + 12) + 'px';
          tip.innerHTML = '<b>' + d + ' · @' + handle + '</b><br>cumulative ' + cumulative[i] + '<br>' + names.length + ' entr' +
            (names.length === 1 ? 'y' : 'ies') + ': ' + names.slice(0, 8).join(', ') +
            (names.length > 8 ? ' and ' + (names.length - 8) + ' more' : '');
        });
        c.addEventListener('mouseleave', () => { tip.style.opacity = 0; });
      }});
      labels.push([handle, Y(running), running, colour]);
    });
    // Labels are placed after the lines: two contributors who end a few units apart would
    // otherwise print on top of each other. A moved label keeps a leader line to its point.
    labels.sort((a, b) => a[1] - b[1]);
    let previous = -1e9;
    const placedLabels = labels.map(row => {
      const labelY = Math.max(row[1], previous + 30);
      previous = labelY;
      return [row[0], row[1], labelY, row[2], row[3]];
    });
    const overflow = placedLabels.length ? placedLabels[placedLabels.length - 1][2] - (T + ph + 8) : 0;
    if (overflow > 0) placedLabels.forEach(row => { row[2] -= overflow; });
    for (const [handle, pointY, labelY, total, colour] of placedLabels) {
      add('line', {x1: L + pw + 2, y1: pointY, x2: L + pw + 14, y2: labelY, stroke: colour,
                   'stroke-width': 1, opacity: .5});
      add('circle', {cx: L + pw + 22, cy: labelY - 3, r: 8, fill: colour, opacity: .18});
      add('text', {x: L + pw + 22, y: labelY + 1, 'font-size': 10, 'text-anchor': 'middle', fill: colour})
        .textContent = handle[0].toUpperCase();
      // The avatar is a cached data URI, like the drawing's: no fetch, so a blocked network
      // or a changed avatar cannot turn the mark into a broken-image glyph.
      const uri = DATA.avatars[handle];
      if (uri) {
        add('image', {href: uri, x: L + pw + 14, y: labelY - 11, width: 16, height: 16,
                      'clip-path': 'circle(8px at 8px 8px)'});
      }
      add('text', {x: L + pw + 36, y: labelY + 1, 'font-size': 11, fill: 'CanvasText'}).textContent = handle;
      add('text', {x: L + pw + 36, y: labelY + 14, 'font-size': 10, fill: '#6e7781'})
        .textContent = total + ' entries';
    }
    days.forEach((d, i) => { if (d.slice(8, 10) === '01')
      add('text', {x: X(i), y: T + ph + 16, 'font-size': 10, fill: '#6e7781', 'text-anchor': 'middle'}).textContent = d.slice(0, 7); });
    panel.appendChild(svg); host.appendChild(panel);
  }
}
const all = [...new Set(DATA.entries.map(e => e.since))].sort();
document.getElementById('end').value = new Date().toISOString().slice(0, 10);
document.getElementById('win').addEventListener('change', draw);
document.getElementById('board').addEventListener('change', draw);
document.getElementById('end').addEventListener('change', draw);
draw();
</script></body></html>
""".replace("__DATA__", payload)


def render_details(record: dict) -> str:
    lines = [
        "# Who contributed what",
        "",
        "Generated by `python3 tools/contributors.py --write` from "
        "[`registry/leaderboards.json`](../registry/leaderboards.json); do not edit by hand.",
        "",
        "Ordered by number of credited entries. `since` is the month an entry was adopted into "
        "the catalogue; the history was squashed for release, so that — not a file's first "
        "commit — is the honest date available.",
        "",
    ]
    items = entries(record)
    for handle, count in totals(items):
        person = next((p for p in record["people"] if p["handle"] == handle), {})
        lines.extend([f'<a id="{handle.lower()}"></a>', "",
                      f"## [@{handle}](https://github.com/{handle}) — {count} "
                      f"{'entry' if count == 1 else 'entries'}", ""])
        if person.get("name"):
            lines.append(f"{person['name']}. {person.get('note', '')}".strip())
            lines.append("")
        for kind in KIND_ORDER:
            selected = sorted((entry for entry in items
                               if entry["contributor"] == handle and entry["kind"] == kind),
                              key=lambda entry: (entry.get("since", ""), entry["name"]))
            if not selected:
                continue
            lines.append(f"**{kind}**")
            lines.append("")
            for entry in selected:
                note = entry.get("note") or ""
                lines.append(f"- `{entry['name']}` — {entry.get('since', '')}"
                             + (f" — {note}" if note else ""))
            lines.append("")
    return "\n".join(lines)


def render_results(record: dict) -> list[str]:
    """The measured-results table: the one board that stays a ranking, inside a group."""
    entries_ = (record.get("results") or {}).get("entries") or []
    lines = ["### Measured results", ""]
    if not entries_:
        lines.append("*No comparable result has been contributed yet. A result needs a "
                     "benchmark+metric group, a receipt in this repository, and the tree hash "
                     "the score was measured on — see [docs/leaderboards.md](docs/leaderboards.md).*")
        return lines
    groups: dict[tuple[str, str], list[dict]] = {}
    for entry in entries_:
        groups.setdefault((entry["benchmark"], entry["metric"]), []).append(entry)
    for (benchmark, metric), members in sorted(groups.items()):
        lines.extend([f"**{benchmark} · {metric}**", "",
                      "| # | score | method | harness | contributor | receipt |",
                      "| --- | --- | --- | --- | --- | --- |"])
        members.sort(key=lambda entry: -float(entry["score"]))
        for rank, entry in enumerate(members, start=1):
            handle = entry["contributor"]
            lines.append(f"| {rank} | {entry['score']} | `{entry.get('method', '?')}` | "
                         f"`{entry.get('harness', '?')}` | "
                         f"[@{handle}](https://github.com/{handle}) | "
                         f"[receipt]({entry['receipt']}) |")
        lines.append("")
    return lines


# ---------------------------------------------------------------------- files ---

def utc_today() -> str:
    """UTC snapshot date, factored out so tests can freeze the clock."""
    return datetime.datetime.now(datetime.timezone.utc).date().isoformat()


def snapshot_date(path: Path) -> str | None:
    """Read a valid snapshot date embedded in a generated SVG, if present."""
    if not path.is_file():
        return None
    match = re.match(r'<svg\b[^>]*\bdata-as-of="(\d{4}-\d{2}-\d{2})"',
                     path.read_text(encoding='utf-8'))
    if not match:
        return None
    value = match.group(1)
    try:
        return value if datetime.date.fromisoformat(value).isoformat() == value else None
    except ValueError:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--as-of", help="UTC snapshot date (YYYY-MM-DD); defaults to today on write")
    args = parser.parse_args()
    if args.write == args.check:
        parser.error("exactly one of --write or --check is required")
    today = utc_today()
    if args.as_of:
        try:
            if datetime.date.fromisoformat(args.as_of).isoformat() != args.as_of:
                raise ValueError
        except ValueError:
            parser.error("--as-of must be a valid YYYY-MM-DD date")
        if args.as_of > today:
            parser.error("--as-of cannot be in the future")

    data = record()
    found = problems(data)
    if found:
        for line in found:
            print(f"error: {line}", file=sys.stderr)
        return 2

    snapshot = args.as_of or today
    if args.check:
        dates = {snapshot_date(path) for path in FIGURES.values()}
        if len(dates) != 1 or None in dates:
            print("stale: missing, invalid or mismatched SVG snapshot dates; run python3 tools/contributors.py --write", file=sys.stderr)
            return 1
        snapshot = dates.pop()
        if snapshot > today or (args.as_of and snapshot != args.as_of):
            print("stale: SVG snapshot date is in the future or does not match --as-of", file=sys.stderr)
            return 1
    svgs = {board: render_svg(data, board, snapshot) for board in FIGURES}
    details = render_details(data)
    page = render_html(data)

    if args.check:
        stale = []
        for board, path in FIGURES.items():
            if not path.is_file() or path.read_text(encoding="utf-8") != svgs[board]:
                stale.append(path.relative_to(ROOT).as_posix())
        if not DETAILS.is_file() or DETAILS.read_text(encoding="utf-8") != details:
            stale.append(DETAILS.relative_to(ROOT).as_posix())
        if not PAGE.is_file() or PAGE.read_text(encoding="utf-8") != page:
            stale.append(PAGE.relative_to(ROOT).as_posix())
        if stale:
            print("stale: " + ", ".join(stale) + "; run python3 tools/contributors.py --write",
                  file=sys.stderr)
            return 1
        print(f"contributors ok: {len(data['people'])} people, {len(entries(data))} entries, "
              f"{len(months(entries(data)))} months")
        return 0

    for board, path in FIGURES.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(svgs[board], encoding="utf-8")
    DETAILS.write_text(details, encoding="utf-8")
    PAGE.write_text(page, encoding="utf-8")
    print("wrote " + ", ".join(path.relative_to(ROOT).as_posix() for path in FIGURES.values())
          + f", {DETAILS.relative_to(ROOT).as_posix()}, {PAGE.relative_to(ROOT).as_posix()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

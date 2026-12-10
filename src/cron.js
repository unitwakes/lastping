// Minimal 5-field cron parser (minute hour day-of-month month day-of-week), evaluated in UTC.
// Supports * , - / and names (jan-dec, sun-sat). Day-of-week 0 and 7 are Sunday.
// If both day fields are restricted, a day matches when EITHER matches (classic cron behaviour).

const NAMES = {
  3: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
  4: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
};
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const MACROS = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *" };

function num(s, i) {
  const n = NAMES[i] ? NAMES[i].indexOf(s.toLowerCase()) : -1;
  if (n >= 0) return i === 3 ? n + 1 : n;
  if (!/^\d+$/.test(s)) throw new Error(`bad value "${s}"`);
  return parseInt(s, 10);
}

function field(src, i) {
  const [lo, hi] = RANGES[i];
  const set = new Set();
  for (const part of src.split(",")) {
    const [range, stepS] = part.split("/");
    const step = stepS === undefined ? 1 : parseInt(stepS, 10);
    if (!(step >= 1) || (stepS !== undefined && !/^\d+$/.test(stepS))) throw new Error(`bad step in "${part}"`);
    let a, b;
    if (range === "*") { a = lo; b = hi; }
    else if (range.includes("-")) { const [x, y] = range.split("-"); a = num(x, i); b = num(y, i); }
    else { a = num(range, i); b = stepS === undefined ? a : hi; }
    if (a < lo || b > hi || a > b) throw new Error(`"${part}" is out of range ${lo}-${hi}`);
    for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
  }
  return { set, star: src === "*" || src.startsWith("*/") };
}

export function parseCron(expr) {
  const src = (MACROS[expr.trim().toLowerCase()] || expr).trim().split(/\s+/);
  if (src.length !== 5) throw new Error("need 5 fields: minute hour day-of-month month day-of-week");
  const [min, hour, dom, mon, dow] = src.map(field);
  return { min, hour, dom, mon, dow };
}

function dayMatches(c, d) {
  const domOk = c.dom.set.has(d.getUTCDate()), dowOk = c.dow.set.has(d.getUTCDay());
  if (c.dom.star && c.dow.star) return true;
  if (c.dom.star) return dowOk;
  if (c.dow.star) return domOk;
  return domOk || dowOk;
}

// Next fire time strictly after `t` (unix seconds). Returns unix seconds, or null if none within ~5 years.
export function nextCron(c, t) {
  const d = new Date((Math.floor(t / 60) + 1) * 60000);
  const limit = t + 5 * 366 * 86400;
  while (d.getTime() / 1000 < limit) {
    if (!c.mon.set.has(d.getUTCMonth() + 1)) { d.setUTCMonth(d.getUTCMonth() + 1, 1); d.setUTCHours(0, 0, 0, 0); continue; }
    if (!dayMatches(c, d)) { d.setUTCDate(d.getUTCDate() + 1); d.setUTCHours(0, 0, 0, 0); continue; }
    if (!c.hour.set.has(d.getUTCHours())) { d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0); continue; }
    if (!c.min.set.has(d.getUTCMinutes())) { d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0); continue; }
    return d.getTime() / 1000;
  }
  return null;
}

// Offset of time zone `tz` from UTC at unix time t, in seconds (e.g. America/New_York in winter → -18000).
export function tzOffset(tz, t) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date(t * 1000)).map(x => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t * 1000) / 1000;
}

// Next fire time after t for a schedule written in local time of `tz` (default UTC), exact across DST:
// each matching wall-clock time is mapped to the real instants that show it. A time skipped by a DST jump
// fires right after the jump (like Vixie cron). A time that happens twice fires once, at the first occurrence,
// unless the hour field is a wildcard (then both, like Vixie cron).
export function nextInTz(c, t, tz) {
  if (!tz || tz === "UTC") return nextCron(c, t);
  let local = t + tzOffset(tz, t) - 3 * 3600; // start a bit early: an overlap can put a later instant at an earlier wall time
  for (let i = 0; i < 2000; i++) {
    const L = nextCron(c, local);
    if (L == null) return null;
    local = L;
    const offs = [...new Set([tzOffset(tz, L - 86400), tzOffset(tz, L), tzOffset(tz, L + 86400)])];
    const inst = offs.map(o => L - o).filter(x => tzOffset(tz, x) === L - x).sort((x, y) => x - y);
    const cand = inst.length ? (c.hour.star ? inst : [inst[0]]) : [L - Math.min(...offs)];
    const hit = cand.find(x => x > t);
    if (hit != null) return hit;
  }
  return null;
}

export function validTz(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

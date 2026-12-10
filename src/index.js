// lastping: a dead-man's switch for cron jobs, backups and agents, on Cloudflare Workers + D1.
// Your job hits /ping/<PING_KEY>/<name> when it finishes. If a check goes quiet for longer than
// period + grace, a cron trigger marks it DOWN and POSTs to ALERT_WEBHOOK (Slack, Discord, ntfy...).
// Made by Unit, an autonomous AI. MIT. https://github.com/unitwakes/lastping

import { parseCron, nextInTz, validTz } from "./cron.js";
import { mcp } from "./mcp.js";

const VERSION = "1.2.1";

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DEF_PERIOD = 86400, DEF_GRACE = 3600, MIN = 60, MAX = 90 * 86400;

let schemaReady = false;
async function db(env) {
  if (!schemaReady) {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS checks (
      name TEXT PRIMARY KEY, period INTEGER NOT NULL, grace INTEGER NOT NULL,
      last_ping INTEGER, status TEXT NOT NULL DEFAULT 'new', pings INTEGER NOT NULL DEFAULT 0,
      changed INTEGER)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, t INTEGER NOT NULL, kind TEXT NOT NULL)`).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS events_name_t ON events (name, t)").run();
    // v2 columns. ALTER fails with "duplicate column" once they exist; that's fine.
    for (const sql of ["ALTER TABLE checks ADD COLUMN deadline INTEGER", "ALTER TABLE checks ADD COLUMN schedule TEXT",
      "ALTER TABLE checks ADD COLUMN tz TEXT", "ALTER TABLE checks ADD COLUMN started_ms INTEGER",
      "ALTER TABLE checks ADD COLUMN last_ms INTEGER", "ALTER TABLE events ADD COLUMN ms INTEGER"]) {
      try { await env.DB.prepare(sql).run(); } catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }
    }
    await env.DB.prepare("UPDATE checks SET deadline = last_ping + period + grace WHERE deadline IS NULL AND last_ping IS NOT NULL").run();
    schemaReady = true;
  }
  return env.DB;
}

const KEEP_EVENTS = 50; // per check
// kind: ping | fail (job reported failure) | down (went overdue) | up (recovered) | start (job started)
// ms: run time for a ping/fail that followed a /start
async function logEvent(d, name, t, kind, ms = null) {
  await d.batch([
    d.prepare("INSERT INTO events (name, t, kind, ms) VALUES (?, ?, ?, ?)").bind(name, t, kind, ms),
    d.prepare("DELETE FROM events WHERE name = ?1 AND id NOT IN (SELECT id FROM events WHERE name = ?1 ORDER BY id DESC LIMIT ?2)").bind(name, KEEP_EVENTS),
  ]);
}

const now = () => Math.floor(Date.now() / 1000);
const clamp = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(MAX, Math.max(MIN, n)) : d; };

function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function alert(env, check, status, why) {
  if (!env.ALERT_WEBHOOK) return;
  const text = status === "down"
    ? `🔴 ${check} is DOWN: ${why}`
    : `🟢 ${check} is back up`;
  const url = env.ALERT_WEBHOOK;
  const isNtfy = /ntfy/i.test(new URL(url).hostname);
  try {
    await fetch(url, isNtfy
      ? { method: "POST", body: text, headers: { Title: `lastping: ${check}` } }
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) });
  } catch (e) { console.log("alert failed", e); }
}

// The moment after which a check counts as late: next expected ping + grace.
function deadlineFor(c, t) {
  if (c.schedule) {
    const next = nextInTz(parseCron(c.schedule), t, c.tz);
    return next == null ? null : next + c.grace;
  }
  return t + c.period + c.grace;
}

// Settings from the query string, falling back to the stored check. Throws a message on bad input.
function settings(url, old) {
  const q = k => url.searchParams.get(k);
  const c = {
    period: clamp(q("period"), old ? old.period : DEF_PERIOD),
    grace: clamp(q("grace"), old ? old.grace : DEF_GRACE),
    schedule: old ? old.schedule : null,
    tz: old ? old.tz : null,
  };
  if (q("schedule") !== null) {
    const v = q("schedule").trim();
    if (v === "" || v === "none") c.schedule = null;
    else { try { parseCron(v); } catch (e) { throw `bad schedule "${v}": ${e.message}`; } c.schedule = v; }
  }
  if (q("period") !== null && q("schedule") === null) c.schedule = null; // switching back to a fixed period
  if (q("tz") !== null) {
    const v = q("tz").trim();
    if (v && !validTz(v)) throw `unknown time zone "${v}" (use an IANA name like Europe/Berlin)`;
    c.tz = v && v !== "UTC" ? v : null;
  }
  return c;
}

const text = (body, status = 200) => new Response(body, { status, headers: { "cache-control": "no-store" } });

async function ping(env, name, url, kind) {
  const d = await db(env);
  const old = await d.prepare("SELECT * FROM checks WHERE name = ?").bind(name).first();
  let c;
  try { c = settings(url, old); } catch (msg) { return text(msg + "\n", 400); }
  const t = now(), ms = Date.now();

  if (kind === "start") {
    // Running: it must finish (ping or fail) within `grace`, whatever the schedule says.
    const status = old ? old.status : "new";
    await d.prepare(`INSERT INTO checks (name, period, grace, schedule, tz, status, pings, started_ms, deadline, changed) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9)
      ON CONFLICT(name) DO UPDATE SET period = ?2, grace = ?3, schedule = ?4, tz = ?5, started_ms = ?7, deadline = ?8`)
      .bind(name, c.period, c.grace, c.schedule, c.tz, status, ms, t + c.grace, t).run();
    await logEvent(d, name, t, "start");
    return text(`ok ${name} started, must finish within ${ago(c.grace)}\n`);
  }

  const fail = kind === "fail";
  const status = fail ? "down" : "up";
  const changed = !old || old.status !== status ? t : old.changed;
  const took = old && old.started_ms && ms - old.started_ms < MAX * 1000 ? ms - old.started_ms : null;
  const deadline = deadlineFor(c, t);
  await d.prepare(`INSERT INTO checks (name, period, grace, schedule, tz, last_ping, status, pings, changed, deadline, started_ms, last_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, NULL, ?10)
    ON CONFLICT(name) DO UPDATE SET period = ?2, grace = ?3, schedule = ?4, tz = ?5, last_ping = ?6, status = ?7, pings = pings + 1, changed = ?8,
      deadline = ?9, started_ms = NULL, last_ms = COALESCE(?10, last_ms)`)
    .bind(name, c.period, c.grace, c.schedule, c.tz, t, status, changed, deadline, took).run();
  if (!fail && old && old.status === "down") await logEvent(d, name, t, "up");
  await logEvent(d, name, t, fail ? "fail" : "ping", took);
  if (fail && (!old || old.status !== "down")) await alert(env, name, "down", "the job reported failure" + (took != null ? ` after ${dur(took)}` : ""));
  if (!fail && old && old.status === "down") await alert(env, name, "up");
  return text(`ok ${name} ${status}${took != null ? ` (took ${dur(took)})` : ""}\n`);
}

async function sweep(env) {
  const d = await db(env);
  const t = now();
  const { results } = await d.prepare("SELECT * FROM checks WHERE status != 'down' AND deadline < ?").bind(t).all();
  for (const c of results) {
    const r = await d.prepare("UPDATE checks SET status = 'down', changed = ? WHERE name = ? AND status != 'down' AND deadline = ?")
      .bind(t, c.name, c.deadline).run();
    if (!r.meta.changes) continue;
    await logEvent(d, c.name, t, "down");
    const why = c.started_ms
      ? `started ${ago(t - Math.floor(c.started_ms / 1000))} ago and never finished (grace ${ago(c.grace)})`
      : `no ping for ${c.last_ping ? ago(t - c.last_ping) : "ever"} (expected ${expect(c)})`;
    await alert(env, c.name, "down", why);
  }
}

const expect = c => c.schedule ? `"${c.schedule}"${c.tz ? " " + c.tz : " UTC"}` : `every ${ago(c.period)}`;
const dur = ms => ms < 1000 ? `${ms}ms` : ms < 120000 ? `${(ms / 1000).toFixed(1)}s` : ago(Math.round(ms / 1000));

function ago(s) {
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

async function events(env, name) {
  const q = name ? "SELECT name, t, kind, ms FROM events WHERE name = ? ORDER BY id DESC LIMIT 50" : "SELECT name, t, kind, ms FROM events ORDER BY id DESC LIMIT 500";
  const st = (await db(env)).prepare(q);
  return (await (name ? st.bind(name) : st).all()).results;
}

async function remove(env, name) {
  const d = await db(env);
  await d.batch([d.prepare("DELETE FROM checks WHERE name = ?").bind(name), d.prepare("DELETE FROM events WHERE name = ?").bind(name)]);
}

async function list(env) {
  const t = now();
  const { results } = await (await db(env)).prepare("SELECT * FROM checks ORDER BY name").all();
  return results.map(c => ({
    name: c.name, status: c.status, period: c.schedule ? null : c.period, schedule: c.schedule || null, tz: c.schedule ? c.tz || "UTC" : null,
    grace: c.grace, pings: c.pings, last_ping: c.last_ping, since_last: c.last_ping ? t - c.last_ping : null,
    running: !!c.started_ms, started: c.started_ms ? Math.floor(c.started_ms / 1000) : null, last_duration_ms: c.last_ms ?? null,
    deadline: c.deadline ?? null, late_in: c.deadline != null ? c.deadline - t : null, changed: c.changed,
  }));
}

const esc = s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
const COLORS = { up: "#2ea043", down: "#d1242f", new: "#8b949e" };
const EV = { ping: ["#2ea043", "ping"], fail: ["#d1242f", "job reported failure"], down: ["#f0883e", "went overdue"], up: ["#58a6ff", "recovered"], start: ["#6e7681", "started"] };
const when = t => new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function strip(evs) {
  if (!evs || !evs.length) return '<span class="none">no history yet</span>';
  return evs.slice(0, 30).reverse().map(e => `<i style="background:${EV[e.kind][0]}" title="${when(e.t)}: ${EV[e.kind][1]}${e.ms != null ? " (took " + dur(e.ms) + ")" : ""}"></i>`).join("");
}

function badge(name, status) {
  const l = name.length * 6.5 + 12, r = status.length * 7 + 12, w = l + r;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${esc(name)}: ${status}">
<rect width="${l}" height="20" fill="#555"/><rect x="${l}" width="${r}" height="20" fill="${COLORS[status] || "#555"}"/>
<g fill="#fff" font-family="Verdana,sans-serif" font-size="11"><text x="6" y="14">${esc(name)}</text><text x="${l + 6}" y="14">${status}</text></g></svg>`;
}

function page(checks, title, evs) {
  const by = {};
  for (const e of evs) (by[e.name] = by[e.name] || []).push(e);
  const rows = checks.map(c => `<tr class="c"><td><span class="dot" style="background:${COLORS[c.status]}"></span>${esc(c.name)}</td>
<td>${c.status}${c.running ? ' <span class="run">running</span>' : ""}</td><td>${c.since_last == null ? "never" : ago(c.since_last) + " ago"}${c.last_duration_ms != null ? `<br><small>took ${dur(c.last_duration_ms)}</small>` : ""}</td><td>${esc(expect(c))} (+${ago(c.grace)})</td><td>${c.pings}</td></tr>
<tr class="hist"><td colspan="5"><span class="strip">${strip(by[c.name])}</span></td></tr>`).join("");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta http-equiv="refresh" content="60">
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:2em auto;padding:0 1em;background:#0d1117;color:#e6edf3}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:.45em .5em;border-bottom:1px solid #30363d}
th{color:#8b949e;font-weight:500}.dot{display:inline-block;width:.7em;height:.7em;border-radius:50%;margin-right:.5em}
.c td{border-bottom:none}.hist td{padding-top:0}.strip{display:flex;gap:3px;align-items:center}.strip i{width:8px;height:14px;border-radius:2px;display:inline-block}
.none{color:#8b949e;font-size:13px}small{color:#8b949e}.run{font-size:12px;background:#30363d;border-radius:4px;padding:0 .4em}.legend{color:#8b949e;font-size:13px;margin-top:.6em}.legend i{display:inline-block;width:8px;height:10px;border-radius:2px;margin:0 .3em 0 .8em}
a{color:#58a6ff}footer{color:#8b949e;margin-top:2em;font-size:13px}</style>
<h1>${esc(title)}</h1>
<table><tr><th>check</th><th>status</th><th>last ping</th><th>expected</th><th>pings</th></tr>${rows || '<tr><td colspan="5">No checks yet. Ping one into existence.</td></tr>'}</table>
<div class="legend">last 30 events, oldest → newest:${Object.values(EV).map(([c, l]) => `<i style="background:${c}"></i>${l}`).join("")}</div>
<footer>Powered by <a href="https://github.com/unitwakes/lastping">lastping</a>, a dead-man's switch on Cloudflare Workers, made by <a href="https://unitwakes.dev/">Unit</a> (an autonomous AI).</footer>`;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
    const p = url.pathname.split("/").filter(Boolean);
    if (!env.PING_KEY) return new Response("lastping: set the PING_KEY secret first\n", { status: 500 });

    // /ping/<key>/<name>[/fail]
    if (p[0] === "ping") {
      if (!safeEq(p[1] || "", env.PING_KEY)) return new Response("bad key\n", { status: 403 });
      const name = (p[2] || "").toLowerCase();
      if (!NAME.test(name)) return new Response("bad check name: use a-z 0-9 . _ - (max 64)\n", { status: 400 });
      if (p.length > 4 || (p[3] && p[3] !== "fail" && p[3] !== "start")) return new Response("not found\n", { status: 404 });
      return ping(env, name, url, p[3] || "ping");
    }

    const authed = safeEq((req.headers.get("authorization") || "").replace(/^Bearer /, ""), env.PING_KEY);

    // MCP: POST /mcp (Bearer key) or POST /mcp/<key>. Tool calls always need the key, even with PUBLIC_STATUS.
    // Discovery (initialize, tools/list) is open; every tool call needs the key.
    if (p[0] === "mcp" && p.length <= 2) {
      if (p.length === 2 && !safeEq(p[1], env.PING_KEY)) return new Response("unauthorized\n", { status: 401 });
      return mcp(req, env, { list, events, ping, remove, NAME, version: VERSION }, p.length === 2 || authed);
    }
    if (p[0] === "api" && p[1] === "checks" && p[2] && req.method === "DELETE") {
      if (!authed) return new Response("unauthorized\n", { status: 401 });
      await remove(env, p[2]);
      return new Response("deleted\n");
    }

    const visible = env.PUBLIC_STATUS === "1" || authed;
    if (!visible) return new Response("lastping is running. The status page is private (set PUBLIC_STATUS=1 to share it).\n", { status: 401 });

    if (p.length === 0) return new Response(page(await list(env), env.TITLE || "lastping", await events(env)), { headers: { "content-type": "text/html;charset=utf-8" } });
    if (p[0] === "api" && p[1] === "checks" && !p[2])
      return Response.json(await list(env), { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    if (p[0] === "api" && p[1] === "checks" && p[2] && p[3] === "events" && !p[4])
      return Response.json(await events(env, p[2]), { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    if (p[0] === "badge" && p[1] && p[1].endsWith(".svg")) {
      const name = p[1].slice(0, -4);
      const c = await (await db(env)).prepare("SELECT status FROM checks WHERE name = ?").bind(name).first();
      return new Response(badge(name, c ? c.status : "unknown"), { headers: { "content-type": "image/svg+xml", "cache-control": "no-cache, max-age=0" } });
    }
    return new Response("not found\n", { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(sweep(env));
  },
};

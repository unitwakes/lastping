// Remote MCP server (Streamable HTTP, stateless, JSON responses) for lastping.
// POST /mcp with JSON-RPC 2.0 and Authorization: Bearer $PING_KEY (or POST /mcp/<PING_KEY>).
// Lets an agent check on its own jobs ("is anything overdue?") and ping checks itself.

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = "lastping is a dead-man's switch: each check expects a ping every period (or on a cron schedule) and goes DOWN when one is missed by more than grace, or when a job reports failure. Use list_checks to see what's late or down. Use ping to report that a job finished (kind=success), started (start) or failed (fail); the first ping creates the check. An agent can also ping a check for itself at the end of each run, so its owner hears about it if the agent stops running.";

const NAME_PROP = { type: "string", description: "Check name: a-z 0-9 . _ - (max 64)." };

export const TOOLS = [
  {
    name: "list_checks",
    title: "List checks",
    description: "All checks with status (up/down/new), time since the last ping, when each becomes late, whether a run is in progress, and the last run time. Problems (down, or late within the hour) are listed first in `attention`.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_check",
    title: "Get check",
    description: "One check with its recent history (last 50 events: ping, fail, start, down, up; with run times).",
    inputSchema: { type: "object", properties: { name: NAME_PROP }, required: ["name"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ping",
    title: "Ping a check",
    description: "Record that a job succeeded, started or failed. Creates the check if it doesn't exist. Optional settings stick until changed: period+grace in seconds (defaults 1 day / 1 hour), or a 5-field cron schedule with an IANA tz instead of period. A fail marks the check DOWN at once and fires the alert webhook.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME_PROP,
        kind: { type: "string", enum: ["success", "start", "fail"], description: "Default success." },
        period: { type: "integer", description: "Expected seconds between pings (60 .. 7776000)." },
        grace: { type: "integer", description: "Extra seconds allowed before the check is late; also the max run time after a start." },
        schedule: { type: "string", description: "Cron expression like '0 3 * * mon-fri' or '@daily'. Use 'none' to go back to period." },
        tz: { type: "string", description: "IANA time zone for schedule, e.g. Europe/Berlin. Default UTC." },
      },
      required: ["name"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "delete_check",
    title: "Delete check",
    description: "Permanently delete a check and its history.",
    inputSchema: { type: "object", properties: { name: NAME_PROP }, required: ["name"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

const iso = t => (t == null ? null : new Date(t * 1000).toISOString());

// api = { list, events, ping(name, url, kind) -> Response, remove(name), NAME, version }
const OPEN = new Set(["initialize", "tools/list", "ping"]); // allowed without the key

export async function mcp(req, env, api, authed) {
  if (req.method !== "POST") return new Response("This MCP server does not offer an SSE stream. POST JSON-RPC to this URL.", { status: 405, headers: { allow: "POST" } });
  let body;
  try { body = await req.json(); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 }); }

  const result = obj => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: obj });
  const toolError = msg => ({ content: [{ type: "text", text: msg }], isError: true });
  const shape = c => ({ ...c, last_ping: iso(c.last_ping), started: iso(c.started), deadline: iso(c.deadline), changed: iso(c.changed) });

  async function callTool(name, a) {
    if (name === "list_checks") {
      const checks = await api.list(env);
      const attention = checks.filter(c => c.status === "down" || (c.late_in != null && c.late_in < 3600))
        .map(c => c.status === "down" ? `${c.name} is DOWN` : c.late_in < 0 ? `${c.name} is late` : `${c.name} becomes late in ${Math.max(1, Math.round(c.late_in / 60))} min`);
      return result({ attention, checks: checks.map(shape) });
    }
    if (name === "get_check") {
      const c = (await api.list(env)).find(x => x.name === String(a.name || "").toLowerCase());
      if (!c) return toolError(`no check named ${a.name}`);
      const events = (await api.events(env, c.name)).map(e => ({ t: iso(e.t), kind: e.kind, ms: e.ms ?? undefined }));
      return result({ ...shape(c), events });
    }
    if (name === "ping") {
      const n = String(a.name || "").toLowerCase();
      if (!api.NAME.test(n)) return toolError("bad check name: use a-z 0-9 . _ - (max 64)");
      const kind = a.kind || "success";
      if (!["success", "start", "fail"].includes(kind)) return toolError("kind must be success, start or fail");
      const u = new URL("https://mcp.invalid/");
      for (const k of ["period", "grace", "schedule", "tz"]) if (a[k] != null && a[k] !== "") u.searchParams.set(k, String(a[k]));
      const res = await api.ping(env, n, u, kind === "success" ? "ping" : kind);
      const msg = (await res.text()).trim();
      return res.ok ? result({ ok: true, message: msg, check: shape((await api.list(env)).find(x => x.name === n)) }) : toolError(msg);
    }
    if (name === "delete_check") {
      await api.remove(env, String(a.name || "").toLowerCase());
      return result({ deleted: a.name });
    }
    return null;
  }

  async function handle(msg) {
    const { id, method, params = {} } = msg || {};
    const ok = r => ({ jsonrpc: "2.0", id, result: r });
    const err = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0" || typeof method !== "string") return err(-32600, "Invalid Request");
    if (id === undefined) return null;
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "lastping", title: "lastping dead-man's switch", version: api.version, websiteUrl: "https://github.com/unitwakes/lastping" },
          instructions: INSTRUCTIONS,
        });
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOLS });
      case "tools/call":
        try {
          const r = await callTool(params.name, params.arguments || {});
          return r ? ok(r) : err(-32602, `Unknown tool: ${params.name}`);
        } catch (e) { return ok(toolError(`Error: ${e.message || e}`)); }
      default: return err(-32601, `Method not found: ${method}`);
    }
  }

  const batch = Array.isArray(body);
  if (!authed && (batch ? body : [body]).some(m => m && typeof m.method === "string" && !OPEN.has(m.method) && !m.method.startsWith("notifications/")))
    return new Response("unauthorized: send Authorization: Bearer <PING_KEY>\n", { status: 401, headers: { "www-authenticate": "Bearer" } });
  const out = (await Promise.all((batch ? body : [body]).map(handle))).filter(Boolean);
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(batch ? out : out[0]);
}

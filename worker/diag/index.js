// Cloudflare Worker that receives Raincheck's anonymous diagnostics and stores them in D1 (binding: DB).
// Write only: there is no way to read reports over the web. The IP address is never read, logged or stored.
// One file without dependencies, so it can be deployed as it is. See docs/diagnostics.md.
const ORIGIN = "https://uberspelaren.github.io";
const MAX_BYTES = 8192, DAILY_CAP = 1000, KEEP_DAYS = 90;

const OS = ["iOS", "iPadOS", "Android", "Windows", "macOS", "ChromeOS", "Linux", "other"];
const BROWSERS = ["Safari", "Chrome", "Firefox", "Edge", "Samsung", "Opera", "In-app", "other"];
const MINS = ["0-1", "1-5", "5-15", "15+"];
const KINDS = ["error", "source", "rage", "layout"];

const int = (x, max) => (Number.isFinite(x) ? Math.min(max, Math.max(0, Math.round(x))) : 0);
const pick = (x, list) => (list.includes(x) ? x : "other");
const text = (x, max) => (typeof x === "string" ? x.replace(/[^\x20-\x7e]/g, "?").slice(0, max) : "");

/** Keep the known fields within their limits; null when it is not a report at all. Anyone can post here, so trust nothing. */
export function cleanReport(r) {
  if (!r || typeof r !== "object" || Array.isArray(r) || r.v !== 1) return null;
  const use = r.use && typeof r.use === "object" ? r.use : {};
  const issues = (Array.isArray(r.issues) ? r.issues : []).slice(0, 20).filter((i) => i && KINDS.includes(i.k) && typeof i.what === "string")
    .map((i) => ({ k: i.k, what: text(i.what, 160), n: int(i.n, 999) || 1, ...(i.k === "error" ? { at: text(i.at, 160) } : {}), ...(i.k === "rage" ? { act: int(i.act, 1) } : {}) }));
  return {
    app: int(r.app, 1e6), first: int(r.first, 1), os: pick(r.os, OS), osv: int(r.osv, 999), browser: pick(r.browser, BROWSERS), bv: int(r.bv, 9999),
    w: int(r.w, 10000), h: int(r.h, 10000), dpr: Number.isFinite(r.dpr) ? Math.min(10, Math.max(0, r.dpr)) : 0, touch: int(r.touch, 1), home: int(r.home, 1), dark: int(r.dark, 1),
    rows_ms: Number.isFinite(r.rows) ? int(r.rows, 600000) : null, long_n: int(r.long, 9999), long_ms: int(r.longest, 600000), mins: MINS.includes(r.mins) ? r.mins : "",
    use_day: int(use.day, 999), use_place: int(use.place, 999), use_records: int(use.records, 999), issues: JSON.stringify(issues),
  };
}

/** The body as text, or null as soon as it is larger than MAX_BYTES. */
async function readBody(req) {
  if (+req.headers.get("content-length") > MAX_BYTES || !req.body) return null;
  const chunks = [];
  let size = 0;
  for await (const c of req.body) { size += c.byteLength; if (size > MAX_BYTES) return null; chunks.push(c); }
  return new Blob(chunks).text();
}

export default {
  async fetch(req, env) {
    const headers = { "access-control-allow-origin": ORIGIN, vary: "origin", "cache-control": "no-store" };
    const reply = (status) => new Response(null, { status, headers });
    if (new URL(req.url).pathname !== "/v1") return reply(404);
    if (req.method !== "POST") return reply(405);
    if (req.headers.get("origin") !== ORIGIN) return reply(403);
    let row = null;
    try { row = cleanReport(JSON.parse(await readBody(req))); } catch { /* not JSON */ }
    if (!row) return reply(400);
    const day = new Date().toISOString().slice(0, 10);
    try {
      const { results } = await env.DB.prepare("INSERT INTO daily (day, n) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1 WHERE n < ?2 RETURNING n").bind(day, DAILY_CAP).all();
      if (!results.length) return reply(204); // today's room is used up
      const cols = Object.keys(row);
      await env.DB.prepare(`INSERT INTO reports (day, ${cols.join(", ")}) VALUES (?, ${cols.map(() => "?").join(", ")})`).bind(day, ...Object.values(row)).run();
    } catch { return reply(503); }
    return reply(204);
  },
  /** Once a day: delete what is older than 90 days. */
  async scheduled(event, env) {
    const limit = new Date(event.scheduledTime - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
    await env.DB.batch(["reports", "daily"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE day < ?`).bind(limit)));
  },
};

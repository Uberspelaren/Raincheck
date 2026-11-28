// Serves the hand-checked fixtures in test/fixtures/ for any data URL the app or the snapshot job asks for.
// Used by the unit tests (as a mock fetch) and by the Playwright smoke test (as route handlers).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const cache = new Map();
export function fixture(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(readFileSync(path.join(FIX, name), "utf8")));
  return structuredClone(cache.get(name));
}
/** "Now" for every fixture: the forecast fixture was fetched on 2026-11-28 around 15:00 in Stockholm. */
export const FIXTURE_NOW = Date.parse("2026-11-28T11:00:00Z");

const ARCHIVE_MONTHS = ["2025-11", "2025-12", "2026-01"];

function sliceOpenMeteo(doc, start, end, wantHourly) {
  const out = { ...doc };
  const dIdx = doc.daily.time.map((t, i) => (t >= start && t <= end ? i : -1)).filter((i) => i >= 0);
  out.daily = Object.fromEntries(Object.entries(doc.daily).map(([k, v]) => [k, dIdx.map((i) => v[i])]));
  if (wantHourly && doc.hourly) {
    const hIdx = doc.hourly.time.map((t, i) => (t.slice(0, 10) >= start && t.slice(0, 10) <= end ? i : -1)).filter((i) => i >= 0);
    out.hourly = Object.fromEntries(Object.entries(doc.hourly).map(([k, v]) => [k, hIdx.map((i) => v[i])]));
  } else {
    delete out.hourly; delete out.hourly_units;
  }
  return out;
}

function archiveAll() {
  const docs = ARCHIVE_MONTHS.map((m) => fixture(`openmeteo-archive-${m}.json`));
  const base = docs[0];
  const cat = (part) => Object.fromEntries(Object.keys(base[part]).map((k) => [k, docs.flatMap((d) => d[part][k])]));
  return { ...base, daily: cat("daily"), hourly: cat("hourly") };
}

/** { status, body } for a URL, or null when the URL is not a data request. */
export function fixtureFor(url) {
  const u = new URL(url);
  const q = u.searchParams;
  if (u.host === "api.open-meteo.com") return { status: 200, body: fixture("openmeteo-forecast.json") };
  if (u.host === "archive-api.open-meteo.com") {
    if (!q.get("hourly") && q.get("daily") === "temperature_2m_mean") return { status: 200, body: fixture("openmeteo-normals.json") };
    if (!q.get("hourly") && (q.get("daily") || "").includes("snow_depth_max")) { // records chunks
      const doc = sliceOpenMeteo(fixture("openmeteo-records-stockholm.json"), q.get("start_date"), q.get("end_date"), false);
      if (!doc.daily.time.length) return { status: 400, body: { error: true, reason: "no fixture for this range" } };
      return { status: 200, body: doc };
    }
    const start = q.get("start_date"), end = q.get("end_date");
    const doc = sliceOpenMeteo(archiveAll(), start, end, !!q.get("hourly"));
    if (!doc.daily.time.length) return { status: 400, body: { error: true, reason: "no fixture for this range" } };
    return { status: 200, body: doc };
  }
  if (u.host === "geocoding-api.open-meteo.com") return { status: 200, body: fixture("openmeteo-geocoding-uppsala.json") };
  if (u.host === "api.met.no") return { status: 200, body: fixture("met-compact.json") };
  if (u.host === "opendata-download-metobs.smhi.se") return smhiFixture(u.pathname);
  return null;
}

/** SMHI metobs: station 98230 (Stockholm-Observatoriekullen A) has series; other stations answer 404. */
export function smhiFixture(pathname) {
  let m;
  if ((m = /\/parameter\/(\d+)\/station-set\/all\/period\/latest-hour\/data\.json$/.exec(pathname))) {
    try { return { status: 200, body: fixture(`smhi/latest-hour-${m[1]}.json`) }; } catch { return { status: 404, body: {} }; }
  }
  if ((m = /\/parameter\/(\d+)\/station\/(\d+)\/period\/latest-months\/data\.json$/.exec(pathname))) {
    try { return { status: 200, body: fixture(`smhi/${m[2]}-${m[1]}-latest-months.json`) }; } catch { return { status: 404, body: {} }; }
  }
  if ((m = /\/parameter\/(\d+)\/station\/(\d+)\/period\/corrected-archive\/data\.csv$/.exec(pathname))) {
    try { return { status: 200, text: readFileSync(path.join(FIX, "smhi", `${m[2]}-${m[1]}-corrected-archive.csv`), "utf8") }; } catch { return { status: 404, text: "" }; }
  }
  if ((m = /\/parameter\/(\d+)\.json$/.exec(pathname))) {
    try { return { status: 200, body: fixture(`smhi/parameter-${m[1]}.json`) }; } catch { return { status: 404, body: {} }; }
  }
  return { status: 404, body: {} };
}

/** A fetch() for Node tests: fixtures for API URLs, repo files for "./" URLs (snapshot from the fixture),
 *  or a failure: mode is a string for every call, or a function url -> mode. */
export function mockFetch(mode = null, calls = []) {
  return async (url, opts = {}) => {
    url = String(url);
    calls.push(url);
    const m = typeof mode === "function" ? mode(url) : mode;
    return respond(m, () => {
      if (url.startsWith("./")) {
        const rel = url.slice(2);
        const file = rel.startsWith("data/snapshots/") ? path.join(FIX, "snapshot-stockholm.json")
          : rel === "data/smhi-stations.json" ? path.join(FIX, "smhi", "stations.json") : path.join(FIX, "..", "..", rel);
        return { status: 200, body: JSON.parse(readFileSync(file, "utf8")) };
      }
      return fixtureFor(url) || { status: 404, body: {} };
    }, opts.signal);
  };
}

export function respond(mode, ok, signal) {
  switch (mode) {
    case "500": return new Response("upstream error", { status: 500 });
    case "404": return new Response("not found", { status: 404 });
    case "429": return new Response(JSON.stringify(fixture("openmeteo-429.json")), { status: 429 });
    case "invalid": return new Response("{ this is not json", { status: 200 });
    case "network": throw new TypeError("Failed to fetch");
    case "timeout":
      return new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    default: {
      const r = ok();
      if (r.text !== undefined) return new Response(r.text, { status: r.status, headers: { "content-type": "text/plain" } });
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    }
  }
}

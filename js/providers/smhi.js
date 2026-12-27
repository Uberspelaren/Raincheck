// SMHI open data, meteorological observations (Sweden): measured values from real weather stations.
// https://opendata-download-metobs.smhi.se/api/version/1.0  — CORS open, no key.
// Parameter ids (checked against /api/version/1.0.json on 2026-11-28):
//   1 air temperature, hourly instant      2 air temperature, daily mean (00–00 UTC)
//  19 air temperature, daily min           20 air temperature, daily max
//   5 precipitation, daily sum (06–06 UTC) 8 snow depth, daily at 06 UTC (metres)
//   4 wind speed, 10-min mean, hourly     21 wind gust, hourly max     3 wind direction, 10-min mean
//   7 precipitation, hourly sum (the hour ending at the time given, like Open-Meteo's hourly precipitation)
import { pacer } from "../pace.js";
import { FetchError } from "../net.js";
import { cleanText, dayNum, haversineKm, localParts, num, LIMITS } from "../model.js";

export const SMHI = "https://opendata-download-metobs.smhi.se/api/version/1.0";
export const P = { t: 1, mean: 2, tmin: 19, tmax: 20, pr: 5, prh: 7, depth: 8, wind: 4, gust: 21, dir: 3 };
/**
 * Parameters measured every hour, one row each. Their series hold 24 values per local day, and on past days
 * they replace the model's value in the hour row named by `field`. To add one, add its id to P and a row
 * here; a new column in the day view's table also needs its cell there (js/ui/sheet.js).
 *  - sv: its Swedish name in the day view's source line ("Timvärden uppmätta: …").
 *  - limits: values outside are clamped (see model.LIMITS).
 *  - archive: also read the corrected archive for days older than about 100 days. Off where it is several MB
 *    per station (temperature, wind); those days keep the model's hours.
 *  - minHours: hours a day needs before it is used; "all" when the hours are summed into the day's total.
 *  - sum: the hour repeated when DST ends adds up (an amount) instead of keeping the first reading.
 *  - calmZero: 0 means "no value" (SMHI's wind direction in calm air; north is 360).
 */
export const HOURLY = new Map([
  [P.t, { field: "t", sv: "temperatur", limits: LIMITS.t, archive: false, minHours: 12 }],
  [P.prh, { field: "p", sv: "nederbörd", limits: LIMITS.p, archive: true, minHours: "all", sum: true }],
  [P.wind, { field: "w", sv: "vind", limits: LIMITS.w, archive: false, minHours: 12 }],
  [P.gust, { field: "g", sv: "byar", limits: LIMITS.w, archive: false, minHours: 12 }],
  [P.dir, { field: "dir", sv: "vindriktning", limits: LIMITS.dir, archive: false, minHours: 12, calmZero: true }],
]);
export const HISTORY_PARAMS = [P.tmax, P.tmin, P.pr, P.depth, P.mean, ...HOURLY.keys()];
export const NOW_PARAMS = [P.t, P.wind, P.gust, P.dir];
export const MAX_KM = 30;
export const NOW_MAX_AGE_MS = 2 * 3600e3;
const ID_RE = /^\d{1,7}$/;

/** Clamp a value of parameter p; snow depth comes in metres and is returned in cm. */
export function smhiValue(p, raw) {
  const v = typeof raw === "string" ? Number(raw.trim()) : raw;
  const hourly = HOURLY.get(p);
  if (hourly) return hourly.calmZero && v === 0 ? null : num(v, ...hourly.limits);
  switch (p) {
    case P.mean: case P.tmin: case P.tmax: return num(v, ...LIMITS.t);
    case P.pr: return num(v, ...LIMITS.p);
    case P.depth: { const m = num(v, 0, 20); return m === null ? null : Math.round(m * 1000) / 10; }
    default: return null;
  }
}
// G = checked and approved, Y = suspect or aggregated (latest data is not checked yet, so it is accepted there);
// In the corrected archive, Y on a measured value means suspect, so precipitation and snow depth need G.
// Daily mean/min/max are aggregated from the hourly series and are always Y there (every row, checked
// 2026-11-28), so Y is accepted for those.
const okQuality = (q) => q === "G" || q === "Y";
const AGGREGATED = new Set([2, 19, 20]);
const okArchiveQuality = (p, q) => q === "G" || (q === "Y" && AGGREGATED.has(p));

/* ---------- station list (published with the site, rebuilt daily by the snapshot job) ---------- */
export function readStationList(doc) {
  if (!doc || doc.schema !== 1 || !Array.isArray(doc.stations)) throw new FetchError("invalid", "station list: bad shape");
  const out = [];
  for (const s of doc.stations.slice(0, 5000)) {
    const id = String(s?.id ?? "");
    const lat = num(s?.lat, -90, 90), lon = num(s?.lon, -180, 180);
    if (!ID_RE.test(id) || lat === null || lon === null || !s.p || typeof s.p !== "object") continue;
    const p = {};
    for (const [k, r] of Object.entries(s.p)) {
      const key = Number(k);
      if (!HISTORY_PARAMS.includes(key) || !Array.isArray(r)) continue;
      const from = num(r[0], -20000, 40000), to = num(r[1], -20000, 40000);
      if (from !== null && to !== null && to >= from) p[key] = [from, to];
    }
    if (Object.keys(p).length) out.push({ id, name: cleanText(s.name, 60) || id, lat, lon, p });
  }
  if (!out.length) throw new FetchError("invalid", "station list: empty");
  return out;
}

/** Stations within maxKm that reported parameter p on day n (by their period of record), nearest first. */
export function stationsFor(stations, place, p, n, maxKm = MAX_KM) {
  const out = [];
  for (const s of stations || []) {
    const r = s.p[p];
    if (!r || n < r[0] || n > r[1] + 1) continue;
    const km = haversineKm(place, s);
    if (km <= maxKm) out.push({ ...s, km });
  }
  return out.sort((a, b) => a.km - b.km);
}
/** Nearest station within maxKm that reported parameter p on day n. */
export const nearestStation = (stations, place, p, n, maxKm = MAX_KM) => stationsFor(stations, place, p, n, maxKm)[0] || null;

/* ---------- "just nu": latest hour from every station ---------- */
export function parseLatestHour(json, p) {
  if (!json || !Array.isArray(json.station)) throw new FetchError("invalid", "latest-hour: no stations");
  const out = [];
  for (const s of json.station.slice(0, 2000)) {
    const id = String(s?.key ?? "");
    const lat = num(s?.latitude, -90, 90), lon = num(s?.longitude, -180, 180);
    const v = Array.isArray(s?.value) ? s.value[s.value.length - 1] : null;
    if (!ID_RE.test(id) || lat === null || lon === null || !v || !okQuality(v.quality)) continue;
    const ms = num(v.date, 0, 1e14), value = smhiValue(p, v.value);
    if (ms === null || value === null) continue;
    out.push({ id, name: cleanText(s.name, 60) || id, lat, lon, ms, value });
  }
  return out;
}
export const latestHour = async (net, p) => parseLatestHour(await net.getJSON(`${SMHI}/parameter/${p}/station-set/all/period/latest-hour/data.json`), p);

/** From latest-hour lists (by parameter), the nearest fresh reading of each parameter for the place. */
export function observedNow(lists, place, nowMs, maxKm = MAX_KM) {
  const pick = (p) => {
    let best = null;
    for (const s of lists[p] || []) {
      const age = nowMs - s.ms;
      if (age > NOW_MAX_AGE_MS || age < -15 * 60e3) continue;
      const km = haversineKm(place, s);
      if (km <= maxKm && (!best || km < best.km)) best = { ...s, km };
    }
    return best;
  };
  const t = pick(P.t);
  if (!t) return null;
  // wind from the temperature station if it measures wind, else the nearest that does
  const same = (p) => (lists[p] || []).find((s) => s.id === t.id && nowMs - s.ms <= NOW_MAX_AGE_MS) || pick(p);
  const w = same(P.wind), g = same(P.gust), d = same(P.dir);
  return {
    at: t.ms, station: { id: t.id, name: t.name, km: t.km },
    t: t.value, w: w ? w.value : null, g: g ? g.value : null, dir: d ? d.value : null,
    windStation: w ? { name: w.name, km: w.km } : null,
  };
}

/* ---------- history per station ---------- */
// Intl formatting per row is slow on station archives (tens of thousands of rows), so the UTC offset is worked
// out once per 8-day block and reused when it is the same at both ends of the block (no DST change in it).
// In a block with a change it is worked out per UTC date. Kept per time zone, shared by every series.
const BLOCK_DAYS = 8;
const OFFSETS = new Map(); // time zone -> Map(block or "d" + UTC day number -> offset ms, or null when it changes inside)
function offsetAt(ms, tz) {
  let known = OFFSETS.get(tz);
  if (!known) { if (OFFSETS.size > 20) OFFSETS.clear(); OFFSETS.set(tz, (known = new Map())); }
  const at = (t) => { const lp = localParts(t, tz); return lp.n * 864e5 + lp.hour * 36e5 + lp.minute * 6e4 - Math.floor(t / 6e4) * 6e4; };
  const span = (key, from, days) => {
    let off = known.get(key);
    if (off === undefined) {
      const a = at(from * 864e5);
      off = a === at((from + days) * 864e5 - 36e5) ? a : null;
      if (known.size > 50000) known.clear();
      known.set(key, off);
    }
    return off;
  };
  const d = Math.floor(ms / 864e5), block = Math.floor(d / BLOCK_DAYS);
  return span(block, block * BLOCK_DAYS, BLOCK_DAYS) ?? span("d" + d, d, 1);
}

/** Daily params -> Map(iso -> value). Hourly params -> Map(iso -> Array(24)) in the place's time zone. */
function collect(p, tz) {
  const m = new Map();
  const local = (ms) => {
    const off = offsetAt(ms, tz);
    if (off === null) return localParts(ms, tz);
    const w = new Date(ms + off);
    return { iso: w.toISOString().slice(0, 10), hour: w.getUTCHours() };
  };
  return {
    m,
    daily(iso, raw) { const v = smhiValue(p, raw); if (v !== null && Number.isFinite(dayNum(iso))) m.set(iso, v); },
    instant(ms, raw) {
      const v = smhiValue(p, raw);
      if (v === null || !Number.isFinite(ms)) return;
      const lp = local(ms);
      if (HOURLY.has(p)) {
        let a = m.get(lp.iso); if (!a) { a = new Array(24).fill(null); m.set(lp.iso, a); }
        // the hour repeated when DST ends: a reading keeps the first, an amount adds both
        if (a[lp.hour] === null) a[lp.hour] = v;
        else if (HOURLY.get(p).sum) a[lp.hour] = Math.round((a[lp.hour] + v) * 10) / 10;
      } else m.set(lp.iso, v);
    },
  };
}

/** period/latest-months/data.json (about four months). */
export function parseMonthsJson(json, p, tz) {
  if (!json || !Array.isArray(json.value)) throw new FetchError("invalid", "latest-months: no values");
  const c = collect(p, tz);
  for (const v of json.value.slice(0, 10000)) {
    if (!v || !okQuality(v.quality)) continue;
    if (typeof v.ref === "string") c.daily(v.ref, v.value);
    else c.instant(num(v.date, 0, 1e14), v.value);
  }
  return c.m;
}

const ROWS_PER_STEP = 500;
/** period/corrected-archive/data.csv. Two shapes: daily rows with "Representativt dygn", or Datum;Tid (UTC). */
function* archiveRows(text, p, tz, fromIso) {
  if (typeof text !== "string" || !text.includes(";")) throw new FetchError("invalid", "csv: not SMHI csv");
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const head = lines.findIndex((l) => /^Från Datum Tid \(UTC\);|^Datum;Tid \(UTC\);/.test(l));
  if (head < 0) throw new FetchError("invalid", "csv: no data header");
  const daily = lines[head].startsWith("Från");
  const c = collect(p, tz);
  for (let i = head + 1; i < lines.length; i++) {
    if (i % ROWS_PER_STEP === 0) yield; // a place to pause
    const f = lines[i].split(";");
    if (daily) {
      // Från;Till;Representativt dygn;value;quality
      if (f.length < 5 || !/^\d{4}-\d{2}-\d{2}$/.test(f[2]) || f[2] < fromIso || !okArchiveQuality(p, f[4])) continue;
      c.daily(f[2], f[3]);
    } else {
      // Datum;Tid (UTC);value;quality
      if (f.length < 4 || !/^\d{4}-\d{2}-\d{2}$/.test(f[0]) || f[0] < fromIso || !okArchiveQuality(p, f[3])) continue;
      c.instant(Date.parse(`${f[0]}T${f[1]}Z`), f[2]);
    }
  }
  return c.m;
}
/** The whole archive in one go. */
export function parseArchiveCsv(text, p, tz, fromIso = "1940-01-01") {
  const rows = archiveRows(text, p, tz, fromIso);
  for (;;) { const s = rows.next(); if (s.done) return s.value; }
}
/** The same in short slices, so an archive of 80 years never freezes the page. */
export async function parseArchiveCsvPaced(text, p, tz, fromIso = "1940-01-01") {
  const rows = archiveRows(text, p, tz, fromIso), pace = pacer();
  for (;;) {
    const s = rows.next();
    if (s.done) return s.value;
    if (pace.due()) await pace.rest();
  }
}

export async function monthsSeries(net, p, id, tz) {
  if (!ID_RE.test(id)) throw new FetchError("invalid", "bad station id");
  return parseMonthsJson(await net.getJSON(`${SMHI}/parameter/${p}/station/${id}/period/latest-months/data.json`), p, tz);
}
export async function archiveSeries(net, p, id, tz) {
  if (!ID_RE.test(id)) throw new FetchError("invalid", "bad station id");
  return parseArchiveCsvPaced(await net.getText(`${SMHI}/parameter/${p}/station/${id}/period/corrected-archive/data.csv`), p, tz);
}

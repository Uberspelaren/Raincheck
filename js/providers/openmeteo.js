// Open-Meteo: forecast (with 92 past days), archive by month, 30-year normals, geocoding.
// Every response is treated as untrusted: shapes are checked and every number clamped.
import { FetchError } from "../net.js";
import { RECORDS_DAILY, summarizeChunk } from "../records.js";
import { cleanDay, cleanPlace, cleanText, computeNormals, dayNum, hasData, isoOf, num, wmoCond, monthRange, todayIn } from "../model.js";

export const OM_FORECAST = "https://api.open-meteo.com/v1/forecast";
export const OM_ARCHIVE = "https://archive-api.open-meteo.com/v1/archive";
export const OM_GEOCODE = "https://geocoding-api.open-meteo.com/v1/search";
export const HOURLY = "temperature_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,snow_depth";
export const DAILY = "weather_code,temperature_2m_max,temperature_2m_min,temperature_2m_mean,precipitation_sum,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant";
export const ARCHIVE_LAG_DAYS = 6; // ERA5 is about five days behind

const coord = (x) => Number(x).toFixed(4);
const arr = (o, k) => (o && Array.isArray(o[k]) ? o[k] : []);

function invalid(msg) { return new FetchError("invalid", msg); }

/** Parse a forecast or archive response into internal days. Throws FetchError("invalid") on a bad shape. */
export function parseOpenMeteo(json, src, fetchedAt) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw invalid("not an object");
  if (json.error) throw invalid("api error: " + cleanText(String(json.reason || ""), 120));
  const daily = json.daily;
  const times = arr(daily, "time");
  if (!times.length || times.length > 40000) throw invalid("no daily.time");
  const hourly = json.hourly || {};
  const ht = arr(hourly, "time");
  const H = (k) => arr(hourly, k);
  const byDate = new Map();
  for (let i = 0; i < ht.length && i < 400000; i++) {
    const s = typeof ht[i] === "string" ? ht[i] : "";
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):/.exec(s);
    if (!m) continue;
    const hour = +m[2];
    if (hour > 23) continue;
    let slot = byDate.get(m[1]);
    if (!slot) { slot = new Array(24).fill(null); byDate.set(m[1], slot); }
    if (slot[hour]) continue; // a repeated local hour (DST end): keep the first
    slot[hour] = {
      t: H("temperature_2m")[i], p: H("precipitation")[i], w: H("wind_speed_10m")[i],
      g: H("wind_gusts_10m")[i], dir: H("wind_direction_10m")[i],
      cond: wmoCond(H("weather_code")[i]), // day or night is decided from the sun when shown (is_day is wrong in the old archive)
      depth: H("snow_depth")[i],
    };
  }
  const D = (k) => arr(daily, k);
  const days = [];
  for (let i = 0; i < times.length; i++) {
    const iso = typeof times[i] === "string" ? times[i] : "";
    if (!Number.isFinite(dayNum(iso))) continue;
    const hours = byDate.get(iso) || null;
    let depth = null;
    if (hours) {
      for (const h of hours) {
        const v = num(h?.depth, 0, 20); // metres
        if (v !== null) depth = Math.max(depth ?? 0, v * 100);
      }
    }
    const d = cleanDay({
      date: iso, tmax: D("temperature_2m_max")[i], tmin: D("temperature_2m_min")[i], mean: D("temperature_2m_mean")[i],
      pr: D("precipitation_sum")[i], snowf: D("snowfall_sum")[i], depth,
      wind: D("wind_speed_10m_max")[i], gust: D("wind_gusts_10m_max")[i], dir: D("wind_direction_10m_dominant")[i],
      cond: wmoCond(D("weather_code")[i]), src, fetchedAt, hours,
    });
    if (d) days.push(d);
  }
  if (!days.some(hasData)) throw invalid("no usable days");
  const tz = typeof json.timezone === "string" ? json.timezone : null;
  return { days, timezone: tz, utcOffsetSeconds: num(json.utc_offset_seconds, -50400, 50400) ?? 0 };
}

export async function forecast(net, place, now = Date.now()) {
  const u = `${OM_FORECAST}?latitude=${coord(place.lat)}&longitude=${coord(place.lon)}&hourly=${HOURLY}&daily=${DAILY}&wind_speed_unit=ms&timezone=auto&past_days=92&forecast_days=11`;
  const json = await net.getJSON(u);
  const r = parseOpenMeteo(json, "om", now);
  // 200 with history but no forecast is a failure, not "live": let MET / the snapshot take over
  const today = todayIn(now, r.timezone, r.utcOffsetSeconds);
  if (forecastDays(r.days, today) < MIN_FORECAST_DAYS) throw invalid("forecast days missing");
  return { ...r, source: "om" };
}

/** How many of today..today+9 carry data. */
export function forecastDays(days, today) {
  return days.filter((d) => d.n >= today && d.n <= today + 9 && hasData(d)).length;
}
export const MIN_FORECAST_DAYS = 5;

/** One calendar month from the archive, hourly and daily. `ym` = "YYYY-MM". */
export async function archiveMonth(net, place, ym, today, now = Date.now()) {
  const { from, to } = monthRange(ym);
  const end = Math.min(to, today - ARCHIVE_LAG_DAYS);
  if (end < from) throw invalid("month not in archive yet");
  const u = `${OM_ARCHIVE}?latitude=${coord(place.lat)}&longitude=${coord(place.lon)}&start_date=${isoOf(from)}&end_date=${isoOf(end)}&hourly=${HOURLY}&daily=${DAILY}&wind_speed_unit=ms&timezone=auto`;
  const json = await net.getJSON(u);
  const r = parseOpenMeteo(json, "om-archive", now);
  r.days = r.days.filter((d) => d.n >= from && d.n <= end);
  return { ...r, source: "om-archive", complete: end === to };
}

/** Daily values only over a range (used by the snapshot job). */
export async function archiveDaily(net, place, from, to, now = Date.now()) {
  const u = `${OM_ARCHIVE}?latitude=${coord(place.lat)}&longitude=${coord(place.lon)}&start_date=${isoOf(from)}&end_date=${isoOf(to)}&daily=${DAILY}&wind_speed_unit=ms&timezone=auto`;
  return { ...parseOpenMeteo(await net.getJSON(u), "om-archive", now), source: "om-archive" };
}

/** Daily values over one records chunk (at most five years), reduced to top lists. See js/records.js. */
export async function recordsChunk(net, place, chunk) {
  const u = `${OM_ARCHIVE}?latitude=${coord(place.lat)}&longitude=${coord(place.lon)}&start_date=${isoOf(chunk.from)}&end_date=${isoOf(chunk.to)}&daily=${RECORDS_DAILY}&wind_speed_unit=ms&timezone=auto`;
  const json = await net.getJSON(u);
  if (json && typeof json === "object" && json.error) throw invalid("api error: " + cleanText(String(json.reason || ""), 120));
  const r = summarizeChunk(json, chunk.from, chunk.to);
  if (!r) throw invalid("no usable record days");
  if (!r.days && chunk.complete && !chunk.partial) throw invalid("no record values"); // a finished block must have data; a new one or a top-up may not
  return r;
}

/** Normal temperature per calendar day: mean daily temperature over the last 30 full years. */
export async function normals30(net, place, today) {
  const y = new Date(today * 864e5).getUTCFullYear();
  const u = `${OM_ARCHIVE}?latitude=${coord(place.lat)}&longitude=${coord(place.lon)}&start_date=${y - 30}-01-01&end_date=${y - 1}-12-31&daily=temperature_2m_mean&timezone=auto`;
  const json = await net.getJSON(u);
  if (!json || typeof json !== "object" || !json.daily) throw invalid("no daily");
  const out = computeNormals(arr(json.daily, "time"), arr(json.daily, "temperature_2m_mean"));
  if (Object.keys(out).length < 300) throw invalid("too few normals");
  return out;
}

export async function geocode(net, query) {
  const q = cleanText(query, 60);
  if (q.length < 2) return [];
  const json = await net.getJSON(`${OM_GEOCODE}?name=${encodeURIComponent(q)}&count=8&language=sv&format=json`);
  if (!json || typeof json !== "object") throw invalid("not an object");
  const results = Array.isArray(json.results) ? json.results.slice(0, 8) : [];
  return results
    .map((r) => cleanPlace({
      name: r?.name, lat: r?.latitude, lon: r?.longitude, timezone: r?.timezone,
      region: [r?.admin1, r?.country].filter((x) => typeof x === "string" && x).join(", "),
    }))
    .filter(Boolean);
}

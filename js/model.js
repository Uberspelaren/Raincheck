// Pure model: dates, landmarks, insights, ice, normals, validation.
// No DOM, no fetch. Imported by the app, the tests and scripts/snapshot.mjs.

export const DAY_MS = 864e5;
export const SPAN = 10;
export const MON = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
export const WD = ["Sön", "Mån", "Tis", "Ons", "Tor", "Fre", "Lör"];
export const WDL = ["söndag", "måndag", "tisdag", "onsdag", "torsdag", "fredag", "lördag"];
export const COND = { sun: "Klart", part: "Halvklart", cloud: "Mulet", rain: "Regn", snow: "Snö", moon: "Klart" };
export const CONDS = ["sun", "part", "cloud", "rain", "snow", "moon"];
/** First day the app can travel to (ERA5 in the archive starts 1940). */
export const START_ISO = "1940-01-01";

/* ---------------- dates ----------------
 * A day is a place-local calendar date. Internally it is a day number
 * n = days since 1970-01-01 of that calendar date, computed in UTC so that
 * arithmetic never meets a DST change. The place's time zone is only used to
 * find out which calendar date and hour it is "now" there. */

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function dayNum(iso) {
  const m = ISO_RE.exec(String(iso).slice(0, 10));
  if (!m) return NaN;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCDate() !== d) return NaN; // 2026-02-30 and the like
  return t / DAY_MS;
}
export const dn = (y, m0, d) => Date.UTC(y, m0, d) / DAY_MS;
export const dt = (n) => new Date(n * DAY_MS);
export function isoOf(n) {
  const d = dt(n);
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
export const START_N = dayNum(START_ISO);

const FORMATTERS = new Map(); // tz -> Intl.DateTimeFormat (creating one is slow)
const VALID_TZ = new Map();
export function validTimeZone(tz) {
  if (typeof tz !== "string" || !/^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$|^UTC$|^GMT$/.test(tz)) return false;
  if (VALID_TZ.has(tz)) return VALID_TZ.get(tz);
  let ok;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); ok = true; } catch { ok = false; }
  if (VALID_TZ.size < 100) VALID_TZ.set(tz, ok);
  return ok;
}

/** Local calendar date and hour at instant `ms` in `tz` (IANA). Falls back to a fixed UTC offset. */
export function localParts(ms, tz, offsetSeconds = 0) {
  if (tz && validTimeZone(tz)) {
    let f = FORMATTERS.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      });
      FORMATTERS.set(tz, f);
    }
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    const iso = `${p.year}-${p.month}-${p.day}`;
    return { iso, n: dayNum(iso), hour: +p.hour % 24, minute: +p.minute };
  }
  const off = Number.isFinite(offsetSeconds) ? offsetSeconds : 0;
  const local = new Date(ms + off * 1000);
  const iso = local.toISOString().slice(0, 10);
  return { iso, n: dayNum(iso), hour: local.getUTCHours(), minute: local.getUTCMinutes() };
}
export const todayIn = (ms, tz, off) => localParts(ms, tz, off).n;

/** Same calendar date one year earlier (29 Feb -> 28 Feb). */
export function yearBefore(n) {
  const d = dt(n);
  const y = d.getUTCFullYear() - 1, m = d.getUTCMonth();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return dn(y, m, Math.min(d.getUTCDate(), last));
}

/** Calendar months ("YYYY-MM") touched by the day range [a, b]. */
export function monthsBetween(a, b) {
  const out = [];
  if (!(b >= a)) return out;
  const s = dt(a), e = dt(b);
  let y = s.getUTCFullYear(), m = s.getUTCMonth();
  while (y < e.getUTCFullYear() || (y === e.getUTCFullYear() && m <= e.getUTCMonth())) {
    out.push(`${y}-${String(m + 1).padStart(2, "0")}`);
    m++; if (m === 12) { m = 0; y++; }
  }
  return out;
}
export function monthRange(ym) {
  const [y, m] = ym.split("-").map(Number);
  return { from: dn(y, m - 1, 1), to: dn(y, m, 0) };
}

/* ---------------- formatting (Swedish) ---------------- */
export function fmt(x, d = 0) {
  if (x == null || !Number.isFinite(x)) return "–";
  const s = Math.abs(x).toFixed(d).replace(".", ",");
  return (x < 0 && +s.replace(",", ".") !== 0 ? "−" : "") + s;
}
export const deg = (x) => (x == null || !Number.isFinite(x) ? "–" : fmt(Math.round(x)) + "°");

export function rel(n, today) {
  const d = n - today, ad = Math.abs(d);
  if (d === 0) return "Idag";
  if (d === -1) return "Igår";
  if (d === 1) return "Imorgon";
  if (d > 0) return `Om ${d} dagar`;
  if (ad < 14) return `För ${ad} dagar sedan`;
  if (ad < 60) return `För ${Math.round(ad / 7)} veckor sedan`;
  if (ad < 350) return `För ${Math.round(ad / 30.4)} månader sedan`;
  const y = Math.floor(ad / 365.25), m = Math.round((ad - y * 365.25) / 30.4);
  if (m === 12) return `För ${y + 1} år sedan`;
  return `För ${y} år${m ? ` och ${m} mån` : ""} sedan`;
}
export function dateStr(n) {
  const d = dt(n);
  return `${WDL[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
export function shortStr(n, today, withYear) {
  const d = dt(n);
  const y = d.getUTCFullYear();
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}${withYear || y !== dt(today).getUTCFullYear() ? " " + y : ""}`;
}
/** "17 – 26 dec 2025", "28 nov – 7 dec", "24 dec 2025 – 2 jan 2026": the year once, only when not this year. */
export function spanStr(a, b, today) {
  const A = dt(a), B = dt(b), ty = dt(today).getUTCFullYear();
  const yA = A.getUTCFullYear(), yB = B.getUTCFullYear();
  const end = `${B.getUTCDate()} ${MON[B.getUTCMonth()]}${yB !== ty || yA !== yB ? " " + yB : ""}`;
  if (yA !== yB) return `${A.getUTCDate()} ${MON[A.getUTCMonth()]} ${yA} – ${end}`;
  if (A.getUTCMonth() === B.getUTCMonth()) return `${A.getUTCDate()} – ${end}`;
  return `${A.getUTCDate()} ${MON[A.getUTCMonth()]} – ${end}`;
}
export function dayName(n, today) {
  if (n === today) return "Idag";
  if (n === today + 1) return "Imorgon";
  return WD[dt(n).getUTCDay()];
}
export function tempColor(t) {
  if (t == null || !Number.isFinite(t)) return "oklch(0.66 0.02 250)";
  const h = t <= -10 ? 255 : t <= 0 ? 255 - (t + 10) * 2.5 : t <= 12 ? 230 - t * 7 : t <= 24 ? 146 - (t - 12) * 7 : 60 - (Math.min(t, 32) - 24) * 3;
  return `oklch(0.66 0.15 ${h.toFixed(0)})`;
}
const COMPASS = ["N", "NO", "O", "SO", "S", "SV", "V", "NV"];
export const compass = (dir) => (Number.isFinite(dir) ? COMPASS[Math.round(((dir % 360) + 360) % 360 / 45) % 8] : "");

/* ---------------- landmarks ---------------- */
/** Midsommarafton: the Friday between 19 and 25 June. */
export function midsommarafton(y) {
  let n = dn(y, 5, 19);
  while (dt(n).getUTCDay() !== 5) n++;
  return n;
}
export function landmarksForYear(y) {
  return [
    { n: dn(y, 3, 30), name: "Valborg", kind: "holiday" },
    { n: midsommarafton(y), name: "Midsommarafton", kind: "midsommar" },
    { n: dn(y, 11, 24), name: "Julafton", kind: "jul" },
    { n: dn(y, 11, 31), name: "Nyårsafton", kind: "holiday" },
  ];
}
export function landmarks(fromN, toN) {
  const out = [];
  for (let y = dt(fromN).getUTCFullYear(); y <= dt(toN).getUTCFullYear(); y++) out.push(...landmarksForYear(y));
  return out.filter((l) => l.n >= fromN && l.n <= toN).sort((a, b) => a.n - b.n);
}
export function landmarkAt(n) {
  return landmarksForYear(dt(n).getUTCFullYear()).find((l) => l.n === n) || null;
}
/** The latest landmark of `kind` strictly before day `before`. */
export function previousLandmark(kind, before) {
  for (let y = dt(before).getUTCFullYear(); y >= 1900; y--) {
    const l = landmarksForYear(y).find((x) => x.kind === kind);
    if (l && l.n < before) return l;
  }
  return null;
}

/* ---------------- navigation (pure) ---------------- */
export function makeNav(today, start = START_N) {
  const end = today + SPAN; // forecast reaches today + 10
  const maxA = end - SPAN + 1;
  const clampA = (n) => Math.max(start, Math.min(maxA, n));
  const clampD = (n) => Math.max(start, Math.min(end, n));
  return {
    start, end, maxA, clampA, clampD,
    small: (anchor, dir) => clampA(anchor + dir * 7),
    /** dir < 0: the latest julafton strictly before the anchor; dir > 0: back to today. */
    big(anchor, dir) {
      if (dir > 0) return anchor < today ? today : maxA;
      const l = previousLandmark("jul", anchor);
      return l && l.n >= start ? l.n : start;
    },
  };
}

/* ---------------- validation ---------------- */
export function num(x, lo, hi) {
  if (x === null || x === undefined || x === "" || typeof x === "boolean") return null;
  const v = typeof x === "number" ? x : Number(x);
  if (!Number.isFinite(v)) return null;
  return Math.min(hi, Math.max(lo, v));
}
export const LIMITS = {
  t: [-90, 60], p: [0, 500], w: [0, 120], dir: [0, 360], depth: [0, 2000], snowf: [0, 500],
};
export function cleanHour(h) {
  if (!h || typeof h !== "object") return null;
  const o = {
    t: num(h.t, ...LIMITS.t), p: num(h.p, ...LIMITS.p), w: num(h.w, ...LIMITS.w), g: num(h.g, ...LIMITS.w),
    dir: num(h.dir, ...LIMITS.dir), cond: CONDS.includes(h.cond) ? h.cond : null,
  };
  // a value that stands for several hours (MET's 6-hour steps): how many, this hour included
  const span = num(h.span, 1, 6);
  if (span !== null && Math.round(span) > 1) o.span = Math.round(span);
  return o.t === null && o.p === null && o.w === null && o.cond === null ? null : o;
}
const SOURCES = ["om", "om-archive", "met", "snapshot"];
/** Normalise a day from any source (or from storage) into the internal shape; null if unusable. */
export function cleanDay(d) {
  if (!d || typeof d !== "object") return null;
  const n = dayNum(d.date);
  if (!Number.isFinite(n)) return null;
  let tmax = num(d.tmax, ...LIMITS.t), tmin = num(d.tmin, ...LIMITS.t);
  if (tmax !== null && tmin !== null && tmin > tmax) [tmax, tmin] = [tmin, tmax];
  let hours = null;
  if (Array.isArray(d.hours)) {
    hours = Array.from({ length: 24 }, (_, i) => cleanHour(d.hours[i]));
    if (hours.every((x) => x === null)) hours = null;
  }
  return {
    date: isoOf(n), n, tmax, tmin, mean: num(d.mean, ...LIMITS.t),
    pr: num(d.pr, ...LIMITS.p), snowf: num(d.snowf, ...LIMITS.snowf), depth: num(d.depth, ...LIMITS.depth),
    wind: num(d.wind, ...LIMITS.w), gust: num(d.gust, ...LIMITS.w), dir: num(d.dir, ...LIMITS.dir),
    cond: CONDS.includes(d.cond) && d.cond !== "moon" ? d.cond : null,
    src: SOURCES.includes(d.src) ? d.src : "snapshot",
    fetchedAt: num(d.fetchedAt, 0, 1e14) ?? 0,
    hours,
  };
}
export const hasData = (d) => !!d && (d.tmax !== null || d.tmin !== null || d.pr !== null);

/** Daily mean: given mean, else mean of a full set of hours, else (max+min)/2. */
export function dailyMean(d) {
  if (!d) return null;
  if (d.mean !== null && d.mean !== undefined) return d.mean;
  const hs = (d.hours || []).filter((h) => h && h.t !== null);
  if (hs.length >= 20) return hs.reduce((s, h) => s + h.t, 0) / hs.length;
  if (d.tmax !== null && d.tmin !== null) return (d.tmax + d.tmin) / 2;
  return null;
}

/* ---------------- merge rules ----------------
 * Past days: archive beats forecast beats snapshot beats MET; equal rank -> newer wins.
 * Today and future: newer fetch wins. Hours are kept if the newcomer has none. */
const RANK = { "om-archive": 3, om: 2, snapshot: 1, met: 0 };
export function preferIncoming(existing, incoming, today) {
  if (!existing || !hasData(existing)) return true;
  if (!hasData(incoming)) return false;
  if (incoming.n < today) {
    const a = RANK[incoming.src] ?? 0, b = RANK[existing.src] ?? 0;
    if (a !== b) return a > b;
  }
  return (incoming.fetchedAt || 0) >= (existing.fetchedAt || 0);
}
export function mergeDay(existing, incoming, today) {
  if (!preferIncoming(existing, incoming, today)) return existing;
  if (!incoming.hours && existing && existing.hours) return { ...incoming, hours: existing.hours };
  return incoming;
}

/* ---------------- weather codes ---------------- */
export function wmoCond(code, isDay = 1) {
  const c = num(code, 0, 99);
  if (c === null) return null;
  let k;
  if (c <= 1) k = "sun";
  else if (c === 2) k = "part";
  else if (c === 3 || c === 45 || c === 48) k = "cloud";
  else if ((c >= 71 && c <= 77) || c === 85 || c === 86) k = "snow";
  else if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95) k = "rain";
  else k = "cloud";
  if (isDay === 0 && (k === "sun" || k === "part")) return "moon";
  return k;
}
/* ---------------- day and night ---------------- */
const RAD = Math.PI / 180;
/** Sun altitude in degrees at instant `ms` (UTC) seen from lat/lon. Low-precision solar ephemeris, good to about 0.1 degree. */
export function sunAltitude(lat, lon, ms) {
  const d = ms / DAY_MS - 10957.5; // days since J2000.0 (2000-01-01 12:00 UTC)
  const g = (357.529 + 0.98560028 * d) * RAD; // mean anomaly
  const q = 280.459 + 0.98564736 * d; // mean longitude
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD; // ecliptic longitude
  const e = (23.439 - 0.00000036 * d) * RAD; // obliquity
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) * 15 * RAD;
  const ha = gmst + lon * RAD - ra;
  const la = lat * RAD;
  return Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha)) / RAD;
}
/** The UTC instant of local clock time `hour`:00 on day `n` in `tz` (IANA, historical offsets included), else a fixed offset. */
export function localHourToUtc(n, hour, tz, offsetSeconds = 0) {
  const wall = n * DAY_MS + hour * 36e5;
  let ms = wall - (Number.isFinite(offsetSeconds) ? offsetSeconds : 0) * 1000;
  if (!(tz && validTimeZone(tz))) return ms;
  for (let i = 0; i < 2; i++) {
    const p = localParts(ms, tz, offsetSeconds);
    ms += wall - (p.n * DAY_MS + p.hour * 36e5 + p.minute * 6e4);
  }
  return ms;
}
/** true if the sun is up (upper limb above the horizon, with refraction) at local `hour`:00 of day `n`; null without a place. */
export function isDaylight(place, n, hour, tz, offsetSeconds = 0) {
  const lat = num(place?.lat, -90, 90), lon = num(place?.lon, -180, 180);
  if (lat === null || lon === null || !Number.isFinite(n)) return null;
  return sunAltitude(lat, lon, localHourToUtc(n, hour, tz, offsetSeconds)) > -0.833;
}
/** Clear or fair sky shows a moon when the sun is down and a sun when it is up, whatever the source said. */
export function dayNightCond(cond, daylight) {
  if (daylight === false && (cond === "sun" || cond === "part")) return "moon";
  if (daylight === true && cond === "moon") return "sun";
  return cond;
}
/** MET Norway symbol_code (e.g. "lightrainshowers_day") -> internal condition. */
export function metCond(symbol) {
  if (typeof symbol !== "string") return null;
  const s = symbol.toLowerCase();
  const night = s.endsWith("_night") || s.endsWith("_polartwilight");
  if (s.includes("snow") || s.includes("sleet")) return "snow";
  if (s.includes("rain") || s.includes("thunder") || s.includes("drizzle")) return "rain";
  if (s.startsWith("clearsky")) return night ? "moon" : "sun";
  if (s.startsWith("fair") || s.startsWith("partlycloudy")) return night ? "moon" : "part";
  if (s.startsWith("cloudy") || s.startsWith("fog")) return "cloud";
  return null;
}
const SEVERITY = { snow: 4, rain: 3, cloud: 2, part: 1, sun: 0, moon: 0 };
const WET = (c) => c === "rain" || c === "snow";
/** Hours with each multi-hour value (MET's 6-hour steps) copied into the empty hours it stands for,
 *  its precipitation shared evenly, so symbol rules count a 6-hour step as six hours. */
export function spreadHours(hours) {
  if (!Array.isArray(hours) || !hours.some((h) => h && h.span > 1)) return hours;
  const out = hours.slice();
  hours.forEach((h, i) => {
    if (!h || !(h.span > 1)) return;
    const end = Math.min(out.length, i + h.span);
    const part = { ...h, p: h.p === null || h.p === undefined ? h.p : h.p / h.span };
    delete part.span;
    out[i] = part;
    for (let j = i + 1; j < end; j++) if (!out[j]) out[j] = part;
  });
  return out;
}

/** A daily condition from hourly ones. `inWindow(hour)` limits it to part of the day (default: all hours). */
export function dayCondFromHours(hours, inWindow = null) {
  const windowed = typeof inWindow === "function";
  if (!windowed) inWindow = () => true;
  const all = (spreadHours(hours) || []).map((h, i) => (h && h.cond && inWindow(i) ? h : null));
  const hs = all.filter(Boolean);
  if (!hs.length) return null;
  const wet = hs.filter((h) => WET(h.cond));
  const wetMm = wet.reduce((s, h) => s + (h.p ?? 0), 0);
  if (wet.length >= 2 || (wet.length === 1 && wetMm >= 1)) return wetType(wet);
  // over the whole day a moon is a clear night and says nothing about the day; inside a window it counts as clear
  const day = windowed ? hs : hs.filter((h) => h.cond !== "moon");
  const pool = day.length ? day : hs;
  const cloud = pool.filter((h) => h.cond === "cloud").length / pool.length;
  const part = pool.filter((h) => h.cond === "part").length / pool.length;
  return cloud > 0.5 ? "cloud" : cloud + part > 0.35 ? "part" : "sun";
}
const wetType = (wet) => (wet.filter((h) => h.cond === "snow").length * 2 >= wet.length ? "snow" : "rain");

/** Below this much precipitation over the whole day, rain or snow outside daylight does not set the day's symbol. */
export const NIGHT_WET_MM = 5;
const DAY_SYMBOL_CACHE = new WeakMap(); // day object -> { key, hours, cond }
const MASKS = new Map(); // "lat,lon,tz,offset,n" -> 24 booleans (or null) for "the sun is up at hour i"
function daylightMask(place, n, tz, offsetSeconds) {
  const key = `${place?.lat},${place?.lon},${tz},${offsetSeconds},${n}`;
  let m = MASKS.get(key);
  if (!m) {
    m = Array.from({ length: 24 }, (_, i) => isDaylight(place, n, i, tz, offsetSeconds));
    if (MASKS.size >= 4000) MASKS.delete(MASKS.keys().next().value); // oldest first
    MASKS.set(key, m);
  }
  return m;
}
/**
 * The symbol shown for a whole day, chosen the way Yr and SMHI do: from the hours the sun is up, so
 * two cloudy hours after midnight do not grey out a sunny day. Rain or snow wins when it matters:
 * at least two wet daylight hours, one wet hour with 1 mm or more, or 5 mm or more over the whole day
 * even if it fell at night (then from the wet hours, else the source's wet daily code, else by
 * temperature), so a large amount in the mm column never sits next to a sun. Without the sun's hours
 * (no place, polar night, sparse data) the window is 06–17 local time; without hours at all, the
 * source's own daily code (`d.cond`) stands.
 */
export function daySymbol(d, place, tz, offsetSeconds = 0) {
  if (!d) return null;
  if (!Array.isArray(d.hours)) return d.cond ?? null;
  const key = `${place?.lat},${place?.lon},${tz},${offsetSeconds},${d.pr},${d.cond},${d.tmax}`;
  const hit = DAY_SYMBOL_CACHE.get(d);
  if (hit && hit.key === key && hit.hours === d.hours) return hit.cond;
  const hours = spreadHours(d.hours);
  const withCond = (pred) => hours.reduce((c, h, i) => c + (h && h.cond && pred(i) ? 1 : 0), 0);
  let cond = null;
  if (withCond(() => true) >= 3) {
    const sun = daylightMask(place, d.n, tz, offsetSeconds);
    const lit = (i) => sun[i] === true;
    const inWindow = withCond(lit) >= 3 ? lit : (i) => i >= 6 && i <= 17;
    cond = dayCondFromHours(hours, inWindow);
  }
  if (!WET(cond) && d.pr !== null && d.pr >= NIGHT_WET_MM) {
    const wet = hours.filter((h) => h && WET(h.cond));
    cond = wet.length ? wetType(wet) : WET(d.cond) ? d.cond : d.tmax !== null && d.tmax <= 0 ? "snow" : "rain";
  }
  cond = cond ?? d.cond ?? null;
  DAY_SYMBOL_CACHE.set(d, { key, hours: d.hours, cond });
  return cond;
}
export const maxSeverity = (a, b) => ((SEVERITY[a] ?? -1) >= (SEVERITY[b] ?? -1) ? a : b);

/* ---------------- insights ---------------- */
/** Days in a row up to and including `n` whose daily mean is below 0, and the freezing degree days. */
export function frostStreak(getDay, n, maxBack = 150) {
  let days = 0, fdd = 0, complete = true;
  for (let i = n; i > n - maxBack; i--) {
    const m = dailyMean(getDay(i));
    if (m === null) { complete = days === 0 ? true : false; break; }
    if (m < 0) { days++; fdd += -m; } else break;
  }
  return { days, fdd, complete };
}
/** Rough black-ice thickness on a small lake, Stefan's law h ≈ 2.4·√FDD cm, capped. */
export const iceEstimate = (fdd) => Math.min(40, 2.4 * Math.sqrt(Math.max(0, fdd)));

/* ---------------- normals ---------------- */
// Slots 0..365 index a leap-year calendar so 29 Feb has its own place.
const LEAP_START = Date.UTC(2000, 0, 1);
export function slotOf(n) {
  const d = dt(n);
  return Math.round((Date.UTC(2000, d.getUTCMonth(), d.getUTCDate()) - LEAP_START) / DAY_MS);
}
export const mmddOf = (n) => isoOf(n).slice(5);
/** Mean of the same calendar day over the years given, smoothed over ±3 days. Returns { "MM-DD": °C }. */
export function computeNormals(times, means, window = 3) {
  const sum = new Float64Array(366), cnt = new Uint32Array(366);
  if (!Array.isArray(times) || !Array.isArray(means)) return {};
  for (let i = 0; i < times.length; i++) {
    const n = dayNum(times[i]), v = num(means[i], ...LIMITS.t);
    if (!Number.isFinite(n) || v === null) continue;
    const s = slotOf(n);
    sum[s] += v; cnt[s]++;
  }
  const out = {};
  for (let s = 0; s < 366; s++) {
    let S = 0, C = 0;
    for (let k = -window; k <= window; k++) { const j = (s + k + 366) % 366; S += sum[j]; C += cnt[j]; }
    if (C) out[isoOf(dayNum("2000-01-01") + s).slice(5)] = Math.round((S / C) * 10) / 10;
  }
  return out;
}
export function normalFor(normals, n) {
  if (!normals) return null;
  const v = normals[mmddOf(n)];
  return num(v, ...LIMITS.t);
}
export function cleanNormals(obj) {
  if (!obj || typeof obj !== "object") return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/^\d{2}-\d{2}$/.test(k) && Number.isFinite(dayNum("2000-" + k))) {
      const x = num(v, ...LIMITS.t);
      if (x !== null) out[k] = x;
    }
  }
  return Object.keys(out).length >= 300 ? out : null;
}

/** The three insight cards under the hourly table. */
export function insights(n, getDay, normals) {
  const d = getDay(n);
  const out = [];
  const fr = frostStreak(getDay, n);
  const atLeast = fr.complete ? "" : "minst ";
  if (fr.days >= 3) {
    out.push({ cls: "alert wide", k: "Is på sjön", v: `${atLeast}${fr.days} dygn i rad under noll`,
      s: `Grov uppskattning: ~${fmt(iceEstimate(fr.fdd))} cm kärnis på mindre sjöar. Kontrollera alltid isen på plats.` });
  } else if (dailyMean(d) === null) {
    out.push({ cls: "wide", k: "Is på sjön", v: "Uppgift saknas", s: "Ingen temperatur för dagen." });
  } else {
    out.push({ cls: "wide", k: "Is på sjön", v: fr.days ? `${fr.days} dygn under noll` : "Ingen köldperiod",
      s: fr.days ? "För kort period för att isen ska hinna lägga sig." : "Dygnsmedel över noll. Ingen ny is bildas." });
  }
  const l = landmarkAt(n), jul = !!(l && l.kind === "jul");
  const depth = d ? d.depth : null, snowf = d ? d.snowf : null;
  out.push({
    cls: depth !== null && depth >= 1 ? "yes" : "",
    k: jul ? "Vit jul?" : "Snö på marken",
    v: depth === null ? "Uppgift saknas" : depth >= 1 ? (jul ? `Ja, ${fmt(depth)} cm` : `${fmt(depth)} cm`) : jul ? "Nej, grön jul" : "Barmark",
    s: snowf !== null && snowf > 0.3 ? `${fmt(snowf, 1)} cm nysnö` : snowf === null ? "Nysnö okänd" : "Ingen nysnö",
  });
  const mean = dailyMean(d), nm = normalFor(normals, n);
  if (mean === null || nm === null) {
    out.push({ cls: "", k: "Mot det normala", v: "–", s: nm === null ? "Normalvärde saknas" : "Temperatur saknas" });
  } else {
    const diff = mean - nm;
    out.push({ cls: "", k: "Mot det normala", v: `${diff > 0.05 ? "+" : ""}${fmt(diff, 1)}°`,
      s: Math.abs(diff) < 1 ? "Som vanligt för datumet" : diff < 0 ? "Kallare än normalt" : "Varmare än normalt" });
  }
  return out;
}

/* ---------------- header label ---------------- */
export function headerLabel(anchor, today) {
  const last = anchor + SPAN - 1;
  const l = landmarks(anchor, last)[0];
  if (anchor === today) return { text: "Prognos 10 dagar", past: false };
  if (last < today) return { text: (l ? `${l.name} · ` : "") + rel(anchor, today).toLowerCase(), past: true };
  if (anchor < today) return { text: "Uppmätt och prognos", past: false };
  return { text: "Prognos", past: false };
}

/* ---------------- places ---------------- */
export function haversineKm(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
export function cleanText(s, max = 80) {
  if (typeof s !== "string") return "";
  // strip control characters; rendering always goes through textContent anyway
  return s.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, "").trim().slice(0, max);
}
export function cleanPlace(p) {
  if (!p || typeof p !== "object") return null;
  const lat = num(p.lat, -90, 90), lon = num(p.lon, -180, 180);
  if (lat === null || lon === null || (typeof p.lat !== "number" && typeof p.lat !== "string")) return null;
  const name = cleanText(p.name) || "Okänd plats";
  return {
    id: `${lat.toFixed(2)},${lon.toFixed(2)}`,
    name, region: cleanText(p.region, 80), lat, lon,
    timezone: validTimeZone(p.timezone) ? p.timezone : null,
  };
}
export const STOCKHOLM = cleanPlace({ name: "Stockholm", region: "Sverige", lat: 59.3293, lon: 18.0686, timezone: "Europe/Stockholm" });
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/* ---------------- snapshot ---------------- */
/** Validate a snapshot document. Returns { generatedAt, place, days, normals } or throws. */
export function readSnapshot(doc) {
  if (!doc || typeof doc !== "object" || doc.schema !== 1) throw new Error("snapshot: wrong schema");
  const generatedAt = Date.parse(doc.generatedAt);
  if (!Number.isFinite(generatedAt)) throw new Error("snapshot: no generatedAt");
  const place = cleanPlace(doc.place);
  if (!place || !SLUG_RE.test(doc.place.slug || "")) throw new Error("snapshot: bad place");
  if (!Array.isArray(doc.days) || doc.days.length < 1 || doc.days.length > 1000) throw new Error("snapshot: bad days");
  const days = doc.days.map((d) => cleanDay({ ...d, src: "snapshot", fetchedAt: generatedAt })).filter(hasData);
  if (!days.length) throw new Error("snapshot: no usable days");
  return { generatedAt, place: { ...place, slug: doc.place.slug }, days, normals: cleanNormals(doc.normals) };
}

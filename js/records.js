// Weather records for a place ("topplistan"): warmest, coldest, rainiest, snowiest day, deepest snow, whitest
// julafton, windiest day. Pure: no DOM, no fetch. Built from Open-Meteo's ERA5 archive, daily values, 1940 to
// about a week ago. Snow depth is the one value the day view takes from an SMHI station where one is near, so
// the snow-depth lists take it from there too (see withMeasured), and a record and its day agree.
//
// The range is fetched in five-year chunks, newest first, so the list shows after the first answer
// and a failure keeps what came before. Each chunk is reduced to a short top list per category and only
// that is stored; a chunk whose years are over never changes and is not fetched again.
import { dayNum, dn, dt, num, LIMITS, START_N } from "./model.js";

export const RECORDS_START_YEAR = dt(START_N).getUTCFullYear(); // 1940, ERA5's first year
export const CHUNK_YEARS = 5;
export const TOP_N = 5;
/** Two entries in one list are at least this many days apart, so one heat wave is one entry. */
export const MIN_GAP_DAYS = 7;
/** Candidates kept per chunk and category: enough for TOP_N after spacing across chunk borders. */
const KEEP = 12;
const EDGE_KEEP = 6;
/** A number inside [lo, hi], else null. */
function strict(x, lo, hi) {
  const v = num(x, -Infinity, Infinity);
  return v !== null && v >= lo && v <= hi ? v : null;
}
/** The open (current) chunk is fetched again when its stored copy is this old. */
export const OPEN_CHUNK_TTL_MS = 7 * 864e5;
export const RECORDS_DAILY = "temperature_2m_max,temperature_2m_min,rain_sum,snowfall_sum,snow_depth_max,wind_gusts_10m_max";

const isJulafton = (n) => { const d = dt(n); return d.getUTCMonth() === 11 && d.getUTCDate() === 24; };

/** dir 1 = highest first, -1 = lowest first. `min` drops values that are not worth a place (0 mm rain). */
export const CATS = [
  { id: "warm", title: "Varmaste dagen", field: "tmax", dir: 1, unit: "°", digits: 1, limit: LIMITS.t },
  { id: "cold", title: "Kallaste dagen", field: "tmin", dir: -1, unit: "°", digits: 1, limit: LIMITS.t },
  { id: "rain", title: "Regnigaste dagen", field: "rain", dir: 1, unit: "mm regn", digits: 1, limit: LIMITS.p, min: 0.1 },
  { id: "snow", title: "Snöigaste dagen", field: "snowf", dir: 1, unit: "cm nysnö", digits: 0, limit: LIMITS.snowf, min: 0.5 },
  // snow lies for weeks: one entry per winter, not five days of the same snow cover
  { id: "depth", title: "Djupaste snön", field: "depth", dir: 1, unit: "cm snö", digits: 0, limit: LIMITS.depth, min: 1, gap: 120 },
  { id: "xmas", title: "Vitaste julafton", field: "depth", dir: 1, unit: "cm snö", digits: 0, limit: LIMITS.depth, min: 1, only: isJulafton },
  { id: "gust", title: "Blåsigaste dagen", field: "gust", dir: 1, unit: "m/s i byar", digits: 0, limit: LIMITS.w },
];
const CAT_IDS = CATS.map((c) => c.id);

/** The five-year chunks from 1940 to `last` (inclusive day number), newest first. */
export function chunksUntil(last) {
  const out = [];
  const lastYear = dt(last).getUTCFullYear();
  for (let y = RECORDS_START_YEAR; y <= lastYear; y += CHUNK_YEARS) {
    const from = dn(y, 0, 1), end = dn(y + CHUNK_YEARS - 1, 11, 31);
    out.push({ key: String(y), from, to: Math.min(end, last), complete: end <= last });
  }
  return out.reverse();
}

const gapOf = (cat) => cat.gap ?? MIN_GAP_DAYS;

/** Sort by value (best first, the newer day on a tie), then keep entries at least the category's gap apart. */
export function pickTop(entries, cat, n = TOP_N) {
  const sorted = entries.slice().sort((a, b) => cat.dir * (b.v - a.v) || b.n - a.n);
  const out = [];
  for (const e of sorted) {
    if (out.some((o) => Math.abs(o.n - e.n) < gapOf(cat))) continue;
    out.push(e);
    if (out.length >= n) break;
  }
  return out;
}

/**
 * Reduce one archive answer (daily values) to candidate lists per category.
 * Untrusted input: shapes checked; values outside the plausible range and days outside [from, to] are dropped
 * (not clamped: a clamped value would invent a record). Returns null when the answer has no usable shape;
 * { days: 0 } when it has dates but no values (ERA5's newest days can still be empty).
 */
export function summarizeChunk(json, from, to) {
  if (!json || typeof json !== "object" || Array.isArray(json) || json.error) return null;
  const d = json.daily;
  const times = d && Array.isArray(d.time) ? d.time : [];
  if (!times.length || times.length > 2000) return null;
  const col = (k) => (Array.isArray(d[k]) ? d[k] : []);
  const src = {
    tmax: col("temperature_2m_max"), tmin: col("temperature_2m_min"), rain: col("rain_sum"),
    snowf: col("snowfall_sum"), depth: col("snow_depth_max"), gust: col("wind_gusts_10m_max"),
  };
  const cand = Object.fromEntries(CAT_IDS.map((id) => [id, []]));
  let days = 0, last = null;
  for (let i = 0; i < times.length; i++) {
    const n = typeof times[i] === "string" ? dayNum(times[i]) : NaN;
    if (!Number.isFinite(n) || n < from || n > to) continue;
    let any = false;
    for (const c of CATS) {
      if (c.only && !c.only(n)) continue;
      let raw = src[c.field][i];
      if (c.field === "depth" && raw !== null && raw !== undefined) raw = Number(raw) * 100; // metres -> cm
      const v = strict(raw, ...c.limit);
      if (v === null) continue;
      any = true;
      if (c.min !== undefined && v < c.min) continue;
      cand[c.id].push({ n, v });
    }
    if (any) { days++; last = last === null ? n : Math.max(last, n); }
  }
  const lists = {};
  for (const c of CATS) lists[c.id] = reduceCandidates(cand[c.id], c, from, to);
  return { lists, days, last };
}

/** Re-validate a stored records object (it comes back from IndexedDB). Returns { chunks } or null. */
export function cleanRecords(obj) {
  if (!obj || typeof obj !== "object" || obj.v !== 1 || !obj.chunks || typeof obj.chunks !== "object") return null;
  const chunks = {};
  for (const [key, c] of Object.entries(obj.chunks).slice(0, 40)) {
    if (!/^\d{4}$/.test(key) || !c || typeof c !== "object") continue;
    // stored before a category existed: its lists are shown and the block is fetched whole once more, so the
    // new list covers every year
    const refetch = c.refetch === true || !CATS.every((cat) => c.lists && typeof c.lists === "object" && cat.id in c.lists);
    const lists = {};
    for (const cat of CATS) {
      const l = Array.isArray(c.lists?.[cat.id]) ? c.lists[cat.id].slice(0, KEEP + EDGE_KEEP) : [];
      lists[cat.id] = l
        .map((e) => ({ n: strict(e?.n, START_N, 200000), v: strict(e?.v, ...cat.limit) }))
        .filter((e) => e.n !== null && e.v !== null && Number.isInteger(e.n));
    }
    chunks[key] = {
      lists,
      last: strict(c.last, START_N, 200000),
      at: num(c.at, 0, 1e14) ?? 0,
      complete: c.complete === true && !refetch,
      refetch,
      days: num(c.days, 0, 4000) ?? 0,
    };
  }
  return { v: 1, chunks };
}

/** Does this chunk need a fetch? Complete chunks never again; the open one after OPEN_CHUNK_TTL_MS. */
export function chunkStale(stored, chunk, now) {
  if (!stored || stored.refetch) return true;
  if (stored.complete) return false;
  // its years ended: one top-up right away (stored before the end), then at most daily until its last days are in
  if (chunk.complete) return stored.at < (chunk.to + 1) * 864e5 || now - stored.at > 864e5;
  return now - stored.at > OPEN_CHUNK_TTL_MS && (stored.last ?? 0) < chunk.to;
}

/**
 * The candidates a block keeps for one category: the best KEEP spaced, plus the best unspaced days near the
 * block's edges. A neighbour across the border may beat the day that suppressed them here, and the final
 * spacing over all blocks must still be able to pick them. (A suppressor can sit up to MIN_GAP_DAYS − 1
 * inside the edge and suppress as far again, hence 2·gap − 1.)
 */
export function reduceCandidates(cands, cat, from, to) {
  const spaced = pickTop(cands, cat, KEEP);
  const W = 2 * gapOf(cat) - 1;
  const edge = cands.filter((e) => (e.n - from < W || to - e.n < W) && !spaced.includes(e));
  edge.sort((a, b) => cat.dir * (b.v - a.v) || b.n - a.n);
  return [...spaced, ...edge.slice(0, EDGE_KEEP)];
}

/** A stored block's candidates plus those of its newest days, reduced by the same rule as a fresh block. */
export function mergeLists(a, b, from, to) {
  const out = {};
  for (const c of CATS) {
    const byDay = new Map([...(a?.[c.id] || []), ...(b?.[c.id] || [])].map((e) => [e.n, e])); // a day fetched again wins
    out[c.id] = reduceCandidates([...byDay.values()], c, from, to);
  }
  return out;
}

/**
 * The view: final top lists over every stored chunk, and which years they cover.
 * `chunks` = stored chunks keyed by start year; `plan` = chunksUntil(...).
 */
export function recordsView(stored, plan, measured = null) {
  const have = plan.filter((c) => stored?.chunks?.[c.key]);
  const lists = {};
  for (const cat of CATS) {
    const model = have.flatMap((c) => stored.chunks[c.key].lists[cat.id] || []);
    lists[cat.id] = pickTop(withMeasured(model, cat, measured?.[cat.field]), cat);
  }
  const years = have.map((c) => +c.key);
  const lastN = Math.max(...have.map((c) => stored.chunks[c.key].last ?? c.from), -Infinity);
  return {
    lists,
    chunksDone: have.length,
    chunksAll: plan.length,
    fromYear: years.length ? Math.min(...years) : null,
    toYear: Number.isFinite(lastN) ? dt(lastN).getUTCFullYear() : null,
    through: Number.isFinite(lastN) ? lastN : null,
    complete: have.length === plan.length,
    measured: CATS.some((cat) => measured?.[cat.field]?.size > 0),
    // older years still to come (not just the newest block): the sheet then says "än så länge"
    olderMissing: have.length > 0 && plan.some((c) => !stored.chunks[c.key] && c.from < Math.min(...have.map((h) => h.from))),
  };
}


/**
 * A category's candidates with measured station values in place of the model's, the rule the day view uses:
 * a day the station measured counts with its measured value (also when the model left it out), every other
 * day keeps the model's. `measured` is a Map day number -> value, or null for none.
 */
export function withMeasured(model, cat, measured) {
  if (!measured || !measured.size) return model;
  const out = model.filter((e) => !measured.has(e.n));
  for (const [n, raw] of measured) {
    if (cat.only && !cat.only(n)) continue;
    const v = strict(raw, ...cat.limit);
    if (v === null || (cat.min !== undefined && v < cat.min)) continue;
    out.push({ n, v });
  }
  return out;
}

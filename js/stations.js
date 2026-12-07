// Measured values from SMHI stations, layered over the model days.
//  - "Just nu": the latest hour from every station (4 calls, at most once per 10 min).
//  - Past days: per parameter, the nearest station within 30 km that reported it (the next one when the
//    nearest has no value that day); its series is fetched lazily (latest-months JSON for the last
//    ~140 days, the corrected-archive CSV for older days) and kept in IndexedDB. A failed series is not
//    asked for again for 10 minutes. Anything missing falls back to the model (Open-Meteo / ERA5).
import { DAY_MS, hasData, haversineKm, isoOf, localHourToUtc, localParts } from "./model.js";
import * as smhi from "./providers/smhi.js";

export const LIST_TTL_MS = 24 * 3600e3;
export const NOW_TTL_MS = 10 * 60e3;
export const MONTHS_TTL_MS = 6 * 3600e3;
export const MONTHS_SPAN_DAYS = 140; // days this recent are looked up in latest-months (it covers about four months)
export const ARCHIVE_AFTER_DAYS = 100; // days older than this are looked up in the corrected archive (it lags ~3 months)
export const ARCHIVE_TTL_MS = 30 * 864e5;
export const FAIL_RETRY_MS = 10 * 60e3; // a failed series or station list is not asked for again before this
export const MAX_CANDIDATES = 3; // stations tried per parameter and day, nearest first
const G = "_smhi"; // cache namespace shared by all places
const FIELD = { [smhi.P.tmax]: "tmax", [smhi.P.tmin]: "tmin", [smhi.P.pr]: "pr", [smhi.P.depth]: "depth", [smhi.P.mean]: "mean" };

export class StationLayer {
  constructor({ net, cache, now = () => Date.now(), base = "./", log = () => {}, providers = smhi }) {
    Object.assign(this, { net, cache, now, base, log, smhi: providers });
    this.series = new Map(); // `${p}:${id}:${period}` -> { at, values: Map, last }
    this.failedAt = new Map(); // series key -> ms of the last failure
    this.place = null;
  }
  async safe(fn, fb = null) { try { return await fn(); } catch (e) { this.log("smhi-cache", e); return fb; } }

  setPlace(place, tz) {
    this.place = place; this.tz = tz;
    this.memo = new Map();
    this._near = null;
    this.obs = null; this._obsP = null;
    this.status = null;
  }
  setTz(tz) { if (tz !== this.tz) { this.tz = tz; this.series.clear(); this.memo = new Map(); } }

  /** The station list: same-origin file, cached 24 h; a stale copy is better than none. */
  async list() {
    if (this._list && this.now() - this._list.at < LIST_TTL_MS) return this._list.stations;
    const cached = await this.safe(() => this.cache.getMeta(G, "stations"));
    let stations = null;
    if (cached) { try { stations = this.smhi.readStationList(cached.doc); } catch { /* re-fetch */ } }
    if (stations && this.now() - cached.at < LIST_TTL_MS) { this._list = { at: cached.at, stations }; return stations; }
    if (!stations && this._listFailAt && this.now() - this._listFailAt < FAIL_RETRY_MS) return null;
    if (!this._listP) {
      this._listP = (async () => {
        try {
          const doc = await this.net.getJSON(`${this.base}data/smhi-stations.json`);
          const s = this.smhi.readStationList(doc);
          await this.safe(() => this.cache.setMeta(G, "stations", { at: this.now(), doc }));
          this._list = { at: this.now(), stations: s };
          return s;
        } catch (e) {
          this.log("smhi-list", e);
          this._listFailAt = this.now();
          if (stations) this._list = { at: this.now() - LIST_TTL_MS + 600e3, stations }; // retry in 10 min
          return stations;
        } finally { this._listP = null; }
      })();
    }
    return this._listP;
  }

  /** Stations within reach of the current place, sorted by distance (computed once per place and list). */
  near() {
    if (!this._list || !this.place) return [];
    if (this._near && this._near.list === this._list.stations) return this._near.stations;
    const stations = this._list.stations
      .map((s) => ({ s, km: haversineKm(this.place, s) }))
      .filter((x) => x.km <= this.smhi.MAX_KM)
      .sort((a, b) => a.km - b.km)
      .map((x) => ({ ...x.s, km: x.km }));
    this._near = { list: this._list.stations, stations };
    return stations;
  }

  /* ---------- just nu ---------- */
  /** Latest measured values near the place, or null. Fetches at most once per 10 minutes. */
  async observeNow() {
    const place = this.place;
    const fresh = (c) => c && this.now() - c.at < NOW_TTL_MS;
    if (!fresh(this._latest)) {
      const c = await this.safe(() => this.cache.getMeta(G, "latest"));
      if (fresh(c)) this._latest = c;
    }
    if (!fresh(this._latest)) {
      if (!this._obsP) {
        this._obsP = (async () => {
          const lists = {};
          // temperature is required, wind is a bonus
          lists[smhi.P.t] = await this.smhi.latestHour(this.net, smhi.P.t);
          const rest = await Promise.allSettled([smhi.P.wind, smhi.P.gust, smhi.P.dir].map((p) => this.smhi.latestHour(this.net, p)));
          [smhi.P.wind, smhi.P.gust, smhi.P.dir].forEach((p, i) => { if (rest[i].status === "fulfilled") lists[p] = rest[i].value; });
          this._latest = { at: this.now(), lists };
          await this.safe(() => this.cache.setMeta(G, "latest", this._latest));
        })().catch((e) => { this.log("smhi-now", e); this._latest = { at: this.now() - NOW_TTL_MS + 120e3, lists: this._latest?.lists || {}, failed: true }; })
          .finally(() => { this._obsP = null; });
      }
      await this._obsP;
    }
    if (this.place !== place) return null;
    this.obs = this._latest ? this.smhi.observedNow(this._latest.lists, place, this.now()) : null;
    return this.obs;
  }

  /* ---------- past days ---------- */
  key(p, id, period) { return `${p}:${id}:${period}`; }

  /** Where day n is looked up: latest-months for recent days, the archive for older ones (both in the overlap). */
  periods(p, n, today) {
    const out = [];
    // hourly parameters read the archive only where the table says so (see smhi.HOURLY)
    if (n < today - ARCHIVE_AFTER_DAYS && (smhi.HOURLY.get(p)?.archive ?? true)) out.push("archive");
    if (n >= today - MONTHS_SPAN_DAYS) out.push("months");
    return out;
  }
  // hourly precipitation: only the nearest station (its archive can be large, and many stations have gaps)
  // (near() is sorted by distance and carries km, so this is stationsFor without recomputing distances: the
  // records ask for every day since 1940)
  candidates(p, n) {
    const max = p === smhi.P.prh ? 1 : MAX_CANDIDATES, out = [];
    for (const s of this.near()) {
      const r = s.p[p];
      if (!r || n < r[0] || n > r[1] + 1) continue;
      out.push(s);
      if (out.length >= max) break;
    }
    return out;
  }
  value(p, id, n, today) {
    const iso = isoOf(n);
    for (const period of this.periods(p, n, today)) {
      const v = this.series.get(this.key(p, id, period))?.values.get(iso);
      if (v !== undefined && v !== null && (!smhi.HOURLY.has(p) || hourlyOk(p, v, this.hoursIn(n)))) return v;
    }
    return null;
  }
  /** Clock hours in local day n: 24, 23 on the spring DST day (25 in autumn, which the 24 slots hold as 24). */
  hoursIn(n) {
    const k = `${this.tz}|${n}`;
    let h = this._hoursIn?.get(k);
    if (h === undefined) {
      if (!this._hoursIn || this._hoursIn.size > 5000) this._hoursIn = new Map();
      h = Math.min(24, Math.round((localHourToUtc(n + 1, 0, this.tz) - localHourToUtc(n, 0, this.tz)) / 36e5));
      this._hoursIn.set(k, h);
    }
    return h;
  }
  failedRecently(k) { const t = this.failedAt.get(k); return t !== undefined && this.now() - t < FAIL_RETRY_MS; }

  /** A series is stale after its TTL, or (archive) when a day after its last date is wanted and it is a day old. */
  stale(period, rec, needIso) {
    const age = this.now() - rec.at;
    if (age >= (period === "months" ? MONTHS_TTL_MS : ARCHIVE_TTL_MS)) return true;
    return period === "archive" && !!needIso && (!rec.last || rec.last < needIso) && age >= 864e5;
  }

  async loadSeries(p, id, period, needIso = null) {
    const k = this.key(p, id, period);
    const sk = "s:" + k + ":" + (this.tz || "");
    const mem = this.series.get(k);
    if (mem && !this.stale(period, mem, needIso)) return mem.values;
    const stored = mem ? null : await this.safe(() => this.cache.getMeta(G, sk));
    const old = mem || (stored ? { at: stored.at, values: new Map(Object.entries(stored.values)), last: stored.last ?? lastKey(stored.values) } : null);
    if (stored && old) this.series.set(k, old);
    if (old && !this.stale(period, old, needIso)) return old.values;
    if (this._failed || this.failedRecently(k)) { this._incomplete = true; return old?.values || null; }
    try {
      let values;
      try {
        values = period === "months"
          ? await this.smhi.monthsSeries(this.net, p, id, this.tz)
          : await this.smhi.archiveSeries(this.net, p, id, this.tz);
      } catch (e) {
        // 404: the station has no such series; stored as empty, so it is asked for again only after its TTL
        if (!(e && e.kind === "http" && e.status === 404)) throw e;
        values = new Map();
      }
      const at = this.now(), last = lastKey(values);
      this.series.set(k, { at, values, last });
      this.failedAt.delete(k);
      await this.safe(() => this.cache.setMeta(G, sk, { at, last, values: Object.fromEntries(values) }));
      return values;
    } catch (e) {
      this.log("smhi-series", e);
      this.failedAt.set(k, this.now());
      this._failed = true; // stop for this round; the model stays in place
      return old?.values || null;
    }
  }

  /** Fetch what is needed to overlay measured values on past days in [from, to] (for `params`, by default all
   *  of them). Runs one at a time, so the records and the day view never fetch the same series twice. Never rejects. */
  ensure(from, to, today, params = smhi.HISTORY_PARAMS) {
    const run = (this._queue || Promise.resolve()).then(() => this._ensure(from, to, today, params));
    this._queue = run.catch(() => {});
    return run;
  }
  async _ensure(from, to, today, params) {
    const place = this.place;
    this.status = null; // set to "ok" only when every series it needed is in (the records keep only such a result)
    this._incomplete = false;
    to = Math.min(to, today - 1);
    if (to < from) return false;
    if (!(await this.list()) || this.place !== place) return false;
    if (!this.near().length) { this.status = "ok"; return false; } // outside Sweden or no station nearby: the model it is
    this._failed = false;
    let changed = false;
    const tried = new Set();
    // round 1: the nearest station for every parameter and day (refreshes what is stale);
    // later rounds: the next station where the nearer ones had no value that day
    for (let round = 0; round < MAX_CANDIDATES && !this._failed; round++) {
      const jobs = new Map(); // key -> [p, id, period, needIso]
      for (const p of params) {
        for (let n = from; n <= to; n++) {
          const cands = this.candidates(p, n);
          let st = null;
          if (round === 0) st = cands[0];
          else {
            for (const c of cands) {
              if (this.value(p, c.id, n, today) !== null) break;
              if (this.periods(p, n, today).some((per) => !tried.has(this.key(p, c.id, per)))) { st = c; break; }
            }
          }
          if (!st) continue;
          for (const period of this.periods(p, n, today)) {
            const k = this.key(p, st.id, period);
            if (tried.has(k)) continue;
            const prev = jobs.get(k);
            // the archive is refreshed for a missing day only when latest-months does not cover that day
            const iso = period === "archive" && n >= today - MONTHS_SPAN_DAYS ? null : isoOf(n);
            jobs.set(k, [p, st.id, period, prev && (iso === null || (prev[3] && prev[3] > iso)) ? prev[3] : iso]);
          }
        }
      }
      if (!jobs.size) break;
      for (const [k, [p, id, period, needIso]] of jobs) {
        tried.add(k);
        const before = this.series.get(k);
        const v = await this.loadSeries(p, id, period, needIso);
        if (this.place !== place) return false;
        if (v && this.series.get(k) !== before) changed = true;
        if (this._failed) break;
      }
    }
    if (changed) this.memo = new Map();
    this.status = this._failed ? "failed" : this._incomplete ? "partial" : "ok";
    return changed;
  }

  /** The measured value of parameter p on past day n (sync, from what is loaded): the nearest station that
   *  has one, as the day view takes it. Null when none does. */
  measured(p, n, today) {
    if (n >= today || !this._list || !this.place) return null;
    for (const st of this.candidates(p, n)) {
      const v = this.value(p, st.id, n, today);
      if (v !== null) return { v, st };
    }
    return null;
  }
  /** Measured values of parameter p over past days [from, to]: day number -> value. */
  measuredDays(p, from, to, today) {
    const out = new Map();
    for (let n = from; n <= Math.min(to, today - 1); n++) { const m = this.measured(p, n, today); if (m) out.set(n, m.v); }
    return out;
  }

  /** Measured fields for past day n (sync, from what is loaded), or null. */
  dayFields(n, today) {
    if (n >= today || !this._list || !this.place) return null;
    if (this.memo.has(n)) return this.memo.get(n);
    const out = { src: {} };
    let any = false;
    for (const p of smhi.HISTORY_PARAMS) {
      const m = this.measured(p, n, today);
      if (m) {
        const { v, st } = m;
        const s = { name: st.name, km: Math.round(st.km * 10) / 10 };
        const hourly = smhi.HOURLY.get(p);
        if (hourly) { (out.hourly ||= {})[hourly.field] = v; (out.src.hourly ||= {})[hourly.field] = s; }
        else { out[FIELD[p]] = v; out.src[FIELD[p]] = s; }
        any = true;
      }
    }
    // a nearby daily sum beats hourly values from a station much farther away
    if (out.hourly?.p && out.src.pr && out.src.hourly.p.km > out.src.pr.km + PRH_EXTRA_KM) { delete out.hourly.p; delete out.src.hourly.p; }
    if (out.pr !== undefined && !out.hourly?.p) out.prFrom = localParts(n * DAY_MS + 6 * 36e5, this.tz).hour; // 06 UTC in local time
    const res = any ? out : null;
    this.memo.set(n, res);
    return res;
  }
}

/** Enough hours of a day, as smhi.HOURLY says: a number, or "all" = every hour the day has (23 on the spring
 *  DST day), for amounts summed into the day's total where a gap would keep a model hour. */
const hourlyOk = (p, v, hours = 24) => {
  const need = smhi.HOURLY.get(p).minHours;
  return Array.isArray(v) && v.filter((x) => x !== null).length >= (need === "all" ? hours : need);
};
/** Hourly precipitation from a station much farther away than the one with the daily sum is not used. */
export const PRH_EXTRA_KM = 10;

const lastKey = (values) => { let m = null; for (const k of values instanceof Map ? values.keys() : Object.keys(values)) if (!m || k > m) m = k; return m; };

/** A model day with measured station values laid over it (pure).
 *  `s.hourly` holds the station's hours by hour field ({ t, p, w, g, dir }, see smhi.HOURLY): each measured
 *  value replaces the model's in that hour and is listed in the hour's `m` ({ t: true, … }). The sky is
 *  not measured, so the symbol stays the model's, except that measured rain or dryness corrects it.
 *  Hourly precipitation (a whole day) also gives the day's total, 00–24 local like the model, so the
 *  total and the hours agree; without it the daily 06–06 UTC sum stays (`prKind: "daily"`). Wind and
 *  gusts measured in every hour give the day's max the same way. */
export function overlayStation(day, n, s) {
  if (!s) return day;
  const base = day || { date: isoOf(n), n, tmax: null, tmin: null, mean: null, pr: null, snowf: null, depth: null, wind: null, gust: null, dir: null, cond: null, src: "smhi", fetchedAt: 0, hours: null }; // no model day behind it
  const src = { ...s.src };
  const o = { ...base, stn: src };
  for (const f of ["tmax", "tmin", "pr", "depth", "mean"]) if (s[f] !== undefined && s[f] !== null) o[f] = s[f];
  if (o.tmax !== null && o.tmin !== null && o.tmin > o.tmax) { o.tmax = base.tmax; o.tmin = base.tmin; } // stations disagree: keep the model pair
  const hourly = Object.entries(s.hourly || {}).filter(([, v]) => Array.isArray(v));
  if (hourly.length) {
    const empty = { t: null, p: null, w: null, g: null, dir: null, cond: null };
    o.hours = Array.from({ length: 24 }, (_, h) => {
      let x = base.hours ? base.hours[h] : null;
      for (const [field, values] of hourly) {
        const v = values[h];
        if (v === null || v === undefined) continue;
        x = { ...(x || empty), [field]: v, m: { ...(x?.m), [field]: true } };
      }
      if (x && x.m?.p) x = { ...x, cond: measuredCond(x.cond ?? null, x.p, x.t ?? o.tmax) };
      // a gust below the wind beside it comes from another station or the model: leave it out
      if (x && (x.m?.w || x.m?.g) && x.w !== null && x.g !== null && x.g < x.w) x = { ...x, g: null };
      return x;
    });
  }
  const whole = (v) => v && v.filter((x) => x !== null && x !== undefined).length >= 23;
  const max = (v) => Math.max(...v.filter((x) => x !== null && x !== undefined));
  if (whole(s.hourly?.w)) o.wind = max(s.hourly.w);
  if (whole(s.hourly?.g)) o.gust = max(s.hourly.g);
  if (s.hourly?.p) {
    o.pr = Math.round(s.hourly.p.reduce((a, v) => a + (v ?? 0), 0) * 10) / 10;
    src.pr = s.src.hourly.p;
    o.prKind = "hourly";
    // the model's new snow cannot exceed the water the station measured in the hours shown as snow (1 mm ≈ 1 cm, generous)
    if (o.snowf !== null && o.snowf !== undefined && o.hours) {
      const snowMm = Math.round(o.hours.reduce((a, h) => a + (h && h.cond === "snow" && h.m?.p ? h.p ?? 0 : 0), 0) * 10) / 10;
      if (o.snowf > snowMm) o.snowf = snowMm;
    }
  } else if (src.pr) { o.prKind = "daily"; o.prFrom = s.prFrom ?? null; } // the 06–06 UTC sum; prFrom: its local start hour
  if (!hasData(o)) return day;
  return o;
}
/** Above this temperature (°C) a wet hour is rain, even where the model says snow. */
export const SNOW_MAX_T = 2;
/** An hour's symbol made to agree with the rain the station measured: rain or snow from 0.2 mm, never wet when dry,
 *  and never snow when the hour is clearly above freezing (a trace under 0.2 mm keeps the model's wet symbol). */
export function measuredCond(cond, p, t) {
  const wet = cond === "rain" || cond === "snow";
  if (p === 0 && wet) return "cloud";
  if (p >= 0.2 && !wet) return t !== null && t <= 0 ? "snow" : "rain";
  if (cond === "snow" && t !== null && t > SNOW_MAX_T) return "rain";
  return cond;
}

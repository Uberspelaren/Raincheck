// Measured values from SMHI stations, layered over the model days.
//  - "Just nu": the latest hour from every station (4 calls, at most once per 10 min).
//  - Past days: per parameter, the nearest station within 30 km that reported it; its series is fetched
//    lazily (latest-months JSON for the last ~4 months, the corrected-archive CSV once for older days)
//    and kept in IndexedDB. Anything missing falls back to the model (Open-Meteo / ERA5).
import { hasData, haversineKm, isoOf } from "./model.js";
import * as smhi from "./providers/smhi.js";

export const LIST_TTL_MS = 24 * 3600e3;
export const NOW_TTL_MS = 10 * 60e3;
export const MONTHS_TTL_MS = 6 * 3600e3;
export const MONTHS_SPAN_DAYS = 100; // latest-months covers about four months
const G = "_smhi"; // cache namespace shared by all places
const FIELD = { [smhi.P.tmax]: "tmax", [smhi.P.tmin]: "tmin", [smhi.P.pr]: "pr", [smhi.P.depth]: "depth", [smhi.P.mean]: "mean" };

export class StationLayer {
  constructor({ net, cache, now = () => Date.now(), base = "./", log = () => {}, providers = smhi }) {
    Object.assign(this, { net, cache, now, base, log, smhi: providers });
    this.series = new Map(); // `${p}:${id}:${period}` -> Map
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
      .map((x) => x.s);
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

  async loadSeries(p, id, period) {
    const k = this.key(p, id, period);
    const mem = this.series.get(k);
    const ttl = period === "months" ? MONTHS_TTL_MS : Infinity;
    if (mem && this.now() - mem.at < ttl) return mem.values;
    const stored = await this.safe(() => this.cache.getMeta(G, "s:" + k + ":" + (this.tz || "")));
    if (stored && this.now() - stored.at < ttl) {
      const values = new Map(Object.entries(stored.values));
      this.series.set(k, { at: stored.at, values });
      return values;
    }
    if (this._failed) return mem?.values || (stored ? new Map(Object.entries(stored.values)) : null);
    try {
      const values = period === "months"
        ? await this.smhi.monthsSeries(this.net, p, id, this.tz)
        : await this.smhi.archiveSeries(this.net, p, id, this.tz);
      const at = this.now();
      this.series.set(k, { at, values });
      await this.safe(() => this.cache.setMeta(G, "s:" + k + ":" + (this.tz || ""), { at, values: Object.fromEntries(values) }));
      return values;
    } catch (e) {
      this.log("smhi-series", e);
      this._failed = true; // stop for this round; the model stays in place
      return stored ? new Map(Object.entries(stored.values)) : null;
    }
  }

  /** Fetch what is needed to overlay measured values on past days in [from, to]. Never rejects. */
  async ensure(from, to, today) {
    const place = this.place;
    to = Math.min(to, today - 1);
    if (to < from) return false;
    if (!(await this.list()) || this.place !== place) return false;
    const stations = this.near();
    if (!stations.length) return false; // outside Sweden or no station nearby: the model it is
    this._failed = false;
    const jobs = new Map(); // key -> [p, id, period]
    for (const p of smhi.HISTORY_PARAMS) {
      for (let n = from; n <= to; n++) {
        const st = this.smhi.nearestStation(stations, place, p, n);
        if (!st) continue;
        const period = n >= today - MONTHS_SPAN_DAYS ? "months" : "archive";
        if (p === smhi.P.t && period === "archive") continue; // hourly archive is several MB: model hours instead
        jobs.set(this.key(p, st.id, period), [p, st.id, period]);
      }
    }
    let changed = false;
    for (const [, [p, id, period]] of jobs) {
      const had = this.series.has(this.key(p, id, period));
      const v = await this.loadSeries(p, id, period);
      if (this.place !== place) return false;
      if (v && !had) changed = true;
    }
    if (changed) this.memo = new Map();
    this.status = this._failed ? "failed" : "ok";
    return changed;
  }

  /** Measured fields for past day n (sync, from what is loaded), or null. */
  dayFields(n, today) {
    if (n >= today || !this._list || !this.place) return null;
    if (this.memo.has(n)) return this.memo.get(n);
    const iso = isoOf(n);
    const out = { src: {} };
    let any = false;
    for (const p of smhi.HISTORY_PARAMS) {
      const st = this.smhi.nearestStation(this.near(), this.place, p, n);
      if (!st) continue;
      const period = n >= today - MONTHS_SPAN_DAYS ? "months" : "archive";
      // the archive and latest-months overlap; try both
      const v = this.series.get(this.key(p, st.id, period))?.values.get(iso) ?? this.series.get(this.key(p, st.id, period === "months" ? "archive" : "months"))?.values.get(iso);
      if (v === undefined || v === null) continue;
      const s = { name: st.name, km: Math.round(st.km * 10) / 10 };
      if (p === smhi.P.t) {
        if (Array.isArray(v) && v.filter((x) => x !== null).length >= 12) { out.hourT = v; out.src.hours = s; any = true; }
      } else { out[FIELD[p]] = v; out.src[FIELD[p]] = s; any = true; }
    }
    const res = any ? out : null;
    this.memo.set(n, res);
    return res;
  }
}

/** A model day with measured station values laid over it (pure). */
export function overlayStation(day, n, s) {
  if (!s) return day;
  const base = day || { date: isoOf(n), n, tmax: null, tmin: null, mean: null, pr: null, snowf: null, depth: null, wind: null, gust: null, dir: null, cond: null, src: "om-archive", fetchedAt: 0, hours: null };
  const o = { ...base, stn: s.src };
  for (const f of ["tmax", "tmin", "pr", "depth", "mean"]) if (s[f] !== undefined && s[f] !== null) o[f] = s[f];
  if (o.tmax !== null && o.tmin !== null && o.tmin > o.tmax) { o.tmax = base.tmax; o.tmin = base.tmin; } // stations disagree: keep the model pair
  if (s.hourT) {
    o.hours = Array.from({ length: 24 }, (_, h) => {
      const m = base.hours ? base.hours[h] : null;
      const t = s.hourT[h];
      if (t === null || t === undefined) return m;
      return { ...(m || { p: null, w: null, g: null, dir: null, cond: null }), t, measured: true };
    });
  }
  if (!hasData(o)) return day;
  return o;
}

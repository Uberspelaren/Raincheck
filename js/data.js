// The fallback chain and the in-memory day map for the current place.
//
// Forecast:  cache (render at once) -> Open-Meteo -> MET Norway -> snapshot -> cache only.
// History:   cache -> Open-Meteo archive by month (lazily) -> snapshot -> "–".
// Normals:   cache -> snapshot -> Open-Meteo archive (30 years, once per place).
// Records:   cache (shown at once) -> Open-Meteo archive in five-year chunks, newest first; a failure keeps what came before.
//            Snow depth: measured at the nearest SMHI station where there is one, like the day view.
// Nothing here throws to the UI: every outcome is a status with a Swedish line.
import { hasData, localParts, mergeDay, monthsBetween, todayIn, validTimeZone, MON, cleanNormals, START_N } from "./model.js";
import * as om from "./providers/openmeteo.js";
import * as met from "./providers/met.js";
import * as snap from "./providers/snapshot.js";
import { StationLayer, overlayStation } from "./stations.js";
import { P as SMHI_P } from "./providers/smhi.js";
import { chunksUntil, chunkStale, cleanRecords, mergeLists, recordsView, RECORDS_START_YEAR as RECORDS_FIRST_YEAR } from "./records.js";

export const FORECAST_TTL_MS = 3600e3;
export const MET_TTL_MS = 30 * 60e3; // after a fallback, try Open-Meteo again sooner
const HISTORY_EDGE = 90; // older than today - 90 is not in the forecast's past_days=92
const MAX_MONTHS_PER_CALL = 3;
// Open-Meteo's free tier allows about 600 counted calls a minute, 5 000 an hour and 10 000 a day per IP.
// Heavy archive requests are logged in "units" of about 130 counted calls: a five-year records chunk is 1,
// a 30-year normals request is 6. The log is kept in the cache (shared by restarts and tabs, re-read before
// each chunk). A records chunk goes only when every logged request is at least RECORDS_PACE_MS × its units
// old (~390 a minute; after normals, two minutes), and while the last hour holds under 24 units (~3 100)
// and the last day under 36 (~4 700). Normals are logged but never held back. That leaves the forecast,
// archive months and a normals request room inside every limit.
export const RECORDS_PACE_MS = 20e3;
export const RECORDS_UNITS_PER_HOUR = 24;
export const RECORDS_UNITS_PER_DAY = 36;
export const NORMALS_UNITS = 6;
const SENT_KEY = ["*", "archiveSent"]; // not per place: the quota is per IP
export const RECORDS_MEASURED_TTL_MS = 6 * 3600e3; // station snow depth for the records is looked over again after this
export const RECORDS_RETRY_MS = 10 * 60e3; // after a failed records fetch, wait before asking again (the retry button skips it)

export class WeatherData {
  constructor({ cache, net, now = () => Date.now(), base = "./", providers = { om, met, snap }, log = () => {} }) {
    Object.assign(this, { cache, net, now, base, providers, log });
    this.place = null;
    this.days = new Map();
    this.onChange = () => {};
    this.status = { layer: "init", text: null, at: 0 };
    this.history = { text: null, busy: false };
    this.recordsPaceMs = RECORDS_PACE_MS;
    this._recGen = 0;
    this.stations = new StationLayer({ net, cache, now, base, log, ...(providers.smhi ? { providers: providers.smhi } : {}) });
  }

  async safe(fn, fallback = null) {
    try { return await fn(); } catch (e) { this.log("cache", e); return fallback; }
  }

  async setPlace(place) {
    this.place = place;
    this.days = new Map();
    this.normals = null;
    this.tz = place.timezone || null;
    this.offset = 0;
    this._snap = null;
    this._normalsTried = false;
    this._inflight = null;
    this._months = new Set();
    this.status = { layer: "init", text: null, at: 0 };
    this.history = { text: null, busy: false };
    this.records = null;
    this._recInflight = null;
    this._recGen++; // an older run for any place stops at its next step
    clearTimeout(this._recResume);
    this._recFailedAt = 0;
    // a known time zone needs nothing from the cache: the switch shows at once, also while the cache is busy writing
    const tz = this.tz ? null : await this.safe(() => this.cache.getMeta(place.id, "tz"));
    if (this.place !== place) return;
    if (!this.tz && tz && validTimeZone(tz.timezone)) this.tz = tz.timezone;
    if (tz && Number.isFinite(tz.offset)) this.offset = tz.offset;
    if (!this.tz) {
      try { const b = Intl.DateTimeFormat().resolvedOptions().timeZone; if (validTimeZone(b)) this.tz = b; } catch { /* keep offset */ }
    }
    this.stations.setPlace(place, this.tz);
  }

  today() {
    const ms = this.now();
    const c = this._todayCache;
    if (c && c.tz === this.tz && Math.abs(ms - c.ms) < 1000) return c.n;
    const n = todayIn(ms, this.tz, this.offset);
    this._todayCache = { ms, tz: this.tz, n };
    return n;
  }
  currentHour() { return localParts(this.now(), this.tz, this.offset).hour; }
  /** The model day, with measured station values laid over it for past days. */
  day(n) {
    const d = this.days.get(n);
    const t = this.today();
    if (n >= t) return d;
    return overlayStation(d, n, this.stations.dayFields(n, t));
  }
  getDay = (n) => this.day(n);

  /** Merge days into memory and the cache. Returns how many changed. */
  async apply(days) {
    const today = this.today();
    const changed = [];
    for (const d of days) {
      const cur = this.days.get(d.n);
      const next = mergeDay(cur, d, today);
      if (next !== cur) { this.days.set(d.n, next); changed.push(next); }
    }
    if (changed.length) await this.safe(() => this.cache.putDays(this.place.id, changed));
    return changed.length;
  }

  async loadCached(from, to) {
    const rows = await this.safe(() => this.cache.getDays(this.place.id, from, to), []);
    const today = this.today();
    for (const d of rows) this.days.set(d.n, mergeDay(this.days.get(d.n), d, today));
    return rows.length;
  }

  setTz(timezone, offset) {
    if (validTimeZone(timezone) && timezone !== this.tz) { this.tz = timezone; this.stations.setTz(timezone); }
    if (Number.isFinite(offset)) this.offset = offset;
    this.safe(() => this.cache.setMeta(this.place.id, "tz", { timezone: this.tz, offset: this.offset }));
  }

  when(ms) {
    if (!ms) return "tidigare";
    const p = localParts(ms, this.tz, this.offset);
    const hm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
    if (p.n === this.today()) return hm;
    const d = new Date(p.n * 864e5);
    return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${hm}`;
  }

  snapshot() {
    if (!this._snap) {
      this._snap = this.providers.snap.loadSnapshot(this.net, this.place, this.base).catch((e) => { this._snap = null; throw e; });
    }
    return this._snap;
  }

  /** Does memory hold any of today..today+9? */
  hasForecast() {
    const t = this.today();
    for (let n = t; n <= t + 9; n++) if (hasData(this.days.get(n))) return true;
    return false;
  }
  noForecast(at, errors) {
    let when = "";
    if (at) { const d = new Date(localParts(at, this.tz, this.offset).n * 864e5); when = ` (senast ${d.getUTCDate()} ${MON[d.getUTCMonth()]})`; }
    return { layer: "stale", at, errors, retry: true, text: `Ingen aktuell prognos${when}` };
  }

  setStatus(s) { this.status = s; this.onChange("status"); }

  /** Stale-while-revalidate forecast. Resolves with the final status; never rejects. */
  refreshForecast({ force = false } = {}) {
    if (this._inflight) return this._inflight;
    const place = this.place;
    const run = async () => {
      const today = this.today();
      // 1. cache first, render at once
      const cached = await this.loadCached(today - 92, today + 10);
      const meta = await this.safe(() => this.cache.getMeta(place.id, "forecast"));
      const age = meta ? this.now() - meta.at : Infinity;
      if (cached) {
        this.status = { layer: "cache", at: meta?.at || 0, text: `Visar sparad data från ${this.when(meta?.at)} · uppdaterar…`, pending: true };
        this.onChange("days");
      } else {
        this.setStatus({ layer: "loading", at: 0, text: "Hämtar väder…", pending: true });
      }
      const ttl = meta?.source === "om" ? FORECAST_TTL_MS : meta?.source === "met" ? MET_TTL_MS : 0;
      if (!force && cached && age >= 0 && age < ttl) {
        return this.setStatus(meta.source === "om"
          ? { layer: "fresh", at: meta.at, text: null }
          : { layer: "met", at: meta.at, text: "Prognos från MET Norway (reserv)" });
      }
      const errors = {};
      // 2. Open-Meteo
      try {
        const r = await this.providers.om.forecast(this.net, place, this.now());
        if (this.place !== place) return;
        this.setTz(r.timezone, r.utcOffsetSeconds);
        await this.apply(r.days);
        await this.safe(() => this.cache.setMeta(place.id, "forecast", { at: this.now(), source: "om" }));
        this.onChange("days");
        return this.setStatus({ layer: "live", at: this.now(), text: null });
      } catch (e) { errors.om = e.kind || "error"; this.log("om", e); }
      if (this.place !== place) return;
      // 3. MET Norway (forecast only), with the snapshot filling past days if it can
      try {
        const r = await this.providers.met.forecast(this.net, place, this.today(), this.now());
        if (this.place !== place) return;
        await this.apply(r.days);
        await this.safe(() => this.cache.setMeta(place.id, "forecast", { at: this.now(), source: "met" }));
        try {
          const s = await this.snapshot();
          const t = this.today();
          await this.apply(s.days.filter((d) => d.n < t || !hasData(this.days.get(d.n)))); // MET wins for the future
        } catch { /* optional */ }
        this.onChange("days");
        return this.setStatus({ layer: "met", at: this.now(), text: "Prognos från MET Norway (reserv)", errors });
      } catch (e) { errors.met = e.kind || "error"; this.log("met", e); }
      if (this.place !== place) return;
      // 4. snapshot published with the site
      try {
        const s = await this.snapshot();
        if (this.place !== place) return;
        if (!this.tz && s.place.timezone) this.setTz(s.place.timezone);
        await this.apply(s.days);
        this.onChange("days");
        const usedCache = s.generatedAt < (meta?.at || 0);
        if (!this.hasForecast()) return this.setStatus(this.noForecast(Math.max(s.generatedAt, meta?.at || 0), errors));
        return this.setStatus({
          layer: "snapshot", at: s.generatedAt, errors, retry: true,
          text: usedCache ? `Visar sparad data från ${this.when(meta.at)}` : `Visar sparad prognos från ${this.when(s.generatedAt)}`,
        });
      } catch (e) { errors.snap = e.kind || "error"; this.log("snap", e); }
      // 5. whatever the cache had
      const any = [...this.days.values()].some(hasData);
      this.onChange("days");
      if (any && !this.hasForecast()) return this.setStatus(this.noForecast(meta?.at || 0, errors));
      if (any) return this.setStatus({ layer: "cache", at: meta?.at || 0, errors, retry: true, text: `Visar sparad data från ${this.when(meta?.at)}` });
      return this.setStatus({ layer: "none", at: 0, errors, retry: true, text: "Ingen väderdata just nu." });
    };
    const p = run().catch((e) => {
      this.log("chain", e);
      this.setStatus({ layer: "cache", retry: true, text: "Visar sparad data" });
    }).finally(() => { if (this._inflight === p) this._inflight = null; }).then(() => this.status); // another place may have its own by now
    this._inflight = p;
    return p;
  }

  /** Model history, then measured station values over it. Never rejects. */
  async ensureHistory(from, to) {
    await this.ensureModelHistory(from, to);
    const place = this.place;
    try {
      const changed = await this.stations.ensure(from, to, this.today());
      if (changed) this._recMeasured = null; // the records look again, so they never lag behind the day view
      if (changed && this.place === place) this.onChange("days");
    } catch (e) { this.log("stations", e); }
  }

  /** Latest station reading near the place ("just nu"), or null. Never rejects. */
  async observeNow() {
    try {
      const before = this.stations.obs;
      const o = await this.stations.observeNow();
      if (JSON.stringify(o) !== JSON.stringify(before)) this.onChange("days");
      return o;
    } catch (e) { this.log("now", e); return null; }
  }

  /** Make sure days [from, to] are loaded; fetch archive months lazily. Never rejects. */
  async ensureModelHistory(from, to) {
    const place = this.place;
    const today = this.today();
    to = Math.min(to, today + 10);
    if (to < from) return;
    const lacking = () => { const o = []; for (let n = from; n <= to; n++) if (!hasData(this.days.get(n))) o.push(n); return o; };
    if (!lacking().length) return;
    await this.loadCached(from, to);
    if (this.place !== place) return;
    let missing = lacking();
    if (!missing.length) { this.onChange("days"); return; }
    const old = missing.filter((n) => n < today - HISTORY_EDGE);
    const months = [];
    if (old.length) {
      for (const ym of monthsBetween(old[0], old[old.length - 1])) {
        if (this._months.has(ym)) continue;
        const done = await this.safe(() => this.cache.getMeta(place.id, "m:" + ym));
        if (!done) months.push(ym);
      }
    }
    let failed = false;
    if (months.length) {
      this.history = { busy: true, text: "Hämtar historik…" };
      this.onChange("status");
      for (const ym of months.slice(0, MAX_MONTHS_PER_CALL)) {
        this._months.add(ym);
        try {
          const r = await this.providers.om.archiveMonth(this.net, place, ym, today, this.now());
          if (this.place !== place) return;
          await this.apply(r.days);
          if (r.complete) await this.safe(() => this.cache.setMeta(place.id, "m:" + ym, { at: this.now() }));
          this.onChange("days");
        } catch (e) {
          this._months.delete(ym);
          this.log("archive", e);
          failed = true;
          break; // do not hammer a failing source
        }
      }
    }
    missing = lacking();
    if (missing.length && (failed || months.length === 0)) {
      try { const s = await this.snapshot(); if (this.place === place) await this.apply(s.days); } catch { /* none */ }
      missing = lacking();
    }
    if (this.place !== place) return;
    const stillOld = missing.some((n) => n < today);
    this.history = failed && stillOld
      ? { busy: false, text: "Historik kunde inte hämtas just nu", retry: true }
      : { busy: false, text: null };
    this.onChange("days");
  }

  /**
   * Records ("topplistan") for the place. Shows the stored lists at once, then fetches the chunks that are
   * missing or stale, newest first, one at a time, and stops at the first failure. Resolves with the view
   * ({ lists, fromYear, toYear, complete, busy, text, retry }); never rejects.
   */
  ensureRecords({ force = false } = {}) {
    if (this._recInflight) return this._recInflight;
    const place = this.place;
    const gen = ++this._recGen;
    const alive = () => gen === this._recGen && this.place === place;
    const run = async () => {
      const stored = cleanRecords(await this.safe(() => this.cache.getMeta(place.id, "records"))) || { v: 1, chunks: {} };
      if (!alive()) return;
      const plan = chunksUntil(this.today() - om.ARCHIVE_LAG_DAYS);
      let measured = null;
      const show = (extra) => { if (!alive()) return; this.records = { ...recordsView(stored, plan, measured), ...extra }; this.onChange("records"); };
      // station snow depth comes from SMHI, not Open-Meteo: it loads beside the chunks and redraws the lists when
      // in, keeping whatever the sheet says at that moment
      this.recordsMeasured().then((m) => {
        if (!m || !alive() || !this.records) return;
        measured = m;
        this.records = { ...this.records, ...recordsView(stored, plan, measured) };
        this.onChange("records");
      });
      /** What is missing, in words: newer years than the stored ones, or older ones. Null when nothing is. */
      const missingText = (what = "kunde inte hämtas just nu") => {
        const v = recordsView(stored, plan);
        if (v.complete) return null; // only a refresh of the newest block is due; the lists stand
        if (!v.chunksDone) return `Rekorden ${what}.`;
        return v.olderMissing ? `Visar ${v.fromYear}–${v.toYear}. Äldre år ${what}.` : `Visar ${v.fromYear}–${v.toYear}. De senaste åren ${what}.`;
      };
      const progress = () => {
        const v = recordsView(stored, plan);
        return v.olderMissing ? this.recordsProgressText(v) : v.chunksDone ? "Uppdaterar…" : "Hämtar rekord…";
      };
      const todo = plan.filter((c) => chunkStale(stored.chunks[c.key], c, this.now()));
      if (!todo.length) return show({ busy: false, text: null });
      if (!force && this._recFailedAt && this.now() - this._recFailedAt < RECORDS_RETRY_MS) {
        const text = missingText();
        return show({ busy: false, text, retry: !!text });
      }
      show({ busy: !recordsView(stored, plan).complete, text: recordsView(stored, plan).complete ? null : progress() });
      for (const c of todo) {
        // a block already stored is only topped up with the days after its last one, never fetched whole again
        const have = stored.chunks[c.key];
        // (one stored before a list was added is fetched whole once: `refetch`)
        const from = have && !have.refetch && Number.isFinite(have.last) ? have.last + 1 : c.from;
        let r = { lists: {}, last: null, days: 0 };
        if (from <= c.to) {
          const wait = await this.archiveWait();
          if (!alive()) return;
          if (wait === Infinity || wait > 10 * 60e3) {
            // the hour's or the day's share is used: come back when it frees up (or at the next start)
            if (wait !== Infinity) this.resumeRecordsIn(wait, gen);
            return show({ busy: false, text: missingText("hämtas senare"), retry: false });
          }
          if (wait > 0) {
            const before = new Set((this._archiveLog || []).map((e) => e.join()));
            await new Promise((res) => setTimeout(res, wait));
            if (!alive()) return;
            // another tab (or the normals) logged a request while this one waited: let the pace start over
            if ((await this.archiveLog()).some((e) => !before.has(e.join()))) { if (alive()) this.resumeRecordsIn(this.recordsPaceMs, gen); return; }
          }
          if (!alive()) return;
          await this.logArchive(1);
          try {
            r = await this.providers.om.recordsChunk(this.net, place, { ...c, from, partial: from !== c.from });
          } catch (e) {
            this.log("records", e);
            if (!alive()) return;
            this._recFailedAt = this.now();
            const text = missingText();
            return show({ busy: false, text, retry: !!text });
          }
          if (!alive()) return;
        }
        const last = r.last ?? have?.last ?? null;
        // a finished block is complete only once its last days are in (ERA5 may lag a little at the border)
        const complete = c.complete && last !== null && last >= c.to - 3;
        stored.chunks[c.key] = have
          ? { lists: mergeLists(have.lists, r.lists, c.from, c.to), last, days: have.refetch ? r.days : have.days + r.days, at: this.now(), complete }
          : { lists: r.lists, last, days: r.days, at: this.now(), complete };
        await this.safe(() => this.cache.setMeta(place.id, "records", stored));
        if (!alive()) return;
        const v = recordsView(stored, plan);
        show({ busy: !v.complete, text: v.complete ? null : progress() });
      }
      this._recFailedAt = 0;
      show({ busy: false, text: null });
    };
    const p = run().catch((e) => {
      this.log("records", e);
      if (!alive()) return;
      this.records = { ...(this.records || { lists: {} }), busy: false, text: "Rekorden kunde inte hämtas just nu.", retry: true };
      this.onChange("records");
    }).finally(() => { if (this._recInflight === p) this._recInflight = null; }).then(() => (this.place === place ? this.records : null));
    this._recInflight = p;
    return p;
  }

  /** Measured snow depth for the records, every day of ERA5's range since 1940, by the day view's rule
   *  ({ depth: Map }), or null outside SMHI's reach or on a failure (the lists then stay the model's).
   *  One run at a time per place; a complete result is kept 6 h, or until the day view loads more. Never rejects. */
  recordsMeasured() {
    const place = this.place, today = this.today();
    const memo = this._recMeasured;
    if (memo && memo.place === place && memo.today === today && this.now() - memo.at < RECORDS_MEASURED_TTL_MS) return Promise.resolve(memo.m);
    if (this._recMeasuredP && this._recMeasuredP.place === place) return this._recMeasuredP.p;
    const last = today - om.ARCHIVE_LAG_DAYS; // the records' own range, so the list and its subtitle agree
    const p = (async () => {
      let complete = true;
      // ten years per call, so the day view's own station requests get a turn in between and no single
      // pass over the days holds the page up
      for (let from = START_N; from <= last; from += 3653) {
        await this.stations.ensure(from, Math.min(from + 3652, last), today, [SMHI_P.depth]);
        if (this.place !== place) return null;
        if (this.stations.status !== "ok") complete = false;
        if (this.stations.status === "failed") break; // what is loaded is used; the next run asks again
      }
      const depth = await this.stations.measuredDays(SMHI_P.depth, START_N, last, today);
      if (this.place !== place) return null;
      const m = depth.size ? { depth } : null;
      if (complete) this._recMeasured = { place, today, at: this.now(), m };
      return m;
    })().catch((e) => { this.log("records-stations", e); return null; })
      .finally(() => { if (this._recMeasuredP?.p === p) this._recMeasuredP = null; });
    this._recMeasuredP = { place, p };
    return p;
  }

  /** Try the records again in `ms` if nothing else happened meanwhile (same place, no newer run). */
  resumeRecordsIn(ms, gen) {
    clearTimeout(this._recResume);
    this._recResume = setTimeout(() => { if (gen === this._recGen && !this._recInflight) this.ensureRecords(); }, ms + 1000);
    this._recResume?.unref?.(); // Node tests: do not hold the process open
  }

  /** The log of heavy archive requests, from the cache (shared by tabs and restarts), last day only. */
  async archiveLog() {
    const s = await this.safe(() => this.cache.getMeta(...SENT_KEY));
    const now = this.now();
    const fromCache = Array.isArray(s) ? s : [];
    const all = [...fromCache, ...(this._archiveLog || [])]
      .filter((e) => Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1]) && e[1] > 0 && e[1] <= 50)
      .filter((e) => now - e[0] < 864e5 && e[0] - now < 864e5);
    const seen = new Set();
    this._archiveLog = all.filter((e) => { const k = e.join(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(-300);
    return this._archiveLog;
  }
  /** ms until a records chunk may go: 0 now, Infinity when the day's share is used. */
  async archiveWait() {
    const log = await this.archiveLog();
    const now = this.now();
    const day = log.reduce((s, e) => s + e[1], 0);
    if (day + 1 > RECORDS_UNITS_PER_DAY) {
      const oldest = Math.min(...log.map((e) => e[0]));
      return Math.max(0, oldest + 864e5 - now) || Infinity;
    }
    const hourLog = log.filter((e) => now - e[0] < 3600e3);
    let t = now;
    if (hourLog.reduce((s, e) => s + e[1], 0) + 1 > RECORDS_UNITS_PER_HOUR) t = Math.min(...hourLog.map((e) => e[0])) + 3600e3;
    for (const e of log) t = Math.max(t, e[0] + this.recordsPaceMs * e[1]);
    return Math.max(0, t - now);
  }
  async logArchive(units) {
    const log = await this.archiveLog();
    log.push([this.now(), units, Math.random().toString(36).slice(2, 10)]); // the id keeps two entries of one ms apart
    await this.safe(() => this.cache.setMeta(...SENT_KEY, log));
  }

  /** "Hämtar 1940–2004, ungefär 4 min kvar" while older years are on the way. */
  recordsProgressText(v) {
    const left = v.chunksAll - v.chunksDone;
    const min = Math.max(1, Math.ceil((left * (this.recordsPaceMs + 2000)) / 60e3));
    return `Hämtar ${RECORDS_FIRST_YEAR}–${v.fromYear - 1}, ungefär ${min} min kvar`;
  }

  /** Normal temperatures for the place, or null. Fetched once per place and kept. */
  async getNormals() {
    if (this.normals) return this.normals;
    const place = this.place;
    const c = cleanNormals(await this.safe(() => this.cache.getMeta(place.id, "normals")));
    if (c) return (this.normals = c);
    if (this._normalsTried) return null;
    this._normalsTried = true;
    let out = null;
    try { out = (await this.snapshot()).normals; } catch { /* no snapshot here */ }
    if (!out) {
      await this.logArchive(NORMALS_UNITS); // never held back, but records wait for it
      try { out = await this.providers.om.normals30(this.net, place, this.today()); } catch (e) { this.log("normals", e); }
    }
    if (this.place !== place || !out) return null;
    await this.safe(() => this.cache.setMeta(place.id, "normals", out));
    this.normals = out;
    this.onChange("days");
    return out;
  }
}

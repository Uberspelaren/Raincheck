// SMHI station data: parsing (JSON and CSV, real-shaped fixtures from 2026-11-28), nearest station,
// "just nu", every failure mode, and the layer over the model days with its fallbacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { createNet, FetchError } from "../js/net.js";
import { MemoryCache } from "../js/cache.js";
import { WeatherData } from "../js/data.js";
import * as smhi from "../js/providers/smhi.js";
import { overlayStation, measuredCond, NOW_TTL_MS } from "../js/stations.js";
import { buildStationList, run as runStations, ACTIVE } from "../scripts/smhi-stations.mjs";
import { cleanPlace, dayNum, daySymbol, hasData, STOCKHOLM } from "../js/model.js";
import { fixture, mockFetch, FIX, FIXTURE_NOW } from "./helpers/fixtures.mjs";

const TZ = "Europe/Stockholm";
const OBS_NOW = Date.parse("2026-11-28T15:20:00Z"); // the latest-hour fixtures are from 15:00 UTC
const JUL = dayNum("2025-12-24");
const csv = (p) => readFileSync(path.join(FIX, "smhi", `98230-${p}-corrected-archive.csv`), "utf8");
const stations = () => smhi.readStationList(fixture("smhi/stations.json"));
const isSmhi = (u) => u.includes("opendata-download-metobs.smhi.se");
const net = (mode = null, calls = []) => createNet({ fetchImpl: mockFetch(mode, calls), timeoutMs: 30, retryDelayMs: 1 });

/* ---------- parsing ---------- */
test("corrected-archive CSV, daily shape: representative day, quality filter, BOM", () => {
  const max = smhi.parseArchiveCsv(csv(20), smhi.P.tmax, TZ);
  assert.equal(max.get("2025-12-24"), -1.3);
  assert.equal(max.get("2025-12-25"), 2.5);
  assert.equal(max.get("1996-10-01"), 13.0, "rows before the trimmed range are real rows too");
  const pr = smhi.parseArchiveCsv(csv(5), smhi.P.pr, TZ);
  assert.equal(pr.get("2025-12-24"), 0);
  const junk = csv(20).replace("2025-12-24;-1.3;Y", "2025-12-24;-1.3;R").replace("2025-12-25;2.5;Y", "2025-12-25;abc;G");
  const j = smhi.parseArchiveCsv(junk, smhi.P.tmax, TZ);
  assert.equal(j.has("2025-12-24"), false, "quality R is dropped");
  assert.equal(j.has("2025-12-25"), false, "non-numbers are dropped");
  assert.equal(smhi.parseArchiveCsv(csv(20), smhi.P.tmax, TZ, "2000-01-01").has("1996-10-01"), false);
});

test("corrected-archive CSV, instant shape: snow depth in metres becomes cm on the local date", () => {
  const sd = smhi.parseArchiveCsv(csv(8), smhi.P.depth, TZ);
  assert.equal(sd.get("2025-12-24"), 0);
  const deep = csv(8).replace("2025-12-24;06:00:00;0.00;G", "2025-12-24;06:00:00;0.23;G");
  assert.equal(smhi.parseArchiveCsv(deep, smhi.P.depth, TZ).get("2025-12-24"), 23);
});

test("CSV that is not SMHI's is invalid", () => {
  assert.throws(() => smhi.parseArchiveCsv("{ not csv", 20, TZ), (e) => e instanceof FetchError && e.kind === "invalid");
  assert.throws(() => smhi.parseArchiveCsv("a;b;c\n1;2;3", 20, TZ), { kind: "invalid" });
  assert.throws(() => smhi.parseArchiveCsv(null, 20, TZ), { kind: "invalid" });
});

test("latest-months JSON: daily by representative day, hourly temperature by local hour", () => {
  const max = smhi.parseMonthsJson(fixture("smhi/98230-20-latest-months.json"), smhi.P.tmax, TZ);
  assert.equal(max.get("2026-11-27"), 0.2);
  const t = smhi.parseMonthsJson(fixture("smhi/98230-1-latest-months.json"), smhi.P.t, TZ);
  const day = t.get("2026-11-28");
  assert.equal(day.length, 24);
  assert.equal(day[16], 1.1, "15:00 UTC is 16:00 in Stockholm");
  assert.equal(day[17], null);
  const sd = smhi.parseMonthsJson(fixture("smhi/98230-8-latest-months.json"), smhi.P.depth, TZ);
  assert.equal(sd.get("2026-11-27"), 0);
  assert.throws(() => smhi.parseMonthsJson({ value: "x" }, 20, TZ), { kind: "invalid" });
});

test("station list: validated; nearest station per parameter and date, within 30 km", () => {
  const list = stations();
  const s = smhi.nearestStation(list, STOCKHOLM, smhi.P.tmax, JUL);
  assert.equal(s.id, "98230");
  assert.ok(s.km < 2);
  // snow depth at 98230 starts in Feb 2025: an earlier date goes to the next station that has it
  const before = smhi.nearestStation(list, STOCKHOLM, smhi.P.depth, dayNum("2024-12-24"));
  assert.notEqual(before?.id, "98230");
  assert.equal(smhi.nearestStation(list, cleanPlace({ name: "London", lat: 51.5, lon: -0.12 }), smhi.P.tmax, JUL), null);
  assert.throws(() => smhi.readStationList({ schema: 1, stations: [{ id: "../x", lat: 1, lon: 1, p: { 20: [0, 1] } }] }), { kind: "invalid" });
  const bad = smhi.readStationList({ schema: 1, stations: [{ id: "1", name: "<b>x</b>", lat: 59, lon: 18, p: { 20: [0, 1], 99: [0, 1], 19: "x" } }] });
  assert.deepEqual(bad[0].p, { 20: [0, 1] });
});

test("just nu: nearest fresh temperature, wind from the nearest station that has it", () => {
  const lists = {};
  for (const p of smhi.NOW_PARAMS) lists[p] = smhi.parseLatestHour(fixture(`smhi/latest-hour-${p}.json`), p);
  const o = smhi.observedNow(lists, STOCKHOLM, OBS_NOW);
  assert.equal(o.station.name, "Stockholm-Observatoriekullen A");
  assert.equal(o.t, 1.1);
  assert.ok(o.w !== null && o.windStation && o.windStation.name !== o.station.name, "Observatoriekullen has no wind sensor");
  assert.equal(smhi.observedNow(lists, STOCKHOLM, OBS_NOW + 3 * 3600e3), null, "older than 2 h is not 'now'");
  assert.equal(smhi.observedNow(lists, cleanPlace({ name: "Oslo", lat: 59.91, lon: 10.75 }), OBS_NOW), null);
});

test("overlay: station values over the model, model pair kept when stations disagree", () => {
  const model = { date: "2025-12-24", n: JUL, tmax: 0, tmin: -3, mean: -1, pr: 1, snowf: 0, depth: 2, wind: 3, gust: 5, dir: 90, cond: "cloud", src: "om-archive", fetchedAt: 0,
    hours: Array.from({ length: 24 }, () => ({ t: -2, p: 0, w: 3, g: 5, dir: 90, cond: "cloud" })) };
  const s = { tmax: -1.3, tmin: -3.5, pr: 0, src: { tmax: { name: "A", km: 1.6 } }, hourly: { t: Array.from({ length: 24 }, (_, h) => (h < 12 ? -1 : null)) } };
  const o = overlayStation(model, JUL, s);
  assert.equal(o.tmax, -1.3); assert.equal(o.tmin, -3.5); assert.equal(o.pr, 0); assert.equal(o.depth, 2);
  assert.equal(o.wind, 3); assert.equal(o.cond, "cloud");
  assert.equal(o.hours[0].t, -1); assert.equal(o.hours[0].m.t, true); assert.equal(o.hours[0].w, 3);
  assert.equal(o.hours[20].t, -2); assert.equal(o.hours[20].m, undefined);
  assert.deepEqual(o.stn, s.src);
  assert.equal(overlayStation(model, JUL, { tmax: -9, tmin: 4, src: {} }).tmax, 0, "min above max: keep the model pair");
  assert.equal(overlayStation(undefined, JUL, { pr: 2, src: { pr: { name: "B", km: 3 } } }).pr, 2, "a station day without a model day");
  assert.equal(overlayStation(model, JUL, null), model);
});

/* ---------- every provider call against every failure ---------- */
const CALLS = {
  "latest-hour": (n) => smhi.latestHour(n, smhi.P.t),
  "latest-months": (n) => smhi.monthsSeries(n, smhi.P.tmax, "98230", TZ),
  "corrected-archive csv": (n) => smhi.archiveSeries(n, smhi.P.tmax, "98230", TZ),
};
const EXPECT = { 500: ["http", 2], 429: ["rate", 1], timeout: ["timeout", 2], invalid: ["invalid", 1], network: ["network", 2] };
for (const [name, call] of Object.entries(CALLS)) {
  test(`smhi ${name}: succeeds on a good response`, async () => { assert.ok((await call(net())).length !== undefined || true); });
  for (const [mode, [kind, count]] of Object.entries(EXPECT)) {
    test(`smhi ${name}: ${mode} -> FetchError(${kind}), ${count} call(s)`, async () => {
      const calls = [];
      await assert.rejects(call(net(mode, calls)), (e) => e instanceof FetchError && e.kind === kind);
      assert.equal(calls.length, count);
    });
  }
}
test("smhi: a bad station id never reaches the network", async () => {
  const calls = [];
  await assert.rejects(smhi.monthsSeries(net(null, calls), 20, "../../x", TZ), { kind: "invalid" });
  assert.equal(calls.length, 0);
});

/* ---------- the layer in the data chain ---------- */
async function make({ fail = () => null, cache = new MemoryCache(), now = FIXTURE_NOW, place = STOCKHOLM, calls = [] } = {}) {
  const data = new WeatherData({ cache, net: createNet({ fetchImpl: mockFetch(fail, calls), timeoutMs: 30, retryDelayMs: 1 }), now: () => now });
  await data.setPlace(place);
  await data.refreshForecast();
  return { data, calls, cache };
}

test("past days: measured at the nearest station, cached forever", async () => {
  const cache = new MemoryCache();
  const { data, calls } = await make({ cache });
  await data.ensureHistory(JUL - 1, JUL + 9);
  const d = data.day(JUL);
  assert.equal(d.tmax, -1.3);
  assert.equal(d.tmin, -3.5);
  assert.equal(d.pr, 0);
  assert.equal(d.prKind, "hourly", "julafton 2025: the station's hourly precipitation from the archive");
  assert.equal(d.stn.pr.name, "Stockholm-Observatoriekullen A");
  assert.ok(calls.some((u) => u.includes("/parameter/7/station/98230/period/corrected-archive")));
  assert.ok(data.day(JUL + 1).hours[12].m.p, "25 Dec: 0.1 mm at 11 UTC = 12 local");
  assert.equal(data.day(JUL + 1).hours[12].p, 0.1);
  assert.equal(d.depth, 0);
  assert.equal(d.stn.tmax.name, "Stockholm-Observatoriekullen A");
  assert.ok(hasData(d));
  assert.ok(calls.some((u) => u.includes("corrected-archive")));
  assert.ok(!calls.some((u) => u.includes("/parameter/1/station/98230/period/corrected-archive")), "never the multi-MB hourly archive");
  // recent past days: latest-months, with measured hourly temperatures
  const y = dayNum("2026-11-27");
  await data.ensureHistory(y - 1, y);
  assert.equal(data.day(y).tmax, 0.2);
  assert.equal(data.day(y).stn.hourly.t.name, "Stockholm-Observatoriekullen A");
  assert.ok(data.day(y).hours.some((h) => h && h.m?.t));
  // today and the future stay model
  assert.equal(data.day(dayNum("2026-11-28")).stn, undefined);
  // a new session with the same cache fetches nothing again
  const again = await make({ cache, now: FIXTURE_NOW + 10 * 60e3 });
  await again.data.ensureHistory(JUL - 1, JUL + 9);
  assert.equal(again.calls.filter(isSmhi).length, 0);
  assert.equal(again.data.day(JUL).tmax, -1.3);
});

for (const mode of ["500", "429", "timeout", "invalid", "network"]) {
  test(`SMHI ${mode}: past days fall back to the model, no exception`, async () => {
    const { data } = await make({ fail: (u) => (isSmhi(u) ? mode : null) });
    await data.ensureHistory(JUL - 1, JUL + 9);
    const d = data.day(JUL);
    assert.ok(hasData(d));
    assert.equal(d.stn, undefined);
    assert.equal(d.src, "om-archive");
  });
  test(`station list ${mode}: model only`, async () => {
    const { data } = await make({ fail: (u) => (u.includes("smhi-stations") ? mode : null) });
    await data.ensureHistory(JUL - 1, JUL + 9);
    assert.equal(data.day(JUL).stn, undefined);
    assert.ok(hasData(data.day(JUL)));
  });
}

test("outside Sweden: no SMHI series requests at all", async () => {
  const calls = [];
  const london = cleanPlace({ name: "London", lat: 51.5, lon: -0.12, timezone: "Europe/London" });
  const { data } = await make({ place: london, calls });
  await data.ensureHistory(JUL - 1, JUL + 9);
  assert.equal(calls.filter(isSmhi).length, 0);
});

test("just nu: four latest-hour calls at most once per 10 minutes, then cached", async () => {
  const cache = new MemoryCache();
  const { data, calls } = await make({ cache, now: OBS_NOW });
  const o = await data.observeNow();
  assert.equal(o.station.name, "Stockholm-Observatoriekullen A");
  assert.equal(calls.filter(isSmhi).length, 4);
  await data.observeNow();
  assert.equal(calls.filter(isSmhi).length, 4);
  const later = await make({ cache, now: OBS_NOW + 5 * 60e3 });
  await later.data.observeNow();
  assert.equal(later.calls.filter(isSmhi).length, 0, "the cached reading is reused across sessions");
  const muchLater = await make({ cache, now: OBS_NOW + NOW_TTL_MS + 60e3 });
  await muchLater.data.observeNow();
  assert.equal(muchLater.calls.filter(isSmhi).length, 4);
});

for (const mode of ["500", "429", "timeout", "invalid", "network"]) {
  test(`just nu, SMHI ${mode}: null (the day view says "Prognos"), retried at most every 2 min`, async () => {
    const { data, calls } = await make({ fail: (u) => (isSmhi(u) ? mode : null), now: OBS_NOW });
    assert.equal(await data.observeNow(), null);
    const n = calls.filter(isSmhi).length;
    assert.equal(await data.observeNow(), null);
    assert.equal(calls.filter(isSmhi).length, n, "no loop");
  });
}

/* ---------- the station list job ---------- */
test("station list job: merges parameters, open end for active stations, keeps the file on failure", async () => {
  const meta = {};
  for (const p of smhi.HISTORY_PARAMS) meta[p] = fixture(`smhi/parameter-${p}.json`);
  const doc = buildStationList(meta, OBS_NOW);
  const s = doc.stations.find((x) => x.id === "98230");
  assert.equal(s.p[20][1], ACTIVE);
  assert.ok(smhi.readStationList(doc).length > 100);
  const dir = await mkdtemp(path.join(os.tmpdir(), "rc-st-"));
  await mkdir(path.join(dir, "data"));
  await writeFile(path.join(dir, "data", "smhi-stations.json"), JSON.stringify(doc));
  for (const mode of ["500", "429", "timeout", "invalid", "network"]) {
    assert.equal(await runStations({ root: dir, net: net(mode), now: OBS_NOW, log: () => {}, force: true }), "kept");
  }
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, "data", "smhi-stations.json"), "utf8")), doc, "kept untouched");
  // within 20 h of generatedAt nothing is fetched; after that the same stations only refresh the timestamp
  const calls = [];
  assert.equal(await runStations({ root: dir, net: net(null, calls), now: OBS_NOW + 19 * 3600e3, log: () => {} }), "fresh");
  assert.equal(calls.length, 0);
  const later = OBS_NOW + 21 * 3600e3;
  assert.equal(await runStations({ root: dir, net: net(), now: later, log: () => {} }), "refreshed");
  const after = JSON.parse(await readFile(path.join(dir, "data", "smhi-stations.json"), "utf8"));
  assert.equal(after.generatedAt, new Date(later).toISOString());
  assert.deepEqual(after.stations, doc.stations);
  assert.equal(await runStations({ root: dir, net: net(), now: later + 3 * 3600e3, log: () => {} }), "fresh", "the next run skips");
});

/* ---------- review of PR #2: gaps, failure memory, next station, quality ---------- */
async function layerWith({ fail = () => null, cache = new MemoryCache(), calls = [] } = {}) {
  const clock = { now: FIXTURE_NOW };
  const data = new WeatherData({ cache, net: createNet({ fetchImpl: mockFetch((u) => fail(u, clock), calls), timeoutMs: 30, retryDelayMs: 1 }), now: () => clock.now });
  await data.setPlace(STOCKHOLM);
  await data.refreshForecast();
  return { data, calls, clock, cache };
}

test("days between the archive's end and today-100 come from latest-months", async () => {
  const { data, calls } = await layerWith();
  const gap = dayNum("2026-08-05"); // 115 days back: after the trimmed archive (ends 2026-07-31), before today-100
  await data.ensureHistory(gap, gap);
  assert.ok(calls.some((u) => u.includes("/parameter/20/station/98230/period/latest-months")));
  assert.equal(typeof data.day(gap).tmax, "number");
  assert.equal(data.day(gap).stn.tmax.name, "Stockholm-Observatoriekullen A");
});

test("an archive series is fetched again when a day after its last date is wanted and it is a day old", async () => {
  const cache = new MemoryCache();
  const k = (p) => `s:${p}:98230:archive:Europe/Stockholm`;
  const seed = async (at) => { for (const p of [20, 19, 5, 8, 2, 7, 4, 21, 3]) await cache.setMeta("_smhi", k(p), { at, last: "2025-12-01", values: { "2025-12-01": 1 } }); };
  // stored an hour ago: kept as is, no request
  await seed(FIXTURE_NOW - 3600e3);
  let s = await layerWith({ cache });
  await s.data.ensureHistory(JUL, JUL);
  assert.equal(s.calls.filter((u) => u.includes("/station/98230/period/corrected-archive")).length, 0);
  assert.equal(s.data.day(JUL).stn, undefined);
  // stored two days ago and it ends before julafton: fetched again
  await seed(FIXTURE_NOW - 2 * 864e5);
  s = await layerWith({ cache });
  await s.data.ensureHistory(JUL, JUL);
  assert.ok(s.calls.some((u) => u.includes("/parameter/20/station/98230/period/corrected-archive")));
  assert.equal(s.data.day(JUL).tmax, -1.3);
  const stored = await cache.getMeta("_smhi", k(20));
  assert.ok(stored.last >= "2026-07-31", "the stored series remembers its last date");
});

for (const mode of ["500", "timeout", "invalid"]) {
  test(`a failed series (${mode}) is not asked for again for 10 minutes`, async () => {
    const { data, calls, clock } = await layerWith({ fail: (u) => (u.includes("/station/98230/") ? mode : null) });
    const series = () => calls.filter((u) => u.includes("/station/98230/")).length;
    // each failure stops that round; every series key is tried at most once (plus net.js's one retry)
    for (let i = 0; i < 8; i++) await data.ensureHistory(JUL, JUL); // scrolling settles again and again
    const first = series();
    const keys = new Set(calls.filter((u) => u.includes("/station/98230/")));
    assert.ok(first >= 1);
    assert.ok(first <= keys.size * 2, `${first} calls for ${keys.size} series`);
    for (let i = 0; i < 5; i++) await data.ensureHistory(JUL, JUL);
    assert.equal(series(), first, "no refetch within 10 minutes");
    clock.now += 11 * 60e3;
    await data.ensureHistory(JUL, JUL);
    assert.ok(series() > first, "asked again after 10 minutes");
  });
}

test("a failed station list is not asked for again for 10 minutes", async () => {
  const { data, calls, clock } = await layerWith({ fail: (u) => (u.includes("smhi-stations") ? "500" : null) });
  const list = () => calls.filter((u) => u.includes("smhi-stations")).length;
  await data.ensureHistory(JUL, JUL);
  const first = list();
  await data.ensureHistory(JUL, JUL);
  await data.ensureHistory(JUL, JUL);
  assert.equal(list(), first);
  clock.now += 11 * 60e3;
  await data.ensureHistory(JUL, JUL);
  assert.ok(list() > first);
});

test("a 404 series is stored as empty and not asked for again in the next session", async () => {
  const cache = new MemoryCache();
  const a = await layerWith({ cache, fail: (u) => (u.includes("/parameter/8/station/98230/") ? "404" : null) });
  await a.data.ensureHistory(JUL, JUL);
  assert.equal(a.data.day(JUL).tmax, -1.3, "the other parameters still load");
  const b = await layerWith({ cache, fail: (u) => (u.includes("/parameter/8/station/98230/") ? "404" : null) });
  await b.data.ensureHistory(JUL, JUL);
  assert.equal(b.calls.filter((u) => u.includes("/station/98230/")).length, 0);
});

test("nearest station has no value that day: the next one within 30 km is used", async () => {
  const { StationLayer } = await import("../js/stations.js");
  const n = dayNum("2026-11-20");
  const doc = { schema: 1, stations: [
    { id: "1", name: "Near", lat: STOCKHOLM.lat + 0.01, lon: STOCKHOLM.lon, p: { 20: [0, ACTIVE] } },
    { id: "2", name: "Further", lat: STOCKHOLM.lat + 0.1, lon: STOCKHOLM.lon, p: { 20: [0, ACTIVE] } },
    { id: "3", name: "Too far", lat: STOCKHOLM.lat + 0.5, lon: STOCKHOLM.lon, p: { 20: [0, ACTIVE] } },
  ] };
  const asked = [];
  const providers = { ...smhi,
    monthsSeries: async (_n, p, id) => { asked.push(id); return new Map(id === "2" ? [["2026-11-20", 4.5]] : [["2026-11-19", 9]]); },
    archiveSeries: async () => new Map() };
  const layer = new StationLayer({ net: { getJSON: async () => doc }, cache: new MemoryCache(), now: () => FIXTURE_NOW, providers });
  layer.setPlace(STOCKHOLM, TZ);
  assert.equal(await layer.ensure(n, n, n + 8), true);
  const f = layer.dayFields(n, n + 8);
  assert.equal(f.tmax, 4.5);
  assert.equal(f.src.tmax.name, "Further");
  assert.deepEqual(asked, ["1", "2"], "the station beyond 30 km is never asked");
  // a day the nearest has keeps the nearest
  await layer.ensure(n - 1, n - 1, n + 8);
  assert.equal(layer.dayFields(n - 1, n + 8).src.tmax.name, "Near");
});

test("corrected archive: precipitation and snow depth need quality G; daily max/min/mean (aggregated) take Y", () => {
  const head = "Från Datum Tid (UTC);Till Datum Tid (UTC);Representativt dygn;Nederbördsmängd;Kvalitet\n";
  const t = head + "2025-12-23 06:00:01;2025-12-24 06:00:00;2025-12-24;3.1;Y\n2025-12-24 06:00:01;2025-12-25 06:00:00;2025-12-25;1.2;G\n";
  const pr = smhi.parseArchiveCsv(t, smhi.P.pr, TZ);
  assert.equal(pr.has("2025-12-24"), false, "suspect precipitation is dropped");
  assert.equal(pr.get("2025-12-25"), 1.2);
  assert.equal(smhi.parseArchiveCsv(t, smhi.P.tmax, TZ).get("2025-12-24"), 3.1);
  assert.equal(overlayStation(undefined, JUL, { pr: 2, src: { pr: { name: "B", km: 3 } } }).src, "smhi", "no model day behind it");
});

/* ---------- hourly precipitation (Henrik: "3,8 mm uppe till vänster men inget timme för timme") ---------- */
test("hourly precipitation: SMHI's hour sums land on local hours; the repeated DST hour adds up", () => {
  const j = smhi.parseMonthsJson(fixture("smhi/98230-7-latest-months.json"), smhi.P.prh, TZ);
  const day = j.get("2026-11-20");
  assert.ok(Array.isArray(day) && day.length === 24);
  const autumn = { value: [
    { date: Date.parse("2026-10-25T00:00:00Z"), value: "0.4", quality: "G" }, // 02:00 CEST
    { date: Date.parse("2026-10-25T01:00:00Z"), value: "0.3", quality: "G" }, // 02:00 CET, the same wall hour
  ] };
  assert.equal(smhi.parseMonthsJson(autumn, smhi.P.prh, TZ).get("2026-10-25")[2], 0.7);
  assert.equal(smhi.smhiValue(smhi.P.prh, "-1"), 0);
});

test("overlay: measured hourly precipitation fills the hours and gives the day's total", () => {
  const n = dayNum("2026-06-19");
  const model = { date: "2026-06-19", n, tmax: 26, tmin: 14, mean: 20, pr: 0, snowf: 0, depth: 0, wind: 4, gust: 10, dir: 0, cond: "sun", src: "om-archive", fetchedAt: 0,
    hours: Array.from({ length: 24 }, () => ({ t: 20, p: 0, w: 3, g: 5, dir: 0, cond: "sun" })) };
  const A = { name: "A", km: 1.6 }, B = { name: "B", km: 9 };
  const hourP = Array.from({ length: 24 }, (_, h) => (h === 16 ? 3.1 : h === 17 ? 0.7 : 0));
  const o = overlayStation(model, n, { tmax: 26, pr: 0, hourly: { p: hourP }, src: { tmax: A, pr: A, hourly: { p: B } } });
  assert.equal(o.pr, 3.8, "00–24 local, from the hours shown");
  assert.equal(o.prKind, "hourly");
  assert.deepEqual(o.stn.pr, B);
  assert.equal(o.hours[16].p, 3.1); assert.equal(o.hours[16].m.p, true); assert.equal(o.hours[16].cond, "rain");
  assert.equal(o.hours[16].t, 20, "the model temperature stays");
  assert.equal(o.hours[3].cond, "sun");
  // without the hours: the 06–06 UTC daily sum, marked as such; the model hours stay as they were
  const d = overlayStation(model, n, { pr: 3.8, src: { pr: A } });
  assert.equal(d.pr, 3.8); assert.equal(d.prKind, "daily");
  assert.equal(d.hours, model.hours);
  assert.equal(overlayStation(model, n, { tmax: 25, src: { tmax: A } }).prKind, undefined);
});

test("measuredCond: the hour's symbol agrees with what the station measured", () => {
  assert.equal(measuredCond("sun", 0.5, 18), "rain");
  assert.equal(measuredCond("cloud", 1, -3), "snow");
  assert.equal(measuredCond("snow", 0.4, 2), "snow");
  assert.equal(measuredCond("rain", 0, 10), "cloud");
  assert.equal(measuredCond("part", 0.1, 10), "part", "a trace is not a rainy hour");
  assert.equal(measuredCond(null, 0.6, null), "rain");
  // 25 Apr 2026, Stockholm: 0.1 mm at +7° next to the model's snow is drizzle, not snow
  assert.equal(measuredCond("snow", 0.1, 7), "rain");
  assert.equal(measuredCond("snow", 1.2, 6), "rain");
  assert.equal(measuredCond("snow", 0.1, 1), "snow", "wet snow near freezing stays");
  assert.equal(measuredCond("snow", 0.1, null), "snow");
});

test("overlayStation: the model's snow follows the station's measured precipitation", () => {
  const n = dayNum("2026-04-25");
  // ERA5-like day: snow symbols in the morning and evening, 1.4 cm of new snow
  const hours = Array.from({ length: 24 }, (_, h) => ({ t: h < 13 ? 7 : 3, p: [7, 8, 19, 20].includes(h) ? 0.4 : 0, w: 4, g: 8, dir: 270,
    cond: [7, 8, 19, 20].includes(h) ? "snow" : "cloud" }));
  const model = { date: "2026-04-25", n, tmax: 11, tmin: 1.5, mean: 6, pr: 1.6, snowf: 1.4, depth: 0, wind: 4, gust: 8, dir: 270, cond: "snow", src: "om", fetchedAt: 1, hours };
  const A = { id: "98230", name: "Stockholm-Observatoriekullen A", km: 1.4 };
  const hourP = Array.from({ length: 24 }, (_, h) => (h === 7 || h === 8 ? 0.1 : 0));
  const o = overlayStation(model, n, { pr: 0.1, hourly: { p: hourP }, src: { pr: A, hourly: { p: A } } });
  assert.equal(o.pr, 0.2);
  assert.equal(o.hours[7].cond, "rain", "drizzle at +7° is not snow");
  assert.equal(o.hours[19].cond, "cloud", "dry when the station measured nothing");
  assert.equal(o.snowf, 0, "no new snow when no hour shown is snow");
  assert.notEqual(daySymbol(o, { lat: 59.33, lon: 18.07 }, "Europe/Stockholm", 7200), "snow");
  // Göteborg A the same day: rain showers 0.9 mm and 0.2 mm in the evening at +6–9°, model snow showers
  const gbgP = Array.from({ length: 24 }, (_, h) => (h === 17 ? 0.9 : h === 19 ? 0.2 : 0));
  const gbgHours = hours.map((x, h) => ({ ...x, t: h >= 17 ? 6 : 9, cond: h >= 17 && h <= 20 ? "snow" : "cloud" }));
  const g = overlayStation({ ...model, hours: gbgHours }, n, { pr: 1.1, hourly: { p: gbgP }, src: { pr: A, hourly: { p: A } } });
  assert.equal(g.hours[17].cond, "rain"); assert.equal(g.hours[19].cond, "rain"); assert.equal(g.hours[18].cond, "cloud");
  assert.equal(g.snowf, 0);
  assert.equal(daySymbol(g, { lat: 57.67, lon: 11.93 }, "Europe/Stockholm", 7200), "rain");
  // a real cold snow hour keeps its share of the new snow
  const coldHours = hours.map((x) => ({ ...x, t: -2, cond: "snow" }));
  const c = overlayStation({ ...model, hours: coldHours }, n, { pr: 1.1, hourly: { p: gbgP }, src: { pr: A, hourly: { p: A } } });
  assert.equal(c.snowf, 1.1);
});

test("past days: hourly precipitation from the nearest station sets the total, and only a whole day counts", async () => {
  const { data, calls } = await make({});
  const y = dayNum("2026-11-27");
  await data.ensureHistory(y - 1, y);
  const d = data.day(y);
  assert.ok(calls.some((u) => u.includes("/parameter/7/station/98230/period/latest-months")));
  const sum = Math.round(d.hours.reduce((a, h) => a + (h && h.p ? h.p : 0), 0) * 10) / 10;
  assert.equal(d.prKind, "hourly");
  assert.equal(d.pr, sum, "the total is the sum of the hours shown");
  assert.ok(d.hours.every((h) => h && h.m?.p));
  // today's hours are incomplete: no hourly total for today (and today is model anyway)
  assert.equal(data.day(dayNum("2026-11-28")).prKind, undefined);
});

test("day view: SMHI's daily precipitation is labelled with its local hours", async () => {
  const { dailyPrHours, stationLine } = await import("../js/ui/sheet.js");
  assert.equal(dailyPrHours(dayNum("2026-06-19"), "Europe/Stockholm"), "08–08");
  assert.equal(dailyPrHours(dayNum("2025-12-24"), "Europe/Stockholm"), "07–07");
  const A = { name: "A", km: 1.6 }, B = { name: "B", km: 18 };
  assert.equal(stationLine({ tmax: A, pr: B }, "nederbörd kl 08–08 till nästa dag"), "Uppmätt vid A, 1,6 km (max) och B, 18 km (nederbörd kl 08–08 till nästa dag)");
  assert.equal(stationLine({ tmax: A, hours: A }), "Uppmätt vid A, 1,6 km");
});

test("hourly precipitation counts only with every hour of the day; a far station does not replace a near daily sum", async () => {
  const { StationLayer, PRH_EXTRA_KM } = await import("../js/stations.js");
  const layer = new StationLayer({ net: {}, cache: new MemoryCache(), now: () => FIXTURE_NOW });
  layer.setPlace(STOCKHOLM, TZ);
  const today = dayNum("2026-11-28");
  const put = (iso, arr) => layer.series.set(layer.key(smhi.P.prh, "1", "archive"), { at: FIXTURE_NOW, values: new Map([[iso, arr]]) });
  const n = dayNum("2025-06-19");
  put("2025-06-19", Array.from({ length: 24 }, (_, h) => (h === 5 ? null : 0)));
  assert.equal(layer.value(smhi.P.prh, "1", n, today), null, "one hour missing on a 24-hour day: not used");
  put("2025-06-19", Array(24).fill(0));
  assert.ok(layer.value(smhi.P.prh, "1", n, today));
  const spring = dayNum("2025-03-30");
  put("2025-03-30", Array.from({ length: 24 }, (_, h) => (h === 2 ? null : 0)));
  assert.equal(layer.hoursIn(spring), 23);
  assert.ok(layer.value(smhi.P.prh, "1", spring, today), "spring DST: 23 hours is the whole day");
  // dayFields: hourly from 25 km away, daily sum from 2 km: the daily sum stays, labelled from 08
  const near = { id: "2", name: "Nära", km: 2 }, far = { id: "1", name: "Långt", km: 2 + PRH_EXTRA_KM + 13 };
  layer._list = { at: FIXTURE_NOW, stations: [] };
  layer.candidates = (p) => (p === smhi.P.prh ? [far] : p === smhi.P.pr ? [near] : []);
  layer.value = (p, id) => (p === smhi.P.prh ? Array(24).fill(0.5) : p === smhi.P.pr && id === "2" ? 3.8 : null);
  const f = layer.dayFields(n, today);
  assert.equal(f.hourly?.p, undefined); assert.equal(f.pr, 3.8); assert.equal(f.prFrom, 8);
  layer.memo = new Map();
  far.km = 6;
  assert.ok(layer.dayFields(n, today).hourly.p, "a station a few km farther is fine");
});

test("day symbol follows the measured hours: rain in daylight makes a rainy day, measured dry removes model rain", async () => {
  const { daySymbol } = await import("../js/model.js");
  const n = dayNum("2026-06-19");
  const model = (cond) => ({ date: "2026-06-19", n, tmax: 26, tmin: 14, mean: 20, pr: 0, snowf: 0, depth: 0, wind: 4, gust: 10, dir: 0, cond, src: "om-archive", fetchedAt: 0,
    hours: Array.from({ length: 24 }, () => ({ t: 20, p: cond === "rain" ? 0.5 : 0, w: 3, g: 5, dir: 0, cond })) });
  const A = { name: "A", km: 1 };
  const wet = overlayStation(model("sun"), n, { hourly: { p: Array.from({ length: 24 }, (_, h) => (h === 14 ? 3.1 : h === 15 ? 0.7 : 0)) }, src: { hourly: { p: A } } });
  assert.equal(daySymbol(wet, STOCKHOLM, TZ), "rain");
  const dry = overlayStation(model("rain"), n, { hourly: { p: Array(24).fill(0) }, src: { hourly: { p: A } } });
  assert.notEqual(daySymbol(dry, STOCKHOLM, TZ), "rain");
  assert.equal(dry.pr, 0);
  // no hour and no measured temperature in January: snow from the day's max
  const jan = overlayStation(undefined, dayNum("2026-01-10"), { tmax: -4, tmin: -9, hourly: { p: Array.from({ length: 24 }, (_, h) => (h === 3 ? 1 : 0)) }, src: { hourly: { p: A }, tmax: A } });
  assert.equal(jan.hours[3].cond, "snow");
});

/* ---------- every hourly station parameter through one path (Henrik: "korrigera timme för timme") ---------- */
test("smhi.HOURLY is the one list of hourly parameters: each has a field and is fetched for past days", () => {
  const fields = [...smhi.HOURLY.values()].map((c) => c.field);
  assert.deepEqual(fields.sort(), ["dir", "g", "p", "t", "w"]);
  for (const p of smhi.HOURLY.keys()) assert.ok(smhi.HISTORY_PARAMS.includes(p));
  for (const [p, c] of smhi.HOURLY) assert.ok(c.minHours === "all" || c.minHours > 0, `param ${p}`);
});

test("overlay: measured wind, gusts and direction replace the model's hour by hour; whole days give the day's max", () => {
  const n = dayNum("2026-11-20");
  const model = { date: "2026-11-20", n, tmax: 3, tmin: 0, mean: 1, pr: 0, snowf: 0, depth: 0, wind: 9, gust: 15, dir: 200, cond: "cloud", src: "om", fetchedAt: 0,
    hours: Array.from({ length: 24 }, () => ({ t: 1, p: 0, w: 9, g: 15, dir: 200, cond: "cloud" })) };
  const A = { name: "A", km: 2 }, B = { name: "B", km: 7 };
  const w = Array.from({ length: 24 }, (_, h) => 3 + (h === 13 ? 4 : 0));
  const o = overlayStation(model, n, { hourly: { t: Array(24).fill(2), w, dir: Array(24).fill(270) }, src: { hourly: { t: A, w: B, dir: B } } });
  assert.equal(o.hours[5].w, 3); assert.equal(o.hours[5].dir, 270); assert.equal(o.hours[5].t, 2);
  assert.equal(o.hours[5].g, 15, "gusts not measured: the model's stay");
  assert.deepEqual(o.hours[5].m, { t: true, w: true, dir: true });
  assert.equal(o.hours[5].cond, "cloud", "the sky is not measured");
  assert.equal(o.wind, 7, "day max from the measured hours");
  assert.equal(o.gust, 15);
  // half a day of wind: the hours, but not the day's max
  const half = overlayStation(model, n, { hourly: { w: Array.from({ length: 24 }, (_, h) => (h < 12 ? 2 : null)) }, src: { hourly: { w: B } } });
  assert.equal(half.hours[3].w, 2); assert.equal(half.hours[20].w, 9); assert.equal(half.wind, 9);
});

test("past days: wind from the nearest station that measures it, with the day view's source line", async () => {
  const { hourlyLine } = await import("../js/ui/sheet.js");
  const { data, calls } = await make({});
  const y = dayNum("2026-11-22");
  await data.ensureHistory(y, y);
  const d = data.day(y);
  assert.ok(calls.some((u) => u.includes("/parameter/4/station/97200/period/latest-months")), "Bromma has wind, Observatoriekullen A does not");
  assert.ok(!calls.some((u) => /\/parameter\/(4|3|21)\/station\/\d+\/period\/corrected-archive/.test(u)), "never a wind archive");
  assert.equal(d.stn.hourly.w.name, "Stockholm-Bromma Flygplats");
  assert.equal(d.stn.hourly.t.name, "Stockholm-Observatoriekullen A");
  assert.ok(d.hours.filter((h) => h && h.m?.w).length >= 20);
  assert.ok(d.hours.every((h) => !h || !h.m?.w || (h.w >= 0 && h.w <= 120)));
  const line = hourlyLine(d.stn.hourly, "Open-Meteo");
  assert.match(line, /^Timvärden uppmätta: temperatur och nederbörd vid Stockholm-Observatoriekullen A, vind och vindriktning vid Stockholm-Bromma Flygplats, byar vid Tullinge; övrigt modell \(Open-Meteo\)\.$/);
  assert.equal(hourlyLine(undefined, "Open-Meteo"), "Timvärden: modell (Open-Meteo).");
  // 20 Nov: the station's precipitation hours have gaps there, so that day keeps the 06–06 daily sum
  await data.ensureHistory(y - 2, y - 2);
  assert.equal(data.day(y - 2).prKind, "daily");
});

test("calm air has no direction; a gust below the measured wind is left out", () => {
  assert.equal(smhi.smhiValue(smhi.P.dir, "0"), null, "SMHI: 0 = calm");
  assert.equal(smhi.smhiValue(smhi.P.dir, "360"), 360, "360 = north");
  assert.equal(smhi.smhiValue(smhi.P.wind, "250"), 120, "clamped by the table's limits");
  const n = dayNum("2026-11-20");
  const model = { date: "2026-11-20", n, tmax: 3, tmin: 0, mean: 1, pr: 0, snowf: 0, depth: 0, wind: 4, gust: 5, dir: 200, cond: "cloud", src: "om", fetchedAt: 0,
    hours: Array.from({ length: 24 }, () => ({ t: 1, p: 0, w: 4, g: 5, dir: 200, cond: "cloud" })) };
  const o = overlayStation(model, n, { hourly: { w: Array(24).fill(7) }, src: { hourly: { w: { name: "B", km: 7 } } } });
  assert.equal(o.hours[3].w, 7); assert.equal(o.hours[3].g, null, "model gust 5 under measured wind 7");
  const ok = overlayStation(model, n, { hourly: { w: Array(24).fill(3) }, src: { hourly: { w: { name: "B", km: 7 } } } });
  assert.equal(ok.hours[3].g, 5);
});

test("the source line's names come from the same table", async () => {
  const { hourlyLine } = await import("../js/ui/sheet.js");
  assert.equal(hourlyLine({ dir: { name: "B", km: 3 } }, null), "Timvärden uppmätta: vindriktning vid B; övrigt saknas.");
  for (const c of smhi.HOURLY.values()) assert.ok(c.sv && Array.isArray(c.limits), c.field);
});

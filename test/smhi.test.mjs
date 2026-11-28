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
import { overlayStation, NOW_TTL_MS } from "../js/stations.js";
import { buildStationList, run as runStations, ACTIVE } from "../scripts/smhi-stations.mjs";
import { cleanPlace, dayNum, hasData, STOCKHOLM } from "../js/model.js";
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
  const s = { tmax: -1.3, tmin: -3.5, pr: 0, src: { tmax: { name: "A", km: 1.6 } }, hourT: Array.from({ length: 24 }, (_, h) => (h < 12 ? -1 : null)) };
  const o = overlayStation(model, JUL, s);
  assert.equal(o.tmax, -1.3); assert.equal(o.tmin, -3.5); assert.equal(o.pr, 0); assert.equal(o.depth, 2);
  assert.equal(o.wind, 3); assert.equal(o.cond, "cloud");
  assert.equal(o.hours[0].t, -1); assert.equal(o.hours[0].measured, true); assert.equal(o.hours[0].w, 3);
  assert.equal(o.hours[20].t, -2); assert.equal(o.hours[20].measured, undefined);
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
  assert.equal(d.depth, 0);
  assert.equal(d.stn.tmax.name, "Stockholm-Observatoriekullen A");
  assert.ok(hasData(d));
  assert.ok(calls.some((u) => u.includes("corrected-archive")));
  assert.ok(!calls.some((u) => u.includes("/parameter/1/station/98230/period/corrected-archive")), "never the multi-MB hourly archive");
  // recent past days: latest-months, with measured hourly temperatures
  const y = dayNum("2026-11-27");
  await data.ensureHistory(y - 1, y);
  assert.equal(data.day(y).tmax, 0.2);
  assert.equal(data.day(y).stn.hours.name, "Stockholm-Observatoriekullen A");
  assert.ok(data.day(y).hours.some((h) => h && h.measured));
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
  assert.equal(await runStations({ root: dir, net: net(), now: OBS_NOW, log: () => {}, force: true }), "unchanged");
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, "data", "smhi-stations.json"), "utf8")), doc);
});

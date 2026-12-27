// Records ("topplistan"): chunk plan, top lists with one entry per weather event, validation,
// and the fetch chain in WeatherData: cache first, chunks newest first, stop at the first failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNet } from "../js/net.js";
import { MemoryCache } from "../js/cache.js";
import { WeatherData, RECORDS_RETRY_MS } from "../js/data.js";
import { dayNum, isoOf, STOCKHOLM } from "../js/model.js";
import { CATS, chunksUntil, chunkStale, cleanRecords, pickTop, recordsView, summarizeChunk, withMeasured, OPEN_CHUNK_TTL_MS } from "../js/records.js";
import { mockFetch, fixture, FIXTURE_NOW } from "./helpers/fixtures.mjs";

const TODAY = dayNum("2026-11-28");
const cat = (id) => CATS.find((c) => c.id === id);
const EMPTY = Object.fromEntries(CATS.map((c) => [c.id, []]));
const isRecords = (u) => u.includes("archive-api.open-meteo.com") && u.includes("snow_depth_max");
const MODES = ["500", "429", "timeout", "invalid", "network"];

test("chunks: five-year blocks from 1940, newest first; only the last one is open", () => {
  const plan = chunksUntil(TODAY - 6);
  assert.equal(plan.length, 18);
  assert.equal(isoOf(plan[0].from), "2025-01-01");
  assert.equal(isoOf(plan[0].to), "2026-11-22");
  assert.equal(plan[0].complete, false);
  assert.equal(isoOf(plan.at(-1).from), "1940-01-01");
  assert.equal(isoOf(plan.at(-1).to), "1944-12-31");
  assert.ok(plan.slice(1).every((c) => c.complete));
  for (const c of plan) assert.ok(c.to - c.from < 1827, "at most five years per request");
});

test("pickTop: best first, one entry per event (7 days apart), newer day wins a tie", () => {
  const e = [
    { n: 100, v: 30 }, { n: 101, v: 31 }, { n: 102, v: 29 }, // one heat wave
    { n: 200, v: 28 }, { n: 300, v: 28 }, { n: 400, v: 10 },
  ];
  assert.deepEqual(pickTop(e, cat("warm"), 3), [{ n: 101, v: 31 }, { n: 300, v: 28 }, { n: 200, v: 28 }]);
  assert.deepEqual(pickTop(e, cat("cold"), 2).map((x) => x.n), [400, 300]);
});

test("summarizeChunk: real ERA5 days -> top lists; julafton only for the whitest Christmas; metres -> cm", () => {
  const doc = fixture("openmeteo-records-stockholm.json");
  const r = summarizeChunk(doc, dayNum("1940-01-01"), dayNum("2026-11-22"));
  assert.equal(r.lists.warm[0].n, dayNum("1975-08-08"));
  assert.equal(r.lists.warm[0].v, 32.5);
  assert.ok(!r.lists.warm.some((e) => e.n === dayNum("1975-08-07")), "the day before is the same heat wave");
  assert.equal(r.lists.cold[0].v, -25.3);
  assert.ok(r.lists.xmas.every((e) => isoOf(e.n).endsWith("-12-24")));
  assert.equal(r.lists.xmas[0].n, dayNum("2012-12-24"));
  assert.equal(r.lists.xmas[0].v, 36);
  assert.ok(r.lists.rain.every((e) => e.v >= 0.1));
});

test("summarizeChunk: hostile or broken answers are rejected or clamped", () => {
  const from = dayNum("2000-01-01"), to = dayNum("2000-12-31");
  for (const bad of [null, [], "x", { error: true, reason: "x" }, { daily: {} }, { daily: { time: "2000-01-01" } }]) {
    assert.equal(summarizeChunk(bad, from, to), null);
  }
  const r = summarizeChunk({ daily: {
    time: ["2000-06-01", "2000-06-02", "1999-01-01", "<img>", "2000-12-24"],
    temperature_2m_max: [1e9, "25", 99, 40, -5], temperature_2m_min: [null, true, -99, -40, -10],
    rain_sum: [-5, 3, 0, 0, 0], snowfall_sum: [0, 0, 0, 0, 0], snow_depth_max: [0, 0, 5, 5, 0.5], wind_gusts_10m_max: [10, 12, 0, 0, 3],
  } }, from, to);
  assert.equal(r.days, 2 + 1, "out-of-range and malformed dates are dropped");
  assert.equal(r.lists.warm[0].v, 25, "an impossible 1e9 is dropped, not clamped into a record");
  assert.deepEqual(r.lists.xmas, [{ n: dayNum("2000-12-24"), v: 50 }]);
  assert.deepEqual(r.lists.rain.map((e) => e.v), [3], "negative rain is dropped");
});

test("cleanRecords: stored data is re-validated", () => {
  assert.equal(cleanRecords(null), null);
  assert.equal(cleanRecords({ v: 2, chunks: {} }), null);
  const c = cleanRecords({ v: 1, chunks: {
    1990: { lists: { ...EMPTY, warm: [{ n: 8000, v: 31 }, { n: "x", v: 2 }, { n: 8000.5, v: 1 }], cold: "nope" }, last: 9000, at: 5, complete: true },
    1995: { lists: { warm: [{ n: 9900, v: 30 }], cold: [] }, last: 10000, at: 5, complete: true }, // stored before "depth" existed
    "../x": { lists: {} },
  } });
  assert.deepEqual(Object.keys(c.chunks), ["1990", "1995"]);
  assert.equal(c.chunks[1990].refetch, false);
  assert.equal(c.chunks[1995].refetch, true, "a block without a list for every category is fetched whole again");
  assert.equal(c.chunks[1995].complete, false);
  assert.deepEqual(c.chunks[1995].lists.warm, [{ n: 9900, v: 30 }], "its lists still show meanwhile");
  assert.equal(cleanRecords({ v: 1, chunks: { 1995: { ...c.chunks[1995] } } }).chunks[1995].refetch, true, "the flag survives being stored");
  assert.deepEqual(c.chunks[1990].lists.warm, [{ n: 8000, v: 31 }]);
  assert.deepEqual(c.chunks[1990].lists.cold, []);
});

test("chunkStale: complete chunks are never fetched again; the open one weekly", () => {
  const [open, done] = chunksUntil(TODAY - 6);
  assert.equal(chunkStale(null, done, 0), true);
  assert.equal(chunkStale({ complete: true, at: 0 }, done, 1e13), false);
  assert.equal(chunkStale({ complete: false, at: 0, last: done.to - 30 }, done, 1), true, "its years ended since");
  const after = (done.to + 2) * 864e5;
  assert.equal(chunkStale({ complete: false, at: after, last: done.to - 20 }, done, after + 1000), false, "topped up after its end: wait a day");
  assert.equal(chunkStale({ complete: false, at: after, last: done.to - 20 }, done, after + 864e5 + 1), true);
  assert.equal(chunkStale({ complete: false, at: 1000, last: open.to - 7 }, open, 1000 + OPEN_CHUNK_TTL_MS - 1), false);
  assert.equal(chunkStale({ complete: false, at: 1000, last: open.to - 7 }, open, 1000 + OPEN_CHUNK_TTL_MS + 1), true);
});

// The station list is withheld by default, so these tests time the Open-Meteo chunks alone; the snow-depth
// tests below hand it out.
const NO_STATIONS = (u) => (u.includes("smhi-stations") ? "500" : null);
async function make({ fail = NO_STATIONS, cache = new MemoryCache(), now = FIXTURE_NOW, calls = [], pace = 0 } = {}) {
  const net = createNet({ fetchImpl: mockFetch(fail, calls), timeoutMs: 30, retryDelayMs: 1 });
  let t = now;
  const t0 = Date.now();
  const data = new WeatherData({ cache, net, now: () => t + (Date.now() - t0) }); // the clock runs, so pacing can pass
  data.recordsPaceMs = pace;
  const events = [];
  data.onChange = (what) => events.push(what);
  await data.setPlace(STOCKHOLM);
  return { data, cache, calls, events, setNow: (x) => { t = x; } };
}

test("ensureRecords: all 18 chunks, newest first, stored; a second visit fetches nothing", async () => {
  const { data, cache, calls, events } = await make();
  const v = await data.ensureRecords();
  const rc = calls.filter(isRecords);
  assert.equal(rc.length, 18);
  assert.match(rc[0], /start_date=2025-01-01&end_date=2026-11-22/);
  assert.match(rc.at(-1), /start_date=1940-01-01&end_date=1944-12-31/);
  assert.equal(v.complete, true);
  assert.equal(v.fromYear, 1940);
  assert.equal(v.toYear, 2026);
  assert.equal(v.text, null);
  assert.equal(v.lists.warm[0].n, dayNum("1975-08-08"));
  assert.equal(v.lists.cold[0].n, dayNum("1940-01-18"));
  assert.ok(events.includes("records"));

  const again = await make({ cache, now: FIXTURE_NOW + 3 * 864e5 });
  const v2 = await again.data.ensureRecords();
  assert.equal(again.calls.filter(isRecords).length, 0, "cached: no archive request");
  assert.deepEqual(v2.lists, v.lists);
});

for (const mode of MODES) {
  test(`ensureRecords: archive ${mode} -> stops at once, Swedish notice with retry, never throws`, async () => {
    const { data, calls } = await make({ fail: (u) => (isRecords(u) ? mode : null) });
    const v = await data.ensureRecords();
    assert.ok(calls.filter(isRecords).length <= 2, "no hammering: one try (plus one retry for transient errors)");
    assert.equal(v.busy, false);
    assert.equal(v.retry, true);
    assert.match(v.text, /Rekorden kunde inte hämtas just nu/);
    assert.deepEqual(v.lists.warm, []);
  });
}

test("ensureRecords: a failure halfway keeps the newer years, says which, and resumes later", async () => {
  let failFrom = "1980"; // chunks before 1985 fail
  const fail = (u) => (isRecords(u) && /start_date=(\d{4})/.exec(u)[1] <= failFrom ? "500" : null);
  const cache = new MemoryCache();
  const { data, calls, setNow } = await make({ cache, fail });
  const v = await data.ensureRecords();
  assert.equal(v.fromYear, 1985);
  assert.equal(v.complete, false);
  assert.match(v.text, /^Visar 1985–2026\. Äldre år kunde inte hämtas just nu\.$/);
  assert.equal(v.lists.warm[0].n, dayNum("2022-07-21"), "best of the years it has");

  // inside the cool-down nothing is asked again, unless the user presses retry
  const n0 = calls.filter(isRecords).length;
  await data.ensureRecords();
  assert.equal(calls.filter(isRecords).length, n0);

  failFrom = "0000";
  setNow(FIXTURE_NOW + RECORDS_RETRY_MS + 1);
  const v2 = await data.ensureRecords();
  assert.equal(v2.complete, true);
  assert.equal(v2.lists.warm[0].n, dayNum("1975-08-08"));
  assert.equal(calls.filter(isRecords).length - n0, 9, "only the missing chunks");
});

test("ensureRecords: the retry button skips the 10-minute wait; a 429 still waits for the host's cool-down", async () => {
  let down = "500";
  const { data } = await make({ fail: (u) => (isRecords(u) ? down : null) });
  await data.ensureRecords();
  down = null;
  assert.equal((await data.ensureRecords()).complete, false, "no new try inside the wait");
  assert.equal((await data.ensureRecords({ force: true })).complete, true, "the button tries at once");

  const b = await make({ fail: (u) => (isRecords(u) ? "429" : null) });
  await b.data.ensureRecords();
  const v = await b.data.ensureRecords({ force: true });
  assert.equal(v.complete, false, "net.js refuses archive-api for 15 minutes after a 429");
  assert.match(v.text, /kunde inte hämtas/);
});

test("ensureRecords: the weekly top-up asks only for the days after the stored ones", async () => {
  const cache = new MemoryCache();
  await (await make({ cache })).data.ensureRecords();
  const later = FIXTURE_NOW + OPEN_CHUNK_TTL_MS + 864e5;
  const { data, calls } = await make({ cache, now: later });
  const v = await data.ensureRecords();
  const rc = calls.filter(isRecords);
  assert.equal(rc.length, 1);
  assert.match(rc[0], /start_date=2026-11-22&end_date=2026-11-30/, "from the day after the stored last day (2026-11-21)");
  assert.equal(v.complete, true);
  assert.equal(v.lists.warm[0].n, dayNum("1975-08-08"), "older lists kept");
  assert.ok(v.lists.warm.some((e) => e.n === dayNum("2022-07-21")));
});

test("ensureRecords: a failed refresh of the open chunk keeps the lists and shows no notice", async () => {
  const cache = new MemoryCache();
  await (await make({ cache })).data.ensureRecords();
  const later = FIXTURE_NOW + OPEN_CHUNK_TTL_MS + 864e5;
  const { data, calls } = await make({ cache, now: later, fail: (u) => (isRecords(u) ? "500" : null) });
  const v = await data.ensureRecords();
  assert.equal(calls.filter(isRecords).length, 2, "only the open chunk, one retry");
  assert.equal(v.complete, true);
  assert.equal(v.text, null);
  assert.equal(v.lists.warm[0].n, dayNum("1975-08-08"));
});

test("ensureRecords: a broken cache is survived", async () => {
  const cache = { getDays: async () => [], putDays: async () => {}, getMeta: async () => { throw new Error("quota"); }, setMeta: async () => { throw new Error("quota"); } };
  const { data } = await make({ cache });
  const v = await data.ensureRecords();
  assert.equal(v.complete, true);
});

test("ensureRecords: switching place mid-fetch drops the old answer and never runs two fetches for the new place", async () => {
  const { data, calls } = await make({ pace: 5 });
  const a = data.ensureRecords();
  await new Promise((r) => setTimeout(r, 1));
  const other = { ...STOCKHOLM, id: "57.71,11.97", name: "Göteborg", lat: 57.71, lon: 11.97 };
  await data.setPlace(other);
  assert.equal(data.records, null);
  const b1 = data.ensureRecords();
  const views = [];
  data.onChange = (w) => { if (w === "records") views.push(data.records); };
  assert.equal(await a, null, "Stockholm's run gives nothing to Göteborg");
  const b2 = data.ensureRecords(); // the sheet is reopened while B runs: same run, not a second one
  assert.equal(b1, b2);
  await b2;
  const forB = calls.filter((u) => isRecords(u) && u.includes("latitude=57.7100"));
  assert.equal(forB.length, 18);
  assert.equal(new Set(forB).size, 18, "each chunk once");
  assert.ok(views.every((v) => v === null || v.fromYear !== undefined));
});

test("ensureRecords: chunks are paced, keep going in the background, tell what is left, and are capped per hour", async () => {
  const { data, calls, setNow, events } = await make({ pace: 20 });
  const t0 = Date.now();
  const p = data.ensureRecords();
  // look when the third chunk is in, not after a fixed time: a busy machine runs the timers late
  while (!(data.records?.chunksDone >= 3)) {
    assert.ok(Date.now() - t0 < 5000, "three chunks arrive");
    await new Promise((r) => setTimeout(r, 2));
  }
  const sent = calls.filter(isRecords).length, ms = Date.now() - t0;
  assert.ok(sent <= 1 + (ms + 5) / 20, `paced: ${sent} chunks in ${ms} ms at 20 ms each`);
  assert.equal(data.records.busy, true);
  assert.match(data.records.text, /^Hämtar 1940–20[01]4, ungefär 1 min kvar$/, "says which years are still coming");
  assert.ok(data.records.chunksDone < data.records.chunksAll);
  // closing the sheet does not stop it (Henrik closed it after a minute and saw only 2005 onwards)
  const v = await p;
  assert.ok(Date.now() - t0 >= 17 * 20);
  assert.equal(v.complete, true);
  assert.equal(v.fromYear, 1940);
  assert.ok(events.filter((e) => e === "records").length >= 18);
  calls.length = 0;
  setNow(FIXTURE_NOW + 1000);
  data.recordsPaceMs = 0;
  await data.ensureRecords();
  assert.equal(calls.filter(isRecords).length, 0, "nothing left to fetch");

  // another place in the same hour: 18 + 6 = 24 chunks, then the cap
  const other = { ...STOCKHOLM, id: "57.71,11.97", name: "Göteborg", lat: 57.71, lon: 11.97 };
  await data.setPlace(other);
  const v3 = await data.ensureRecords();
  assert.equal(calls.filter(isRecords).length, 6, "the hourly cap holds across places (18 + 6 = 24)");
  assert.match(v3.text, /hämtas senare/);
  // an app restart does not reset the count: the log is in the cache
  const again = await make({ cache: data.cache, now: FIXTURE_NOW + 2000 });
  await again.data.setPlace(other);
  assert.match((await again.data.ensureRecords()).text, /hämtas senare/);
  assert.equal(again.calls.filter(isRecords).length, 0);
  setNow(FIXTURE_NOW + 3600e3 + 1);
  const v4 = await data.ensureRecords();
  assert.equal(v4.complete, true);
  // a third place the same day: 36 chunks a day in all (18 + 18 so far)
  const third = { ...STOCKHOLM, id: "65.58,22.15", name: "Luleå", lat: 65.58, lon: 22.15 };
  await data.setPlace(third);
  calls.length = 0;
  setNow(FIXTURE_NOW + 3 * 3600e3);
  const v5 = await data.ensureRecords();
  assert.equal(calls.filter(isRecords).length, 0, "the daily cap holds");
  assert.match(v5.text, /hämtas senare/);
  setNow(FIXTURE_NOW + 864e5 + 1);
  assert.equal((await data.ensureRecords()).complete, true, "the next day it carries on");
});

test("summarizeChunk: a record next to a chunk border survives the spacing on both sides", () => {
  const T = (iso, v) => [iso, v];
  const doc = (rows) => ({ daily: { time: rows.map((r) => r[0]), temperature_2m_min: rows.map((r) => r[1]) } });
  // chunk 1975-79 ends 31 Dec 1979 at -25 (and 26 Dec at -24); chunk 1980-84 opens 3 Jan 1980 at -26
  const a = summarizeChunk(doc([T("1979-12-26", -24), T("1979-12-31", -25), T("1979-06-01", 10)]), dayNum("1975-01-01"), dayNum("1979-12-31"));
  const b = summarizeChunk(doc([T("1980-01-03", -26), T("1980-06-01", 10)]), dayNum("1980-01-01"), dayNum("1984-12-31"));
  const top = pickTop([...a.lists.cold, ...b.lists.cold], cat("cold"), 2);
  assert.deepEqual(top.map((e) => isoOf(e.n)), ["1980-01-03", "1979-12-26"]);
});

test("summarizeChunk: a day 7+ days from the border, suppressed by a day the next chunk beats, is kept", () => {
  const doc = (rows) => ({ daily: { time: rows.map((r) => r[0]), temperature_2m_min: rows.map((r) => r[1]) } });
  const a = summarizeChunk(doc([["1979-12-24", -24], ["1979-12-30", -25]]), dayNum("1975-01-01"), dayNum("1979-12-31"));
  const b = summarizeChunk(doc([["1980-01-02", -26]]), dayNum("1980-01-01"), dayNum("1984-12-31"));
  assert.deepEqual(pickTop([...a.lists.cold, ...b.lists.cold], cat("cold"), 2).map((e) => isoOf(e.n)), ["1980-01-02", "1979-12-24"]);
});

test("open chunk with no values yet (new five-year block): stored as empty, not an error", async () => {
  // 2030-01-03: the new block 2030-.. covers no archived day yet
  const r = summarizeChunk({ daily: { time: ["2029-12-28"], temperature_2m_max: [null] } }, dayNum("2029-12-28"), dayNum("2029-12-28"));
  assert.equal(r.days, 0);
});

test("recordsView: nothing stored -> empty lists, no years", () => {
  const v = recordsView({ chunks: {} }, chunksUntil(TODAY - 6));
  assert.equal(v.fromYear, null);
  assert.equal(v.chunksDone, 0);
  assert.ok(CATS.every((c) => Array.isArray(v.lists[c.id]) && !v.lists[c.id].length));
});

test("pacing holds across runs: a restart or place switch does not send its first chunk at once", async () => {
  const cache = new MemoryCache();
  const a = await make({ cache, pace: 200 });
  const pa = a.data.ensureRecords();
  await new Promise((r) => setTimeout(r, 20)); // first chunk sent
  assert.equal(a.calls.filter(isRecords).length, 1);
  // a second tab / a restart with the same cache: its first chunk waits for the pace too
  const b = await make({ cache, pace: 200 });
  const other = { ...STOCKHOLM, id: "57.71,11.97", name: "Göteborg", lat: 57.71, lon: 11.97 };
  await b.data.setPlace(other);
  b.data.ensureRecords();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(b.calls.filter(isRecords).length, 0, "waits for the pace after the other tab's chunk");
  await a.data.setPlace(other); await b.data.setPlace(STOCKHOLM); // stop both runs
  await pa;
});

test("a 30-year normals request is logged and makes the records wait for it", async () => {
  const cache = new MemoryCache();
  const { data, calls } = await make({ cache, pace: 30 });
  await cache.setMeta(STOCKHOLM.id, "normals", null);
  data._snap = Promise.reject(new Error("no snapshot")); data._snap.catch(() => {});
  await data.getNormals();
  const log = await cache.getMeta("*", "archiveSent");
  assert.equal(log.length, 1);
  assert.equal(log[0][1], 6);
  const p = data.ensureRecords();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls.filter(isRecords).length, 0, "6 units × 30 ms = 180 ms before the first chunk");
  await data.setPlace({ ...STOCKHOLM, id: "x", name: "x" });
  await p;
});

test("withMeasured: a measured day counts with the station's value, every other day keeps the model's", () => {
  const jul = dayNum("2012-12-24"), jul10 = dayNum("2010-12-24"), jul81 = dayNum("1981-12-24");
  const model = [{ n: jul, v: 36 }, { n: jul10, v: 20 }, { n: jul81, v: 25 }];
  const measured = new Map([[jul, 40], [jul10, 0], [dayNum("2001-12-24"), 18], [dayNum("2001-12-23"), 30], [dayNum("1999-12-24"), 1e6]]);
  const out = withMeasured(model, cat("xmas"), measured);
  assert.deepEqual(pickTop(out, cat("xmas")).map((e) => [isoOf(e.n), e.v]), [["2012-12-24", 40], ["1981-12-24", 25], ["2001-12-24", 18]],
    "0 cm measured beats the model's 20 (bare ground); only julaftons; an impossible value is dropped");
  assert.equal(withMeasured(model, cat("xmas"), null), model);
  assert.equal(withMeasured(model, cat("xmas"), new Map()), model);
});

test("pickTop: deepest snow is one entry per winter", () => {
  const e = [{ n: dayNum("2010-12-28"), v: 38 }, { n: dayNum("2011-02-10"), v: 45 }, { n: dayNum("2012-12-26"), v: 42 }, { n: dayNum("2013-03-20"), v: 30 }];
  assert.deepEqual(pickTop(e, cat("depth")).map((x) => isoOf(x.n)), ["2011-02-10", "2012-12-26"]);
});

async function untilMeasured(data) {
  for (let i = 0; i < 400 && !data.records?.measured; i++) await new Promise((r) => setTimeout(r, 10));
  return data.records;
}

test("snow depth in the records is the day view's: measured at the SMHI station where there is one (Henrik: 29 in the list, 40 cm on the day)", async () => {
  const { data, calls } = await make({ fail: () => null });
  await data.ensureRecords();
  const v = await untilMeasured(data);
  assert.equal(v.measured, true);
  const jul = dayNum("2012-12-24");
  assert.deepEqual(v.lists.xmas[0], { n: jul, v: 40 }, "Observatoriekullen measured 40 cm (ERA5: 36)");
  assert.ok(v.lists.depth.length > 0, "deepest snow is listed");
  assert.ok(!v.lists.depth.some((e, i) => v.lists.depth.some((o, j) => j !== i && Math.abs(o.n - e.n) < 120)), "one per winter");
  // the day view shows the same value for that day (the ERA5 day, as the archive month would give it, said 36)
  for (let n = jul - 1; n <= jul + 1; n++) data.days.set(n, { date: isoOf(n), n, tmax: 0, tmin: -3, mean: -1, pr: 1, snowf: 0, depth: 36, wind: 3, gust: 5, dir: 90, cond: "cloud", src: "om-archive", fetchedAt: 0, hours: null });
  await data.ensureHistory(jul - 1, jul + 1);
  assert.equal(data.day(jul).depth, 40);
  assert.ok(data.day(jul).stn.depth, "and says it was measured");
  // a 1981 value flagged suspect (Y) is not used, there or here: that julafton keeps the model's value
  const jul81 = dayNum("1981-12-24");
  assert.deepEqual(v.lists.xmas.find((e) => e.n === jul81), { n: jul81, v: 26 }, "ERA5's 26, not the suspect 29");
  // a second visit fetches no station series again
  const n0 = calls.filter((u) => u.includes("smhi.se")).length;
  await data.ensureRecords();
  assert.equal(calls.filter((u) => u.includes("smhi.se")).length, n0);
});

test("snow depth in the records: without SMHI the lists stay ERA5's", async () => {
  const { data } = await make({ fail: (u) => (u.includes("smhi.se") ? "500" : null) });
  const v = await data.ensureRecords();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!data.records.measured);
  assert.deepEqual(v.lists.xmas[0], { n: dayNum("2012-12-24"), v: 36 });
});

test("records after an update that added a list: the stored lists show at once, each block is fetched whole once more", async () => {
  const cache = new MemoryCache();
  const first = await make({ cache });
  await first.data.ensureRecords();
  const old = await cache.getMeta(STOCKHOLM.id, "records");
  for (const c of Object.values(old.chunks)) delete c.lists.depth; // as stored before "Djupaste snön"
  await cache.setMeta(STOCKHOLM.id, "records", old);
  const { data, calls } = await make({ cache, now: FIXTURE_NOW + 2 * 864e5 }); // a new day's archive budget
  const views = [];
  data.onChange = (w) => { if (w === "records") views.push(data.records); };
  const v = await data.ensureRecords();
  assert.ok(views[0].lists.warm.length === 5, "the old lists show before any fetch");
  const rc = calls.filter(isRecords);
  assert.equal(rc.length, 18);
  assert.match(rc.at(-1), /start_date=1940-01-01&end_date=1944-12-31/, "whole blocks, not top-ups");
  assert.equal(v.lists.depth.length, 5);
  calls.length = 0;
  await data.ensureRecords();
  assert.equal(calls.filter(isRecords).length, 0, "once");
});

test("snow depth in the records: a run without the station list is not kept, and the next one catches up", async () => {
  let down = true;
  const { data } = await make({ fail: (u) => (down && u.includes("smhi-stations") ? "500" : null) });
  assert.equal(await data.recordsMeasured(), null);
  down = false;
  data.stations._listFailAt = 0; // the station layer's own 10-minute wait has passed
  const a = data.recordsMeasured(), b = data.recordsMeasured();
  assert.equal(a, b, "one run at a time");
  assert.equal((await a).depth.get(dayNum("2012-12-24")), 40);
});

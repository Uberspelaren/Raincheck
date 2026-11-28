// Records ("topplistan"): chunk plan, top lists with one entry per weather event, validation,
// and the fetch chain in WeatherData: cache first, chunks newest first, stop at the first failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNet } from "../js/net.js";
import { MemoryCache } from "../js/cache.js";
import { WeatherData, RECORDS_RETRY_MS } from "../js/data.js";
import { dayNum, isoOf, STOCKHOLM } from "../js/model.js";
import { CATS, chunksUntil, chunkStale, cleanRecords, pickTop, recordsView, summarizeChunk, OPEN_CHUNK_TTL_MS } from "../js/records.js";
import { mockFetch, fixture, FIXTURE_NOW } from "./helpers/fixtures.mjs";

const TODAY = dayNum("2026-11-28");
const cat = (id) => CATS.find((c) => c.id === id);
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
  assert.equal(r.lists.warm[0].v, 60, "clamped to the limit");
  assert.deepEqual(r.lists.xmas, [{ n: dayNum("2000-12-24"), v: 50 }]);
  assert.deepEqual(r.lists.rain.map((e) => e.v), [3], "negative rain clamps to 0 and is not a record");
});

test("cleanRecords: stored data is re-validated", () => {
  assert.equal(cleanRecords(null), null);
  assert.equal(cleanRecords({ v: 2, chunks: {} }), null);
  const c = cleanRecords({ v: 1, chunks: {
    1990: { lists: { warm: [{ n: 8000, v: 31 }, { n: "x", v: 2 }, { n: 8000.5, v: 1 }], cold: "nope" }, last: 9000, at: 5, complete: true },
    "../x": { lists: {} },
  } });
  assert.deepEqual(Object.keys(c.chunks), ["1990"]);
  assert.deepEqual(c.chunks[1990].lists.warm, [{ n: 8000, v: 31 }]);
  assert.deepEqual(c.chunks[1990].lists.cold, []);
});

test("chunkStale: complete chunks are never fetched again; the open one weekly", () => {
  const [open, done] = chunksUntil(TODAY - 6);
  assert.equal(chunkStale(null, done, 0), true);
  assert.equal(chunkStale({ complete: true, at: 0 }, done, 1e13), false);
  assert.equal(chunkStale({ complete: false, at: 0, last: open.to - 30 }, done, 1), true, "its years ended since");
  assert.equal(chunkStale({ complete: false, at: 1000, last: open.to - 7 }, open, 1000 + OPEN_CHUNK_TTL_MS - 1), false);
  assert.equal(chunkStale({ complete: false, at: 1000, last: open.to - 7 }, open, 1000 + OPEN_CHUNK_TTL_MS + 1), true);
});

async function make({ fail = () => null, cache = new MemoryCache(), now = FIXTURE_NOW, calls = [] } = {}) {
  const net = createNet({ fetchImpl: mockFetch(fail, calls), timeoutMs: 30, retryDelayMs: 1 });
  let t = now;
  const data = new WeatherData({ cache, net, now: () => t });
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

test("ensureRecords: switching place mid-fetch drops the old place's answer", async () => {
  const { data } = await make();
  const p = data.ensureRecords();
  const other = { ...STOCKHOLM, id: "57.71,11.97", name: "Göteborg", lat: 57.71, lon: 11.97 };
  await data.setPlace(other);
  await p;
  assert.equal(data.records, null, "nothing from Stockholm shown for Göteborg");
});

test("recordsView: nothing stored -> empty lists, no years", () => {
  const v = recordsView({ chunks: {} }, chunksUntil(TODAY - 6));
  assert.equal(v.fromYear, null);
  assert.equal(v.chunksDone, 0);
  assert.ok(CATS.every((c) => Array.isArray(v.lists[c.id]) && !v.lists[c.id].length));
});

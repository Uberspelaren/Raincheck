// The fallback chain: Open-Meteo -> MET Norway -> snapshot -> cache, for every failure mode,
// plus stale-while-revalidate, the forecast TTL, lazy archive months and normals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNet } from "../js/net.js";
import { MemoryCache } from "../js/cache.js";
import { WeatherData, FORECAST_TTL_MS, MET_TTL_MS } from "../js/data.js";
import { dayNum, hasData, STOCKHOLM } from "../js/model.js";
import { mockFetch, fixture, FIXTURE_NOW } from "./helpers/fixtures.mjs";

const TODAY = dayNum("2026-11-28");
const MODES = ["500", "429", "timeout", "invalid", "network"];
const isOM = (u) => u.includes("//api.open-meteo.com");
const isMET = (u) => u.includes("api.met.no");
const isSnap = (u) => u.startsWith("./");
const isArchive = (u) => u.includes("archive-api.open-meteo.com");

async function make({ fail = () => null, cache = new MemoryCache(), now = FIXTURE_NOW, calls = [] } = {}) {
  const net = createNet({ fetchImpl: mockFetch(fail, calls), timeoutMs: 30, retryDelayMs: 1 });
  const data = new WeatherData({ cache, net, now: () => now });
  const events = [];
  data.onChange = (what) => events.push(what);
  await data.setPlace(STOCKHOLM);
  return { data, cache, calls, events };
}
const tenDays = (data) => Array.from({ length: 10 }, (_, i) => data.day(TODAY + i)).filter(hasData).length;

test("all sources fine: Open-Meteo, no notice, cached with a timestamp", async () => {
  const { data, cache, calls } = await make();
  const s = await data.refreshForecast();
  assert.equal(s.layer, "live");
  assert.equal(s.text, null);
  assert.equal(tenDays(data), 10);
  assert.equal(data.day(TODAY).src, "om");
  assert.equal(data.tz, "Europe/Stockholm");
  assert.equal((await cache.getMeta(STOCKHOLM.id, "forecast")).source, "om");
  assert.equal(calls.filter(isMET).length, 0, "MET is only a fallback");
});

for (const mode of MODES) {
  test(`Open-Meteo ${mode} -> MET Norway`, async () => {
    const { data } = await make({ fail: (u) => (isOM(u) ? mode : null) });
    const s = await data.refreshForecast();
    assert.equal(s.layer, "met");
    assert.match(s.text, /Prognos från MET Norway/);
    assert.equal(data.day(TODAY + 2).src, "met");
    assert.ok(tenDays(data) >= 9);
    assert.ok(hasData(data.day(TODAY - 30)), "past days filled from the snapshot");
  });

  test(`Open-Meteo and MET ${mode} -> snapshot`, async () => {
    const { data } = await make({ fail: (u) => (isOM(u) || isMET(u) ? mode : null) });
    const s = await data.refreshForecast();
    assert.equal(s.layer, "snapshot");
    assert.match(s.text, /^Visar sparad prognos från/);
    assert.equal(tenDays(data), 10);
    assert.equal(data.day(TODAY).src, "snapshot");
  });

  test(`everything ${mode} -> cached data with a notice`, async () => {
    const cache = new MemoryCache();
    await (await make({ cache })).data.refreshForecast(); // an earlier visit
    const { data, events } = await make({ cache, fail: () => mode, now: FIXTURE_NOW + 2 * FORECAST_TTL_MS });
    const s = await data.refreshForecast();
    assert.equal(s.layer, "cache");
    assert.match(s.text, /^Visar sparad data från/);
    assert.equal(s.retry, true);
    assert.equal(tenDays(data), 10);
    assert.ok(events.includes("days"));
  });
}

test("nothing anywhere -> a Swedish notice and no exception", async () => {
  const { data } = await make({ fail: () => "network" });
  const s = await data.refreshForecast();
  assert.equal(s.layer, "none");
  assert.match(s.text, /Ingen väderdata just nu/);
  assert.equal(tenDays(data), 0);
});

test("a fresh cache (< 1 h) is used without any request", async () => {
  const cache = new MemoryCache();
  await (await make({ cache })).data.refreshForecast();
  const { data, calls } = await make({ cache, now: FIXTURE_NOW + 30 * 60e3 });
  const s = await data.refreshForecast();
  assert.equal(s.layer, "fresh");
  assert.equal(calls.length, 0);
  assert.equal(tenDays(data), 10);
});

test("stale-while-revalidate: cached days are rendered before the network answers", async () => {
  const cache = new MemoryCache();
  await (await make({ cache })).data.refreshForecast();
  const order = [];
  const net = createNet({ fetchImpl: async (u, o) => { order.push("fetch-start"); await new Promise((r) => setTimeout(r, 20)); return mockFetch()(u, o); } });
  const data = new WeatherData({ cache, net, now: () => FIXTURE_NOW + 2 * FORECAST_TTL_MS });
  await data.setPlace(STOCKHOLM);
  data.onChange = (what) => { if (what === "days") order.push(`render:${tenDays(data)}`); };
  const s = await data.refreshForecast();
  assert.equal(order[0], "render:10", "first render comes from the cache");
  assert.ok(order.indexOf("render:10") < order.indexOf("fetch-start"));
  assert.equal(s.layer, "live");
});

test("a 429 is not retried in a loop: the next refresh skips Open-Meteo during the cool-down", async () => {
  const calls = [];
  const net = createNet({ fetchImpl: mockFetch((u) => (isOM(u) ? "429" : null), calls), retryDelayMs: 1 });
  const data = new WeatherData({ cache: new MemoryCache(), net, now: () => FIXTURE_NOW });
  await data.setPlace(STOCKHOLM);
  await data.refreshForecast();
  await data.refreshForecast({ force: true });
  await data.refreshForecast({ force: true });
  assert.equal(calls.filter(isOM).length, 1);
});

test("concurrent refreshes share one chain", async () => {
  const { data, calls } = await make();
  await Promise.all([data.refreshForecast(), data.refreshForecast(), data.refreshForecast()]);
  assert.equal(calls.filter(isOM).length, 1);
});

test("history: archive months fetched lazily, once, and kept forever", async () => {
  const cache = new MemoryCache();
  const { data, calls } = await make({ cache });
  await data.refreshForecast();
  const jul = dayNum("2025-12-24");
  await data.ensureHistory(jul - 1, jul + 10);
  assert.equal(calls.filter(isArchive).length, 2, "December and January");
  assert.equal(data.day(jul).src, "om-archive");
  assert.equal(data.history.text, null);
  await data.ensureHistory(jul - 1, jul + 10);
  assert.equal(calls.filter(isArchive).length, 2, "already in memory");
  // a new session with the same cache never fetches those months again
  const again = await make({ cache });
  await again.data.ensureHistory(jul - 1, jul + 10);
  assert.equal(again.calls.length, 0);
  assert.ok(hasData(again.data.day(jul)));
});

for (const mode of MODES) {
  test(`history: archive ${mode} -> snapshot fills what it has, notice shown`, async () => {
    const { data } = await make({ fail: (u) => (isArchive(u) ? mode : null) });
    await data.refreshForecast();
    const jul = dayNum("2025-12-24");
    await data.ensureHistory(jul - 1, jul + 10);
    assert.equal(data.day(jul).src, "snapshot");
    assert.ok(hasData(data.day(jul)));
    const old = dayNum("2024-06-01");
    await data.ensureHistory(old, old + 9);
    assert.match(data.history.text, /Historik kunde inte hämtas/);
  });
}

test("normals: from the snapshot for a published place, else from the archive; cached", async () => {
  const { data, calls, cache } = await make();
  const nm = await data.getNormals();
  assert.ok(nm["12-24"] !== undefined);
  assert.equal(calls.filter(isArchive).length, 0, "snapshot normals, no 30-year request");
  assert.ok(await cache.getMeta(STOCKHOLM.id, "normals"));
  const gbg = { ...STOCKHOLM, id: "57.71,11.97", lat: 57.71, lon: 11.97, name: "Göteborg" };
  const calls2 = [];
  const net = createNet({ fetchImpl: mockFetch(null, calls2), retryDelayMs: 1 });
  const d2 = new WeatherData({ cache: new MemoryCache(), net, now: () => FIXTURE_NOW });
  await d2.setPlace(gbg);
  assert.ok(await d2.getNormals());
  assert.equal(calls2.filter(isArchive).length, 1);
  // all failing: null, and no second attempt in the same session
  const { data: d3, calls: c3 } = await make({ fail: () => "500" });
  assert.equal(await d3.getNormals(), null);
  assert.equal(await d3.getNormals(), null);
  assert.equal(c3.filter(isArchive).length, 2, "one request plus one retry, once");
});

test("a broken cache never breaks the chain", async () => {
  const broken = { getDays: async () => { throw new Error("quota"); }, putDays: async () => { throw new Error("quota"); },
    getMeta: async () => { throw new Error("quota"); }, setMeta: async () => { throw new Error("quota"); } };
  const { data } = await make({ cache: broken });
  const s = await data.refreshForecast();
  assert.equal(s.layer, "live");
  assert.equal(tenDays(data), 10);
});

test("switching place mid-flight does not mix places", async () => {
  const { data } = await make();
  const p = data.refreshForecast();
  await data.setPlace({ ...STOCKHOLM, id: "57.71,11.97", lat: 57.71, lon: 11.97, name: "Göteborg" });
  await p;
  assert.equal(tenDays(data), 0);
});

test("Open-Meteo 200 with history but no forecast -> MET Norway, not 'live'", async () => {
  const calls = [];
  const base = mockFetch(null, calls);
  const fetchImpl = async (u, o) => (isOM(String(u))
    ? (calls.push(String(u)), new Response(JSON.stringify(fixture("openmeteo-forecast-no-future.json")), { status: 200 }))
    : base(u, o));
  const cache = new MemoryCache();
  const data = new WeatherData({ cache, net: createNet({ fetchImpl, retryDelayMs: 1 }), now: () => FIXTURE_NOW });
  await data.setPlace(STOCKHOLM);
  const s = await data.refreshForecast();
  assert.equal(s.layer, "met");
  assert.ok(tenDays(data) >= 9);
  assert.equal((await cache.getMeta(STOCKHOLM.id, "forecast")).source, "met", "Open-Meteo's empty answer is not cached as fresh");
});

test("snapshot or cache without any of the next ten days: 'Ingen aktuell prognos', with retry", async () => {
  const later = FIXTURE_NOW + 30 * 864e5; // the snapshot fixture ends at 2026-12-08
  const { data } = await make({ fail: (u) => (isSnap(u) ? null : "500"), now: later });
  const s = await data.refreshForecast();
  assert.equal(s.layer, "stale");
  assert.equal(s.text, "Ingen aktuell prognos (senast 28 nov)");
  assert.equal(s.retry, true);
  const cache = new MemoryCache();
  await (await make({ cache })).data.refreshForecast();
  const { data: d2 } = await make({ cache, fail: () => "network", now: later });
  const s2 = await d2.refreshForecast();
  assert.equal(s2.text, "Ingen aktuell prognos (senast 28 nov)");
});

test("after a MET fallback: MET answer reused for 30 min, then Open-Meteo is tried first again", async () => {
  const cache = new MemoryCache();
  const first = await make({ cache, fail: (u) => (isOM(u) ? "500" : null) });
  assert.equal((await first.data.refreshForecast()).layer, "met");
  const soon = await make({ cache, now: FIXTURE_NOW + 10 * 60e3 });
  const s = await soon.data.refreshForecast();
  assert.equal(soon.calls.length, 0, "no MET call on every visibilitychange");
  assert.equal(s.layer, "met");
  assert.match(s.text, /MET Norway/);
  const later = await make({ cache, now: FIXTURE_NOW + MET_TTL_MS + 60e3 });
  assert.equal((await later.data.refreshForecast()).layer, "live");
  assert.ok(isOM(later.calls[0]));
  assert.equal(later.calls.filter(isMET).length, 0);
});

test("first run with an empty cache says 'Hämtar väder…' at once", async () => {
  const net = createNet({ fetchImpl: async (u, o) => { await new Promise((r) => setTimeout(r, 20)); return mockFetch()(u, o); } });
  const data = new WeatherData({ cache: new MemoryCache(), net, now: () => FIXTURE_NOW });
  await data.setPlace(STOCKHOLM);
  const texts = [];
  data.onChange = (w) => { if (w === "status") texts.push(data.status.text); };
  const p = data.refreshForecast();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(data.status.text, "Hämtar väder…");
  assert.equal(data.status.pending, true);
  await p;
  assert.equal(texts[0], "Hämtar väder…");
  assert.equal(data.status.text, null);
});

test("switching place does not wait for a busy cache, and the old place's fetch does not end the new one's", async () => {
  const { data, cache } = await make();
  const old = data.refreshForecast();
  const getMeta = cache.getMeta;
  cache.getMeta = () => new Promise(() => {}); // IndexedDB busy with a long write
  const other = { ...STOCKHOLM, id: "59.86,17.64", name: "Uppsala", lat: 59.86, lon: 17.64 };
  await data.setPlace(other);
  assert.equal(data.place, other);
  cache.getMeta = getMeta;
  const run = data.refreshForecast();
  await Promise.race([old, new Promise((r) => setTimeout(r, 50))]);
  assert.ok(data._inflight === null || data._inflight === run);
  await run;
  assert.ok(data.hasForecast());
});

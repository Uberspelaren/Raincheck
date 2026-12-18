// Every provider against every failure: 500, 429, timeout, invalid JSON, network error.
// And the parsing of real response shapes (fixtures fetched from the APIs on 2026-11-28).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNet, FetchError } from "../js/net.js";
import * as om from "../js/providers/openmeteo.js";
import * as met from "../js/providers/met.js";
import * as snap from "../js/providers/snapshot.js";
import { dayNum, isoOf, STOCKHOLM } from "../js/model.js";
import { fixture, mockFetch, FIXTURE_NOW } from "./helpers/fixtures.mjs";

const TODAY = dayNum("2026-11-28");

const net = (mode, calls) => createNet({ fetchImpl: mockFetch(mode, calls), timeoutMs: 40, retryDelayMs: 1 });

const PROVIDERS = {
  "open-meteo forecast": (n) => om.forecast(n, STOCKHOLM, FIXTURE_NOW),
  "open-meteo archive": (n) => om.archiveMonth(n, STOCKHOLM, "2025-12", TODAY, FIXTURE_NOW),
  "open-meteo normals": (n) => om.normals30(n, STOCKHOLM, TODAY),
  "open-meteo geocoding": (n) => om.geocode(n, "Uppsala"),
  "met norway": (n) => met.forecast(n, STOCKHOLM, TODAY, FIXTURE_NOW),
  snapshot: (n) => snap.loadSnapshot(n, STOCKHOLM, "./"),
};
const EXPECT = {
  500: { kind: "http", calls: 2 }, // retried once
  429: { kind: "rate", calls: 1 }, // never retried
  timeout: { kind: "timeout", calls: 2 },
  invalid: { kind: "invalid", calls: 1 },
  network: { kind: "network", calls: 2 },
};

for (const [name, call] of Object.entries(PROVIDERS)) {
  test(`${name}: succeeds on a good response`, async () => {
    const r = await call(net(null));
    assert.ok(r);
  });
  for (const [mode, exp] of Object.entries(EXPECT)) {
    test(`${name}: ${mode} -> FetchError(${exp.kind}), ${exp.calls} call(s)`, async () => {
      const calls = [];
      await assert.rejects(call(net(mode, calls)), (e) => e instanceof FetchError && e.kind === exp.kind);
      assert.equal(calls.length, exp.calls);
    });
  }
}

test("429 starts a cool-down: the host is not called again", async () => {
  const calls = [];
  const n = net("429", calls);
  await assert.rejects(om.forecast(n, STOCKHOLM), { kind: "rate" });
  await assert.rejects(om.forecast(n, STOCKHOLM), { kind: "cooldown" });
  await assert.rejects(om.archiveMonth(n, STOCKHOLM, "2025-12", TODAY), { kind: "rate" }, "other hosts are not blocked");
  assert.equal(calls.filter((u) => u.includes("//api.open-meteo.com")).length, 1);
});

test("an error body with 200 (Open-Meteo {error:true}) is invalid, not data", async () => {
  const n = createNet({ fetchImpl: async () => new Response(JSON.stringify({ error: true, reason: "Parameter <b>x</b> is wrong" }), { status: 200 }) });
  await assert.rejects(om.forecast(n, STOCKHOLM), { kind: "invalid" });
  const n2 = createNet({ fetchImpl: async () => new Response(JSON.stringify({ daily: { time: "not an array" } }), { status: 200 }) });
  await assert.rejects(om.forecast(n2, STOCKHOLM), { kind: "invalid" });
  const n3 = createNet({ fetchImpl: async () => new Response(JSON.stringify({ properties: { timeseries: [] } }), { status: 200 }) });
  await assert.rejects(met.forecast(n3, STOCKHOLM, TODAY), { kind: "invalid" });
});

test("open-meteo forecast: 92 past days + 11 forecast days, 24 local hours a day", async () => {
  const r = await om.forecast(net(null), STOCKHOLM, FIXTURE_NOW);
  assert.equal(r.timezone, "Europe/Stockholm");
  assert.equal(r.days.length, 103);
  assert.equal(r.days[0].date, isoOf(TODAY - 92));
  assert.equal(r.days.at(-1).date, isoOf(TODAY + 10));
  const d = r.days.find((x) => x.date === "2026-10-25"); // DST ends: still 24 slots
  assert.equal(d.hours.length, 24);
  assert.ok(d.hours.every(Boolean));
  for (const x of r.days) assert.ok(x.tmax === null || (x.tmax >= -90 && x.tmax <= 60));
});

test("open-meteo archive month: only that month, marked complete", async () => {
  const r = await om.archiveMonth(net(null), STOCKHOLM, "2025-12", TODAY, FIXTURE_NOW);
  assert.equal(r.days.length, 31);
  assert.equal(r.complete, true);
  assert.equal(r.days[23].date, "2025-12-24");
  assert.equal(r.days[23].src, "om-archive");
  await assert.rejects(om.archiveMonth(net(null), STOCKHOLM, "2026-12", TODAY), { kind: "invalid" }, "a month not in the archive yet is not fetched");
});

test("met norway: UTC times become Stockholm-local days and hours", async () => {
  const days = await met.forecast(net(null), STOCKHOLM, TODAY, FIXTURE_NOW).then((r) => r.days);
  assert.equal(days[0].date, "2026-11-28");
  assert.equal(days[0].src, "met");
  // the first timeseries entry is 14:00Z = 15:00 local
  assert.ok(days[0].hours[15]);
  assert.equal(days[0].hours[14], null);
  assert.ok(days.length >= 10);
  assert.ok(days.every((d) => d.n >= TODAY));
  const raw = fixture("met-compact.json");
  assert.equal(raw.properties.timeseries[0].time, "2026-11-28T14:00:00Z");
});

test("met norway: a 6-hour step stands for the hours up to the next one, with its 6-hour precipitation", async () => {
  const days = await met.forecast(net(null), STOCKHOLM, TODAY, FIXTURE_NOW).then((r) => r.days);
  const far = days.find((d) => d.date === "2026-12-03");
  const filled = far.hours.map((h, i) => (h ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(filled, [1, 7, 13, 19]); // 00, 06, 12, 18 UTC
  assert.ok(far.hours.filter(Boolean).every((h) => h.span === 6));
  const raw = fixture("met-compact.json").properties.timeseries.find((e) => e.time === "2026-12-03T06:00:00Z");
  assert.equal(far.hours[7].p, raw.data.next_6_hours.details.precipitation_amount);
  // the first, hourly day has no spans
  assert.ok(days[0].hours.filter(Boolean).every((h) => h.span === undefined));
});

test("geocoding: results become clean places; none -> empty list", async () => {
  const r = await om.geocode(net(null), "Uppsala");
  assert.equal(r[0].name, "Uppsala");
  assert.equal(r[0].region, "Uppsala län, Sverige");
  assert.equal(r[0].timezone, "Europe/Stockholm");
  const empty = createNet({ fetchImpl: async () => new Response('{"generationtime_ms":0.1}', { status: 200 }) });
  assert.deepEqual(await om.geocode(empty, "Xyzzy"), []);
  assert.deepEqual(await om.geocode(empty, "x"), [], "one letter is not searched");
});

test("snapshot: matched to the nearest published place within 25 km", async () => {
  const s = await snap.loadSnapshot(net(null), STOCKHOLM, "./");
  assert.equal(s.place.slug, "stockholm");
  assert.ok(s.days.length > 100);
  assert.ok(s.normals);
  await assert.rejects(snap.loadSnapshot(net(null), { ...STOCKHOLM, lat: 57.7, lon: 11.97 }, "./"), (e) => e.status === 404, "Göteborg has no snapshot");
});

test("open-meteo forecast: 200 with history but no forecast days is invalid", async () => {
  const n = createNet({ fetchImpl: async () => new Response(JSON.stringify(fixture("openmeteo-forecast-no-future.json")), { status: 200 }) });
  await assert.rejects(om.forecast(n, STOCKHOLM, FIXTURE_NOW), (e) => e.kind === "invalid" && /forecast days missing/.test(e.message));
});

test("open-meteo: a wrong is_day (all 0, as in the 1963 archive) no longer puts a moon on a July noon", async () => {
  const { dayNightCond, isDaylight } = await import("../js/model.js");
  const hours = Array.from({ length: 24 }, (_, h) => `1963-07-28T${String(h).padStart(2, "0")}:00`);
  const json = {
    timezone: "Europe/Stockholm", utc_offset_seconds: 3600,
    hourly: { time: hours, temperature_2m: hours.map(() => 15), weather_code: hours.map(() => 0), is_day: hours.map(() => 0) },
    daily: { time: ["1963-07-28"], weather_code: [1], temperature_2m_max: [20], temperature_2m_min: [11] },
  };
  const d = om.parseOpenMeteo(json, "om-archive", FIXTURE_NOW).days[0];
  const shown = d.hours.map((x, h) => dayNightCond(x.cond, isDaylight(STOCKHOLM, d.n, h, "Europe/Stockholm")));
  assert.equal(shown[12], "sun");
  assert.equal(shown[0], "moon");
  assert.equal(shown.filter((c) => c === "sun").length, 17);
  assert.ok(!om.HOURLY.includes("is_day"), "is_day is not requested any more");
});

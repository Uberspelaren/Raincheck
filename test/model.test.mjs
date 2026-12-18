import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayNum, isoOf, localParts, todayIn, midsommarafton, landmarks, landmarkAt, previousLandmark, makeNav, frostStreak,
  iceEstimate, computeNormals, normalFor, insights, rel, fmt, deg, wmoCond, metCond, cleanDay, mergeDay, readSnapshot,
  cleanPlace, yearBefore, spanStr, monthsBetween, headerLabel, dailyMean, cleanNormals, dayCondFromHours, spreadHours, cleanHour,
  sunAltitude, localHourToUtc, isDaylight, dayNightCond, daySymbol, STOCKHOLM,
} from "../js/model.js";

test("dayNum / isoOf round trip and reject impossible dates", () => {
  for (const iso of ["1940-01-01", "2024-02-29", "2026-03-29", "2026-10-25", "2026-12-31", "2027-01-01"]) assert.equal(isoOf(dayNum(iso)), iso);
  assert.ok(Number.isNaN(dayNum("2026-02-30")));
  assert.ok(Number.isNaN(dayNum("2026-13-01")));
  assert.ok(Number.isNaN(dayNum("nonsense")));
  assert.equal(dayNum("2027-01-01") - dayNum("2026-12-31"), 1);
  // DST days are ordinary days in the day count
  assert.equal(dayNum("2026-03-30") - dayNum("2026-03-29"), 1);
  assert.equal(dayNum("2026-10-26") - dayNum("2026-10-25"), 1);
});

test("today is the calendar date in the place's time zone, across DST and the new year", () => {
  const tz = "Europe/Stockholm";
  // 23:30 UTC on 31 Dec is already 1 Jan in Stockholm
  assert.equal(isoOf(todayIn(Date.parse("2026-12-31T23:30:00Z"), tz)), "2027-01-01");
  assert.equal(isoOf(todayIn(Date.parse("2026-12-31T22:59:00Z"), tz)), "2026-12-31");
  // summer time: UTC+2
  assert.equal(localParts(Date.parse("2026-06-19T22:30:00Z"), tz).iso, "2026-06-20");
  assert.equal(localParts(Date.parse("2026-06-19T21:30:00Z"), tz).hour, 23);
  // the night clocks go back (25 Oct 2026, 03:00 -> 02:00)
  assert.equal(localParts(Date.parse("2026-10-25T00:30:00Z"), tz).hour, 2);
  assert.equal(localParts(Date.parse("2026-10-25T01:30:00Z"), tz).hour, 2);
  // the night clocks go forward (29 Mar 2026, 02:00 -> 03:00)
  assert.equal(localParts(Date.parse("2026-03-29T01:30:00Z"), tz).hour, 3);
  // Pacific: still the previous day
  assert.equal(isoOf(todayIn(Date.parse("2027-01-01T05:00:00Z"), "America/Los_Angeles")), "2026-12-31");
  // a bad zone falls back to the fixed offset
  assert.equal(isoOf(todayIn(Date.parse("2026-12-31T23:30:00Z"), "Not/AZone", 3600)), "2027-01-01");
  assert.equal(isoOf(todayIn(Date.parse("2026-12-31T23:30:00Z"), null, 0)), "2026-12-31");
});

test("midsommarafton is the Friday between 19 and 25 June", () => {
  const known = { 2024: "2024-06-21", 2025: "2025-06-20", 2026: "2026-06-19", 2027: "2027-06-25", 2028: "2028-06-23", 2029: "2029-06-22", 2030: "2030-06-21" };
  for (const [y, iso] of Object.entries(known)) assert.equal(isoOf(midsommarafton(+y)), iso, `year ${y}`);
  for (let y = 1940; y <= 2100; y++) {
    const n = midsommarafton(y), d = new Date(n * 864e5);
    assert.equal(d.getUTCDay(), 5);
    assert.equal(d.getUTCMonth(), 5);
    assert.ok(d.getUTCDate() >= 19 && d.getUTCDate() <= 25);
  }
});

test("landmarks: julafton, nyårsafton, valborg, midsommarafton", () => {
  const l = landmarks(dayNum("2026-01-01"), dayNum("2026-12-31")).map((x) => [isoOf(x.n), x.name]);
  assert.deepEqual(l, [["2026-04-30", "Valborg"], ["2026-06-19", "Midsommarafton"], ["2026-12-24", "Julafton"], ["2026-12-31", "Nyårsafton"]]);
  assert.equal(landmarkAt(dayNum("2025-12-24")).kind, "jul");
  assert.equal(landmarkAt(dayNum("2025-12-23")), null);
  assert.equal(isoOf(previousLandmark("jul", dayNum("2026-11-28")).n), "2025-12-24");
  assert.equal(isoOf(previousLandmark("jul", dayNum("2025-12-24")).n), "2024-12-24");
  assert.equal(isoOf(previousLandmark("jul", dayNum("2025-12-25")).n), "2025-12-24");
});

test("navigation: short = 7 days, long back = previous julafton, long forward = today", () => {
  const today = dayNum("2026-11-28"), nav = makeNav(today);
  assert.equal(nav.small(today, -1), today - 7);
  assert.equal(nav.small(today, 1), nav.maxA); // clamped: the forecast ends at today + 10
  assert.equal(nav.maxA, today + 1);
  assert.equal(isoOf(nav.big(today, -1)), "2025-12-24");
  // from a julafton the next long swipe goes one more year back
  assert.equal(isoOf(nav.big(dayNum("2025-12-24"), -1)), "2024-12-24");
  // the day after julafton: julafton is strictly before the anchor, so it is not skipped
  assert.equal(isoOf(nav.big(dayNum("2025-12-25"), -1)), "2025-12-24");
  assert.equal(nav.big(dayNum("2025-12-24"), 1), today);
  assert.equal(nav.big(today, 1), nav.maxA);
  assert.equal(nav.clampA(dayNum("1900-01-01")), nav.start);
  assert.equal(isoOf(nav.big(dayNum("1940-02-01"), -1)), "1940-01-01");
});

test("frost streak, freezing degree days and the ice estimate", () => {
  const means = { 1: 2, 2: -1, 3: -3, 4: -4, 5: -2 };
  const get = (n) => (means[n] === undefined ? undefined : { mean: means[n], tmax: null, tmin: null, hours: null });
  const s = frostStreak(get, 5);
  assert.deepEqual(s, { days: 4, fdd: 10, complete: true });
  assert.equal(frostStreak(get, 1).days, 0);
  // a gap in the data makes it "at least"
  const gap = (n) => (n >= 3 ? { mean: -5 } : undefined);
  assert.deepEqual(frostStreak(gap, 6), { days: 4, fdd: 20, complete: false });
  assert.equal(iceEstimate(0), 0);
  assert.equal(iceEstimate(100), 24);
  assert.equal(iceEstimate(10_000), 40); // capped
  assert.equal(iceEstimate(-5), 0);
  // the mean falls back to hours, then to (max+min)/2
  assert.equal(dailyMean({ mean: null, tmax: 4, tmin: -2, hours: null }), 1);
  assert.equal(dailyMean({ mean: null, tmax: 4, tmin: -2, hours: Array.from({ length: 24 }, () => ({ t: -1 })) }), -1);
});

test("normals: mean of the same calendar day over the years, smoothed", () => {
  const times = [], means = [];
  for (let y = 1996; y <= 2025; y++) for (let n = dayNum(`${y}-01-01`); n <= dayNum(`${y}-12-31`); n++) {
    times.push(isoOf(n)); means.push(y % 2 ? 4 : 6); // alternating years -> mean 5
  }
  const nm = computeNormals(times, means);
  assert.equal(Object.keys(nm).length, 366);
  assert.equal(nm["07-15"], 5);
  assert.equal(nm["02-29"], 5);
  assert.equal(normalFor(nm, dayNum("2026-07-15")), 5);
  // garbage is ignored, not averaged in
  const n2 = computeNormals(["2020-01-01", "bad", "2020-01-02"], [1, 999, "x"]);
  assert.equal(n2["01-01"], 1);
  assert.equal(cleanNormals({ "01-01": 5 }), null, "too few days to be a set of normals");
  assert.ok(cleanNormals(nm));
});

test("insights: ice warning, white christmas, difference from normal", () => {
  const jul = dayNum("2025-12-24");
  const days = new Map();
  for (let i = 0; i < 6; i++) days.set(jul - i, { mean: -4, tmax: -2, tmin: -6, depth: i === 0 ? 12 : 10, snowf: i === 0 ? 2 : 0, hours: null });
  const nm = Object.fromEntries(Array.from({ length: 366 }, (_, s) => [isoOf(dayNum("2000-01-01") + s).slice(5), -1]));
  const out = insights(jul, (n) => days.get(n), nm);
  assert.equal(out[0].k, "Is på sjön");
  assert.match(out[0].v, /minst 6 dygn i rad under noll/);
  assert.match(out[0].s, /Kontrollera alltid isen på plats/);
  assert.equal(out[1].k, "Vit jul?");
  assert.equal(out[1].v, "Ja, 12 cm");
  assert.equal(out[2].v, "−3,0°");
  assert.equal(out[2].s, "Kallare än normalt");
  const green = insights(jul, () => ({ mean: 3, tmax: 5, tmin: 1, depth: 0, snowf: 0 }), null);
  assert.equal(green[1].v, "Nej, grön jul");
  assert.equal(green[2].s, "Normalvärde saknas");
  const none = insights(jul, () => undefined, null);
  assert.equal(none[0].v, "Uppgift saknas");
});

test("Swedish formatting and relative dates", () => {
  assert.equal(fmt(-2.04, 1), "−2,0");
  assert.equal(fmt(-0.04, 1), "0,0");
  assert.equal(fmt(null), "–");
  assert.equal(deg(-0.4), "0°");
  assert.equal(deg(NaN), "–");
  const t = dayNum("2026-11-28");
  assert.equal(rel(t, t), "Idag");
  assert.equal(rel(t - 1, t), "Igår");
  assert.equal(rel(t + 3, t), "Om 3 dagar");
  assert.equal(rel(dayNum("2025-12-24"), t), "För 11 månader sedan");
  assert.equal(rel(t - 365 * 2, t), "För 2 år sedan");
  assert.equal(headerLabel(dayNum("2025-12-24"), t).text, "Julafton · för 11 månader sedan");
  assert.equal(headerLabel(t, t).text, "Prognos 10 dagar");
  assert.equal(isoOf(yearBefore(dayNum("2028-02-29"))), "2027-02-28");
  assert.equal(spanStr(dayNum("2026-11-28"), dayNum("2026-12-07"), t), "28 nov – 7 dec");
  assert.equal(spanStr(dayNum("2025-12-17"), dayNum("2025-12-26"), t), "17 – 26 dec 2025");
  assert.equal(spanStr(dayNum("2025-12-24"), dayNum("2026-01-02"), t), "24 dec 2025 – 2 jan 2026");
  assert.equal(spanStr(dayNum("2026-12-30"), dayNum("2027-01-08"), t), "30 dec 2026 – 8 jan 2027");
  assert.deepEqual(monthsBetween(dayNum("2025-11-20"), dayNum("2026-01-03")), ["2025-11", "2025-12", "2026-01"]);
});

test("weather codes", () => {
  assert.equal(wmoCond(0), "sun");
  assert.equal(wmoCond(0, 0), "moon");
  assert.equal(wmoCond(2), "part");
  assert.equal(wmoCond(45), "cloud");
  assert.equal(wmoCond(63), "rain");
  assert.equal(wmoCond(75), "snow");
  assert.equal(wmoCond(95), "rain");
  assert.equal(wmoCond("x"), null);
  assert.equal(metCond("clearsky_night"), "moon");
  assert.equal(metCond("lightsnowshowers_day"), "snow");
  assert.equal(metCond("heavyrainandthunder"), "rain");
  assert.equal(metCond("partlycloudy_day"), "part");
  assert.equal(metCond("fog"), "cloud");
  assert.equal(dayCondFromHours([{ cond: "rain" }, { cond: "rain" }, { cond: "sun" }]), "rain");
});

test("validation clamps numbers and drops junk", () => {
  const d = cleanDay({ date: "2026-11-28", tmax: 999, tmin: -1e9, pr: -3, wind: "12", dir: 400, cond: "<img src=x>", src: "evil",
    hours: [{ t: "NaN", p: Infinity, w: 3, cond: "rain" }, "junk"] });
  assert.equal(d.tmax, 60);
  assert.equal(d.tmin, -90);
  assert.equal(d.pr, 0);
  assert.equal(d.wind, 12);
  assert.equal(d.dir, 360);
  assert.equal(d.cond, null);
  assert.equal(d.src, "snapshot");
  assert.equal(d.hours.length, 24);
  assert.deepEqual(d.hours[0], { t: null, p: null, w: 3, g: null, dir: null, cond: "rain" });
  assert.equal(d.hours[1], null);
  assert.equal(cleanDay({ date: "2026-02-30" }), null);
  assert.equal(cleanDay(null), null);
  const p = cleanPlace({ name: "<script>alert(1)</script>‮", lat: "59.3", lon: 18, timezone: "../../etc" });
  assert.equal(p.name, "<script>alert(1)</script>"); // kept as text: it is only ever set via textContent
  assert.equal(p.timezone, null);
  assert.equal(cleanPlace({ name: "x", lat: "abc", lon: 1 }), null);
});

test("merge: archive beats forecast for the past, the newest fetch wins for the future", () => {
  const today = 100;
  const mk = (n, src, at, t) => cleanDay({ date: isoOf(n), tmax: t, tmin: t - 2, src, fetchedAt: at });
  assert.equal(mergeDay(mk(90, "om-archive", 1, 5), mk(90, "om", 9, 7), today).tmax, 5);
  assert.equal(mergeDay(mk(90, "om", 1, 5), mk(90, "om-archive", 0, 7), today).tmax, 7);
  assert.equal(mergeDay(mk(90, "met", 1, 5), mk(90, "snapshot", 0, 7), today).tmax, 7);
  assert.equal(mergeDay(mk(105, "om", 1, 5), mk(105, "met", 2, 7), today).tmax, 7);
  assert.equal(mergeDay(mk(105, "om", 3, 5), mk(105, "snapshot", 2, 7), today).tmax, 5);
  assert.equal(mergeDay(mk(105, "om", 3, 5), cleanDay({ date: isoOf(105), src: "om", fetchedAt: 9 }), today).tmax, 5, "an empty day never replaces data");
});

test("readSnapshot validates the committed document", () => {
  const ok = { schema: 1, generatedAt: "2026-11-28T12:00:00Z", place: { slug: "stockholm", name: "Stockholm", lat: 59.3, lon: 18.1, timezone: "Europe/Stockholm" },
    days: [{ date: "2026-11-28", tmax: 2, tmin: -1, pr: 0 }] };
  const s = readSnapshot(ok);
  assert.equal(s.days[0].src, "snapshot");
  assert.throws(() => readSnapshot({ ...ok, schema: 2 }));
  assert.throws(() => readSnapshot({ ...ok, generatedAt: "yesterday-ish" }));
  assert.throws(() => readSnapshot({ ...ok, place: { ...ok.place, slug: "../etc" } }));
  assert.throws(() => readSnapshot({ ...ok, days: [{ date: "2026-11-28" }] }));
  assert.throws(() => readSnapshot(null));
});

test("day and night come from the sun, also for old archive days", () => {
  const sthlm = { lat: 59.3293, lon: 18.0686 }, tz = "Europe/Stockholm";
  const pattern = (place, iso) => Array.from({ length: 24 }, (_, h) => (isDaylight(place, dayNum(iso), h, tz) ? "D" : "n")).join("");
  // 28 Jul 1963 (CET all year, no DST then): sunrise about 03:22, sunset about 20:25
  assert.equal(pattern(sthlm, "1963-07-28"), "nnnnDDDDDDDDDDDDDDDDDnnn");
  // winter solstice: matches Open-Meteo's own is_day in the Dec 2025 fixture (09..14)
  assert.equal(pattern(sthlm, "2025-12-21"), "nnnnnnnnnDDDDDDnnnnnnnnn");
  // Kiruna: midnight sun and polar night
  const kiruna = { lat: 67.855, lon: 20.225 };
  assert.equal(pattern(kiruna, "2026-06-21"), "D".repeat(24));
  assert.equal(pattern(kiruna, "2026-12-21"), "n".repeat(24));
  // noon sun at the June solstice in Stockholm is about 90 - 59.33 + 23.44 = 54.1 degrees
  const noon = Date.UTC(2026, 5, 21, 10, 50);
  assert.ok(Math.abs(sunAltitude(sthlm.lat, sthlm.lon, noon) - 54.1) < 0.5);
  // no usable zone: the fixed UTC offset is used (CET = 3600 s)
  assert.equal(Array.from({ length: 24 }, (_, h) => (isDaylight(sthlm, dayNum("1963-07-28"), h, null, 3600) ? "D" : "n")).join(""), "nnnnDDDDDDDDDDDDDDDDDnnn");
  // no place -> unknown, the stored condition stays
  assert.equal(isDaylight(null, dayNum("2026-07-01"), 12, tz), null);
});

test("local clock hours map to UTC with the historical and DST offsets", () => {
  const tz = "Europe/Stockholm";
  assert.equal(new Date(localHourToUtc(dayNum("1963-07-28"), 12, tz)).toISOString(), "1963-07-28T11:00:00.000Z");
  assert.equal(new Date(localHourToUtc(dayNum("2026-07-28"), 12, tz)).toISOString(), "2026-07-28T10:00:00.000Z");
  assert.equal(new Date(localHourToUtc(dayNum("2026-01-15"), 0, tz)).toISOString(), "2026-01-14T23:00:00.000Z");
  // without a usable zone the fixed offset is used
  assert.equal(new Date(localHourToUtc(dayNum("2026-07-28"), 12, null, 7200)).toISOString(), "2026-07-28T10:00:00.000Z");
});

test("clear sky shows a moon only when the sun is down", () => {
  assert.equal(dayNightCond("sun", false), "moon");
  assert.equal(dayNightCond("part", false), "moon");
  assert.equal(dayNightCond("moon", true), "sun"); // e.g. a wrong is_day already in the cache
  assert.equal(dayNightCond("cloud", false), "cloud");
  assert.equal(dayNightCond("rain", true), "rain");
  assert.equal(dayNightCond("moon", null), "moon");
  assert.equal(dayNightCond("sun", null), "sun");
});

/* ---------------- day symbol from daylight hours ---------------- */
const dayWith = (date, conds, { p = 0, pr = 0, wetP = 0.4 } = {}) => cleanDay({
  date, tmax: 8, tmin: 6, pr,
  hours: conds.map((c) => ({ t: 7, p: c === "rain" || c === "snow" ? wetP : p, w: 4, cond: c })),
});
const hoursOf = (base, over) => Array.from({ length: 24 }, (_, i) => over[i] ?? base);

test("daySymbol: two cloudy hours after midnight do not grey out a sunny Thursday (3 Dec, Stockholm)", () => {
  // as in Henrik's screenshot: cloud 00–01, clear the rest; the source's daily code says "cloud"
  const d = { ...dayWith("2026-12-03", hoursOf("sun", { 0: "cloud", 1: "cloud" })), cond: "cloud" };
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "sun");
});

test("daySymbol: a grey day with a clear night is cloudy, and a mixed day is half clear", () => {
  const night = hoursOf("cloud", Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23].map((h) => [h, "sun"])));
  assert.equal(daySymbol(dayWith("2026-12-03", night), STOCKHOLM, "Europe/Stockholm"), "cloud");
  // Stockholm in December: sun up about 09–14; 3 of 6 daylight hours cloudy
  const mixed = hoursOf("sun", { 9: "cloud", 10: "cloud", 11: "part" });
  assert.equal(daySymbol(dayWith("2026-12-03", mixed), STOCKHOLM, "Europe/Stockholm"), "part");
});

test("daySymbol: rain in daylight wins; a short night shower does not, a wet night does", () => {
  assert.equal(daySymbol(dayWith("2026-12-03", hoursOf("sun", { 11: "rain", 12: "rain" }), { pr: 0.8 }), STOCKHOLM, "Europe/Stockholm"), "rain");
  assert.equal(daySymbol(dayWith("2026-12-03", hoursOf("sun", { 12: "rain" }), { pr: 1.5, wetP: 1.5 }), STOCKHOLM, "Europe/Stockholm"), "rain");
  assert.equal(daySymbol(dayWith("2026-12-03", hoursOf("sun", { 12: "rain" }), { pr: 0.2, wetP: 0.2 }), STOCKHOLM, "Europe/Stockholm"), "sun");
  assert.equal(daySymbol(dayWith("2026-12-03", hoursOf("sun", { 2: "rain", 3: "rain" }), { pr: 0.8 }), STOCKHOLM, "Europe/Stockholm"), "sun");
  assert.equal(daySymbol(dayWith("2026-12-03", hoursOf("sun", { 1: "snow", 2: "snow", 3: "snow" }), { pr: 6, wetP: 2 }), STOCKHOLM, "Europe/Stockholm"), "snow");
});

test("daySymbol: summer uses the long day, polar night and no place use 06–17, no hours keep the daily code", () => {
  // July in Stockholm: the sun is up about 04–21, so a grey night and early morning (10 of 24 hours) leave a clear day
  const july = hoursOf("sun", { 4: "cloud", 5: "cloud", 6: "cloud", 7: "cloud", 0: "cloud", 1: "cloud", 2: "cloud", 3: "cloud", 22: "cloud", 23: "cloud" });
  assert.equal(daySymbol(dayWith("2026-07-10", july), STOCKHOLM, "Europe/Stockholm"), "sun");
  assert.equal(dayCondFromHours(dayWith("2026-07-10", july).hours), "part"); // all 24 hours would say half clear
  // Kiruna on 20 Dec: the sun never rises; cloud 06–17 decides
  const kiruna = cleanPlace({ name: "Kiruna", lat: 67.85, lon: 20.23, timezone: "Europe/Stockholm" });
  const dark = hoursOf("sun", Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 6, "cloud"])));
  assert.equal(daySymbol(dayWith("2026-12-20", dark), kiruna, "Europe/Stockholm"), "cloud");
  assert.equal(daySymbol(dayWith("2026-12-20", dark), null, null), "cloud");
  const noHours = cleanDay({ date: "1950-01-01", tmax: 1, tmin: -2, pr: 0, cond: "part" });
  assert.equal(daySymbol(noHours, STOCKHOLM, "Europe/Stockholm"), "part");
  assert.equal(daySymbol(null, STOCKHOLM, "Europe/Stockholm"), null);
});

test("daySymbol: recomputed when the place changes", () => {
  const d = dayWith("2026-12-03", hoursOf("sun", Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((h) => [h, "cloud"]))));
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "sun");
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "sun");
  // far east on the Stockholm clock: the sun is up around 21–08, so the cloudy small hours are its day
  const east = cleanPlace({ name: "Öst", lat: 10, lon: 150, timezone: "Europe/Stockholm" });
  assert.equal(daySymbol(d, east, "Europe/Stockholm"), "cloud");
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "sun");
});

test("daySymbol: a large amount never sits next to a sun, even when no hour is wet (station pr, daily code)", () => {
  const dry = hoursOf("sun", {});
  assert.equal(daySymbol({ ...dayWith("2026-12-04", dry, { pr: 46 }), cond: "rain" }, STOCKHOLM, "Europe/Stockholm"), "rain");
  assert.equal(daySymbol({ ...dayWith("2026-12-04", dry, { pr: 8 }), cond: "snow" }, STOCKHOLM, "Europe/Stockholm"), "snow");
  // dry hours and a dry daily code (a measured amount over model hours): by temperature
  assert.equal(daySymbol({ ...dayWith("2026-12-04", dry, { pr: 7 }), cond: "sun" }, STOCKHOLM, "Europe/Stockholm"), "rain");
  assert.equal(daySymbol({ ...dayWith("2026-12-04", dry, { pr: 7 }), cond: "sun", tmax: -3, tmin: -8 }, STOCKHOLM, "Europe/Stockholm"), "snow");
  assert.equal(daySymbol({ ...dayWith("2026-12-04", dry, { pr: 4.9 }), cond: "rain" }, STOCKHOLM, "Europe/Stockholm"), "sun");
});

test("daySymbol: clear night hours (MET's moon) count as clear inside the window, also in polar night", () => {
  const kiruna = cleanPlace({ name: "Kiruna", lat: 67.85, lon: 20.23, timezone: "Europe/Stockholm" });
  const moonDay = hoursOf("moon", { 8: "cloud", 9: "cloud" });
  assert.equal(daySymbol(dayWith("2026-12-20", moonDay), kiruna, "Europe/Stockholm"), "sun");
  assert.equal(daySymbol(dayWith("2026-12-03", hoursOf("moon", { 10: "cloud" })), null, null), "sun");
  // MET from day 3: 6-hourly entries only (00, 06, 12, 18), p unknown
  const met = Array.from({ length: 24 }, (_, i) => (i % 6 ? null : { t: 5, p: null, w: 3, cond: i === 12 ? "cloud" : i === 0 ? "moon" : "part" }));
  assert.equal(daySymbol(cleanDay({ date: "2026-12-05", tmax: 6, tmin: 3, pr: 0, hours: met }), STOCKHOLM, "Europe/Stockholm"), "part");
});

test("daySymbol: polar summer and DST days use the right hours", () => {
  const kiruna = cleanPlace({ name: "Kiruna", lat: 67.85, lon: 20.23, timezone: "Europe/Stockholm" });
  // midnight sun: every hour is daylight, so 10 cloudy of 24 is half clear
  const june = hoursOf("sun", Object.fromEntries([0, 1, 2, 3, 4, 5, 20, 21, 22, 23].map((h) => [h, "cloud"])));
  assert.equal(daySymbol(dayWith("2026-06-21", june), kiruna, "Europe/Stockholm"), "part");
  // spring forward (02 does not exist): a cloudy night before sunrise (about 06) stays out
  const spring = hoursOf("sun", { 0: "cloud", 1: "cloud", 3: "cloud", 4: "cloud", 5: "cloud" });
  spring[2] = null;
  assert.equal(daySymbol(dayWith("2026-03-29", spring), STOCKHOLM, "Europe/Stockholm"), "sun");
  const autumn = hoursOf("sun", { 0: "cloud", 1: "cloud", 2: "cloud", 3: "cloud", 4: "cloud", 5: "cloud", 6: "cloud" });
  assert.equal(daySymbol(dayWith("2026-10-25", autumn), STOCKHOLM, "Europe/Stockholm"), "sun");
});

test("daySymbol: recomputed when a day's hours or amount change, and works on station-overlaid days", async () => {
  const { overlayStation } = await import("../js/stations.js");
  const d = dayWith("2026-12-03", hoursOf("sun", { 0: "cloud", 1: "cloud" }));
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "sun");
  d.hours = hoursOf({ t: 7, p: 0, w: 4, g: null, dir: null, cond: "cloud" }, {});
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "cloud");
  d.pr = 9; // mutated in place
  assert.equal(daySymbol(d, STOCKHOLM, "Europe/Stockholm"), "rain");
  const model = { ...dayWith("2026-12-03", hoursOf("sun", { 0: "cloud", 1: "cloud" })), cond: "cloud" };
  const o = overlayStation(model, model.n, { tmax: 9, pr: 0, hourly: { t: Array(24).fill(6) }, src: {} });
  assert.equal(daySymbol(o, STOCKHOLM, "Europe/Stockholm"), "sun");
});

test("spreadHours: a 6-hour step fills the empty hours it covers, rain shared evenly; cleanHour keeps the span", () => {
  const hours = new Array(24).fill(null);
  hours[7] = cleanHour({ t: 5, p: 6, cond: "rain", span: 6 });
  hours[13] = cleanHour({ t: 6, p: 0, cond: "cloud", span: 6 });
  assert.equal(hours[7].span, 6);
  assert.equal(cleanHour({ t: 5, span: 1 }).span, undefined);
  const s = spreadHours(hours);
  assert.equal(s.filter(Boolean).length, 12);
  assert.equal(s[12].cond, "rain");
  assert.equal(s[12].p, 1);
  assert.equal(s[7].span, undefined);
  assert.equal(hours[8], null, "the input is not changed");
  // one 6 mm step counts as six wet hours, not one
  assert.equal(dayCondFromHours(hours), "rain");
});

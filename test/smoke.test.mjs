// Playwright smoke test at 390 x 720 against fixtures, with no network at all.
// Run: node --test test/smoke.test.mjs   (skips itself if Playwright is not installed)
// Screenshots go to test-results/ (gitignored).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { serve, ROOT } from "./helpers/serve.mjs";
import { fixtureFor, FIXTURE_NOW, FIX } from "./helpers/fixtures.mjs";
import { dayNum } from "../js/model.js";

let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { /* not installed */ }
const skip = chromium ? false : "playwright not installed";

const OUT = path.join(ROOT, "test-results");
const VIEW = { width: 390, height: 720 };
const SNAPSHOT = readFileSync(path.join(FIX, "snapshot-stockholm.json"), "utf8");
const STATIONS = readFileSync(path.join(FIX, "smhi", "stations.json"), "utf8");
let srv, browser;

before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  srv = await serve();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

/** Every https request is answered from fixtures (or fails as `mode` says); nothing reaches the network. */
async function routeData(ctx, mode = {}) {
  await ctx.unrouteAll({ behavior: "ignoreErrors" });
  await ctx.route(/^https?:\/\//, async (route) => {
    const url = route.request().url();
    if (url.startsWith(srv.url)) {
      if (url.endsWith("/data/smhi-stations.json")) {
        if (mode.stations === "fail") return route.fulfill({ status: 500, body: "down" });
        return route.fulfill({ status: 200, contentType: "application/json", body: STATIONS });
      }
      if (url.includes("/data/snapshots/")) {
        if (mode.snapshot === "fail") return route.fulfill({ status: 500, body: "down" });
        return route.fulfill({ status: 200, contentType: "application/json", body: SNAPSHOT });
      }
      return route.continue();
    }
    const host = new URL(url).host;
    if (mode.delay) await new Promise((r) => setTimeout(r, mode.delay));
    const fail = mode.all || mode[host];
    if (fail === "500") return route.fulfill({ status: 500, body: "error", headers: { "access-control-allow-origin": "*" } });
    if (fail === "429") return route.fulfill({ status: 429, body: '{"error":true}', headers: { "access-control-allow-origin": "*" } });
    if (fail === "abort") return route.abort("failed");
    const f = fixtureFor(url);
    if (!f) return route.abort("blockedbyclient");
    if (f.text !== undefined) return route.fulfill({ status: f.status, contentType: "text/plain", body: f.text, headers: { "access-control-allow-origin": "*" } });
    return route.fulfill({ status: f.status, contentType: "application/json", body: JSON.stringify(f.body), headers: { "access-control-allow-origin": "*" } });
  });
}

async function newPage({ mode, colorScheme = "light", serviceWorkers = "block", now = FIXTURE_NOW, ctx } = {}) {
  ctx ??= await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2, locale: "sv-SE", timezoneId: "Europe/Stockholm", colorScheme, serviceWorkers });
  await routeData(ctx, mode);
  const page = await ctx.newPage();
  await page.addInitScript(installVisibleRows);
  await page.clock.setFixedTime(new Date(now));
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // browser network logs ("Failed to load resource") are expected when a fixture answers with an error
  page.on("console", (m) => { if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return { ctx, page, errors };
}
// The list is virtual: the DOM holds a buffer of rows above and below; "visible" = inside the scroller's box.
function installVisibleRows() { window.__visibleRows = function visibleRowsInPage() {
  const box = document.getElementById("rows").getBoundingClientRect();
  return [...document.querySelectorAll("#rows .row")]
    .map((r) => ({ el: r, rc: r.getBoundingClientRect() }))
    .filter(({ rc }) => rc.top >= box.top - 1 && rc.bottom <= box.bottom + 1)
    .sort((a, b) => a.rc.top - b.rc.top)
    .map(({ el, rc }) => ({ n: +el.dataset.n, text: el.textContent, top: rc.top, bottom: rc.bottom, temp: /\d/.test(el.querySelector(".tt b").textContent) }));
}; }
const visibleRows = (page) => page.evaluate(() => window.__visibleRows());
const rowsWithTemps = async (page) => (await visibleRows(page)).filter((r) => r.temp).length;
async function waitRows(page) {
  await page.waitForFunction(() => window.__visibleRows().filter((r) => r.temp).length === 10, null, { timeout: 8000 });
}
async function swipe(page, fromX, toX, steps = 12) {
  const box = await page.locator("#days").boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + fromX, y);
  await page.mouse.down();
  await page.mouse.move(box.x + toX, y, { steps });
  await page.mouse.up();
  await page.waitForTimeout(350);
}

test("main screen: ten rows and the dock fit at 390x720 with no page scroll", { skip }, async () => {
  for (const scheme of ["light", "dark"]) {
    const { ctx, page, errors } = await newPage({ colorScheme: scheme });
    await page.goto(srv.url);
    await waitRows(page);
    const rows = await visibleRows(page);
    const m = await page.evaluate(() => ({ dockTop: document.getElementById("dock").getBoundingClientRect().top,
      scrollH: document.scrollingElement.scrollHeight, innerH: innerHeight }));
    m.n = rows.length; m.lastBottom = rows.at(-1).bottom;
    assert.equal(m.n, 10);
    assert.equal(rows[0].n, dayNum("2026-11-28"), "today on top");
    assert.ok(m.lastBottom <= m.dockTop, `last row ${m.lastBottom} hidden under dock ${m.dockTop}`);
    assert.ok(m.scrollH <= m.innerH, `page scrolls: ${m.scrollH} > ${m.innerH}`);
    await page.waitForFunction(() => document.getElementById("status").classList.contains("empty"), null, { timeout: 5000 }); // no notice once live data arrived
    assert.match(await page.textContent("#rel"), /Prognos 10 dagar/);
    await page.screenshot({ path: path.join(OUT, `main-${scheme}.png`) });
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("swipes: short = 7 days, long right = previous julafton, long left = today", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  const today = dayNum("2026-11-28");
  await swipe(page, 120, 200, 25);
  assert.equal(await page.evaluate(() => window.__raincheck.anchor), today - 7, "short right swipe goes back 7 days");
  await swipe(page, 200, 120, 25);
  assert.equal(await page.evaluate(() => window.__raincheck.anchor), today, "short left swipe goes forward 7 days");

  // drag label shows while dragging past the threshold
  const box = await page.locator("#days").boundingBox();
  await page.mouse.move(box.x + 20, box.y + 200); await page.mouse.down();
  await page.mouse.move(box.x + 340, box.y + 200, { steps: 10 });
  assert.match(await page.textContent("#tip"), /Julafton 2025/);
  assert.ok(await page.$eval("#tip", (t) => t.classList.contains("big-jump")));
  await page.mouse.up(); await page.waitForTimeout(350);

  const jul = dayNum("2025-12-24");
  assert.equal(await page.evaluate(() => window.__raincheck.anchor), jul, "long right swipe lands on julafton");
  assert.equal((await visibleRows(page))[0].n, jul);
  assert.match(await page.textContent("#rel"), /Julafton/);
  await waitRows(page); // archive months come from fixtures
  await page.screenshot({ path: path.join(OUT, "julafton.png") });
  assert.ok(await page.$eval("#placeName", (e) => e.scrollWidth <= e.clientWidth), "the place name is not cut on a span across new year");

  // the ribbon: a scrub moves the ten days within a frame, no smooth scrolling (3 px per day)
  await page.evaluate(() => { document.getElementById("ribbon").scrollLeft += 3 * 30; });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__raincheck.anchor), jul + 30);
  assert.equal(await page.$eval("#ribbon", (r) => getComputedStyle(r).scrollBehavior), "auto");

  await swipe(page, 340, 20, 10);
  assert.equal(await page.evaluate(() => window.__raincheck.anchor), today, "long left swipe returns to today");
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("tap a day: sheet with all 24 hourly rows visible above the dock", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  await page.click(`.row[data-n="${dayNum("2026-11-29")}"]`);
  await page.waitForTimeout(400);
  const m = await page.evaluate(() => {
    const trs = [...document.querySelectorAll("#htb tr")];
    return { n: trs.length, lastBottom: trs.at(-1).getBoundingClientRect().bottom, dockTop: document.getElementById("dock").getBoundingClientRect().top,
      heads: [...document.querySelectorAll("#ht th")].map((t) => t.textContent), filled: trs.filter((t) => /\d°/.test(t.textContent)).length,
      arrows: document.querySelectorAll("#htb .ar").length, title: document.getElementById("dh").textContent };
  });
  assert.equal(m.n, 24);
  assert.equal(m.filled, 24);
  assert.ok(m.lastBottom <= m.dockTop, `23:00 row at ${m.lastBottom} is under the dock at ${m.dockTop}`);
  assert.deepEqual(m.heads, ["Tid", "Väder", "Temp.", "Nedb. mm", "Vind (byar) m/s"]);
  assert.equal(m.arrows, 24);
  assert.match(m.title, /Söndag 29 nov 2026/);
  await page.screenshot({ path: path.join(OUT, "day.png") });

  // julafton day view: the insight cards are below the table
  await page.click("#back");
  await page.keyboard.press("Shift+ArrowLeft");
  await waitRows(page);
  await page.click(`.row[data-n="${dayNum("2025-12-24")}"]`);
  await page.waitForFunction(() => document.getElementById("insights").textContent.includes("Vit jul?"));
  await page.waitForFunction(() => [...document.querySelectorAll("#htb tr")].filter((t) => /\d°/.test(t.textContent)).length === 24);
  await page.waitForTimeout(400); // sheet slide-in
  await page.evaluate(() => { document.getElementById("sheet").scrollTop = 1000; });
  assert.match(await page.textContent("#insights"), /Is på sjön/);
  assert.match(await page.textContent("#insights"), /Mot det normala/);
  await page.screenshot({ path: path.join(OUT, "day-julafton-insights.png") });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("day view: a sideways swipe moves one day, a vertical one only scrolls", { skip }, async () => {
  const touch = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, locale: "sv-SE", timezoneId: "Europe/Stockholm", hasTouch: true, isMobile: true, serviceWorkers: "block" });
  const { ctx, page, errors } = await newPage({ ctx: touch });
  await page.goto(srv.url);
  await waitRows(page);
  const today = dayNum("2026-11-28");
  await page.tap(`.row[data-n="${today + 1}"]`);
  await page.waitForTimeout(400);
  // real touch input, so touch-action and the browser's own scrolling take part
  const cdp = await ctx.newCDPSession(page);
  const send = (type, ...pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  async function drag([x0, y0], [x1, y1], { steps = 10, stepMs = 16, hold = null } = {}) {
    await send("touchStart", [x0, y0]);
    for (let i = 1; i <= steps; i++) {
      await send("touchMove", [x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps]);
      await page.waitForTimeout(stepMs);
    }
    if (hold) await hold();
    await send("touchEnd");
    await page.waitForTimeout(350);
  }
  const detail = () => page.evaluate(() => window.__raincheck.detail);
  const shift = () => page.$eval("#dayBody", (b) => b.style.transform);

  await drag([280, 300], [120, 305], { hold: async () => assert.match(await shift(), /translateX\(-\d/, "the content follows the finger") });
  assert.equal(await detail(), today + 2, "finger to the left: next day");
  assert.match(await page.textContent("#dh"), /Måndag 30 nov 2026/);
  assert.equal(await shift(), "", "the content is back in place");
  await drag([40, 300], [340, 300]);
  assert.equal(await detail(), today + 1, "finger to the right: previous day, one day also for a long swipe");
  await drag([200, 300], [160, 300], { stepMs: 50 });
  assert.equal(await detail(), today + 1, "a short slow drag changes nothing");
  assert.equal(await shift(), "");

  await drag([180, 450], [190, 200]);
  assert.equal(await detail(), today + 1, "vertical scroll does not change day");
  assert.ok(await page.$eval("#sheet", (s) => s.scrollTop) > 50, "the sheet scrolled");

  // the last day: stays put, and the content springs back
  const end = await page.evaluate(() => { while (!document.getElementById("nextDay").disabled) document.getElementById("nextDay").click(); return window.__raincheck.detail; });
  await drag([280, 300], [120, 300]);
  assert.equal(await detail(), end);
  assert.equal(await shift(), "");
  await page.tap("#back");
  assert.equal(await detail(), null, "taps still work");
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("records: a small button in the header opens the top lists; a tap travels to the day", { skip }, async () => {
  for (const scheme of ["light", "dark"]) {
    const { ctx, page, errors } = await newPage({ colorScheme: scheme });
    await page.goto(srv.url);
    await waitRows(page);
    // the button is small and stays out of the ten days
    const b = await page.locator("#recBtn").boundingBox();
    const days = await page.locator("#days").boundingBox();
    assert.ok(b.width <= 32 && b.height <= 32, "a small symbol");
    assert.ok(b.y + b.height <= days.y, "above the day list");
    const top = await page.locator(".top").boundingBox();
    assert.ok(b.y >= top.y + top.height, "not in the header: the header stays as approved");
    assert.equal(await page.$eval("#recSheet", (s) => getComputedStyle(s).visibility), "hidden", "nothing of it on the main screen");

    await page.waitForFunction(() => window.__raincheck); // set at the end of boot, which can finish after the rows show
    await page.evaluate(() => { window.__raincheck.data.recordsPaceMs = 0; }); // the app paces chunks 20 s apart
    await page.click("#recBtn");
    await page.waitForFunction(() => document.querySelectorAll("#recs .rrow").length === 35, null, { timeout: 8000 });
    await page.waitForTimeout(400); // slide-in
    assert.match(await page.textContent("#recSub"), /1940–2026/);
    const first = await page.$$eval("#recs .rcat", (cs) => cs.map((c) => [c.querySelector("h2").firstChild.textContent, c.querySelector(".rrow .rd")?.textContent]));
    assert.deepEqual(first.map((x) => x[0]), ["Varmaste dagen", "Kallaste dagen", "Regnigaste dagen", "Snöigaste dagen", "Djupaste snön", "Vitaste julafton", "Blåsigaste dagen"]);
    assert.equal(first[0][1], "fre 8 aug 1975");
    assert.equal(first[5][1], "mån 24 dec 2012");
    // the lists redraw when the station snow depth comes in: wait for it, and measure in one step
    await page.waitForFunction(() => window.__raincheck.data.records?.measured, null, { timeout: 8000 });
    assert.match(await page.textContent("#recSub"), /Snödjup uppmätt vid SMHI:s stationer/);
    const rowH = await page.evaluate(() => document.querySelector("#recs .rrow").getBoundingClientRect().height);
    const hourH = 21;
    assert.ok(rowH > hourH && rowH <= 36, `compact rows, a bit taller than the hourly table's: ${rowH}`);
    assert.equal(await page.evaluate(() => document.getElementById("recSheet").scrollWidth <= innerWidth), true, "no sideways scroll");
    await page.screenshot({ path: path.join(OUT, `records-${scheme}.png`) });

    // Escape closes it and returns focus to the button
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement.id), "recBtn");
    assert.equal(await page.evaluate(() => window.__raincheck.anchor), dayNum("2026-11-28"));

    // a tap on a record travels there: that day on top of the list and its day view open
    await page.click("#recBtn");
    await page.waitForTimeout(400);
    await page.click(`#recs .rrow[data-n="${dayNum("2012-12-24")}"]`);
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => window.__raincheck.detail), dayNum("2012-12-24"));
    assert.equal(await page.evaluate(() => window.__raincheck.anchor), dayNum("2012-12-24"));
    assert.match(await page.textContent("#dh"), /Måndag 24 dec 2012/);
    assert.equal(await page.$eval("#recSheet", (s) => s.classList.contains("open")), false);
    await page.click("#back");
    assert.equal((await visibleRows(page))[0].n, dayNum("2012-12-24"));
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("records: older years keep loading after the sheet closes, and the sheet says what is left", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  await page.click("#recBtn"); // real pacing: 15 s between five-year requests
  await page.waitForFunction(() => /Hämtar 1940–2024/.test(document.getElementById("recStatusText").textContent), null, { timeout: 8000 });
  assert.equal(await page.isVisible("#recProg"), true, "a progress bar while years are missing");
  assert.match(await page.textContent("#recSub"), /Än så länge 2025–2026 av 1940–2026/);
  await page.click("#recBack");
  await page.waitForFunction(() => window.__raincheck.data.records?.fromYear === 2020, null, { timeout: 25000 });
  await page.click("#recBtn");
  await page.waitForTimeout(300);
  assert.match(await page.textContent("#recStatusText"), /Hämtar 1940–2019/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("records: they load in the background after start, so the sheet is full when it is opened", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => window.__raincheck); // set just after the rows render
  await page.evaluate(() => { window.__raincheck.data.recordsPaceMs = 0; });
  // under load the run may already sleep one 20 s pace before the 0 above applies
  await page.waitForFunction(() => window.__raincheck.data.records?.complete === true, null, { timeout: 45000 });
  await page.click("#recBtn");
  await page.waitForTimeout(300);
  assert.equal(await page.$$eval("#recs .rrow", (r) => r.length), 35);
  assert.equal(await page.isVisible("#recProg"), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("records: archive down -> a Swedish notice and a retry, never an empty sheet", { skip }, async () => {
  const { ctx, page, errors } = await newPage({ mode: { "archive-api.open-meteo.com": "500" } });
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => window.__raincheck); // set at the end of boot, which can finish after the rows show
  await page.evaluate(() => { window.__raincheck.data.recordsPaceMs = 0; });
  await page.click("#recBtn");
  await page.waitForFunction(() => /kunde inte hämtas/.test(document.getElementById("recStatusText").textContent), null, { timeout: 30000 });
  assert.equal(await page.isVisible("#recRetry"), true);
  assert.equal(await page.$$eval("#recs .rcat", (c) => c.length), 7, "the categories are still there");
  assert.match(await page.textContent("#recs"), /Inga värden ännu/);
  await routeData(ctx); // back up
  await page.click("#recRetry");
  await page.waitForFunction(() => document.getElementById("recStatus").classList.contains("empty"), null, { timeout: 30000 });
  assert.equal(await page.isVisible("#recStatus"), false, "the notice goes once the lists are complete");
  assert.equal(await page.$$eval("#recs .rrow", (r) => r.length), 35);
  assert.match(await page.textContent("#recSub"), /1940–2026/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("Open-Meteo down (429): forecast from MET Norway with a notice", { skip }, async () => {
  const { ctx, page } = await newPage({ mode: { "api.open-meteo.com": "429" } });
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => document.getElementById("statusText").textContent.includes("MET Norway"));
  await page.screenshot({ path: path.join(OUT, "fallback-met.png") });

  // far ahead MET only steps every 6 hours: four rows "01–07" … "19–01", not 24 rows of dashes
  await page.click(`.row[data-n="${dayNum("2026-12-03")}"]`);
  await page.waitForFunction(() => document.querySelectorAll("#htb tr").length > 0);
  await page.waitForTimeout(400);
  const rows = await page.$$eval("#htb tr", (trs) => trs.map((t) => ({ time: t.cells[0].textContent, temp: /\d°/.test(t.textContent) })));
  assert.deepEqual(rows.map((r) => r.time), ["01–07", "07–13", "13–19", "19–01"]);
  assert.ok(rows.every((r) => r.temp));
  await page.screenshot({ path: path.join(OUT, "fallback-met-6h.png") });
  await ctx.close();
});

test("every provider down: renders from the snapshot, then from the cache", { skip }, async () => {
  const { ctx, page, errors } = await newPage({ mode: { all: "500" } });
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => /Visar sparad prognos från/.test(document.getElementById("statusText").textContent));
  assert.equal(await page.isVisible("#retry"), true);
  await page.screenshot({ path: path.join(OUT, "fallback-snapshot.png") });

  // snapshot gone too: the IndexedDB cache from the visit above still renders the ten days
  await routeData(ctx, { all: "abort", snapshot: "fail" });
  await page.reload();
  await waitRows(page);
  await page.waitForFunction(() => /Visar sparad data från/.test(document.getElementById("statusText").textContent));
  assert.equal(await rowsWithTemps(page), 10);
  await page.screenshot({ path: path.join(OUT, "fallback-cache.png") });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("nothing cached and nothing reachable: dashes and a Swedish notice, never an empty screen", { skip }, async () => {
  const { ctx, page } = await newPage({ mode: { all: "abort", snapshot: "fail" } });
  await page.goto(srv.url);
  await page.waitForFunction(() => /Ingen väderdata just nu/.test(document.getElementById("statusText").textContent));
  const rows = await visibleRows(page);
  assert.equal(rows.length, 10);
  assert.match(rows[0].text, /–/);
  await page.screenshot({ path: path.join(OUT, "fallback-none.png") });
  await ctx.close();
});

test("stale cache renders before the network answers", { skip }, async () => {
  const { ctx, page } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  // two hours later the forecast is stale; the network takes 4 s to answer
  await routeData(ctx, { delay: 4000 });
  await page.clock.setFixedTime(new Date(FIXTURE_NOW + 2 * 3600e3));
  const t0 = Date.now();
  await page.reload();
  await waitRows(page);
  assert.ok(Date.now() - t0 < 3000, "rows came from the cache, not the slow network");
  assert.match(await page.textContent("#statusText"), /uppdaterar/);
  await page.waitForFunction(() => document.getElementById("status").classList.contains("empty"), null, { timeout: 15000 });
  await ctx.close();
});

test("service worker: the app shell opens offline and renders from the cache", { skip }, async () => {
  const { ctx, page } = await newPage({ serviceWorkers: "allow" });
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.ready) && !!navigator.serviceWorker.controller || (await new Promise((r) => setTimeout(r, 300)), false), null, { timeout: 10000 }).catch(() => {});
  await page.reload(); // now controlled by the worker, which caches what it serves
  await waitRows(page);
  assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller), "page is controlled by the service worker");
  await ctx.unrouteAll({ behavior: "ignoreErrors" });
  await ctx.setOffline(true);
  await page.clock.setFixedTime(new Date(FIXTURE_NOW + 2 * 3600e3)); // stale, so it tries the network and falls back
  await page.reload();
  await waitRows(page);
  assert.match(await page.textContent("#statusText"), /sparad data/);
  await page.screenshot({ path: path.join(OUT, "offline.png") });
  await ctx.close();
});

test("place search: results are text, never markup; picking one switches place", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await ctx.route("https://geocoding-api.open-meteo.com/**", (route) => route.fulfill({
    status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify({ results: [
      { name: "<img src=x onerror=window.__pwned=1>Uppsala", latitude: 59.8588, longitude: 17.6389, timezone: "Europe/Stockholm", admin1: "<b>Uppsala län</b>", country: "Sverige" },
      { name: "Bad coords", latitude: "x", longitude: 17 },
    ] }),
  }));
  await page.goto(srv.url);
  await waitRows(page);
  await page.click("#placeBtn");
  await page.fill("#search", "Upps");
  await page.waitForSelector("#results .pbtn");
  assert.equal(await page.locator("#results .pbtn").count(), 1, "the result without valid coordinates is dropped");
  assert.equal(await page.locator("#results img").count(), 0);
  await page.screenshot({ path: path.join(OUT, "place.png") });
  await page.click("#results .pbtn");
  await page.waitForFunction(() => document.getElementById("placeName").textContent.includes("Uppsala"));
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.match(await page.textContent("#region"), /<b>Uppsala län<\/b>, Sverige/);
  await waitRows(page);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("the first open of the day starts on the current position; a picked place stays that day", { skip }, async () => {
  const ctx = await browser.newContext({ viewport: VIEW, locale: "sv-SE", timezoneId: "Europe/Stockholm", serviceWorkers: "block",
    permissions: ["geolocation"], geolocation: { latitude: 59.8586, longitude: 17.6389 } });
  const { page, errors } = await newPage({ ctx });
  await page.addInitScript(() => {
    if (localStorage["rc.place"]) return;
    const gbg = { name: "Göteborg", region: "Sverige", lat: 57.71, lon: 11.97, timezone: "Europe/Stockholm" };
    localStorage["rc.place"] = JSON.stringify(gbg); localStorage["rc.favs"] = JSON.stringify([gbg]);
  });
  const named = (name) => page.waitForFunction((n) => document.getElementById("placeName").textContent === n, name, { timeout: 8000 });
  const placeId = () => page.evaluate(() => window.__raincheck.data.place.id);
  const reload = async () => { await page.reload(); await page.waitForFunction(() => !!window.__raincheck); await waitRows(page); };
  await page.goto(srv.url);
  await named("Min position");
  await waitRows(page);
  assert.equal(await placeId(), "59.86,17.64");

  // picked by hand: stays for the rest of the day
  await page.click("#placeBtn");
  await page.click("#favs .pbtn");
  await named("Göteborg");
  await reload();
  await page.waitForTimeout(300);
  assert.equal(await page.textContent("#placeName"), "Göteborg");

  // the next day, a kilometre away: the position again, as the same place (its cache and records are reused)
  await ctx.setGeolocation({ latitude: 59.8686, longitude: 17.6389 });
  await page.clock.setFixedTime(new Date(FIXTURE_NOW + 864e5));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // resumed, not reloaded
  await named("Min position");
  assert.equal(await placeId(), "59.86,17.64");
  await reload();
  assert.equal(await page.textContent("#placeName"), "Min position", "and it is still there at the next open");

  // the day after, somewhere else: the open day stays open
  await ctx.setGeolocation({ latitude: 58.41, longitude: 15.62 });
  const day = dayNum("2026-11-30");
  await page.click(`.row[data-n="${day}"]`);
  await page.clock.setFixedTime(new Date(FIXTURE_NOW + 2 * 864e5));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForFunction(() => window.__raincheck.data.place.id === "58.41,15.62");
  assert.equal(await page.evaluate(() => window.__raincheck.detail), day);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("a favourite can be renamed; the name follows the place and goes with the favourite", { skip }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, locale: "sv-SE", timezoneId: "Europe/Stockholm", serviceWorkers: "block",
    permissions: ["geolocation"], geolocation: { latitude: 59.8586, longitude: 17.6389 } });
  const { page, errors } = await newPage({ ctx });
  await page.addInitScript(() => {
    if (localStorage["rc.place"]) return;
    const gbg = { name: "Göteborg", region: "Sverige", lat: 57.71, lon: 11.97, timezone: "Europe/Stockholm" };
    localStorage["rc.place"] = JSON.stringify(gbg); localStorage["rc.favs"] = JSON.stringify([gbg]); // saved before names existed
  });
  const named = (name) => page.waitForFunction((n) => document.getElementById("placeName").textContent === n, name, { timeout: 8000 });
  const favs = () => page.$$eval("#favs .pbtn", (bs) => bs.map((b) => [b.querySelector("b").textContent, b.querySelector("small").textContent]));
  await page.goto(srv.url);
  await named("Min position");
  await waitRows(page);

  // saving the position asks for a name at once
  await page.click("#placeBtn");
  await page.waitForTimeout(400);
  await page.click("#favBtn");
  assert.equal(await page.evaluate(() => document.activeElement.id), "favName");
  await page.screenshot({ path: path.join(OUT, "favourite-rename.png") });
  await page.keyboard.type("  <b>Hemma</b> ");
  await page.keyboard.press("Enter");
  assert.deepEqual(await favs(), [["Göteborg", "Sverige"], ["<b>Hemma</b>", "59.86, 17.64"]], "trimmed, and text rather than markup");
  await page.click('[aria-label="Byt namn på <b>Hemma</b>"]');
  await page.fill("#favName", "Hemma");
  await page.click('#themes [data-theme="light"]');
  assert.equal(await page.inputValue("#favName"), "Hemma", "changing theme keeps what is typed");
  await page.click("#favs >> text=Spara");
  assert.equal(await page.textContent("#placeName"), "Hemma", "the header follows at once");

  // a searched place keeps its real name on the small line; Escape changes nothing
  await page.click('[aria-label="Byt namn på Göteborg"]');
  await page.fill("#favName", "Hos mamma");
  await page.keyboard.press("Escape");
  assert.equal((await favs())[0][0], "Göteborg");
  await page.click('[aria-label="Byt namn på Göteborg"]');
  await page.fill("#favName", "Hos mamma");
  await page.keyboard.press("Enter");
  assert.deepEqual(await favs(), [["Hos mamma", "Göteborg, Sverige"], ["Hemma", "59.86, 17.64"]]);
  await page.screenshot({ path: path.join(OUT, "favourites-named.png") });
  await page.click("#favs .pbtn");
  await named("Hos mamma");
  assert.equal(await page.textContent("#region"), "Göteborg, Sverige");

  // it survives a restart, and the position found by GPS the next day is "Hemma"
  await page.clock.setFixedTime(new Date(FIXTURE_NOW + 864e5));
  await page.reload();
  await named("Hemma");
  await waitRows(page);
  await page.waitForFunction(() => window.__raincheck);
  await page.screenshot({ path: path.join(OUT, "favourite-main.png") });
  await page.click("#recBtn");
  assert.equal(await page.textContent("#rh"), "Rekord · Hemma");
  await page.click("#recBack");
  await page.waitForTimeout(350);

  // an empty name gives the real one back, and so does removing the favourite
  await page.click("#placeBtn");
  await page.click('[aria-label="Byt namn på Hos mamma"]');
  await page.fill("#favName", " ");
  await page.keyboard.press("Enter");
  assert.equal((await favs())[0][0], "Göteborg");
  await page.click('[aria-label="Ta bort Hemma från favoriter"]');
  assert.equal(await page.textContent("#placeName"), "Min position");
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("position refused: the last place stays and the app does not ask again", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await page.addInitScript(() => {
    window.__asked = 0;
    navigator.geolocation.getCurrentPosition = (ok, fail) => { window.__asked++; setTimeout(() => fail({ code: 1 }), 0); };
  });
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => window.__asked === 1);
  assert.equal(await page.textContent("#placeName"), "Stockholm");
  await page.clock.setFixedTime(new Date(FIXTURE_NOW + 864e5));
  await page.reload();
  await waitRows(page);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__asked), 0);
  await page.click("#placeBtn");
  await page.click("#geoBtn");
  await page.waitForFunction(() => /Kunde inte hämta positionen/.test(document.getElementById("searchNote").textContent));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("today rolls over at local midnight while the app stays open", { skip }, async () => {
  const ctx = await browser.newContext({ viewport: VIEW, locale: "sv-SE", timezoneId: "Europe/Stockholm", serviceWorkers: "block" });
  await routeData(ctx);
  const page = await ctx.newPage();
  await page.addInitScript(installVisibleRows);
  await page.clock.install({ time: new Date("2026-11-28T22:59:00Z") }); // 23:59 in Stockholm
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => !!window.__raincheck);
  assert.equal(await page.evaluate(() => window.__raincheck.anchor), dayNum("2026-11-28"));
  await page.clock.fastForward("02:00");
  await page.waitForFunction((n) => window.__raincheck.anchor === n, dayNum("2026-11-29"), { timeout: 5000 });
  // refreshToday() scrolls in the same task that moves the anchor, so the row is right at once
  const top = await page.evaluate(() => ({ rows: window.__visibleRows().slice(0, 2).map((r) => r.text), anchor: window.__raincheck.anchor, st: document.getElementById("rows").scrollTop }));
  assert.match(top.rows[0], /Idag\s*29 nov/, JSON.stringify(top));
  await ctx.close();
});

test("resumed the next morning: the top row is today and stays there", { skip }, async () => {
  const ctx = await browser.newContext({ viewport: VIEW, locale: "sv-SE", timezoneId: "Europe/Stockholm", serviceWorkers: "block" });
  await routeData(ctx);
  const page = await ctx.newPage();
  await page.addInitScript(installVisibleRows);
  await page.clock.install({ time: new Date("2026-11-28T20:00:00Z") }); // 21:00 in Stockholm
  await page.goto(srv.url);
  await waitRows(page);
  await page.waitForFunction(() => !!window.__raincheck);
  assert.match((await visibleRows(page))[0].text, /Idag\s*28 nov/);
  // the phone slept: the clock jumps to 08:00 without the minute timer having run, then the app becomes visible
  await page.clock.setSystemTime(new Date("2026-11-29T07:00:00Z"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const tomorrow = dayNum("2026-11-29");
  const top = () => page.evaluate(() => ({ text: window.__visibleRows()[0]?.text || "", anchor: window.__raincheck.anchor }));
  let t = await top();
  assert.match(t.text, /Idag\s*29 nov/, JSON.stringify(t));
  assert.equal(t.anchor, tomorrow);
  await page.clock.runFor(61e3); // the minute timer must not move it
  await page.waitForTimeout(200);
  t = await top();
  assert.match(t.text, /Idag\s*29 nov/, JSON.stringify(t));
  assert.equal(t.anchor, tomorrow);
  // a small scroll snaps back to the same row and leaves the anchor on today
  await page.mouse.move(195, 360);
  await page.mouse.wheel(0, 8);
  await page.waitForTimeout(600);
  t = await top();
  assert.match(t.text, /Idag\s*29 nov/, JSON.stringify(t));
  assert.equal(t.anchor, tomorrow);
  await ctx.close();
});

test("service worker: a stalled network falls back to the cached shell within a few seconds", { skip }, async () => {
  const { ctx, page } = await newPage({ serviceWorkers: "allow" });
  await page.goto(srv.url);
  await waitRows(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await waitRows(page);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 5000 });
  // every request to the site now hangs forever (the API fixtures still answer)
  await ctx.route((url) => url.href.startsWith(srv.url), () => new Promise(() => {}));
  const t0 = Date.now();
  await page.reload({ waitUntil: "commit", timeout: 15000 });
  await waitRows(page);
  assert.ok(Date.now() - t0 < 9000, `shell took ${Date.now() - t0} ms`);
  await ctx.close();
});

test("IndexedDB: the app closes its connection when a newer version wants to upgrade", { skip }, async () => {
  const { ctx, page } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  const outcome = await page.evaluate(() => new Promise((resolve) => {
    const r = indexedDB.open("raincheck", 99);
    r.onblocked = () => resolve("blocked");
    r.onsuccess = () => { r.result.close(); resolve("upgraded"); };
    r.onerror = () => resolve("error");
    setTimeout(() => resolve("timeout"), 3000);
  }));
  assert.equal(outcome, "upgraded");
  await ctx.close();
});

test("vertical scroll is the fine adjustment: N rows = N days; header, ribbon and chips follow", { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(srv.url);
  await waitRows(page);
  const today = dayNum("2026-11-28");
  const anchor = () => page.evaluate(() => window.__raincheck.anchor);
  const rowH = await page.$eval("#rows", (r) => parseFloat(r.style.getPropertyValue("--row-h")));
  // scroll up 5 rows (programmatic scrollTop, as a finger would leave it)
  await page.$eval("#rows", (r, h) => { r.scrollTop -= 5 * h; }, rowH);
  await page.waitForFunction((n) => window.__raincheck.anchor === n, today - 5, { timeout: 2000 });
  assert.equal((await visibleRows(page))[0].n, today - 5);
  assert.match(await page.textContent("#span"), /^23 nov/);
  const ribbonDay = await page.$eval("#ribbon", (r) => Math.round(r.scrollLeft / 3));
  assert.equal(ribbonDay, today - 5 - dayNum("1940-01-01"), "ribbon needle follows the list");
  // the mouse wheel scrolls too, and snapping keeps a whole row on top
  const box = await page.locator("#rows").boundingBox();
  await page.mouse.move(box.x + 100, box.y + 100);
  await page.mouse.wheel(0, -rowH * 3);
  await page.waitForFunction((n) => window.__raincheck.anchor <= n, today - 7, { timeout: 2000 });
  await page.waitForTimeout(400);
  const a = await anchor();
  const top = await page.$eval("#rows", (r) => r.scrollTop);
  assert.ok(Math.abs(top / rowH - Math.round(top / rowH)) < 0.05, `snapped to a row: ${top} / ${rowH}`);
  assert.equal((await visibleRows(page)).length, 10);
  assert.equal((await visibleRows(page))[0].n, a);
  // far back: the virtual list keeps the DOM small
  await page.keyboard.press("Shift+ArrowLeft");
  await page.waitForTimeout(100);
  assert.equal(await anchor(), dayNum("2025-12-24"));
  assert.ok(await page.$$eval("#rows .row", (r) => r.length) <= 51);
  // a horizontal swipe still works after vertical scrolling (direction lock)
  await swipe(page, 120, 200, 25);
  assert.equal(await anchor(), dayNum("2025-12-17"));
  await page.screenshot({ path: path.join(OUT, "scrolled.png") });
  assert.deepEqual(errors, []);
  await ctx.close();
});

const OBS_NOW = Date.parse("2026-11-28T15:20:00Z"); // the SMHI latest-hour fixtures are from 15:00 UTC

test("SMHI: past days are measured at the nearest station; today says 'uppmätt nu' and still fits 24 rows", { skip }, async () => {
  const { ctx, page, errors } = await newPage({ now: OBS_NOW });
  await page.goto(srv.url);
  await waitRows(page);
  // today: the summary names the station, and all 24 hours are still above the dock
  await page.click(`.row[data-n="${dayNum("2026-11-28")}"]`);
  await page.waitForFunction(() => /uppmätt nu vid/.test(document.getElementById("obsLine")?.textContent || ""));
  await page.waitForTimeout(400);
  const t = await page.evaluate(() => {
    const trs = [...document.querySelectorAll("#htb tr")];
    return { obs: document.getElementById("obsLine").textContent, n: trs.length, lastBottom: trs.at(-1).getBoundingClientRect().bottom,
      dockTop: document.getElementById("dock").getBoundingClientRect().top, obsHtml: document.getElementById("obsLine").innerHTML };
  });
  assert.match(t.obs, /uppmätt nu vid Stockholm-Observatoriekullen A, \d/);
  assert.equal(t.n, 24);
  assert.ok(t.lastBottom <= t.dockTop, `23:00 row at ${t.lastBottom} is under the dock at ${t.dockTop}`);
  await page.screenshot({ path: path.join(OUT, "day-today-obs.png") });

  // 22 Nov: hour by hour from the stations (temperature, precipitation, wind), underlined, and said so
  for (let i = 0; i < 6; i++) await page.click("#prevDay");
  await page.waitForFunction(() => /Timvärden uppmätta: .*vind/.test(document.getElementById("srcNote")?.textContent || ""));
  await page.waitForTimeout(300);
  const m = await page.evaluate(() => ({
    head: document.getElementById("dh").textContent,
    t: [...document.querySelectorAll("#htb tr")].filter((tr) => /Uppmätt: temperatur/.test(tr.title)).length,
    w: [...document.querySelectorAll("#htb tr")].filter((tr) => /vind/.test(tr.title)).length,
    underlined: document.querySelectorAll("#htb td.m").length,
    note: document.getElementById("srcNote").textContent,
  }));
  assert.match(m.head, /22 nov/);
  assert.ok(m.t >= 20 && m.w >= 20, JSON.stringify(m));
  assert.equal(m.underlined, 0, "whole columns measured: the source line says so, no underline needed");
  await page.screenshot({ path: path.join(OUT, "day-measured-hours.png") });

  // julafton 2025: measured at the station, row is purple ("meas"), day view says so
  await page.click("#back");
  await page.keyboard.press("Shift+ArrowLeft");
  await waitRows(page);
  const jul = dayNum("2025-12-24");
  await page.waitForFunction((n) => document.querySelector(`.row[data-n="${n}"]`)?.classList.contains("meas"), jul);
  assert.match(await page.getAttribute(`.row[data-n="${jul}"]`, "aria-label"), /uppmätt vid väderstation/);
  await page.screenshot({ path: path.join(OUT, "julafton-measured.png") });
  await page.click(`.row[data-n="${jul}"]`);
  await page.waitForFunction(() => /Uppmätt vid Stockholm-Observatoriekullen A/.test(document.getElementById("srcNote").textContent));
  await page.waitForTimeout(400);
  assert.match(await page.textContent(".badge.hist"), /Uppmätt/);
  await page.screenshot({ path: path.join(OUT, "day-julafton-measured.png") });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("SMHI down: past days fall back to the model and say so", { skip }, async () => {
  const { ctx, page, errors } = await newPage({ now: OBS_NOW, mode: { "opendata-download-metobs.smhi.se": "500" } });
  await page.goto(srv.url);
  await waitRows(page);
  await page.keyboard.press("Shift+ArrowLeft");
  await waitRows(page);
  const jul = dayNum("2025-12-24");
  await page.waitForFunction((n) => document.querySelector(`.row[data-n="${n}"]`)?.classList.contains("model"), jul);
  await page.click(`.row[data-n="${jul}"]`);
  await page.waitForTimeout(400);
  assert.match(await page.textContent(".badge.hist"), /Modell/);
  assert.doesNotMatch(await page.textContent("#srcNote"), /Uppmätt vid/);
  // today: no station reading, so the summary says "Prognos"
  await page.click("#back");
  await page.keyboard.press("Shift+ArrowRight");
  await waitRows(page);
  await page.click(`.row[data-n="${dayNum("2026-11-28")}"]`);
  await page.waitForTimeout(600);
  assert.equal(await page.textContent("#obsLine"), "Prognos");
  assert.deepEqual(errors, []);
  await ctx.close();
});

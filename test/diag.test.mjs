// Anonymous diagnostics: what is collected, what is removed, the receiver, and the whole way in a browser.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { APP_VERSION, cleanMessage, createRage, describeDevice, ownFrames } from "../js/diag.js";
import { DIAG_URL } from "../js/diag-config.js";
import worker, { cleanReport } from "../worker/diag/index.js";
import { serve, ROOT } from "./helpers/serve.mjs";
import { fixtureFor, FIXTURE_NOW } from "./helpers/fixtures.mjs";

const file = (p) => readFileSync(path.join(ROOT, p), "utf8");
let DatabaseSync = null, chromium = null;
try { ({ DatabaseSync } = await import("node:sqlite")); } catch { /* older Node */ }
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { /* not installed */ }

/* ---------- pure parts ---------- */

test("device: names and major versions from real user agents", () => {
  const d = (ua, touch) => { const x = describeDevice(ua, touch); return `${x.os} ${x.osv} ${x.browser} ${x.bv}`; };
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
  assert.equal(d(mac, 0), "macOS 0 Safari 18");
  assert.equal(d(mac, 5), "iPadOS 0 Safari 18", "an iPad says it is a Mac");
  const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  assert.equal(d(`${ios} Version/17.5 Mobile/15E148 Safari/604.1`, 5), "iOS 17 Safari 17");
  assert.equal(d(`${ios} Mobile/15E148`, 5), "iOS 17 Safari 0", "opened from the home screen");
  assert.equal(d(`${ios} CriOS/126.0.1 Mobile/15E148 Safari/604.1`, 5), "iOS 17 Chrome 126");
  assert.equal(d("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36", 5), "Android 10 Samsung 27");
  assert.equal(d("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0"), "Windows 0 Edge 130");
  assert.equal(d("Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0"), "Linux 0 Firefox 130");
});

test("error text: addresses, coordinates and data are removed, code names stay", () => {
  assert.equal(cleanMessage(new TypeError("Cannot read properties of undefined (reading 'tmax')")), "TypeError: Cannot read properties of undefined (reading 'tmax')");
  const e = cleanMessage(new Error('Failed https://api.open-meteo.com/v1/forecast?latitude=59.33&longitude=18.07 for "Hemma" at 59.33, 18.07'));
  assert.doesNotMatch(e, /59|18|Hemma|open-meteo/);
  assert.equal(cleanMessage(new SyntaxError('Unexpected token, "{"name": Hemma" is not valid JSON')), "SyntaxError");
  assert.equal(cleanMessage(new TypeError('can\'t convert "Hemma" to BigInt')), "TypeError: can't convert <text> to BigInt");
  assert.equal(cleanMessage(new TypeError('can\'t access property "tmax", x is undefined')), 'TypeError: can\'t access property "tmax", x is undefined');
  assert.equal(cleanMessage(new RangeError("Invalid time zone specified: Europe/Stockholm")), "RangeError: Invalid time zone specified: <zone>");
  assert.ok(cleanMessage(new Error("x".repeat(999))).length <= 160);
  assert.equal(cleanMessage(undefined), "Error: ");
});

test("error place: only the app's own files", () => {
  const o = "https://uberspelaren.github.io";
  assert.deepEqual(ownFrames(`TypeError: x\n    at go (${o}/Raincheck/js/main.js:120:7)\n    at chrome-extension://abc/js/x.js:1:1\n    at ${o}/Raincheck/js/ui/list.js?v=1:9:2`, o), ["main.js:120:7", "list.js:9:2"]);
  assert.deepEqual(ownFrames(`go@${o}/Raincheck/js/main.js:120:7`, o), ["main.js:120:7"], "Safari's format");
  assert.deepEqual(ownFrames(undefined, o), []);
});

test("rapid taps: four on one spot count once; slow or spread taps do not", () => {
  const burst = createRage();
  assert.deepEqual([0, 200, 400, 600, 800, 1000, 1200, 1400].map((t) => burst(10, 10, t)), [false, false, false, true, false, false, false, false]);
  const slow = createRage(); assert.ok(![0, 700, 1400, 2100, 2800].some((t) => slow(10, 10, t)));
  const wide = createRage(); assert.ok(![0, 100, 200, 300].some((t, i) => wide(i * 60, 10, t)));
});

test("the version follows the service worker, and the address is allowed by the CSP", () => {
  assert.match(file("sw.js"), new RegExp(`"raincheck-v${APP_VERSION}"`));
  if (DIAG_URL) assert.ok(/connect-src ([^;]+)/.exec(file("index.html"))[1].split(" ").includes(new URL(DIAG_URL).origin));
});

/* ---------- the receiver ---------- */

const ORIGIN = "https://uberspelaren.github.io";
const GOOD = { v: 1, app: 12, first: 1, os: "iPadOS", osv: 18, browser: "Safari", bv: 18, w: 820, h: 1180, dpr: 2, touch: 1, home: 0, dark: 0, rows: 900, long: 0, longest: 0, mins: "1-5",
  use: { day: 2 }, issues: [{ k: "layout", what: "list: cut .tt b", n: 1 }] };
const post = (body, { origin = ORIGIN, method = "POST", url = "https://x/v1" } = {}) =>
  new Request(url, { method, headers: origin ? { origin } : {}, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
/** The part of D1's API the Worker uses, over SQLite in memory. */
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(file("worker/diag/schema.sql"));
  const prepare = (sql) => ({ args: [], bind(...a) { this.args = a; return this; }, async all() { return { results: db.prepare(sql).all(...this.args) }; }, async run() { return db.prepare(sql).run(...this.args); } });
  return { db, prepare, batch: (l) => Promise.all(l.map((s) => s.run())) };
}
const sqlite = { skip: DatabaseSync ? false : "node:sqlite not available" };

test("receiver: stores a report with the date only, and nothing it does not know", sqlite, async () => {
  const DB = fakeD1();
  const res = await worker.fetch(post({ ...GOOD, place: "Hemma", ip: "1.2.3.4", os: "<b>", w: 1e99, issues: [...GOOD.issues, { k: "evil", what: "x" }, { k: "error", what: "å\n<script>", at: 5, extra: "y" }, null] }), { DB });
  assert.equal(res.status, 204);
  const row = DB.db.prepare("SELECT * FROM reports").get();
  assert.match(row.day, /^\d{4}-\d\d-\d\d$/);
  assert.equal(row.os, "other"); assert.equal(row.w, 10000); assert.equal(row.use_day, 2);
  assert.deepEqual(JSON.parse(row.issues), [{ k: "layout", what: "list: cut .tt b", n: 1 }, { k: "error", what: "??<script>", n: 1, at: "" }]);
  assert.doesNotMatch(JSON.stringify(row), /Hemma|1\.2\.3\.4/);
});

test("receiver: refuses other origins, methods, paths, broken and huge bodies", sqlite, async () => {
  const DB = fakeD1(), status = async (...a) => (await worker.fetch(post(...a), { DB })).status;
  assert.equal(await status(GOOD, { origin: "https://evil.example" }), 403);
  assert.equal(await status(GOOD, { origin: null }), 403);
  assert.equal(await status(null, { method: "GET" }), 405);
  assert.equal(await status(GOOD, { url: "https://x/" }), 404);
  for (const bad of ["{", "null", "[]", '{"v":2}', "x".repeat(9000), JSON.stringify({ ...GOOD, pad: "x".repeat(9000) })]) assert.equal(await status(bad), 400);
  assert.equal(DB.db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 0);
  assert.equal((await worker.fetch(post(GOOD), { DB: null })).status, 503, "a database fault is not an exception");
});

test("receiver: stops at the daily cap, deletes old reports, and the documented queries run", sqlite, async () => {
  const DB = fakeD1();
  for (let i = 0; i < 1005; i++) assert.equal((await worker.fetch(post(GOOD), { DB })).status, 204);
  assert.equal(DB.db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 1000);
  for (const sql of /```sql\n([\s\S]*?)```/.exec(file("docs/diagnostics.md"))[1].split(";").filter((s) => s.trim())) assert.equal(DB.db.prepare(sql).all().length, 1);
  await worker.scheduled({ scheduledTime: Date.now() + 80 * 864e5 }, { DB });
  assert.equal(DB.db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 1000);
  await worker.scheduled({ scheduledTime: Date.now() + 95 * 864e5 }, { DB });
  assert.equal(DB.db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 0);
});

/* ---------- in the browser ---------- */

const skip = chromium ? false : "playwright not installed";
let srv, browser;
before(async () => { if (skip) return; srv = await serve(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await srv?.close(); });

const PLACE = { name: "Hemligby", region: "Testlän", lat: 59.3293, lon: 18.0686, timezone: "Europe/Stockholm" };
async function open({ enabled = true, consent = null, place = PLACE, size = { width: 360, height: 780 }, fail = false, css = "", swap = {} } = {}) {
  const ctx = await browser.newContext({ viewport: size, locale: "sv-SE", timezoneId: "Europe/Stockholm", hasTouch: true, serviceWorkers: "block" });
  const sent = [], errors = [];
  await ctx.route(/^https?:\/\//, async (r) => {
    const url = r.request().url(), cors = { "access-control-allow-origin": "*" };
    if (url === `${srv.url}diag-test`) { sent.push(r.request().postData()); return r.fulfill({ status: 204 }); }
    if (enabled && url.endsWith("/js/diag-config.js")) return r.fulfill({ contentType: "text/javascript", body: `export const DIAG_URL = "${srv.url}diag-test";` });
    const own = Object.keys(swap).find((p) => url.endsWith(p));
    if (own) return r.fulfill({ contentType: own.endsWith(".js") ? "text/javascript" : "text/html", body: swap[own] });
    if (css && url.endsWith("/css/app.css")) return r.fulfill({ contentType: "text/css", body: file("css/app.css") + css });
    if (url.startsWith(srv.url)) return r.continue();
    if (fail && url.includes("api.open-meteo.com")) return r.fulfill({ status: 500, body: "down", headers: cors });
    const f = fixtureFor(url);
    if (!f) return r.abort("blockedbyclient");
    return r.fulfill({ status: f.status, headers: cors, ...(f.text !== undefined ? { contentType: "text/plain", body: f.text } : { contentType: "application/json", body: JSON.stringify(f.body) }) });
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.clock.setFixedTime(new Date(FIXTURE_NOW));
  await page.addInitScript(([p, c]) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    if (p) localStorage.setItem("rc.place", JSON.stringify(p));
    if (c) localStorage.setItem("rc.diag", c);
  }, [place, consent]);
  await page.goto(srv.url);
  if (!swap["/js/main.js"]) await page.waitForFunction(() => window.__raincheck && /\d/.test(document.querySelector("#rows .row .tt b")?.textContent || ""));
  const hide = () => page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.visibilityState;
  }).then(() => page.waitForTimeout(200));
  return { ctx, page, sent, errors, hide };
}

test("without an address the feature does not exist", { skip }, async () => {
  const { ctx, page, sent, hide } = await open({ enabled: false, consent: "yes" });
  await page.waitForTimeout(6500);
  assert.equal(await page.isVisible("#ask"), false);
  await page.click("#placeBtn"); await page.waitForTimeout(350);
  assert.equal(await page.isVisible("#diagBox"), false);
  await hide();
  assert.deepEqual(sent, []);
  await ctx.close();
});

test("nothing is sent before a yes; the question comes once, not on the first visit", { skip }, async () => {
  const first = await open({ place: null });
  await first.page.waitForTimeout(6500);
  assert.equal(await first.page.isVisible("#ask"), false, "not on the first visit");
  await first.hide();
  assert.deepEqual(first.sent, []);
  await first.ctx.close();

  for (const size of [{ width: 360, height: 780 }, { width: 820, height: 1180 }]) {
    const { ctx, page, sent, errors, hide } = await open({ size });
    await page.waitForSelector("#ask:not([hidden])", { timeout: 9000 });
    const [ask, dock] = [await page.locator("#ask").boundingBox(), await page.locator("#dock").boundingBox()];
    assert.ok(ask.y + ask.height <= dock.y && ask.x >= 0 && ask.x + ask.width <= size.width, "above the dock, inside the screen");
    await page.screenshot({ path: path.join(ROOT, "test-results", `diag-ask-${size.width}.png`) });
    await hide();
    assert.deepEqual(sent, [], "no answer is a no");
    await page.click("#askNo");
    await page.reload();
    await page.waitForTimeout(8000);
    assert.equal(await page.isVisible("#ask"), false, "not asked again");
    await hide();
    assert.deepEqual(sent, []);
    // the switch under Plats
    await page.click("#placeBtn"); await page.waitForTimeout(350);
    await page.locator("#diagSwitch").scrollIntoViewIfNeeded();
    assert.equal(await page.textContent("#diagSwitch"), "Av");
    await page.click("#diagSwitch");
    assert.equal(await page.getAttribute("#diagSwitch", "aria-checked"), "true");
    await page.screenshot({ path: path.join(ROOT, "test-results", `diag-switch-${size.width}.png`) });
    await hide();
    assert.equal(sent.length, 1);
    await page.click("#diagSwitch");
    await page.evaluate(() => { setTimeout(() => { throw new Error("after off"); }); });
    await hide();
    assert.equal(sent.length, 1, "off again: nothing more");
    assert.deepEqual(errors.filter((e) => e !== "after off"), []);
    await ctx.close();
  }
});

test("a report tells what went wrong and nothing about the user", { skip }, async () => {
  const { ctx, page, sent, hide } = await open({ consent: "yes", fail: true, css: ".row .pr{transform:translateX(-60px)}" });
  await page.waitForTimeout(1500); // the layout check
  const box = await page.locator("#span").boundingBox();
  for (let i = 0; i < 5; i++) await page.mouse.click(box.x + 5, box.y + 5);
  await page.evaluate((u) => { const e = new Error(); e.message = 'bad "Hemligby" at 59.3293'; e.stack = `Error\n at go (${u}js/main.js:1:2)`; dispatchEvent(new ErrorEvent("error", { error: e })); }, srv.url);
  await page.locator("#rows .row").nth(12).click();
  await page.waitForTimeout(400);
  await hide();
  assert.equal(sent.length, 1);
  const r = JSON.parse(sent[0]), has = (k, re) => r.issues.some((i) => i.k === k && re.test(i.what));
  assert.deepEqual([r.first, r.w, r.h, r.use.day], [1, 360, 780, 1]);
  assert.ok(r.rows > 0);
  assert.ok(has("source", /^om http 500$/), sent[0]);
  assert.ok(has("rage", /#span/), sent[0]);
  assert.ok(has("layout", /^list: overlap/), sent[0]);
  assert.ok(r.issues.some((i) => i.k === "error" && i.at === "main.js:1:2"), sent[0]);
  assert.doesNotMatch(sent[0], /Hemligby|Testl|59\.3|18\.06|Mozilla|open-meteo/);
  assert.equal(JSON.parse(cleanReport(r).issues).length, r.issues.length, "the receiver keeps all of it");
  await hide();
  assert.equal(sent.length, 1, "nothing new, nothing sent");
  await ctx.close();
});

test("a yes counts from then on, a no reaches other open tabs", { skip }, async () => {
  const { ctx, page, sent, hide } = await open();
  await page.evaluate(() => { const t = performance.now(); while (performance.now() - t < 400); }); // a freeze before the yes
  await page.click("#placeBtn"); await page.waitForTimeout(350);
  await page.click("#diagSwitch");
  await hide();
  const r = JSON.parse(sent[0]);
  assert.deepEqual([r.long, r.rows, r.use, r.issues], [0, null, {}, []]);
  assert.equal(cleanReport(r).rows_ms, null);
  const other = await ctx.newPage();
  await other.goto(srv.url);
  await other.evaluate(() => localStorage.setItem("rc.diag", "no"));
  await page.evaluate(() => { setTimeout(() => { throw new Error("in the first tab"); }); });
  await hide();
  assert.equal(sent.length, 1);
  await ctx.close();
});

test("a main.js the browser cannot parse is reported; an older index.html does not break the start", { skip }, async () => {
  const bad = await open({ consent: "yes", swap: { "/js/main.js": "let a = 1;\nlet a = 2;" } });
  await bad.page.waitForTimeout(500);
  await bad.hide();
  const r = JSON.parse(bad.sent[0]);
  assert.equal(r.rows, 0, "no temperatures were ever shown");
  assert.ok(r.issues.some((i) => i.k === "error" && i.what === "SyntaxError" && /^main\.js:2:/.test(i.at)), bad.sent[0]);
  await bad.ctx.close();

  const old = file("index.html").replace(/<section class="ask"[\s\S]*?<\/section>/, "").replace(/<div id="diagBox"[\s\S]*?<\/div>\s*<\/div>/, "");
  assert.doesNotMatch(old, /diagSwitch|askYes/);
  const o = await open({ consent: "yes", swap: { [new URL(srv.url).port + "/"]: old } }); // boot runs to its last line (window.__raincheck)
  assert.equal(await o.page.locator("#ask").count(), 0);
  assert.deepEqual(o.errors, []);
  await o.ctx.close();
});

test("the list is checked again when the screen turns", { skip }, async () => {
  const { ctx, page, sent, hide } = await open({ consent: "yes", size: { width: 820, height: 1180 }, css: "@media (orientation:landscape){.row .pr{transform:translateX(-60px)}}" });
  await page.waitForTimeout(1500);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.waitForTimeout(1500);
  await hide();
  assert.ok(JSON.parse(sent[0]).issues.some((i) => i.k === "layout"), sent[0]);
  await ctx.close();
});

test("the layout check is silent on a screen where everything fits", { skip }, async () => {
  for (const size of [{ width: 360, height: 780 }, { width: 820, height: 1180 }, { width: 1440, height: 900 }]) {
    const { ctx, page, sent, hide } = await open({ consent: "yes", size });
    await page.waitForTimeout(1500);
    await page.locator("#rows .row.today").click(); await page.waitForTimeout(1500);
    await page.click("#back"); await page.waitForTimeout(350);
    await page.click("#recBtn"); await page.waitForTimeout(1500);
    await hide();
    assert.deepEqual(JSON.parse(sent[0]).issues.filter((i) => i.k !== "source"), [], `${size.width}`);
    await ctx.close();
  }
});

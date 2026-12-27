// Visual check: the main list, the day view and the records sheet at phone, tablet and desktop sizes,
// with extreme data (−30°, 35°, two-digit negative min/max, 100+ mm, storm winds, a long place name).
// Every row is checked in the page: no two pieces of text, icon or bar overlap, and nothing is clipped
// by its cell, except where the design truncates on purpose (with an ellipsis).
// Screenshots go to test-results/visual/ (gitignored). No network: fixtures only.
// Run: npm run test:visual   (skips itself if Playwright is not installed)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { serve, ROOT } from "./helpers/serve.mjs";
import { fixtureFor, FIXTURE_NOW } from "./helpers/fixtures.mjs";

let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { /* not installed */ }
const skip = chromium ? false : "playwright not installed";

const OUT = path.join(ROOT, "test-results", "visual");
const SIZES = [
  { name: "phone-360", width: 360, height: 780 }, // most Android phones (1080 px at 3x)
  { name: "phone-390", width: 390, height: 844 }, // iPhone 12–15
  { name: "phone-430", width: 430, height: 932 }, // iPhone Pro Max
  { name: "phone-390x720", width: 390, height: 720 }, // the reference size in REVIEW.md
  { name: "ipad-mini", width: 744, height: 1133 },
  { name: "ipad-portrait", width: 820, height: 1180 }, // iPad Air / 10th gen
  { name: "ipad-landscape", width: 1180, height: 820 },
  { name: "desktop", width: 1440, height: 900 },
];
const TODAY = "2026-11-28";
const LONG_PLACE = { name: "Kvikkjokk-Arrenjarka fjällstation", region: "Jokkmokks kommun, Norrbottens län", lat: 66.95, lon: 17.72, timezone: "Europe/Stockholm" };

// [max, min, precipitation mm, wind m/s, gusts, weather code] for today and the nine days after
const DAYS = [
  [-13, -15, 50.8, 6, 11, 3], [-17, -26, 0.2, 7, 12, 2], [-30, -34, 0, 4, 9, 0], [-9, -17, 0.9, 6, 11, 73],
  [35, 22, 0, 3, 7, 0], [-1, -10, 123.4, 32, 41, 65], [0, -1, 45.6, 18, 29, 61], [12, 3, 7.2, 25, 38, 80],
  [-25, -31, 3.3, 14, 24, 75], [-8, -16, 0, 5, 9, 3],
];

/** The forecast fixture with extreme values from today on, and a cold, wet, stormy today hour by hour. */
function extremeForecast(doc) {
  const d = doc.daily, i0 = d.time.indexOf(TODAY);
  DAYS.forEach(([mx, mn, pr, ws, wg, wc], k) => {
    const i = i0 + k; if (i >= d.time.length) return;
    d.temperature_2m_max[i] = mx; d.temperature_2m_min[i] = mn; d.temperature_2m_mean[i] = (mx + mn) / 2;
    d.precipitation_sum[i] = pr; d.snowfall_sum[i] = mx < 0 ? pr * 0.7 : 0;
    d.wind_speed_10m_max[i] = ws; d.wind_gusts_10m_max[i] = wg; d.weather_code[i] = wc;
  });
  const hr = doc.hourly;
  hr.time.forEach((t, i) => {
    if (t.slice(0, 10) !== TODAY) return;
    const hh = +t.slice(11, 13);
    hr.temperature_2m[i] = -13 - (17.4 * hh) / 23; // −13 … −30.4
    hr.precipitation[i] = hh % 6 === 0 ? 12.3 : hh % 3 === 0 ? 0.4 : 0;
    hr.wind_speed_10m[i] = 18 + (hh % 11); // up to 28 m/s
    hr.wind_gusts_10m[i] = 30 + (hh % 12); // up to 41 m/s
    hr.weather_code[i] = hh % 6 === 0 ? 75 : 71;
  });
  return doc;
}
/** Records: a few all-time extremes so the values are as wide as they get. */
const REC_DAYS = { "1975-08-08": ["temperature_2m_max", 38.4], "1940-01-17": ["temperature_2m_min", -42.7], "1940-01-18": ["rain_sum", 198.3], "1940-02-07": ["wind_gusts_10m_max", 44.9] };
function extremeRecords(doc) {
  const d = doc.daily;
  d?.time?.forEach((t, i) => { if (REC_DAYS[t]) d[REC_DAYS[t][0]][i] = REC_DAYS[t][1]; });
  return doc;
}

let srv, browser;
before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  srv = await serve();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

async function route(ctx) {
  await ctx.route(/^https?:\/\//, async (r) => {
    const url = r.request().url();
    const cors = { "access-control-allow-origin": "*" };
    if (url.startsWith(srv.url)) {
      // no station data and no snapshot for this place: model data only, which is what the extremes are in
      if (url.endsWith("/data/smhi-stations.json") || url.includes("/data/snapshots/")) return r.fulfill({ status: 404, body: "" });
      return r.continue();
    }
    const f = fixtureFor(url);
    if (!f) return r.abort("blockedbyclient");
    if (f.text !== undefined) return r.fulfill({ status: f.status, contentType: "text/plain", body: f.text, headers: cors });
    const host = new URL(url).host, q = new URL(url).searchParams;
    let body = f.body;
    if (host === "api.open-meteo.com") body = extremeForecast(body);
    if (host === "archive-api.open-meteo.com" && (q.get("daily") || "").includes("snow_depth_max")) body = extremeRecords(body);
    return r.fulfill({ status: f.status, contentType: "application/json", body: JSON.stringify(body), headers: cors });
  });
}

async function open(size, colorScheme = "light") {
  const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1,
    locale: "sv-SE", timezoneId: "Europe/Stockholm", colorScheme, serviceWorkers: "block", hasTouch: size.width < 600 });
  await route(ctx);
  const page = await ctx.newPage();
  await page.addInitScript((p) => {
    localStorage.setItem("rc.place", JSON.stringify(p));
    localStorage.setItem("rc.position", JSON.stringify({ refused: true }));
  }, LONG_PLACE);
  await page.addInitScript(installChecker);
  await page.clock.setFixedTime(new Date(FIXTURE_NOW));
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(srv.url);
  await page.waitForFunction(() => [...document.querySelectorAll("#rows .row .tt b")].filter((b) => /\d/.test(b.textContent)).length >= 10, null, { timeout: 8000 });
  await page.evaluate(() => document.fonts.ready);
  // a clean picture: wait for "Hämtar väder…" to go (it keeps its line, so the layout is the same either way)
  await page.waitForFunction(() => document.getElementById("status").classList.contains("empty"), null, { timeout: 5000 }).catch(() => {});
  return { ctx, page, errors };
}

/**
 * In the page: every "atom" (a text node's box, an icon, a bar) inside each container must not overlap
 * another atom, and must not stick out of an overflow-hidden ancestor or the container itself.
 * Text in an element with text-overflow: ellipsis may be cut: that is truncation by design.
 */
function installChecker() {
  window.__layoutProblems = function layoutProblems(containerSel) {
    const out = [];
    const ellipsis = (el) => { for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.textOverflow === "ellipsis") return true; if (s.overflow !== "visible") return false; } return false; };
    const label = (el) => (el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : el.tagName.toLowerCase());
    for (const c of document.querySelectorAll(containerSel)) {
      const cr = c.getBoundingClientRect();
      if (!cr.width || !cr.height || getComputedStyle(c).visibility === "hidden") continue;
      const atoms = [];
      const walk = (el) => {
        for (const n of el.childNodes) {
          if (n.nodeType === 3 && n.textContent.trim()) {
            const r = document.createRange(); r.selectNodeContents(n);
            const rc = r.getBoundingClientRect();
            if (rc.width) atoms.push({ el: n.parentElement, rc, what: `"${n.textContent.trim()}"`, text: true });
          } else if (n.nodeType === 1) {
            const s = getComputedStyle(n);
            if (s.display === "none" || s.visibility === "hidden") continue;
            const rc = n.getBoundingClientRect();
            if (n.tagName === "svg" || (n.tagName === "I" && !n.childNodes.length && rc.width)) { if (rc.width) atoms.push({ el: n, rc, what: label(n) }); continue; }
            walk(n);
          }
        }
      };
      walk(c);
      const name = (c.getAttribute("aria-label") || c.textContent).trim().slice(0, 40);
      for (const a of atoms) {
        a.vis = { left: a.rc.left, right: a.rc.right, top: a.rc.top, bottom: a.rc.bottom };
        // clipped by an overflow-hidden ancestor (up to and including the container)?
        for (let e = a.el; e && e !== c.parentElement; e = e.parentElement) {
          if (a.el.tagName === "svg" && e === a.el) continue;
          const s = getComputedStyle(e);
          if (e !== c && s.overflowX === "visible") continue;
          const er = e.getBoundingClientRect();
          if (a.rc.left < er.left - 0.5 || a.rc.right > er.right + 0.5) {
            if (a.text && ellipsis(a.el)) { a.vis.left = Math.max(a.vis.left, er.left); a.vis.right = Math.min(a.vis.right, er.right); continue; }
            out.push(`${name}: ${a.what} cut by ${e === c ? "its row" : label(e)} (${a.rc.left.toFixed(1)}–${a.rc.right.toFixed(1)} vs ${er.left.toFixed(1)}–${er.right.toFixed(1)})`);
            break;
          }
          // a text box spans the font's whole ascent and descent, which is taller than the glyphs: allow 15 % of it
          const tolY = a.text ? Math.max(0.5, 0.15 * a.rc.height) : 0.5;
          if (e !== c && s.overflowY !== "visible" && (a.rc.top < er.top - tolY || a.rc.bottom > er.bottom + tolY)) {
            out.push(`${name}: ${a.what} cut at the top or bottom by ${label(e)}`);
            break;
          }
        }
      }
      for (let i = 0; i < atoms.length; i++) for (let j = i + 1; j < atoms.length; j++) {
        const a = atoms[i].vis, b = atoms[j].vis;
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left), oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        // a text box is taller than its glyphs (ascent + descent), so two stacked lines may touch: count it only
        // when they share at least a third of the lower one's height
        if (ox > 0.5 && oy > Math.min(a.bottom - a.top, b.bottom - b.top) / 3) out.push(`${name}: ${atoms[i].what} overlaps ${atoms[j].what} by ${ox.toFixed(1)} px`);
      }
    }
    return out;
  };
}
const problems = (page, sel) => page.evaluate((s) => window.__layoutProblems(s), sel);
const noPageScrollX = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth);

for (const size of SIZES) {
  test(`visual ${size.name} (${size.width}×${size.height}): list, day view and records with extreme data`, { skip }, async () => {
    const schemes = size.name === "phone-390" ? ["light", "dark"] : ["light"];
    for (const scheme of schemes) {
      const suffix = scheme === "dark" ? "-dark" : "";
      const { ctx, page, errors } = await open(size, scheme);

      // 1. the ten days
      await page.screenshot({ path: path.join(OUT, `${size.name}-list${suffix}.png`) });
      assert.deepEqual(await problems(page, ".top, .subline, .colhead, #rows .row"), [], "main list");
      assert.ok(await noPageScrollX(page), "no sideways scroll");
      const fit = await page.evaluate(() => {
        const box = document.getElementById("rows").getBoundingClientRect();
        const rows = [...document.querySelectorAll("#rows .row")].map((r) => r.getBoundingClientRect()).filter((r) => r.top >= box.top - 1 && r.bottom <= box.bottom + 1);
        return { n: rows.length, last: Math.max(...rows.map((r) => r.bottom)), dock: document.getElementById("dock").getBoundingClientRect().top, scrollH: document.scrollingElement.scrollHeight };
      });
      assert.equal(fit.n, 10, "ten rows in view");
      assert.ok(fit.last <= fit.dock + 0.5, `last row ${fit.last} under the dock ${fit.dock}`);
      assert.ok(fit.scrollH <= size.height, "no page scroll");

      // 2. a day, hour by hour (today: −13 … −30°, 12,3 mm, 28 (41) m/s)
      await page.click("#rows .row.today");
      await page.waitForFunction(() => [...document.querySelectorAll("#htb tr")].filter((t) => /\d°/.test(t.textContent)).length === 24);
      await page.waitForTimeout(400); // slide-in
      await page.screenshot({ path: path.join(OUT, `${size.name}-day${suffix}.png`) });
      assert.deepEqual(await problems(page, "#sheet .sheet-top, #sheet .dsum, #ht thead tr, #htb tr, #insights .ins"), [], "day view");
      assert.ok(await noPageScrollX(page), "no sideways scroll in the day view");
      assert.ok(await page.evaluate(() => document.getElementById("sheet").scrollWidth <= innerWidth), "day sheet: no sideways scroll");
      await page.click("#back");
      await page.waitForTimeout(350);

      // 3. records
      await page.waitForFunction(() => window.__raincheck); // set at the end of boot, which can finish after the rows show
      await page.evaluate(() => { window.__raincheck.data.recordsPaceMs = 0; });
      await page.click("#recBtn");
      await page.waitForFunction(() => document.querySelectorAll("#recs .rrow").length >= 20, null, { timeout: 10000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(OUT, `${size.name}-records${suffix}.png`) });
      assert.deepEqual(await problems(page, "#recSheet .sheet-top, #recs .rcat h2, #recs .rrow"), [], "records");
      assert.ok(await page.evaluate(() => document.getElementById("recSheet").scrollWidth <= innerWidth), "records: no sideways scroll");

      assert.deepEqual(errors, []);
      await ctx.close();
    }
  });
}

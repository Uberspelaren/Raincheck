// Wiring: state, swipe, keyboard, quick chips, ribbon, day sheet, place.
import { SPAN, daySymbol, dt, spanStr, headerLabel, landmarkAt, makeNav, previousLandmark, rel, shortStr, yearBefore } from "./model.js";
import { createNet } from "./net.js";
import { openCache } from "./cache.js";
import { WeatherData } from "./data.js";
import { geocode } from "./providers/openmeteo.js";
import { $, h, replace } from "./ui/dom.js";
import { createDayList } from "./ui/list.js";
import { renderDetail } from "./ui/sheet.js";
import { createRecordsPanel } from "./ui/records.js";
import * as diag from "./diag.js";
import { createConsent } from "./ui/consent.js";
import { createRibbon } from "./ui/ribbon.js";
import { applyTheme, createPlacePanel, lastPosition, locate, placePicked, placeTitle, positionDue, savePlace, storedPlace, STOCKHOLM } from "./ui/place.js";

const RECORDS_PREFETCH_DELAY_MS = 4000;
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

async function boot() {
  applyTheme();
  // ask the browser to keep IndexedDB (history, records) instead of evicting it under storage pressure; best effort
  try { navigator.storage?.persist?.().catch(() => {}); } catch { /* not supported */ }
  const net = createNet();
  const cache = await openCache();
  const data = new WeatherData({ cache, net, log: (where, e) => { console.warn(`[raincheck] ${where}:`, e?.message || e); diag.sourceFailed(where, e); } });
  const firstRun = !storedPlace();
  // the first open of the day starts where the device was last found, until the position is in
  let place = (positionDue() && lastPosition()) || storedPlace() || STOCKHOLM;
  await data.setPlace(place);

  // anchor = first of the ten days; detail = open day or null
  let today = data.today(), nav = makeNav(today), anchor = today, detail = null;
  const focusDay = () => (detail !== null ? detail : anchor);

  /** The local date changed (midnight, or the app resumed the next day): move "today" and keep the list on the anchor. */
  function refreshToday() {
    const t = data.today();
    if (t === today) return false;
    if (anchor === today) anchor = t;
    today = t; nav = makeNav(today);
    anchor = nav.clampA(anchor);
    ribbon.layout(); list.layout();
    // the top row must follow the anchor, or the next scroll event would read yesterday back as the anchor
    list.scrollTo(anchor);
    ribbon.syncTo(focusDay());
    renderHeader(); renderQuick();
    return true;
  }

  /* ---------- render ---------- */
  function renderHeader() {
    const title = placeTitle(place);
    $("placeName").textContent = title.name;
    $("region").textContent = title.region || "Plats";
    const last = anchor + SPAN - 1;
    $("span").textContent = spanStr(anchor, last, today);
    const hl = headerLabel(anchor, today);
    $("rel").textContent = hl.text;
    $("rel").classList.toggle("past", hl.past);
  }
  function renderStatus() {
    const s = data.status, hist = data.history;
    const text = s.text || hist.text;
    const el = $("status");
    el.classList.toggle("empty", !text); // keeps its line, so the rows never change size when it comes and goes
    $("statusText").textContent = text || "";
    el.classList.toggle("pending", !!(s.text ? s.pending : hist.busy));
    $("retry").hidden = !(s.text ? s.retry : hist.retry);
  }
  /** Data or day changed: put the anchor on top and redraw the rows in view. */
  function renderList() { list.scrollTo(anchor); list.refresh(); renderHeader(); noteRows(); }
  let rowsNoted = false;
  function noteRows() {
    if (rowsNoted || !/\d/.test($("rowsIn").querySelector(".tt b")?.textContent || "")) return;
    rowsNoted = true; diag.rowsShown(); diag.checkLayout("list");
  }
  function renderOpenDay() {
    if (detail === null) return;
    renderDetail({ n: detail, today, getDay: data.getDay, normals: data.normals, currentHour: data.currentHour(), start: nav.start, end: nav.end, obs: data.stations.obs, place: data.place, tz: data.tz, offset: data.offset });
  }
  function renderQuick() {
    const jul = previousLandmark("jul", today), mid = previousLandmark("midsommar", today);
    const items = [
      { t: "Nu", n: today, c: "now" }, { t: "Förra veckan", n: today - 7 },
      { t: "Förra julen", n: jul ? jul.n : today - 365 }, { t: "Midsommar", n: mid ? mid.n : today - 180 },
      { t: "Ett år sedan", n: yearBefore(today) },
    ];
    replace($("quick"), items.map((i) => h("button", { type: "button", class: `q ${i.c || ""} ${nav.clampA(i.n) === anchor ? "on" : ""}`, dataset: { n: String(i.n) } }, i.t)));
  }
  function renderAll() {
    refreshToday();
    renderList(); renderOpenDay(); renderQuick(); renderStatus();
    ribbon.syncTo(focusDay());
  }
  let rafRender = 0;
  data.onChange = (what) => {
    if (what === "records") { records.render(); return; }
    if (rafRender) return;
    rafRender = requestAnimationFrame(() => {
      rafRender = 0;
      refreshToday();
      list.refresh(); noteRows(); renderHeader(); renderOpenDay(); renderStatus(); // never moves the scroll position
    });
  };

  /* ---------- data for what is on screen ---------- */
  let needTimer = 0;
  function needData() {
    clearTimeout(needTimer);
    if (detail !== null && detail === today) data.observeNow(); // "just nu" from the nearest station
    needTimer = setTimeout(async () => {
      await data.ensureHistory(anchor - 1, anchor + SPAN);
      if (detail !== null) await data.ensureHistory(detail - 45, detail);
    }, 180);
  }

  /* ---------- navigation ---------- */
  /** New content glides in from the side it was fetched from: dir > 0 from the right, dir < 0 from the left. */
  function slideIn(el, dir) {
    if (reduced()) return;
    el.style.transition = "none"; el.style.transform = `translateX(${dir > 0 ? 36 : -36}px)`; el.style.opacity = ".2";
    requestAnimationFrame(() => requestAnimationFrame(() => { el.style.transition = ""; el.style.transform = ""; el.style.opacity = ""; }));
  }
  function go(n, dir) {
    n = nav.clampA(n);
    if (n === anchor) return;
    dir = dir ?? Math.sign(n - anchor);
    anchor = n;
    slideIn($("rows"), dir);
    renderAll();
    needData();
    try { navigator.vibrate && navigator.vibrate(8); } catch { /* not supported */ }
  }
  const labelFor = (n) => { const l = landmarkAt(n); return n === today ? "Nu" : l ? `${l.name} ${dt(n).getUTCFullYear()}` : shortStr(n, today); };

  const sheet = $("sheet");
  function openDetail(n) {
    detail = nav.clampD(n);
    document.body.classList.add("detail");
    sheet.classList.add("open"); sheet.setAttribute("aria-hidden", "false"); sheet.scrollTop = 0;
    renderOpenDay(); ribbon.syncTo(focusDay());
    data.getNormals();
    needData();
    diag.opened("day");
    $("back").focus({ preventScroll: true });
  }
  function closeDetail() {
    const was = detail;
    detail = null;
    document.body.classList.remove("detail");
    sheet.classList.remove("open"); sheet.setAttribute("aria-hidden", "true");
    renderQuick(); ribbon.syncTo(focusDay());
    diag.checkLayout("list");
    if (was !== null) $("rows").querySelector(`[data-n="${was}"]`)?.focus({ preventScroll: true });
  }
  function stepDetail(k) {
    detail = nav.clampD(detail + k);
    if (detail < anchor || detail > anchor + SPAN - 1) anchor = nav.clampA(detail - (k > 0 ? 0 : SPAN - 1));
    renderAll(); needData();
  }

  /* ---------- swipe on the ten days ---------- */
  const box = $("days"), tip = $("tip"), bar = $("meterBar"), mark = $("meterMark");
  let sx = 0, sy = 0, st = 0, drag = false, locked = null, pid = null, moved = false;
  box.addEventListener("pointerdown", (e) => { sx = e.clientX; sy = e.clientY; st = performance.now(); drag = true; locked = null; moved = false; pid = e.pointerId; });
  box.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== pid) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (locked === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
      locked = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (locked === "x") { try { box.setPointerCapture(pid); } catch { /* gone */ } moved = true; }
    }
    if (locked !== "x") return;
    const w = box.clientWidth, f = Math.min(1, Math.abs(dx) / w), dir = dx > 0 ? -1 : 1, big = f > 0.42;
    $("rows").style.transition = "none"; $("rows").style.transform = `translateX(${dx * 0.3}px)`;
    const tgt = big ? nav.big(anchor, dir) : nav.small(anchor, dir), can = tgt !== anchor && Math.abs(dx) > 28;
    tip.className = "drag-tip" + (can ? " on" : "") + (big ? " big-jump" : "");
    const what = big ? labelFor(tgt) : "1 vecka", sub = big ? rel(tgt, today).toLowerCase() : shortStr(tgt, today);
    replace(tip, dir < 0 ? `← ${what} ` : `${what} → `, h("small", null, sub));
    const half = w / 2, len = f * half;
    bar.style.left = (dx > 0 ? half : half - len) + "px"; bar.style.width = len + "px";
    mark.style.left = (dx > 0 ? half + 0.42 * half : half - 0.42 * half) + "px"; mark.style.display = "block";
  });
  function endDrag(e) {
    if (!drag) return;
    drag = false; tip.className = "drag-tip"; bar.style.width = "0"; mark.style.display = "none";
    $("rows").style.transition = ""; $("rows").style.transform = "";
    if (locked !== "x" || !e) return;
    const dx = e.clientX - sx, w = box.clientWidth, f = Math.abs(dx) / w, v = Math.abs(dx) / Math.max(1, performance.now() - st), dir = dx > 0 ? -1 : 1;
    if (Math.abs(dx) < 28) return;
    const big = f > 0.42 || (v > 1.6 && Math.abs(dx) > 90);
    go(big ? nav.big(anchor, dir) : nav.small(anchor, dir), -dir);
  }
  box.addEventListener("pointerup", endDrag);
  box.addEventListener("pointercancel", () => endDrag(null));
  box.addEventListener("click", (e) => {
    if (moved) { moved = false; return; }
    const r = e.target.closest(".row");
    if (r) openDetail(+r.dataset.n);
  });

  /* ---------- swipe on the open day: one day per swipe ---------- */
  // Same direction as the list: finger to the right goes back in time. Touch and pen only, so a mouse can
  // still select text in the table; mouse users have the arrow buttons and keys.
  const dayBody = $("dayBody");
  let ds = null; // the finger being followed: { id, x, y, t, locked }
  sheet.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    if (!e.isPrimary) { endDaySwipe(null); return; } // a second finger is a pinch, not a swipe
    ds = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), locked: false };
  });
  sheet.addEventListener("pointermove", (e) => {
    if (!ds || e.pointerId !== ds.id) return;
    const dx = e.clientX - ds.x, dy = e.clientY - ds.y;
    if (!ds.locked) {
      if (Math.abs(dx) <= 8 && Math.abs(dy) <= 8) return;
      if (Math.abs(dx) <= Math.abs(dy)) { ds = null; return; } // vertical: the sheet scrolls
      ds.locked = true;
      // the table is redrawn when data arrives, which would drop the finger's own target
      try { sheet.setPointerCapture(ds.id); } catch { /* gone */ }
    }
    const atEnd = nav.clampD(detail + (dx > 0 ? -1 : 1)) === detail;
    dayBody.style.transition = "none"; dayBody.style.transform = `translateX(${dx * (atEnd ? 0.12 : 0.5)}px)`;
  });
  function endDaySwipe(e) {
    if (!ds || (e && e.pointerId !== ds.id)) return;
    const { x, t, locked } = ds;
    ds = null;
    dayBody.style.transition = ""; dayBody.style.transform = "";
    if (!locked || !e || detail === null) return;
    const dx = e.clientX - x, v = Math.abs(dx) / Math.max(1, performance.now() - t);
    // a deliberate drag, or a short quick flick
    if (Math.abs(dx) < 60 && !(Math.abs(dx) >= 28 && v > 0.4)) return;
    const k = dx > 0 ? -1 : 1, was = detail;
    stepDetail(k);
    if (detail !== was) slideIn(dayBody, k);
  }
  sheet.addEventListener("pointerup", endDaySwipe);
  sheet.addEventListener("pointercancel", (e) => { if (ds && e.pointerId === ds.id) endDaySwipe(null); });

  document.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input,textarea")) return;
    if (panel.isOpen()) { if (e.key === "Escape") panel.close(); return; }
    if (records.isOpen()) { if (e.key === "Escape") records.close(); return; }
    if (detail !== null) {
      if (e.key === "Escape") closeDetail();
      if (e.key === "ArrowLeft") stepDetail(-1);
      if (e.key === "ArrowRight") stepDetail(1);
      return;
    }
    if (e.key === "ArrowUp") { e.preventDefault(); go(anchor - 1); }
    if (e.key === "ArrowDown") { e.preventDefault(); go(anchor + 1); }
    if (e.key === "ArrowLeft") { e.preventDefault(); go(e.shiftKey ? nav.big(anchor, -1) : nav.small(anchor, -1)); }
    if (e.key === "ArrowRight") { e.preventDefault(); go(e.shiftKey ? nav.big(anchor, 1) : nav.small(anchor, 1)); }
  });
  $("back").addEventListener("click", closeDetail);
  $("prevDay").addEventListener("click", () => stepDetail(-1));
  $("nextDay").addEventListener("click", () => stepDetail(1));
  $("quick").addEventListener("click", (e) => { const b = e.target.closest(".q"); if (!b) return; if (detail !== null) closeDetail(); go(+b.dataset.n); });

  /* ---------- ribbon ---------- */
  const ribbon = createRibbon({
    rib: $("ribbon"), track: $("track"), canvas: $("rc"),
    range: () => ({ start: nav.start, end: nav.end, today }),
    onScrub(n) {
      if (detail !== null) {
        const d = nav.clampD(n);
        if (d !== detail) { detail = d; if (detail < anchor || detail > anchor + SPAN - 1) { anchor = nav.clampA(detail); list.scrollTo(anchor); } renderHeader(); renderOpenDay(); renderQuick(); needData(); }
      } else {
        const a = nav.clampA(n);
        if (a !== anchor) { anchor = a; list.scrollTo(anchor); renderHeader(); renderQuick(); needData(); }
      }
    },
  });

  /* ---------- the day list: vertical scroll = fine adjustment ---------- */
  const list = createDayList({
    scroller: $("rows"), inner: $("rowsIn"), getDay: (n) => data.getDay(n),
    symbol: (d) => daySymbol(d, data.place, data.tz, data.offset),
    range: () => ({ start: nav.start, end: nav.end, today }),
    onScroll(n) {
      const a = nav.clampA(n);
      if (a === anchor || detail !== null) return;
      anchor = a;
      renderHeader(); renderQuick(); ribbon.syncTo(anchor); needData();
    },
  });

  /* ---------- place ---------- */
  let picks = 0;
  /** keepView: stay on the days (and the open day) on screen instead of going to today. */
  async function switchPlace(p, { keepView = false } = {}) {
    place = p; savePlace(p);
    records.close({ restoreFocus: false });
    await data.setPlace(p);
    if (place !== p) return; // another place was picked meanwhile
    refreshToday();
    if (!keepView) {
      anchor = today;
      if (detail !== null) closeDetail();
    }
    ribbon.layout(); list.layout(); renderAll();
    if (detail !== null) data.getNormals();
    await data.refreshForecast();
    if (place !== p) return;
    needData();
    prefetchRecords();
  }
  function pickPlace(p) { picks++; placePicked(); return switchPlace(p); }
  /** The first open of the day: go to the current position, unless a place is picked while it is looked up. */
  function locateForToday() {
    if (!positionDue()) return;
    const before = picks;
    locate((p) => {
      if (picks !== before) return;
      if (p.id === place.id) savePlace(p); // already on screen; the next open today starts here too
      else switchPlace(p, { keepView: true });
    });
  }
  /** Start the records in the background once the ten days are up, so the list is ready when the trophy is
   *  tapped. Low priority: a few seconds after the forecast, paced, and not on a data-saving connection. */
  let prefetchTimer = 0;
  function prefetchRecords() {
    clearTimeout(prefetchTimer);
    if (navigator.connection?.saveData) return;
    const p = place;
    prefetchTimer = setTimeout(() => { if (place === p) data.ensureRecords(); }, RECORDS_PREFETCH_DELAY_MS);
  }
  const panel = createPlacePanel({ getCurrent: () => place, onPick: pickPlace, onFavsChange: renderHeader, search: (q) => geocode(net, q) });
  $("placeBtn").addEventListener("click", () => { panel.open(); diag.opened("place"); });

  /* ---------- records: a top list per category; a tap travels to the day ---------- */
  const records = createRecordsPanel({
    getName: () => placeTitle(place).name, getView: () => data.records, today: () => today,
    onOpen: () => data.ensureRecords(),
    onRetry: () => data.ensureRecords({ force: true }),
    onPick(n) {
      if (detail !== null) closeDetail();
      go(n);       // the day becomes the top row, like any other jump
      openDetail(n);
    },
  });
  $("recBtn").addEventListener("click", () => { records.open(); diag.opened("records"); });
  $("retry").addEventListener("click", async () => { await data.refreshForecast({ force: true }); needData(); });

  /* ---------- layout ---------- */
  function layout() {
    document.documentElement.style.setProperty("--dock-h", $("dock").offsetHeight + "px");
    ribbon.layout();
    ribbon.syncTo(focusDay(), true);
    list.layout();
    list.scrollTo(anchor);
  }
  addEventListener("resize", () => { layout(); diag.checkLayout("list"); });
  // the status line comes and goes: the list box changes height, rows are re-sized so exactly ten fit
  if (typeof ResizeObserver === "function") {
    let lastH = 0;
    new ResizeObserver(() => {
      const hgt = $("rows").clientHeight;
      if (Math.abs(hgt - lastH) < 0.5) return;
      lastH = hgt;
      list.layout(); list.scrollTo(anchor);
    }).observe($("rows"));
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => ribbon.draw());
  new MutationObserver(() => ribbon.draw()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  document.fonts?.ready.then(() => ribbon.draw());

  renderAll(); layout();

  /* ---------- data ---------- */
  if (!firstRun) locateForToday(); // the very first time the question waits until there is weather behind it
  await data.refreshForecast();
  needData();
  prefetchRecords();
  if (firstRun) locateForToday();
  addEventListener("online", () => { data.refreshForecast({ force: data.status.layer !== "live" && data.status.layer !== "fresh" }); needData(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { if (refreshToday()) { renderOpenDay(); needData(); } data.refreshForecast(); locateForToday(); } });
  // roll "today" over at local midnight while the app stays open (checked each minute; timers sleep in background tabs)
  setInterval(() => {
    const before = today;
    refreshToday();
    if (today !== before) { renderAll(); data.refreshForecast(); needData(); }
  }, 60e3);

  createConsent({ mayAsk: !firstRun });

  window.__raincheck = { data, get anchor() { return anchor; }, get detail() { return detail; } }; // for the smoke test and debugging
}

boot().catch((e) => {
  console.error(e);
  diag.error(e, "boot");
  const s = document.getElementById("status");
  if (s) { s.classList.remove("empty"); document.getElementById("statusText").textContent = "Något gick fel vid start. Ladda om sidan."; }
});

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => { /* app works without it */ }));
}

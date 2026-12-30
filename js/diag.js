// Anonymous diagnostics, only after the user has said yes (localStorage "rc.diag").
// Kept in memory and sent when the app goes to the background. Never included: any id, place names, favourites, coordinates,
// text on the screen, the address of a request, or the full user agent. The format is described in docs/diagnostics.md.
// Loaded as its own script before main.js, so an error that stops main.js is still seen.
import { DIAG_URL } from "./diag-config.js";

export const APP_VERSION = 12; // the number in CACHE in sw.js (a test keeps them equal)
const KEY = "rc.diag";
const MAX_ISSUES = 20, MAX_SENDS = 10, RESEND_MS = 6 * 3600e3, SLOW_TASK_MS = 200;
const VIEWS = ["day", "place", "records"];

/* ---------- pure parts ---------- */

/** Browser and system as names and major versions; the user agent itself stays on the device. */
export function describeDevice(ua, touchPoints = 0) {
  const v = (re) => { const m = re.exec(ua); return m ? +m[1] : 0; };
  let os = "other", osv = 0;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) { os = "iPadOS"; osv = v(/ OS (\d+)_/); } // iPads say they are Macs
  else if (/iPhone|iPod/.test(ua)) { os = "iOS"; osv = v(/ OS (\d+)_/); }
  else if (/Android/.test(ua)) { os = "Android"; osv = v(/Android (\d+)/); }
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Macintosh/.test(ua)) os = "macOS";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";
  const known = [["In-app", /(?:FBAV|Instagram|Snapchat)[ /](\d+)/], ["Samsung", /SamsungBrowser\/(\d+)/], ["Edge", /Edg(?:A|iOS)?\/(\d+)/],
    ["Opera", /OPR\/(\d+)/], ["Chrome", /(?:Chrome|CriOS)\/(\d+)/], ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/], ["Safari", /Version\/(\d+).*Safari/]];
  for (const [browser, re] of known) if (re.test(ua)) return { os, osv, browser, bv: v(re) };
  return { os, osv, browser: os === "iOS" || os === "iPadOS" ? "Safari" : "other", bv: 0 }; // a home screen app has no Version/
}

/** An error's text without anything that could come from data: addresses, decimals (coordinates) and quoted text go. */
export function cleanMessage(e) {
  const name = /^\w{1,40}$/.test(e?.name || "") ? e.name : "Error";
  if (name === "SyntaxError") return name; // JSON errors quote the text they could not read
  const msg = String(e?.message ?? "")
    .replace(/\b[a-z][a-z-]*:\/\/\S+/gi, "<url>")
    .replace(/“.*?”|‘.*?’/g, "<text>")
    // an apostrophe inside a word ("can't") opens no quote; names of properties and code are ours and stay
    .replace(/(^|[^A-Za-z])(["'`])(.*?)\2/g, (all, pre, q, inner, at, s) => (/(?:reading|evaluating|property)$/.test(s.slice(0, at)) ? all : `${pre}<text>`))
    .replace(/\b[A-Z]\w+\/[A-Z]\w+/g, "<zone>")
    .replace(/-?\d+[.,]\d+/g, "<n>")
    .replace(/[^\x20-\x7e]/g, "?");
  return `${name}: ${msg}`.slice(0, 160);
}

/** Up to three places in the app's own files: "main.js:120:7". Browser extensions and other origins give none. */
export function ownFrames(stack, origin) {
  const out = [];
  for (const line of String(stack || "").split("\n")) {
    if (!line.includes(origin + "/")) continue;
    const m = /\/([\w-]+\.js)(?:\?[^:]*)?:(\d+):(\d+)/.exec(line);
    if (m) out.push(`${m[1]}:${m[2]}:${m[3]}`);
    if (out.length === 3) break;
  }
  return out;
}

/** Four taps within 1.2 s and 40 px: the app did not answer the way the user expected. True once per burst. */
export function createRage({ taps = 4, ms = 1200, px = 40 } = {}) {
  let list = [], until = -Infinity;
  return (x, y, t) => {
    list = list.filter((p) => t - p.t <= ms && Math.hypot(p.x - x, p.y - y) <= px);
    list.push({ x, y, t });
    if (list.length < taps) return false;
    list = [];
    const isNew = t > until;
    until = t + ms;
    return isNew;
  };
}

/** The element's id or class from the app's own markup, never its text: "#recBtn", ".row .tt". Things a browser extension added are "other". */
export function elementName(el) {
  if (!el.closest(".app, .sheet, .dock, .ask")) return el === document.body ? "body" : "other";
  const one = (e) => (e.id ? `#${e.id}` : typeof e.className === "string" && e.className ? `.${e.className.trim().split(/\s+/)[0]}` : e.tagName.toLowerCase());
  const holder = el.closest("button, a, .row, .rrow, tr, [id]");
  return !holder || holder === el ? one(el) : `${one(holder)} ${one(el)}`;
}

/* ---------- layout: does everything fit on this screen? ---------- */

const CHECK = {
  list: ".top, .subline, .colhead, #rows .row",
  day: "#sheet .sheet-top, #sheet .dsum, #ht thead tr, #htb tr, #insights .ins",
  records: "#recSheet .sheet-top, #recs .rcat h2, #recs .rrow",
};
/** The rules of test/visual.test.mjs, on the user's own screen: text, icons and bars that overlap or are cut off. */
export function layoutProblems(view) {
  const out = new Set();
  const styles = new Map();
  const css = (e) => { let s = styles.get(e); if (!s) styles.set(e, s = getComputedStyle(e)); return s; };
  const ellipsis = (el) => { for (let e = el; e; e = e.parentElement) { if (css(e).textOverflow === "ellipsis") return true; if (css(e).overflowX !== "visible") return false; } return false; };
  for (const c of document.querySelectorAll(CHECK[view])) {
    const atoms = [];
    const walk = (el) => {
      for (const n of el.childNodes) {
        if (n.nodeType === 3 && n.textContent.trim()) {
          const r = document.createRange(); r.selectNodeContents(n);
          const b = r.getBoundingClientRect();
          if (b.width) atoms.push({ el, b, text: true });
        } else if (n.nodeType === 1 && css(n).display !== "none" && css(n).visibility !== "hidden") {
          const b = n.getBoundingClientRect();
          if (n.tagName === "svg" || (n.tagName === "I" && !n.childNodes.length)) { if (b.width) atoms.push({ el: n, b }); } else walk(n);
        }
      }
    };
    if (css(c).visibility !== "hidden" && c.getBoundingClientRect().width) walk(c);
    const name = (a) => (a.el.tagName === "svg" ? `${elementName(a.el.parentElement)} svg` : elementName(a.el));
    for (const a of atoms) {
      a.l = a.b.left; a.r = a.b.right;
      for (let e = a.el; e && e !== c.parentElement; e = e.parentElement) {
        if (e === a.el && !a.text) continue;
        if (e !== c && css(e).overflowX === "visible") continue;
        const b = e.getBoundingClientRect();
        if (a.b.left >= b.left - 1 && a.b.right <= b.right + 1) continue;
        if (a.text && ellipsis(a.el)) { a.l = Math.max(a.l, b.left); a.r = Math.min(a.r, b.right); continue; } // cut on purpose
        out.add(`cut ${name(a)}`);
        break;
      }
    }
    for (let i = 0; i < atoms.length; i++) for (let j = i + 1; j < atoms.length; j++) {
      const a = atoms[i], b = atoms[j];
      const x = Math.min(a.r, b.r) - Math.max(a.l, b.l), y = Math.min(a.b.bottom, b.b.bottom) - Math.max(a.b.top, b.b.top);
      if (x > 1 && y > Math.min(a.b.height, b.b.height) / 3) out.add(`overlap ${name(a)} + ${name(b)}`);
    }
  }
  if (view === "list") {
    const box = document.getElementById("rows").getBoundingClientRect(), dock = document.getElementById("dock").getBoundingClientRect();
    if (box.bottom > dock.top + 1) out.add("rows under the dock");
    if (dock.bottom > innerHeight + 1) out.add("dock below the screen");
  }
  if (document.scrollingElement.scrollWidth > innerWidth + 1) out.add("page scrolls sideways");
  return [...out].slice(0, 6);
}

/* ---------- collecting ---------- */

let on = false, wired = false, fromStart = false, issues = new Map(), rowsMs = 0, long = { n: 0, ms: 0 }, use = {}, activeMs = 0, visibleAt = 0;
let sends = 0, lastSent = 0;
const timers = {};
const checked = new Set();

function read() { try { return localStorage.getItem(KEY); } catch { return null; } }
export const available = () => DIAG_URL !== "";
/** "yes", "no" or null when the question has not been answered. */
export const consent = () => { const v = read(); return v === "yes" || v === "no" ? v : null; };
export function setConsent(yes) {
  try { localStorage.setItem(KEY, yes ? "yes" : "no"); } catch { /* storage blocked: holds until the app is closed */ }
  if (yes) start(); else stop();
}

function add(k, what, extra = {}) {
  if (!on) return;
  const key = `${k}|${what}`, old = issues.get(key);
  if (old) { old.n = Math.min(old.n + 1, 999); return; }
  if (issues.size < MAX_ISSUES) issues.set(key, { k, what, n: 1, ...extra });
}
/** An error in the app's own code. */
export function error(e, at = "") {
  const frames = ownFrames(e?.stack, location.origin);
  if (!frames.length && at) frames.push(at);
  if (frames.length) add("error", cleanMessage(e), { at: frames.join(" < ") });
}
/** A data source that failed: which one and how. Being offline is not a fault. */
export function sourceFailed(where, e) {
  if (navigator.onLine === false || e?.kind === "cooldown") return;
  if (e?.kind) add("source", `${where} ${e.kind}${e.status ? ` ${e.status}` : ""}`);
  else error(e, where);
}
/** The first time real temperatures are on screen. */
export function rowsShown() { if (on && !rowsMs) rowsMs = Math.round(performance.now()); }
export function opened(view) { if (on && VIEWS.includes(view)) use[view] = Math.min((use[view] || 0) + 1, 999); if (CHECK[view]) checkLayout(view); }
/** Once per view and screen size, after the slide-in and with the fonts in place. */
export function checkLayout(view) {
  if (!on) return;
  clearTimeout(timers[view]);
  timers[view] = setTimeout(async () => {
    try {
      await document.fonts?.ready;
      const key = `${view} ${innerWidth}x${innerHeight}`;
      if (!on || checked.has(key) || document.visibilityState !== "visible" || (window.visualViewport?.scale ?? 1) !== 1) return;
      const sheet = document.querySelector(".sheet.open")?.id || "";
      if (sheet !== { list: "", day: "sheet", records: "recSheet" }[view]) return; // closed again already
      checked.add(key);
      for (const p of layoutProblems(view)) add("layout", `${view}: ${p}`.slice(0, 100));
    } catch { /* diagnostics must never disturb the app */ }
  }, 900);
}

function wire() {
  if (wired) return;
  wired = true;
  addEventListener("error", (e) => {
    // a file the browser cannot parse has no stack: then the event itself says where
    const [at = ""] = ownFrames(`${e.filename}:${e.lineno}:${e.colno}`, location.origin);
    error(e.error || { name: "Error", message: e.message }, at);
  });
  addEventListener("unhandledrejection", (e) => error(e.reason));
  const rage = createRage();
  let down = null;
  addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; }, { capture: true, passive: true });
  addEventListener("pointerup", (e) => {
    if (!on || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el.closest("#prevDay, #nextDay, #ribbon, input")) return; // stepping day by day is meant to be tapped fast
    if (rage(e.clientX, e.clientY, performance.now())) add("rage", elementName(el), { act: el.closest("button, a, .row") ? 1 : 0 });
  }, { capture: true, passive: true });
  try {
    new PerformanceObserver((l) => { if (on) for (const t of l.getEntries()) if (t.duration >= SLOW_TASK_MS) { long.n++; long.ms = Math.max(long.ms, Math.round(t.duration)); } })
      .observe({ type: "longtask", buffered: fromStart });
  } catch { /* only Chromium measures this */ }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); else visibleAt = performance.now(); });
  addEventListener("pagehide", flush);
  addEventListener("storage", (e) => { if (e.key === KEY || e.key === null) { if (consent() !== "yes") stop(); } }); // turned off in another tab
}
function start() {
  if (on || !available()) return;
  on = true; visibleAt = performance.now();
  wire();
}
function stop() { on = false; fromStart = false; rowsMs = 0; issues = new Map(); use = {}; long = { n: 0, ms: 0 }; activeMs = 0; }

/** What is sent, and nothing else. */
export function report() {
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const theme = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  const min = activeMs / 60e3;
  return {
    v: 1, app: APP_VERSION, first: sends === 0 ? 1 : 0,
    ...describeDevice(navigator.userAgent, navigator.maxTouchPoints),
    w: innerWidth, h: Math.round(innerHeight / 10) * 10, dpr: Math.round((devicePixelRatio || 1) * 2) / 2,
    touch: navigator.maxTouchPoints > 0 ? 1 : 0, home: standalone ? 1 : 0, dark: theme === "dark" ? 1 : 0,
    rows: fromStart ? rowsMs : null, long: long.n, longest: long.ms, mins: min < 1 ? "0-1" : min < 5 ? "1-5" : min < 15 ? "5-15" : "15+",
    use, issues: [...issues.values()],
  };
}
function flush() {
  if (!on) return;
  if (consent() === "no") { stop(); return; }
  if (visibleAt) { activeMs += performance.now() - visibleAt; visibleAt = 0; }
  if (sends >= MAX_SENDS || (sends && !issues.size && Date.now() - lastSent < RESEND_MS)) return;
  const body = JSON.stringify(report());
  sends++; lastSent = Date.now();
  issues = new Map(); use = {}; long = { n: 0, ms: 0 }; activeMs = 0;
  try {
    // text/plain needs no preflight, which would not finish while the page closes. A lost report is not sent again.
    fetch(DIAG_URL, { method: "POST", mode: "cors", credentials: "omit", referrerPolicy: "no-referrer", keepalive: true, headers: { "content-type": "text/plain" }, body }).catch(() => {});
  } catch { /* never disturb the app */ }
}

if (typeof document !== "undefined" && consent() === "yes") { fromStart = available(); start(); }

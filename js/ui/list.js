// The day list: one continuous, vertically scrollable list of every day from START to the end of the
// forecast, with exactly ten rows in view. Scrolling is the fine adjustment (one row = one day, snapped);
// the top visible row is the anchor. Only the rows in view plus a buffer exist in the DOM, absolutely
// positioned inside a tall spacer, so tens of thousands of days scroll without jank.
import { COND, SPAN, dateStr, dayName, deg, dt, fmt, landmarkAt, MON, tempColor, hasData } from "../model.js";
import { h, icon } from "./dom.js";

export const BUFFER = 20;

export function renderRow(n, { today, getDay, symbol = (x) => x.cond }) {
  const x = getDay(n), d = dt(n), l = landmarkAt(n);
  const ok = hasData(x);
  const cond = ok ? symbol(x) : null;
  const measured = ok && !!x.stn;
  const cls = ["row", n === today ? "today" : n < today ? "past" : "", n < today && ok ? (measured ? "meas" : "model") : "", l ? "lm" : ""].filter(Boolean).join(" ");
  const pr = ok && x.pr !== null ? x.pr : null;
  // whole millimetres from 10 mm up: "123 mm" fits the column where "123,4 mm" would not
  const prc = pr === null ? "–" : pr < 0.1 ? "0 mm" : `${fmt(pr, pr >= 9.95 ? 0 : 1)} mm`;
  // a station's daily sum runs from 08 (07 in winter) to the next morning: say so to screen readers
  const prSpan = pr !== null && x.prKind === "daily" && Number.isInteger(x.prFrom) ? ` kl ${String(x.prFrom).padStart(2, "0")}–${String(x.prFrom).padStart(2, "0")}` : "";
  const pcls = pr === null || pr < 0.1 ? "pr" : cond === "snow" ? "pr snowy" : "pr wet";
  const bar = h("i");
  if (ok && x.tmin !== null && x.tmax !== null) bar.style.background = `linear-gradient(90deg,${tempColor(x.tmin)},${tempColor(x.tmax)})`;
  const src = n < today && ok ? (measured ? ", uppmätt vid väderstation" : ", modelldata") : "";
  const label = ok
    ? `${dateStr(n)}${l ? ", " + l.name : ""}, ${COND[cond] || "okänt väder"}, ${deg(x.tmax)} till ${deg(x.tmin)}, ${prc}${prSpan}${src}`
    : `${dateStr(n)}${l ? ", " + l.name : ""}, data saknas`;
  return h("button", { class: cls, dataset: { n: String(n) }, "aria-label": label, type: "button" },
    h("span", { class: "dd" }, h("b", null, dayName(n, today)), h("small", null, `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`)),
    icon(cond),
    h("span", { class: "tt" }, h("b", null, ok ? deg(x.tmax) : "–"), bar, h("span", null, ok ? deg(x.tmin) : "–")),
    h("span", { class: pcls }, prc),
    h("span", { class: "wd" }, ok && x.wind !== null ? `${fmt(x.wind)} m/s` : "–"),
  );
}

/**
 * scroller: the overflow-y element; inner: the tall spacer inside it.
 * range(): { start, end, today }; onScroll(n): the top visible day changed by the user.
 * symbol(day): the condition shown for a day (default: the source's daily code).
 */
export function createDayList({ scroller, inner, getDay, range, onScroll, symbol }) {
  let rowH = 40, raf = 0, prog = false, progTimer = 0;
  const rows = new Map(); // n -> element
  let lo = 0, hi = -1;

  function layout() {
    rowH = Math.max(24, scroller.clientHeight / SPAN);
    const { start, end } = range();
    scroller.style.setProperty("--row-h", rowH + "px");
    inner.style.height = (end - start + 1) * rowH + "px";
    for (const [n, el] of rows) el.style.top = (n - start) * rowH + "px";
    fill(true);
  }

  const topDay = () => { const { start } = range(); return start + Math.round(scroller.scrollTop / rowH); };

  /** Make the DOM hold exactly the rows in view plus a buffer. `all` re-renders every kept row. */
  function fill(all = false, top = scroller.scrollTop, keepOld = false) {
    const { start, end, today } = range();
    const first = start + Math.floor(top / rowH);
    const nlo = Math.max(start, first - BUFFER), nhi = Math.min(end, first + SPAN + BUFFER);
    if (!keepOld) for (const [n, el] of rows) if (n < nlo || n > nhi || all) { el.remove(); rows.delete(n); }
    const frag = document.createDocumentFragment();
    for (let n = nlo; n <= nhi; n++) {
      if (rows.has(n)) continue;
      const el = renderRow(n, { today, getDay, symbol });
      el.style.top = (n - start) * rowH + "px";
      rows.set(n, el);
      frag.append(el);
    }
    inner.append(frag);
    lo = nlo; hi = nhi;
  }

  /** Put day n at the top, instantly (no smooth scrolling). */
  function scrollTo(n) {
    const { start } = range();
    const target = (n - start) * rowH;
    if (Math.abs(scroller.scrollTop - target) < 1) return;
    prog = n;
    // rows at the target exist before the jump, so scroll snapping lands on them, not on the old ones
    fill(false, target, true);
    scroller.scrollTop = target;
    fill();
    clearTimeout(progTimer);
    progTimer = setTimeout(() => { prog = false; }, 100);
  }

  scroller.addEventListener("scroll", () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      fill();
      const n = topDay();
      if (prog !== false && n === prog) return;
      prog = false;
      onScroll(n);
    });
  }, { passive: true });

  return { layout, fill, scrollTo, topDay, refresh: () => fill(true), get rowH() { return rowH; }, get range() { return [lo, hi]; } };
}

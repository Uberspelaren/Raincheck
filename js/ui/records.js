// The records sheet ("Rekord"): a compact top list per category for the current place.
// Opened from the small trophy in the header; tapping an entry travels to that day.
import { dt, fmt, MON, WD, rel } from "../model.js";
import { CATS } from "../records.js";
import { $, h, replace } from "./dom.js";

const dayStr = (n) => { const d = dt(n); return `${WD[d.getUTCDay()].toLowerCase()} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
/** "51 år sedan", "3 månader sedan": short, the list has little room. */
export function ago(n, today) {
  const y = Math.floor((today - n) / 365.25);
  return y >= 1 ? `${y} år sedan` : rel(n, today).replace(/^För /, "").toLowerCase();
}
const value = (cat, v) => (cat.unit === "°" ? `${fmt(v, cat.digits)}°` : fmt(v, cat.digits));

/** One category: heading and up to five rows; a muted line when there is nothing (yet). */
export function renderCategory(cat, list, { today, busy }) {
  const items = (list || []).map((e, i) => h("li", null,
    h("button", { type: "button", class: "rrow", dataset: { n: String(e.n) },
      "aria-label": `${i + 1}: ${value(cat, e.v)}${cat.unit === "°" ? "" : " " + cat.unit}, ${dayStr(e.n)}, ${ago(e.n, today)}` },
      h("span", { class: "rk mono" }, String(i + 1)),
      h("b", { class: `rv mono ${cat.id}` }, value(cat, e.v)),
      h("span", { class: "rd" }, dayStr(e.n)),
      h("span", { class: "rr" }, ago(e.n, today)))));
  const empty = busy ? "Hämtar…" : cat.id === "xmas" ? "Ingen julafton med snö i datan." : cat.id === "depth" ? "Ingen snö i datan." : "Inga värden ännu.";
  return h("section", { class: "rcat" },
    h("h2", { class: "sub" }, cat.title, cat.unit === "°" ? null : h("small", null, cat.unit)),
    items.length ? h("ol", { class: "rlist" }, items) : h("p", { class: "note left" }, empty));
}

export function createRecordsPanel({ getPlace, getView, today, onOpen, onRetry, onPick }) {
  const sheet = $("recSheet");
  let lastFocus = null;
  function render() {
    if (!isOpen()) return;
    const v = getView(), place = getPlace();
    $("rh").textContent = `Rekord · ${place.name}`;
    $("recSub").textContent = (v && v.fromYear
      ? (!v.olderMissing
        ? `Dygnsvärden ${v.fromYear}–${v.toYear}, ERA5-modellen via Open-Meteo.`
        : `Än så länge ${v.fromYear}–${v.toYear} av 1940–${v.toYear}. ERA5-modellen via Open-Meteo.`)
      : "Dygnsvärden sedan 1940, ERA5-modellen via Open-Meteo.")
      + (v?.measured ? " Snödjup uppmätt vid SMHI:s stationer där det finns, som i dagvyn." : "");
    const st = $("recStatus"), text = v?.text || "";
    st.classList.toggle("empty", !text);
    st.classList.toggle("pending", !!v?.busy);
    $("recStatusText").textContent = text;
    $("recRetry").hidden = !(v && v.retry);
    // how much of 1940–now is in: visible until the lists are complete
    const prog = $("recProg");
    prog.hidden = !v || !v.olderMissing;
    if (!prog.hidden) prog.firstElementChild.style.width = `${Math.round((100 * v.chunksDone) / v.chunksAll)}%`;
    const t = today();
    replace($("recs"), CATS.map((c) => renderCategory(c, v?.lists?.[c.id], { today: t, busy: !v || v.busy })));
  }
  function open() {
    lastFocus = document.activeElement;
    sheet.classList.add("open");
    sheet.setAttribute("aria-hidden", "false");
    sheet.scrollTop = 0;
    render();
    onOpen();
    $("recBack").focus({ preventScroll: true });
  }
  function close({ restoreFocus = true } = {}) {
    sheet.classList.remove("open");
    sheet.setAttribute("aria-hidden", "true");
    if (restoreFocus) lastFocus?.focus?.({ preventScroll: true });
  }
  const isOpen = () => sheet.classList.contains("open");
  $("recBack").addEventListener("click", () => close());
  $("recRetry").addEventListener("click", () => onRetry());
  $("recs").addEventListener("click", (e) => {
    const b = e.target.closest(".rrow");
    if (!b) return;
    const n = +b.dataset.n;
    if (!Number.isInteger(n)) return;
    close({ restoreFocus: false });
    onPick(n);
  });
  return { open, close, render, isOpen };
}

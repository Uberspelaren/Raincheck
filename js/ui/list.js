// The ten day rows on the main screen.
import { COND, SPAN, dateStr, dayName, deg, dt, fmt, landmarkAt, MON, tempColor, hasData } from "../model.js";
import { h, icon, replace } from "./dom.js";

export function renderRows(el, { anchor, today, getDay }) {
  const rows = [];
  for (let i = 0; i < SPAN; i++) {
    const n = anchor + i, x = getDay(n), d = dt(n), l = landmarkAt(n);
    const ok = hasData(x);
    const cls = ["row", n === today ? "today" : n < today ? "past" : "", l ? "lm" : ""].filter(Boolean).join(" ");
    const pr = ok && x.pr !== null ? x.pr : null;
    const prc = pr === null ? "–" : pr < 0.1 ? "0 mm" : `${fmt(pr, 1)} mm`;
    const pcls = pr === null || pr < 0.1 ? "pr" : x.cond === "snow" ? "pr snowy" : "pr wet";
    const bar = h("i");
    if (ok && x.tmin !== null && x.tmax !== null) bar.style.background = `linear-gradient(90deg,${tempColor(x.tmin)},${tempColor(x.tmax)})`;
    const label = ok
      ? `${dateStr(n)}${l ? ", " + l.name : ""}, ${COND[x.cond] || "okänt väder"}, ${deg(x.tmax)} till ${deg(x.tmin)}, ${prc}`
      : `${dateStr(n)}${l ? ", " + l.name : ""}, data saknas`;
    rows.push(h("button", { class: cls, dataset: { n: String(n) }, "aria-label": label, type: "button" },
      h("span", { class: "dd" }, h("b", null, dayName(n, today)), h("small", null, `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`)),
      icon(ok ? x.cond : null),
      h("span", { class: "tt" }, h("b", null, ok ? deg(x.tmax) : "–"), bar, h("span", null, ok ? deg(x.tmin) : "–")),
      h("span", { class: pcls }, prc),
      h("span", { class: "wd" }, ok && x.wind !== null ? `${fmt(x.wind)} m/s` : "–"),
    ));
  }
  replace(el, rows);
}

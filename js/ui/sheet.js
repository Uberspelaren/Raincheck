// Day view: summary line, dense 24-hour table (like yr.no), and the insight cards.
import { COND, compass, dateStr, deg, fmt, hasData, insights, landmarkAt, rel } from "../model.js";
import { $, h, icon, replace } from "./dom.js";

const SRC = { om: "Open-Meteo", "om-archive": "Open-Meteo (ERA5-arkiv)", met: "MET Norway", snapshot: "sparad ögonblicksbild" };

export function renderDetail({ n, today, getDay, normals, currentHour, start, end }) {
  const d = getDay(n), isNow = n === today, isPast = n < today, l = landmarkAt(n), ok = hasData(d);
  $("dh").textContent = dateStr(n).replace(/^./, (c) => c.toUpperCase());
  const badge = isNow
    ? h("span", { class: "badge now" }, h("i"), "Idag")
    : isPast ? h("span", { class: "badge hist" }, h("i"), "Uppmätt" + (l ? " · " + l.name : ""))
      : h("span", { class: "badge fc" }, h("i"), "Prognos" + (l ? " · " + l.name : ""));
  replace($("dsum"),
    badge,
    h("span", null, ok ? COND[d.cond] || "–" : "Data saknas"),
    h("span", null, h("b", { class: "mono" }, ok ? deg(d.tmax) : "–"), " / ", ok ? deg(d.tmin) : "–"),
    h("span", null, h("b", { class: "mono" }, ok && d.pr !== null ? fmt(d.pr, 1) : "–"), " mm"),
    h("span", null, rel(n, today)));

  const now = isNow ? currentHour : -1;
  const rows = [];
  for (let hr = 0; hr < 24; hr++) {
    const x = d && d.hours ? d.hours[hr] : null;
    const t = x ? x.t : null;
    const p = x ? x.p : null;
    const tempCls = t === null ? "na" : Math.round(t) > 0 ? "tp" : "tm";
    const wind = [];
    if (x && x.w !== null) {
      wind.push(x.g !== null ? `${fmt(x.w)} (${fmt(x.g)})` : fmt(x.w));
      if (x.dir !== null) {
        // the arrow points where the wind blows to, like yr.no; the label says where it comes from
        const ar = h("span", { class: "ar", role: "img", "aria-label": `från ${compass(x.dir)}` }, "↑");
        ar.style.transform = `rotate(${Math.round(x.dir + 180)}deg)`;
        wind.push(ar);
      }
    } else wind.push("–");
    rows.push(h("tr", { class: hr === now ? "cur" : null },
      h("td", null, String(hr).padStart(2, "0")),
      h("td", null, icon(x ? x.cond : null)),
      h("td", { class: tempCls }, deg(t)),
      h("td", { class: "p" }, p === null ? (x ? "" : "–") : p < 0.05 ? "" : fmt(p, 1)),
      h("td", null, wind)));
  }
  replace($("htb"), rows);

  replace($("insights"), insights(n, getDay, normals).map((i) =>
    h("div", { class: "ins " + i.cls }, h("span", { class: "k" }, i.k), h("span", { class: "v" }, i.v), h("span", { class: "s" }, i.s))));
  $("srcNote").textContent = ok ? `Källa: ${SRC[d.src] || "okänd"}${d.src === "met" ? " (byar saknas)" : ""}` : "Ingen data för dagen ännu.";
  $("prevDay").disabled = n <= start;
  $("nextDay").disabled = n >= end;
}

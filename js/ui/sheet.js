// Day view: summary line, dense 24-hour table (like yr.no), and the insight cards.
import { COND, DAY_MS, compass, dateStr, daySymbol, dayNightCond, deg, fmt, hasData, insights, isDaylight, landmarkAt, localParts, rel } from "../model.js";
import { $, h, icon, replace } from "./dom.js";

const SRC = { om: "Open-Meteo", "om-archive": "Open-Meteo (ERA5-arkiv)", met: "MET Norway", snapshot: "sparad ögonblicksbild" };

const FIELD_SV = { tmax: "max", tmin: "min", mean: "medel", pr: "nederbörd", depth: "snödjup" };
const km = (x) => `${fmt(x, x < 10 ? 1 : 0)} km`;
const hh = (x) => String(x).padStart(2, "0");
/** SMHI's daily precipitation runs 06–06 UTC from day n: "08–08" in a Swedish summer, "07–07" in winter.
 *  `from` is the local start hour when the station layer already worked it out. */
export function dailyPrHours(n, tz, offset = 0, from = null) {
  const hr = Number.isInteger(from) ? from : localParts(n * DAY_MS + 6 * 36e5, tz, offset).hour;
  return `${hh(hr)}–${hh(hr)}`;
}

/** "Uppmätt vid A, 1,6 km" or "Uppmätt vid A, 1,6 km (max, min) och B, 18 km (nederbörd)". */
export function stationLine(stn, prLabel = FIELD_SV.pr) {
  const by = new Map();
  for (const [f, s] of Object.entries(stn || {})) {
    if (f === "hours" || !s || typeof s !== "object") continue;
    const k = s.name;
    if (!by.has(k)) by.set(k, { s, fields: [] });
    by.get(k).fields.push(f === "pr" ? prLabel : FIELD_SV[f] || f);
  }
  if (!by.size) return "";
  const parts = [...by.values()].map(({ s, fields }) => `${s.name}, ${km(s.km)}${by.size > 1 ? ` (${fields.join(", ")})` : ""}`);
  return "Uppmätt vid " + parts.join(" och ");
}

export function renderDetail({ n, today, getDay, normals, currentHour, start, end, obs = null, place = null, tz = null, offset = 0 }) {
  const d = getDay(n), isNow = n === today, isPast = n < today, l = landmarkAt(n), ok = hasData(d);
  const measured = isPast && ok && !!d.stn;
  $("dh").textContent = dateStr(n).replace(/^./, (c) => c.toUpperCase());
  const badge = isNow
    ? h("span", { class: "badge now" }, h("i"), "Idag")
    : isPast ? h("span", { class: "badge hist" }, h("i"), (measured ? "Uppmätt" : "Modell") + (l ? " · " + l.name : ""))
      : h("span", { class: "badge fc" }, h("i"), "Prognos" + (l ? " · " + l.name : ""));
  const nowObs = isNow && obs && obs.t !== null ? obs : null;
  replace($("dsum"),
    badge,
    h("span", null, ok ? COND[daySymbol(d, place, tz, offset)] || "–" : "Data saknas"),
    h("span", null, h("b", { class: "mono" }, ok ? deg(d.tmax) : "–"), " / ", ok ? deg(d.tmin) : "–"),
    h("span", null, h("b", { class: "mono" }, ok && d.pr !== null ? fmt(d.pr, 1) : "–"), " mm",
      // the station's daily sum does not cover this calendar day, so say which hours it does
      ok && d.pr !== null && d.prKind === "daily" ? h("span", { class: "prh", title: "Uppmätt dygnssumma, kl " + dailyPrHours(n, tz, offset, d.prFrom) }, " kl " + dailyPrHours(n, tz, offset, d.prFrom)) : null),
    isNow
      ? (nowObs
        ? h("span", { class: "obs", id: "obsLine" }, h("b", { class: "mono" }, deg(nowObs.t)), ` uppmätt nu vid ${nowObs.station.name}, ${km(nowObs.station.km)}`)
        : h("span", { id: "obsLine" }, "Prognos"))
      : h("span", null, rel(n, today)));

  const now = isNow ? currentHour : -1;
  const rows = [];
  for (let hr = 0; hr < 24; hr++) {
    let x = d && d.hours ? d.hours[hr] : null;
    // the current hour shows what the station measures right now
    if (hr === now && nowObs) {
      x = { ...(x || { p: null, cond: null }), t: nowObs.t, w: nowObs.w ?? x?.w ?? null, g: nowObs.g ?? (nowObs.w !== null ? null : x?.g ?? null), dir: nowObs.dir ?? x?.dir ?? null, measured: true };
    }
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
    rows.push(h("tr", { class: [hr === now ? "cur" : "", x && x.measured ? "meas" : "", x && x.pMeasured ? "measp" : ""].filter(Boolean).join(" ") || null, title: x && (x.measured || x.pMeasured) ? "Uppmätt" : null },
      h("td", null, String(hr).padStart(2, "0")),
      h("td", null, icon(x ? dayNightCond(x.cond, isDaylight(place, n, hr, tz, offset)) : null)),
      h("td", { class: tempCls }, deg(t)),
      h("td", { class: "p" }, p === null ? (x ? "" : "–") : p < 0.05 ? "" : fmt(p, 1)),
      h("td", null, wind)));
  }
  replace($("htb"), rows);

  replace($("insights"), insights(n, getDay, normals).map((i) =>
    h("div", { class: "ins " + i.cls }, h("span", { class: "k" }, i.k), h("span", { class: "v" }, i.v), h("span", { class: "s" }, i.s))));
  let note;
  if (!ok) note = "Ingen data för dagen ännu.";
  else if (measured) {
    const model = d.src === "smhi" ? null : SRC[d.src] || "Open-Meteo"; // "smhi": no model day behind the station values
    const hourly = [d.stn.hours ? `temperatur vid ${d.stn.hours.name}` : null, d.prKind === "hourly" ? `nederbörd vid ${d.stn.pr.name}` : null].filter(Boolean);
    const hrs = hourly.length
      ? `Timvärden: ${hourly.join(" och ")} uppmätt, ${model ? `övrigt modell (${model})` : "övrigt saknas"}.`
      : model ? `Timvärden: modell (${model}).` : "Timvärden saknas.";
    const prLabel = d.prKind === "daily" ? `nederbörd kl ${dailyPrHours(n, tz, offset, d.prFrom)} till nästa dag` : "nederbörd";
    note = `${stationLine(d.stn, prLabel)}. ${hrs}`;
  } else if (isPast) note = `Ingen station i närheten med data för dagen. Källa: modell, ${SRC[d.src] || "okänd"}.`;
  else note = `Källa: ${SRC[d.src] || "okänd"}${d.src === "met" ? " (byar saknas)" : ""}${nowObs ? `. Nu: SMHI ${nowObs.station.name}` : ""}`;
  $("srcNote").textContent = note;
  $("prevDay").disabled = n <= start;
  $("nextDay").disabled = n >= end;
}

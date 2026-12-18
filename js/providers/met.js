// MET Norway locationforecast 2.0 compact: the second forecast source.
// Times are UTC; they are turned into place-local days and hours here.
import { FetchError } from "../net.js";
import { cleanDay, dayCondFromHours, hasData, localParts, metCond, num, LIMITS } from "../model.js";

export const MET_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact";
const coord = (x) => Number(x).toFixed(4); // MET asks for at most 4 decimals

export function parseMet(json, timezone, fetchedAt, today) {
  const ts = json?.properties?.timeseries;
  if (!Array.isArray(ts) || !ts.length) throw new FetchError("invalid", "no timeseries");
  const days = new Map(); // iso -> { hours[24], pr }
  let coveredUntil = -Infinity;
  const list = ts.slice(0, 500).map((e) => ({ e, ms: Date.parse(e?.time) })).filter((x) => Number.isFinite(x.ms));
  for (let i = 0; i < list.length; i++) {
    const { e, ms } = list[i];
    const lp = localParts(ms, timezone);
    if (!Number.isFinite(lp.n)) continue;
    let day = days.get(lp.iso);
    if (!day) { day = { hours: new Array(24).fill(null), pr: null }; days.set(lp.iso, day); }
    const inst = e?.data?.instant?.details || {};
    const n1 = e?.data?.next_1_hours, n6 = e?.data?.next_6_hours;
    const p1 = num(n1?.details?.precipitation_amount, ...LIMITS.p);
    const p6 = num(n6?.details?.precipitation_amount, ...LIMITS.p);
    let p = null;
    if (p1 !== null) { p = p1; coveredUntil = ms + 3600e3; }
    else if (p6 !== null && ms >= coveredUntil) { p = p6; coveredUntil = ms + 6 * 3600e3; }
    if (p !== null) day.pr = (day.pr ?? 0) + p;
    // Beyond about 2.5 days MET only has a step every 6 hours. Such a step stands for the hours up to the
    // next one (at most 6), so the day view shows "07–13" with the 6-hour rain instead of five empty rows.
    const next = list[i + 1]?.ms;
    const span = p1 === null && n6 ? Math.max(1, Math.min(6, Number.isFinite(next) ? Math.round((next - ms) / 3600e3) : 6)) : 1;
    if (!day.hours[lp.hour]) {
      day.hours[lp.hour] = {
        t: inst.air_temperature, w: inst.wind_speed, g: inst.wind_speed_of_gust, dir: inst.wind_from_direction,
        p: span > 1 ? p6 : p1, cond: metCond(n1?.summary?.symbol_code ?? n6?.summary?.symbol_code),
        ...(span > 1 ? { span } : {}),
      };
    }
  }
  const out = [];
  for (const [iso, d] of days) {
    const hs = d.hours.filter(Boolean);
    const temps = hs.map((h) => num(h.t, ...LIMITS.t)).filter((x) => x !== null);
    const winds = hs.map((h) => num(h.w, ...LIMITS.w));
    let wi = -1;
    winds.forEach((w, i) => { if (w !== null && (wi < 0 || w > winds[wi])) wi = i; });
    const day = cleanDay({
      date: iso, tmax: temps.length ? Math.max(...temps) : null, tmin: temps.length ? Math.min(...temps) : null,
      pr: d.pr, snowf: null, depth: null, wind: wi >= 0 ? winds[wi] : null, gust: null,
      dir: wi >= 0 ? hs[wi].dir : null, cond: null, src: "met", fetchedAt, hours: d.hours,
    });
    if (!day) continue;
    day.cond = dayCondFromHours(day.hours);
    if (day.n >= today) out.push(day);
  }
  if (!out.some(hasData)) throw new FetchError("invalid", "no usable days");
  return out.sort((a, b) => a.n - b.n);
}

export async function forecast(net, place, today, now = Date.now()) {
  const json = await net.getJSON(`${MET_URL}?lat=${coord(place.lat)}&lon=${coord(place.lon)}`);
  const tz = place.timezone || (typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "UTC");
  return { days: parseMet(json, tz, now, today), timezone: tz, source: "met" };
}

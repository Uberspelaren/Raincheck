// Place: last place and favourites in localStorage, geolocation at the first open of the day, search via Open-Meteo geocoding.
import { cleanPlace, haversineKm, STOCKHOLM } from "../model.js";
import { $, h, replace } from "./dom.js";

const K = { place: "rc.place", favs: "rc.favs", pos: "rc.position", theme: "rc.theme" };
const MAX_FAVS = 8;

function read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function write(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage blocked */ } }

export const storedPlace = () => cleanPlace(read(K.place));
export const savePlace = (p) => write(K.place, p);
export function favourites() {
  const f = read(K.favs);
  return Array.isArray(f) ? f.map(cleanPlace).filter(Boolean).slice(0, MAX_FAVS) : [];
}
const saveFavs = (f) => write(K.favs, f.slice(0, MAX_FAVS));

/** Positions this close to an earlier one count as the same place, so its cached weather and records are reused
 *  (GPS never gives exactly the same numbers twice, and a place's id has only two decimals). */
export const SAME_PLACE_KM = 3;
const MAX_POSITIONS = 5;
const POSITION_NAME = "Min position";
function positions() {
  const l = read(K.pos)?.places;
  if (Array.isArray(l)) return l.map(cleanPlace).filter(Boolean).slice(0, MAX_POSITIONS);
  const p = storedPlace(); // a position saved before this list existed
  return p?.name === POSITION_NAME ? [p] : [];
}
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }; // the device's own date

/** The app starts each day on the current position: due until it is found or a place is picked that day. Never after a no. */
export function positionDue() { const s = read(K.pos); return s?.refused !== true && s?.day !== localDay(); }
/** Where the device was last found, or null. */
export const lastPosition = () => positions()[0] || null;
/** A place was picked by hand: keep it for the rest of the day. */
export function placePicked() { write(K.pos, { ...read(K.pos), day: localDay() }); }

/** Find the current position. Calls back with a place, or onFail when refused or unavailable. */
export function locate(onPlace, onFail = () => {}) {
  if (!("geolocation" in navigator)) { onFail(); return; }
  try {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const found = cleanPlace({ name: POSITION_NAME, region: "", lat: pos.coords.latitude, lon: pos.coords.longitude,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
        if (!found) { onFail(); return; }
        const known = positions();
        const near = known.map((p) => ({ p, km: haversineKm(p, found) })).filter((x) => x.km <= SAME_PLACE_KM).sort((x, y) => x.km - y.km)[0];
        const place = near ? near.p : found;
        write(K.pos, { day: localDay(), places: [place, ...known.filter((p) => p.id !== place.id)].slice(0, MAX_POSITIONS) });
        onPlace(place);
      },
      (e) => {
        if (e.code === 1) write(K.pos, { ...read(K.pos), refused: true }); // asked again only from "Min position"
        onFail();
      },
      { timeout: 10000, maximumAge: 30 * 60e3 },
    );
  } catch { onFail(); }
}

export function applyTheme(t = read(K.theme) || "auto") {
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  return t;
}

export function createPlacePanel({ getCurrent, onPick, search }) {
  const sheet = $("placeSheet"), input = $("search"), note = $("searchNote");
  let timer = 0, seq = 0;

  const item = (p, { onDelete } = {}) => {
    const cur = getCurrent();
    const li = h("li", null,
      h("button", { class: "pbtn" + (cur && cur.id === p.id ? " cur" : ""), type: "button" }, h("b", null, p.name), h("small", null, p.region || `${p.lat.toFixed(2)}, ${p.lon.toFixed(2)}`)));
    li.firstChild.addEventListener("click", () => { close(); onPick(p); });
    if (onDelete) {
      const del = h("button", { class: "del", type: "button", "aria-label": `Ta bort ${p.name} från favoriter` }, "×");
      del.addEventListener("click", () => onDelete(p));
      li.append(del);
    }
    return li;
  };
  function renderFavs() {
    const favs = favourites();
    replace($("favs"), favs.map((p) => item(p, { onDelete: (x) => { saveFavs(favourites().filter((f) => f.id !== x.id)); renderFavs(); } })));
    const cur = getCurrent();
    const isFav = cur && favs.some((f) => f.id === cur.id);
    $("favBtn").textContent = isFav ? "Sparad som favorit" : `Spara ${cur ? cur.name : ""} som favorit`;
    $("favBtn").disabled = !!isFav || favs.length >= MAX_FAVS;
    const theme = read(K.theme) || "auto";
    for (const b of $("themes").querySelectorAll("button")) {
      b.classList.toggle("on", b.dataset.theme === theme);
      b.setAttribute("aria-checked", String(b.dataset.theme === theme));
    }
  }
  async function runSearch() {
    const q = input.value.trim();
    const my = ++seq;
    if (q.length < 2) { replace($("results")); note.textContent = ""; return; }
    note.textContent = "Söker…";
    try {
      const res = await search(q);
      if (my !== seq) return;
      replace($("results"), res.map((p) => item(p)));
      note.textContent = res.length ? "" : "Hittade ingen ort med det namnet.";
    } catch {
      if (my !== seq) return;
      replace($("results"));
      note.textContent = "Sökningen fungerar inte just nu. Välj en favorit eller försök igen senare.";
    }
  }
  function open() {
    renderFavs();
    sheet.classList.add("open");
    sheet.setAttribute("aria-hidden", "false");
    setTimeout(() => input.focus({ preventScroll: true }), 50);
  }
  function close() {
    sheet.classList.remove("open");
    sheet.setAttribute("aria-hidden", "true");
    input.blur();
  }
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(runSearch, 300); });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { clearTimeout(timer); runSearch(); } if (e.key === "Escape") close(); });
  $("placeBack").addEventListener("click", close);
  $("favBtn").addEventListener("click", () => {
    const cur = getCurrent(); if (!cur) return;
    saveFavs([...favourites().filter((f) => f.id !== cur.id), cur]); renderFavs();
  });
  $("geoBtn").addEventListener("click", () => {
    note.textContent = "Hämtar position…";
    const failed = () => { if (note.textContent === "Hämtar position…") note.textContent = "Kunde inte hämta positionen."; };
    locate((p) => { note.textContent = ""; close(); onPick(p); }, failed);
    setTimeout(failed, 11000); // a permission question left open answers nothing
  });
  $("themes").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    write(K.theme, b.dataset.theme); applyTheme(b.dataset.theme); renderFavs();
  });
  return { open, close, isOpen: () => sheet.classList.contains("open") };
}

export { STOCKHOLM };

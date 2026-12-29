// Place: last place and favourites in localStorage, geolocation at the first open of the day, search via Open-Meteo geocoding.
import { cleanPlace, cleanText, haversineKm, STOCKHOLM } from "../model.js";
import { $, h, icon, replace } from "./dom.js";

const K = { place: "rc.place", favs: "rc.favs", pos: "rc.position", theme: "rc.theme" };
const MAX_FAVS = 8, MAX_LABEL = 30;

function read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function write(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage blocked */ } }

export const storedPlace = () => cleanPlace(read(K.place));
export const savePlace = (p) => write(K.place, p);
export function favourites() {
  const f = read(K.favs);
  return Array.isArray(f) ? f.map(cleanFav).filter(Boolean).slice(0, MAX_FAVS) : [];
}
/** A favourite is a place plus the user's own name for it ("Hemma"), or "" for none. */
function cleanFav(f) { const p = cleanPlace(f); return p && { ...p, label: cleanText(f.label, MAX_LABEL) }; }
const saveFavs = (f) => write(K.favs, f.slice(0, MAX_FAVS));

/** Positions this close to an earlier one count as the same place, so its cached weather and records are reused
 *  (GPS never gives exactly the same numbers twice, and a place's id has only two decimals). */
export const SAME_PLACE_KM = 3;
const MAX_POSITIONS = 5;
const POSITION_NAME = "Min position";
/** What to call a place on screen: { name, region }. The favourite's own name wins wherever the place came from, so
 *  the current position reads "Hemma" at home; the real name then moves to the small line. */
export function placeTitle(p) {
  const label = favourites().find((f) => f.id === p.id)?.label;
  if (!label) return { name: p.name, region: p.region };
  return { name: label, region: p.name === POSITION_NAME ? "" : [p.name, p.region].filter(Boolean).join(", ") };
}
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

export function createPlacePanel({ getCurrent, onPick, onFavsChange, search }) {
  const sheet = $("placeSheet"), input = $("search"), note = $("searchNote");
  let timer = 0, seq = 0;
  let editing = null; // id of the favourite whose name is being edited

  const coords = (p) => `${p.lat.toFixed(2)}, ${p.lon.toFixed(2)}`;
  const item = (p, { name, region } = p) => {
    const cur = getCurrent();
    const li = h("li", null,
      h("button", { class: "pbtn" + (cur && cur.id === p.id ? " cur" : ""), type: "button" }, h("b", null, name), h("small", null, region || coords(p))));
    li.firstChild.addEventListener("click", () => { close(); onPick(p); });
    return li;
  };
  function favItem(p) {
    if (p.id === editing) return nameForm(p);
    const title = placeTitle(p), li = item(p, title);
    const edit = h("button", { class: "del", type: "button", "aria-label": `Byt namn på ${title.name}`, title: "Byt namn" }, icon("pen"));
    edit.addEventListener("click", () => editName(p.id));
    const del = h("button", { class: "del", type: "button", "aria-label": `Ta bort ${title.name} från favoriter` }, "×");
    del.addEventListener("click", () => changeFavs(favourites().filter((f) => f.id !== p.id)));
    li.append(edit, del);
    return li;
  }
  /** The row while its name is edited: Enter or "Spara" saves, Escape or × leaves it as it was, empty gives the real name back. */
  function nameForm(p) {
    const field = h("input", { class: "search", id: "favName", type: "text", maxlength: MAX_LABEL, autocomplete: "off", spellcheck: "false",
      enterkeyhint: "done", placeholder: "T.ex. Hemma", "aria-label": `Nytt namn på ${placeTitle(p).name}` });
    field.value = p.label;
    const cancel = () => { editing = null; renderFavs(); };
    const save = () => {
      const label = cleanText(field.value, MAX_LABEL);
      editing = null;
      changeFavs(favourites().map((f) => (f.id === p.id ? { ...f, label } : f)));
    };
    field.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter") save();
      if (e.key === "Escape") cancel();
    });
    const ok = h("button", { class: "q", type: "button" }, "Spara");
    ok.addEventListener("click", save);
    const no = h("button", { class: "del", type: "button", "aria-label": "Avbryt namnbytet" }, "×");
    no.addEventListener("click", cancel);
    return h("li", null, field, ok, no);
  }
  function editName(id) {
    editing = id;
    renderFavs();
    $("favName")?.focus();
    $("favName")?.select();
  }
  function changeFavs(favs) { saveFavs(favs); renderFavs(); onFavsChange(); }
  function renderFavs() {
    const favs = favourites();
    replace($("favs"), favs.map(favItem));
    const cur = getCurrent();
    const isFav = cur && favs.some((f) => f.id === cur.id);
    $("favBtn").textContent = isFav ? "Sparad som favorit" : `Spara ${cur ? cur.name : ""} som favorit`;
    $("favBtn").disabled = !!isFav || favs.length >= MAX_FAVS;
  }
  function renderTheme() {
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
    editing = null;
    renderFavs(); renderTheme();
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
    changeFavs([...favourites().filter((f) => f.id !== cur.id), cur]);
    // "Min position" says nothing in a list of favourites: ask for a name at once (saved already, so it can be skipped)
    if (cur.name === POSITION_NAME && favourites().some((f) => f.id === cur.id)) editName(cur.id);
  });
  $("geoBtn").addEventListener("click", () => {
    note.textContent = "Hämtar position…";
    const failed = () => { if (note.textContent === "Hämtar position…") note.textContent = "Kunde inte hämta positionen."; };
    locate((p) => { note.textContent = ""; close(); onPick(p); }, failed);
    setTimeout(failed, 11000); // a permission question left open answers nothing
  });
  $("themes").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    write(K.theme, b.dataset.theme); applyTheme(b.dataset.theme); renderTheme();
  });
  return { open, close, isOpen: () => sheet.classList.contains("open") };
}

export { STOCKHOLM };

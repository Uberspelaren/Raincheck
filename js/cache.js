// Local cache. IndexedDB in the browser, an in-memory map in tests or when IndexedDB is unavailable.
// Interface: getDays(place, fromN, toN), putDays(place, days), getMeta(place, key), setMeta(place, key, value).
import { cleanDay, isoOf } from "./model.js";

export class MemoryCache {
  constructor() { this.days = new Map(); this.meta = new Map(); }
  async getDays(place, from, to) {
    const out = [];
    for (let n = from; n <= to; n++) { const d = this.days.get(`${place}|${n}`); if (d) out.push(structuredClone(d)); }
    return out;
  }
  async putDays(place, days) { for (const d of days) this.days.set(`${place}|${d.n}`, structuredClone(d)); }
  async getMeta(place, key) { const v = this.meta.get(`${place}|${key}`); return v === undefined ? null : structuredClone(v); }
  async setMeta(place, key, value) { this.meta.set(`${place}|${key}`, structuredClone(value)); }
}

const DB = "raincheck", VERSION = 1;

function req(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

export class IdbCache {
  constructor(db) { this.db = db; }
  static async open() {
    const r = indexedDB.open(DB, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("days")) db.createObjectStore("days", { keyPath: ["place", "date"] });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: ["place", "key"] });
    };
    const db = await req(r);
    db.onversionchange = () => db.close(); // let a newer tab upgrade the schema
    return new IdbCache(db);
  }
  store(name, mode = "readonly") { return this.db.transaction(name, mode).objectStore(name); }
  async getDays(place, from, to) {
    const rows = await req(this.store("days").getAll(IDBKeyRange.bound([place, isoOf(from)], [place, isoOf(to)])));
    return rows.map((r) => cleanDay(r.day)).filter(Boolean); // stored data is re-validated too
  }
  putDays(place, days) {
    if (!days.length) return Promise.resolve();
    return new Promise((res, rej) => {
      const tx = this.db.transaction("days", "readwrite");
      const s = tx.objectStore("days");
      for (const d of days) s.put({ place, date: d.date, day: d });
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  }
  async getMeta(place, key) {
    const r = await req(this.store("meta").get([place, key]));
    return r ? r.value : null;
  }
  setMeta(place, key, value) { return req(this.store("meta", "readwrite").put({ place, key, value })); }
}

/** IndexedDB when it works, memory otherwise (private mode, blocked storage). Never throws. */
export async function openCache() {
  try {
    if (typeof indexedDB === "undefined") throw new Error("no indexedDB");
    return await Promise.race([IdbCache.open(), new Promise((_, rej) => setTimeout(() => rej(new Error("idb timeout")), 3000))]);
  } catch {
    return new MemoryCache();
  }
}

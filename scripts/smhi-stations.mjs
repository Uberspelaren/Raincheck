#!/usr/bin/env node
// Builds data/smhi-stations.json: every SMHI station with a period of record for the parameters the app
// uses for past days. The app reads this small same-origin file instead of SMHI's parameter metadata
// (0.7–1.7 MB per parameter). The snapshot workflow runs it every time; it does nothing while the file is less
// than 20 h old, so the list is rebuilt about once a day whatever hour the runs start. On failure the old file
// stays and the script exits 0.
import { readFile, writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createNet } from "../js/net.js";
import { SMHI, HISTORY_PARAMS, readStationList } from "../js/providers/smhi.js";
import { cleanText, num, START_N } from "../js/model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UA = "raincheck-snapshot/1.0 (+https://github.com/Uberspelaren/raincheck)";
export const MAX_AGE_MS = 20 * 3600e3;
export const ACTIVE = 40000; // day number far in the future: "still reporting"
const dayOf = (ms) => Math.floor(ms / 864e5);

/** Merge SMHI parameter metadata documents ({ [p]: json }) into the station list document. */
export function buildStationList(metaByParam, now = Date.now()) {
  const byId = new Map();
  for (const p of HISTORY_PARAMS) {
    const doc = metaByParam[p];
    if (!doc || !Array.isArray(doc.station)) throw new Error(`parameter ${p}: no station list`);
    for (const s of doc.station) {
      const id = String(s?.key ?? s?.id ?? "");
      const from = num(s?.from, -1e13, 1e14), to = num(s?.to, -1e13, 1e14);
      const lat = num(s?.latitude, -90, 90), lon = num(s?.longitude, -180, 180);
      if (!/^\d{1,7}$/.test(id) || from === null || to === null || lat === null || lon === null) continue;
      if (dayOf(to) < START_N) continue; // nothing the app can show
      let e = byId.get(id);
      if (!e) { e = { id, name: cleanText(s.name, 60) || id, lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4, p: {} }; byId.set(id, e); }
      // a station still reporting gets an open end, so the file only changes when stations do
      const end = dayOf(to) >= dayOf(now) - 7 ? ACTIVE : dayOf(to);
      e.p[p] = [Math.max(START_N, dayOf(from)), end];
    }
  }
  const doc = { schema: 1, generatedAt: new Date(now).toISOString(), source: "SMHI metobs", stations: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)) };
  readStationList(doc); // throws if what we would commit is not usable
  return doc;
}

export async function run({ root = ROOT, net = createNet({ timeoutMs: 30000, headers: { "User-Agent": UA } }), now = Date.now(), log = console.log, force = false } = {}) {
  const file = path.join(root, "data", "smhi-stations.json");
  let old = null;
  try { old = JSON.parse(await readFile(file, "utf8")); } catch { /* none yet */ }
  if (!force && old && now - Date.parse(old.generatedAt) < MAX_AGE_MS) { log("smhi stations: fresh, skipped"); return "fresh"; }
  const meta = {};
  try {
    for (const p of HISTORY_PARAMS) meta[p] = await net.getJSON(`${SMHI}/parameter/${p}.json`);
    const doc = buildStationList(meta, now);
    // commit only real changes (the workflow runs this once a day)
    // stations unchanged: still rewrite, so generatedAt says it was checked and the next run within 20 h skips
    const same = old && JSON.stringify({ ...old, generatedAt: 0 }) === JSON.stringify({ ...doc, generatedAt: 0 });
    await writeFile(file + ".tmp", JSON.stringify(doc) + "\n");
    await rename(file + ".tmp", file);
    log(same ? "smhi stations: unchanged, timestamp refreshed" : `smhi stations: wrote ${doc.stations.length}`);
    return same ? "refreshed" : "written";
  } catch (e) {
    log(`smhi stations: kept the previous file (${e.kind || ""} ${e.message})`);
    return "kept";
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run({ force: process.argv.includes("--force") }).catch((e) => console.log(`::warning::station list failed: ${e.message}`)).finally(() => process.exit(0));
}

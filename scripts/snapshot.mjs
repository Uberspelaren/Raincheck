#!/usr/bin/env node
// Scheduled snapshot (see .github/workflows/snapshot.yml).
// For each place in places.json: forecast (Open-Meteo, else MET Norway) plus recent history,
// validated, written to data/snapshots/<slug>.json. A failing source keeps the previous file.
// Always exits 0 on source trouble: the deploy must never break because an API is down.
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createNet } from "../js/net.js";
import * as om from "../js/providers/openmeteo.js";
import * as met from "../js/providers/met.js";
import { cleanPlace, hasData, mergeDay, readSnapshot, SLUG_RE, todayIn, cleanNormals } from "../js/model.js";

export const HISTORY_DAYS = 396; // ~13 months
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UA = "raincheck-snapshot/1.0 (+https://github.com/Uberspelaren/raincheck)";

const r1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
function serialDay(d, withHours) {
  const o = { date: d.date, tmax: r1(d.tmax), tmin: r1(d.tmin), mean: r1(d.mean), pr: r1(d.pr), snowf: r1(d.snowf), depth: r1(d.depth),
    wind: r1(d.wind), gust: r1(d.gust), dir: d.dir === null ? null : Math.round(d.dir), cond: d.cond, src: d.src };
  if (withHours && d.hours) o.hours = d.hours.map((h) => (h ? { t: r1(h.t), p: r1(h.p), w: r1(h.w), g: r1(h.g), dir: h.dir === null ? null : Math.round(h.dir), cond: h.cond } : null));
  return o;
}
const comparable = (doc) => JSON.stringify({ ...doc, generatedAt: undefined });

/** Build a snapshot document, or return { doc: null, reason } when no forecast source answers. */
export async function buildSnapshot({ place, old, net, now = Date.now(), log = () => {} }) {
  const today = todayIn(now, place.timezone);
  const from = today - HISTORY_DAYS, to = today + 10;
  const days = new Map();
  if (old) for (const d of old.days) if (d.n >= from) days.set(d.n, d);
  const merge = (list) => { for (const d of list) if (d.n >= from && d.n <= to) days.set(d.n, mergeDay(days.get(d.n), d, today)); };

  let source = null;
  try { merge((await om.forecast(net, place, now)).days); source = "open-meteo"; }
  catch (e) {
    log(`open-meteo forecast failed: ${e.kind || e.message}`);
    try { merge((await met.forecast(net, place, today, now)).days); source = "met-norway"; }
    catch (e2) { log(`met forecast failed: ${e2.kind || e2.message}`); }
  }
  if (!source) return { doc: null, reason: "no forecast source answered" };

  // history older than the forecast's 92 past days: only what the old file lacks
  const lastArchive = today - om.ARCHIVE_LAG_DAYS;
  let lo = null, hi = null;
  for (let n = from; n <= lastArchive; n++) if (!hasData(days.get(n))) { lo ??= n; hi = n; }
  if (lo !== null) {
    try { merge((await om.archiveDaily(net, place, lo, hi, now)).days); }
    catch (e) { log(`archive failed, keeping old history: ${e.kind || e.message}`); }
  }

  let normals = old?.normals || null;
  if (!normals) {
    try { normals = cleanNormals(await om.normals30(net, place, today)); }
    catch (e) { log(`normals failed: ${e.kind || e.message}`); }
  }

  const list = [...days.values()].filter((d) => d.n >= from && d.n <= to && hasData(d)).sort((a, b) => a.n - b.n);
  const future = list.filter((d) => d.n >= today).length;
  if (future < 5) return { doc: null, reason: `only ${future} forecast days` };
  const doc = {
    schema: 1,
    generatedAt: new Date(now).toISOString(),
    source,
    place: { slug: place.slug, name: place.name, lat: place.lat, lon: place.lon, timezone: place.timezone },
    days: list.map((d) => serialDay(d, d.n >= today)),
    ...(normals ? { normals } : {}),
  };
  readSnapshot(doc); // throws if what we would commit is not valid
  return { doc };
}

export async function readPlaces(root = ROOT) {
  const raw = JSON.parse(await readFile(path.join(root, "places.json"), "utf8"));
  if (!Array.isArray(raw)) throw new Error("places.json must be an array");
  return raw.slice(0, 20).map((p) => {
    const c = cleanPlace(p);
    if (!c || !SLUG_RE.test(p.slug || "") || !c.timezone) throw new Error(`bad place in places.json: ${JSON.stringify(p).slice(0, 80)}`);
    return { ...c, slug: p.slug };
  });
}

export async function run({ root = ROOT, net = createNet({ timeoutMs: 20000, headers: { "User-Agent": UA } }), now = Date.now(), log = console.log } = {}) {
  const places = await readPlaces(root);
  const dir = path.join(root, "data", "snapshots");
  await mkdir(dir, { recursive: true });
  const results = {};
  for (const place of places) {
    const file = path.join(dir, `${place.slug}.json`);
    let oldRaw = null, old = null;
    try { oldRaw = JSON.parse(await readFile(file, "utf8")); old = readSnapshot(oldRaw); }
    catch { if (oldRaw) log(`${place.slug}: previous snapshot invalid, rebuilding`); }
    let res;
    try { res = await buildSnapshot({ place, old, net, now, log: (m) => log(`${place.slug}: ${m}`) }); }
    catch (e) { res = { doc: null, reason: `build failed: ${e.message}` }; }
    if (!res.doc) { log(`${place.slug}: kept previous snapshot (${res.reason})`); results[place.slug] = "kept"; continue; }
    if (oldRaw && comparable(oldRaw) === comparable(res.doc)) { log(`${place.slug}: unchanged`); results[place.slug] = "unchanged"; continue; }
    const tmp = file + ".tmp";
    await writeFile(tmp, JSON.stringify(res.doc) + "\n");
    await rename(tmp, file);
    log(`${place.slug}: wrote ${res.doc.days.length} days from ${res.doc.source}`);
    results[place.slug] = "written";
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((e) => {
    // A broken places.json is a real error; report it but do not fail the scheduled job.
    console.log(`::warning::snapshot job failed: ${e.message}`);
  }).finally(() => process.exit(0));
}

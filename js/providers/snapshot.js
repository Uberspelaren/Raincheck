// The snapshot published with the site by .github/workflows/snapshot.yml.
// Same origin, so it also works when every weather API is down.
import { FetchError } from "../net.js";
import { cleanPlace, haversineKm, readSnapshot, SLUG_RE } from "../model.js";

export const MATCH_KM = 25;

export function nearestSnapshotPlace(list, place) {
  if (!Array.isArray(list) || !place) return null;
  let best = null, bestKm = Infinity;
  for (const raw of list.slice(0, 200)) {
    const p = cleanPlace(raw);
    if (!p || !SLUG_RE.test(raw?.slug || "")) continue;
    const km = haversineKm(p, place);
    if (km < bestKm) { best = { ...p, slug: raw.slug }; bestKm = km; }
  }
  return bestKm <= MATCH_KM ? best : null;
}

/** Load and validate the snapshot for the place, if the site publishes one near it. */
export async function loadSnapshot(net, place, base = "./") {
  const list = await net.getJSON(`${base}places.json`);
  const match = nearestSnapshotPlace(list, place);
  if (!match) throw new FetchError("http", "no snapshot for this place", 404);
  const doc = await net.getJSON(`${base}data/snapshots/${match.slug}.json`);
  try { return readSnapshot(doc); } catch (e) { throw new FetchError("invalid", e.message); }
}

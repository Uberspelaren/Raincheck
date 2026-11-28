// scripts/snapshot.mjs: builds a valid document, keeps the old file when sources fail, and only writes on change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, mkdir, copyFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildSnapshot, run, readPlaces } from "../scripts/snapshot.mjs";
import { createNet } from "../js/net.js";
import { readSnapshot, dayNum } from "../js/model.js";
import { mockFetch, FIXTURE_NOW, FIX } from "./helpers/fixtures.mjs";
import { ROOT } from "./helpers/serve.mjs";

const net = (mode = null, calls = []) => createNet({ fetchImpl: mockFetch(mode, calls), timeoutMs: 30, retryDelayMs: 1 });
const TODAY = dayNum("2026-11-28");

async function tmpRepo(withOld = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rc-snap-"));
  await copyFile(path.join(ROOT, "places.json"), path.join(dir, "places.json"));
  await mkdir(path.join(dir, "data", "snapshots"), { recursive: true });
  if (withOld) await copyFile(path.join(FIX, "snapshot-stockholm.json"), path.join(dir, "data", "snapshots", "stockholm.json"));
  return dir;
}

test("builds a valid snapshot: history daily, next 10 days hourly, normals", async () => {
  const [place] = await readPlaces(ROOT);
  const { doc } = await buildSnapshot({ place, old: null, net: net(), now: FIXTURE_NOW });
  const s = readSnapshot(doc);
  assert.equal(doc.source, "open-meteo");
  assert.equal(s.days.at(-1).n, TODAY + 10);
  assert.ok(s.days.filter((d) => d.n >= TODAY).every((d) => d.hours), "forecast days carry hours");
  assert.ok(s.days.filter((d) => d.n < TODAY).every((d) => !d.hours), "history is daily only");
  assert.ok(s.days.some((d) => d.date === "2025-12-24"), "history from the archive");
  assert.ok(s.normals);
});

test("Open-Meteo down: MET Norway forecast, old history kept", async () => {
  const [place] = await readPlaces(ROOT);
  const old = readSnapshot(JSON.parse(await readFile(path.join(FIX, "snapshot-stockholm.json"), "utf8")));
  const { doc } = await buildSnapshot({ place, old, net: net((u) => (u.includes("open-meteo") ? "429" : null)), now: FIXTURE_NOW + 3 * 3600e3 });
  assert.equal(doc.source, "met-norway");
  assert.ok(doc.days.some((d) => d.date === "2025-12-24"));
});

for (const mode of ["500", "429", "timeout", "invalid", "network"]) {
  test(`every source ${mode}: the previous file is kept untouched`, async () => {
    const dir = await tmpRepo();
    const before = await readFile(path.join(dir, "data/snapshots/stockholm.json"), "utf8");
    const res = await run({ root: dir, net: net(mode), now: FIXTURE_NOW + 3 * 3600e3, log: () => {} });
    assert.deepEqual(res, { stockholm: "kept" });
    assert.equal(await readFile(path.join(dir, "data/snapshots/stockholm.json"), "utf8"), before);
  });
}

test("writes when changed, not when only the timestamp would change", async () => {
  const dir = await tmpRepo(false);
  assert.deepEqual(await run({ root: dir, net: net(), now: FIXTURE_NOW, log: () => {} }), { stockholm: "written" });
  assert.deepEqual(await run({ root: dir, net: net(), now: FIXTURE_NOW + 60e3, log: () => {} }), { stockholm: "unchanged" });
});

test("an invalid previous file is rebuilt, a bad places.json is refused", async () => {
  const dir = await tmpRepo(false);
  await writeFile(path.join(dir, "data/snapshots/stockholm.json"), '{"schema":1,"days":"<script>"}');
  assert.deepEqual(await run({ root: dir, net: net(), now: FIXTURE_NOW, log: () => {} }), { stockholm: "written" });
  readSnapshot(JSON.parse(await readFile(path.join(dir, "data/snapshots/stockholm.json"), "utf8")));
  await writeFile(path.join(dir, "places.json"), '[{"slug":"../../etc","name":"x","lat":1,"lon":1,"timezone":"UTC"}]');
  await assert.rejects(run({ root: dir, net: net(), now: FIXTURE_NOW, log: () => {} }), /bad place/);
});

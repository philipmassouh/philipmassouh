// HRRR -> Zarr pipeline, as a long-running Node service (hrrr-pipeline.service
// on the VPS). No npm dependencies: Node 18+ has fetch and CompressionStream.
//
// Every tick it finds the newest runs on NOAA, works out which (hour, field,
// level) jobs have no output on disk yet, and converts them a few at a time.
// Work is derived from what's on disk, so a restart or crash loses nothing.
// Caddy serves HRRR_DATA as static files (with range requests) to the viewer.
//
//   node pipeline/main.js                         run forever
//   node pipeline/main.js once                    one tick, finish its jobs, exit
//   node pipeline/main.js ingest <run> [a-b] [f]  (re)convert hours a-b of fields f, exit
//
// Settings come from the environment; see CONFIG below.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FIELDS, FIELD_BY_ID, maxFhr, runId, parseRunId } from "../shared/fields.js";
import { BUCKET, gribPath, fetchIdx, loadField, gridBounds, proj4String } from "./hrrr.js";
import { northUp, buildPyramid, levelShapes, encodeShard, rootGroupJson, groupJson, arrayJson } from "./zarr.js";

const e = process.env;
export const CONFIG = {
  data: path.resolve(e.HRRR_DATA ?? fileURLToPath(new URL("../data", import.meta.url))),
  trackRuns: +(e.HRRR_TRACK_RUNS ?? 2), // newest runs to keep converting
  keepRuns: +(e.HRRR_KEEP_RUNS ?? 6), // runs to keep on disk at all
  maxGB: +(e.HRRR_MAX_GB ?? 0), // also drop oldest runs past this size; 0 = no cap
  concurrency: +(e.HRRR_CONCURRENCY ?? 2), // jobs at once; each is ~0.6 s of CPU
  tickSeconds: +(e.HRRR_TICK_SECONDS ?? 120),
  fields: e.HRRR_FIELDS ? e.HRRR_FIELDS.split(",") : FIELDS.map((f) => f.id),
};

const pad2 = (n) => String(n).padStart(2, "0");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- files ----------

const abs = (key) => path.join(CONFIG.data, key);

// Write to a temp name and rename, so Caddy never serves half a file.
async function writeFile(key, data) {
  const p = abs(key);
  await fs.mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, p);
}
const writeJson = (key, obj) => writeFile(key, JSON.stringify(obj));
async function readJson(key) {
  try { return JSON.parse(await fs.readFile(abs(key), "utf8")); }
  catch (err) { if (err.code === "ENOENT") return null; throw err; }
}
const exists = (key) => fs.access(abs(key)).then(() => true, () => false);
async function listDir(key) {
  try { return await fs.readdir(abs(key)); }
  catch (err) { if (err.code === "ENOENT") return []; throw err; }
}

// ---------- jobs ----------

// One job per surface field, one per (field, level) for upper-air fields.
function jobsFor(id, fhr, fieldIds) {
  const jobs = [];
  for (const fid of fieldIds) {
    const f = FIELD_BY_ID[fid];
    if (!f) continue;
    if (f.levels) for (const level of f.levels) jobs.push({ run: id, fhr, field: fid, level });
    else jobs.push({ run: id, fhr, field: fid });
  }
  return jobs;
}
const jobName = (j) => `${j.run} F${pad2(j.fhr)} ${j.field}${j.level ? ` ${j.level}mb` : ""}`;
const statsKey = (j) => `runs/${j.run}/_stats/${j.field}/${pad2(j.fhr)}${j.level ? `-${j.level}` : ""}.json`;

// Metadata is written by whichever job gets there first. The content is
// identical, so two jobs racing is harmless.
async function ensureMetadata(id, run, grid, field, shapes) {
  const nLead = maxFhr(run.hour) + 1;
  const writes = [];
  if (!(await exists(`runs/${id}/zarr.json`))) {
    const { bounds, dx, dy } = gridBounds(grid);
    writes.push(writeJson(`runs/${id}/zarr.json`,
      rootGroupJson({ shapes, bounds, dx, dy, proj4: proj4String(grid), run: id, nLead })));
    shapes.forEach((_, L) => writes.push(writeJson(`runs/${id}/${L}/zarr.json`, groupJson())));
  }
  if (!(await exists(`runs/${id}/0/${field.id}/zarr.json`))) {
    shapes.forEach((shape, L) => writes.push(
      writeJson(`runs/${id}/${L}/${field.id}/zarr.json`, arrayJson({ shape, nLead, field }))));
  }
  await Promise.all(writes);
  return writes.length;
}

export async function convert(job) {
  const { run: id, fhr, field: fieldId, level } = job;
  const field = FIELD_BY_ID[fieldId];
  if (!field) throw new Error(`unknown field ${fieldId}`);
  const li = field.levels ? field.levels.indexOf(level) : -1;
  if (field.levels && li < 0) throw new Error(`${fieldId} needs a level, one of ${field.levels}`);
  const run = parseRunId(id);
  const t0 = Date.now();
  const idx = await fetchIdx(run, fhr, field.file);
  if (!idx) throw new Error(`F${pad2(fhr)} ${field.file} not published`);
  const loaded = await loadField(run, fhr, field, idx, field.levels ? level : undefined);
  const t1 = Date.now();
  if (!loaded) {
    // e.g. past-hour precip doesn't exist at F00. Record it so the job is done.
    const stats = { fhr, field: fieldId, level, missing: true };
    await writeJson(statsKey(job), stats);
    return stats;
  }
  const { grid, gribBytes } = loaded;
  const shapes = levelShapes(grid.nx, grid.ny);
  const metaWrites = await ensureMetadata(id, run, grid, field, shapes);

  const pyramid = buildPyramid(northUp(loaded.data, grid.nx, grid.ny), grid.nx, grid.ny, field.reduce);
  const t2 = Date.now();
  const shards = await Promise.all(pyramid.map((l) => encodeShard(l, field.keepbits)));
  const t3 = Date.now();
  await Promise.all(shards.map((bytes, L) =>
    writeFile(`runs/${id}/${L}/${fieldId}/c/${fhr}/${field.levels ? `${li}/` : ""}0/0`, bytes)));
  const t4 = Date.now();

  const stats = {
    fhr, field: fieldId, level, gribBytes,
    shardBytes: shards.map((s) => s.length),
    writes: shards.length + metaWrites + 1,
    ms: { fetchDecode: t1 - t0, pyramid: t2 - t1, encode: t3 - t2, write: t4 - t3, total: t4 - t0 },
  };
  // Written last: its existence is what marks the job done.
  await writeJson(statsKey(job), stats);
  return stats;
}

// ---------- queue ----------

const queue = [];
const queued = new Set(); // stats keys waiting or running
const failures = new Map(); // stats key -> { n, until }
let running = 0;
let idleWaiters = [];

function enqueue(job) {
  const k = statsKey(job);
  if (queued.has(k)) return false;
  const f = failures.get(k);
  if (f && f.until > Date.now()) return false;
  queued.add(k);
  queue.push(job);
  return true;
}

// Newest run first, then forecast hour order, so the latest run fills in
// the way you'd play it.
const sortQueue = () => queue.sort((a, b) => b.run.localeCompare(a.run) || a.fhr - b.fhr);

function pump() {
  while (running < CONFIG.concurrency && queue.length) {
    const job = queue.shift();
    running++;
    runJob(job).finally(() => {
      running--;
      queued.delete(statsKey(job));
      pump();
      if (!running && !queue.length) { idleWaiters.forEach((r) => r()); idleWaiters = []; }
    });
  }
}
const drained = () => (!running && !queue.length ? Promise.resolve() : new Promise((r) => idleWaiters.push(r)));

async function runJob(job) {
  const k = statsKey(job);
  try {
    const s = await convert(job);
    failures.delete(k);
    noteStats(job.run, k, s);
    log("converted", jobName(job), s.missing ? "(not in this hour)" : `${s.ms.total}ms ${s.shardBytes.reduce((a, b) => a + b, 0)}B`);
  } catch (err) {
    const n = (failures.get(k)?.n ?? 0) + 1;
    // Back off: 1, 2, 4, 8 min, then an hour.
    const wait = n > 4 ? 3600e3 : 60e3 * 2 ** (n - 1);
    failures.set(k, { n, until: Date.now() + wait });
    log("failed", jobName(job), `(try ${n}, next in ${wait / 60e3} min):`, err.message);
  }
  scheduleIndex();
}

// ---------- finding work ----------

async function published(run, fhr) {
  const heads = await Promise.all(["sfc", "prs"].map((file) =>
    fetch(`${BUCKET}/${gribPath(run, fhr, file)}.idx`, { method: "HEAD" })));
  return heads.every((r) => r.ok);
}

// Newest runs whose F00 surface file exists, newest first.
async function findRuns(count, now = new Date()) {
  const runs = [];
  for (let back = 0; back < 30 && runs.length < count; back++) {
    const t = new Date(now.getTime() - back * 3600e3);
    const run = {
      date: `${t.getUTCFullYear()}${pad2(t.getUTCMonth() + 1)}${pad2(t.getUTCDate())}`,
      hour: t.getUTCHours(),
    };
    if (await published(run, 0)) runs.push(run);
  }
  return runs;
}

// Hours NOAA has posted, per run. NOAA posts in order, so this only grows.
const postedThrough = new Map(); // run id -> next hour to check

async function discover(run) {
  const id = runId(run);
  const last = maxFhr(run.hour);
  let next = postedThrough.get(id) ?? 0;
  while (next <= last && (await published(run, next))) next++;
  postedThrough.set(id, next);
  let added = 0;
  for (let fhr = 0; fhr < next; fhr++) {
    for (const job of jobsFor(id, fhr, CONFIG.fields)) {
      if (!queued.has(statsKey(job)) && !(await exists(statsKey(job))) && enqueue(job)) added++;
    }
  }
  return { run: id, posted: next, of: last + 1, added };
}

let ticking = false;
export async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const runs = await findRuns(CONFIG.trackRuns);
    const found = [];
    for (const run of runs) found.push(await discover(run));
    sortQueue();
    pump();
    const pruned = await prune(runs.map(runId));
    await writeIndex();
    log("tick", found.map((f) => `${f.run}: ${f.posted}/${f.of} hours posted, +${f.added} jobs`).join("; "),
      `| queue ${queue.length}, running ${running}`, pruned.length ? `| pruned ${pruned.join(" ")}` : "");
  } catch (err) {
    log("tick failed:", err.message);
  } finally {
    ticking = false;
  }
}

// ---------- status and runs.json ----------

// Every job's stats record, per run, kept in memory after the first read.
const statsByRun = new Map(); // run id -> Map(stats key -> stats)

async function loadStats(id) {
  if (statsByRun.has(id)) return statsByRun.get(id);
  const m = new Map();
  for (const field of await listDir(`runs/${id}/_stats`)) {
    for (const f of await listDir(`runs/${id}/_stats/${field}`)) {
      if (!f.endsWith(".json")) continue;
      const k = `runs/${id}/_stats/${field}/${f}`;
      const s = await readJson(k).catch(() => null);
      if (s) m.set(k, s);
    }
  }
  statsByRun.set(id, m);
  return m;
}
function noteStats(id, k, s) { statsByRun.get(id)?.set(k, s); }

async function listRunIds() {
  return (await listDir("runs")).filter((d) => /^\d{10}$/.test(d)).sort().reverse();
}

function runStatus(id, stats) {
  const all = [...stats.values()];
  const done = all.filter((s) => !s.missing);
  const sum = (f) => done.reduce((a, s) => a + f(s), 0);
  return {
    run: id,
    leadTimes: maxFhr(parseRunId(id).hour) + 1,
    postedHours: postedThrough.get(id) ?? null,
    jobsDone: all.length,
    totals: {
      gribMB: +(sum((s) => s.gribBytes) / 1e6).toFixed(1),
      zarrMB: +(sum((s) => s.shardBytes.reduce((a, b) => a + b, 0)) / 1e6).toFixed(1),
      files: sum((s) => s.writes),
      avgJobMs: done.length ? Math.round(sum((s) => s.ms.total) / done.length) : null,
    },
    perField: Object.fromEntries(FIELDS.map((f) => {
      const fs_ = done.filter((s) => s.field === f.id);
      if (!fs_.length) return [f.id, null];
      const avg = (g) => Math.round(fs_.reduce((a, s) => a + g(s), 0) / fs_.length);
      return [f.id, {
        hours: new Set(fs_.map((s) => s.fhr)).size,
        jobs: fs_.length,
        avgGribKB: avg((s) => s.gribBytes / 1e3),
        avgZarrKB: avg((s) => s.shardBytes.reduce((a, b) => a + b, 0) / 1e3),
        avgLevelKB: fs_[0].shardBytes.map((_, L) => avg((s) => s.shardBytes[L] / 1e3)),
        avgMs: { fetchDecode: avg((s) => s.ms.fetchDecode), pyramid: avg((s) => s.ms.pyramid),
          encode: avg((s) => s.ms.encode), write: avg((s) => s.ms.write) },
      }];
    })),
  };
}

const runBytes = (stats) => [...stats.values()].reduce((a, s) => a + (s.shardBytes?.reduce((x, y) => x + y, 0) ?? 0), 0);

// runs.json is what the viewer polls: which runs exist and which hours have
// data. Each run also gets a _status.json for the viewer's Pipeline panel.
export async function writeIndex() {
  const runs = [];
  for (const id of await listRunIds()) {
    const meta = await readJson(`runs/${id}/zarr.json`);
    if (!meta) continue;
    const stats = await loadStats(id);
    const hours = new Set([...stats.values()].map((s) => s.fhr));
    runs.push({ run: id, leadTimes: meta.attributes["hrrr:lead_times"],
      hoursWithData: [...hours].sort((a, b) => a - b), proj4: meta.attributes["hrrr:proj4"] });
    await writeJson(`runs/${id}/_status.json`, runStatus(id, stats));
  }
  await writeJson("runs.json", {
    updated: new Date().toISOString(),
    runs,
    fields: FIELDS.map(({ id, label, units, levels }) => ({ id, label, units, levels })),
  });
}

// After jobs finish, refresh the index at most every 20 s.
let indexTimer = null;
function scheduleIndex() {
  if (indexTimer) return;
  indexTimer = setTimeout(() => { indexTimer = null; writeIndex().catch((err) => log("index failed:", err.message)); }, 20e3);
}

// Keep the newest keepRuns runs, then drop the oldest until under maxGB.
// Runs still being tracked are never dropped.
async function prune(tracked) {
  const ids = await listRunIds();
  const drop = new Set(ids.slice(CONFIG.keepRuns));
  if (CONFIG.maxGB > 0) {
    let total = 0;
    const sizes = [];
    for (const id of ids) {
      if (drop.has(id)) continue;
      const b = runBytes(await loadStats(id));
      sizes.push([id, b]);
      total += b;
    }
    for (const [id, b] of sizes.reverse()) {
      if (total <= CONFIG.maxGB * 1e9) break;
      if (tracked.includes(id)) continue;
      drop.add(id);
      total -= b;
    }
  }
  for (const id of drop) {
    if (tracked.includes(id)) continue;
    await fs.rm(abs(`runs/${id}`), { recursive: true, force: true });
    statsByRun.delete(id);
    postedThrough.delete(id);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].run === id) { queued.delete(statsKey(queue[i])); queue.splice(i, 1); }
    }
  }
  return [...drop].filter((id) => !tracked.includes(id));
}

// ---------- entry ----------

export function start() {
  log(`pipeline: data ${CONFIG.data}, ${CONFIG.fields.length} fields, ` +
    `concurrency ${CONFIG.concurrency}, tick ${CONFIG.tickSeconds}s, keep ${CONFIG.keepRuns} runs` +
    (CONFIG.maxGB ? ` / ${CONFIG.maxGB} GB` : ""));
  tick();
  setInterval(tick, CONFIG.tickSeconds * 1000);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) return start();
  if (cmd === "once") {
    await tick();
    await drained();
    await writeIndex();
    return;
  }
  if (cmd === "ingest") {
    const [id, hours, fields] = args;
    if (!/^\d{10}$/.test(id ?? "")) throw new Error("usage: ingest <YYYYMMDDHH> [a-b] [field,field]");
    const [a, b] = (hours ?? `0-${maxFhr(parseRunId(id).hour)}`).split("-").map(Number);
    const fieldIds = fields ? fields.split(",") : CONFIG.fields;
    let n = 0;
    for (let fhr = a; fhr <= (b ?? a); fhr++) for (const job of jobsFor(id, fhr, fieldIds)) if (enqueue(job)) n++;
    log(`ingest ${id}: ${n} jobs`);
    await loadStats(id);
    pump();
    await drained();
    await writeIndex();
    return;
  }
  throw new Error(`unknown command ${cmd}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => { console.error(err); process.exit(1); });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}

// HRRR -> Zarr pipeline on Cloudflare Workers.
//
// scheduled (cron): find runs NOAA has published, enqueue one job per
//   (run, forecast hour, field) for hours not yet enqueued.
// queue: each job fetches the GRIB message(s), decodes, builds the pyramid and
//   writes one shard per level to R2, plus a small stats record.
// fetch: serves R2 under /data/ (with Range support, for zarr-layer), a status
//   API, and manual triggers for local testing. Static viewer files come from
//   ./public via Workers assets.

import { FIELDS, FIELD_BY_ID, maxFhr, runId, parseRunId } from "../shared/fields.js";
import { fetchIdx, loadField, gridBounds, proj4String } from "./hrrr.js";
import { northUp, buildPyramid, levelShapes, encodeShard, rootGroupJson, groupJson, arrayJson } from "./zarr.js";

const pad2 = (n) => String(n).padStart(2, "0");
const json = (obj, init = {}) => new Response(JSON.stringify(obj, null, 2), {
  ...init, headers: { "content-type": "application/json", ...CORS, ...(init.headers || {}) },
});
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "range",
  "access-control-expose-headers": "content-range, content-length, etag",
};

// How many recent runs the scheduler keeps converting, and keeps at all.
const TRACK_RUNS = 2;
const KEEP_RUNS = 6;

// ---------- scheduling ----------

// Newest runs whose F00 surface file exists, newest first.
async function findRuns(count, now = new Date()) {
  const runs = [];
  for (let back = 0; back < 30 && runs.length < count; back++) {
    const t = new Date(now.getTime() - back * 3600e3);
    const run = {
      date: `${t.getUTCFullYear()}${pad2(t.getUTCMonth() + 1)}${pad2(t.getUTCDate())}`,
      hour: t.getUTCHours(),
    };
    if (await fetchIdx(run, 0, "sfc")) runs.push(run);
  }
  return runs;
}

// Jobs for one forecast hour: one per surface field, one per (field, level)
// for upper-air fields.
function jobsFor(id, fhr, fieldIds) {
  const jobs = [];
  for (const fid of fieldIds) {
    const f = FIELD_BY_ID[fid];
    if (f.levels) for (const level of f.levels) jobs.push({ run: id, fhr, field: fid, level });
    else jobs.push({ run: id, fhr, field: fid });
  }
  return jobs;
}

// Enqueue every newly published hour of a run. NOAA posts hours in order, so
// progress is just "the next hour to look for", one small R2 object per run.
async function enqueueRun(env, run, fieldIds = FIELDS.map((f) => f.id), force = false) {
  const id = runId(run);
  const progressKey = `runs/${id}/_progress.json`;
  const prev = force ? null : await env.HRRR.get(progressKey).then((o) => o?.json());
  let next = prev?.next ?? 0;
  const last = maxFhr(run.hour);
  const queued = [];
  while (next <= last) {
    const [sfc, prs] = await Promise.all([fetchIdx(run, next, "sfc"), fetchIdx(run, next, "prs")]);
    if (!sfc || !prs) break;
    queued.push(...jobsFor(id, next, fieldIds));
    next++;
  }
  if (queued.length) {
    for (let i = 0; i < queued.length; i += 100) {
      await env.JOBS.sendBatch(queued.slice(i, i + 100).map((body) => ({ body })));
    }
    await env.HRRR.put(progressKey, JSON.stringify({ next, last, updated: new Date().toISOString() }));
  }
  return { run: id, enqueued: queued.length, nextHour: next, lastHour: last };
}

async function tick(env) {
  const runs = await findRuns(TRACK_RUNS);
  const results = [];
  for (const run of runs) results.push(await enqueueRun(env, run));
  results.push({ pruned: await pruneOldRuns(env) });
  return results;
}

async function listRunIds(env) {
  const ids = [];
  let cursor;
  do {
    const page = await env.HRRR.list({ prefix: "runs/", delimiter: "/", cursor });
    for (const p of page.delimitedPrefixes) ids.push(p.slice(5, -1));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return ids.sort().reverse();
}

async function deletePrefix(env, prefix) {
  let cursor, n = 0;
  do {
    const page = await env.HRRR.list({ prefix, cursor });
    const keys = page.objects.map((o) => o.key);
    if (keys.length) await env.HRRR.delete(keys);
    n += keys.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return n;
}

async function pruneOldRuns(env) {
  const ids = await listRunIds(env);
  const old = ids.slice(KEEP_RUNS);
  for (const id of old) await deletePrefix(env, `runs/${id}/`);
  return old;
}

// ---------- conversion job ----------

async function putJson(env, key, obj) {
  await env.HRRR.put(key, JSON.stringify(obj), { httpMetadata: { contentType: "application/json" } });
}

// Metadata is written by whichever job gets there first; identical content,
// so a race between two jobs is harmless.
async function ensureMetadata(env, id, run, grid, field, shapes) {
  const nLead = maxFhr(run.hour) + 1;
  const writes = [];
  if (!(await env.HRRR.head(`runs/${id}/zarr.json`))) {
    const { bounds, dx, dy } = gridBounds(grid);
    writes.push(putJson(env, `runs/${id}/zarr.json`,
      rootGroupJson({ shapes, bounds, dx, dy, proj4: proj4String(grid), run: id, nLead })));
    shapes.forEach((_, L) => writes.push(putJson(env, `runs/${id}/${L}/zarr.json`, groupJson())));
  }
  if (!(await env.HRRR.head(`runs/${id}/0/${field.id}/zarr.json`))) {
    shapes.forEach((shape, L) => writes.push(
      putJson(env, `runs/${id}/${L}/${field.id}/zarr.json`, arrayJson({ shape, nLead, field }))));
  }
  await Promise.all(writes);
  return writes.length;
}

export async function convert(env, { run: id, fhr, field: fieldId, level }) {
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
  const statsKey = `runs/${id}/_stats/${fieldId}/${pad2(fhr)}${field.levels ? `-${level}` : ""}.json`;
  if (!loaded) {
    // e.g. past-hour precip doesn't exist at F00. Record it so status is complete.
    await putJson(env, statsKey, { fhr, field: fieldId, level, missing: true });
    return { missing: true };
  }
  const { grid, gribBytes } = loaded;
  const shapes = levelShapes(grid.nx, grid.ny);
  const metaWrites = await ensureMetadata(env, id, run, grid, field, shapes);

  const levels = buildPyramid(northUp(loaded.data, grid.nx, grid.ny), grid.nx, grid.ny, field.reduce);
  const t2 = Date.now();
  const shards = await Promise.all(levels.map((l) => encodeShard(l, field.keepbits)));
  const t3 = Date.now();
  await Promise.all(shards.map((bytes, L) =>
    env.HRRR.put(`runs/${id}/${L}/${fieldId}/c/${fhr}/${field.levels ? `${li}/` : ""}0/0`, bytes)));
  const t4 = Date.now();

  const stats = {
    fhr, field: fieldId, level, gribBytes,
    shardBytes: shards.map((s) => s.length),
    writes: shards.length + metaWrites + 1,
    ms: { fetchDecode: t1 - t0, pyramid: t2 - t1, encode: t3 - t2, write: t4 - t3, total: t4 - t0 },
  };
  await putJson(env, statsKey, stats);
  return stats;
}

// ---------- status ----------

async function runStatus(env, id) {
  const stats = [];
  let cursor;
  do {
    const page = await env.HRRR.list({ prefix: `runs/${id}/_stats/`, cursor });
    for (const o of page.objects) stats.push(await env.HRRR.get(o.key).then((r) => r.json()));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const progress = await env.HRRR.get(`runs/${id}/_progress.json`).then((o) => o?.json() ?? null);
  const done = stats.filter((s) => !s.missing);
  const sum = (f) => done.reduce((a, s) => a + f(s), 0);
  const hours = {};
  for (const s of stats) { const h = (hours[s.fhr] ??= []); if (!h.includes(s.field)) h.push(s.field); }
  return {
    run: id,
    leadTimes: maxFhr(parseRunId(id).hour) + 1,
    progress,
    jobsDone: stats.length,
    fieldsByHour: hours,
    totals: {
      gribMB: +(sum((s) => s.gribBytes) / 1e6).toFixed(1),
      zarrMB: +(sum((s) => s.shardBytes.reduce((a, b) => a + b, 0)) / 1e6).toFixed(1),
      r2Writes: sum((s) => s.writes),
      avgJobMs: done.length ? Math.round(sum((s) => s.ms.total) / done.length) : null,
    },
    perField: Object.fromEntries(FIELDS.map((f) => {
      const fs = done.filter((s) => s.field === f.id);
      if (!fs.length) return [f.id, null];
      const avg = (g) => Math.round(fs.reduce((a, s) => a + g(s), 0) / fs.length);
      return [f.id, {
        hours: new Set(fs.map((s) => s.fhr)).size,
        jobs: fs.length,
        avgGribKB: avg((s) => s.gribBytes / 1e3),
        avgZarrKB: avg((s) => s.shardBytes.reduce((a, b) => a + b, 0) / 1e3),
        avgLevelKB: fs[0].shardBytes.map((_, L) => avg((s) => s.shardBytes[L] / 1e3)),
        avgMs: { fetchDecode: avg((s) => s.ms.fetchDecode), pyramid: avg((s) => s.ms.pyramid),
          encode: avg((s) => s.ms.encode), write: avg((s) => s.ms.write) },
      }];
    })),
  };
}

// ---------- serving R2 ----------

async function serveData(request, env, key) {
  const head = request.method === "HEAD";
  const obj = head
    ? await env.HRRR.head(key)
    : await env.HRRR.get(key, { range: request.headers.has("range") ? request.headers : undefined });
  if (!obj) return new Response("not found", { status: 404, headers: CORS });
  const headers = new Headers(CORS);
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("cache-control", "no-store");
  headers.set("accept-ranges", "bytes");
  if (!head && obj.range && request.headers.has("range")) {
    const { offset, length } = resolveRange(obj.range, obj.size);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(head ? null : obj.body, { status: 200, headers });
}

function resolveRange(range, size) {
  if ("suffix" in range) return { offset: size - range.suffix, length: range.suffix };
  const offset = range.offset ?? 0;
  return { offset, length: range.length ?? size - offset };
}

// ---------- entry points ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    if (path.startsWith("/data/")) return serveData(request, env, decodeURIComponent(path.slice(6)));

    if (path === "/api/runs") {
      const ids = await listRunIds(env);
      const runs = [];
      for (const id of ids) {
        const meta = await env.HRRR.get(`runs/${id}/zarr.json`).then((o) => o?.json());
        if (!meta) continue;
        const stats = await env.HRRR.list({ prefix: `runs/${id}/_stats/` });
        const hours = new Set(stats.objects.map((o) => +o.key.split("/").pop().slice(0, 2)));
        runs.push({ run: id, leadTimes: meta.attributes["hrrr:lead_times"], hoursWithData: [...hours].sort((a, b) => a - b),
          proj4: meta.attributes["hrrr:proj4"] });
      }
      return json({ runs, fields: FIELDS.map(({ id, label, units, levels }) => ({ id, label, units, levels })) });
    }

    if (path.startsWith("/api/status/")) return json(await runStatus(env, path.split("/").pop()));

    // Manual triggers for local testing (no auth: don't deploy these as-is).
    if (path === "/api/tick" && request.method === "POST") return json(await tick(env));
    if (path === "/api/ingest" && request.method === "POST") {
      // ?run=YYYYMMDDHH (default: latest) &hours=0-6 &fields=radar,temp
      const run = url.searchParams.get("run")
        ? parseRunId(url.searchParams.get("run"))
        : (await findRuns(1))[0];
      if (!run) return json({ error: "no published run found" }, { status: 404 });
      const fields = url.searchParams.get("fields")?.split(",").filter((f) => FIELD_BY_ID[f])
        ?? FIELDS.map((f) => f.id);
      const [a, b] = (url.searchParams.get("hours") ?? `0-${maxFhr(run.hour)}`).split("-").map(Number);
      const jobs = [];
      for (let fhr = a; fhr <= (b ?? a); fhr++) jobs.push(...jobsFor(runId(run), fhr, fields));
      for (let i = 0; i < jobs.length; i += 100) await env.JOBS.sendBatch(jobs.slice(i, i + 100).map((body) => ({ body })));
      return json({ run: runId(run), enqueued: jobs.length });
    }
    // Run one job inline and return its stats: handy for timing.
    if (path === "/api/convert" && request.method === "POST") {
      const p = url.searchParams;
      return json(await convert(env, { run: p.get("run"), fhr: +p.get("fhr"), field: p.get("field"),
        level: p.has("level") ? +p.get("level") : undefined }));
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env).then((r) => console.log("tick", JSON.stringify(r))));
  },

  async queue(batch, env) {
    await Promise.all(batch.messages.map(async (msg) => {
      try {
        const s = await convert(env, msg.body);
        console.log(`converted ${msg.body.run} F${pad2(msg.body.fhr)} ${msg.body.field}${msg.body.level ? ` ${msg.body.level}mb` : ""}`,
          s.missing ? "(not in this hour)" : `${s.ms.total}ms ${s.shardBytes.reduce((a, b) => a + b, 0)}B`);
        msg.ack();
      } catch (e) {
        console.error(`failed ${JSON.stringify(msg.body)}: ${e.stack || e}`);
        msg.retry({ delaySeconds: 30 });
      }
    }));
  },
};

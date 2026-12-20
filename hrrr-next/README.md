# hrrr-next

The next HRRR viewer. A small Node service turns NOAA's HRRR GRIB2 files into multiscale
Zarr on disk, and a MapLibre page draws them with
[`@carbonplan/zarr-layer`](https://github.com/carbonplan/zarr-layer). On the VPS the
service is `hrrr-pipeline.service`, writing to `/srv/hrrr`, and Caddy serves the page at
`/hrrr-next/` and the data at `/hrrr-next/data/`. The live viewer in `../hrrr/` is
untouched.

## Run it locally

```bash
npm install
npm run dev            # builds the viewer, serves http://localhost:8787, runs the pipeline
```

The pipeline finds the two newest runs on NOAA and converts every posted hour into
`./data`, newest run first. The page re-reads `data/runs.json` every 30 s, so hours appear
as they land. The **Pipeline** button shows sizes and timings per field. In the devtools
console, `hrrr.state.layer` is the live `ZarrLayer` and `hrrr.map` the MapLibre map.

Without the dev server:

```bash
npm run once                                   # one pass over the newest runs, then exit
npm run ingest -- 2026121318 0-6 radar,temp   # (re)convert a slice, then exit
node dev/serve.js --no-pipeline                # just serve what's already in ./data
```

Settings are environment variables (see `CONFIG` in `pipeline/main.js`): `HRRR_DATA`,
`HRRR_TRACK_RUNS` (2), `HRRR_KEEP_RUNS` (6), `HRRR_MAX_GB` (no cap), `HRRR_CONCURRENCY`
(2), `HRRR_TICK_SECONDS` (120), `HRRR_FIELDS` (all).

## How it works

```
every 2 min  ──► find the newest runs on NOAA; list (hour, field, level) jobs with no
                 output on disk yet; convert them a few at a time
each job     ──► fetch GRIB byte range ─► decode (../hrrr/src/grib2.js)
                 ─► units ─► flip north-up ─► 2x2 pyramid (mean or max)
                 ─► round mantissa ─► gzip 256x256 chunks ─► one shard file per level
browser      ──► zarr-layer range-reads only the chunks in view, at the zoom's level
```

A job is done when its stats file exists, and every file is written to a temp name and
renamed. So a restart or crash loses nothing and the server never serves half a file.

- `shared/fields.js`: the field list (GRIB variable/level, unit conversion, reducer,
  colours). Used by both the pipeline and the viewer.
- `pipeline/hrrr.js`: `.idx` parsing, byte-range fetches, georeferencing.
- `pipeline/zarr.js`: pyramid, shard encoding and Zarr v3 metadata.
- `pipeline/main.js`: finding work, the job queue, `runs.json`, pruning old runs.
- `dev/serve.js`: local stand-in for Caddy (static files with range requests).
- `viewer/main.js`: the page, bundled by esbuild into `public/build/`, which is committed
  because the site deploys `public/` as-is.

Data layout, one Zarr store per run:

```
runs.json                                      runs and which hours have data (the viewer polls this)
runs/<YYYYMMDDHH>/zarr.json                    multiscales layout, spatial:transform per level
runs/<run>/<level>/<field>/zarr.json           float32 [lead_time, y, x], sharded
                                               (upper-air: [lead_time, level, y, x])
runs/<run>/<level>/<field>/c/<hour>/0/0        one shard = one pyramid level at one hour
runs/<run>/<level>/<field>/c/<hour>/<p>/0/0    upper-air: <p> indexes 1000…200 mb
runs/<run>/_status.json, _stats/…              Pipeline panel data and per-job timings
```

Levels 0–3 are 1799×1059, 900×530, 450×265 and 225×133. The projection is HRRR's native
Lambert conformal grid; zarr-layer reprojects it on the GPU from the proj4 string.

## On the server

`deploy/bootstrap.sh` installs Node (Ubuntu 24.04's `nodejs`, version 18), creates the
`hrrr` user and `/srv/hrrr`, and installs three units:

- `hrrr-pipeline.service`: runs `pipeline/main.js` from `/srv/site`, niced, with
  `HRRR_MAX_GB=15`. Logs: `journalctl -u hrrr-pipeline -f`.
- `hrrr-restart.path` / `.service`: restart the pipeline when a deploy changes its code.

`deploy/site-deploy.sh` copies `public/` to `/hrrr-next/`, and the Caddyfile serves
`/srv/hrrr` at `/hrrr-next/data/`.

Disk: a forecast hour with every field and level is ~112 MB, so a 19-hour run is ~2 GB
and a 48-hour run ~5.5 GB. CPU: ~0.6 s per job, 58 jobs per forecast hour, about a
quarter of one core on average.

## Not done yet

- The 176-field "all fields" list from the old viewer isn't converted.
- Upper air covers 6 variables (height, temperature, RH, wind, omega, vorticity) at 8
  of wrfprs's 40 levels (1000, 925, 850, 700, 500, 300, 250, 200 mb). Low levels under
  the Rockies are HRRR's below-ground extrapolation and are drawn like real data. Up/down
  arrows step levels in the viewer.
- No `lead_time` coordinate array or consolidated metadata, so zarr-layer's probes for
  them show as harmless 404s in devtools.

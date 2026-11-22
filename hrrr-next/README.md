# hrrr-next

A prototype of the next HRRR viewer: a Cloudflare Worker turns NOAA's HRRR GRIB2 files
into multiscale Zarr on R2, and a MapLibre page draws them with
[`@carbonplan/zarr-layer`](https://github.com/carbonplan/zarr-layer). Everything runs
locally: `wrangler dev` simulates R2 and Queues under `.wrangler/state`, so no Cloudflare
account is involved.

The live viewer in `../hrrr/` is untouched, and `deploy/site-deploy.sh` doesn't publish
this folder.

## Run it

```bash
npm install
npm run dev            # builds the viewer, starts the Worker on http://localhost:8787
```

The page is empty until something is converted. In another terminal, either:

```bash
npm run scheduled      # fire the cron handler: enqueues every published hour of the 2 newest runs
```

or convert a slice by hand:

```bash
curl -X POST 'localhost:8787/api/ingest?hours=0-6&fields=radar,temp'   # latest run
curl -X POST 'localhost:8787/api/convert?run=2026121319&fhr=1&field=radar'  # one job inline, returns timings
```

Runs show up in the run picker as their hours land (the page re-polls every 30 s). The
**Pipeline** button shows sizes and timings per field. In the devtools console,
`hrrr.state.layer` is the live `ZarrLayer` and `hrrr.map` the MapLibre map.

## How it works

```
cron (every 5 min) ──► find runs on NOAA, enqueue (run, hour, field) jobs for new hours
queue consumer     ──► fetch GRIB byte range ─► decode (../hrrr/src/grib2.js)
                       ─► units ─► flip north-up ─► 2x2 pyramid (mean or max)
                       ─► round mantissa ─► gzip 256x256 chunks ─► one shard per level ─► R2
browser            ──► zarr-layer range-reads only the chunks in view, at the zoom's level
```

- `shared/fields.js`: the field list (GRIB variable/level, unit conversion, reducer,
  colours). Used by both the Worker and the viewer.
- `worker/hrrr.js`: `.idx` parsing, byte-range fetches, georeferencing.
- `worker/zarr.js`: pyramid, shard encoding and Zarr v3 metadata.
- `worker/index.js`: cron, queue consumer, `/data/*` (R2 with Range support), `/api/*`.
- `viewer/main.js`: the page, bundled by esbuild into `public/build/`.

Store layout, one store per run:

```
runs/<YYYYMMDDHH>/zarr.json                    multiscales layout, spatial:transform per level
runs/<run>/<level>/<field>/zarr.json           float32 [lead_time, y, x], sharded
                                               (upper-air: [lead_time, level, y, x])
runs/<run>/<level>/<field>/c/<hour>/0/0        one shard = one pyramid level at one hour
runs/<run>/<level>/<field>/c/<hour>/<p>/0/0    upper-air: <p> indexes 1000…200 mb
runs/<run>/_progress.json, _stats/…            scheduler state and per-job timings
```

Levels 0–3 are 1799×1059, 900×530, 450×265 and 225×133. The projection is HRRR's native
Lambert conformal grid; zarr-layer reprojects it on the GPU from the proj4 string.

## Endpoints

| Path | What |
| --- | --- |
| `GET /data/<key>` | R2 objects, with Range support (what zarr-layer reads) |
| `GET /api/runs` | converted runs and which hours have data |
| `GET /api/status/<run>` | per-field sizes and timings |
| `POST /api/tick` | same as the cron handler |
| `POST /api/ingest?run=&hours=a-b&fields=` | enqueue a slice |
| `POST /api/convert?run=&fhr=&field=&level=` | run one job inline (`level` in mb for upper-air fields) |

The `POST` endpoints have no auth: fine locally, not for deploying.

## Not done yet

- No auth on the trigger endpoints, and nothing deployed to a real account.
- The 176-field "all fields" list from the old viewer isn't converted.
- Upper air covers 6 variables (height, temperature, RH, wind, omega, vorticity) at 8
  of wrfprs's 40 levels (1000, 925, 850, 700, 500, 300, 250, 200 mb): 48 jobs per hour on
  top of 10 surface ones. Low levels under the Rockies are HRRR's below-ground
  extrapolation and are drawn like real data. Up/down arrows step levels in the viewer.
- No `lead_time` coordinate array or consolidated metadata, so zarr-layer's probes for
  them show as harmless 404s in devtools.
- Run status counts R2 objects on every request, which is fine for a prototype only.

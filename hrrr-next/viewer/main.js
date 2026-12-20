// HRRR viewer on MapLibre + zarr-layer, reading the pipeline's Zarr pyramids.
import * as maplibregl from "maplibre-gl";
import { ZarrLayer } from "@carbonplan/zarr-layer";
import { FIELDS, FIELD_BY_ID, stopsFor, floorFor } from "../shared/fields.js";
import STATE_LINES_ENC from "../../hrrr/src/states_min.json";

// Everything is relative to the page, so the viewer works at / locally and at
// /hrrr-next/ on the site. data/ is the pipeline's output folder.
const here = (rel) => new URL(rel, location.href).href;
maplibregl.setWorkerUrl(here("build/maplibre-gl-worker.mjs"));
const TERRAIN = "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png";
const LAYER_ID = "hrrr";
const pad2 = (n) => String(n).padStart(2, "0");
const $ = (id) => document.getElementById(id);

const state = { runs: [], run: null, field: FIELDS[0], fhr: 0, level: null, layer: null, playing: false, loading: false };
// Remember the level picked per upper-air field.
const levelByField = {};

// ---------- colours ----------
const hex = (r, g, b) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
function colorAt(stops, v) {
  let s = 0;
  while (s < stops.length - 2 && v > stops[s + 1][0]) s++;
  const a = stops[s], b = stops[s + 1] ?? a;
  const t = b[0] === a[0] ? 0 : Math.min(1, Math.max(0, (v - a[0]) / (b[0] - a[0])));
  return [1, 2, 3].map((c) => a[c] + t * (b[c] - a[c]));
}
// Stops for the current field at the current level.
const stops = () => stopsFor(state.field, state.level);
const clim = () => { const s = stops(); return [s[0][0], s.at(-1)[0]]; };
function colormap(n = 256) {
  const s = stops(), [lo, hi] = clim();
  return Array.from({ length: n }, (_, k) => hex(...colorAt(s, lo + (k / (n - 1)) * (hi - lo))));
}
const uniforms = () => ({ u_floor: floorFor(state.field, state.level) ?? -1e30, u_dead: state.field.dead ?? 0 });
function selector() {
  const sel = { lead_time: { selected: state.fhr, type: "index" } };
  if (state.field.levels) sel.level = { selected: state.field.levels.indexOf(state.level), type: "index" };
  return sel;
}

// ---------- map ----------
function stateLines() {
  const coords = STATE_LINES_ENC.map((enc) => {
    const pts = [];
    let x = 0, y = 0;
    for (let k = 0; k < enc.length; k += 2) { x += enc[k]; y += enc[k + 1]; pts.push([x / 100, y / 100]); }
    return pts;
  });
  return { type: "Feature", geometry: { type: "MultiLineString", coordinates: coords }, properties: {} };
}

const map = new maplibregl.Map({
  container: "map",
  bounds: [[-125, 24], [-66, 50]],
  minZoom: 3, maxZoom: 11,
  attributionControl: false,
  style: {
    version: 8,
    sources: {
      dem: { type: "raster-dem", tiles: [TERRAIN], encoding: "terrarium", tileSize: 256, maxzoom: 12 },
      states: { type: "geojson", data: stateLines() },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#fff" } },
      { id: "hillshade", type: "hillshade", source: "dem",
        paint: { "hillshade-shadow-color": "#000", "hillshade-highlight-color": "#fff",
          "hillshade-accent-color": "#444", "hillshade-exaggeration": 0.45 } },
      { id: "states", type: "line", source: "states", paint: { "line-color": "#000", "line-width": 1 } },
    ],
  },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

// ---------- layer ----------
function makeLayer() {
  const f = state.field;
  const run = state.run;
  return new ZarrLayer({
    id: LAYER_ID,
    source: here(`data/runs/${run.run}`),
    variable: f.id,
    proj4: run.proj4,
    selector: selector(),
    clim: clim(),
    colormap: colormap(),
    opacity: 0.8,
    uniforms: uniforms(),
    customFrag: `
      uniform float u_floor;
      uniform float u_dead;
      float v = ${f.id};
      if (isnan(v) || v < u_floor || abs(v) < u_dead) { discard; }
      float r = (v - clim.x) / (clim.y - clim.x);
      vec4 c = texture(colormap, vec2(clamp(r, 0.0, 1.0), 0.5));
      fragColor = vec4(c.rgb * opacity, opacity);
    `,
    onLoadingStateChange: ({ loading, error }) => {
      state.loading = loading;
      setStatus(error ? `Error: ${error.message ?? error}` : loading ? "Loading" : "");
    },
  });
}

function resetLayer() {
  if (!state.run || !map.isStyleLoaded()) return;
  if (map.getLayer(LAYER_ID)) map.removeLayer(LAYER_ID);
  state.layer = makeLayer();
  map.addLayer(state.layer, "states");
  drawLegend();
}

let selTimer = 0;
function setFhr(n, { immediate = false } = {}) {
  state.fhr = n;
  $("fhr").value = n;
  $("fhrLabel").textContent = "F" + pad2(n);
  $("validTime").textContent = validTime();
  const hasData = state.run.hoursWithData.includes(n);
  if (!hasData) setStatus("Not converted yet");
  clearTimeout(selTimer);
  const apply = () => state.layer?.setSelector(selector());
  if (immediate) apply(); else selTimer = setTimeout(apply, 80); // debounce slider drags
}

function validTime() {
  const id = state.run.run;
  const ms = Date.UTC(+id.slice(0, 4), +id.slice(4, 6) - 1, +id.slice(6, 8), +id.slice(8, 10)) + state.fhr * 3600e3;
  return new Date(ms).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric" });
}

// Switch level in place: new selector, colour range and floor, same layer.
function setLevel(p) {
  state.level = p;
  levelByField[state.field.id] = p;
  syncLevels();
  if (state.layer) {
    state.layer.setSelector(selector());
    state.layer.setClim(clim());
    state.layer.setColormap(colormap());
    state.layer.setUniforms(uniforms());
  }
  drawLegend();
}

// ---------- legend ----------
function drawLegend() {
  const f = state.field;
  $("legendTitle").textContent = `${state.level ? `${state.level} mb ` : ""}${f.label} · ${f.units}`;
  const [lo, hi] = clim();
  const cm = colormap(32);
  $("legendBar").style.background = `linear-gradient(to right, ${cm.join(",")})`;
  const ticks = $("legendTicks");
  ticks.innerHTML = "";
  const st = stops();
  const every = Math.ceil(st.length / 7);
  st.forEach(([v], i) => {
    if (i % every && i !== st.length - 1) return;
    const s = document.createElement("span");
    s.textContent = v;
    s.style.left = `${((v - lo) / (hi - lo)) * 100}%`;
    ticks.appendChild(s);
  });
}

// ---------- readout ----------
let queryTimer = 0, querySeq = 0;
map.on("mousemove", (e) => {
  clearTimeout(queryTimer);
  queryTimer = setTimeout(async () => {
    const seq = ++querySeq;
    const pos = `${Math.abs(e.lngLat.lat).toFixed(1)}N ${Math.abs(e.lngLat.lng).toFixed(1)}W`;
    try {
      const r = await state.layer?.queryData({ type: "Point", coordinates: [e.lngLat.lng, e.lngLat.lat] },
        undefined, { includeSpatialCoordinates: false, level: "finest" });
      if (seq !== querySeq) return;
      const v = r?.[state.field.id]?.[0];
      $("readout").textContent = Number.isFinite(v) ? `${fmt(v)} ${state.field.units} · ${pos}` : pos;
    } catch { if (seq === querySeq) $("readout").textContent = pos; }
  }, 60);
});
map.on("mouseout", () => { clearTimeout(queryTimer); $("readout").innerHTML = "&nbsp;"; });
function fmt(v) {
  const a = Math.abs(v);
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

// ---------- controls ----------
function setStatus(msg) { $("status").textContent = msg; }

for (const f of FIELDS) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cell";
  b.textContent = f.short;
  b.title = f.label;
  b.dataset.field = f.id;
  b.addEventListener("click", () => {
    state.field = f;
    state.level = f.levels ? (levelByField[f.id] ?? f.defaultLevel) : null;
    syncButtons();
    syncLevels();
    resetLayer();
  });
  $("fields").appendChild(b);
}

// Level row: one button per pressure level, shown for upper-air fields.
function syncLevels() {
  const row = $("levels");
  const lv = state.field.levels;
  row.hidden = !lv;
  if (!lv) return;
  if (row.dataset.for !== lv.join()) {
    row.dataset.for = lv.join();
    row.innerHTML = "";
    for (const p of lv) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cell";
      b.textContent = `${p} mb`;
      b.dataset.level = p;
      b.addEventListener("click", () => setLevel(p));
      row.appendChild(b);
    }
  }
  for (const b of row.querySelectorAll("button")) {
    const on = +b.dataset.level === state.level;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
}
function syncButtons() {
  for (const b of $("fields").querySelectorAll("button")) {
    const on = b.dataset.field === state.field.id;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
}

$("fhr").addEventListener("input", () => { stopPlay(); setFhr(+$("fhr").value); });
$("prev").addEventListener("click", () => { stopPlay(); step(-1); });
$("next").addEventListener("click", () => { stopPlay(); step(1); });
function step(d) {
  const n = state.run.leadTimes;
  setFhr((state.fhr + d + n) % n, { immediate: true });
}
document.addEventListener("keydown", (e) => {
  if (e.target.closest("select, input")) return;
  // Up/down arrows step through levels (up = higher in the atmosphere).
  const lv = state.field.levels;
  if (lv && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    const i = lv.indexOf(state.level) + (e.key === "ArrowUp" ? 1 : -1);
    if (i >= 0 && i < lv.length) { e.preventDefault(); setLevel(lv[i]); }
  }
  if (e.key === "ArrowLeft" && e.shiftKey) { stopPlay(); step(-1); }
  if (e.key === "ArrowRight" && e.shiftKey) { stopPlay(); step(1); }
});

let playTimer = 0;
function stopPlay() {
  state.playing = false;
  clearTimeout(playTimer);
  $("play").classList.remove("on");
  $("play").textContent = "Play";
}
$("play").addEventListener("click", () => {
  if (state.playing) return stopPlay();
  state.playing = true;
  $("play").classList.add("on");
  $("play").textContent = "Stop";
  const tickPlay = () => {
    if (!state.playing) return;
    // Wait for the current hour's chunks before advancing.
    if (state.loading) { playTimer = setTimeout(tickPlay, 50); return; }
    const hours = state.run.hoursWithData;
    const next = hours.find((h) => h > state.fhr) ?? hours[0] ?? 0;
    setFhr(next, { immediate: true });
    playTimer = setTimeout(tickPlay, 350);
  };
  tickPlay();
});

$("run").addEventListener("change", () => {
  state.run = state.runs.find((r) => r.run === $("run").value);
  $("fhr").max = state.run.leadTimes - 1;
  setFhr(Math.min(state.fhr, state.run.leadTimes - 1), { immediate: true });
  resetLayer();
  loadStats();
});

// ---------- pipeline stats ----------
$("statsToggle").addEventListener("click", () => {
  const open = $("stats").hidden;
  $("stats").hidden = !open;
  $("statsToggle").classList.toggle("on", open);
  if (open) loadStats();
});
async function loadStats() {
  if ($("stats").hidden || !state.run) return;
  const s = await fetch(here(`data/runs/${state.run.run}/_status.json`), { cache: "no-cache" }).then((r) => r.json());
  const rows = Object.entries(s.perField).filter(([, v]) => v).map(([id, v]) =>
    `<tr><td>${FIELD_BY_ID[id].short}${FIELD_BY_ID[id].levels ? ` ×${v.jobs / v.hours | 0} lv` : ""}</td><td>${v.hours}</td><td>${v.avgGribKB}</td><td>${v.avgZarrKB}</td>` +
    `<td>${v.avgLevelKB.join(" / ")}</td><td>${v.avgMs.fetchDecode}</td><td>${v.avgMs.encode}</td><td>${v.avgMs.write}</td></tr>`).join("");
  $("stats").innerHTML = `
    <p>Run ${s.run}: ${s.jobsDone} jobs · GRIB ${s.totals.gribMB} MB → Zarr ${s.totals.zarrMB} MB · ${s.totals.files} files · avg job ${s.totals.avgJobMs} ms</p>
    <table><thead><tr><th>Field</th><th>Hours</th><th>GRIB KB</th><th>Zarr KB</th><th>KB per level</th><th>Fetch+decode ms</th><th>Encode ms</th><th>Write ms</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

// ---------- boot ----------
async function loadRuns() {
  const { runs } = await fetch(here("data/runs.json"), { cache: "no-cache" }).then((r) => r.json());
  state.runs = runs.filter((r) => r.hoursWithData.length);
  return state.runs;
}

map.on("load", async () => {
  syncButtons();
  drawLegend();
  setStatus("Finding runs");
  const runs = await loadRuns();
  if (!runs.length) {
    setStatus("No converted runs yet: is the pipeline running? (see README)");
    return;
  }
  $("run").innerHTML = "";
  runs.forEach((r, i) => {
    const label = `Run ${r.run.slice(4, 6)}/${r.run.slice(6, 8)} ${r.run.slice(8)}Z${i === 0 ? " latest" : ""} ▾`;
    $("run").add(new Option(label, r.run));
  });
  state.run = runs[0];
  $("fhr").max = state.run.leadTimes - 1;
  setFhr(state.run.hoursWithData[0] ?? 0, { immediate: true });
  resetLayer();
});

// New hours land while you watch: refresh the run list every 30 s.
setInterval(async () => {
  if (!state.run) return;
  const runs = await loadRuns().catch(() => null);
  const cur = runs?.find((r) => r.run === state.run.run);
  if (cur) state.run.hoursWithData = cur.hoursWithData;
  loadStats();
}, 30000);

// Handle for poking at the map and layer from the devtools console.
window.hrrr = { map, state };

// Reading HRRR from NOAA's open bucket: .idx parsing, byte-range fetches, and
// GRIB2 decoding with the same decoder the current viewer ships.
import { decodeGrib2 } from "../../hrrr/src/grib2.js";
import { srcAt } from "../shared/fields.js";

export const BUCKET = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com";
const pad2 = (n) => String(n).padStart(2, "0");

export function gribPath(run, fhr, file) {
  const product = file === "prs" ? "wrfprs" : "wrfsfc";
  return `hrrr.${run.date}/conus/hrrr.t${pad2(run.hour)}z.${product}f${pad2(fhr)}.grib2`;
}

// "1 hour fcst" / "anl" -> instantaneous; "3-4 hour acc fcst" -> a window.
function parseTime(t) {
  const m = /^(\d+)-(\d+) (hour|day) (acc|max|min|ave) fcst$/.exec(t || "");
  if (!m) return { kind: null, a: null, b: null };
  const mult = m[3] === "day" ? 24 : 1;
  return { kind: m[4], a: +m[1] * mult, b: +m[2] * mult };
}

export async function fetchIdx(run, fhr, file) {
  const r = await fetch(`${BUCKET}/${gribPath(run, fhr, file)}.idx`);
  if (r.status === 404 || r.status === 403) return null; // not published yet
  if (!r.ok) throw new Error(`idx HTTP ${r.status}`);
  const raw = (await r.text()).trim().split("\n");
  return raw.map((ln, k) => {
    const parts = ln.split(":");
    const next = raw[k + 1];
    return {
      offset: Number(parts[1]),
      end: next ? Number(next.split(":")[1]) - 1 : "",
      var: parts[3],
      level: parts[4],
      ...parseTime(parts[5]),
    };
  });
}

function windowMatches(line, win) {
  if (win === "1h") return line.b - line.a === 1;
  if (win === "run") return line.a === 0;
  return true;
}

function findLine(idx, src) {
  const kind = src.kind || null;
  return idx.find((ln) => ln.var === src.var && ln.level === src.level && ln.kind === kind
    && windowMatches(ln, src.win || "inst")) || null;
}

async function fetchMessage(run, fhr, file, line) {
  const r = await fetch(`${BUCKET}/${gribPath(run, fhr, file)}`, {
    headers: { Range: `bytes=${line.offset}-${line.end}` },
  });
  if (!r.ok) throw new Error(`grib HTTP ${r.status}`);
  const buf = await r.arrayBuffer();
  return { bytes: buf.byteLength, ...decodeGrib2(buf) };
}

// Returns { grid, data (Float32Array, row 0 = south), gribBytes } in display
// units, or null when this forecast hour doesn't carry the field (precip at F00).
export async function loadField(run, fhr, field, idx, level) {
  if (field.components) {
    const lines = field.components.map((c) => findLine(idx, srcAt(c, level)));
    if (lines.some((l) => !l)) return null;
    const [u, v] = await Promise.all(lines.map((l) => fetchMessage(run, fhr, field.file, l)));
    const data = new Float32Array(u.data.length);
    for (let i = 0; i < data.length; i++) data[i] = field.combine(u.data[i], v.data[i]);
    return { grid: u.grid, data, gribBytes: u.bytes + v.bytes };
  }
  const line = findLine(idx, srcAt(field.src, level));
  if (!line) return null;
  const msg = await fetchMessage(run, fhr, field.file, line);
  if (field.convert) {
    const d = msg.data;
    for (let i = 0; i < d.length; i++) d[i] = field.convert(d[i]);
  }
  return { grid: msg.grid, data: msg.data, gribBytes: msg.bytes };
}

// ---------- georeferencing ----------
// HRRR's Lambert conformal grid on a sphere (NCEP's earth radius). The decoder
// gives the first grid point's lon/lat; project it to get the grid origin.
const EARTH_R = 6371229;

export function proj4String(grid) {
  const lov = grid.lov > 180 ? grid.lov - 360 : grid.lov;
  return `+proj=lcc +lat_1=${grid.latin1} +lat_2=${grid.latin2} +lat_0=${grid.lad} ` +
    `+lon_0=${lov} +x_0=0 +y_0=0 +R=${EARTH_R} +units=m +no_defs`;
}

// Edge bounds in metres: [xMin, yMin, xMax, yMax].
export function gridBounds(grid) {
  const d2r = Math.PI / 180;
  const lat1 = grid.latin1 * d2r;
  const n = Math.sin(lat1);
  const F = Math.cos(lat1) * Math.pow(Math.tan(Math.PI / 4 + lat1 / 2), n) / n;
  const rho = (lat) => EARTH_R * F / Math.pow(Math.tan(Math.PI / 4 + lat / 2), n);
  const rho0 = rho(grid.lad * d2r);
  const lov = grid.lov > 180 ? grid.lov - 360 : grid.lov;
  let dl = grid.lo1 - lov;
  if (dl > 180) dl -= 360;
  if (dl < -180) dl += 360;
  const r = rho(grid.la1 * d2r);
  const th = n * dl * d2r;
  const x0 = r * Math.sin(th), y0 = rho0 - r * Math.cos(th); // centre of the SW cell
  const dx = grid.dx * 1000, dy = grid.dy * 1000; // decoder stores km
  return {
    dx, dy,
    bounds: [x0 - dx / 2, y0 - dy / 2, x0 + (grid.nx - 0.5) * dx, y0 + (grid.ny - 0.5) * dy],
  };
}

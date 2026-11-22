// Writing Zarr v3: a multiscale pyramid per run, one sharded array per field
// per level, laid out the way @carbonplan/zarr-layer reads it.
//
//   runs/<run>/zarr.json                  group; multiscales layout + spatial attrs
//   runs/<run>/<level>/zarr.json          group
//   runs/<run>/<level>/<field>/zarr.json  array [lead_time, y, x], float32
//   runs/<run>/<level>/<field>/c/<fhr>/0/0  one shard: the whole level at one hour
//
// One shard per (field, hour, level) keeps files to a handful per job, while
// the browser still range-reads individual 256x256 chunks out of it.

export const CHUNK = 256;
const EMPTY = 0xffffffffffffffffn; // shard index marker for an all-NaN chunk

// ---------- pyramid ----------

// Flip a south-up grid (GRIB scan mode 64) to north-up, the usual raster order.
export function northUp(data, nx, ny) {
  const out = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) out.set(data.subarray(j * nx, (j + 1) * nx), (ny - 1 - j) * nx);
  return out;
}

// Halve resolution: each output cell summarises a 2x2 block (NaN-aware).
function coarsen(data, nx, ny, reduce) {
  const ox = Math.ceil(nx / 2), oy = Math.ceil(ny / 2);
  const out = new Float32Array(ox * oy);
  const useMax = reduce === "max";
  for (let j = 0; j < oy; j++) {
    for (let i = 0; i < ox; i++) {
      let acc = useMax ? -Infinity : 0, n = 0;
      for (let dj = 0; dj < 2; dj++) {
        const y = 2 * j + dj;
        if (y >= ny) continue;
        for (let di = 0; di < 2; di++) {
          const x = 2 * i + di;
          if (x >= nx) continue;
          const v = data[y * nx + x];
          if (v !== v) continue; // NaN
          if (useMax) { if (v > acc) acc = v; } else acc += v;
          n++;
        }
      }
      out[j * ox + i] = n === 0 ? NaN : useMax ? acc : acc / n;
    }
  }
  return { data: out, nx: ox, ny: oy };
}

// Level 0 is full resolution; stop once a level fits in one chunk.
export function buildPyramid(data, nx, ny, reduce) {
  const levels = [{ data, nx, ny }];
  while (Math.max(levels.at(-1).nx, levels.at(-1).ny) > CHUNK) {
    const l = levels.at(-1);
    levels.push(coarsen(l.data, l.nx, l.ny, reduce));
  }
  return levels;
}

export function levelShapes(nx, ny) {
  const shapes = [[ny, nx]];
  while (Math.max(shapes.at(-1)[0], shapes.at(-1)[1]) > CHUNK) {
    const [h, w] = shapes.at(-1);
    shapes.push([Math.ceil(h / 2), Math.ceil(w / 2)]);
  }
  return shapes;
}

// Zero the low mantissa bits so gzip has repetition to find. keepbits=10 is
// about 3 significant digits.
function bitround(data, keepbits) {
  if (!keepbits || keepbits >= 23) return;
  const u = new Uint32Array(data.buffer, data.byteOffset, data.length);
  const drop = 23 - keepbits;
  const half = 1 << (drop - 1);
  const mask = ~((1 << drop) - 1) >>> 0;
  for (let i = 0; i < u.length; i++) {
    const v = u[i];
    if ((v & 0x7f800000) === 0x7f800000) continue; // NaN/Inf
    u[i] = ((v + half - 1 + ((v >>> drop) & 1)) & mask) >>> 0; // round half to even
  }
}

async function gzip(bytes) {
  const cs = new CompressionStream("gzip");
  const body = new Response(bytes).body.pipeThrough(cs);
  return new Uint8Array(await new Response(body).arrayBuffer());
}

// One shard: every 256x256 chunk of a level at one hour, gzipped, followed by
// the shard index (offset, nbytes) per chunk. Edge chunks are padded with NaN.
export async function encodeShard({ data, nx, ny }, keepbits) {
  const cx = Math.ceil(nx / CHUNK), cy = Math.ceil(ny / CHUNK);
  const parts = [];
  const index = new BigUint64Array(cx * cy * 2);
  let offset = 0;
  for (let ty = 0; ty < cy; ty++) {
    for (let tx = 0; tx < cx; tx++) {
      const chunk = new Float32Array(CHUNK * CHUNK).fill(NaN);
      let any = false;
      for (let y = 0; y < CHUNK; y++) {
        const sy = ty * CHUNK + y;
        if (sy >= ny) break;
        const x0 = tx * CHUNK, w = Math.min(CHUNK, nx - x0);
        const row = data.subarray(sy * nx + x0, sy * nx + x0 + w);
        chunk.set(row, y * CHUNK);
        if (!any) for (let k = 0; k < w; k++) if (row[k] === row[k]) { any = true; break; }
      }
      const k = (ty * cx + tx) * 2;
      if (!any) { index[k] = EMPTY; index[k + 1] = EMPTY; continue; }
      bitround(chunk, keepbits);
      const z = await gzip(new Uint8Array(chunk.buffer)); // float32 little-endian
      parts.push(z);
      index[k] = BigInt(offset);
      index[k + 1] = BigInt(z.length);
      offset += z.length;
    }
  }
  const idxBytes = new Uint8Array(index.buffer); // little-endian on every real platform
  const out = new Uint8Array(offset + idxBytes.length);
  let p = 0;
  for (const z of parts) { out.set(z, p); p += z.length; }
  out.set(idxBytes, p);
  return out;
}

// ---------- metadata ----------

export function rootGroupJson({ shapes, bounds, dx, dy, proj4, run, nLead }) {
  const [xMin, , , yMax] = bounds;
  return {
    zarr_format: 3,
    node_type: "group",
    attributes: {
      multiscales: {
        layout: shapes.map((shape, L) => ({
          asset: String(L),
          "spatial:shape": shape,
          // GDAL-style affine: x = c + a*col, y = f + e*row (north-up, so e < 0).
          "spatial:transform": [dx * 2 ** L, 0, xMin, 0, -dy * 2 ** L, yMax],
        })),
      },
      "spatial:dimensions": ["y", "x"],
      "spatial:registration": "pixel",
      "spatial:bbox": bounds,
      // zarr-layer gets the CRS from this string (passed as its proj4 option).
      "hrrr:proj4": proj4,
      "hrrr:run": run,
      "hrrr:lead_times": nLead,
    },
  };
}

export const groupJson = () => ({ zarr_format: 3, node_type: "group", attributes: {} });

// Surface fields are [lead_time, y, x]; upper-air fields add a level
// dimension, [lead_time, level, y, x], with one shard per (hour, level).
export function arrayJson({ shape, nLead, field }) {
  const [ny, nx] = shape;
  const shardY = Math.ceil(ny / CHUNK) * CHUNK, shardX = Math.ceil(nx / CHUNK) * CHUNK;
  const lv = field.levels ? [field.levels.length] : [];
  const one = field.levels ? [1] : [];
  return {
    zarr_format: 3,
    node_type: "array",
    shape: [nLead, ...lv, ny, nx],
    data_type: "float32",
    chunk_grid: { name: "regular", configuration: { chunk_shape: [1, ...one, shardY, shardX] } },
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    fill_value: "NaN",
    codecs: [{
      name: "sharding_indexed",
      configuration: {
        chunk_shape: [1, ...one, CHUNK, CHUNK],
        codecs: [
          { name: "bytes", configuration: { endian: "little" } },
          { name: "gzip", configuration: { level: 6 } },
        ],
        index_codecs: [{ name: "bytes", configuration: { endian: "little" } }],
        index_location: "end",
      },
    }],
    dimension_names: field.levels ? ["lead_time", "level", "y", "x"] : ["lead_time", "y", "x"],
    attributes: { long_name: field.label, units: field.units,
      ...(field.levels && { levels_mb: field.levels }) },
  };
}

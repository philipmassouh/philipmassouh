// Fields the pipeline converts and the viewer shows. Shared by both sides, so
// a field's units, reducer and colours live in one place.
//
// src picks a GRIB message out of a NOAA .idx: variable, level, and for
// accumulations the time window ("1h" = past hour, "run" = since the run
// started). file is which HRRR product holds it: "sfc" (wrfsfc) or "prs"
// (wrfprs, the pressure-level file).
//
// reduce is how the coarser pyramid levels summarise 2x2 blocks. Peaky fields
// (radar, precip, gusts) use max so storms don't fade when zoomed out.
// floor hides values below it (drawn transparent); dead hides |v| < dead
// (for fields centred on zero). levels marks an upper-air field: its array
// gets a level dimension and each (hour, level) is its own job. keepbits is how many
// float32 mantissa bits survive rounding before compression.

const K2F = (v) => (v - 273.15) * 1.8 + 32;
const K2C = (v) => v - 273.15;
const MS2MPH = (v) => v * 2.23694;

const WIND_STOPS = (k) => [
  [0, 255, 255, 255], [5 * k, 210, 230, 250], [10 * k, 140, 200, 240],
  [15 * k, 80, 180, 120], [20 * k, 170, 210, 60], [25 * k, 250, 220, 60],
  [30 * k, 250, 150, 40], [40 * k, 230, 60, 40], [50 * k, 180, 0, 80],
  [60 * k, 140, 0, 160], [80 * k, 255, 160, 255],
];

// Standard pressure levels converted from wrfprs (it has 40, every 25 mb).
export const PLEVELS = [1000, 925, 850, 700, 500, 300, 250, 200];

// Evenly spread a palette across [lo, hi].
const spread = (lo, hi, pal) => pal.map((c, i) => [+(lo + ((hi - lo) * i) / (pal.length - 1)).toFixed(1), ...c]);
const TEMP_PAL = [
  [120, 0, 130], [170, 110, 220], [60, 80, 200], [70, 160, 230], [190, 230, 250], [120, 200, 150],
  [60, 170, 80], [170, 210, 60], [250, 230, 70], [250, 170, 40], [230, 90, 30], [190, 20, 30],
];
const HGT_PAL = [
  [90, 0, 120], [60, 80, 200], [70, 160, 230], [120, 200, 150], [240, 230, 90], [250, 150, 40],
  [200, 40, 40], [120, 0, 40],
];
// Typical CONUS ranges per level: heights in dam, temperatures in °C.
const HGT_RANGE = { 1000: [-30, 50], 925: [30, 100], 850: [105, 165], 700: [260, 320],
  500: [492, 600], 300: [840, 980], 250: [960, 1100], 200: [1100, 1250] };
const TMP_RANGE = { 1000: [-30, 35], 925: [-30, 30], 850: [-30, 25], 700: [-35, 15],
  500: [-50, -5], 300: [-65, -30], 250: [-70, -35], 200: [-75, -40] };
const JET_STOPS = [
  [50, 200, 230, 250], [75, 120, 180, 240], [100, 60, 120, 220], [125, 120, 60, 200],
  [150, 200, 40, 160], [175, 240, 90, 90], [200, 250, 200, 80],
];

export const FIELDS = [
  {
    id: "radar", short: "Radar", label: "Composite reflectivity", units: "dBZ",
    file: "sfc", src: { var: "REFC", level: "entire atmosphere" },
    reduce: "max", floor: 5, keepbits: 8,
    stops: [
      [5, 4, 233, 231], [10, 4, 233, 231], [15, 1, 100, 250], [20, 2, 220, 30],
      [25, 1, 180, 10], [30, 0, 130, 0], [35, 253, 248, 2], [40, 229, 188, 0],
      [45, 253, 149, 0], [50, 253, 0, 0], [55, 200, 0, 0], [60, 160, 0, 0],
      [65, 248, 0, 253], [70, 170, 90, 210], [75, 255, 255, 255],
    ],
  },
  {
    id: "temp", short: "Temp", label: "Temperature, 2 m", units: "°F",
    file: "sfc", src: { var: "TMP", level: "2 m above ground" }, convert: K2F,
    reduce: "mean", keepbits: 10,
    stops: [
      [-30, 120, 0, 130], [-10, 170, 110, 220], [10, 60, 80, 200], [25, 70, 160, 230],
      [32, 190, 230, 250], [40, 120, 200, 150], [50, 60, 170, 80], [60, 170, 210, 60],
      [70, 250, 230, 70], [80, 250, 170, 40], [90, 230, 90, 30], [100, 190, 20, 30],
      [110, 120, 0, 40], [120, 230, 130, 200],
    ],
  },
  {
    id: "dewpt", short: "Dew", label: "Dewpoint, 2 m", units: "°F",
    file: "sfc", src: { var: "DPT", level: "2 m above ground" }, convert: K2F,
    reduce: "mean", keepbits: 10,
    stops: [
      [-10, 110, 80, 50], [20, 165, 125, 85], [35, 215, 195, 160], [45, 190, 225, 170],
      [55, 100, 200, 100], [65, 20, 150, 60], [70, 0, 110, 90], [75, 0, 80, 140],
      [80, 80, 0, 140],
    ],
  },
  {
    id: "wind", short: "Wind", label: "Wind, 10 m", units: "mph",
    file: "sfc",
    components: [
      { var: "UGRD", level: "10 m above ground" },
      { var: "VGRD", level: "10 m above ground" },
    ],
    combine: (u, v) => MS2MPH(Math.hypot(u, v)),
    reduce: "mean", keepbits: 9, stops: WIND_STOPS(1),
  },
  {
    id: "gust", short: "Gust", label: "Wind gust", units: "mph",
    file: "sfc", src: { var: "GUST", level: "surface" }, convert: MS2MPH,
    reduce: "max", keepbits: 9, stops: WIND_STOPS(1.5),
  },
  {
    id: "precip", short: "Precip", label: "Precip, past hour", units: "in",
    file: "sfc", src: { var: "APCP", level: "surface", kind: "acc", win: "1h" },
    convert: (v) => v / 25.4, reduce: "max", floor: 0.01, keepbits: 9,
    stops: [
      [0.01, 200, 240, 190], [0.05, 120, 210, 120], [0.1, 40, 160, 60], [0.25, 30, 110, 200],
      [0.5, 120, 70, 200], [0.75, 200, 40, 180], [1, 230, 30, 30], [1.5, 250, 140, 40],
      [2, 250, 230, 80], [3, 255, 255, 255],
    ],
  },
  {
    id: "snow", short: "Snow", label: "Snowfall, run total", units: "in",
    file: "sfc", src: { var: "ASNOW", level: "surface", kind: "acc", win: "run" },
    convert: (v) => v * 39.3701, reduce: "max", floor: 0.1, keepbits: 9,
    stops: [
      [0.1, 200, 220, 250], [1, 140, 180, 240], [3, 80, 130, 220], [6, 40, 70, 180],
      [12, 120, 60, 190], [18, 190, 60, 190], [24, 240, 120, 220], [36, 255, 220, 250],
    ],
  },
  {
    id: "cloud", short: "Cloud", label: "Cloud cover", units: "%",
    file: "sfc", src: { var: "TCDC", level: "entire atmosphere" },
    reduce: "mean", floor: 10, keepbits: 7,
    stops: [[10, 245, 245, 245], [40, 220, 220, 220], [80, 185, 185, 185], [100, 150, 150, 150]],
  },
  {
    id: "mslp", short: "Pres", label: "Sea-level pressure", units: "mb",
    file: "sfc", src: { var: "MSLMA", level: "mean sea level" }, convert: (v) => v / 100,
    reduce: "mean", keepbits: 14,
    stops: [
      [975, 120, 0, 130], [990, 90, 90, 220], [1000, 90, 170, 230], [1008, 200, 235, 240],
      [1013, 245, 245, 245], [1018, 250, 220, 150], [1025, 240, 150, 60], [1035, 200, 50, 40],
      [1045, 130, 0, 40],
    ],
  },
  {
    id: "cape", short: "CAPE", label: "Surface CAPE", units: "J/kg",
    file: "sfc", src: { var: "CAPE", level: "surface" },
    reduce: "max", floor: 100, keepbits: 8,
    stops: [
      [100, 40, 90, 180], [500, 60, 140, 230], [1000, 0, 200, 140], [2000, 240, 230, 60],
      [3000, 255, 140, 0], [4000, 255, 40, 0], [5000, 255, 0, 170], [6000, 120, 0, 120],
    ],
  },
  // Upper air, from the wrfprs file. One array per variable with a level
  // dimension; colour ranges shift with level (500 mb heights and 250 mb
  // heights live in different worlds), so stops are a function of level.
  {
    id: "hgt", short: "Hgt", label: "Geopotential height", units: "dam",
    file: "prs", src: { var: "HGT" }, convert: (v) => v / 10,
    levels: PLEVELS, defaultLevel: 500, reduce: "mean", keepbits: 14,
    stopsAt: (p) => spread(...HGT_RANGE[p], HGT_PAL),
  },
  {
    id: "tmp", short: "T aloft", label: "Temperature", units: "°C",
    file: "prs", src: { var: "TMP" }, convert: K2C,
    levels: PLEVELS, defaultLevel: 850, reduce: "mean", keepbits: 10,
    stopsAt: (p) => spread(...TMP_RANGE[p], TEMP_PAL),
  },
  {
    id: "rh", short: "RH", label: "Relative humidity", units: "%",
    file: "prs", src: { var: "RH" },
    levels: PLEVELS, defaultLevel: 700, reduce: "mean", keepbits: 7,
    stops: [
      [0, 150, 110, 60], [20, 200, 170, 120], [40, 235, 225, 200], [60, 245, 245, 245],
      [70, 170, 220, 160], [80, 90, 180, 90], [90, 20, 130, 60], [100, 0, 80, 70],
    ],
  },
  {
    id: "wspd", short: "Wind aloft", label: "Wind speed", units: "mph",
    file: "prs", components: [{ var: "UGRD" }, { var: "VGRD" }],
    combine: (u, v) => MS2MPH(Math.hypot(u, v)),
    levels: PLEVELS, defaultLevel: 250, reduce: "mean", keepbits: 9,
    stopsAt: (p) => (p >= 700 ? WIND_STOPS(1) : p >= 500 ? WIND_STOPS(1.5) : JET_STOPS),
    floorAt: (p) => (p >= 700 ? 15 : p >= 500 ? 30 : 50),
  },
  {
    id: "vvel", short: "Omega", label: "Vertical velocity (negative = rising)", units: "Pa/s",
    file: "prs", src: { var: "VVEL" },
    levels: PLEVELS, defaultLevel: 700, reduce: "mean", keepbits: 8, dead: 0.25,
    stops: [
      [-4, 120, 0, 60], [-2, 220, 30, 40], [-1, 250, 140, 60], [-0.25, 250, 220, 160],
      [0, 255, 255, 255], [0.25, 190, 220, 250], [1, 90, 150, 230], [2, 30, 70, 190], [4, 20, 20, 110],
    ],
  },
  {
    id: "absv", short: "Vort", label: "Absolute vorticity", units: "10⁻⁵/s",
    file: "prs", src: { var: "ABSV" }, convert: (v) => v * 1e5,
    levels: PLEVELS, defaultLevel: 500, reduce: "mean", floor: 12, keepbits: 8,
    stops: [
      [12, 250, 240, 150], [18, 250, 200, 70], [24, 245, 130, 40], [30, 220, 50, 40],
      [40, 170, 0, 90], [50, 110, 0, 140], [70, 255, 160, 255],
    ],
  },
];

export const FIELD_BY_ID = Object.fromEntries(FIELDS.map((f) => [f.id, f]));

// Colours and floor for a field at a level (level ignored for surface fields).
export const stopsFor = (f, level) => (f.stopsAt ? f.stopsAt(level) : f.stops);
export const floorFor = (f, level) => (f.floorAt ? f.floorAt(level) : f.floor);
// The GRIB .idx entry to fetch for a field component at a level.
export const srcAt = (src, level) => (level ? { ...src, level: `${level} mb` } : src);

// Hourly runs forecast 18 hours; the 00/06/12/18Z runs go to 48.
export const maxFhr = (hour) => (hour % 6 === 0 ? 48 : 18);

// "2026121318" <-> { date: "20261213", hour: 18 }
export const runId = ({ date, hour }) => `${date}${String(hour).padStart(2, "0")}`;
export const parseRunId = (id) => ({ date: id.slice(0, 8), hour: +id.slice(8, 10) });

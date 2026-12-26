/**
 * CytoCount: Pure JavaScript / Float32Array On-Device Hemocytometer CV Engine
 * Runs 100% client-side inside a Web Worker (or Node.js for benchmarking).
 * Zero external dependencies, deterministic, offline-first.
 */

/** Version written into results and exports. Same number as in pyproject.toml. */
import { filterBokehCells } from "./bokeh-refiner.js";

export const ENGINE_VERSION = "2.9.0";

// The constants below, down to CELL_PROFILES, are those of contract/spec.json, which all engines share.

/** Codes of everything that can be wrong with a count, in the order in which they are listed. */
export const WARNING_CODES = Object.freeze([
  "SCALE_ESTIMATED", "SCALE_AMBIGUOUS", "FOCUS_FAIL", "FOCUS_SOFT", "CROWDING_SATURATED", "CROWDING_CAUTION",
  "PACKING_HIGH", "CLIPPED_GRID", "PARTIAL_GRID", "UNEVEN_SQUARES", "LOW_COUNT", "RULING_ARTIFACTS",
  "LARGE_AREA_IGNORED", "SMALL_CELL_RES", "INVERTED_PHASE", "VIABILITY_UNAVAILABLE", "GLARE_HIGH", "UNEVEN_LIGHTING",
]);
/** The given codes in that order, without repeats. */
const listCodes = (codes) => WARNING_CODES.filter((code) => codes.has(code));

/** Whether a count lies in the range that can be counted well. This says nothing about the photo, unlike qc_status. */
export const RANGE_STATUSES = Object.freeze(["none", "low_severe", "low_caution", "optimal", "crowded", "saturated"]);
export const RANGE_THRESHOLDS = Object.freeze({
  low_severe_n: 30,
  low_caution_n: 100,
  unexplained_caution_pct: 5.0,
  unexplained_saturated_pct: 10.0,
  occupied_caution_pct: 45.0,
  packing_caution: 0.15,
  packing_high: 0.25,
  large_blob_saturated_fov: 0.05,
});

/**
 * Counting chambers. `depth_mm` sets the counted volume. `ruling_um` is the finest regular ruling used for
 * auto-calibration, with two values when the axes differ. `center_ruling` marks chambers whose center square
 * is ruled every 0.2 and 0.05 mm instead. `double_line_um` is the distance between the two lines of a pair, where
 * squares are separated by pairs of lines and the pattern repeats every 0.25 mm. Countess 3 slides have no ruling:
 * without a manual scale the whole frame is counted at `default_px_per_micron`, which holds for a frame of
 * `default_image_size`.
 */
export const CHAMBER_SPECS = {
  neubauer_improved: { label: "Neubauer Improved", depth_mm: 0.1, ruling_um: [250], center_ruling: true },
  burker: { label: "Bürker", depth_mm: 0.1, ruling_um: [250], double_line_um: 50 },
  burker_turk: { label: "Bürker-Türk", depth_mm: 0.1, ruling_um: [250], center_ruling: true, double_line_um: 50 },
  fuchs_rosenthal: { label: "Fuchs-Rosenthal", depth_mm: 0.2, ruling_um: [250] },
  malassez: { label: "Malassez", depth_mm: 0.2, ruling_um: [200, 250] },
  makler: { label: "Makler", depth_mm: 0.01, ruling_um: [100] },
  kova: { label: "KOVA Glasstic", depth_mm: 0.1, ruling_um: [1000 / 3] },
  countess_3: {
    label: "Countess 3 slide", depth_mm: 0.1, ruling_um: [],
    default_px_per_micron: 1.1481, default_image_size: [2592, 1944], default_grid_mode: "free_fov", default_dilution: 1,
  },
};
/** Ruling to look for. Whatever is found on a slide without any is read as the most common one. */
const rulingsOf = (chamber) => (chamber.ruling_um.length ? chamber.ruling_um : [250]);
const chamberSpec = (type) => CHAMBER_SPECS[type] || CHAMBER_SPECS.neubauer_improved;

/** Cells/mL per cell on 1 mm², by chamber. Kept for existing callers; derived from CHAMBER_SPECS. */
export const CHAMBER_FACTORS = Object.fromEntries(
  Object.entries(CHAMBER_SPECS).map(([key, c]) => [key, { depthMm: c.depth_mm, factorPerMl: 1000 / c.depth_mm, label: c.label }])
);

/** Counting squares per side and their size, by grid mode. free_fov counts the whole frame. */
export const GRID_LAYOUTS = {
  single_square_1mm: { n: 1, squareUm: 1000, defaults: [0] },
  full_grid_3mm: { n: 3, squareUm: 1000, defaults: [0, 2, 6, 8] },
  center_5x5_1mm: { n: 5, squareUm: 200, defaults: [0, 4, 12, 20, 24] },
  free_fov: { n: 1, squareUm: 1000, defaults: [0] },
};

/** Settings for a kind of sample. `beta` marks those not yet checked against manual counts. */
export const CELL_PROFILES = Object.fromEntries([
  ["cell_line", "Cell line", false, 6, 34, 14],
  ["pbmc_mixed", "PBMC / mixed", false, 4, 24, 7.5],
  ["large_primary", "Large / primary", false, 10, 50, 20, { min_circularity: 0.3, min_solidity: 0.58, max_aspect_ratio: 2.8 }],
  ["small_yeast", "Small / yeast", true, 3, 12, 5],
  ["nuclei", "Nuclei (total)", false, 4, 16, 8, { stain_semantics: "stained_is_target", viability_applicable: false }],
].map(([key, label, beta, min, max, expected, own]) => [key, {
  label, beta, min_cell_diameter_um: min, max_cell_diameter_um: max, expected_diameter_um: expected,
  min_circularity: 0.42, min_solidity: 0.68, max_aspect_ratio: 2.1, stain_semantics: "trypan_live_dead", viability_applicable: true, ...own,
}]));
const gridLayout = (mode) => GRID_LAYOUTS[mode] || GRID_LAYOUTS.single_square_1mm;

/** Squares to count. Another mode's default is a leftover from switching modes, not a choice. */
function resolveSelectedSquares(selected, mode) {
  const { n, defaults } = gridLayout(mode);
  if (n === 1) return defaults;
  const chosen = [...new Set(selected || [])].sort((a, b) => a - b);
  const leftover = Object.values(GRID_LAYOUTS).some((g) => g.n > 1 && g.n !== n && g.defaults.join() === chosen.join());
  const valid = leftover ? [] : chosen.filter((i) => Number.isInteger(i) && i >= 0 && i < n * n);
  return valid.length ? valid : defaults;
}

/** A square with less than this fraction in view is clipped. */
const MIN_COVERAGE = 0.92;
/** Smallest visible fraction used as a divisor, so a sliver cannot blow up the concentration. */
const MIN_EFFECTIVE_COVERAGE = 0.05;

/**
 * Squares to count once clipping is known. Hand-picked squares are kept even when clipped, and weighted by
 * their visible area. The default squares, and the sub-squares of a partial grid, skip clipped ones.
 */
function squaresToCount(selected, cal, coverages) {
  const intact = coverages.map((_, i) => i).filter((i) => coverages[i] >= MIN_COVERAGE);
  const mostVisible = () => {
    const best = Math.max(...coverages);
    return coverages.map((_, i) => i).filter((i) => coverages[i] >= best * 0.5);
  };
  if (cal.is_partial_grid) {
    if (!intact.length) return mostVisible();
    const chosen = [...new Set(selected || [])].sort((a, b) => a - b);
    // A list equal to a grid mode's default was filled in automatically, not chosen.
    const automatic = Object.values(GRID_LAYOUTS).some((g) => g.n > 1 && g.defaults.join() === chosen.join());
    const valid = automatic ? [] : chosen.filter((i) => intact.includes(i));
    return valid.length ? valid : intact;
  }
  const { n, defaults } = gridLayout(cal.grid_mode);
  if (n === 1) return defaults;
  const squares = resolveSelectedSquares(selected, cal.grid_mode);
  if (squares.join() !== defaults.join()) {
    const inView = squares.filter((i) => coverages[i] > 0);
    if (inView.length) return inView;
  }
  if (!intact.length) return mostVisible();
  // One corner left is too little to go on.
  const corners = [0, n - 1, n * (n - 1), n * n - 1].filter((i) => intact.includes(i));
  return corners.length >= 2 ? defaults.filter((i) => intact.includes(i)) : intact;
}

export function defaultParams(overrides = {}) {
  return {
    min_cell_diameter_um: 6.0,
    max_cell_diameter_um: 34.0,
    sensitivity: 0.55,
    min_circularity: 0.42,
    min_solidity: 0.68,
    max_aspect_ratio: 2.1,
    split_clumps: true,
    nms_iou_threshold: 0.38,
    blue_hue_min: 188.0,
    blue_hue_max: 268.0,
    min_blue_saturation: 0.12,
    blue_lab_b_threshold: -4.5,
    blue_excess_threshold: 0.035,
    grid_mode: "single_square_1mm",
    chamber_type: "neubauer_improved",
    custom_depth_mm: null, // when > 0, replaces the chamber's own depth
    dilution_factor: 2.0,
    enable_grid_suppression: true,
    auto_deskew: true,
    manual_px_per_micron: null,
    selected_squares: null,
    max_processing_dim: 1200,
    min_focus_score: 25.0,
    max_glare_ratio: 0.12,
    cell_profile: "cell_line", // a key of CELL_PROFILES; its settings are the other ones here
    expected_diameter_um: 14.0,
    stain_semantics: "trypan_live_dead", // or "stained_is_target", as for nuclei: all are counted, without viability
    viability_applicable: true,
    enable_bokeh_filter: false, // optional on-device lightweight ML bokeh refiner
    use_coarse_log: true, // large cells are searched for at half the resolution
    ...overrides,
  };
}

/** Working resolution allowed for the 3x3 mm grid, where a cell is only a few pixels wide at the default. */
const FULL_GRID_PROCESSING_DIM = 2048;
/** Small-cell profiles (PBMC, yeast, nuclei) keep up to 2400 px so 7-8 µm cells are not downscaled below ~5.5 px. */
const SMALL_CELL_PROCESSING_DIM = 2400;
const SMALL_CELL_DIAMETER_UM = 9.0;
/** Below this many working pixels across, cells start to be missed. A 10x phone photo at 1600 px has 6.8 or more. */
const MIN_CELL_WORK_PX = 6.5;
/** Below this many, the color of a cell cannot be told from that of its rim, so viability is withheld. */
const MIN_STAIN_WORK_PX = 5.5;

const isPositive = (v) => Number.isFinite(v) && v > 0;
/** Limits of what is accepted. Beyond them the arithmetic overflows, and nothing real lies there. */
const SCALE_RANGE = [1e-4, 1e12]; // px/µm
const DEPTH_RANGE_MM = [1e-4, 100];
const DILUTION_RANGE = [1e-4, 1e9];

/** Replaces settings no analysis can run with. Returns the usable parameters and one warning per change. */
function sanitizeParams(input) {
  const params = { ...input };
  const base = defaultParams();
  const warnings = [];
  const number = (key) => (params[key] === null || params[key] === "" ? NaN : Number(params[key]));
  const fix = (key, value, label) => {
    warnings.push(`Invalid ${label} (${params[key]}); using ${value}.`);
    params[key] = value;
  };

  const sensitivity = number("sensitivity");
  if (!Number.isFinite(sensitivity)) fix("sensitivity", base.sensitivity, "sensitivity");
  else if (sensitivity < 0 || sensitivity > 1) fix("sensitivity", Math.max(0, Math.min(1, sensitivity)), "sensitivity");
  else params.sensitivity = sensitivity;

  const min = number("min_cell_diameter_um");
  if (isPositive(min)) params.min_cell_diameter_um = min;
  else fix("min_cell_diameter_um", base.min_cell_diameter_um, "minimum cell diameter");
  const max = number("max_cell_diameter_um");
  if (max > params.min_cell_diameter_um && Number.isFinite(max)) params.max_cell_diameter_um = max;
  else fix("max_cell_diameter_um", Math.max(base.max_cell_diameter_um, 2 * params.min_cell_diameter_um), "maximum cell diameter");

  if (params.manual_px_per_micron !== null && params.manual_px_per_micron !== undefined) {
    const scale = number("manual_px_per_micron");
    const isUsable = scale >= SCALE_RANGE[0] && scale <= SCALE_RANGE[1];
    if (!isUsable) warnings.push(`Invalid scale (${params.manual_px_per_micron} px/µm) ignored.`);
    params.manual_px_per_micron = isUsable ? scale : null;
  }
  if (!isPositive(number("expected_diameter_um"))) fix("expected_diameter_um", base.expected_diameter_um, "expected cell diameter");
  else params.expected_diameter_um = number("expected_diameter_um");
  if (!Object.hasOwn(CELL_PROFILES, params.cell_profile ?? "")) params.cell_profile = base.cell_profile;
  if (!["trypan_live_dead", "stained_is_target"].includes(params.stain_semantics)) params.stain_semantics = base.stain_semantics;
  params.viability_applicable = params.viability_applicable !== false && params.stain_semantics !== "stained_is_target";
  params.use_coarse_log = params.use_coarse_log !== false;
  const dim = number("max_processing_dim");
  params.max_processing_dim = isPositive(dim) ? Math.max(64, Math.round(dim)) : base.max_processing_dim;
  // Dilution and depth are checked where they are used, because recounting an edited result goes there directly.
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "number" && key !== "dilution_factor" && !Number.isFinite(number(key))) fix(key, value, key.replaceAll("_", " "));
  }
  return { params, warnings };
}

/** Dilution to compute with, and whether the given one was unusable. */
function resolveDilution(value) {
  const dilution = value === null || value === "" ? NaN : Number(value);
  if (!isPositive(dilution)) return { dilution: 1, invalid: true };
  const usable = Math.max(DILUTION_RANGE[0], Math.min(DILUTION_RANGE[1], dilution));
  return { dilution: usable, invalid: usable !== dilution };
}

/** Depth in mm that replaces the chamber's own, or null, and whether one was given that cannot be used. */
function resolveCustomDepth(value) {
  if (value === null || value === undefined || value === "") return { customDepth: null, invalid: false };
  const depth = Number(value), usable = depth >= DEPTH_RANGE_MM[0] && depth <= DEPTH_RANGE_MM[1];
  return { customDepth: usable ? depth : null, invalid: !usable && depth !== 0 };
}

/**
 * Scale of a slide without rulings, in px/µm. Only an image with the proportions of the camera frame, either way
 * up, is taken for a resized one. Any other shape is a crop, which keeps the scale of the camera.
 */
function defaultScaleFor({ default_px_per_micron: scale, default_image_size: [frameW, frameH] }, width, height) {
  const long = Math.max(width, height), short = Math.min(width, height);
  if (!(short > 0) || Math.abs(long / short / (frameW / frameH) - 1) > 0.01) return scale;
  const ratio = long / frameW;
  return Math.abs(ratio - 1) < 0.002 ? scale : scale * ratio;
}

/**
 * Settings for one image: `params` plus what follows from the image and the chamber. These are not returned
 * with the result, because they would then carry over to the next photo.
 */
function settingsForImage(params, width, height) {
  const used = { ...params };
  const chamber = chamberSpec(params.chamber_type);
  if (chamber.default_px_per_micron && !params.manual_px_per_micron) {
    // A Countess slide has no ruling, so there is nothing to detect, straighten or remove.
    used.grid_mode = chamber.default_grid_mode;
    used.manual_px_per_micron = defaultScaleFor(chamber, width, height);
    used.enable_grid_suppression = false;
    used.auto_deskew = false;
  }
  if (params.max_processing_dim >= defaultParams().max_processing_dim) {
    if (used.grid_mode === "full_grid_3mm") {
      used.max_processing_dim = Math.max(params.max_processing_dim, FULL_GRID_PROCESSING_DIM);
    } else if (used.expected_diameter_um <= SMALL_CELL_DIAMETER_UM) {
      used.max_processing_dim = Math.max(params.max_processing_dim, SMALL_CELL_PROCESSING_DIM);
    }
  }
  return used;
}

/** Checked settings: `params` as the user means them, `used` with what the image and the chamber add, and one warning per change. */
function settle(userParams, width, height) {
  const { params, warnings } = sanitizeParams(defaultParams(userParams));
  return { params, used: settingsForImage(params, width, height), warnings };
}

// ---------- Fast Math & Array Primitives ----------

function medianFloat(arr) {
  const n = arr.length;
  if (n === 0) return 0;
  const s = new Float32Array(arr), mid = n >> 1;
  if (n < 4096) s.sort(); else partition(s, mid);
  if (n & 1) return s[mid];
  let below = s[mid - 1];
  if (n >= 4096) for (let i = 0; i < mid; i++) if (s[i] > below) below = s[i];
  return 0.5 * (below + s[mid]);
}

/** Reorders `a` until `a[k]` is what it would be once sorted, with nothing larger before it. */
function partition(a, k) {
  let lo = 0, hi = a.length - 1;
  while (lo < hi) {
    const pivot = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) { const t = a[i]; a[i++] = a[j]; a[j--] = t; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else return;
  }
}

function medianNumber(arr) {
  const n = arr.length;
  if (n === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return (n & 1) ? s[n >> 1] : 0.5 * (s[(n >> 1) - 1] + s[n >> 1]);
}

function percentileSorted(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

export function resizeBilinear(src, w, h, nw, nh) {
  if (w === nw && h === nh) return new Float32Array(src);
  const out = new Float32Array(nw * nh);
  const sx = w / Math.max(nw, 1);
  const sy = h / Math.max(nh, 1);
  for (let y = 0; y < nh; y++) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(fy)));
    const y1 = Math.min(h - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const row0 = y0 * w;
    const row1 = y1 * w;
    const dstRow = y * nw;
    for (let x = 0; x < nw; x++) {
      const fx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(fx)));
      const x1 = Math.min(w - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const top = src[row0 + x0] * (1 - wx) + src[row0 + x1] * wx;
      const bot = src[row1 + x0] * (1 - wx) + src[row1 + x1] * wx;
      out[dstRow + x] = top * (1 - wy) + bot * wy;
    }
  }
  return out;
}

export function gaussianBlur(src, w, h, sigma) {
  if (sigma <= 0.1 || w <= 1 || h <= 1) return new Float32Array(src);
  const radius = Math.max(1, Math.ceil(sigma * 2.3));
  const kLen = radius * 2 + 1;
  const kernel = new Float32Array(kLen);
  const denom = 2 * sigma * sigma;
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / denom);
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kLen; i++) kernel[i] /= sum;

  const tmp = new Float32Array(w * h);
  const line = new Float64Array(w + 2 * radius); // one row with its edge pixels repeated
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < line.length; x++) line[x] = src[row + Math.max(0, Math.min(w - 1, x - radius))];
    for (let x = 0; x < w; x++) {
      let acc = line[x + radius] * kernel[radius];
      for (let k = 0; k < radius; k++) acc += (line[x + k] + line[x + kLen - 1 - k]) * kernel[k];
      tmp[row + x] = acc;
    }
  }

  // Whole rows at a time, which keeps the memory access sequential.
  const out = new Float32Array(w * h);
  const sums = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) sums[x] = tmp[y * w + x] * kernel[radius];
    for (let k = 1; k <= radius; k += 2) { // two distances per pass
      const above = Math.max(0, y - k) * w, below = Math.min(h - 1, y + k) * w, weight = kernel[radius + k];
      if (k === radius) {
        for (let x = 0; x < w; x++) sums[x] += (tmp[above + x] + tmp[below + x]) * weight;
        break;
      }
      const above2 = Math.max(0, y - k - 1) * w, below2 = Math.min(h - 1, y + k + 1) * w, weight2 = kernel[radius + k + 1];
      for (let x = 0; x < w; x++) sums[x] = sums[x] + (tmp[above + x] + tmp[below + x]) * weight + (tmp[above2 + x] + tmp[below2 + x]) * weight2;
    }
    out.set(sums, y * w);
  }
  return out;
}

function negativeScaleNormalizedLoG(src, w, h, sigma) {
  const blurred = gaussianBlur(src, w, h, sigma);
  const out = new Float32Array(w * h);
  const s2 = sigma * sigma;
  if (w < 3 || h < 3) return out;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    const up = row - w;
    const dn = row + w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const lap = blurred[up + x] + blurred[dn + x] + blurred[idx - 1] + blurred[idx + 1] - 4 * blurred[idx];
      out[idx] = -s2 * lap;
    }
  }
  return out;
}

/** The same at half the resolution once the scale is coarse enough for that to make no difference. */
function coarseLoG(src, w, h, sigma, shared = {}) {
  const hw = w >> 1, hh = h >> 1;
  if (sigma < 2.6 || hw < 16 || hh < 16) return negativeScaleNormalizedLoG(src, w, h, sigma);
  shared.half ??= resizeBilinear(src, w, h, hw, hh); // calls for the same image pass the same object
  return resizeBilinear(negativeScaleNormalizedLoG(shared.half, hw, hh, sigma / 2), hw, hh, w, h);
}

function erodeMask(mask, w, h, iterations = 1) {
  let cur = mask;
  for (let it = 0; it < iterations; it++) {
    const next = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        if (cur[i] && cur[i - 1] && cur[i + 1] && cur[i - w] && cur[i + w]) {
          next[i] = 1;
        }
      }
    }
    cur = next;
  }
  return cur;
}

function dilateMask(mask, w, h, iterations = 1) {
  let cur = mask;
  for (let it = 0; it < iterations; it++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const i = row + x;
        if (
          cur[i] ||
          (x > 0 && cur[i - 1]) ||
          (x + 1 < w && cur[i + 1]) ||
          (y > 0 && cur[i - w]) ||
          (y + 1 < h && cur[i + w])
        ) {
          next[i] = 1;
        }
      }
    }
    cur = next;
  }
  return cur;
}

// ---------- Color Conversions ----------

export function rgbToHsv(r, g, b) {
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const delta = maxC - minC;
  let h = 0;
  if (delta > 1e-6) {
    if (maxC === r) h = 60 * (((g - b) / delta) % 6);
    else if (maxC === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
    if (h < 0) h += 360;
  }
  const s = maxC > 1e-6 ? delta / maxC : 0;
  return [h, s, maxC];
}

export function rgbToLab(r, g, b) {
  const pivot = (c) => {
    const x = Math.max(0, Math.min(1, c));
    return x > 0.04045 ? Math.pow((x + 0.055) / 1.055, 2.4) : x / 12.92;
  };
  const lr = pivot(r), lg = pivot(g), lb = pivot(b);
  const x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const y = (0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb) / 1.00000;
  const z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(Math.max(0, t)) : (903.3 * t + 16) / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function circularMeanDeg(hues) {
  if (!hues.length) return 0;
  let s = 0, c = 0;
  for (let i = 0; i < hues.length; i++) {
    const rad = (hues[i] * Math.PI) / 180;
    s += Math.sin(rad);
    c += Math.cos(rad);
  }
  let deg = (Math.atan2(s, c) * 180) / Math.PI;
  return deg < 0 ? deg + 360 : deg;
}

// ---------- Stage 1: Preprocessing ----------

function preprocessRGBA(rgba, origW, origH, maxDim, average = false) {
  const longSide = Math.max(origW, origH);
  let scale = 1.0;
  let w = origW, h = origH;
  if (longSide > maxDim) {
    scale = maxDim / longSide;
    w = Math.max(1, Math.round(origW * scale));
    h = Math.max(1, Math.round(origH * scale));
  }

  // Averaging blocks of pixels first keeps the noise and the fine line edges of a large photo from aliasing.
  const bin = average ? Math.max(1, Math.floor(1 / scale)) : 1;
  const [r0, g0, b0] = colorPlanes(rgba, origW, origH, bin);
  const fit = (plane) => (scale < 1 ? resizeBilinear(plane, Math.floor(origW / bin), Math.floor(origH / bin), w, h) : plane);
  const r = fit(r0), g = fit(g0), b = fit(b0);

  const count = w * h;
  const luma = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    luma[i] = 0.2126 * r[i] + 0.7152 * g[i] + 0.0722 * b[i];
  }

  // Eyepiece FOV vignette detection
  const { fovMask, vignetteDetected, circle: fovCircle } = detectEyepieceFOV(luma, w, h);
  let fovOn = 0;
  for (let i = 0; i < count; i++) fovOn += fovMask[i];
  const fovCoverage = fovOn / Math.max(count, 1);

  const isGrayscale = detectGrayscale(rgba, origW, origH, fovMask, w, h);

  // Downsampled normalized flat-field illumination correction
  const { illum, flatR, flatG, flatB, flatLuma, uniformity } = flatField(r, g, b, luma, fovMask, w, h);

  const falseColor = findFalseColor(r, g, b, flatLuma, fovMask, w, h);

  // Focus & glare QC
  const focusScore = computeFocusScore(flatLuma, fovMask, w, h);
  let glareCount = 0;
  for (let i = 0; i < count; i++) {
    if (fovMask[i] && luma[i] >= 0.98) glareCount++;
  }
  const glareRatio = fovOn > 0 ? Math.round((glareCount / fovOn) * 10000) / 10000 : 0;

  return {
    w, h, origW, origH, scale,
    luma, flatR, flatG, flatB, flatLuma, illum, falseColor,
    fovMask, vignetteDetected, fovCircle, fovCoverage,
    focusScore, glareRatio, uniformity, isGrayscale, isCrop: average,
  };
}

/** Channel value from which the sensor counts as saturated. */
const SATURATED = 0.985;
/** Below this ratio of the weakest to the strongest channel, the light has a clear tint. */
const CLEAR_TINT_RATIO = 0.87;

/**
 * Pixels whose color means nothing. Where a channel saturates, the others catch up: under a warm lamp a bright
 * live core clips in red and looks blue. JPEG also stores color more coarsely than brightness, so with a tinted
 * lamp every bright spot shifts to blue. Stain only darkens, so what is brighter than the glass can be left out.
 */
function findFalseColor(r, g, b, flatLuma, fovMask, w, h) {
  const top = new Float32Array(w * h);
  const mids = [r, g, b].map((plane) => {
    const seen = [];
    for (let i = 0; i < plane.length; i += 7) if (fovMask[i]) seen.push(plane[i]);
    return medianFloat(seen);
  });
  let any = false;
  for (let i = 0; i < top.length; i++) { top[i] = Math.max(r[i], g[i], b[i]); if (top[i] >= SATURATED) any = true; }
  let mask = new Uint8Array(w * h);
  if (any) {
    const smooth = gaussianBlur(top, w, h, 1);
    for (let i = 0; i < mask.length; i++) mask[i] = smooth[i] >= SATURATED ? 1 : 0;
    mask = dilateMask(mask, w, h, 1);
  }
  if (Math.min(...mids) < CLEAR_TINT_RATIO * Math.max(...mids)) for (let i = 0; i < mask.length; i++) if (flatLuma[i] > 1.02) mask[i] = 1;
  return mask;
}

/** Red, green and blue as 0..1 planes, averaged over blocks of `bin` x `bin` pixels. */
function colorPlanes(rgba, w, h, bin) {
  const bw = Math.floor(w / bin), bh = Math.floor(h / bin), k = 1 / (255 * bin * bin);
  const planes = [0, 1, 2].map(() => new Float32Array(bw * bh));
  const [r, g, b] = planes;
  for (let y = 0; y < bh * bin; y++) {
    const row = Math.floor(y / bin) * bw;
    let p = y * w * 4;
    for (let x = 0; x < bw; x++) {
      let sr = 0, sg = 0, sb = 0;
      for (let j = 0; j < bin; j++, p += 4) { sr += rgba[p]; sg += rgba[p + 1]; sb += rgba[p + 2]; }
      r[row + x] += sr * k; g[row + x] += sg * k; b[row + x] += sb * k;
    }
  }
  return planes;
}

/**
 * True when the raw pixels inside the field of view carry no color of their own: either the channels are
 * equal (99th percentile spread <= 3/255), or the whole image has one clear tint, as from a green filter or
 * a colored monochrome camera, and nothing is left once that tint is divided out.
 */
function detectGrayscale(rgba, origW, origH, fovMask, w, h) {
  const step = Math.max(1, Math.floor(Math.sqrt((origW * origH) / 250000)));
  const samples = [];
  const hist = new Uint32Array(256);
  const channels = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let y = 0; y < origH; y += step) {
    const maskRow = Math.min(h - 1, Math.floor((y * h) / origH)) * w;
    for (let x = 0; x < origW; x += step) {
      if (!fovMask[maskRow + Math.min(w - 1, Math.floor((x * w) / origW))]) continue;
      const p = (y * origW + x) * 4;
      samples.push(p);
      hist[Math.max(rgba[p], rgba[p + 1], rgba[p + 2]) - Math.min(rgba[p], rgba[p + 1], rgba[p + 2])]++;
      for (let c = 0; c < 3; c++) channels[c][rgba[p + c]]++;
    }
  }
  const n = samples.length;
  if (!n) return false;
  if (hist[0] + hist[1] + hist[2] + hist[3] >= 0.99 * n) return true;

  const quantile = (counts, q) => {
    let seen = 0;
    for (let v = 0; v < 256; v++) { seen += counts[v]; if (seen >= q * n) return v; }
    return 255;
  };
  // A channel that stays black says nothing about color. If only one is lit, the image is monochrome.
  const lit = [0, 1, 2].filter((c) => quantile(channels[c], 0.99) > 8);
  if (lit.length < 2) return true;
  const mid = channels.map((counts) => Math.max(1, quantile(counts, 0.5)));
  const brightest = Math.max(...mid), dimmest = Math.min(...lit.map((c) => mid[c]));
  // Ordinary lamp light is a weak tint, and says nothing about whether the camera sees color.
  if (lit.length === 3 && dimmest > 0.8 * brightest) return false;
  // A halogen lamp turned down is a stronger one, but red, green and blue then fall off the way a glowing
  // filament does. With nothing but live cells in view, that is all the color there is.
  const [redMid, greenMid, blueMid] = mid;
  if (lit.length === 3 && redMid > greenMid && greenMid > blueMid) {
    const falloff = Math.log(redMid / blueMid) / Math.log(redMid / greenMid);
    if (falloff > 1.4 && falloff < 6) return false;
  }
  const tolerance = 0.015 + 2.5 / dimmest; // the second term is rounding and noise of a dim channel
  let colored = 0;
  for (const p of samples) {
    let lo = Infinity, hi = -Infinity;
    for (const c of lit) { const v = rgba[p + c] / mid[c]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo > tolerance) colored++;
  }
  return colored <= 0.01 * n;
}

function detectEyepieceFOV(luma, w, h) {
  const count = w * h;
  const center = [];
  const y0 = h >> 2, y1 = (h * 3) >> 2;
  const x0 = w >> 2, x1 = (w * 3) >> 2;
  for (let y = y0; y < y1; y += 2) {
    const row = y * w;
    for (let x = x0; x < x1; x += 2) center.push(luma[row + x]);
  }
  const centerMed = medianFloat(center);

  const cs = Math.min(w, h, Math.max(8, Math.floor(Math.min(w, h) / 12)));
  const corners = [];
  for (let y = 0; y < cs; y++) {
    for (let x = 0; x < cs; x++) {
      corners.push(
        luma[y * w + x],
        luma[y * w + (w - 1 - x)],
        luma[(h - 1 - y) * w + x],
        luma[(h - 1 - y) * w + (w - 1 - x)]
      );
    }
  }
  const cornerMed = medianFloat(corners);
  const dimCenter = centerMed < 0.12, litCorners = cornerMed > centerMed * 0.52;
  // Stray light can brighten the corners around an eyepiece view. Its dark rim still gives it away.
  const ringed = dimCenter || litCorners ? findRingedCircle(luma, w, h) : null;
  if (ringed) {
    const mask = new Uint8Array(count);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) if ((x - ringed.cx) ** 2 + (y - ringed.cy) ** 2 <= ringed.r * ringed.r) mask[y * w + x] = 1;
    }
    return { fovMask: mask, vignetteDetected: true, circle: ringed };
  }
  if (dimCenter || litCorners) {
    const all = new Uint8Array(count);
    all.fill(1);
    return { fovMask: all, vignetteDetected: false, circle: null };
  }

  const sw = Math.max(16, w >> 2);
  const sh = Math.max(16, h >> 2);
  const small = resizeBilinear(luma, w, h, sw, sh);
  const smooth = gaussianBlur(small, sw, sh, Math.max(1.5, Math.min(sw, sh) / 40));
  const thresh = Math.max(0.08, centerMed * 0.32);
  const raw = new Uint8Array(sw * sh);
  for (let i = 0; i < raw.length; i++) raw[i] = smooth[i] > thresh ? 1 : 0;

  const mask = new Uint8Array(count);
  const circle = fitEyepieceCircle(raw, sw, sh, luma, w, h) || findRingedCircle(luma, w, h);
  if (circle) {
    let inside = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if ((x - circle.cx) ** 2 + (y - circle.cy) ** 2 <= circle.r * circle.r) { mask[y * w + x] = 1; inside++; }
      }
    }
    if (inside / count >= 0.15) return { fovMask: mask, vignetteDetected: true, circle };
    mask.fill(0);
  }

  const eroded = erodeMask(raw, sw, sh, Math.max(1, Math.floor(Math.min(sw, sh) / 55)));
  let on = 0;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(sw - 1, Math.floor((x * sw) / w));
      const v = eroded[sy * sw + sx];
      mask[y * w + x] = v;
      on += v;
    }
  }
  if (on / count < 0.15) {
    mask.fill(1);
    return { fovMask: mask, vignetteDetected: false, circle: null };
  }
  return { fovMask: mask, vignetteDetected: true, circle: null };
}

/**
 * Circle { cx, cy, r } in working px around a view that is closed in by a dark rim, however bright the image
 * is beyond it, or null. Looking outward from the center, the brightness must drop to under half at the same
 * circle in most directions.
 */
function findRingedCircle(luma, w, h) {
  const f = Math.max(1, Math.min(w, h) / 240), sw = Math.round(w / f), sh = Math.round(h / f), side = Math.min(sw, sh);
  const small = gaussianBlur(resizeBilinear(luma, w, h, sw, sh), sw, sh, 1.2);
  const RAYS_OUT = 120, gap = Math.max(3, side * 0.035);
  const edges = [];
  let inFrame = 0;
  for (let k = 0; k < RAYS_OUT; k++) {
    const ux = Math.cos((2 * Math.PI * k) / RAYS_OUT), uy = Math.sin((2 * Math.PI * k) / RAYS_OUT);
    const at = (t) => {
      const x = Math.round(sw / 2 + t * ux), y = Math.round(sh / 2 + t * uy);
      return x < 0 || y < 0 || x >= sw || y >= sh ? NaN : small[y * sw + x];
    };
    let best = 2, edge = null, seen = false;
    for (let t = side * 0.18; ; t++) {
      const outer = at(t + gap);
      if (Number.isNaN(outer)) break;
      if (t > side * 0.4) seen = true;
      // The step has to be from something lit to something dark, over a short distance.
      const ratio = (Math.min(at(t - gap), at(t - 0.5 * gap)) + 0.01) / (Math.max(outer, at(t + 0.6 * gap)) + 0.01);
      if (ratio > best && at(t - gap) > 0.08) { best = ratio; edge = [sw / 2 + t * ux, sh / 2 + t * uy]; }
    }
    if (seen) inFrame++;
    if (edge) edges.push(edge);
  }
  if (edges.length < 0.5 * RAYS_OUT) return null;
  const near = (c) => edges.filter(([x, y]) => Math.abs(Math.hypot(x - c.cx, y - c.cy) - c.r) <= 0.025 * c.r);
  let kept = [];
  const third = Math.floor(edges.length / 3);
  for (let i = 0; i < edges.length; i++) {
    for (const turn of [0, 5, 11]) {
      const c = leastSquaresCircle([edges[i], edges[(i + third + turn) % edges.length], edges[(i + 2 * third - turn) % edges.length]]);
      if (!c || c.r < 0.3 * side || c.r > side) continue;
      const fit = near(c);
      if (fit.length > kept.length) kept = fit;
    }
  }
  if (kept.length < 0.5 * RAYS_OUT || kept.length < 0.6 * inFrame) return null;
  const c = leastSquaresCircle(kept);
  return c && { cx: (c.cx + 0.5) * (w / sw) - 0.5, cy: (c.cy + 0.5) * (h / sh) - 0.5, r: c.r * (w / sw) * 0.965 };
}

/**
 * Circle { cx, cy, r } in working px around the evenly lit part of an eyepiece view, or null when the bright
 * area is not round. `bright` is the thresholded view at sw x sh. Its outline sits halfway down the dark rim,
 * so the radius is pulled in to where the brightness starts to drop steeply.
 */
function fitEyepieceCircle(bright, sw, sh, luma, w, h) {
  let n = 0, mx = 0, my = 0;
  for (let i = 0; i < bright.length; i++) if (bright[i]) { n++; mx += i % sw; my += Math.floor(i / sw); }
  if (!n) return null;
  mx /= n; my /= n;

  // Outermost bright pixel in each direction, unless the image border cuts the view off there.
  let edge = [];
  for (let k = 0; k < 240; k++) {
    const ux = Math.cos((k * Math.PI) / 120), uy = Math.sin((k * Math.PI) / 120);
    for (let t = Math.hypot(sw, sh); t > 0; t -= 0.5) {
      const x = Math.round(mx + t * ux), y = Math.round(my + t * uy);
      if (x < 0 || y < 0 || x >= sw || y >= sh || !bright[y * sw + x]) continue;
      if (x > 1 && y > 1 && x < sw - 2 && y < sh - 2) edge.push([mx + t * ux, my + t * uy]);
      break;
    }
  }
  const total = edge.length;
  if (total < 24) return null;
  let fit = null;
  for (let pass = 0; pass < 4; pass++) {
    fit = leastSquaresCircle(edge);
    if (!fit) return null;
    const kept = edge.filter(([x, y]) => Math.abs(Math.hypot(x - fit.cx, y - fit.cy) - fit.r) <= 0.03 * fit.r);
    if (kept.length < 0.7 * total) return null;
    edge = kept;
  }
  const cx = ((fit.cx + 0.5) * w) / sw - 0.5, cy = ((fit.cy + 0.5) * h) / sh - 0.5;
  const outer = (fit.r * w) / sw;

  const profile = new Map();
  const brightness = (r) => {
    if (!profile.has(r)) {
      const vals = [];
      for (let k = 0; k < 180; k++) {
        const x = Math.round(cx + r * Math.cos((k * Math.PI) / 90)), y = Math.round(cy + r * Math.sin((k * Math.PI) / 90));
        if (x >= 0 && y >= 0 && x < w && y < h) vals.push(luma[y * w + x]);
      }
      profile.set(r, vals.length >= 16 ? medianNumber(vals) : NaN);
    }
    return profile.get(r);
  };
  const step = Math.max(2, Math.round(outer * 0.03));
  let r = Math.floor(outer - Math.max(4, Math.min(w, h) * 0.018));
  for (let k = Math.floor(outer * 0.8); k < r; k++) if (brightness(k + step) < 0.92 * brightness(k)) { r = k; break; }
  return { cx, cy, r };
}

function leastSquaresCircle(points) {
  const n = points.length;
  const mx = points.reduce((a, p) => a + p[0], 0) / n, my = points.reduce((a, p) => a + p[1], 0) / n;
  let uu = 0, vv = 0, uv = 0, uz = 0, vz = 0, z = 0;
  for (const [x, y] of points) {
    const u = x - mx, v = y - my, q = u * u + v * v;
    uu += u * u; vv += v * v; uv += u * v; uz += u * q; vz += v * q; z += q;
  }
  const det = uu * vv - uv * uv;
  if (det <= 1e-6 * (uu + vv) ** 2) return null;
  const a = (uz * vv - vz * uv) / (2 * det), b = (vz * uu - uz * uv) / (2 * det);
  return { cx: mx + a, cy: my + b, r: Math.sqrt(z / n + a * a + b * b) };
}

function flatField(r, g, b, luma, fovMask, w, h) {
  const count = w * h;
  const ds = Math.min(w, h) >= 256 ? 4 : 1;
  // Without downsampling the arrays below stay at w x h, so a small image must not be padded to 16 px.
  const sw = ds > 1 ? Math.max(16, Math.floor(w / ds)) : w;
  const sh = ds > 1 ? Math.max(16, Math.floor(h / ds)) : h;
  const sigma = Math.max(4.5, Math.min(sw, sh) * 0.045);

  const fovF = new Float32Array(count);
  for (let i = 0; i < count; i++) fovF[i] = fovMask[i];
  const fovS = ds > 1 ? resizeBilinear(fovF, w, h, sw, sh) : fovF;
  const weightS = gaussianBlur(fovS, sw, sh, sigma);
  for (let i = 0; i < weightS.length; i++) if (weightS[i] < 1e-4) weightS[i] = 1e-4;

  const processChannel = (ch) => {
    const masked = new Float32Array(count);
    for (let i = 0; i < count; i++) masked[i] = ch[i] * fovF[i];
    const chS = ds > 1 ? resizeBilinear(masked, w, h, sw, sh) : masked;
    const blurS = gaussianBlur(chS, sw, sh, sigma);
    const bgS = new Float32Array(sw * sh);
    for (let i = 0; i < bgS.length; i++) bgS[i] = Math.max(0.05, blurS[i] / weightS[i]);
    const bg = ds > 1 ? resizeBilinear(bgS, sw, sh, w, h) : bgS;
    const flat = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const v = ch[i] / Math.max(0.05, bg[i]);
      flat[i] = v < 0 ? 0 : v > 2 ? 2 : v;
    }
    return { bg, flat };
  };

  const flatR = processChannel(r).flat;
  const flatG = processChannel(g).flat;
  const flatB = processChannel(b).flat;
  const { bg: illum, flat: flatLuma } = processChannel(luma);

  const vals = [];
  for (let i = 0; i < count; i += 4) if (fovMask[i]) vals.push(illum[i]);
  let uniformity = 1.0;
  if (vals.length > 16) {
    vals.sort((a, b) => a - b);
    const p10 = percentileSorted(vals, 10);
    const p50 = percentileSorted(vals, 50);
    const p90 = percentileSorted(vals, 90);
    uniformity = Math.max(0, Math.min(1, 1 - (p90 - p10) / Math.max(p50, 1e-4)));
  }

  return { illum, flatR, flatG, flatB, flatLuma, uniformity };
}

function computeFocusScore(flatLuma, fovMask, w, h, margin = 3) {
  if (w < 5 || h < 5) return 0;
  const inner = erodeMask(fovMask, w, h, margin);
  let sum = 0, sumSq = 0, n = 0;
  for (let y = 2; y < h - 2; y++) {
    const row = y * w;
    for (let x = 2; x < w - 2; x++) {
      const i = row + x;
      if (!inner[i]) continue;
      const lap = (flatLuma[i - w] + flatLuma[i + w] + flatLuma[i - 1] + flatLuma[i + 1] - 4 * flatLuma[i]) * 200;
      sum += lap;
      sumSq += lap * lap;
      n++;
    }
  }
  if (n <= 1) return 0;
  const mean = sum / n;
  return Math.round(Math.max(0, sumSq / n - mean * mean) * 100) / 100;
}

// ---------- Stage 2: Neubauer Grid Detection & Inpainting ----------

/**
 * Widest line spacing, as a fraction of the shorter side, still read as sub-squares and not as 1 mm. Chambers
 * without a heavier 1 mm border are less likely to show that border alone.
 */
const MAX_SUB_SQUARE_RATIO = 0.48;
const MAX_PLAIN_SQUARE_RATIO = 0.65;
/** Beyond this, so few lines fit in the view that their spacing alone does not tell which ruling it is. */
const MAX_CLEAR_SPACING_RATIO = 0.34;
/** Widest line spacing, as a fraction of the shorter side, that can be the finest ruling of a 3x3 mm view. */
const MAX_FULL_GRID_SPACING_RATIO = 0.14;

/**
 * Finds the rulings, the scale and the counting grid. All line positions, origins and squares are in grid
 * coordinates: the image turned by `rotation_deg` about (`rotation_cx`, `rotation_cy`), see imageToGrid.
 */
function analyzeGrid(prep, params) {
  const { w, h, flatLuma, scale } = prep;
  const count = w * h;
  const invScale = 1 / Math.max(scale, 1e-6);
  const isSingle = params.grid_mode === "single_square_1mm";
  const isFull = params.grid_mode === "full_grid_3mm";
  const isCenter = params.grid_mode === "center_5x5_1mm";
  const chamber = chamberSpec(params.chamber_type);
  const pairs = !!chamber.double_line_um && !isCenter;
  const manualScale = params.manual_px_per_micron > 0 ? params.manual_px_per_micron : 0;

  const tilt = { rotation_deg: 0, rotation_cx: ((w - 1) / 2) * invScale, rotation_cy: ((h - 1) / 2) * invScale };
  let view = prep.fovMask;
  const deviation = (of) => {
    const dev = new Float32Array(count);
    for (let i = 0; i < count; i++) if (prep.fovMask[i]) dev[i] = Math.max(0, Math.min(1, of(flatLuma[i])));
    return dev;
  };
  // The dark rim of an eyepiece looks like a line wherever it runs along an axis, so lines are searched for
  // a little further in.
  const c = prep.fovCircle;
  if (c) {
    const rSq = (0.97 * c.r) ** 2;
    view = view.map((v, i) => (v && (i % w - c.cx) ** 2 + (Math.floor(i / w) - c.cy) ** 2 <= rSq ? 1 : 0));
  }

  const minSep = (n) => (pairs ? Math.max(4, Math.floor(n / 160)) : Math.max(6, Math.floor(n / 45)));
  const findLines = (dark, mask) => {
    const bg = gaussianBlur(dark, w, h, 4.0);
    return { mask, h: findAxisLines(dark, bg, mask, w, h, true, minSep(h)), v: findAxisLines(dark, bg, mask, w, h, false, minSep(w)) };
  };
  // A free field with a known scale and no ruling to remove needs no deskewing.
  const canTurn = params.auto_deskew !== false && !(params.grid_mode === "free_fov" && manualScale && !params.enable_grid_suppression);
  const search = (dev) => {
    const deg = canTurn ? estimateTilt(dev, view, w, h) : 0;
    if (deg) {
      const turned = findLines(rotateToGrid(dev, w, h, deg), rotateToGrid(view, w, h, deg));
      if (turned.h.lines.length >= 2 && turned.v.lines.length >= 2) return { ...turned, deg };
    }
    return { ...findLines(dev, view), deg: 0 };
  };
  let found = search(deviation((v) => 1 - v));
  // Rulings are dark in ordinary brightfield, but bright on metallic slides and in phase contrast, and some have
  // a bright groove between two dark edges. Those are tried when dark lines alone do not make a clear grid.
  const quality = ({ h: rows, v: cols }) => Math.min(rows.lines.length, cols.lines.length, 5) * Math.min(rows.strength, cols.strength);
  if (quality(found) < 2) {
    for (const of of [(v) => v - 1, (v) => Math.abs(v - 1)]) {
      const other = search(deviation(of));
      if (quality(other) > 1.15 * quality(found)) found = other;
    }
  }
  tilt.rotation_deg = found.deg;
  view = found.mask;
  let { lines: hLines, strength: hStrength } = found.h;
  let { lines: vLines, strength: vStrength } = found.v;

  // Rulings every 0.05 mm can be under 3.5% of the frame when 1 mm fills it.
  const minSpacing = isFull ? 0.024 : 0.022;
  const spacingOf = (lines, dim) => (pairs ? repeatPeriod(lines, dim * minSpacing, dim * 0.92) : null) ?? estimateSpacing(lines, dim, minSpacing);
  // The peaks above only say where to look. Tracing gives each ruling its bend, its width and its true center.
  const bandsOf = (lines, dim, horizontal, spacing = spacingOf(lines, dim)) => (lines.length ? traceRulings(prep, tilt.rotation_deg, lines, spacing, horizontal) : []);
  let rowBands = bandsOf(hLines, h, true), colBands = bandsOf(vLines, w, false);
  const tracedDeg = tilt.rotation_deg;
  const place = { fov_circle: null };
  if (c) place.fov_circle = { cx: r2(c.cx * invScale), cy: r2(c.cy * invScale), r: r2(c.r * invScale) };
  // Triple lines are the borders of the 1 mm squares, which settles both the scale and where a square starts.
  const bordered = !isCenter && !pairs && rulingsOf(chamber).join() === "250" && params.grid_mode !== "free_fov";
  // Close up, the three lines of a border can be taken for the pitch, and then no ruling is traced along that axis.
  // The pitch is the same both ways, so it is read from the other one.
  if (bordered && rowBands.length < 2 && colBands.length >= 2) rowBands = bandsOf(hLines, h, true, spacingOf(colBands.map((b) => b.pos), w));
  else if (bordered && colBands.length < 2 && rowBands.length >= 2) colBands = bandsOf(vLines, w, false, spacingOf(rowBands.map((b) => b.pos), h));
  const borders = bordered ? borderSquare(rowBands, colBands, isFull ? 3 : 1, (rect) =>
    squareCoverages([rect.map((v) => v * invScale)], { ...place, ...tilt }, prep.origW, prep.origH)[0]) : null;
  if (rowBands.length >= 2 && colBands.length >= 2) {
    // The optics bend the rulings, so they are measured where they pass the square, and so is their tilt.
    const mid = borders ? borders.center : [(w - 1) / 2, (h - 1) / 2];
    const slopeAt = (b, along) => ((b.slope + 2 * b.bend * ((2 * along) / (b.length - 1) - 1)) * 2) / (b.length - 1);
    const near = (list, at) => [...list].sort((a, b) => Math.abs(a.pos - at) - Math.abs(b.pos - at)).slice(0, 4);
    const lean = (medianNumber(near(colBands, mid[0]).map((b) => slopeAt(b, mid[1]))) - medianNumber(near(rowBands, mid[1]).map((b) => slopeAt(b, mid[0])))) / 2;
    const extra = params.auto_deskew !== false && Math.abs(lean) > 0.004 && Math.abs(lean) < 0.05 ? Math.atan(lean) : 0;
    if (extra) tilt.rotation_deg = r2(tracedDeg + (extra * 180) / Math.PI);
    const turn = ((tilt.rotation_deg - tracedDeg) * Math.PI) / 180, px = (w - 1) / 2, py = (h - 1) / 2;
    hLines = rowBands.map((b) => { const y = rulingAt(b, mid[0]); return py + Math.sin(turn) * (mid[0] - px) + Math.cos(turn) * (y - py); });
    vLines = colBands.map((b) => { const x = rulingAt(b, mid[1]); return px + Math.cos(turn) * (x - px) - Math.sin(turn) * (mid[1] - py); });
  }

  const foundLines = { h: hLines, v: vLines };
  // Between double lines, squares are measured from the middle of one pair to the middle of the next.
  const paired = isCenter && chamber.double_line_um ? pairCenters(hLines, vLines, chamber.double_line_um) : null;
  if (paired) { hLines = paired.h; vLines = paired.v; }

  const spH = spacingOf(hLines, h);
  const spV = spacingOf(vLines, w);
  const spacings = [spH, spV].filter((v) => v !== null);
  let subSpacingWork = spacings.length ? spacings.reduce((a, b) => a + b, 0) / spacings.length : null;

  // Distance between rulings along x and y, in µm.
  const rulings = rulingsOf(chamber);
  let pitchX = Math.max(...rulings), pitchY = Math.min(...rulings);
  if (spV !== null && spH !== null && spV < spH) [pitchX, pitchY] = [pitchY, pitchX]; // Malassez the other way round
  let foundUm = null; // distance between the lines found, where that differs from the pitch above

  let autoDetected = false;
  let isAmbiguous = false;
  let isTooWide = false;
  let scaleConfirmed = false;
  let readAsBorder = false; // a lone spacing taken for a whole 1 mm
  let confidence = 0;
  let pxPerUmOrig = 0;

  if (manualScale) {
    pxPerUmOrig = manualScale;
  } else if (subSpacingWork !== null && hLines.length >= 2 && vLines.length >= 2) {
    const minDim = c ? Math.min(w, h, 2 * c.r) : Math.min(w, h);
    let largeSqWork;
    // Single lines between triple ones, or four steps from one triple line to the next: a step is 0.25 mm.
    const isQuarter = bordered && [rowBands, colBands].some((list) => list.some((b) => b.triple) && list.some((b) => !b.triple));
    if (isQuarter) {
      if (Math.min(rowBands.length, colBands.length) < 2) {
        // Rulings could be traced along one axis only. What was found along the other is no ruling, and says nothing here.
        [hLines, vLines] = [rowBands, colBands].map((list) => (list.length < 2 ? [] : list.map((b) => b.pos)));
        subSpacingWork = (hLines.length ? spacingOf(hLines, h) : spacingOf(vLines, w)) ?? subSpacingWork;
      } else if (spacings.length === 2 && Math.max(...spacings) > 1.6 * Math.min(...spacings)) subSpacingWork = Math.min(...spacings);
      const sides = [[rowBands, hLines], [colBands, vLines]].flatMap(([list, at]) => {
        const triples = at.filter((_, i) => list[i].triple);
        return triples.slice(1).map((v, i) => v - triples[i]).filter((d) => Math.abs(d / subSpacingWork - 4) < 0.35);
      });
      largeSqWork = borders?.spans === 2 && !isFull
        ? (vLines[borders.cols[1]] - vLines[borders.cols[0]] + hLines[borders.rows[1]] - hLines[borders.rows[0]]) / 2
        : sides.length ? medianNumber(sides) : 4 * subSpacingWork;
      subSpacingWork = largeSqWork / 4;
      foundUm = 250;
      scaleConfirmed = true;
    } else if (rulings.length > 1 || rulings[0] !== 250) {
      // Makler, Kova, Malassez. The geometric mean does not depend on which way round a Malassez grid lies.
      const geoMean = (list) => Math.exp(list.reduce((a, v) => a + Math.log(v), 0) / list.length);
      subSpacingWork = geoMean(spacings);
      const fromPitch = (subSpacingWork * 1000) / geoMean(rulings);
      const expected = minDim * 0.28; // 3 mm across most of the frame
      const pitchFits = isFull
        ? Math.abs(Math.log(fromPitch / expected)) <= Math.abs(Math.log(subSpacingWork / expected))
        : subSpacingWork / minDim <= MAX_PLAIN_SQUARE_RATIO;
      largeSqWork = pitchFits ? fromPitch : subSpacingWork;
      if (!pitchFits) foundUm = 1000;
    } else {
      // A line missed along one axis doubles its spacing; the finer axis shows the true pitch.
      if (spacings.length === 2 && Math.max(...spacings) > 1.6 * Math.min(...spacings)) subSpacingWork = Math.min(...spacings);
      const ratio = subSpacingWork / minDim;
      if (isFull) {
        largeSqWork = (ratio >= 0.026 && ratio <= MAX_FULL_GRID_SPACING_RATIO) ? subSpacingWork * 4 : subSpacingWork;
      } else if (isCenter) {
        // Normally the 0.2 mm squares. Tighter lines are the 0.05 mm rulings inside them, or every second
        // one: take the largest 1 mm span that real lines confirm. Wider ones are the outer border alone.
        if (paired) {
          largeSqWork = subSpacingWork * paired.perMm;
          pitchX = pitchY = 1000 / paired.perMm;
        } else if (ratio < 0.08) {
          // Cropped, neither axis may span 1 mm, but the number of lines still tells the rulings apart.
          const counted = Math.max(divisionsPerMm(vLines, spV ?? spH, view, w, h, false) ?? 0, divisionsPerMm(hLines, spH ?? spV, view, w, h, true) ?? 0);
          const perMm = counted >= 10 ? counted : [20, 10, 5].find((k) =>
            findSpan(vLines, subSpacingWork * k, w) !== null && findSpan(hLines, subSpacingWork * k, h) !== null);
          largeSqWork = subSpacingWork * (perMm || 20);
        }
        else if (ratio <= 0.5) largeSqWork = subSpacingWork * 5;
        else largeSqWork = subSpacingWork;
      } else {
        const x = chamber.center_ruling && spV !== null ? divisionsPerMm(vLines, spV, view, w, h, false) : null;
        const y = chamber.center_ruling && spH !== null ? divisionsPerMm(hLines, spH, view, w, h, true) : null;
        if (x && y && x !== y && Math.abs((x * spV) / (y * spH) - 1) < 0.1) {
          // The squares beside the center one are ruled every 0.25 mm one way and 0.2 mm the other.
          largeSqWork = (x * spV + y * spH) / 2;
          [pitchX, pitchY] = [1000 / x, 1000 / y];
        } else {
          // Five steps one way and four the other at one spacing: an outer line was missed.
          let perMm = Math.max(x ?? 0, y ?? 0) || null;
          if (!perMm && ratio <= MAX_SUB_SQUARE_RATIO) perMm = ratio >= 0.04 && ratio < 0.08 ? 5 : ratio < 0.04 ? 20 : 4;
          largeSqWork = subSpacingWork * (perMm || 1);
          readAsBorder = !perMm;
          if (perMm) pitchX = pitchY = 1000 / perMm;
        }
      }
      if (pitchX === pitchY) foundUm = (1000 * subSpacingWork) / largeSqWork;
    }
    pxPerUmOrig = (largeSqWork * invScale) / 1000;
    autoDetected = true;
    confidence = Math.max(0, Math.min(1, 0.5 * (hStrength + vStrength)));
    // Zoomed in, a few lines look the same whether they are 0.25 or 1 mm apart.
    const mostLines = Math.max(hLines.length, vLines.length);
    isAmbiguous = !scaleConfirmed && !isCenter && params.grid_mode !== "free_fov" && (rulings.join() === "250"
      ? mostLines <= 3 || subSpacingWork / minDim > MAX_CLEAR_SPACING_RATIO
      : Math.max(...rulings) > 100 && mostLines <= 2);
    // Twelve or more steps fit across 3 mm. Wider ones are 1 mm apart, or a 10x photo is read with the 4x setting.
    isTooWide = isFull && !scaleConfirmed && subSpacingWork / minDim > MAX_FULL_GRID_SPACING_RATIO;
    if (isTooWide) isAmbiguous = true;
    if (isAmbiguous) confidence = Math.min(confidence, 0.4);
  } else {
    const fovSpan = Math.min(w, h);
    const largeSqWork = isFull ? (fovSpan * 0.9) / 3 : fovSpan * 0.82;
    pxPerUmOrig = (largeSqWork * invScale) / 1000;
  }

  const largeSqOrig = 1000 * pxPerUmOrig;
  const spanSq = isFull ? 3 : 1;
  const gridWOrig = largeSqOrig * spanSq;
  const gridHOrig = largeSqOrig * spanSq;
  const origW = w * invScale;
  const origH = h * invScale;
  const scaleKnown = autoDetected || manualScale > 0;

  // A pair of lines one full grid apart settles the origin. Trusting the first line alone would shift the
  // grid whenever a line is missed or one from the next square is in view.
  const originAlong = (lines, dim, grid, pitchUm, horizontal) => {
    if (borders && scaleConfirmed) {
      const [from, to] = horizontal ? borders.rows : borders.cols;
      return ((lines[from] + lines[to]) / 2) * invScale - grid / 2;
    }
    const pair = scaleKnown ? findSpan(lines, grid * scale, dim) : null;
    if (pair !== null) return pair * invScale;
    const centered = Math.max(0, (dim * invScale - grid) * 0.5);
    if (params.grid_mode === "free_fov" || !scaleKnown) return centered;
    // With an edge out of view, the first visible line is not the edge of the grid.
    const spacing = (foundUm ?? pitchUm) * pxPerUmOrig * scale;
    const clipped = clippedOrigin(lines, spacing, Math.round((grid * scale) / spacing), view, w, h, horizontal, isSingle);
    if (clipped !== null) return clipped * invScale;
    if (!isCenter && autoDetected && lines.length >= 2) {
      const span = (lines[lines.length - 1] - lines[0]) * invScale;
      if (Math.abs(span - grid) <= grid * 0.35) return lines[0] * invScale;
    }
    return centered;
  };
  const originX = originAlong(vLines, w, gridWOrig, pitchX, false);
  const originY = originAlong(hLines, h, gridHOrig, pitchY, true);

  const n = gridLayout(params.grid_mode).n;
  const stepPx = gridWOrig / n;
  Object.assign(place, { ...tilt, fov_circle: place.fov_circle });
  // An eyepiece view that is not round has no compact description, so it is measured on the mask itself.
  const inView = prep.vignetteDetected && !c
    ? (x, y) => prep.fovMask[Math.min(h - 1, Math.floor(y * scale)) * w + Math.min(w - 1, Math.floor(x * scale))]
    : null;
  const coverage = (rects) => squareCoverages(rects, place, prep.origW, prep.origH, inView);
  let coverages = params.grid_mode === "free_fov"
    ? [1] // the visible area is measured directly, through fov_area_fraction
    : coverage(latticeRects(r2(originX), r2(originY), stepPx, stepPx, n, n));
  let partial = null;
  if (isSingle && scaleKnown && coverages[0] < MIN_COVERAGE) {
    // Rulings every 0.05 mm are too fine to count in, so four of them make one sub-square.
    const [umX, umY] = [pitchX, pitchY].map((um) => (um <= 50 ? 200 : um));
    const ax = latticeAxis(vLines, umX * pxPerUmOrig * scale, originX * scale, prep.origW * scale);
    const ay = latticeAxis(hLines, umY * pxPerUmOrig * scale, originY * scale, prep.origH * scale);
    const [x0, y0, dx, dy] = [ax.origin, ay.origin, ax.step, ay.step].map((v) => r2(v * invScale));
    const cov = coverage(latticeRects(x0, y0, dx, dy, ay.count, ax.count));
    if (cov.some((v) => v >= MIN_COVERAGE)) {
      partial = { rows: ay.count, cols: ax.count, area: Math.round(umX * umY * 100) / 1e8, x0, y0, dx, dy };
      coverages = cov;
    }
  }

  const cleaned = params.enable_grid_suppression && rowBands.length + colBands.length
    ? removeRulings(prep, rowBands, colBands, tracedDeg)
    : null;
  const inpaintedLuma = cleaned ? cleaned.luma : new Float32Array(flatLuma);
  const gridMask = cleaned ? cleaned.bandMask : new Uint8Array(count);

  return {
    calibration: {
      px_per_micron: Math.round(pxPerUmOrig * 100000) / 100000,
      grid_mode: params.grid_mode,
      origin_x: r2(originX),
      origin_y: r2(originY),
      grid_width_px: r2(gridWOrig),
      grid_height_px: r2(gridHOrig),
      ...place,
      auto_detected: autoDetected,
      // True when no ruling was found and no scale was given: every length is then a guess.
      scale_estimated: !scaleKnown,
      ...(isAmbiguous && { scale_ambiguous: true, spacing_read_um: readAsBorder ? 1000 : Math.round(foundUm ?? pitchX) }),
      ...(isTooWide && { full_grid_doubtful: true }),
      confidence: Math.round(confidence * 1000) / 1000,
      h_line_positions: foundLines.h.map((y) => Math.round(y * invScale * 10) / 10),
      v_line_positions: foundLines.v.map((x) => Math.round(x * invScale * 10) / 10),
      sub_spacing_px: subSpacingWork !== null ? r2(subSpacingWork * invScale) : null,
      large_square_px: r2(largeSqOrig),
      fov_area_fraction: Math.round(prep.fovCoverage * 10000) / 10000,
      // Too little of the 1 mm square is in view, so its complete sub-squares are counted instead.
      is_partial_grid: partial !== null,
      sub_grid_rows: partial?.rows ?? 0,
      sub_grid_cols: partial?.cols ?? 0,
      sub_square_area_mm2: partial?.area ?? 0,
      sub_square_origin_x: partial?.x0 ?? 0,
      sub_square_origin_y: partial?.y0 ?? 0,
      sub_square_step_x: partial?.dx ?? 0,
      sub_square_step_y: partial?.dy ?? 0,
      // Visible fraction of each counting square, row by row.
      square_coverages: coverages,
    },
    gridMask,
    inpaintedLuma,
    cleaned,
    bands: { rows: rowBands, cols: colBands },
  };
}

const r2 = (v) => Math.round(v * 100) / 100;

/** Cosine and sine of the grid tilt with its pivot, or null when the grid is straight. */
function gridRotation(cal) {
  const { rotation_deg: deg, rotation_cx: cx, rotation_cy: cy } = cal;
  if (!Number.isFinite(deg) || !deg || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  return { cos: Math.cos((deg * Math.PI) / 180), sin: Math.sin((deg * Math.PI) / 180), cx, cy };
}

/** Image px to grid px. In grid coordinates the rulings are horizontal and vertical. */
export function imageToGrid(x, y, cal) {
  const t = gridRotation(cal);
  if (!t) return [x, y];
  const dx = x - t.cx, dy = y - t.cy;
  return [t.cx + t.cos * dx - t.sin * dy, t.cy + t.sin * dx + t.cos * dy];
}

/** Grid px to image px, for drawing the squares of a tilted grid. */
export function gridToImage(x, y, cal) {
  const t = gridRotation(cal);
  if (!t) return [x, y];
  const dx = x - t.cx, dy = y - t.cy;
  return [t.cx + t.cos * dx + t.sin * dy, t.cy - t.sin * dx + t.cos * dy];
}

/** An image (bilinear) or a mask (nearest) resampled into grid coordinates; zero outside the frame. */
function rotateToGrid(src, w, h, deg) {
  const cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180), cx = (w - 1) / 2, cy = (h - 1) / 2;
  const isMask = src instanceof Uint8Array;
  const out = isMask ? new Uint8Array(w * h) : new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy, sx = cx + cos * dx + sin * dy, sy = cy - sin * dx + cos * dy;
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) continue;
      if (isMask) { out[y * w + x] = src[Math.round(sy) * w + Math.round(sx)]; continue; }
      const x0 = Math.min(w - 2, Math.floor(sx)), y0 = Math.min(h - 2, Math.floor(sy));
      const u = sx - x0, v = sy - y0, p = y0 * w + x0;
      out[y * w + x] = (src[p] * (1 - u) + src[p + 1] * u) * (1 - v) + (src[p + w] * (1 - u) + src[p + w + 1] * u) * v;
    }
  }
  return out;
}

/**
 * Tilt of the rulings in degrees, within 9 either way: the angle at which row and column sums of the thin
 * dark structures are sharpest. Zero unless turning the image is clearly better than leaving it.
 */
function estimateTilt(dark, view, w, h) {
  if (Math.min(w, h) < 64) return 0;
  const searchAt = (maxSide, sigma) => {
    // Averaging, not skipping, pixels: a ruling is only a few pixels wide.
    const st = Math.max(1, Math.ceil(Math.max(w, h) / maxSide)), sw = Math.floor(w / st), sh = Math.floor(h / st);
    const small = new Float32Array(sw * sh);
    for (let y = 0; y < sh * st; y++) {
      const row = Math.floor(y / st) * sw;
      for (let x = 0; x < sw * st; x++) if (view[y * w + x]) small[row + Math.floor(x / st)] += dark[y * w + x] / (st * st);
    }
    const blur = gaussianBlur(small, sw, sh, sigma);
    const xs = [], ys = [], vals = [];
    for (let i = 0; i < small.length; i++) {
      const v = small[i] - blur[i];
      if (v > 0.012) { xs.push((i % sw) - (sw - 1) / 2); ys.push(Math.floor(i / sw) - (sh - 1) / 2); vals.push(v); }
    }
    if (vals.length < 0.02 * small.length) return null;
    const rows = new Float64Array(sh + 1), cols = new Float64Array(sw + 1);
    const add = (bins, pos, v) => {
      const k = Math.floor(pos), f = pos - k;
      if (k < 0 || k + 1 >= bins.length) return;
      bins[k] += v * (1 - f);
      bins[k + 1] += v * f;
    };
    const variance = (bins, len) => {
      let sum = 0, sq = 0;
      for (const b of bins) { sum += b / len; sq += (b / len) ** 2; }
      return sq / bins.length - (sum / bins.length) ** 2;
    };
    return (deg) => {
      const cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180);
      rows.fill(0);
      cols.fill(0);
      for (let i = 0; i < vals.length; i++) {
        add(cols, cos * xs[i] - sin * ys[i] + (sw - 1) / 2, vals[i]);
        add(rows, sin * xs[i] + cos * ys[i] + (sh - 1) / 2, vals[i]);
      }
      return variance(rows, sw) + variance(cols, sh);
    };
  };
  const sharpest = (score, angles) => angles.reduce((best, deg) => {
    const q = score(deg);
    return q > best.q ? { deg, q } : best;
  }, { deg: 0, q: score(0) });
  const around = (deg, step, n) => Array.from({ length: 2 * n + 1 }, (_, k) => deg + (k - n) * step);

  const coarse = searchAt(320, 2.5), fine = searchAt(720, 4);
  if (!coarse || !fine) return 0;
  const first = sharpest(coarse, around(0, 1, 8)).deg;
  const second = sharpest(fine, around(first, 0.25, 4)).deg;
  const { deg, q } = sharpest(fine, around(second, 0.05, 4));
  const gain = q / Math.max(fine(0), 1e-12);
  return Math.abs(deg) < 0.12 || gain < (Math.abs(deg) < 1 ? 1.05 : 1.12) ? 0 : r2(deg);
}

/**
 * Rulings per mm along one axis of a Neubauer grid, read from how many evenly spaced steps the lines span:
 * 4 of 0.25 mm, 5 of 0.2 mm or 20 of 0.05 mm across 1 mm (three times that across the full grid). Each
 * spacing stops after 1 mm, so four or five steps are conclusive even when what follows is out of view.
 * Null when it stays open.
 */
function divisionsPerMm(lines, spacing, view, w, h, horizontal) {
  const lattice = fitLattice(lines, spacing);
  if (!lattice) return null;
  const { step, lo, hi, hits } = lattice;
  const steps = Math.round((hi - lo) / step);
  if (hits < 0.8 * (steps + 1)) return null;
  if (steps === 4 || steps === 5) return steps;
  const hidden = isOutOfView(view, w, h, horizontal, step);
  // No ruling but the 0.05 mm one runs on for more than 12 equal steps.
  if (hidden(lo - step) || hidden(hi + step)) return steps > 12 ? 20 : null;
  return { 10: 10, 12: 4, 15: 5, 20: 20 }[steps] ?? null;
}

/**
 * Smallest spacing at which nearly every line has another one step further on, or null. Pairs of lines
 * repeat like this although the gaps between neighboring lines alternate.
 */
function repeatPeriod(lines, min, max) {
  const gaps = lines.flatMap((a) => lines.map((b) => b - a)).filter((d) => d >= min && d <= max).sort((a, b) => a - b);
  for (const d of gaps) {
    const tol = Math.max(2, d * 0.03);
    const starts = lines.filter((a) => a + d <= lines[lines.length - 1] + tol);
    const steps = starts.map((a) => lines.find((b) => Math.abs(b - a - d) <= tol) - a).filter(Number.isFinite);
    if (starts.length >= (lines.length > 3 ? 2 : 1) && steps.length >= 0.75 * starts.length) {
      return steps.reduce((a, b) => a + b, 0) / steps.length;
    }
  }
  return null;
}

/** Distance between the two lines of a double ruling, in µm. */

/**
 * Centers of the double lines among the rulings along both axes: { h, v, perMm }, or null when the lines are not
 * paired. A pair is a gap much narrower than those beside it. How much narrower tells whether the pairs repeat
 * every 0.2 or every 0.25 mm, given as `perMm`. A line whose partner was missed is moved to where the pair is.
 */
function pairCenters(hLines, vLines, doubleLineUm) {
  const axes = [hLines, vLines].map((list) => [...list].sort((a, b) => a - b));
  const gaps = axes.map((list) => list.slice(1).map((v, i) => v - list[i]));
  const isNarrow = (g, i) => (i > 0 || i + 1 < g.length) && Math.min(g[i - 1] ?? Infinity, g[i + 1] ?? Infinity) >= 2.2 * g[i];
  const narrow = gaps.flatMap((g) => g.filter((_, i) => isNarrow(g, i)));
  const wide = gaps.flatMap((g) => g.filter((_, i) => !isNarrow(g, i)));
  if (gaps.some((g) => !g.some((_, i) => isNarrow(g, i))) || !wide.length) return null;
  const width = medianNumber(narrow), pitch = width + medianNumber(wide);
  const perMm = 1000 / ((doubleLineUm * pitch) / width);
  if (perMm < 3.4 || perMm > 6) return null;
  const centersOf = (list, g) => {
    const centers = [], singles = [];
    for (let i = 0; i < list.length; i++) {
      if (i < g.length && isNarrow(g, i) && Math.abs(g[i] / width - 1) <= 0.35) centers.push((list[i] + list[++i]) / 2);
      else singles.push(list[i]);
    }
    for (const line of centers.length ? singles : []) {
      const near = centers.reduce((a, b) => (Math.abs(b - line) < Math.abs(a - line) ? b : a));
      const at = near + Math.round((line - near) / pitch) * pitch;
      if (Math.abs(at - line) <= 0.75 * width && !centers.some((v) => Math.abs(v - at) < 0.5 * pitch)) centers.push(at);
    }
    return centers.sort((a, b) => a - b);
  };
  const [h, v] = axes.map((list, k) => centersOf(list, gaps[k]));
  return h.length >= 2 && v.length >= 2 ? { h, v, perMm: perMm < 4.5 ? 4 : 5 } : null;
}

/** Squares of a rows x cols lattice as [x0, y0, x1, y1], row by row. */
function latticeRects(x0, y0, dx, dy, rows, cols) {
  return Array.from({ length: rows * cols }, (_, i) => {
    const x = x0 + (i % cols) * dx, y = y0 + Math.floor(i / cols) * dy;
    return [x, y, x + dx, y + dy];
  });
}

/**
 * Fraction of each square (grid px) that is visible: inside the image, inside `cal.fov_circle` when there is
 * one, and accepted by `inView` when given. A straight grid in a plain image is measured exactly.
 */
function squareCoverages(rects, cal, imageW, imageH, inView = null) {
  const circle = cal.fov_circle, turn = gridRotation(cal);
  const N = 80;
  return rects.map(([x0, y0, x1, y1]) => {
    const area = (x1 - x0) * (y1 - y0);
    if (!(area > 0)) return 0;
    let cov;
    if (!circle && !turn && !inView) {
      cov = (Math.max(0, Math.min(imageW, x1) - Math.max(0, x0)) * Math.max(0, Math.min(imageH, y1) - Math.max(0, y0))) / area;
    } else {
      let on = 0;
      for (let j = 0; j < N; j++) {
        const gy = y0 + ((j + 0.5) / N) * (y1 - y0);
        for (let i = 0; i < N; i++) {
          let x = x0 + ((i + 0.5) / N) * (x1 - x0), y = gy;
          if (turn) {
            const dx = x - turn.cx, dy = y - turn.cy;
            x = turn.cx + turn.cos * dx + turn.sin * dy;
            y = turn.cy - turn.sin * dx + turn.cos * dy;
          }
          if (x < 0 || y < 0 || x > imageW || y > imageH) continue;
          if (circle && (x - circle.cx) ** 2 + (y - circle.cy) ** 2 > circle.r * circle.r) continue;
          if (inView && !inView(x, y)) continue;
          on++;
        }
      }
      cov = on / (N * N);
    }
    return Math.round(cov * 10000) / 10000;
  });
}

/** Evenly spaced lattice through the detected lines: { phase, step, lo, hi, hits }, or null if fewer than two fit. */
function fitLattice(lines, spacing) {
  const steps = (d) => Math.round(d / spacing);
  let best = [];
  for (const a of lines) {
    const fit = lines.filter((b) => Math.abs(b - a - steps(b - a) * spacing) <= spacing * 0.12);
    if (fit.length > best.length) best = fit;
  }
  if (best.length < 2) return null;
  const lo = best[0], hi = best[best.length - 1];
  const slopes = [];
  for (const a of best) for (const b of best) if (steps(b - a) > 0) slopes.push((b - a) / steps(b - a));
  let step = slopes.length ? medianNumber(slopes) : spacing;
  if (Math.abs(step - spacing) > spacing * 0.05) step = spacing;
  // The median sets the phase because a triple border line can be picked up a few pixels off.
  const phase = lo + medianNumber(best.map((b) => b - lo - steps(b - lo) * step));
  return { phase, step, lo, hi, hits: best.length };
}

/** Sub-square lattice covering [0, dim]: starts at or before 0 and leaves no slivers at either end. */
function latticeAxis(lines, spacing, fallbackPhase, dim) {
  const { phase, step } = fitLattice(lines, spacing) || { phase: fallbackPhase, step: spacing };
  const origin = phase - Math.ceil(phase / step - 0.02) * step;
  return { origin, step, count: Math.max(1, Math.ceil((dim - origin) / step - 0.02)) };
}

/**
 * Grid origin along one axis when the visible lines span less than the full grid because an edge is out
 * of view. Null when nothing shows that, including when a line is missing where it could have been seen.
 * If both edges may be out of view, `leastCovered` picks the placement with the least grid in frame;
 * otherwise the most central one is used.
 */
function clippedOrigin(lines, spacing, steps, fovMask, w, h, horizontal, leastCovered) {
  const lattice = fitLattice(lines, spacing);
  if (!lattice) return null;
  const { step, lo, hi } = lattice;
  const missing = steps - Math.round((hi - lo) / step);
  if (missing <= 0) return null;

  const dim = horizontal ? h : w;
  const outOfView = isOutOfView(fovMask, w, h, horizontal, step);
  const before = outOfView(lo - step), after = outOfView(hi + step);
  if (!before && !after) return null;
  if (!after) return hi - steps * step;
  if (!before) return lo;

  const size = steps * step;
  let best = null, bestCost = Infinity;
  for (let k = 0; k <= missing; k++) {
    const o = lo - k * step;
    const cost = leastCovered ? Math.min(dim, o + size) - Math.max(0, o) : Math.abs(o + size / 2 - dim / 2);
    if (cost < bestCost - 1e-6) { bestCost = cost; best = o; }
  }
  return best;
}

/** Test for whether a ruling at a given position would lie outside the image or the eyepiece view. */
function isOutOfView(fovMask, w, h, horizontal, step) {
  const dim = horizontal ? h : w, len = horizontal ? w : h;
  return (pos) => {
    const p = Math.round(pos);
    if (p < step * 0.04 || p > dim - 1 - step * 0.04) return true;
    let on = 0;
    for (let k = 0; k < len; k++) on += horizontal ? fovMask[p * w + k] : fovMask[k * w + p];
    return on < Math.max(32, len * 0.28); // findAxisLines ignores shorter lines
  };
}

/**
 * The square `sides` mm wide between triple lines that is seen best, or null when none is nearly complete:
 * { rows, cols } as pairs of band indices and its `center`. `coverage` rates a square given in working px.
 */
function borderSquare(rowBands, colBands, sides, coverage) {
  const pairs = (list) => {
    const triples = list.flatMap((b, i) => (b.triple ? [i] : []));
    const singles = list.filter((b) => !b.triple);
    if (triples.length < 2 || !singles.length) return [];
    const gaps = triples.slice(1).map((i, k) => list[i].pos - list[triples[k]].pos);
    const side = Math.min(...gaps);
    return triples.flatMap((a) => triples.filter((b) => Math.abs((list[b].pos - list[a].pos) / side - sides) < 0.12 * sides).map((b) => [a, b]));
  };
  let best = null;
  for (const rows of pairs(rowBands)) {
    for (const cols of pairs(colBands)) {
      const [x0, x1] = cols.map((i) => colBands[i].pos), [y0, y1] = rows.map((i) => rowBands[i].pos);
      const ratio = (x1 - x0) / (y1 - y0);
      if (ratio < 0.85 || ratio > 1.18) continue;
      const seen = coverage([x0, y0, x1, y1]);
      if (!best || seen > best.seen + 1e-6) best = { rows, cols, seen, center: [(x0 + x1) / 2, (y0 + y1) / 2], spans: 2 };
    }
  }
  return best && (sides > 1 || best.seen >= MIN_COVERAGE) ? best : null;
}

/** First line of the most central pair spaced one full grid apart, or null. */
function findSpan(lines, span, dim) {
  let best = null, bestOff = Infinity;
  for (const a of lines) {
    for (const b of lines) {
      if (Math.abs(b - a - span) > span * 0.03) continue;
      const off = Math.abs((a + b - dim) / 2);
      if (off < bestOff) { bestOff = off; best = a; }
    }
  }
  return best;
}

function findAxisLines(darkDev, bg, fovMask, w, h, horizontal, minSep) {
  const n = horizontal ? h : w;
  const m = horizontal ? w : h;
  const minSpan = Math.max(32, m * 0.28);

  const count = w * h;
  const ridge = new Float32Array(count);
  const fovRidges = [];
  const sampling = Math.max(8, Math.floor(count / 125000));
  for (let i = 0; i < count; i++) {
    const v = fovMask[i] ? Math.max(0, darkDev[i] - bg[i]) : 0;
    ridge[i] = v;
    if (fovMask[i] && i % sampling === 0) fovRidges.push(v);
  }
  if (fovRidges.length < 64) return { lines: [], strength: 0 };

  const rMed = medianFloat(fovRidges);
  const rMad = medianFloat(fovRidges.map((v) => Math.abs(v - rMed))) * 1.4826;
  const pixThresh = Math.max(0.025, (rMad + 0.006) * 2.5);

  const profile = new Float32Array(n);
  const continuity = new Float32Array(n);
  const validProfs = [];

  for (let idx = 0; idx < n; idx++) {
    let hits = 0, sum = 0, cnt = 0;
    if (horizontal) {
      const base = idx * w;
      for (let x = 0; x < w; x++) {
        if (!fovMask[base + x]) continue;
        cnt++;
        const v = ridge[base + x];
        sum += v;
        if (v > pixThresh) hits++;
      }
    } else {
      for (let y = 0; y < h; y++) {
        const i = y * w + idx;
        if (!fovMask[i]) continue;
        cnt++;
        const v = ridge[i];
        sum += v;
        if (v > pixThresh) hits++;
      }
    }
    if (cnt < minSpan) continue;
    const cont = hits / cnt;
    const meanR = sum / cnt;
    continuity[idx] = cont;
    const p = meanR * Math.max(0, Math.min(1, (cont - 0.2) / 0.25));
    profile[idx] = p;
    validProfs.push(p);
  }
  if (!validProfs.length) return { lines: [], strength: 0 };

  const smooth = new Float32Array(profile);
  for (let i = 1; i < n - 1; i++) {
    smooth[i] = 0.25 * profile[i - 1] + 0.5 * profile[i] + 0.25 * profile[i + 1];
  }

  const med = medianFloat(validProfs);
  const mad = medianFloat(validProfs.map((v) => Math.abs(v - med))) * 1.4826;
  const peakThresh = Math.max(0.012, med + Math.max(5 * mad, 0.01));

  const lines = [];
  let contSum = 0;
  for (let i = 0; i < n; i++) {
    const v = smooth[i];
    if (v < peakThresh || continuity[i] < 0.24) continue;
    let isMax = true;
    const lo = Math.max(0, i - minSep);
    const hi = Math.min(n - 1, i + minSep);
    for (let j = lo; j <= hi; j++) {
      if (j !== i && smooth[j] > v) { isMax = false; break; }
    }
    if (isMax) {
      lines.push(i);
      contSum += continuity[i];
    }
  }
  const strength = lines.length >= 2 ? Math.min(1, (contSum / lines.length) * 1.5) : 0;
  return { lines, strength };
}

function estimateSpacing(lines, dim, minFraction) {
  if (lines.length < 2) return null;
  const sorted = [...lines].sort((a, b) => a - b);
  const diffs = [];
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i] - sorted[i - 1];
    if (d >= dim * minFraction && d <= dim * 0.92) diffs.push(d);
  }
  if (!diffs.length) return null;
  if (diffs.length <= 2) return diffs.reduce((a, b) => a + b, 0) / diffs.length;
  let bestVal = diffs[diffs.length >> 1];
  let bestCount = 0;
  for (const d of diffs) {
    const inliers = diffs.filter((x) => Math.abs(x - d) <= Math.max(4, d * 0.1));
    if (inliers.length > bestCount) {
      bestCount = inliers.length;
      bestVal = medianNumber(inliers);
    }
  }
  return bestVal;
}

/**
 * One traced ruling: a line, or the band of a triple line, that may be bent by the optics. In grid coordinates
 * (working px) its center lies at `pos + slope * t + bend * (t * t - 1 / 3)`, with t running from -1 to 1 over
 * `length`. The band covers offsets `lo` to `hi` around it.
 */
const rulingAt = (band, along) => {
  const t = (2 * along) / (band.length - 1) - 1;
  return band.pos + band.slope * t + band.bend * (t * t - 1 / 3);
};

/** Reads working planes at grid coordinates: bilinear, NaN outside the field of view. */
function gridSampler({ w, h, fovMask }, deg) {
  const cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180), cx = (w - 1) / 2, cy = (h - 1) / 2;
  return (planes, gx, gy, out, at) => {
    const dx = gx - cx, dy = gy - cy;
    const x = deg ? cx + cos * dx + sin * dy : gx, y = deg ? cy - sin * dx + cos * dy : gy;
    if (!(x >= 0 && y >= 0 && x <= w - 1 && y <= h - 1) || !fovMask[Math.round(y) * w + Math.round(x)]) {
      for (let c = 0; c < planes.length; c++) out[c][at] = NaN;
      return;
    }
    const x0 = Math.min(w - 2, Math.floor(x)), y0 = Math.min(h - 2, Math.floor(y)), u = x - x0, v = y - y0, p = y0 * w + x0;
    for (let c = 0; c < planes.length; c++) {
      const s = planes[c];
      out[c][at] = (s[p] * (1 - u) + s[p + 1] * u) * (1 - v) + (s[p + w] * (1 - u) + s[p + w + 1] * u) * v;
    }
  };
}

/** Median of the first `n` entries of a scratch array, which is reordered. */
function medianOf(buf, n) {
  if (!n) return NaN;
  const part = buf.subarray(0, n).sort();
  return n & 1 ? part[n >> 1] : 0.5 * (part[(n >> 1) - 1] + part[n >> 1]);
}

/** Fraction of the stretches along a ruling that must show its cross-section. */
const MIN_RULING_SHARE = 0.4;

/**
 * Follows a ruling found near `guess` along its bend and measures its cross-section, or returns null when
 * nothing there runs on like a line. `reach` is how far either side is looked at, `minR` a small cell's radius.
 */
function traceRuling(prep, deg, guess, horizontal, reach, maxDrift, stretch, start = null) {
  const { w, h, flatLuma } = prep;
  const length = horizontal ? w : h, sample = gridSampler(prep, deg);
  const U = Math.ceil(reach), width = 2 * U + 1;
  const parts = Math.max(4, Math.round(length / stretch)), size = length / parts;
  const step = Math.max(1, Math.floor(size / 24));
  const one = [new Float32Array(1)], buf = new Float32Array(Math.ceil(size / step) + 2);
  // Median cross-section of each stretch: cells and specks on the line drop out.
  const sections = [];
  for (let k = 0; k < parts; k++) {
    const dev = new Float32Array(width);
    let seen = 0;
    for (let u = 0; u < width; u++) {
      let n = 0;
      for (let a = k * size; a < (k + 1) * size; a += step) {
        const across = guess + u - U;
        sample([flatLuma], horizontal ? a : across, horizontal ? across : a, one, 0);
        if (one[0][0] === one[0][0]) buf[n++] = one[0][0];
      }
      if (n >= 6) { dev[u] = medianOf(buf, n) - 1; seen++; }
    }
    if (seen < 0.6 * width) continue;
    sections.push({ t: (2 * (k + 0.5)) / parts - 1, dev });
  }
  if (sections.length < 3) return null;

  // Shifting every stretch along the right curve piles the cross-sections up into the sharpest one.
  const pile = new Float32Array(width);
  const energy = (slope, bend) => {
    pile.fill(0);
    for (const { t, dev } of sections) {
      const shift = Math.round(slope * t + bend * (t * t - 1 / 3));
      for (let u = Math.max(0, -shift); u < Math.min(width, width - shift); u++) pile[u] += dev[u + shift];
    }
    let mean = 0, sum = 0;
    for (let u = 0; u < width; u++) mean += pile[u];
    mean /= width;
    for (let u = 0; u < width; u++) sum += (pile[u] - mean) ** 2;
    return sum;
  };
  let best = start ? { ...start, e: energy(start.slope, start.bend) } : { slope: 0, bend: 0, e: energy(0, 0) * 1.02 };
  const search = (slope0, bend0, range, bendRange, d) => {
    for (let a = -range; a <= range + 1e-6; a += d) {
      for (let b = -bendRange; b <= bendRange + 1e-6; b += d) {
        const e = energy(slope0 + a, bend0 + b);
        if (e > best.e) best = { slope: slope0 + a, bend: bend0 + b, e };
      }
    }
  };
  if (!start) search(0, 0, maxDrift, maxDrift * 0.6, Math.max(1, maxDrift / 8));
  search(best.slope, best.bend, Math.max(1, maxDrift / 8), Math.max(1, maxDrift / 8), Math.max(0.5, maxDrift / 32));

  const { slope, bend } = best;
  const section = new Float32Array(width), vals = new Float32Array(sections.length);
  const shifted = sections.map(({ t, dev }) => {
    const shift = slope * t + bend * (t * t - 1 / 3), s0 = Math.floor(shift), f = shift - s0;
    return Float32Array.from(dev, (_, u) => {
      const a = dev[Math.max(0, Math.min(width - 1, u + s0))], b = dev[Math.max(0, Math.min(width - 1, u + s0 + 1))];
      return a * (1 - f) + b * f;
    });
  });
  // A line that ends inside the view is still seen on the stretches that have it: average those that agree.
  const agree = (dev, ref) => {
    let ab = 0, aa = 0, bb = 0;
    for (let u = 0; u < width; u++) { ab += dev[u] * ref[u]; aa += dev[u] ** 2; bb += ref[u] ** 2; }
    return ab / Math.sqrt(Math.max(aa * bb, 1e-12));
  };
  for (let u = 0; u < width; u++) section[u] = shifted.reduce((a, d) => a + d[u], 0) / shifted.length;
  const matching = shifted.filter((d) => agree(d, section) > 0.45);
  if (matching.length < Math.max(3, MIN_RULING_SHARE * sections.length)) return null;
  for (let u = 0; u < width; u++) {
    matching.forEach((d, i) => { vals[i] = d[u]; });
    section[u] = medianOf(vals, matching.length);
  }
  // The optics can spread the colors of a line further than its brightness.
  const tint = new Float32Array(width), pair = [new Float32Array(1), new Float32Array(1)], diffs = new Float32Array(64);
  for (let u = 0; u < width; u++) {
    let n = 0;
    for (let k = 0; k < 64; k++) {
      const a = ((k + 0.5) * length) / 64, t = (2 * a) / (length - 1) - 1;
      const across = guess + slope * t + bend * (t * t - 1 / 3) + u - U;
      sample([prep.flatB, prep.flatR], horizontal ? a : across, horizontal ? across : a, pair, 0);
      const d = pair[0][0] - pair[1][0];
      if (d === d) diffs[n++] = d;
    }
    tint[u] = n >= 8 ? medianOf(diffs, n) : 0;
  }
  return { pos: guess, slope, bend, length, section, tint, U, share: matching.length / sections.length };
}

/**
 * Extent of a traced ruling and what it is made of: `lo` and `hi` as offsets, `strokes` as offsets of its single
 * lines, and `triple` when it has three evenly spaced ones, whose middle one then becomes `pos`.
 */
function measureBand(ruling, spacing) {
  const { section, tint, U } = ruling, width = section.length;
  const centered = (values) => {
    const base = medianFloat(values.filter((v) => v !== 0));
    return values.map((v) => (v !== 0 ? v - base : 0));
  };
  // A wide band can fill half of what is looked at, so the noise is read off the calmest part.
  const noiseOf = (values) => 3.1 * percentileSorted(values.map(Math.abs).filter((v) => v > 0).sort(), 25);
  const dev = centered(section), hue = centered(tint);
  const noise = noiseOf(dev);
  let peak = 0, at = U;
  for (let u = 0; u < width; u++) {
    const v = Math.abs(dev[u]) * (1 - 0.5 * Math.abs(u - U) / U);
    if (v > peak) { peak = v; at = u; }
  }
  peak = Math.abs(dev[at]);
  if (peak < Math.max(0.02, 4 * noise)) return null;

  // Strokes: centers of the parts that have the main polarity and at least 0.35 of its strength. Parts closer
  // together than the lines of a triple are the two edges of one groove.
  const sign = Math.sign(dev[at]);
  const parts = [];
  for (let u = 0; u < width; u++) {
    const v = sign * dev[u];
    if (v < 0.35 * peak) continue;
    const last = parts[parts.length - 1];
    if (last && u - last.end <= 1) { last.end = u; last.sum += v; last.moment += v * u; } else parts.push({ start: u, end: u, sum: v, moment: v * u });
  }
  const strokes = [];
  for (const part of parts) {
    const last = strokes[strokes.length - 1];
    if (last && part.moment / part.sum - last.moment / last.sum < 0.055 * spacing) { last.sum += part.sum; last.moment += part.moment; last.end = part.end; } else strokes.push(part);
  }
  const centers = strokes.map((q) => q.moment / q.sum);
  let triple = null;
  for (let a = 0; a < strokes.length; a++) {
    for (let b = a + 1; b < strokes.length; b++) {
      for (let c = b + 1; c < strokes.length; c++) {
        const d1 = centers[b] - centers[a], d2 = centers[c] - centers[b];
        if (d1 < 3 || Math.abs(d1 - d2) > Math.max(1.5, 0.3 * Math.max(d1, d2)) || d1 + d2 > 0.36 * spacing) continue;
        if (at < strokes[a].start || at > strokes[c].end) continue;
        if (!triple || d1 + d2 < triple[2] - triple[0]) triple = [centers[a], centers[b], centers[c]];
      }
    }
  }
  // The band runs on through every disturbance that is not separated from it by a stretch of plain glass.
  const edge = Math.max(0.012, 0.06 * peak, Math.min(2.5 * noise, 0.12 * peak)), hueEdge = Math.max(0.02, 0.08 * peak, 3 * noiseOf(hue)), calm = Math.max(3, Math.round(width * 0.03));
  const grow = (from, dir) => {
    let end = from;
    for (let u = from, quiet = 0; u >= 0 && u < width && quiet < calm; u += dir) {
      if (Math.abs(dev[u]) > edge || Math.abs(hue[u]) > hueEdge) { end = u; quiet = 0; } else quiet++;
    }
    return end;
  };
  const own = strokes.findIndex((q) => at >= q.start && at <= q.end);
  const center = triple ? triple[1] : centers[own];
  const lo = grow(Math.floor(triple ? triple[0] : center), -1) - 1, hi = grow(Math.ceil(triple ? triple[2] : center), 1) + 1;
  return {
    ...ruling, pos: ruling.pos + center - U, lo: lo - center, hi: hi - center, peak, polarity: sign, triple: !!triple,
    strokes: (triple || [center]).map((u) => u - center),
  };
}

/** Traces every detected ruling. Hits on the same band are merged, and gaps in the lattice are looked at again. */
function traceRulings(prep, deg, lines, spacing, horizontal) {
  const { w, h } = prep, length = horizontal ? w : h, dim = horizontal ? h : w;
  const S = spacing ?? Math.min(w, h) * 0.12;
  const reach = Math.max(8, Math.min(0.46 * S, dim * 0.09)), drift = Math.max(2, Math.min(length * 0.022, 0.4 * S));
  const bands = [];
  const add = (guess, isRetry) => {
    if (bands.some((b) => guess >= b.pos + b.lo - 1 && guess <= b.pos + b.hi + 1)) return;
    const traced = traceRuling(prep, deg, guess, horizontal, reach, drift, Math.max(24, S * 0.45));
    let band = traced && measureBand(traced, S);
    if (!band || (isRetry && band.share < 0.6 && band.peak < 0.5 * medianNumber(bands.map((b) => b.peak)))) return;
    if (Math.abs(band.pos - guess) > 2) { // centered, both sides of the band are measured equally far
      const again = traceRuling(prep, deg, band.pos, horizontal, reach, drift, Math.max(24, S * 0.45), { slope: band.slope, bend: band.bend });
      band = (again && measureBand(again, S)) || band;
    }
    if (!bands.some((b) => Math.abs(b.pos - band.pos) < 0.25 * S)) bands.push(band);
  };
  for (const line of lines) add(line, false);
  const lattice = spacing && bands.length >= 2 ? fitLattice(bands.map((b) => b.pos).sort((a, b) => a - b), spacing) : null;
  if (lattice) {
    const first = lattice.phase - Math.ceil(lattice.phase / lattice.step) * lattice.step;
    for (let p = first; p < dim; p += lattice.step) {
      if (p > 2 && p < dim - 3 && !bands.some((b) => Math.abs(b.pos - p) < 0.4 * lattice.step)) add(Math.round(p), true);
    }
  }
  return bands.sort((a, b) => a.pos - b.pos);
}

/**
 * Luma and color planes with the rulings taken out. Along each stretch between two crossings the median
 * cross-section of a band is what the ruling does to plain glass, dark edges and bright grooves alike. Dividing
 * by it leaves plain glass plain and keeps a cell that lies on the line. Where two bands cross, neither
 * cross-section holds, so the crossing is filled. Also returns the masks of all bands and of the
 * crossings, and the noise a band leaves behind.
 */
function removeRulings(prep, rowBands, colBands, deg) {
  const { w, h, flatLuma, flatR, flatG, flatB, fovMask } = prep, count = w * h;
  const planes = [flatLuma, flatR, flatG, flatB];
  const sample = gridSampler(prep, deg);
  // A groove flares where it meets another one, so a crossing reaches a little beyond the two bands.
  const FLARE = 4;
  const measure = (band, others, horizontal) => {
    const width = Math.round(band.hi - band.lo) + 1, len = band.length;
    const strips = planes.map(() => new Float32Array(width * len));
    for (let a = 0; a < len; a++) {
      const c = rulingAt(band, a);
      for (let u = 0; u < width; u++) {
        const across = c + band.lo + u;
        sample(planes, horizontal ? a : across, horizontal ? across : a, strips, a * width + u);
      }
    }
    // Stretches between crossings, cut further where they are long.
    const blocked = new Uint8Array(len);
    for (const o of others) {
      const c = rulingAt(o, band.pos);
      blocked.fill(1, Math.max(0, Math.floor(c + o.lo - FLARE)), Math.max(0, Math.min(len, Math.ceil(c + o.hi + FLARE) + 1)));
    }
    const knots = [];
    const longest = Math.max(40, Math.min(len * 0.12, 160));
    for (let a = 0; a < len;) {
      if (blocked[a]) { a++; continue; }
      let b = a;
      while (b < len && !blocked[b]) b++;
      const n = Math.max(1, Math.round((b - a) / (0.5 * longest)));
      const half = Math.max((b - a) / (2 * n), Math.min(0.5 * longest, (b - a) / 2) * 0.75);
      for (let k = 0; k < n; k++) {
        const mid = a + ((k + 0.5) * (b - a)) / n;
        knots.push({ at: mid, from: Math.max(a, Math.floor(mid - half)), to: Math.min(b, Math.ceil(mid + half)), group: a });
      }
      a = b;
    }
    const buf = new Float32Array(len);
    for (const knot of knots) {
      const stride = Math.max(1, Math.floor((knot.to - knot.from) / 40));
      knot.levels = strips.map((strip) => {
        const level = new Float32Array(width);
        for (let u = 0; u < width; u++) {
          let n = 0;
          for (let a = knot.from; a < knot.to; a += stride) { const v = strip[a * width + u]; if (v === v) buf[n++] = v; }
          level[u] = n >= 5 ? medianOf(buf, n) : NaN;
        }
        return level;
      });
    }
    return { width, knots, strips, blocked, noise: null, flare: null };
  };
  const rows = rowBands.map((b) => measure(b, colBands, true)), cols = colBands.map((b) => measure(b, rowBands, false));

  /** Level of a band at a point, and the plain glass level next to it, for one plane. */
  const levelAt = (m, c, along, u) => {
    const { knots, width } = m;
    let k = m.last ?? 0;
    while (k > 0 && knots[k].at > along && (knots[k - 1].group === knots[k].group || knots[k].from > along)) k--;
    while (k + 1 < knots.length && (knots[k + 1].at <= along || (knots[k + 1].group !== knots[k].group && knots[k + 1].from <= along))) k++;
    m.last = k;
    const a = knots[k], b = knots[k + 1];
    const u0 = Math.max(0, Math.min(width - 2, Math.floor(u))), f = Math.max(0, Math.min(1, u - u0));
    const read = (knot, x) => knot.levels[c][x];
    const mix = (get) => {
      const va = get(a);
      if (!b || b.group !== a.group || along <= a.at) return va;
      const vb = get(b);
      return va !== va ? vb : vb !== vb ? va : va + ((vb - va) * (along - a.at)) / (b.at - a.at);
    };
    const level = mix((q) => read(q, u0) * (1 - f) + read(q, u0 + 1) * f);
    const glass = mix((q) => read(q, 0) + ((read(q, width - 1) - read(q, 0)) * u) / (width - 1));
    return [level, glass === glass ? Math.max(0.9, Math.min(1.1, glass)) : 1];
  };

  // What is left of a band after division, per offset: its own unevenness, which must not pass for cells.
  const spread = (m) => {
    const { width, knots, strips } = m, len = strips[0].length / width;
    const buf = new Float32Array(len), out = new Float32Array(width);
    for (let u = 0; u < width; u++) {
      let n = 0;
      for (const knot of knots) {
        const level = knot.levels[0][u];
        if (level !== level) continue;
        for (let a = knot.from; a < knot.to; a += 3) { const v = strips[0][a * width + u]; if (v === v && n < len) buf[n++] = Math.abs(v - level) / Math.max(level, 0.55); }
      }
      out[u] = n ? 1.4826 * medianOf(buf, n) : 0;
    }
    return out;
  };
  // How a groove flares on its way into a crossing: the median over all crossings of the band, by distance.
  const FLARE_REACH = 12;
  const flareOf = (m) => {
    const { width, blocked, strips } = m, len = blocked.length;
    const ends = [];
    for (let a = 1; a < len; a++) {
      if (blocked[a] && !blocked[a - 1]) ends.push([a - 1, -1]);
      if (!blocked[a] && blocked[a - 1]) ends.push([a, 1]);
    }
    if (ends.length < 5) return null;
    const flare = strips.map(() => new Float32Array(FLARE_REACH * width)), buf = new Float32Array(ends.length);
    for (let c = 0; c < strips.length; c++) {
      for (let d = 0; d < FLARE_REACH; d++) {
        for (let u = 0; u < width; u++) {
          let n = 0;
          for (const [a, dir] of ends) {
            const along = a + d * dir;
            if (along < 0 || along >= len || blocked[along]) continue;
            const v = strips[c][along * width + u], [level] = levelAt(m, c, along, u);
            if (v === v && level === level) buf[n++] = (v - level) / Math.max(level, 0.55);
          }
          if (n >= 5) flare[c][d * width + u] = medianOf(buf, n);
        }
      }
    }
    // Distance of every position from the nearest crossing, or -1 beyond the reach.
    const dist = new Int16Array(len).fill(-1);
    for (const [a, dir] of ends) {
      for (let d = 0; d < FLARE_REACH; d++) {
        const along = a + d * dir;
        if (along >= 0 && along < len && !blocked[along] && (dist[along] < 0 || d < dist[along])) dist[along] = d;
      }
    }
    return { flare, dist };
  };
  for (const m of [...rows, ...cols]) {
    if (!m.knots.length) continue;
    m.noise = spread(m);
    m.flare = flareOf(m);
  }

  const out = planes.map((p) => new Float32Array(p));
  const bandMask = new Uint8Array(count), crossMask = new Uint8Array(count);
  const residual = new Float32Array(count);
  const cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180), cx = (w - 1) / 2, cy = (h - 1) / 2;
  const nearLine = (bands, n) => { // bands that can reach each row or column
    const list = Array.from({ length: n }, () => []);
    bands.forEach((b, i) => {
      const wander = Math.abs(b.slope) + Math.abs(b.bend) + 2 + FLARE;
      for (let p = Math.max(0, Math.floor(b.pos + b.lo - wander)); p <= Math.min(n - 1, Math.ceil(b.pos + b.hi + wander)); p++) list[p].push(i);
    });
    return list;
  };
  const rowsAt = nearLine(rowBands, h), colsAt = nearLine(colBands, w);
  const pick = (list, bands, across, along, margin) => {
    for (const i of list || []) {
      const u = across - rulingAt(bands[i], along) - bands[i].lo;
      if (u >= -margin && u <= bands[i].hi - bands[i].lo + margin) return [i, u];
    }
    return null;
  };
  for (let i = 0; i < count; i++) {
    if (!fovMask[i]) continue;
    const x = i % w, y = (i / w) | 0;
    const gx = deg ? cx + cos * (x - cx) - sin * (y - cy) : x, gy = deg ? cy + sin * (x - cx) + cos * (y - cy) : y;
    const row = pick(rowsAt[Math.round(gy)], rowBands, gy, gx, 0), col = pick(colsAt[Math.round(gx)], colBands, gx, gy, 0);
    if (!row && !col) continue;
    bandMask[i] = 1;
    if (row ? pick(colsAt[Math.round(gx)], colBands, gx, gy, FLARE) : pick(rowsAt[Math.round(gy)], rowBands, gy, gx, FLARE)) { crossMask[i] = 1; for (const p of out) p[i] = 1; continue; }
    const [k, u] = row || col, m = (row ? rows : cols)[k], along = row ? gx : gy;
    if (!m.knots.length) continue;
    const noise = m.noise[Math.min(m.width - 1, Math.round(u))];
    const d = m.flare ? m.flare.dist[Math.max(0, Math.min(m.flare.dist.length - 1, Math.round(along)))] : -1;
    residual[i] = d < 0 ? noise : noise * 1.6;
    for (let c = 0; c < planes.length; c++) {
      const [level, glass] = levelAt(m, c, along, u);
      if (level !== level) { out[c][i] = 1; continue; }
      const flare = d < 0 ? 0 : m.flare.flare[c][d * m.width + Math.min(m.width - 1, Math.round(u))];
      const left = (planes[c][i] - level) / Math.max(level / glass, 0.55) - flare;
      const keep = Math.max(0, Math.min(1, (Math.abs(left) / Math.max(noise, 0.004) - 1.5) / 2));
      out[c][i] = Math.max(0, Math.min(2, glass + left * keep));
    }
  }
  return { luma: out[0], r: out[1], g: out[2], b: out[3], bandMask, crossMask, residual };
}

// ---------- Stage 3: Multi-Scale LoG + Watershed Clump Splitting + Viability ----------

/** Stain thresholds that decide what is a cell. The user's own settings only decide its live or dead label. */
const STAIN_DEFAULTS = defaultParams();
/**
 * The same thresholds, relaxed where the caller relaxed both color ones, as a lamp calibration does for pale
 * stain. Stricter ones only change labels: a cell does not stop being one because it is hardly blue.
 */
function cellStainLimits(params) {
  const { blue_lab_b_threshold: labB, blue_excess_threshold: excess } = STAIN_DEFAULTS;
  if (!(params.blue_lab_b_threshold >= labB && params.blue_excess_threshold <= excess && params.blue_excess_threshold > 0)) return STAIN_DEFAULTS;
  return { ...STAIN_DEFAULTS, blue_lab_b_threshold: params.blue_lab_b_threshold, blue_excess_threshold: params.blue_excess_threshold };
}
/** Farthest a cell's bright core lies from the middle of its outline, relative to the radius of that outline. */
const MAX_OFF_CENTER = 0.45;
/** Smallest radius of a dark cell, relative to that of the typical bright one. */
const MIN_DARK_SIZE = 0.45;
/** Bright grains inside a dead cell stay below this many times the faintest contrast of a cell. */
const GRAIN_CONTRAST = 2.2;
/** Stained hits on a live cell's rim that are paler than this b* are color fringes of the lens. */
const FRINGE_LAB_B = -12;

/**
 * Widest spread of brightness that plain glass has by itself: in phone photos its texture reaches 0.03, several times
 * the noise of single pixels. A wider spread comes from cells. Taken for noise, it would hide the more of them the more there are.
 */
const MAX_GLASS_SPREAD = 0.05;

/** The photo with its rulings taken out, as brightness, darkness and blue excess. Nothing here depends on cell settings. */
function readTones(source, grid, open, hasOutlines) {
  const prep = grid.cleaned ? { ...source, flatR: grid.cleaned.r, flatG: grid.cleaned.g, flatB: grid.cleaned.b } : source;
  const { w, h, flatR, flatB, fovMask } = prep;
  const luma = grid.inpaintedLuma;
  const count = w * h;

  const sampling = Math.max(4, Math.floor(count / 250000)); // every 4th pixel, or fewer in a large image
  const blueSamples = [];
  for (let i = 0; i < count; i += sampling) if (fovMask[i]) blueSamples.push(flatB[i] - flatR[i]);
  const blueMed = medianFloat(blueSamples);
  const blueNoise = 1.4826 * medianFloat(blueSamples.map((v) => Math.abs(v - blueMed)));

  const darkCombined = new Float32Array(count);
  const blueExcess = new Float32Array(count);
  const fovLumaSamples = [];
  for (let i = 0; i < count; i++) {
    // Color noise is well above luma noise in a dim photo, and would join separate cells into one area.
    const bExc = prep.falseColor[i] ? 0 : Math.max(0, Math.min(1, flatB[i] - flatR[i] - 2 * blueNoise));
    blueExcess[i] = bExc;
    const dark = Math.max(0, Math.min(1, 1 - luma[i]));
    const blueSig = Math.min(1, bExc * 2.5);
    darkCombined[i] = Math.max(dark, blueSig * 0.9);
    if (fovMask[i] && i % sampling === 0) fovLumaSamples.push(luma[i]);
  }
  const tones = { prep, luma, darkCombined, blueExcess, blueNoise, isBlind: fovLumaSamples.length < 64 };
  if (tones.isBlind) return tones;

  const pxPerUmWork = grid.calibration.px_per_micron * prep.scale;
  const middle = medianFloat(fovLumaSamples);
  const spread = medianFloat(fovLumaSamples.map((v) => Math.abs(v - middle))) * 1.4826;
  // Where cells cover much of the view, the middle value lies inside them, and the glass between them looks bright.
  const bgMed = spread > MAX_GLASS_SPREAD ? commonest(fovLumaSamples) : middle;
  const noise = noiseLevel(luma, open, w, h);
  const tint = new Float32Array(count);
  for (let i = 0; i < count; i++) tint[i] = fovMask[i] && !prep.falseColor[i] ? flatB[i] - flatR[i] : 0;
  return {
    ...tones, bgMed, tint, noise,
    noiseSigma: Math.max(0.012, noise, Math.min(spread, MAX_GLASS_SPREAD)),
    uneven: hasOutlines ? unevenness(prep, luma, blueMed) : null, // null where cells are not outlined
    darkAreas: findDarkAreas(prep, pxPerUmWork),
  };
}

/** The most common brightness, to 0.005. */
function commonest(lumas) {
  const bins = new Float64Array(500);
  for (const v of lumas) bins[Math.max(0, Math.min(499, Math.round(v * 200)))]++;
  const near = bins.map((_, k) => bins.subarray(Math.max(0, k - 2), k + 3).reduce((a, n) => a + n, 0));
  return near.indexOf(near.reduce((a, n) => Math.max(a, n), 0)) / 200;
}

/** Smallest and largest cell radius looked for, in working px. */
function radiusRange({ prep: { w, h, scale }, grid }, params) {
  const pxPerUmWork = grid.calibration.px_per_micron * scale;
  const wantedMinR = Math.max(1.5, params.min_cell_diameter_um * 0.5 * pxPerUmWork);
  const maxR = Math.min(Math.min(w, h) * 0.12, Math.max(wantedMinR + 2.2, params.max_cell_diameter_um * 0.5 * pxPerUmWork));
  // With a scale typed far too large, cells would be wider than the photo, and every search window as well.
  return { minR: Math.min(wantedMinR, maxR), maxR };
}

/** Which settings the maps of stage 2 were made with, on top of those of stage 1. */
const stage2Key = (s1, params) => JSON.stringify([s1.key, params.min_cell_diameter_um, params.max_cell_diameter_um, params.use_coarse_log]);

/**
 * Stage 2: how strongly every pixel looks like the center of a bright or a dark spot, over all cell sizes, and
 * the best size. Depends on stage 1 and on the size limits only. Nothing may write to the result, which is reused.
 */
export function computeStage2LoG(s1, userParams = {}) {
  const t0 = performance.now();
  const { params } = settle(userParams, s1.width, s1.height);
  const { prep, luma, darkCombined, blueExcess, isBlind, darkAreas } = s1.tones;
  const { minR, maxR } = radiusRange(s1, params);
  const { w, h, fovMask } = prep, count = w * h;
  const s2 = { key: stage2Key(s1, params), minR, maxR, darkCombined, blueExcess };
  if (isBlind) return { ...s2, ms: performance.now() - t0 };

  // Multi-scale LoG sigmas. On a ruled chamber more than 6 would add hits on what is left of the rulings.
  const minSigma = Math.max(0.85, (minR * 0.65) / Math.SQRT2);
  const maxSigma = Math.min(14.0, Math.max(minSigma + 0.6, (maxR * 0.80) / Math.SQRT2));
  const numScales = Math.max(4, Math.min(!s1.grid.cleaned && maxR > 4 * minR ? 8 : 6, Math.round(Math.log2(maxSigma / minSigma) * 2.4) + 2));
  const sigmas = [];
  for (let k = 0; k < numScales; k++) {
    const t = numScales > 1 ? k / (numScales - 1) : 0;
    sigmas.push(minSigma * Math.pow(maxSigma / minSigma, t));
  }

  const liveMax = new Float32Array(count);
  const liveBestS = new Float32Array(count).fill(sigmas[0]);
  const darkMax = new Float32Array(count);
  const darkBestS = new Float32Array(count).fill(sigmas[0]);

  // The faster filter shifts a few faint hits, which only a cut-out eyepiece view with its many pixels makes up for.
  const respond = prep.isCrop && params.use_coarse_log ? coarseLoG : negativeScaleNormalizedLoG, ofLuma = {}, ofDark = {};
  for (const sf of sigmas) {
    const logLive = respond(luma, w, h, sf, ofLuma);
    const logDark = respond(darkCombined, w, h, sf, ofDark);
    for (let i = 0; i < count; i++) {
      if (logLive[i] > liveMax[i]) { liveMax[i] = logLive[i]; liveBestS[i] = sf; }
      if (logDark[i] > darkMax[i]) { darkMax[i] = logDark[i]; darkBestS[i] = sf; }
    }
  }

  const borderMargin = Math.min(Math.max(2, Math.round(minR * 0.6)), Math.floor(Math.min(w, h) / 4));
  const innerFOV = erodeMask(fovMask, w, h, borderMargin);
  const useFOV = innerFOV.includes(1) ? innerFOV : fovMask;
  for (let i = 0; i < count; i++) {
    if (!useFOV[i]) { liveMax[i] = 0; darkMax[i] = 0; }
  }
  const wideAreas = findWideAreas(prep, darkAreas, s1.grid.calibration.px_per_micron * prep.scale, maxR);
  return { ...s2, liveMax, liveBestS, darkMax, darkBestS, useFOV, wideAreas, ms: performance.now() - t0 };
}

/** Finds the cells in the maps of the first two stages. Writes to neither. */
function detectCells(s1, s2, params) {
  const { grid, tones, paleSpots } = s1;
  if (tones.isBlind) return { cells: [], doubts: [], isTooSmall: false, blobShare: 0 };
  const { prep, luma, darkCombined, blueExcess, blueNoise, bgMed, noiseSigma } = tones;
  const { minR, maxR, liveMax, liveBestS, darkMax, darkBestS, useFOV, wideAreas } = s2;
  const { w, h, fovMask, scale } = prep;
  const count = w * h;
  const pxPerUmWork = grid.calibration.px_per_micron * scale;

  const sensScale = Math.max(0.45, Math.min(1.85, 1.65 - 1.18 * params.sensitivity));
  const liveThresh = Math.max(0.055 * sensScale, noiseSigma * 2.6 * sensScale);
  const darkThresh = Math.max(0.072 * sensScale, noiseSigma * 3.1 * sensScale);
  const darkFgThresh = Math.max(0.11 * sensScale, noiseSigma * 3.6 * sensScale);

  let darkFg = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    darkFg[i] = fovMask[i] && darkCombined[i] > darkFgThresh ? 1 : 0;
  }
  if (minR >= 3.2) darkFg = dilateMask(erodeMask(darkFg, w, h, 1), w, h, 1);
  darkFg = erodeMask(dilateMask(darkFg, w, h, 1), w, h, 1);

  const peakR = Math.max(2, Math.round(minR));
  const darkPeakR = Math.max(2, Math.round(minR * 1.2));
  const invScale = 1 / Math.max(scale, 1e-6);

  const context = { luma, darkCombined, blueNoise, bgMed, prep, grid, params, limits: cellStainLimits(params), minR, maxR, sensScale, noiseSigma, liveThresh, invScale, isOutlined: !!tones.uneven };

  // (A) Bright-core live peaks
  const liveCoreMin = bgMed + Math.max(0.036 * sensScale, noiseSigma * 1.7);
  const liveCands = [];
  const validatedLive = [];
  const liveWorkCircles = [];
  const liveHaloExcl = new Uint8Array(count);

  for (let y = peakR; y < h - peakR; y++) {
    const row = y * w;
    for (let x = peakR; x < w - peakR; x++) {
      const idx = row + x;
      const val = liveMax[idx];
      if (val < liveThresh || luma[idx] < liveCoreMin) continue;
      if (!isLocalMax(liveMax, w, h, x, y, peakR)) continue;
      const rEst = liveBestS[idx] * Math.SQRT2;
      // The smallest scale gives r = 0.65 * minR, so a tighter cut-off would discard all of it.
      if (rEst < minR * 0.60 || rEst > maxR * 1.25) continue;

      const cell = validateCandidate(
        { x, y, r: rEst, score: val, isBright: true, wasSplit: false, preCirc: null },
        context, []
      );
      if (!cell) continue;
      const cand = { x, y, r: rEst, cell, ...outerProfile(luma, w, h, x, y, bgMed, maxR) };
      // A dead cell can keep a bright center. It is stained if both that center and the whole cell are blue;
      // a color fringe is blue on one part of the cell only.
      if (isStained(stainWithin(prep, x, y, Math.max(1.1, rEst * 0.58)), params)
        && isStained(stainWithin(prep, x, y, cand.outer * 0.9), params)) cell.is_live = false;
      liveCands.push(cand);
    }
  }

  // Phase contrast turns live cells around: a dark body in a bright halo, which would pass for several cells.
  const inverted = findInvertedCells(darkMax, darkBestS, luma, w, h, { bgMed, minR, maxR, useFOV, peakR: darkPeakR, floor: 0.06 * sensScale })
    .map((c) => ({ ...c, cell: validateCandidate({ ...c, score: darkMax[Math.round(c.y) * w + Math.round(c.x)], isBright: false, isInverted: true, wasSplit: false, preCirc: null }, context, []) }))
    .filter((c) => c.cell);
  if (inverted.length) {
    const onHalo = (k) => inverted.some((c) => Math.hypot(c.x - k.x, c.y - k.y) < 2.1 * c.r);
    for (let i = liveCands.length - 1; i >= 0; i--) if (onHalo(liveCands[i])) liveCands.splice(i, 1);
  }

  // The gap between two dark halos looks like a small bright cell. Going from strongest to weakest, drop
  // hits inside a stronger cell, and nearby hits with under 30% of its contrast. The distances and the
  // ratio match the Python engine (GHOST_* in detector.py).
  liveCands.sort((a, b) => b.strength - a.strength);
  const { tint } = tones;
  const crowd = tones.uneven ? outlineCells(liveCands, tones, maxR, params.min_cell_diameter_um * pxPerUmWork, params.expected_diameter_um * pxPerUmWork) : null;
  const isOpenField = crowd && !grid.cleaned; // outlined, but without rulings
  const minOuter = (0.85 * params.min_cell_diameter_um * pxPerUmWork) / (2 * OUTER_TO_CELL);
  for (const { x, y, r, cell, outer, disc, strength, body } of liveCands) {
    if (outer < minOuter) continue;
    const contrast = cell.core_contrast;
    if (crowd) {
      const { open_rim: openRim, ...rest } = cell;
      delete cell.open_rim;
      if (rest.core_contrast < crowd.faintest || body.r < crowd.smallest) continue;
      // The bright halo around a cell is hit too, at the edge of the outline that the hit leads to. Beside rulings,
      // where the light may come from one side, the bright spot of a cell can lie there as well.
      if (isOpenField && (Math.hypot(x - body.x, y - body.y) > MAX_OFF_CENTER * body.r || strength < 0.75 * crowd.strengthOf(body))) continue;
      if (openRim && (contrast < 1.4 * crowd.faintest || body.r < 1.2 * crowd.smallest)) continue;
      // Grains and folds inside a pale dead cell are bright, but the cell around them is blue. The dark rim of a live
      // cell can look as blue through some cameras, but around a far brighter core.
      const stain = measureStain(tint, luma, fovMask, w, h, Math.round(body.x), Math.round(body.y), Math.max(2.5, 0.85 * Math.min(body.r, crowd.sizeOf(body))), grid.cleaned, 0.045);
      if (stain && stain.even >= 6 && contrast < GRAIN_CONTRAST * crowd.faintest) continue;
    }
    const isGhost = liveWorkCircles.some((k) => {
      const d = Math.hypot(k.x - x, k.y - y);
      if (d < 0.7 * k.outer || (d < 2 * k.outer && contrast < 0.3 * k.contrast)) return true;
      // Two cells that touch have a dark gap between them. Without one, both hits are spots on one cell.
      if (!crowd) return false;
      const typical = crowd.sizeOf(k.body);
      if (d < 1.5 * typical && contrast < 0.7 * k.contrast) return true; // the gap where touching cells meet
      const shared = Math.hypot(k.body.x - body.x, k.body.y - body.y) < 0.6 * Math.min(k.body.r, body.r) && Math.max(k.body.r, body.r) < 1.35 * typical;
      return shared || (d < 1.4 * typical && lowestBetween(luma, w, k, { x, y }) > bgMed + 0.12 * Math.min(contrast, k.contrast));
    });
    if (isGhost) continue;
    // radius_px stays the bright core, which signal measurement relies on.
    cell.outer_radius_px = Math.round(outer * invScale * 100) / 100;
    cell.diameter_um = Math.round(((2 * outer * OUTER_TO_CELL) / pxPerUmWork) * 100) / 100;
    cell.covered_diameter_um = Math.round(((2 * disc) / pxPerUmWork) * 100) / 100; // for how crowded the slide is
    validatedLive.push(cell);
    liveWorkCircles.push({ x, y, r, outer, contrast, strength, isLive: cell.is_live, body });
    const exclR = Math.max(r * 1.9, minR * 1.6);
    const rr = Math.ceil(exclR);
    const rSq = exclR * exclR;
    for (let ey = Math.max(0, y - rr); ey <= Math.min(h - 1, y + rr); ey++) {
      const erow = ey * w;
      const dy = ey - y;
      for (let ex = Math.max(0, x - rr); ex <= Math.min(w - 1, x + rr); ex++) {
        const dx = ex - x;
        if (dx * dx + dy * dy <= rSq) liveHaloExcl[erow + ex] = 1;
      }
    }
  }

  // (B) Dark / Trypan Blue peaks + Watershed clump splitting
  const darkFgClean = new Uint8Array(count);
  const bluePixMin = STAIN_DEFAULTS.blue_excess_threshold * 0.8;
  for (let i = 0; i < count; i++) {
    darkFgClean[i] = darkFg[i] && (!liveHaloExcl[i] || blueExcess[i] >= bluePixMin) ? 1 : 0;
  }

  const tooLarge = removeLargeBlobs(darkFgClean, prep, pxPerUmWork, maxR, wideAreas);

  const darkCands = params.split_clumps
    ? detectDarkWithWatershed(darkFgClean, darkMax, darkBestS, blueExcess, w, h, minR, maxR, darkPeakR, darkThresh, params)
    : detectDarkSimple(darkFgClean, darkMax, darkBestS, w, h, darkPeakR, darkThresh);

  // The shaded side of a live cell is dark and blue, but a crescent. A dead cell beside it is a full disc.
  const isStainedDisc = (cand) => {
    const s = measureStain(tint, luma, fovMask, w, h, Math.round(cand.x), Math.round(cand.y), Math.max(cand.r, 0.7 * crowd.typical), grid.cleaned, 0.045);
    return s && s.even >= 7;
  };
  const validatedDark = [];
  for (const { cell } of inverted) validatedDark.push(cell);
  for (const cand of darkCands) {
    if (cand.r < minR * 0.65 || cand.r > maxR * 1.25) continue;
    if (inverted.some((c) => Math.hypot(c.x - cand.x, c.y - cand.y) < 1.6 * c.r)) continue;
    const cell = validateCandidate(
      cand, context, liveWorkCircles
    );
    if (!cell) continue;
    const isArtifact = liveWorkCircles.some((k) => {
      const d = Math.hypot(cand.x - k.x, cand.y - k.y);
      if (crowd && k.isLive && d < k.outer + crowd.sizeOf(k.body) && !isStainedDisc(cand)) return true;
      if (!k.isLive) return d < 0.7 * k.outer; // the same stained cell, already found by its bright center
      return d < k.outer && cell.lab_b > FRINGE_LAB_B && k.strength > Math.abs(cell.core_contrast);
    });
    const isRepeat = crowd && validatedDark.some((d) => Math.hypot(d.x - cell.x, d.y - cell.y) < 0.9 * Math.max(d.radius_px, cell.radius_px));
    // What is left of a live cell's dark rim is an arc, and specks of dye are far smaller than the cells.
    const isScrap = isOpenField && (cand.r < Math.max(0.85 * minR, MIN_DARK_SIZE * crowd.typical * OUTER_TO_CELL) || (!cell.is_live && !isStainedDisc(cand)));
    if (!isArtifact && !isRepeat && !isScrap) validatedDark.push(cell);
  }

  // (C) Soft, pale stained discs, which are neither dark nor blue enough pixel by pixel for the path above.
  for (const spot of pickPaleStain(paleSpots, liveWorkCircles)) {
    const old = validatedDark.findIndex((c) => Math.hypot(c.x * scale - spot.x, c.y * scale - spot.y) < spot.r);
    if (old >= 0) continue;
    const cell = paleCell(spot, prep, luma, params, invScale, grid.calibration.px_per_micron);
    validatedDark.push(cell);
  }

  // A bright grain inside a dead cell is part of it.
  const isGrain = (c) => crowd && c.is_live && c.core_contrast < GRAIN_CONTRAST * crowd.faintest
    && validatedDark.some((d) => !d.is_live && Math.hypot(d.x - c.x, d.y - c.y) < 1.4 * d.radius_px);
  const found = [...validatedLive.filter((c) => !isGrain(c)), ...validatedDark].filter((c) => !tooLarge.count || !tooLarge.covers(c.x * scale, c.y * scale, Math.max(3, (c.outer_radius_px ?? c.radius_px) * scale)));
  const kept = nmsCircles(found, params.nms_iou_threshold);
  kept.sort((a, b) => {
    const ra = Math.round(a.y / 20), rb = Math.round(b.y / 20);
    return ra === rb ? a.x - b.x : ra - rb;
  });
  kept.forEach((c, i) => { c.id = i + 1; });

  const doubts = []; // [warning code, text]
  const isNuclei = params.stain_semantics === "stained_is_target", things = isNuclei ? "nuclei" : "cells";
  if (tooLarge.count) {
    doubts.push(["LARGE_AREA_IGNORED", `Ignored ${tooLarge.count} dark area${tooLarge.count === 1 ? "" : "s"} far larger than a cell (dye precipitate, debris or a dense clump). Cells there are not counted; check the photo.`]);
  }
  const typicalPx = params.expected_diameter_um * pxPerUmWork;
  if (typicalPx < MIN_CELL_WORK_PX) {
    const effect = isNuclei ? "" : typicalPx < MIN_STAIN_WORK_PX ? ", and live cannot be told from dead" : ", and viability can be off either way";
    doubts.push(["SMALL_CELL_RES", `Cells are only about ${typicalPx.toFixed(1)} px wide. Many may be missed${effect}. Use a higher magnification or a sharper, larger photo.`]);
  }
  if (inverted.length >= 8 && inverted.length > 0.15 * kept.length) {
    doubts.push(["INVERTED_PHASE", `Many ${things} are dark with a bright halo, as in phase contrast or far out of focus. Fainter ones are missed, so the count may read low. ${isNuclei ? "Refocus, or use brightfield." : "In brightfield, refocus until live cells have bright centers."}`]);
  }

  return { cells: kept, doubts, isTooSmall: typicalPx < MIN_STAIN_WORK_PX, blobShare: tooLarge.fovFraction };
}

/** How far every pixel is from plain glass, in brightness or in color, slightly smoothed. */
function unevenness({ w, h, flatR, flatB, fovMask }, luma, blueMed) {
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) if (fovMask[i]) out[i] = Math.max(Math.abs(luma[i] - 1), Math.abs(flatB[i] - flatR[i] - blueMed));
  return gaussianBlur(out, w, h, 0.8);
}

/**
 * Widest stretch of plain glass inside an outline, as a fraction of the radius of the hit. Between the bright middle and
 * the dark rim of a live cell the light passes through that of the glass, and the closer the photo, the more pixels that
 * takes. Same rule as `rimGap` in the Swift engine.
 */
const RIM_GAP = 0.6;

/**
 * Outline of whatever a hit lies on: its center and radius (working px), from how far it stays different from
 * plain glass along 16 rays. Light from one side makes one bright spot off the center of a cell, so the search
 * moves to the middle of the outline and looks again. The median ray is not misled by a cell that touches.
 * `maxGap` is the widest stretch of plain glass inside an outline, in steps of half a pixel.
 */
function bodyAround(uneven, w, h, x, y, level, maxR, maxGap) {
  let cx = x, cy = y, r = 0;
  for (let pass = 0; pass < 3; pass++) {
    const reach = RAYS.map(([ux, uy]) => {
      let d = 0;
      for (let t = 0.5, gap = 0; t <= maxR && gap < maxGap; t += 0.5) {
        const px = Math.round(cx + t * ux), py = Math.round(cy + t * uy);
        if (px < 0 || py < 0 || px >= w || py >= h) break;
        if (uneven[py * w + px] > level) { d = t; gap = 0; } else gap++;
      }
      return d;
    });
    r = medianNumber(reach);
    let dx = 0, dy = 0;
    reach.forEach((d, k) => { const t = Math.min(d, 1.4 * r); dx += t * RAYS[k][0]; dy += t * RAYS[k][1]; });
    if (pass === 2) break;
    // Opposite rays of a circle seen from off its center differ by twice the shift along them.
    const nx = cx + dx / 8, ny = cy + dy / 8;
    if (Math.hypot(nx - x, ny - y) > maxR * 0.7) break;
    cx = nx; cy = ny;
  }
  return { x: cx, y: cy, r };
}

/** A phone that sharpens its photos triples the contrast of the strongest cells, but hardly that of the others. */
const MAX_FAINTEST = 0.14;

/** Fewest cells that stand alone from which the size of the cells in a photo is read. */
const MIN_ISOLATED = 12;
/** Two kinds of cells are told apart when the 90th percentile of the radii is this many times the 10th, ... */
const MIXED_SPREAD = 1.8;
/** ... and at least this share of the cells is of the smaller kind. Fewer are specks. */
const MIXED_SHARE = 0.25;

/** An outline this many times as wide as the hit's own dark rim has run on into the cells next to it. */
const RUN_ON = 1.4;

/**
 * Outlines every bright hit (`body`) and returns what the cells of this photo look like: their `typical` outline
 * radius, `sizeOf(body)` and `strengthOf(body)` for the kind of cell a body is closest to, and the `smallest` radius
 * and `faintest` contrast still taken for a cell. Specks and folds of a plastic slide are smaller and fainter than the
 * cells around them, which shows only once there are enough cells. The outline of a cell in a clump takes in its
 * neighbors, so sizes are read from cells that stand alone. With too few of those, a cell is taken to be as wide as
 * `expected`.
 */
function outlineCells(cands, { prep, luma, uneven }, maxR, minDiameter, expected) {
  for (const c of cands) {
    const level = Math.max(0.07, 0.2 * c.cell.core_contrast), maxGap = Math.max(3, Math.round((RIM_GAP * c.r) / 0.5));
    c.body = bodyAround(uneven, prep.w, prep.h, c.x, c.y, level, maxR, maxGap);
  }
  const upperContrast = (list) => percentileSorted(list.map((c) => c.cell.core_contrast).sort((a, b) => a - b), 75);
  const least = (0.85 * minDiameter) / (2 * OUTER_TO_CELL), hasMany = cands.length >= 20;
  const strong = upperContrast(cands), clear = cands.filter((c) => c.cell.core_contrast >= 0.6 * strong);

  const findKinds = () => {
    const wide = clear.filter((c) => c.body.r >= least);
    // Several hits on one cell, as on the halo around it, lead to the same outline and are no neighbors.
    const alone = wide.filter(({ body: a }, i) => !wide.some(({ body: b }, k) => {
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      return k !== i && d < 1.5 * (a.r + b.r) && d >= 0.6 * Math.min(a.r, b.r);
    })).filter(({ body: a }, i, list) => !list.slice(0, i).some(({ body: b }) => Math.hypot(a.x - b.x, a.y - b.y) < 0.6 * Math.min(a.r, b.r)));
    const radii = alone.map((c) => c.body.r).sort((a, b) => a - b);
    return { alone, kinds: !hasMany || radii.length < MIN_ISOLATED ? [0.5 * expected] : splitSizes(radii) };
  };

  // A hit whose own rim is as wide as a cell is a cell, however far the outline runs on. Spots and halos have a far
  // narrower one. Where nearly everything is in clumps, what stands alone is a clump and says nothing about cells.
  const hasOwnRim = (c, size) => c.body.r > RUN_ON * c.outer && c.outer >= size;
  const isClumped = clear.filter((c) => hasOwnRim(c, 0.5 * expected)).length > 0.75 * clear.length;
  const cellSize = isClumped ? 0.5 * expected : findKinds().kinds[0];
  for (const c of cands) if (hasOwnRim(c, 1.1 * cellSize)) c.body = { x: c.x, y: c.y, r: c.outer };

  const { alone, kinds: [typical, larger = typical] } = findKinds(), isSmaller = (body) => body.r <= (typical + larger) / 2;
  // Small cells are fainter, and are not to be measured by the large ones between them.
  const strongSmall = larger > typical ? upperContrast(alone.filter((c) => isSmaller(c.body))) : strong;
  return {
    typical,
    sizeOf: (body) => (isSmaller(body) ? typical : larger),
    strengthOf: (body) => (!hasMany ? 0 : larger > typical && isSmaller(body) ? strongSmall : strong),
    smallest: hasMany ? Math.max(least, 0.62 * typical) : least,
    faintest: hasMany ? Math.min(0.4 * strong, MAX_FAINTEST) : 0,
  };
}

/** Median of the sorted `radii`, or the medians of the smaller and the larger ones when they are of two kinds. */
function splitSizes(radii) {
  const n = radii.length;
  if (percentileSorted(radii, 90) >= MIXED_SPREAD * percentileSorted(radii, 10)) {
    // The cut that leaves the least spread on both sides
    const sums = [0], squares = [0];
    for (const r of radii) { sums.push(sums.at(-1) + r); squares.push(squares.at(-1) + r * r); }
    const spread = (a, b) => squares[b] - squares[a] - (sums[b] - sums[a]) ** 2 / (b - a);
    let cut = 1;
    for (let k = 2; k < n; k++) if (spread(0, k) + spread(k, n) < spread(0, cut) + spread(cut, n)) cut = k;
    if (cut >= MIXED_SHARE * n && n - cut >= 0.1 * n) return [medianNumber(radii.slice(0, cut)), medianNumber(radii.slice(cut))];
  }
  return [medianNumber(radii)];
}

/** Lowest luma on the straight line between two points. */
function lowestBetween(luma, w, a, b) {
  const n = Math.max(2, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 1.5));
  let low = Infinity;
  for (let k = 0; k <= n; k++) {
    low = Math.min(low, luma[Math.round(a.y + ((b.y - a.y) * k) / n) * w + Math.round(a.x + ((b.x - a.x) * k) / n)]);
  }
  return low;
}

/**
 * Round dark bodies with a bright halo on nearly all sides, as { x, y, r }: live cells in phase contrast, or
 * ones far out of focus. The body has to be dark all over, which the dark ring of an ordinary live cell is not.
 */
function findInvertedCells(darkMax, darkBestS, luma, w, h, { bgMed, minR, maxR, useFOV, peakR, floor }) {
  const cells = [];
  for (let y = peakR; y < h - peakR; y++) {
    for (let x = peakR; x < w - peakR; x++) {
      const i = y * w + x;
      if (!useFOV[i] || darkMax[i] < 0.6 * floor || luma[i] > bgMed - floor || !isLocalMax(darkMax, w, h, x, y, peakR)) continue;
      const r = darkBestS[i] * Math.SQRT2;
      if (r < minR || r > maxR) continue;
      let body = 0, bodyMax = -Infinity, halos = 0;
      for (const [ux, uy] of RAYS) {
        const at = (d) => luma[Math.max(0, Math.min(h - 1, Math.round(y + d * uy))) * w + Math.max(0, Math.min(w - 1, Math.round(x + d * ux)))];
        const v = (at(0) + at(0.35 * r) + at(0.6 * r)) / 3;
        body += v / RAYS.length;
        bodyMax = Math.max(bodyMax, v);
        let halo = -Infinity;
        for (let d = 0.9 * r; d <= 1.8 * r + 1; d += 0.5) halo = Math.max(halo, at(d));
        if (halo > bgMed + 0.25 * (bgMed - luma[i]) && halo > bgMed + 0.03) halos++;
      }
      if (bgMed - body < floor || bodyMax > bgMed - 0.4 * (bgMed - body) || halos < 12) continue;
      cells.push({ x, y, r });
    }
  }
  return cells;
}

/** Radii (µm) of the discs looked for as pale stained cells. */
const PALE_RADII_UM = [6, 8.5, 12];
/**
 * Least blue excess of such a disc over the glass around it, and the least response to a spot of its size. Set on
 * phone photos of HEK293 cells, where the faintest stain has 0.030 and
 * eleven blank slides show nothing above it inside the counted square (a few spots outside it do pass).
 */
const PALE_EXCESS = 0.03, PALE_SCORE = 0.02;
/** The excess also has to be this many times the unevenness of the color of plain glass, at the scale of a cell. */
const PALE_NOISE_RATIO = 6;

/**
 * Dead cells that took up little dye: round, evenly pale blue against the glass right around them, and hardly
 * darker than it. Judged on local color, because the light itself can be tinted differently across the view.
 * These are all candidates, strongest first; pickPaleStain drops those that a live cell explains.
 */
function findPaleStain({ prep: { w, h, fovMask }, luma, tint }, pxPerUm, cleaned) {
  const count = w * h;
  const radii = PALE_RADII_UM.map((um) => um * pxPerUm).filter((r) => r >= 3 && 2 * Math.ceil(2.1 * r) < Math.min(w, h));
  if (!radii.length) return [];
  // Single pixels are far noisier than the mean of a disc, so the noise is measured after smoothing.
  const fine = gaussianBlur(tint, w, h, 2 * pxPerUm), wide = gaussianBlur(tint, w, h, 6 * pxPerUm), rough = [];
  for (let i = 0; i < count; i += 3) if (fovMask[i] && !cleaned?.bandMask[i]) rough.push(Math.abs(fine[i] - wide[i]));
  const minExcess = Math.max(PALE_EXCESS, PALE_NOISE_RATIO * 1.4826 * medianFloat(rough));
  const spots = [], shared = {};
  for (const R of radii) {
    const log = coarseLoG(tint, w, h, (0.85 * R) / Math.SQRT2, shared);
    const reach = Math.max(2, Math.round(0.7 * R)), outer = Math.ceil(2.1 * R);
    for (let y = outer; y < h - outer; y++) {
      for (let x = outer; x < w - outer; x++) {
        const i = y * w + x;
        if (log[i] < PALE_SCORE || !fovMask[i] || !isLocalMax(log, w, h, x, y, reach)) continue;
        const spot = measureStain(tint, luma, fovMask, w, h, x, y, R, cleaned, minExcess);
        if (spot) spots.push({ x, y, r: R, score: log[i], isSmall: R === radii[0], ...spot });
      }
    }
  }
  spots.sort((a, b) => b.score - a.score);
  return spots.filter((s) => {
    if (s.dark > -0.03 || s.dark < -0.22 || s.fill < 0.65 || s.even < 7 || s.alone < 6 || s.besideDark) return false;
    // On a ruling, the uneven color of the line itself has to be beaten. What is left of a line runs on along it.
    return !(s.onBand > 0.05 && (s.alone < 7 || s.excess < 0.065 || s.dark > -0.055 || s.score < 0.045 || s.isSmall));
  });
}

/** The pale discs that are cells of their own: not the shaded side of a live cell, which is blue too, and found once. */
function pickPaleStain(spots, live) {
  const kept = [];
  for (const s of spots) {
    if (live.some((k) => {
      const c = k.body ?? k, reach = Math.max(k.body?.r ?? 0, k.body ? 0 : k.outer);
      return Math.hypot(c.x - s.x, c.y - s.y) < reach + (s.isSmall ? 1.2 : 0.6) * s.r;
    })) continue;
    if (!kept.some((k) => Math.hypot(k.x - s.x, k.y - s.y) < 0.9 * Math.max(k.r, s.r))) kept.push(s);
  }
  return kept;
}

/** Offsets within 2.1 radii of a disc of radius R, row by row, split into the disc and the ring around it. */
const discOffsets = new Map();
function offsetsAround(R) {
  const known = discOffsets.get(R);
  if (known) return known;
  const disc = [], ring = [], reach = Math.ceil(2.1 * R);
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      const d = Math.hypot(dx, dy) / R;
      if (d > 2.1 || (d > 0.85 && d < 1.4)) continue;
      const sector = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) & 7;
      if (d <= 0.85) disc.push(dx, dy, d > 0.25 ? sector : -1); else ring.push(dx, dy, sector);
    }
  }
  const offsets = { disc: Int16Array.from(disc), ring: Int16Array.from(ring) };
  if (discOffsets.size >= 64) discOffsets.clear();
  discOffsets.set(R, offsets);
  return offsets;
}

/**
 * Color and brightness of a disc against the ring around it, and how evenly both fill their eight sectors, or null
 * unless the disc is bluer than the ring by more than `minExcess`. Most spots fail that, so it is checked first.
 */
function measureStain(tint, luma, fovMask, w, h, cx, cy, R, cleaned, minExcess = 0) {
  const { disc: inDisc, ring: inRing } = offsetsAround(R), at = cy * w + cx;
  const disc = [], ring = [];
  let sum = 0;
  for (let k = 0; k < inDisc.length; k += 3) {
    const i = at + inDisc[k + 1] * w + inDisc[k];
    if (fovMask[i]) { disc.push(tint[i]); sum += tint[i]; }
  }
  for (let k = 0; k < inRing.length; k += 3) {
    const i = at + inRing[k + 1] * w + inRing[k];
    if (fovMask[i]) ring.push(tint[i]);
  }
  if (disc.length < 9 || ring.length < 16) return null;
  const around = medianFloat(ring), excess = sum / disc.length - around;
  if (!(excess > minExcess)) return null;

  const [inner, outside, outsideLuma] = [0, 1, 2].map(() => Array.from({ length: 8 }, () => [0, 0]));
  const ringLuma = [];
  let onBand = 0, lumaSum = 0;
  for (let k = 0; k < inDisc.length; k += 3) {
    const i = at + inDisc[k + 1] * w + inDisc[k], sector = inDisc[k + 2];
    if (!fovMask[i]) continue;
    lumaSum += luma[i];
    if (cleaned?.bandMask[i]) onBand++;
    if (sector >= 0) { inner[sector][0] += tint[i]; inner[sector][1]++; }
  }
  for (let k = 0; k < inRing.length; k += 3) {
    const i = at + inRing[k + 1] * w + inRing[k], sector = inRing[k + 2];
    if (!fovMask[i]) continue;
    ringLuma.push(luma[i]);
    outside[sector][0] += tint[i]; outside[sector][1]++;
    outsideLuma[sector][0] += luma[i]; outsideLuma[sector][1]++;
  }
  const share = ([total, n]) => (n ? total / n - around : 0);
  const level = lumaSum / disc.length;
  return {
    // The colored fringe of something much darker, such as dirt out of focus.
    besideDark: outsideLuma.some(([total, n]) => n > 0 && total / n < level - 0.05),
    fill: disc.filter((v) => v - around > 0.4 * excess).length / disc.length, // a fiber leaves most of it empty
    excess, dark: level - medianFloat(ringLuma), onBand: onBand / disc.length,
    even: inner.filter((s) => share(s) > 0.4 * excess).length,
    alone: outside.filter((s) => share(s) < 0.45 * excess).length,
  };
}

/** Cell record of a pale stained disc. */
function paleCell({ x, y, r, excess, dark }, prep, luma, params, invScale, pxPerUm) {
  const color = stainWithin(prep, x, y, 0.8 * r);
  const round = (v, k) => Math.round(v * k) / k;
  return {
    id: 0, x: round(x * invScale, 100), y: round(y * invScale, 100), radius_px: round(r * invScale, 100),
    diameter_um: round((2 * r * invScale) / Math.max(pxPerUm, 1e-6), 100), area_px: round(Math.PI * (r * invScale) ** 2, 10),
    circularity: 0.9, solidity: 0.9, is_live: false, confidence: round(Math.min(0.9, 0.5 + 3 * excess), 1000),
    hue: round(color.hue, 10), saturation: round(color.sat, 1000), value: round(color.val, 1000),
    lab_l: round(color.labL, 100), lab_a: round(color.labA, 100), lab_b: round(color.labB, 100),
    core_contrast: round(dark, 1000), was_clump_split: false, square_index: null, is_included: true, is_manual: false,
  };
}

/**
 * Connected areas (4 neighbors) of the pixels where `mask` equals `value`, in the order of their first pixel, as
 * { pts, x0, y0, x1, y1 }: pixel indices and the box around them.
 */
function connectedAreas(mask, w, value) {
  const seen = new Uint8Array(mask.length), queue = new Int32Array(mask.length);
  const areas = [];
  let end = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== value || seen[i]) continue;
    const from = end;
    let x0 = w, x1 = 0;
    seen[i] = 1;
    queue[end++] = i;
    for (let k = from; k < end; k++) {
      const p = queue[k], x = p % w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (x > 0 && mask[p - 1] === value && !seen[p - 1]) { seen[p - 1] = 1; queue[end++] = p - 1; }
      if (x + 1 < w && mask[p + 1] === value && !seen[p + 1]) { seen[p + 1] = 1; queue[end++] = p + 1; }
      if (p >= w && mask[p - w] === value && !seen[p - w]) { seen[p - w] = 1; queue[end++] = p - w; }
      if (p + w < mask.length && mask[p + w] === value && !seen[p + w]) { seen[p + w] = 1; queue[end++] = p + w; }
    }
    const pts = queue.subarray(from, end);
    let last = i;
    for (const p of pts) if (p > last) last = p;
    areas.push({ pts, x0, x1, y0: (i / w) | 0, y1: (last / w) | 0 });
  }
  return areas;
}

/** Brightness of plain glass around every pixel: the 70th percentile of coarse tiles, interpolated between them. */
function localBrightness(luma, fovMask, w, h) {
  const n = 7, tiles = new Float32Array(n * n);
  for (let ty = 0; ty < n; ty++) {
    for (let tx = 0; tx < n; tx++) {
      const vals = [];
      for (let y = Math.floor((ty * h) / n); y < Math.floor(((ty + 1) * h) / n); y += 4) {
        for (let x = Math.floor((tx * w) / n); x < Math.floor(((tx + 1) * w) / n); x += 4) if (fovMask[y * w + x]) vals.push(luma[y * w + x]);
      }
      tiles[ty * n + tx] = vals.length >= 12 ? percentileSorted(vals.sort((a, b) => a - b), 70) : NaN;
    }
  }
  const known = tiles.filter((v) => v === v), overall = known.length ? medianFloat(known) : 1;
  const level = tiles.map((v) => (v === v ? v : overall));
  // A tile that lies inside a dark area takes its level from those around it.
  const lifted = level.map((v, i) => {
    const near = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) near.push(level[Math.max(0, Math.min(n - 1, ((i / n) | 0) + dy)) * n + Math.max(0, Math.min(n - 1, (i % n) + dx))]);
    return Math.max(v, 0.85 * medianNumber(near));
  });
  const place = (at, size) => Math.max(0, Math.min(n - 1.001, ((at + 0.5) * n) / size - 0.5));
  const cols = new Uint8Array(w), shares = new Float64Array(w), out = new Float64Array(w * h);
  for (let x = 0; x < w; x++) { const fx = place(x, w); cols[x] = Math.floor(fx); shares[x] = fx - cols[x]; }
  for (let y = 0; y < h; y++) {
    const fy = place(y, h), y0 = Math.floor(fy), v = fy - y0, top = y0 * n, below = top + n;
    for (let x = 0; x < w; x++) {
      const x0 = cols[x], u = shares[x];
      out[y * w + x] = Math.max(0.02, (lifted[top + x0] * (1 - u) + lifted[top + x0 + 1] * u) * (1 - v) + (lifted[below + x0] * (1 - u) + lifted[below + x0 + 1] * u) * v);
    }
  }
  return out;
}

/** Distance (px) from every pixel of `mask` to the nearest one outside it. The frame is outside if `closed`. */
function distanceInside(mask, w, h, closed = true) {
  const FAR = 1e12, n = Math.max(w, h) + 2;
  const f = new Float64Array(n), hull = new Int32Array(n), bound = new Float64Array(n + 1);
  const out = new Float64Array(w * h);
  // Lower envelope of one parabola per pixel, along the columns and then along the rows.
  const sweep = (from, step, len) => {
    f[0] = f[len + 1] = closed ? 0 : FAR;
    for (let i = 0; i < len; i++) f[i + 1] = out[from + i * step];
    let k = 0;
    hull[0] = 0; bound[0] = -Infinity; bound[1] = Infinity;
    for (let q = 1; q < len + 2; q++) {
      let s = (f[q] + q * q - f[hull[k]] - hull[k] * hull[k]) / (2 * (q - hull[k]));
      while (s <= bound[k]) { k--; s = (f[q] + q * q - f[hull[k]] - hull[k] * hull[k]) / (2 * (q - hull[k])); }
      k++;
      hull[k] = q; bound[k] = s; bound[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 1; q <= len; q++) {
      while (bound[k + 1] < q) k++;
      out[from + (q - 1) * step] = (q - hull[k]) ** 2 + f[hull[k]];
    }
  };
  for (let i = 0; i < out.length; i++) out[i] = mask[i] ? FAR : 0;
  for (let x = 0; x < w; x++) sweep(x, w, h);
  for (let y = 0; y < h; y++) sweep(y * w, 1, w);
  for (let i = 0; i < out.length; i++) out[i] = Math.sqrt(out[i]);
  return out;
}
const distanceTo = (mask, w, h) => distanceInside(mask.map((v) => (v ? 0 : 1)), w, h, false);

/** A box around an area, `pad` px wider on every side but within the frame, with what is needed to work inside it. */
function boxAround({ x0, y0, x1, y1 }, w, h, pad = 0) {
  const left = Math.max(0, x0 - pad), top = Math.max(0, y0 - pad);
  const bw = Math.min(w - 1, x1 + pad) - left + 1, bh = Math.min(h - 1, y1 + pad) - top + 1;
  return {
    w: bw, h: bh,
    cut(mask) {
      const out = new Uint8Array(bw * bh);
      for (let y = 0; y < bh; y++) out.set(mask.subarray((top + y) * w + left, (top + y) * w + left + bw), y * bw);
      return out;
    },
    /** Index in the box of a pixel of the frame, and the other way round. */
    into: (p) => (((p / w) | 0) - top) * bw + (p % w) - left,
    back: (q) => (((q / bw) | 0) + top) * w + (q % bw) + left,
  };
}
/** Smallest box that holds every pixel set in `mask`, or null. */
function boxOf(mask, w) {
  let x0 = w, x1 = -1, y0 = Infinity, y1 = -1;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const x = i % w, y = (i / w) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y0 === Infinity) y0 = y;
    y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}
/**
 * Calls `each(pixel, distance)` for the pixels of an area of `mask`, with the distance to the nearest pixel outside
 * the mask. Between two areas there is always one, so nothing beyond the box around this one is ever nearer.
 */
function eachDepth(area, mask, w, h, each) {
  const box = boxAround(area, w, h), depth = distanceInside(box.cut(mask), box.w, box.h);
  for (const p of area.pts) each(p, depth[box.into(p)]);
}

/** Dark areas that are not cells, in µm where not said otherwise. The first group matches the Python engine. */
const LARGE_AREA = {
  dark: 0.8, // brightness relative to what is usual in that part of the view, ...
  contrast: 0.7, // ... and to what is right around the area
  probe: 9, // half the width of the narrowest part that counts
  margin: 15, // how far around an area nothing is counted
  compact: 0.4, // widest inscribed circle, relative to a disc of the same size: below it the area is a band
  rim: 0.02, // share that may lie at the edge of the view, where shading is
};
/** Solid areas too wide for a cell. Lengths are relative to the radius of the largest cell. */
const SOLID_AREA = {
  core: 0.8, // radius of the disc that has to fit in for an area to be looked at
  size: 1.2, // radius of a disc of the same size, ...
  solid: 0.7, // ... if the widest inscribed circle is this much of it, or wider than ...
  inscribed: 1.25,
  // Touching dead cells are paler where they meet. Dye is even: spread of its brightness relative to its darkness.
  even: 0.8,
  pile: 1.6, // inscribed radius from which a clump is too dense to be told from dye
};

/** Radius of the largest cell, in working px, from which touching cells can be told from one solid area. */
const MIN_SOLID_CELL_PX = 6;

/** Brightness of the photo in an area relative to the ring around it, `margin` to three times that away, and how much it varies inside. */
function lookAtArea(pts, gapAt, { luma, fovMask, w, h }, margin) {
  const ring = [];
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (const p of pts) { const x = p % w, y = (p / w) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const reach = Math.ceil(3 * margin) + 1;
  for (let y = Math.max(0, y0 - reach); y <= Math.min(h - 1, y1 + reach); y++) {
    for (let x = Math.max(0, x0 - reach); x <= Math.min(w - 1, x1 + reach); x++) {
      const i = y * w + x, gap = gapAt(i);
      if (fovMask[i] && gap > margin && gap < 3 * margin) ring.push(luma[i]);
    }
  }
  if (!ring.length) return { level: 1, spread: 1 };
  const inside = Float32Array.from(pts, (p) => luma[p]).sort(), around = Math.max(medianFloat(ring), 1e-4);
  const [low, mid, high] = [5, 50, 95].map((q) => percentileSorted(inside, q));
  return { level: mid / around, spread: (high - low) / Math.max(around - mid, 1e-4) };
}

/**
 * Areas that are dark in the photo itself and wider than the probe, as connectedAreas gives them. Flat-fielding
 * evens out the middle of a wide area and leaves only its rim dark. Rulings and single cells are narrower.
 */
function findDarkAreas({ w, h, luma, fovMask }, um) {
  const usual = localBrightness(luma, fovMask, w, h);
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < dark.length; i++) if (fovMask[i] && luma[i] < LARGE_AREA.dark * usual[i]) dark[i] = 1;
  const reach = Math.max(4, LARGE_AREA.probe * um), margin = LARGE_AREA.margin * um;
  const wide = new Uint8Array(w * h);
  for (const area of connectedAreas(dark, w, 1)) {
    if (Math.min(area.x1 - area.x0, area.y1 - area.y0) < 2 * Math.floor(reach)) continue; // too narrow for such a pixel
    eachDepth(area, dark, w, h, (p, d) => { if (d > reach) wide[p] = 1; });
  }
  const span = boxOf(wide, w);
  if (!span) return [];
  const box = boxAround(span, w, h, Math.ceil(reach + margin) + 1), far = distanceTo(box.cut(wide), box.w, box.h);
  // Neighbors belong together: a shaded part of the view is cut into dark squares by the rulings.
  return connectedAreas(Uint8Array.from(far, (d) => (d <= reach + margin ? 1 : 0)), box.w, 1)
    .map(({ pts }) => Int32Array.from(pts.filter((q) => far[q] <= reach), box.back));
}

/** Those areas that are much larger than any cell and no shading, as { size, covered }: `covered` has a margin around it. */
function findWideAreas(prep, darkAreas, um, maxR) {
  const { w, h, fovMask } = prep, margin = LARGE_AREA.margin * um, found = [];
  let edge = null;
  for (const pts of darkAreas) {
    if (pts.length <= 10 * Math.PI * maxR * maxR) continue;
    edge ??= distanceInside(fovMask, w, h);
    if (pts.reduce((n, p) => n + (edge[p] < margin ? 1 : 0), 0) >= LARGE_AREA.rim * pts.length) continue;
    const mask = new Uint8Array(w * h);
    for (const p of pts) mask[p] = 1;
    const span = boxOf(mask, w);
    let inscribed = 0;
    eachDepth({ ...span, pts }, mask, w, h, (_, d) => { inscribed = Math.max(inscribed, d); });
    if (inscribed < LARGE_AREA.compact * Math.sqrt(pts.length / Math.PI)) continue;
    const box = boxAround(span, w, h, Math.ceil(3 * margin) + 1), gap = distanceTo(box.cut(mask), box.w, box.h);
    if (lookAtArea(pts, (i) => gap[box.into(i)], prep, margin).level >= LARGE_AREA.contrast) continue;
    const covered = [];
    for (let q = 0; q < gap.length; q++) if (gap[q] <= margin) covered.push(box.back(q));
    found.push({ size: pts.length, covered: Int32Array.from(covered) });
  }
  return found;
}

/**
 * Clears dark areas that are no cells from `mask`, which would otherwise be cut into many of them: `wideAreas`, and
 * smaller solid ones that are still wider than any cell, such as grains of dye. Uneven light darkens wide areas
 * too, but those are drawn out into bands, touch the edge of the view, or fade out gradually.
 * Returns how many there were, the share of the view they fill, and a test for whether a circle lies mostly on one.
 */
function removeLargeBlobs(mask, prep, um, maxR, wideAreas) {
  const { w, h, fovMask } = prep, large = new Uint8Array(w * h), margin = LARGE_AREA.margin * um;
  let count = wideAreas.length, filled = 0;
  for (const { size, covered } of wideAreas) {
    filled += size;
    for (const i of covered) { large[i] = 1; mask[i] = 0; }
  }
  const result = () => ({ count, covers, fovFraction: filled ? Math.min(1, filled / fovMask.reduce((n, v) => n + v, 0)) : 0 });

  const covers = (cx, cy, r) => {
    let on = 0, n = 0;
    for (let y = Math.max(0, Math.floor(cy - 2 * r)); y <= Math.min(h - 1, cy + 2 * r); y++) {
      for (let x = Math.max(0, Math.floor(cx - 2 * r)); x <= Math.min(w - 1, cx + 2 * r); x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 > 4 * r * r) continue;
        n++;
        on += large[y * w + x];
      }
    }
    return on > 0.3 * n;
  };

  // Where cells are only a few pixels wide, those next to each other run together and look the same.
  if (maxR < MIN_SOLID_CELL_PX) return result();
  // Grains inside a solid area can be bright, and leave holes in the mask.
  const solid = mask.slice();
  for (const { pts } of connectedAreas(mask, w, 0)) if (pts.length < Math.PI * maxR * maxR) for (const p of pts) solid[p] = 1;
  const depth = new Float64Array(w * h), core = new Uint8Array(w * h);
  for (const area of connectedAreas(solid, w, 1)) {
    if (Math.min(area.x1 - area.x0, area.y1 - area.y0) < 2 * Math.floor(SOLID_AREA.core * maxR)) continue;
    eachDepth(area, solid, w, h, (p, d) => { depth[p] = d; if (d > SOLID_AREA.core * maxR) core[p] = 1; });
  }
  const span = boxOf(core, w);
  if (span) {
    const reach = SOLID_AREA.core * maxR + 1, box = boxAround(span, w, h, Math.ceil(reach) + 1);
    const body = new Uint8Array(w * h);
    distanceTo(box.cut(core), box.w, box.h).forEach((d, q) => { if (d <= reach && solid[box.back(q)]) body[box.back(q)] = 1; });
    let gap = null;
    for (const { pts } of connectedAreas(body, w, 1)) {
      const size = Math.sqrt(pts.length / Math.PI), inscribed = pts.reduce((a, p) => Math.max(a, depth[p]), 0);
      if (size <= SOLID_AREA.size * maxR || inscribed <= Math.min(SOLID_AREA.inscribed * maxR, SOLID_AREA.solid * size)) continue;
      gap ??= distanceTo(body, w, h);
      const { level, spread } = lookAtArea(pts.filter((p) => depth[p] > 0.3 * maxR), (i) => gap[i], prep, margin);
      if (level >= LARGE_AREA.contrast || (spread > SOLID_AREA.even && inscribed < SOLID_AREA.pile * maxR)) continue;
      count++;
      filled += pts.length;
      for (const p of pts) { large[p] = 1; mask[p] = 0; }
    }
  }

  return result();
}

/** Mean Trypan Blue color inside a circle (working px), on the flat-fielded image with its ruling lines. */
function stainWithin({ w, h, flatR, flatG, flatB, falseColor }, cx, cy, r) {
  let n = 0, excess = 0, sat = 0, val = 0, labL = 0, labA = 0, labB = 0;
  const hues = [];
  const unit = (v) => Math.min(1, Math.max(0, v * 0.8));
  for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, Math.floor(cy + r)); y++) {
    for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, Math.floor(cx + r)); x++) {
      if (Math.hypot(x - cx, y - cy) > r) continue;
      if (falseColor[y * w + x]) continue;
      const i = y * w + x, rgb = [unit(flatR[i]), unit(flatG[i]), unit(flatB[i])];
      const [hh, ss, vv] = rgbToHsv(...rgb), [ll, aa, bb] = rgbToLab(...rgb);
      n++;
      excess += flatB[i] - flatR[i];
      hues.push(hh);
      sat += ss; val += vv; labL += ll; labA += aa; labB += bb;
    }
  }
  // Nothing but false color says nothing about stain.
  if (!n) return { n, excess: 0, hue: 0, sat: 0, val: 0.8, labL: 82, labA: 0, labB: 0 };
  const k = n;
  return { n, excess: excess / k, hue: circularMeanDeg(hues), sat: sat / k, val: val / k, labL: labL / k, labA: labA / k, labB: labB / k };
}

/** At least two of the three blue criteria: b*, blue over red, and hue with saturation. */
function isStained(color, p) {
  const hueInBlue = p.blue_hue_min <= p.blue_hue_max
    ? (color.hue >= p.blue_hue_min && color.hue <= p.blue_hue_max)
    : (color.hue >= p.blue_hue_min || color.hue <= p.blue_hue_max);
  const votes = [color.labB <= p.blue_lab_b_threshold, color.excess >= p.blue_excess_threshold, hueInBlue && color.sat >= p.min_blue_saturation];
  return votes.filter(Boolean).length >= 2;
}

/**
 * Cell diameter as a fraction of the outer diameter, which includes the dark halo. Fitted against
 * Countess 3 cell sizes (engine/benchmarks/countess_validation.py, development captures).
 */
const OUTER_TO_CELL = 0.683;
/** Radius of the glass a live cell covers, relative to where its dark rim has half recovered, as in the Python and Swift engines. */
const DISC_TO_HALF = 0.84;
const RAYS = Array.from({ length: 16 }, (_, k) => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)]);

/**
 * Outer edge of a bright-core cell, in working pixels: where the angular-median profile has recovered
 * to a quarter of the depth of its first dark ring, at most 1.8 times the ring radius. `disc` is the radius of
 * the glass it covers.
 */
function outerProfile(luma, w, h, cx, cy, bg, maxR) {
  const n = Math.max(12, Math.ceil(maxR * 3.2)) + 1; // half-pixel steps out to 1.6 * maxR
  const profile = new Float32Array(n);
  const ray = new Float32Array(RAYS.length);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < RAYS.length; k++) {
      const x = Math.max(0, Math.min(w - 1.001, cx + 0.5 * i * RAYS[k][0]));
      const y = Math.max(0, Math.min(h - 1.001, cy + 0.5 * i * RAYS[k][1]));
      const x0 = Math.floor(x), y0 = Math.floor(y), u = x - x0, v = y - y0, p = y0 * w + x0;
      ray[k] = (luma[p] * (1 - u) + luma[p + 1] * u) * (1 - v) + (luma[p + w] * (1 - u) + luma[p + w + 1] * u) * v;
    }
    profile[i] = medianFloat(ray) - bg;
  }
  const iMax = Math.min(n - 2, Math.ceil(maxR * 2.4));
  let deepest = 2;
  for (let i = 2; i <= iMax; i++) if (profile[i] < profile[deepest]) deepest = i;
  let ring = deepest;
  for (let i = 2; i < deepest; i++) {
    if (profile[i] <= 0.6 * profile[deepest] && profile[i] <= profile[i - 1] && profile[i] <= profile[i + 1]) { ring = i; break; }
  }
  const recovered = (share) => { let i = ring; while (i < n - 1 && profile[i] < share * profile[ring]) i++; return 0.5 * Math.min(i, 1.8 * ring); };
  const core = (profile[0] + profile[1] + profile[2]) / 3;
  // Inside a clump the profile can run on into the neighbors, which would then be taken for ghosts.
  return { outer: recovered(0.25), disc: DISC_TO_HALF * recovered(0.5), strength: Math.abs(core) - profile[ring] };
}

function isLocalMax(arr, w, h, x, y, r) {
  const v = arr[y * w + x];
  const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
  const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
  for (let ny = y0; ny <= y1; ny++) {
    const row = ny * w;
    for (let nx = x0; nx <= x1; nx++) {
      if ((nx !== x || ny !== y) && arr[row + nx] > v) return false;
    }
  }
  return true;
}

function detectDarkSimple(darkFg, darkMax, darkBestS, w, h, peakR, darkThresh) {
  const list = [];
  for (let y = peakR; y < h - peakR; y++) {
    const row = y * w;
    for (let x = peakR; x < w - peakR; x++) {
      const i = row + x;
      if (!darkFg[i] || darkMax[i] < darkThresh) continue;
      if (!isLocalMax(darkMax, w, h, x, y, peakR)) continue;
      list.push({ x, y, r: darkBestS[i] * Math.SQRT2, score: darkMax[i], isBright: false, wasSplit: false, preCirc: null });
    }
  }
  return list;
}

/** Binary max-heap of pixel indices ordered by `score`. Equal scores come out in insertion order. */
class MaxHeap {
  constructor(score) {
    this.score = score;
    this.items = [];
    this.order = [];
    this.pushed = 0;
  }

  get size() { return this.items.length; }

  before(a, b) {
    const d = this.score[this.items[a]] - this.score[this.items[b]];
    return d > 0 || (d === 0 && this.order[a] < this.order[b]);
  }

  swap(a, b) {
    const { items, order } = this;
    [items[a], items[b]] = [items[b], items[a]];
    [order[a], order[b]] = [order[b], order[a]];
  }

  push(p) {
    let i = this.items.push(p) - 1;
    this.order.push(this.pushed++);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(i, parent)) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  pop() {
    this.swap(0, this.size - 1);
    const top = this.items.pop();
    this.order.pop();
    for (let i = 0; ;) {
      const l = 2 * i + 1, r = l + 1;
      let best = i;
      if (l < this.size && this.before(l, best)) best = l;
      if (r < this.size && this.before(r, best)) best = r;
      if (best === i) return top;
      this.swap(i, best);
      i = best;
    }
  }
}

function detectDarkWithWatershed(darkFg, darkMax, darkBestS, blueExcess, w, h, minR, maxR, peakR, darkThresh, params) {
  const count = w * h;
  const ccLabels = new Int32Array(count);
  let ccCount = 0;
  const stack = [];
  const ccPoints = [[]];

  for (let i = 0; i < count; i++) {
    if (!darkFg[i] || ccLabels[i] !== 0) continue;
    ccCount++;
    ccLabels[i] = ccCount;
    stack.length = 0;
    stack.push(i);
    const pts = [];
    while (stack.length) {
      const cur = stack.pop();
      pts.push(cur);
      const cx = cur % w, cy = (cur / w) | 0;
      if (cx > 0) { const n = cur - 1; if (darkFg[n] && !ccLabels[n]) { ccLabels[n] = ccCount; stack.push(n); } }
      if (cx + 1 < w) { const n = cur + 1; if (darkFg[n] && !ccLabels[n]) { ccLabels[n] = ccCount; stack.push(n); } }
      if (cy > 0) { const n = cur - w; if (darkFg[n] && !ccLabels[n]) { ccLabels[n] = ccCount; stack.push(n); } }
      if (cy + 1 < h) { const n = cur + w; if (darkFg[n] && !ccLabels[n]) { ccLabels[n] = ccCount; stack.push(n); } }
    }
    ccPoints.push(pts);
  }

  const minArea = Math.max(5, Math.floor(Math.PI * (minR * 0.55) ** 2));
  const out = [];
  const regionOf = new Int32Array(count);

  for (let ccId = 1; ccId <= ccCount; ccId++) {
    const pts = ccPoints[ccId];
    if (pts.length < minArea) continue;

    const seeds = [];
    for (const p of pts) {
      if (darkMax[p] < darkThresh) continue;
      if (isLocalMax(darkMax, w, h, p % w, (p / w) | 0, peakR)) seeds.push(p);
    }
    if (!seeds.length) continue;

    const { circ: ccCirc, aspect: ccAspect, width: ccWidth } = shapeMetrics(pts, w);
    let blueSum = 0;
    for (const p of pts) blueSum += blueExcess[p];
    // A fiber, whatever its color. Dead cells in a row are as long and as blue, but as wide as a cell.
    const isPlain = blueSum / pts.length < STAIN_DEFAULTS.blue_excess_threshold * 0.7;
    if (ccAspect > 2.35 && ccCirc < 0.45 && (isPlain || ccWidth < 2.6 * minR)) continue;

    if (seeds.length === 1) {
      const area = pts.length;
      const rEq = Math.sqrt(area / Math.PI);
      if (rEq < minR * 0.6 || rEq > maxR * 1.45) continue;
      if (ccCirc < params.min_circularity * 0.85 || ccAspect > params.max_aspect_ratio) continue;
      let sx = 0, sy = 0, maxScore = 0;
      for (const p of pts) {
        sx += p % w; sy += (p / w) | 0;
        if (darkMax[p] > maxScore) maxScore = darkMax[p];
      }
      const cx = sx / area, cy = sy / area;
      const rLog = darkBestS[Math.round(cy) * w + Math.round(cx)] * Math.SQRT2;
      const rEst = Math.max(minR * 0.75, Math.min(maxR * 1.15, 0.55 * rEq + 0.45 * rLog));
      out.push({ x: cx, y: cy, r: rEst, score: maxScore, isBright: false, wasSplit: false, preCirc: ccCirc });
    } else {
      // Priority-flood watershed splitting inside component. Its pixels never touch another component,
      // so an unvisited pixel of this component is one whose region is still 0.
      const buckets = Array.from({ length: seeds.length + 1 }, () => []);
      const frontier = new MaxHeap(darkMax);
      const visit = (p, lbl) => {
        regionOf[p] = lbl;
        buckets[lbl].push(p);
        frontier.push(p);
      };
      seeds.forEach((sp, idx) => visit(sp, idx + 1));
      while (frontier.size) {
        const p = frontier.pop(), lbl = regionOf[p], cx = p % w;
        if (cx > 0 && darkFg[p - 1] && !regionOf[p - 1]) visit(p - 1, lbl);
        if (cx + 1 < w && darkFg[p + 1] && !regionOf[p + 1]) visit(p + 1, lbl);
        if (p >= w && darkFg[p - w] && !regionOf[p - w]) visit(p - w, lbl);
        if (p + w < count && darkFg[p + w] && !regionOf[p + w]) visit(p + w, lbl);
      }

      for (let lbl = 1; lbl <= seeds.length; lbl++) {
        const sub = buckets[lbl];
        if (sub.length < minArea) continue;
        const area = sub.length;
        const rEq = Math.sqrt(area / Math.PI);
        if (rEq < minR * 0.6 || rEq > maxR * 1.45) continue;
        const { circ, aspect } = shapeMetrics(sub, w);
        if (circ < params.min_circularity * 0.85 || aspect > params.max_aspect_ratio) continue;
        let sx = 0, sy = 0, maxScore = 0;
        for (const p of sub) {
          sx += p % w; sy += (p / w) | 0;
          if (darkMax[p] > maxScore) maxScore = darkMax[p];
        }
        const cx = sx / area, cy = sy / area;
        const rLog = darkBestS[Math.round(cy) * w + Math.round(cx)] * Math.SQRT2;
        const rEst = Math.max(minR * 0.75, Math.min(maxR * 1.15, 0.55 * rEq + 0.45 * rLog));
        out.push({ x: cx, y: cy, r: rEst, score: maxScore, isBright: false, wasSplit: true, preCirc: circ });
      }
    }
  }
  return out;
}

function shapeMetrics(pts, w) {
  const n = pts.length;
  if (n <= 3) return { circ: 0, aspect: 99, width: 1 };
  const set = new Set(pts);
  let perim = 0, sumX = 0, sumY = 0;
  for (const p of pts) {
    sumX += p % w;
    sumY += (p / w) | 0;
    if (!set.has(p - 1) || !set.has(p + 1) || !set.has(p - w) || !set.has(p + w)) perim++;
  }
  const perimAdj = Math.max(perim * 1.08, 1);
  const circ = Math.max(0, Math.min(1, (4 * Math.PI * n) / (perimAdj * perimAdj)));
  const mx = sumX / n, my = sumY / n;
  let cxx = 0.15, cyy = 0.15, cxy = 0;
  for (const p of pts) {
    const dx = (p % w) - mx;
    const dy = ((p / w) | 0) - my;
    cxx += (dx * dx) / n;
    cyy += (dy * dy) / n;
    cxy += (dx * dy) / n;
  }
  const trace = cxx + cyy;
  const det = cxx * cyy - cxy * cxy;
  const disc = Math.max(0, trace * trace * 0.25 - det);
  const lam1 = trace * 0.5 + Math.sqrt(disc);
  const lam2 = Math.max(trace * 0.5 - Math.sqrt(disc), 1e-4);
  // An even bar of length L has a variance of L * L / 12 along it.
  return { circ, aspect: Math.sqrt(lam1 / lam2), width: n / Math.sqrt(12 * lam1) };
}

function validateCandidate(cand, { luma, darkCombined, blueNoise, bgMed, prep, grid, params, limits, minR, maxR, sensScale, noiseSigma, liveThresh, invScale, isOutlined }, liveWorkCircles) {
  const { w, h } = prep;
  const { x: cx, y: cy, r: rW } = cand;
  const patchR = Math.max(5, Math.ceil(rW * 1.85));
  const x0 = Math.max(0, Math.round(cx) - patchR);
  const x1 = Math.min(w - 1, Math.round(cx) + patchR);
  const y0 = Math.max(0, Math.round(cy) - patchR);
  const y1 = Math.min(h - 1, Math.round(cy) + patchR);
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;

  const coreLim = rW < 2.8 ? 0.9 : Math.max(1.1, rW * 0.58);
  const bodyLim = Math.max(1.8, rW * 1.12);
  // The rim of the smallest cells is looked for a little farther out, but not between rulings, whose remains look like one.
  const ringLo = Math.max(1.0, rW * 0.72), ringHi = Math.max(grid.cleaned ? 2.6 : 3.1, rW * 1.35);
  const wideRingHi = Math.min(maxR * 1.15, Math.max(ringHi, rW * 1.85));
  const bgLo = Math.max(2.2, rW * 1.35), bgHi = Math.max(4.2, rW * 1.85);

  let coreLumaSum = 0, coreCount = 0, coreMaxLuma = -1, coreDarkSum = 0;

  let ringLumaSum = 0, ringCount = 0;
  const bgLumas = [], bgDarks = [];
  const ringSectorMin = new Float64Array(8).fill(99);
  const wideRingSectorMin = new Float64Array(8).fill(99);
  const bgSectorMax = new Float64Array(8).fill(-99);
  const bgSectorPale = new Float64Array(8).fill(99);

  for (let py = y0; py <= y1; py++) {
    const row = py * w;
    const dy = py - cy;
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx;
      const dist = Math.hypot(dx, dy);
      const idx = row + px;
      const lv = luma[idx];

      if (dist <= coreLim) {
        coreCount++;
        coreLumaSum += lv;
        if (lv > coreMaxLuma) coreMaxLuma = lv;
        coreDarkSum += darkCombined[idx];
      }
      if (dist >= ringLo && dist <= wideRingHi) {
        const sec = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) & 7;
        if (lv < wideRingSectorMin[sec]) wideRingSectorMin[sec] = lv;
        if (dist <= ringHi) {
          ringCount++;
          ringLumaSum += lv;
          if (lv < ringSectorMin[sec]) ringSectorMin[sec] = lv;
        }
      }
      if (dist >= bgLo && dist <= bgHi) {
        bgLumas.push(lv);
        bgDarks.push(darkCombined[idx]);
        const sec = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) & 7;
        if (lv > bgSectorMax[sec]) bgSectorMax[sec] = lv;
        if (darkCombined[idx] < bgSectorPale[sec]) bgSectorPale[sec] = darkCombined[idx];
      }
    }
  }
  if (!coreCount || !bgLumas.length) return null;

  const coreLuma = coreLumaSum / coreCount;
  const bgLuma = medianFloat(bgLumas);
  const coreContrast = coreLuma - bgLuma;
  const ringLuma = ringCount > 0 ? ringLumaSum / ringCount : bgLuma;
  const haloContrast = coreLuma - ringLuma;

  // Dark or blue, relative to the surroundings: a stained cell with a bright center is blue but hardly dark.
  const coreDark = coreDarkSum / coreCount;
  const signal = coreDark - medianFloat(bgDarks);

  const color = stainWithin(prep, cx, cy, coreLim);
  const isDarkInt = coreContrast < -0.04;
  // Whether this is a cell must not depend on the stain thresholds the user sets, only its label may.
  // Without a dark center the blue itself has to be well above the color noise of the photo.
  const ease = limits.blue_excess_threshold / STAIN_DEFAULTS.blue_excess_threshold;
  const isBlueInt = !cand.isBright && signal > 0.18 * ease && color.excess > Math.max(0.08 * ease, 3 * blueNoise);
  const stained = (isDarkInt || isBlueInt) && isStained(color, limits);
  const isDead = (isDarkInt || stained) && isStained(color, params);

  const at = Math.max(0, Math.min(h - 1, Math.round(cy))) * w + Math.max(0, Math.min(w - 1, Math.round(cx)));
  const onLine = grid.gridMask[at] === 1;
  let openRim = false;
  if (grid.cleaned && isRulingRemnant(cand, grid, luma, w, h, at, bgLuma, coreContrast, minR)) return null;

  if (cand.isBright && !stained) {
    if (coreContrast < Math.max(0.032 * sensScale, noiseSigma * 1.6)) return null;
    // What little is left of a removed ruling line is small and faint, but stronger near the rim of an
    // eyepiece, where a line is seen on one side only and its dimming is less certain.
    const rim = prep.fovCircle;
    const nearRim = rim ? rim.r - Math.hypot(cx - rim.cx, cy - rim.cy) < Math.max(16, Math.min(80, 3 * maxR)) : prep.vignetteDetected;
    if (onLine && rW < 3.0 && coreContrast < (nearRim || (rim && rW < 2.0) ? 0.24 : 0.16)) return null;
    const secThresh = coreLuma - Math.max(0.065 * sensScale, noiseSigma * 2.3);
    const wideThresh = Math.min(secThresh, bgMed - Math.max(0.04, noiseSigma * 1.8));
    let darkSec = 0, wideDarkSec = 0;
    for (let s = 0; s < 8; s++) {
      if (ringSectorMin[s] < secThresh) darkSec++;
      if (wideRingSectorMin[s] < wideThresh) wideDarkSec++;
    }
    const hasWideRing = rW >= minR * 0.85 && coreLuma >= bgMed + Math.max(0.06, noiseSigma * 2.5) && wideDarkSec >= 7;
    // Lit from one side, a cell is dark on that side only. Its outline then has to make up for the missing rim.
    // A wide live cell (e.g. a 15 µm monocyte under a mixed profile) can have its closed dark Becke ring at 1.35-1.85*rW.
    if (darkSec < (grid.cleaned ? 3 : 6) && !hasWideRing) return null;
    openRim = darkSec < 6 && !hasWideRing;
  } else if (!cand.isInverted) { // an inverted cell has passed its own, stricter shape test
    if ((isBlueInt ? Math.max(signal, -coreContrast) : -coreContrast) < Math.max(0.09 * sensScale, noiseSigma * 3.2)) return null;
    if (!stained) {
      // Unstained dark hits this close to a live cell are pieces of its rim.
      for (const lc of liveWorkCircles) {
        if (Math.hypot(cx - lc.x, cy - lc.y) < Math.max(lc.r * 1.65 + rW, lc.outer * 1.5)) return null;
      }
      // A dark hit within something elongated is a piece of a dust fiber.
      if (darkAspect(luma, w, h, cx, cy, Math.max(3.5, rW * 1.85), bgLuma) > 1.75) return null;
      if (coreMaxLuma > bgLuma + 0.04) return null;
      if (-coreContrast < Math.max(0.16 * sensScale, noiseSigma * 4.8)) return null;
      if (isOutlined && isSoftShade(luma, w, h, cx, cy, rW)) return null;
    }
    if (stained) { // a piece of a blue fiber: narrow, and running on far beyond a cell
      const { least, most } = spotSpan(darkCombined, w, h, cx, cy, medianFloat(bgDarks), 2 * maxR);
      if (least < 2.6 * minR && most > 3 * least && most > 5 * minR) return null;
    }
    const step = Math.max(0.075 * sensScale, noiseSigma * 2.5);
    let brightSec = 0;
    for (let s = 0; s < 8; s++) if (bgSectorMax[s] > coreLuma + step || (isBlueInt && bgSectorPale[s] < coreDark - step)) brightSec++;
    if (brightSec < (stained ? 5 : 7)) return null;
  }

  // Local weighted aspect ratio & solidity
  let wSum = 0, wmx = 0, wmy = 0, maxDev = 0, bodyArea = 0;
  for (let py = y0; py <= y1; py++) {
    const dy = py - cy;
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx;
      if (Math.hypot(dx, dy) > bodyLim) continue;
      const dev = Math.abs(luma[py * w + px] - bgLuma);
      wSum += dev; wmx += px * dev; wmy += py * dev;
      if (dev > maxDev) maxDev = dev;
      bodyArea++;
    }
  }
  if (wSum <= 1e-6) return null;
  wmx /= wSum; wmy /= wSum;
  let cxx = 0.25, cyy = 0.25, cxy = 0, activePix = 0;
  for (let py = y0; py <= y1; py++) {
    const dy = py - cy;
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx;
      if (Math.hypot(dx, dy) > bodyLim) continue;
      const dev = Math.abs(luma[py * w + px] - bgLuma);
      const rx = px - wmx, ry = py - wmy;
      cxx += (dev * rx * rx) / wSum;
      cyy += (dev * ry * ry) / wSum;
      cxy += (dev * rx * ry) / wSum;
      if (dev >= maxDev * 0.22) activePix++;
    }
  }
  const trace = cxx + cyy;
  const det = cxx * cyy - cxy * cxy;
  const disc = Math.max(0, trace * trace * 0.25 - det);
  const aspect = Math.sqrt((trace * 0.5 + Math.sqrt(disc)) / Math.max(trace * 0.5 - Math.sqrt(disc), 1e-4));
  const rawSol = Math.min(1, activePix / Math.max(bodyArea, 1));
  const solidity = cand.preCirc !== null ? Math.max(rawSol, 0.72) : rawSol;
  const circ = cand.preCirc !== null ? cand.preCirc : Math.min(1, (1 / Math.max(aspect, 1)) * 0.75 + 0.25 * solidity);
  if (aspect > params.max_aspect_ratio || circ < params.min_circularity || solidity < params.min_solidity) return null;

  const baseConf = Math.max(0.35, Math.min(0.96, cand.score / Math.max(liveThresh * 2.2, 0.12)));
  const conf = isDead
    ? Math.max(0.5, Math.min(0.99, 0.55 + 0.35 * baseConf + Math.max(0, Math.min(0.18, -color.labB / 25))))
    : Math.max(0.5, Math.min(0.99, 0.52 + 0.35 * baseConf + Math.max(0, Math.min(0.18, haloContrast * 0.8))));

  const origX = cx * invScale;
  const origY = cy * invScale;
  const origR = rW * invScale;
  const diamUm = (2 * origR) / Math.max(grid.calibration.px_per_micron, 1e-6);

  return {
    id: 0,
    x: Math.round(origX * 100) / 100,
    y: Math.round(origY * 100) / 100,
    radius_px: Math.round(origR * 100) / 100,
    diameter_um: Math.round(diamUm * 100) / 100,
    area_px: Math.round(Math.PI * origR * origR * 10) / 10,
    circularity: Math.round(circ * 1000) / 1000,
    solidity: Math.round(solidity * 1000) / 1000,
    is_live: !isDead,
    confidence: Math.round(conf * 1000) / 1000,
    hue: Math.round(color.hue * 10) / 10,
    saturation: Math.round(color.sat * 1000) / 1000,
    value: Math.round(color.val * 1000) / 1000,
    lab_l: Math.round(color.labL * 100) / 100,
    lab_a: Math.round(color.labA * 100) / 100,
    lab_b: Math.round(color.labB * 100) / 100,
    core_contrast: Math.round(coreContrast * 1000) / 1000,
    was_clump_split: cand.wasSplit,
    square_index: null,
    is_included: true,
    is_manual: false,
    ...(openRim && { open_rim: true }),
  };
}

/**
 * Narrowest and widest extent (working px) of the spot at a point, over eight directions: how far it keeps at
 * least 40% of its contrast to `bg`.
 */
function spotSpan(luma, w, h, cx, cy, bg, limit) {
  const x0 = Math.round(cx), y0 = Math.round(cy);
  const value = (x, y) => luma[Math.max(0, Math.min(h - 1, Math.round(y))) * w + Math.max(0, Math.min(w - 1, Math.round(x)))] - bg;
  const core = (value(x0, y0) + value(x0 + 1, y0) + value(x0 - 1, y0) + value(x0, y0 + 1) + value(x0, y0 - 1)) / 5;
  const reach = RAYS.map(([ux, uy]) => {
    let d = 0.5;
    while (d < limit && value(cx + d * ux, cy + d * uy) * Math.sign(core) >= 0.4 * Math.abs(core)) d += 0.5;
    return d;
  });
  const spans = reach.slice(0, 8).map((d, i) => d + reach[i + 8]);
  return { least: Math.min(...spans), most: Math.max(...spans) };
}

/**
 * Whether a hit is what is left of a ruling and not a cell. On a ruling band, a cell has to stand out from the
 * unevenness of the band, and has to be as wide as a cell in every direction, where remnants are narrow beads
 * or streaks along the line. A streak beside a band is a line that was not taken out.
 */
function isRulingRemnant(cand, { cleaned, bands }, luma, w, h, at, bg, contrast, minR) {
  const limit = Math.max(14, minR * 7);
  const { least, most } = spotSpan(luma, w, h, cand.x, cand.y, bg, limit);
  if (most > 1.4 * limit && most > 3 * least) return true;
  if (!cleaned.bandMask[at]) return false;
  if (Math.abs(contrast) < 5 * cleaned.residual[at]) return true;
  if (least < 1.6 * minR || most > 3 * least) return true;
  // The smallest hits are the likeliest to be remnants, so they also have to be bright.
  if (cand.isBright && cand.r < 0.75 * minR && Math.abs(contrast) < 0.25) return true;
  return !cand.isBright && cand.r < 1.8 * minR;
}

/**
 * Whether a dark spot fades out gradually and has no bright rim: dirt on a lens or on the outside of the slide,
 * far out of focus. A cell in the plane of the ruling has a distinct edge.
 */
function isSoftShade(luma, w, h, cx, cy, r) {
  const steps = Math.max(8, Math.ceil(4.4 * r)), profile = [];
  for (let i = 0; i <= steps; i++) {
    const ray = RAYS.map(([ux, uy]) => luma[Math.max(0, Math.min(h - 1, Math.round(cy + 0.5 * i * uy))) * w + Math.max(0, Math.min(w - 1, Math.round(cx + 0.5 * i * ux)))]);
    profile.push(medianNumber(ray));
  }
  const far = medianNumber(profile.slice(Math.floor(steps * 0.8))), depth = far - Math.min(...profile);
  let steepest = 0;
  for (let i = 3; i <= steps; i++) steepest = Math.max(steepest, (profile[i] - profile[i - 3]) / 1.5);
  return Math.max(...profile) - far < 0.15 * depth && (steepest * r) / depth < 1.6;
}

/** Length to width ratio of whatever is darker than `bg` within `r` of a point, weighted by darkness. */
function darkAspect(luma, w, h, cx, cy, r, bg) {
  let sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, Math.floor(cy + r)); y++) {
    for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, Math.floor(cx + r)); x++) {
      const dx = x - cx, dy = y - cy, dark = bg - luma[y * w + x];
      if (dark <= 0 || dx * dx + dy * dy > r * r) continue;
      sum += dark; sx += dark * dx; sy += dark * dy;
      sxx += dark * dx * dx; syy += dark * dy * dy; sxy += dark * dx * dy;
    }
  }
  if (sum <= 1e-6) return 99;
  const xx = sxx / sum - (sx / sum) ** 2 + 0.25, yy = syy / sum - (sy / sum) ** 2 + 0.25, xy = sxy / sum - (sx * sy) / (sum * sum);
  const mid = (xx + yy) / 2, spread = Math.sqrt(Math.max(0, ((xx - yy) / 2) ** 2 + xy * xy));
  return Math.sqrt((mid + spread) / Math.max(mid - spread, 1e-4));
}

function circleIoU(a, b) {
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  const r1 = a.radius_px, r2 = b.radius_px;
  if (d >= r1 + r2) return 0;
  let inter;
  if (d <= Math.abs(r1 - r2)) {
    const mr = Math.min(r1, r2);
    inter = Math.PI * mr * mr;
  } else {
    const r1s = r1 * r1, r2s = r2 * r2;
    const alpha = Math.acos(Math.max(-1, Math.min(1, (d * d + r1s - r2s) / (2 * d * r1))));
    const beta = Math.acos(Math.max(-1, Math.min(1, (d * d + r2s - r1s) / (2 * d * r2))));
    const term = Math.max(0, (-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2));
    inter = r1s * alpha + r2s * beta - 0.5 * Math.sqrt(term);
  }
  const union = Math.PI * (r1 * r1 + r2 * r2) - inter;
  return inter / Math.max(union, 1e-6);
}

function nmsCircles(cells, iouThresh) {
  if (cells.length <= 1) return cells;
  const ordered = [...cells].sort((a, b) =>
    b.confidence === a.confidence ? Math.abs(b.core_contrast) - Math.abs(a.core_contrast) : b.confidence - a.confidence
  );
  const kept = [];
  for (const cand of ordered) {
    let suppress = false;
    for (const k of kept) {
      const d = Math.hypot(cand.x - k.x, cand.y - k.y);
      if (d < Math.min(cand.radius_px, k.radius_px) * 0.72 || circleIoU(cand, k) >= iouThresh) {
        suppress = true;
        break;
      }
    }
    if (!suppress) kept.push(cand);
  }
  return kept;
}

// ---------- Stage 4: Hemocytometer Counting & Seeding Math ----------

/** Square index for a point in image px, following the tilt of the grid: top and left edges belong to the square, bottom and right do not. */
export function mapToSquare(xPx, yPx, cal) {
  if (cal.grid_mode === "free_fov") return 0;
  const [x, y] = imageToGrid(xPx, yPx, cal);
  if (cal.is_partial_grid) {
    const c = Math.floor((x - cal.sub_square_origin_x) / cal.sub_square_step_x + 1e-9);
    const r = Math.floor((y - cal.sub_square_origin_y) / cal.sub_square_step_y + 1e-9);
    return c < 0 || r < 0 || c >= cal.sub_grid_cols || r >= cal.sub_grid_rows ? null : r * cal.sub_grid_cols + c;
  }
  const { n, squareUm } = gridLayout(cal.grid_mode);
  const squarePx = Math.max(cal.px_per_micron, 1e-6) * squareUm;
  // The epsilon keeps a point exactly on an edge from rounding into the square before it.
  const col = Math.floor((x - cal.origin_x) / squarePx + 1e-9);
  const row = Math.floor((y - cal.origin_y) / squarePx + 1e-9);
  return col < 0 || row < 0 || col >= n || row >= n ? null : row * n + col;
}

/** Squares whose count is within reach of the median, given both their spread and counting noise. */
function robustInliers(values, threshold = 2.8) {
  if (values.length < 4) return values.map(() => true);
  const med = medianNumber(values);
  const mad = 1.4826 * medianNumber(values.map((v) => Math.abs(v - med)));
  // Counts vary by about their square root by chance, however alike the other squares happen to be.
  const sigma = Math.max(mad, Math.sqrt(Math.max(med, 1)));
  return values.map((v) => Math.abs(v - med) <= threshold * sigma);
}

/** Two-sided 95% quantile of the normal distribution. */
const Z_95 = 1.959963984540054;

/** Natural logarithm of the gamma function at a positive multiple of 1/2. */
function logGamma(a) {
  if (a >= 16) return (a - 0.5) * Math.log(a) - a + 0.5 * Math.log(2 * Math.PI) + 1 / (12 * a) - 1 / (360 * a ** 3) + 1 / (1260 * a ** 5);
  let sum = Number.isInteger(a) ? 0 : 0.5 * Math.log(Math.PI);
  for (let k = Number.isInteger(a) ? 1 : 0.5; k < a; k++) sum += Math.log(k);
  return sum;
}

/** Exact (Garwood) 95% limits, as [low, high], for the expected number of cells behind a count of `n`. */
export function poissonInterval95(n) {
  const TAIL = Math.log(0.025);
  if (!(n > 0)) return [0, -TAIL];
  // Newton steps on the logarithm of the tail. It is concave, so they approach the limit from one side.
  const solve = (start, tail) => {
    let x = start;
    for (let k = 0; k < 100; k++) {
      const [log, slope] = tail(x), next = Math.max(x / 4, x - (log - TAIL) / slope), isDone = Math.abs(next - x) <= 1e-14 * x;
      x = next;
      if (isDone) break;
    }
    return x;
  };
  // Wilson and Hilferty's approximation of the gamma quantile is the starting point only.
  const near = (a, z) => a * Math.max(0.05, 1 - 1 / (9 * a) + z / (3 * Math.sqrt(a))) ** 3;
  const logFactorial = logGamma(n + 1), logPmf = (x) => n * Math.log(x) - x - logFactorial;
  // Chance of n cells or more, as a multiple of the chance of exactly n, and then of n cells or fewer.
  const low = solve(near(n, -Z_95), (x) => {
    let term = 1, sum = 1;
    for (let i = n + 1; term > 1e-17 * sum; i++) { term *= x / i; sum += term; }
    return [logPmf(x) + Math.log(sum), n / x / sum];
  });
  const high = solve(near(n + 1, Z_95), (x) => {
    let term = 1, sum = 1;
    for (let i = n; i > 0 && term > 1e-17 * sum; i--) { term *= i / x; sum += term; }
    return [logPmf(x) + Math.log(sum), -1 / sum];
  });
  return [low, high];
}

/** Wilson score 95% interval in percent, as [low, high], for `successes` out of `total`, or null without any trials. */
export function wilsonInterval95(successes, total) {
  if (!(total > 0) || !(successes >= 0 && successes <= total)) return null;
  const p = successes / total, z2 = Z_95 * Z_95, scale = 100 / (1 + z2 / total);
  const center = p + z2 / (2 * total), half = Z_95 * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return [successes === 0 ? 0 : Math.max(0, center - half) * scale, successes === total ? 100 : Math.min(100, (center + half) * scale)];
}

/** Chance that a chi-square variable with `df` degrees of freedom exceeds `x`. */
export function chiSquareTail(x, df) {
  const a = df / 2, y = x / 2;
  if (!(y > 0)) return 1;
  const front = Math.exp(a * Math.log(y) - y - logGamma(a));
  if (y < a + 1) {
    let term = 1 / a, sum = term;
    for (let k = 1; term > 1e-16 * sum; k++) { term *= y / (a + k); sum += term; }
    return Math.max(0, 1 - front * sum);
  }
  // Continued fraction of the upper tail, by Lentz's method
  let b = y + 1 - a, c = 1e300, d = 1 / b, value = d;
  for (let k = 1; k < 500; k++) {
    const an = -k * (k - a);
    b += 2;
    d = 1 / (an * d + b);
    c = b + an / c;
    value *= d * c;
    if (Math.abs(d * c - 1) < 1e-15) break;
  }
  return Math.min(1, front * value);
}

/** Uneven squares are reported below this chance of counts that differ as much by luck alone. */
const DISPERSION_ALPHA = 0.01;

/**
 * Chance of squares differing at least this much when cells fall at random (Poisson dispersion test), or null with
 * under four squares or five cells per square. `weights` are the visible fractions of the squares.
 */
export function dispersionPValue(counts, weights) {
  const total = counts.reduce((a, v) => a + v, 0), sum = weights.reduce((a, v) => a + v, 0);
  if (counts.length < 4 || total / counts.length < 5) return null;
  const statistic = counts.reduce((a, v, i) => { const e = (total * weights[i]) / sum; return a + (v - e) ** 2 / e; }, 0);
  return chiSquareTail(statistic, counts.length - 1);
}

/**
 * Where a count lies in the working range, why, and the codes for it. Crowding comes first: cells too dense to be
 * told apart give a small count, or none, which must not be read as a thin sample. `foreground` is what the photo
 * shows whatever was counted, see measureForeground. Blur looks the same, so it says nothing in a blurred photo.
 */
function judgeRange(n, packing, { unexplained_pct: unexplained = 0, occupied_pct: occupied = 0, large_blob_fov_fraction: blobs = 0, is_blurred: isBlurred = false } = {}) {
  const T = RANGE_THRESHOLDS, percent = (v) => `${(100 * v).toFixed(0)}%`;
  const share = isBlurred ? 0 : unexplained ?? 0, filled = isBlurred ? 0 : occupied ?? 0, blob = isBlurred ? 0 : blobs ?? 0;
  const why = (parts) => parts.filter(([applies]) => applies).map(([, text]) => text).join("; ");
  const isPacked = packing >= T.packing_high;
  if (share >= T.unexplained_saturated_pct || blob >= T.large_blob_saturated_fov || isPacked) {
    const reason = why([
      [share >= T.unexplained_saturated_pct, `${share.toFixed(0)}% of the view holds something that was not counted (limit ${T.unexplained_saturated_pct}%)`],
      [blob >= T.large_blob_saturated_fov, `large dark areas fill ${percent(blob)} of the view (limit ${percent(T.large_blob_saturated_fov)})`],
      [isPacked, `counted cells cover ${percent(packing)} of the area (limit ${percent(T.packing_high)})`],
    ]);
    return { status: "saturated", reason: `Too dense to count: ${reason}. Dilute and recount.`, codes: ["CROWDING_SATURATED", ...(isPacked ? ["PACKING_HIGH"] : [])] };
  }
  if (share >= T.unexplained_caution_pct || filled >= T.occupied_caution_pct || packing >= T.packing_caution) {
    const reason = why([
      [packing >= T.packing_caution, `counted cells cover ${percent(packing)} of the area (caution from ${percent(T.packing_caution)})`],
      [share >= T.unexplained_caution_pct, `${share.toFixed(0)}% of the view holds something that was not counted (caution from ${T.unexplained_caution_pct}%)`],
      [filled >= T.occupied_caution_pct, `${filled.toFixed(0)}% of the view is not plain glass (caution from ${T.occupied_caution_pct}%)`],
    ]);
    return { status: "crowded", reason: `Crowded: ${reason}. Consider a higher dilution.`, codes: ["CROWDING_CAUTION"] };
  }
  const range = (status, reason) => ({ status, reason, codes: [] });
  if (!n) return range("none", "No cells counted.");
  const error = `${n} cell${n === 1 ? "" : "s"}, counting CV ${(100 / Math.sqrt(n)).toFixed(1)}%`;
  if (n < T.low_severe_n) return range("low_severe", `Low count (${error}). Count more squares or dilute less.`);
  if (n < T.low_caution_n) return range("low_caution", `Moderate count (${error}). ${T.low_caution_n} cells bring the CV to ${100 / Math.sqrt(T.low_caution_n)}%.`);
  return range("optimal", "");
}

/**
 * Counts, concentration and its uncertainty. `live_count`, `dead_count` and `total_count` are every cell
 * found; the `included_*` counts and all derived numbers come from the counted squares and nothing else.
 * Also refreshes `cal.square_coverages`, so that they follow a grid that was dragged. What only the photo can tell
 * is read from the calibration (`is_grayscale`, `foreground` with `is_blurred`, `is_too_small`), so that a recount after
 * an edit keeps it.
 */
export function summarizeCounts(cells, cal, params, imageWidth, imageHeight) {
  const { n: nGrid, squareUm } = gridLayout(cal.grid_mode);
  const isCenter5x5 = cal.grid_mode === "center_5x5_1mm";
  const isPartial = !!cal.is_partial_grid;
  const nCols = isPartial ? cal.sub_grid_cols : nGrid;
  const totalSquares = isPartial ? cal.sub_grid_rows * nCols : nGrid * nGrid;
  // Records saved before coverage existed, and calibrations built elsewhere, count as fully visible.
  let coverages = Array.from({ length: totalSquares }, (_, i) => cal.square_coverages?.[i] ?? 1);
  if (cal.square_coverages && cal.grid_mode !== "free_fov") {
    // The grid can be dragged after analysis, so what is visible is measured again.
    const rects = isPartial
      ? latticeRects(cal.sub_square_origin_x, cal.sub_square_origin_y, cal.sub_square_step_x, cal.sub_square_step_y, cal.sub_grid_rows, nCols)
      : latticeRects(cal.origin_x, cal.origin_y, cal.grid_width_px / nGrid, cal.grid_height_px / nGrid, nGrid, nGrid);
    const inFrame = squareCoverages(rects, cal, imageWidth, imageHeight);
    // Without a circle to measure against, an eyepiece view is only known where the grid was at first.
    const isKnown = cal.fov_circle || !(cal.fov_area_fraction < 1);
    coverages = isKnown ? inFrame : coverages.map((c, i) => Math.min(c, inFrame[i]));
    if (isKnown) cal.square_coverages = inFrame;
  }
  const isClipped = (i) => coverages[i] < MIN_COVERAGE;
  const selectedSet = new Set(squaresToCount(params.selected_squares, cal, coverages));

  const liveBySq = new Array(totalSquares).fill(0);
  const deadBySq = new Array(totalSquares).fill(0);
  let totalLive = 0, totalDead = 0;

  for (const c of cells) {
    if (c.is_live) totalLive++; else totalDead++;
    const sq = mapToSquare(c.x, c.y, cal);
    c.square_index = sq;
    c.is_included = sq !== null && selectedSet.has(sq);
    if (sq !== null && sq >= 0 && sq < totalSquares) {
      if (c.is_live) liveBySq[sq]++; else deadBySq[sq]++;
    }
  }

  const selectedIndices = [...selectedSet].sort((a, b) => a - b);
  // Outliers are flagged and still counted: dropping a square on its count alone biases the mean.
  // Sub-squares of a partial grid hold too few cells for an outlier test.
  const densities = selectedIndices.map((i) => (liveBySq[i] + deadBySq[i]) / Math.max(coverages[i], MIN_EFFECTIVE_COVERAGE));
  const inliers = isPartial ? densities.map(() => true) : robustInliers(densities);
  const outlierSet = new Set();
  selectedIndices.forEach((idx, k) => { if (!inliers[k]) outlierSet.add(idx); });

  const per_square = [];
  for (let idx = 0; idx < totalSquares; idx++) {
    const row = Math.floor(idx / nCols), col = idx % nCols;
    per_square.push({
      index: idx,
      row,
      col,
      live: liveBySq[idx],
      dead: deadBySq[idx],
      total: liveBySq[idx] + deadBySq[idx],
      selected: selectedSet.has(idx),
      is_outlier: outlierSet.has(idx),
      is_clipped: isClipped(idx),
      fov_coverage: Math.round(coverages[idx] * 1000) / 1000,
    });
    if (isPartial) {
      const { sub_square_origin_x: ox, sub_square_origin_y: oy, sub_square_step_x: dx, sub_square_step_y: dy } = cal;
      Object.assign(per_square[idx], {
        x0: r2(ox + col * dx), y0: r2(oy + row * dy), x1: r2(ox + (col + 1) * dx), y1: r2(oy + (row + 1) * dy),
      });
    }
  }

  const includedLive = selectedIndices.reduce((s, i) => s + liveBySq[i], 0);
  const includedDead = selectedIndices.reduce((s, i) => s + deadBySq[i], 0);
  const includedTotal = includedLive + includedDead;

  let countedAreaMm2;
  if (cal.grid_mode === "free_fov") {
    const ppm = Math.max(cal.px_per_micron, 1e-6);
    const areaMm2 = (imageWidth / (ppm * 1000)) * (imageHeight / (ppm * 1000)) * Math.max(cal.fov_area_fraction ?? 1, 0.1);
    countedAreaMm2 = Math.max(areaMm2, 1e-4);
  } else {
    // Every square counts for exactly the part of it that can be seen.
    const visible = selectedIndices.reduce((s, i) => s + coverages[i], 0);
    countedAreaMm2 = Math.max(visible, MIN_EFFECTIVE_COVERAGE) * (isPartial ? cal.sub_square_area_mm2 : (squareUm / 1000) ** 2);
  }
  const squaresCounted = selectedIndices.length;
  const perMm2 = includedTotal / countedAreaMm2;
  // Reported per counted square, except that a free field and sub-squares are given per mm².
  const meanPerSq = isPartial || cal.grid_mode === "free_fov" ? perMm2 : perMm2 * (squareUm / 1000) ** 2;

  const chamber = chamberSpec(params.chamber_type);
  const { customDepth, invalid: invalidDepth } = resolveCustomDepth(params.custom_depth_mm);
  const depthMm = customDepth ?? chamber.depth_mm;
  const { dilution, invalid: invalidDilution } = resolveDilution(params.dilution_factor);
  // 1 mm² x depth in mm = µL; 1000 µL = 1 mL.
  const finite = (v) => (Number.isFinite(v) ? v : 0);
  const perMlPerCell = finite((1000 / (countedAreaMm2 * depthMm)) * dilution);
  const conc = includedTotal * perMlPerCell;
  const cvPct = includedTotal > 0 ? 100 / Math.sqrt(includedTotal) : 0;
  const [ciLow, ciHigh] = poissonInterval95(includedTotal).map((limit) => limit * perMlPerCell);

  // Share of the counted area under the counted cells. Those without a diameter, as in old records, go by their radius.
  const cellUm = (c) => [c.covered_diameter_um, c.diameter_um, (2 * c.radius_px) / cal.px_per_micron].find((d) => d > 0) ?? 0;
  const packing = cells.reduce((sum, c) => sum + (c.is_included ? Math.PI * (cellUm(c) / 2) ** 2 : 0), 0) / (countedAreaMm2 * 1e6);
  const range = judgeRange(includedTotal, packing, cal.foreground);
  const codes = new Set(range.codes);

  // Live and dead cannot be told apart without color, on a few pixels, in a blur, or where cells hide each other.
  const isApplicable = params.viability_applicable !== false && params.stain_semantics !== "stained_is_target";
  const hasViability = isApplicable && !cal.is_grayscale && !cal.is_too_small && !cal.foreground?.is_blurred && range.status !== "saturated";
  const viability = hasViability && includedTotal > 0 ? (100 * includedLive) / includedTotal : null;
  const viabilityLimits = hasViability ? wilsonInterval95(includedLive, includedTotal) : null;
  const percent = (v) => (v === null || v === undefined ? null : Math.round(v * 100) / 100);

  const clippedSquares = coverages.filter((_, i) => isClipped(i)).length;
  const countedClipped = selectedIndices.filter(isClipped).length;
  const warnings = [];
  if (invalidDilution) warnings.push(`Invalid dilution factor (${params.dilution_factor}); using ${dilution}.`);
  if (invalidDepth) warnings.push(`Invalid chamber depth (${params.custom_depth_mm} mm); using ${depthMm} mm.`);
  if (isPartial) {
    const [sideX, sideY] = [cal.sub_square_step_x, cal.sub_square_step_y].map((px) => r2(px / (Math.max(cal.px_per_micron, 1e-6) * 1000)));
    warnings.push(`Partial grid: the 1 mm square is not fully in view. Counted ${squaresCounted} sub-square${squaresCounted === 1 ? "" : "s"} of ${sideX}×${sideY} mm (${countedAreaMm2.toFixed(3)} mm²).`);
  } else if (clippedSquares && !countedClipped) {
    warnings.push(`${clippedSquares} of ${totalSquares} squares ${clippedSquares === 1 ? "is" : "are"} cut off by the image or eyepiece edge and not counted.`);
  }
  if (countedClipped) {
    warnings.push(totalSquares === 1
      ? `Only ${Math.round(coverages[0] * 100)}% of the 1 mm square is in view; counted over the visible area.`
      : countedClipped === squaresCounted
        ? "No counted square is fully in view; counted over the visible area."
        : `${countedClipped} of ${squaresCounted} counted squares ${countedClipped === 1 ? "is" : "are"} cut off by the image or eyepiece edge; counted over the visible area.`);
  }
  if (range.status === "saturated" || range.status === "crowded") warnings.unshift(range.reason);
  let densityStatus = "optimal";
  const isPerMm2 = isPartial || !isCenter5x5;
  const unit = isPartial ? "mm²" : "sq";
  // The 5x5 squares suit small, dense cells: a standard 1:200 red cell count gives about 100 in each.
  const [lowMean, highMean, ideal] = isPerMm2 ? [20, 200, "25–150"] : [5, 150, "10–120"];
  if (meanPerSq === 0) densityStatus = "low";
  else if (meanPerSq < lowMean) {
    densityStatus = "low";
    if (range.status !== "saturated") warnings.push(`Low density (${meanPerSq.toFixed(1)}/${unit}; ideal ${ideal}).`);
  } else if (meanPerSq > highMean) {
    densityStatus = "high";
    warnings.push(`High density (${meanPerSq.toFixed(1)}/${unit}; consider diluting).`);
  }
  const dispersion = dispersionPValue(selectedIndices.map((i) => liveBySq[i] + deadBySq[i]), selectedIndices.map((i) => Math.max(coverages[i], MIN_EFFECTIVE_COVERAGE)));
  const isUneven = dispersion !== null && dispersion < DISPERSION_ALPHA;
  if (outlierSet.size || isUneven) warnings.push("Uneven counts across squares; gently resuspend.");

  if (cal.scale_estimated) codes.add("SCALE_ESTIMATED");
  if (cal.scale_ambiguous) codes.add("SCALE_AMBIGUOUS");
  if (isPartial) codes.add("PARTIAL_GRID");
  else if (countedClipped || resolveSelectedSquares(params.selected_squares, cal.grid_mode).some(isClipped)) codes.add("CLIPPED_GRID");
  if (outlierSet.size || isUneven) codes.add("UNEVEN_SQUARES");
  if (includedTotal > 0 && includedTotal < RANGE_THRESHOLDS.low_severe_n && range.status !== "saturated") codes.add("LOW_COUNT");
  if (cal.is_too_small) codes.add("SMALL_CELL_RES");
  if (isApplicable && !hasViability) codes.add("VIABILITY_UNAVAILABLE");

  return {
    live_count: totalLive,
    dead_count: totalDead,
    total_count: totalLive + totalDead,
    included_live: includedLive,
    included_dead: includedDead,
    included_total: includedTotal,
    // Null when there is none to report: no cells, or viability_available is false.
    viability_percent: percent(viability),
    viability_ci95_low: percent(viabilityLimits?.[0]),
    viability_ci95_high: percent(viabilityLimits?.[1]),
    viability_available: hasViability,
    viability_applicable: isApplicable, // false when stained and unstained are both what is counted
    // Mean per counted square: 1 mm², or 0.04 mm² in center_5x5_1mm mode. Partial grids report it per mm².
    mean_per_large_square: Math.round(finite(meanPerSq) * 100) / 100,
    concentration_per_ml: Math.round(finite(conc) * 10) / 10,
    poisson_cv_percent: Math.round(cvPct * 100) / 100,
    concentration_ci95_low: Math.round(finite(ciLow) * 10) / 10,
    concentration_ci95_high: Math.round(finite(ciHigh) * 10) / 10,
    squares_counted: squaresCounted,
    counted_area_mm2: Math.round(countedAreaMm2 * 10000) / 10000,
    is_partial_grid: isPartial,
    clipped_squares: clippedSquares,
    dilution_factor: dilution,
    chamber_type: params.chamber_type,
    chamber_depth_mm: depthMm,
    custom_depth_mm: customDepth,
    grid_mode: cal.grid_mode,
    per_square,
    density_status: densityStatus,
    range_status: range.status,
    range_reason: range.reason,
    packing_fraction: Math.round(packing * 1e6) / 1e6,
    // Shares of the view, whatever was counted. Null when the photo was not measured.
    unexplained_pct: cal.foreground?.unexplained_pct ?? null,
    occupied_pct: cal.foreground?.occupied_pct ?? null,
    large_blob_fov_fraction: cal.foreground?.large_blob_fov_fraction ?? null,
    dispersion_p_value: dispersion === null ? null : Math.round(dispersion * 1e6) / 1e6,
    warnings,
    warning_codes: listCodes(codes),
  };
}

export function computeSeedingPlan({
  concentration_per_ml,
  target_cells_per_well,
  num_wells = 6,
  volume_per_well_ml = 2.0,
  overage_percent = 10.0,
  use_live_only = true,
  viability_percent = 100.0,
}) {
  const hasViab = viability_percent !== null && viability_percent !== undefined && Number.isFinite(Number(viability_percent));
  const clampedViab = hasViab ? Math.min(100, Math.max(0, Number(viability_percent))) : 100;
  const effectiveUseLive = Boolean(use_live_only) && hasViab;
  const finiteConc = Number.isFinite(Number(concentration_per_ml)) ? Number(concentration_per_ml) : 0;
  const finiteTarget = Number.isFinite(Number(target_cells_per_well)) && Number(target_cells_per_well) >= 0 ? Number(target_cells_per_well) : 0;
  const finiteVol = Number.isFinite(Number(volume_per_well_ml)) && Number(volume_per_well_ml) > 0 ? Number(volume_per_well_ml) : 0;
  const finiteWells = Number.isFinite(Number(num_wells)) ? Math.max(1, Number(num_wells)) : 1;
  const finiteOverage = Number.isFinite(Number(overage_percent)) ? Math.max(0, Number(overage_percent)) : 0;
  const effConc = finiteConc * (effectiveUseLive ? clampedViab / 100 : 1);
  const mult = 1 + finiteOverage / 100;
  const totalCells = finiteTarget * finiteWells * mult;
  const totalVol = finiteVol * finiteWells * mult;

  if (!Number.isFinite(effConc) || effConc <= 0 || finiteVol <= 0 || !Number.isFinite(Number(target_cells_per_well)) || Number(target_cells_per_well) < 0) {
    return {
      total_cells_needed: Math.round(totalCells),
      total_final_volume_ml: Math.round(totalVol * 1000) / 1000,
      cell_suspension_ml: 0,
      fresh_media_ml: Math.round(totalVol * 1000) / 1000,
      feasible: false,
      guidance: finiteConc <= 0 ? "Concentration is 0 cells/mL." : "Invalid seeding parameters.",
    };
  }
  const cellVol = totalCells / effConc;
  const feasible = cellVol <= totalVol;
  const mediaVol = feasible ? totalVol - cellVol : 0;
  let guidance;
  if (!feasible) {
    guidance = `Need ${cellVol.toFixed(2)} mL (> ${totalVol.toFixed(2)} mL target). Spin down and resuspend.`;
  } else if (cellVol < 0.01) {
    guidance = `Small volume (${(cellVol * 1000).toFixed(1)} µL). Make a 1:10 dilution first.`;
  } else {
    guidance = `Mix ${cellVol.toFixed(3)} mL cells + ${mediaVol.toFixed(3)} mL media, dispense ${volume_per_well_ml.toFixed(2)} mL/well.`;
  }
  return {
    total_cells_needed: Math.round(totalCells),
    total_final_volume_ml: Math.round(totalVol * 1000) / 1000,
    cell_suspension_ml: Math.round(cellVol * 10000) / 10000,
    fresh_media_ml: Math.round(mediaVol * 10000) / 10000,
    feasible,
    guidance,
  };
}

// ---------- Full Analysis Entry Point ----------

/** How the view is searched for anything that is not plain glass. The same measure as in the Python and Swift engines. */
const TILE = {
  um: 5, // side of a tile
  contrast: 0.07, // a tile shows something if it is this much brighter or darker than the glass near it, or this uneven, ...
  noise: 5, // ... and this many times as uneven as the noise of single pixels
  glass: 6, // tiles over which the brightness of glass is averaged
  rim: 0.08, // share of the radius of an eyepiece view that lies in the shade of its edge
  least: 16, // fewest tiles that say something about the view
  reach: 1.25, // a cell accounts for everything within this many of its radii, ...
  share: 0.25, // ... that is, for tiles of which this share lies there
};

/**
 * Tiles in which anything at all can be seen, counted or not, as { side, cols, shown, open }: `open` is how many tiles
 * of the view were looked at. Rulings and the edge of the view are left out. Null when there are too few.
 */
function findForeground({ prep, luma, bgMed, noise }, open, pxPerUm) {
  const { w, h, fovMask, vignetteDetected } = prep, side = Math.max(2, Math.round(TILE.um * pxPerUm));
  const cols = Math.floor(w / side), rows = Math.floor(h / side), count = cols * rows, area = side * side;
  if (Math.min(cols, rows) < 4) return null;
  const level = new Float32Array(count), isRough = new Uint8Array(count);
  const isInView = new Uint8Array(count).fill(1), isClear = new Uint8Array(count).fill(1);
  const uneven = Math.max(TILE.contrast, TILE.noise * noise);
  for (let t = 0; t < count; t++) {
    const x0 = (t % cols) * side, y0 = Math.floor(t / cols) * side;
    let sum = 0, squares = 0;
    for (let y = y0; y < y0 + side; y++) {
      for (let i = y * w + x0; i < y * w + x0 + side; i++) {
        sum += luma[i];
        squares += luma[i] * luma[i];
        if (!open[i]) isClear[t] = 0;
        if (!fovMask[i]) isInView[t] = 0;
      }
    }
    level[t] = sum / area;
    if (Math.sqrt(Math.max(0, squares / area - (sum / area) ** 2)) > uneven) isRough[t] = 1;
  }
  const radius = Math.sqrt(fovMask.reduce((n, v) => n + v, 0) / Math.PI);
  const inner = erodeMask(isInView, cols, rows, vignetteDetected ? Math.max(1, Math.ceil((TILE.rim * radius) / side)) : 1);
  const used = isClear.map((v, t) => v & inner[t]), total = used.reduce((n, v) => n + v, 0);
  if (total < TILE.least) return null;

  // Brightness drifts across the view, so every tile is compared with the smooth glass near it.
  const isSmooth = Float32Array.from(used, (v, t) => (v && !isRough[t] ? 1 : 0));
  const sums = gaussianBlur(level.map((v, t) => v * isSmooth[t]), cols, rows, TILE.glass), weights = gaussianBlur(isSmooth, cols, rows, TILE.glass);
  const shown = [];
  for (let t = 0; t < count; t++) {
    if (used[t] && (isRough[t] || Math.abs(level[t] - (sums[t] + 0.05 * bgMed) / (weights[t] + 0.05)) > TILE.contrast)) shown.push(t);
  }
  return { side, cols, shown, open: total };
}

/** Share (%) of the view that shows anything, and the part of it that none of the `cells` accounts for. */
function measureForeground({ foreground, prep: { w, h, scale }, crop }, cells) {
  if (!foreground) return { occupied_pct: null, unexplained_pct: null };
  const { side, cols, shown, open } = foreground, isKnown = new Uint8Array(w * h);
  for (const c of cells) {
    const cx = (c.x - (crop?.x ?? 0)) * scale, cy = (c.y - (crop?.y ?? 0)) * scale, reach = TILE.reach * Math.max(c.outer_radius_px ?? 0, c.radius_px) * scale;
    for (let y = Math.max(0, Math.ceil(cy - reach)); y <= Math.min(h - 1, cy + reach); y++) {
      const half = Math.sqrt(reach * reach - (y - cy) ** 2);
      isKnown.fill(1, y * w + Math.max(0, Math.ceil(cx - half)), y * w + Math.max(0, Math.min(w, Math.floor(cx + half) + 1)));
    }
  }
  const unknown = shown.filter((t) => {
    let n = 0;
    for (let y = Math.floor(t / cols) * side, k = 0; k < side; k++, y++) for (let i = y * w + (t % cols) * side, m = 0; m < side; m++, i++) n += isKnown[i];
    return n < TILE.share * side * side;
  });
  return { occupied_pct: r2((100 * shown.length) / open), unexplained_pct: r2((100 * unknown.length) / open) };
}

/** Sharpness from which a photo fails, relative to that from which it is soft: 10 and 25 by default. */
const FOCUS_FAIL_SHARE = 0.4;
/** Fewest cells whose sharpness says more than that of the whole view. */
const MIN_FOCUS_CELLS = 8;
const BLURRED_CELLS_PER_MM2 = 30; // blank glass with dust and rests of the rulings stays below this
const BLURRED_CELLS_PER_MM2_PLAIN = 5; // the same where no rulings are in view
/** Smoothing (working px) that takes out sensor noise before sharpness is measured, up to this many px per µm. */
const FOCUS_SIGMA = 1.2, FOCUS_PX_PER_UM = 0.75;
/** Share of the noise variance that is left in the Laplacian after that smoothing (20 without it). */
const FOCUS_NOISE_LEFT = 0.043;
/** Bring the sharpness of cells and of rulings to one scale, on which anything below 25 is soft. */
const CELL_FOCUS_GAIN = 0.85, RULING_FOCUS_GAIN = 2.5;

/** What cellFocusScore needs from the photo alone: the open glass between the rulings, and the smoothed photo. */
function prepareFocus(prep, grid) {
  const { w, h, fovMask, scale } = prep, perUm = grid.calibration.px_per_micron * scale;
  const lines = dilateMask(grid.gridMask, w, h, 2), open = fovMask.map((v, i) => (v && !lines[i] ? 1 : 0));
  // The more pixels a cell has, the softer each step from one to the next, which must not count as blur.
  const zoom = Math.max(1, Math.min(perUm / FOCUS_PX_PER_UM, Math.min(w, h) / 40));
  const noise = 200 * noiseLevel(prep.flatLuma, open, w, h);
  return { perUm, lines, open, zoom, floor: (FOCUS_NOISE_LEFT * noise * noise) / zoom ** 2, smooth: gaussianBlur(prep.flatLuma, w, h, FOCUS_SIGMA * zoom) };
}

/**
 * Sharpness of what matters in the photo. Rulings stay sharp when the cells above them are not, so with enough
 * cells in view, sharp or blurred, it is that of a typical one of them, whatever their number. Otherwise it is
 * that of the rulings. Noise looks like fine detail, so it is smoothed away and what is left is subtracted.
 */
function cellFocusScore({ prep, grid, focus, crop }, cells) {
  const { w, h, fovMask, scale } = prep, hasLines = grid.gridMask.includes(1);
  const { perUm, lines, open, zoom, smooth, floor } = focus;
  let spots = cells.filter((c) => c.is_included).map((c) => ({ x: (c.x - (crop?.x ?? 0)) * scale, y: (c.y - (crop?.y ?? 0)) * scale }));
  if (spots.length < MIN_FOCUS_CELLS) spots = findBlurredCells(prep, grid);
  if (!spots.length && !hasLines) return prep.focusScore;
  const rounded = (v) => Math.round(Math.max(0, v) * 100) / 100;
  if (!spots.length) return rounded(RULING_FOCUS_GAIN * (computeFocusScore(smooth, fovMask.map((v, i) => (v && lines[i] ? 1 : 0)), w, h, 1) * zoom ** 4 - floor));

  const reach = Math.max(4, Math.min(12 * perUm, Math.min(w, h) / 8)), energies = [];
  for (const { x: cx, y: cy } of spots) {
    let n = 0, sum = 0, sumSq = 0;
    for (let y = Math.max(1, Math.ceil(cy - reach)); y <= Math.min(h - 2, cy + reach); y++) {
      for (let x = Math.max(1, Math.ceil(cx - reach)); x <= Math.min(w - 2, cx + reach); x++) {
        const i = y * w + x;
        if (!open[i] || (x - cx) ** 2 + (y - cy) ** 2 > reach * reach) continue;
        const lap = 200 * (smooth[i - w] + smooth[i + w] + smooth[i - 1] + smooth[i + 1] - 4 * smooth[i]);
        n++; sum += lap; sumSq += lap * lap;
      }
    }
    if (n >= 12) energies.push(sumSq / n - (sum / n) ** 2);
  }
  return rounded(CELL_FOCUS_GAIN * (medianNumber(energies) * zoom ** 4 - floor));
}

/** Standard deviation of the pixel noise inside `mask`, from the typical size of its finest structure. */
function noiseLevel(src, mask, w, h) {
  const sizes = [];
  for (let y = 1; y < h - 1; y += 2) {
    for (let x = 1; x < w - 1; x += 2) {
      const i = y * w + x;
      if (mask[i]) sizes.push(Math.abs(src[i - w] + src[i + w] + src[i - 1] + src[i + 1] - 4 * src[i]));
    }
  }
  return (1.4826 * medianFloat(sizes)) / Math.sqrt(20);
}

/** Spots the size of a blurred cell, clearly above the unevenness of the glass, or none if there are too few of them. */
function findBlurredCells(prep, grid) {
  const { w, h, fovMask, scale } = prep, perUm = grid.calibration.px_per_micron * scale;
  const sigma = 7 * perUm; // a 14 µm cell spread to about twice its size
  if (!(sigma >= 1.5) || sigma > Math.min(w, h) / 20) return [];
  const size = coarseLoG(grid.inpaintedLuma, w, h, sigma).map(Math.abs);
  const floor = Math.max(0.012, 10 * medianFloat(size.filter((v, i) => i % 5 === 0 && fovMask[i])));
  const lines = dilateMask(grid.gridMask, w, h, Math.ceil(sigma)), edge = Math.ceil(3 * sigma);
  const spots = [], apart = Math.ceil(2.2 * sigma); // wide enough to skip the ring around each spot
  let open = 0;
  for (let y = edge; y < h - edge; y++) {
    for (let x = edge; x < w - edge; x++) {
      const i = y * w + x;
      if (lines[i] || !fovMask[i] || !fovMask[i - edge] || !fovMask[i + edge] || !fovMask[i - edge * w] || !fovMask[i + edge * w]) continue;
      open++;
      if (size[i] >= floor && isLocalMax(size, w, h, x, y, apart)) spots.push({ x, y });
    }
  }
  const perMm2 = grid.gridMask.includes(1) ? BLURRED_CELLS_PER_MM2 : BLURRED_CELLS_PER_MM2_PLAIN;
  return spots.length >= MIN_FOCUS_CELLS && spots.length >= perMm2 * open / (perUm * perUm * 1e6) ? spots : [];
}

/** Fraction of the counted cells that lie on a ruling band when it is suspiciously high, otherwise 0. */
function rulingShare(cells, grid, prep, crop) {
  const counted = cells.filter((c) => c.is_included);
  if (counted.length < 12) return 0;
  const { w, h, scale } = prep, dx = crop?.x ?? 0, dy = crop?.y ?? 0;
  const isOn = (x, y) => grid.gridMask[Math.max(0, Math.min(h - 1, Math.round((y - dy) * scale))) * w + Math.max(0, Math.min(w - 1, Math.round((x - dx) * scale)))];
  const share = counted.filter((c) => isOn(c.x, c.y)).length / counted.length;
  return share >= 0.35 ? share : 0;
}

/** Share of the frame an eyepiece view must stay under to be cut out and analyzed at a higher resolution. */
const MAX_EYEPIECE_SHARE = 0.72;
/** Longest side (working px) of a cut-out eyepiece view, for one 1 mm square and for the whole grid. */
const EYEPIECE_DIM = 1400;
const EYEPIECE_FULL_GRID_DIM = 1800;

/**
 * The part of a large photo that holds the round eyepiece view, or null when there is none or the photo is
 * small enough already. The black surroundings would otherwise use up half of the working resolution.
 */
function cropToEyepiece(rgba, width, height, used, params) {
  if (Math.max(width, height) <= used.max_processing_dim || chamberSpec(params.chamber_type).default_px_per_micron) return null;
  const step = Math.max(1, Math.floor(Math.max(width, height) / 600));
  const [r, g, b] = colorPlanes(rgba, width, height, step);
  const sw = Math.floor(width / step), sh = Math.floor(height / step);
  const { circle, fovMask } = detectEyepieceFOV(r.map((v, i) => 0.2126 * v + 0.7152 * g[i] + 0.0722 * b[i]), sw, sh);
  if (!circle || fovMask.reduce((a, v) => a + v, 0) / fovMask.length >= MAX_EYEPIECE_SHARE) return null;

  // A dark rim is left around the view, because the view is measured again at the working resolution.
  const reach = circle.r * 1.1;
  const clampTo = (v, max) => Math.max(0, Math.min(max, Math.round(v * step)));
  const x = clampTo(circle.cx - reach, width), y = clampTo(circle.cy - reach, height);
  const w = clampTo(circle.cx + reach, width) - x, h = clampTo(circle.cy + reach, height) - y;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * width + x) * 4;
    out.set(rgba.subarray(from, from + w * 4), row * w * 4);
  }
  const boost = params.max_processing_dim >= defaultParams().max_processing_dim;
  const full = used.grid_mode === "full_grid_3mm";
  const asBefore = Math.round((Math.max(w, h) * used.max_processing_dim) / Math.max(width, height));
  return { rgba: out, x, y, w, h, maxDim: boost ? Math.max(asBefore, full ? EYEPIECE_FULL_GRID_DIM : EYEPIECE_DIM) : asBefore };
}

/** Moves everything measured in a cut-out view back into the coordinates of the whole photo. */
function restoreFrame(crop, prep, { cells, calibration: cal }, width, height) {
  const dx = crop.x, dy = crop.y;
  const moved = (v, d) => (v === 0 && d === 0 ? v : r2(v + d));
  for (const c of cells) { c.x = moved(c.x, dx); c.y = moved(c.y, dy); }
  for (const key of ["origin_x", "rotation_cx"]) cal[key] = moved(cal[key], dx);
  for (const key of ["origin_y", "rotation_cy"]) cal[key] = moved(cal[key], dy);
  if (cal.is_partial_grid) {
    cal.sub_square_origin_x = moved(cal.sub_square_origin_x, dx);
    cal.sub_square_origin_y = moved(cal.sub_square_origin_y, dy);
  }
  if (cal.fov_circle) cal.fov_circle = { ...cal.fov_circle, cx: moved(cal.fov_circle.cx, dx), cy: moved(cal.fov_circle.cy, dy) };
  cal.h_line_positions = cal.h_line_positions.map((v) => Math.round((v + dy) * 10) / 10);
  cal.v_line_positions = cal.v_line_positions.map((v) => Math.round((v + dx) * 10) / 10);
  const share = (crop.w * crop.h) / (width * height);
  prep.fovCoverage *= share;
  cal.fov_area_fraction = Math.round(prep.fovCoverage * 10000) / 10000;
}

/** Layers of the working image that can be looked at, each with how to get its values and the gain that shows them. */
const DEBUG_LAYERS = {
  illumination: [({ prep }) => prep.illum, 255],
  flat_luma: [({ prep }) => prep.flatLuma, 180],
  grid_mask: [({ grid }) => grid.gridMask, 255],
  blue_map: [(_, { blueExcess }) => blueExcess.map((v) => Math.min(1, v * 2.5)), 255],
};
export const DEBUG_LAYER_NAMES = Object.keys(DEBUG_LAYERS);

/** One of DEBUG_LAYER_NAMES as { width, height, gray }, in the frame of the whole photo at the working scale. */
export function buildDebugLayer({ prep, grid, crop, tones, width, height }, s2, layerName) {
  if (!Object.hasOwn(DEBUG_LAYERS, layerName)) throw new Error(`Unknown debug layer: ${layerName}`);
  if (tones.isBlind) return null;
  const { w, h, scale } = prep, [valuesOf, gain] = DEBUG_LAYERS[layerName], values = valuesOf({ prep, grid }, s2);
  const fw = crop ? Math.max(1, Math.round(width * scale)) : w, fh = crop ? Math.max(1, Math.round(height * scale)) : h;
  const ox = crop ? Math.min(fw - w, Math.round(crop.x * scale)) : 0, oy = crop ? Math.min(fh - h, Math.round(crop.y * scale)) : 0;
  const gray = new Uint8ClampedArray(fw * fh);
  for (let y = Math.max(0, -oy); y < h; y++) {
    for (let x = 0, to = (y + oy) * fw + Math.max(0, ox), i = y * w; x < w; x++, i++) gray[to + x] = Math.max(0, Math.min(255, Math.round(values[i] * gain)));
  }
  return { width: fw, height: fh, gray };
}

/** What is unclear about the scale, as { text, fails }, or null. */
function scaleAmbiguity(cal, params) {
  const isFull = cal.grid_mode === "full_grid_3mm";
  if (cal.scale_ambiguous && !cal.full_grid_doubtful) {
    // Taking 0.25 mm for 1 mm, or the other way round, puts the concentration off by a factor of 16.
    const um = cal.spacing_read_um, rulings = rulingsOf(chamberSpec(params.chamber_type));
    const isQuarter = rulings.join() === "250", factor = Math.round(1e6 / (Math.min(...rulings) * Math.max(...rulings)));
    return {
      text: `Ambiguous line spacing: too few grid lines are in view to tell ${rulings.map((v) => r2(v / 1000)).join(" or ")} mm from 1 mm. Read as ${r2(um / 1000)} mm apart; if that is wrong, the concentration is off by up to ${factor} times. Zoom out to show a whole 1 mm square, or set the scale.`,
      fails: isQuarter && um === 1000 && !isFull,
    };
  }
  if (!isFull || !cal.auto_detected) return null;
  if (cal.full_grid_doubtful) {
    return { text: "Ambiguous scale: the grid lines are too far apart for a view of 3×3 mm. If this is a 10x photo, the scale is wrong and the concentration is off by up to 20 times. Switch the grid to a single 1 mm square, or set the scale.", fails: false };
  }
  if (cal.square_coverages.filter((c) => c >= MIN_COVERAGE).length <= 1) {
    return { text: "Ambiguous scale: hardly any of the nine 1 mm squares is fully in view, so this may be a 10x photo. Switch the grid to a single 1 mm square, or use a 4x photo of the whole grid.", fails: false };
  }
  return null;
}

/** What the preprocessed photo depends on besides its pixels. A photo that is not scaled down always comes out the same. */
const prepKey = ({ params, used }, width, height) => Math.max(width, height) <= used.max_processing_dim ? "native"
  : JSON.stringify([used.max_processing_dim, params.max_processing_dim, used.grid_mode === "full_grid_3mm", !!chamberSpec(params.chamber_type).default_px_per_micron]);

const stage1Key = (settled, width, height) => {
  const { params, used } = settled;
  return JSON.stringify([prepKey(settled, width, height), used.grid_mode, used.chamber_type, used.manual_px_per_micron ?? null,
    params.manual_px_per_micron ?? null, used.auto_deskew !== false, !!used.enable_grid_suppression]);
};

/** The part of stage 1 that follows the preprocessing: grid, scale, and the maps read from the cleaned photo. */
function gridStage({ width, height, crop, prep }, settled, msPrep) {
  const { params, used } = settled, t0 = performance.now();
  const grid = analyzeGrid(prep, used);
  // The scale comes from the chamber, not from the user or a ruling.
  if (used.manual_px_per_micron !== params.manual_px_per_micron) grid.calibration.known_scale = true;
  const t1 = performance.now();
  const focus = prepareFocus(prep, grid);
  // Outlines were set on color photos. A monochrome camera or a Countess shows no halo that would need them.
  const isColorField = used.grid_mode === "free_fov" && !prep.isGrayscale && used.chamber_type !== "countess_3";
  const tones = readTones(prep, grid, focus.open, !!grid.cleaned || isColorField);
  const pxPerUmWork = grid.calibration.px_per_micron * prep.scale;
  const paleSpots = tones.isBlind ? [] : findPaleStain(tones, pxPerUmWork, grid.cleaned);
  const foreground = tones.isBlind ? null : findForeground(tones, focus.open, pxPerUmWork);
  return {
    width, height, crop, prep, grid, tones, paleSpots, focus, foreground,
    prepKey: prepKey(settled, width, height), key: stage1Key(settled, width, height),
    ms: { preprocess: msPrep, grid: t1 - t0, tones: performance.now() - t1 },
  };
}

/**
 * Stage 1: everything that follows from the photo, its grid and its scale, as { crop, prep, grid, paleSpots, ... }.
 * It keeps no reference to `rgba`. Nothing may write to the result, because later counts of the photo reuse it.
 */
export function prepareStage1(rgba, width, height, userParams = {}) {
  const t0 = performance.now(), settled = settle(userParams, width, height), { params, used } = settled;
  const cut = cropToEyepiece(rgba, width, height, used, params);
  const prep = cut
    ? preprocessRGBA(cut.rgba, cut.w, cut.h, cut.maxDim, true)
    : preprocessRGBA(rgba, width, height, used.max_processing_dim);
  const crop = cut && { x: cut.x, y: cut.y, w: cut.w, h: cut.h };
  return gridStage({ width, height, crop, prep }, settled, performance.now() - t0);
}

/** Stage 1 for other settings of the same photo: the same one, one with a new grid, or null when the pixels are needed. */
export function reuseStage1(s1, userParams = {}) {
  const settled = settle(userParams, s1.width, s1.height);
  if (stage1Key(settled, s1.width, s1.height) === s1.key) return s1;
  return prepKey(settled, s1.width, s1.height) === s1.prepKey ? gridStage(s1, settled, 0) : null;
}

export function analyzeRGBA(rgba, width, height, userParams = {}, returnDebug = true) {
  return analyzeInStages(rgba, width, height, userParams, returnDebug).result;
}

/**
 * analyzeRGBA that starts from the stages { s1, s2 } of an earlier count of the same photo as far as the settings
 * allow, and returns them with the result. Without `rgba`, returns null when the pixels would be needed again.
 */
export function analyzeInStages(rgba, width, height, userParams = {}, returnDebug = false, { s1: before, s2: beforeLoG } = {}) {
  const s1 = (before && reuseStage1(before, userParams)) || (rgba ? prepareStage1(rgba, width, height, userParams) : null);
  if (!s1) return null;
  const { params } = settle(userParams, s1.width, s1.height);
  const s2 = beforeLoG?.key === stage2Key(s1, params) ? beforeLoG : computeStage2LoG(s1, params);
  const result = finalizeDetection(s1, s2, userParams, returnDebug);
  // Only the work done for this count.
  const isNew = s1 !== before, ms = result.timings_ms, tenth = (v) => Math.round(v * 10) / 10;
  ms.preprocess = tenth(s1.prep !== before?.prep ? s1.ms.preprocess : 0);
  ms.grid_detection = tenth(isNew ? s1.ms.grid : 0);
  ms.cell_detection = tenth(ms.cell_detection + (isNew ? s1.ms.tones : 0) + (s2 !== beforeLoG ? s2.ms : 0));
  ms.total = tenth(ms.preprocess + ms.grid_detection + ms.cell_detection + ms.counting);
  return { result, s1, s2 };
}

/** Last stage: finds, labels and counts the cells and judges the photo. Works on copies, so both stages can be used again. */
export function finalizeDetection(s1, s2, userParams = {}, returnDebug = false) {
  const { width, height, crop } = s1, { params, used, warnings: paramWarnings } = settle(userParams, width, height);
  const prep = { ...s1.prep }, grid = { ...s1.grid, calibration: structuredClone(s1.grid.calibration) };

  const t2 = performance.now();
  const { cells: detectedCells, doubts, isTooSmall, blobShare } = detectCells(s1, s2, used);
  let cells = detectedCells;
  const debugLayers = {};
  if (returnDebug) for (const name of DEBUG_LAYER_NAMES) { const layer = buildDebugLayer(s1, s2, name); if (layer) debugLayers[name] = layer; }
  const tDet = performance.now() - t2;
  if (crop) restoreFrame(crop, prep, { cells, calibration: grid.calibration }, width, height);
  if (params.enable_bokeh_filter && cells.length) {
    const filtered = filterBokehCells(cells);
    cells = filtered.cells;
    cells.forEach((c, idx) => { c.id = idx + 1; });
  }
  const cal = grid.calibration;
  // A few blue cells on a neutral background barely move the percentile, but they do prove color.
  cal.is_grayscale = prep.isGrayscale && cells.every((c) => c.is_live);
  if (isTooSmall) cal.is_too_small = true;

  const t3 = performance.now();
  // Sharpness is judged on the counted cells, and crowding only where the photo is sharp, so this is counted twice.
  summarizeCounts(cells, cal, params, width, height);
  const focusScore = cellFocusScore(s1, cells);
  // Sharpness is measured at the size of a cell. If the scale is in doubt too, that is the first thing to settle, and it
  // comes first in `verdict_priority`.
  const isSoft = focusScore < params.min_focus_score, isBlurred = focusScore < params.min_focus_score * FOCUS_FAIL_SHARE;
  cal.foreground = { ...measureForeground(s1, cells), large_blob_fov_fraction: Math.round(blobShare * 1e4) / 1e4, is_blurred: isBlurred };
  const summary = summarizeCounts(cells, cal, params, width, height);
  params.dilution_factor = summary.dilution_factor;
  params.custom_depth_mm = summary.custom_depth_mm;
  const warnings = [...paramWarnings, ...summary.warnings, ...doubts.map(([, text]) => text)];
  const codes = new Set([...summary.warning_codes, ...doubts.map(([code]) => code)]);
  let qcStatus = doubts.length || summary.range_status === "saturated" ? "warn" : "pass";
  const doubt = (code, text) => {
    codes.add(code);
    warnings.push(text);
    if (qcStatus === "pass") qcStatus = "warn";
  };
  if (isSoft) doubt(isBlurred ? "FOCUS_FAIL" : "FOCUS_SOFT", `Soft focus (${focusScore.toFixed(0)}).`);
  if (prep.glareRatio > params.max_glare_ratio) doubt("GLARE_HIGH", `High glare (${(prep.glareRatio * 100).toFixed(1)}%).`);
  if (prep.uniformity < 0.65) doubt("UNEVEN_LIGHTING", `Uneven lighting (${Math.round(prep.uniformity * 100)}%); corrected.`);
  if (codes.has("FOCUS_FAIL")) qcStatus = "fail";
  const ambiguity = scaleAmbiguity(cal, params);
  if (ambiguity) {
    codes.add("SCALE_AMBIGUOUS");
    warnings.unshift(ambiguity.text);
    if (ambiguity.fails) qcStatus = "fail";
    else if (qcStatus === "pass") qcStatus = "warn";
  }
  const onRulings = rulingShare(cells, grid, prep, crop);
  if (onRulings) {
    doubt("RULING_ARTIFACTS", `${Math.round(onRulings * 100)}% of the counted cells lie on grid lines. Some may be parts of the lines; check them in the photo.`);
  }
  if (cal.scale_estimated) {
    // Concentration goes with the square of the scale, so a guessed one must not pass.
    const isFree = cal.grid_mode === "free_fov";
    warnings.unshift(isFree
      ? "Scale unknown: no grid lines found and no scale set. The concentration is a guess; set the scale."
      : "Grid not found: the scale and the counted squares are guesses, and so is the concentration. Align the grid by hand, set the scale, or retake the photo.");
    qcStatus = isFree && qcStatus !== "fail" ? "warn" : "fail";
  }

  const quality = {
    focus_score: focusScore,
    glare_ratio: prep.glareRatio,
    illumination_uniformity: Math.round(prep.uniformity * 1000) / 1000,
    eyepiece_vignette_detected: prep.vignetteDetected,
    fov_coverage_ratio: Math.round(prep.fovCoverage * 1000) / 1000,
    warnings,
    warning_codes: listCodes(codes),
    qc_status: qcStatus,
  };
  const tCount = performance.now() - t3;

  return {
    image_width: width,
    image_height: height,
    cells,
    engine_version: ENGINE_VERSION,
    calibration: cal,
    quality,
    summary,
    params,
    timings_ms: { preprocess: 0, grid_detection: 0, cell_detection: Math.round(tDet * 10) / 10, counting: Math.round(tCount * 10) / 10, total: Math.round((tDet + tCount) * 10) / 10 },
    debug_layers: debugLayers,
  };
}

// ---------- Built-In Offline Synthetic Demo Slide Generator ----------

export const DEMO_PRESETS = [
  { name: "standard_10x", title: "Standard 10× (80% viable)", width: 840, height: 840, grid_mode: "single_square_1mm", numLive: 44, numDead: 11, clumps: 4, vignette: true, debris: 4, seed: 202 },
  { name: "clumped_doublets", title: "Clumped doublets", width: 840, height: 840, grid_mode: "single_square_1mm", numLive: 48, numDead: 16, clumps: 12, vignette: false, debris: 3, seed: 303 },
  { name: "low_viability", title: "Low viability (~30%)", width: 840, height: 840, grid_mode: "single_square_1mm", numLive: 16, numDead: 38, clumps: 4, vignette: true, debris: 3, seed: 505 },
  { name: "blank_control", title: "Blank control (0 cells)", width: 840, height: 840, grid_mode: "single_square_1mm", numLive: 0, numDead: 0, clumps: 0, vignette: true, debris: 5, seed: 101 },
  { name: "full_3x3_grid", title: "4× Full 3×3 mm grid", width: 1120, height: 1120, grid_mode: "full_grid_3mm", numLive: 76, numDead: 18, clumps: 5, vignette: false, debris: 3, seed: 808 },
];

export function generateSyntheticSlide(preset) {
  let state = BigInt(preset.seed || 42);
  const nextRand = () => {
    state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    z = z ^ (z >> 31n);
    return Number(z >> 11n) / Math.pow(2, 53);
  };
  const uniform = (lo, hi) => lo + (hi - lo) * nextRand();

  const w = preset.width || 840;
  const h = preset.height || 840;
  const count = w * h;
  const r = new Float32Array(count);
  const g = new Float32Array(count);
  const b = new Float32Array(count);

  const is3x3 = preset.grid_mode === "full_grid_3mm";
  const gridSpan = Math.min(w, h) * (is3x3 ? 0.84 : 0.72);
  const largeSq = is3x3 ? gridSpan / 3 : gridSpan;
  const pxPerUm = largeSq / 1000;
  const ox = (w - gridSpan) * 0.5;
  const oy = (h - gridSpan) * 0.5;

  for (let y = 0; y < h; y++) {
    const ny = y / h - 0.5;
    for (let x = 0; x < w; x++) {
      const nx = x / w - 0.5;
      const illum = Math.max(0.58, Math.min(1.14, 1 + 0.14 * nx - 0.16 * (nx * nx + ny * ny)));
      const i = y * w + x;
      r[i] = 0.83 * illum;
      g[i] = 0.84 * illum;
      b[i] = 0.82 * illum;
    }
  }

  // Ruling lines
  const nMajor = is3x3 ? 3 : 1;
  const subPerMajor = preset.grid_mode === "center_5x5_1mm" ? 5 : 4;
  const subPx = largeSq / subPerMajor;
  for (let k = 0; k <= nMajor * subPerMajor; k++) {
    const isMajor = k % subPerMajor === 0;
    const strength = isMajor ? 0.24 : 0.16;
    const offsets = isMajor && !is3x3 ? [-3, 0, 3] : [0];
    for (const off of offsets) {
      const ly = Math.round(oy + k * subPx + off);
      for (let ky = Math.max(0, ly - 1); ky <= Math.min(h - 1, ly + 1); ky++) {
        for (let x = Math.max(0, Math.floor(ox - 8)); x <= Math.min(w - 1, Math.ceil(ox + gridSpan + 8)); x++) {
          const i = ky * w + x;
          r[i] *= 1 - strength; g[i] *= 1 - strength; b[i] *= 1 - strength;
        }
      }
      const lx = Math.round(ox + k * subPx + off);
      for (let kx = Math.max(0, lx - 1); kx <= Math.min(w - 1, lx + 1); kx++) {
        for (let y = Math.max(0, Math.floor(oy - 8)); y <= Math.min(h - 1, Math.ceil(oy + gridSpan + 8)); y++) {
          const i = y * w + kx;
          r[i] *= 1 - strength; g[i] *= 1 - strength; b[i] *= 1 - strength;
        }
      }
    }
  }

  // Place cells
  const gt = [];
  const minR = (is3x3 ? 7.0 : 6.2) * pxPerUm;
  const maxR = (is3x3 ? 10.5 : 9.4) * pxPerUm;
  const margin = Math.max(14, maxR * 1.6);
  const loX = ox + margin, hiX = ox + gridSpan - margin;
  const loY = oy + margin, hiY = oy + gridSpan - margin;

  const canPlace = (cx, cy, rad) => {
    for (const c of gt) if (Math.hypot(cx - c.x, cy - c.y) < (rad + c.radius_px) * 1.24) return false;
    return true;
  };

  let liveRem = preset.numLive || 0;
  let deadRem = preset.numDead || 0;
  for (let cp = 0; cp < (preset.clumps || 0) && liveRem + deadRem >= 2; cp++) {
    for (let att = 0; att < 60; att++) {
      const r1 = uniform(minR, maxR), r2 = uniform(minR, maxR);
      const x1 = uniform(loX + r1, hiX - r1), y1 = uniform(loY + r1, hiY - r1);
      const ang = uniform(0, Math.PI * 2);
      const dist = (r1 + r2) * uniform(0.95, 1.05);
      const x2 = x1 + dist * Math.cos(ang), y2 = y1 + dist * Math.sin(ang);
      if (x2 < loX || x2 > hiX || y2 < loY || y2 > hiY) continue;
      if (canPlace(x1, y1, r1) && canPlace(x2, y2, r2)) {
        const l1 = liveRem > 0 && (deadRem === 0 || nextRand() < liveRem / (liveRem + deadRem));
        if (l1) liveRem--; else deadRem--;
        const l2 = liveRem > 0 && (deadRem === 0 || nextRand() < liveRem / (liveRem + deadRem));
        if (l2) liveRem--; else deadRem--;
        gt.push({ x: x1, y: y1, radius_px: r1, is_live: l1 });
        gt.push({ x: x2, y: y2, radius_px: r2, is_live: l2 });
        break;
      }
    }
  }

  for (let i = 0; i < liveRem + deadRem; i++) {
    const isLive = i < liveRem;
    const rad = uniform(minR, maxR);
    for (let att = 0; att < 80; att++) {
      const cx = uniform(loX, hiX), cy = uniform(loY, hiY);
      if (canPlace(cx, cy, rad)) {
        gt.push({ x: cx, y: cy, radius_px: rad, is_live: isLive });
        break;
      }
    }
  }

  // Render cells
  for (const c of gt) {
    const pad = Math.ceil(c.radius_px * 1.8);
    const x0 = Math.max(0, Math.floor(c.x) - pad), x1 = Math.min(w - 1, Math.ceil(c.x) + pad);
    const y0 = Math.max(0, Math.floor(c.y) - pad), y1 = Math.min(h - 1, Math.ceil(c.y) + pad);
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const d = Math.hypot(px - c.x, py - c.y) / Math.max(c.radius_px, 1);
        const i = py * w + px;
        if (c.is_live) {
          const bright = Math.exp(-((d / 0.56) ** 2)) * 0.24;
          const dark = Math.exp(-(((d - 0.88) / 0.20) ** 2)) * 0.38;
          const f = Math.max(0.35, Math.min(1.28, 1 + bright - dark));
          r[i] = Math.min(1, r[i] * f);
          g[i] = Math.min(1, g[i] * f);
          b[i] = Math.min(1, b[i] * f);
        } else {
          const interior = Math.max(0, Math.min(1, 1 - Math.pow(Math.min(1.5, d / 1.02), 3)));
          const rim = Math.exp(-(((d - 0.90) / 0.18) ** 2)) * 0.25;
          const st = 0.62;
          r[i] = Math.max(0.04, r[i] * (1 - st * (0.86 * interior + 0.35 * rim)));
          g[i] = Math.max(0.05, g[i] * (1 - st * (0.68 * interior + 0.30 * rim)));
          b[i] = Math.max(0.08, b[i] * (1 - st * (0.28 * interior + 0.20 * rim)));
        }
      }
    }
  }

  // Elongated dust fibers
  for (let d = 0; d < (preset.debris || 0); d++) {
    const fx = uniform(loX, hiX), fy = uniform(loY, hiY);
    const len = uniform(22, 52), ang = uniform(0, Math.PI);
    const steps = Math.ceil(len * 2);
    for (let s = 0; s <= steps; s++) {
      const t = -len * 0.5 + (len * s) / steps;
      const px = Math.max(1, Math.min(w - 2, Math.round(fx + t * Math.cos(ang))));
      const py = Math.max(1, Math.min(h - 2, Math.round(fy + t * Math.sin(ang))));
      for (let ky = py - 1; ky <= py + 1; ky++) {
        for (let kx = px - 1; kx <= px + 1; kx++) {
          const i = ky * w + kx;
          r[i] *= 0.65; g[i] *= 0.65; b[i] *= 0.65;
        }
      }
    }
  }

  const blurS = is3x3 ? 0.5 : 0.65;
  const rb = gaussianBlur(r, w, h, blurS);
  const gb = gaussianBlur(g, w, h, blurS);
  const bb = gaussianBlur(b, w, h, blurS);

  const keptGt = preset.vignette
    ? gt.filter((c) => Math.hypot(c.x / w - 0.5, c.y / h - 0.5) < 0.445)
    : gt;

  const rgba = new Uint8ClampedArray(count * 4);
  for (let y = 0; y < h; y++) {
    const ny = y / h - 0.5;
    for (let x = 0; x < w; x++) {
      const nx = x / w - 0.5;
      const i = y * w + x;
      let rr = rb[i], gg = gb[i], bbb = bb[i];
      if (preset.vignette) {
        const vig = 1 / (1 + Math.exp((Math.hypot(nx, ny) - 0.475) * 55));
        rr = rr * vig + 0.02 * (1 - vig);
        gg = gg * vig + 0.02 * (1 - vig);
        bbb = bbb * vig + 0.02 * (1 - vig);
      }
      const noise = (nextRand() + nextRand() - 1) * 0.015;
      const p = i * 4;
      rgba[p] = Math.max(0, Math.min(255, Math.round((rr + noise) * 255)));
      rgba[p + 1] = Math.max(0, Math.min(255, Math.round((gg + noise) * 255)));
      rgba[p + 2] = Math.max(0, Math.min(255, Math.round((bbb + noise) * 255)));
      rgba[p + 3] = 255;
    }
  }

  return {
    rgba,
    width: w,
    height: h,
    px_per_micron: pxPerUm,
    ground_truth: keptGt,
    meta: {
      name: preset.name,
      title: preset.title,
      gt_count: keptGt.length,
      gt_live: keptGt.filter((c) => c.is_live).length,
      gt_dead: keptGt.filter((c) => !c.is_live).length,
    },
  };
}

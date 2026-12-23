/**
 * CytoCount: Pure JavaScript / Float32Array On-Device Hemocytometer CV Engine
 * Runs 100% client-side inside a Web Worker (or Node.js for benchmarking).
 * Zero external dependencies, deterministic, offline-first.
 */

/**
 * Counting chambers. `depth_mm` sets the counted volume. `ruling_um` is the finest regular ruling used for
 * auto-calibration, with two values when the axes differ. `center_ruling` marks chambers whose center square
 * is ruled every 0.2 and 0.05 mm instead. `double_ruled` marks squares separated by pairs of lines 0.05 mm
 * apart, so that the pattern repeats every 0.25 mm. Countess 3 slides have no ruling: without a manual scale
 * the whole frame is counted at `default_px_per_micron`, which holds at `default_frame_width_px`.
 */
export const CHAMBER_SPECS = {
  neubauer_improved: { label: "Neubauer Improved (0.1 mm)", depth_mm: 0.1, ruling_um: [250], center_ruling: true },
  burker: { label: "Bürker (0.1 mm)", depth_mm: 0.1, ruling_um: [250], double_ruled: true },
  burker_turk: { label: "Bürker-Türk (0.1 mm)", depth_mm: 0.1, ruling_um: [250], center_ruling: true, double_ruled: true },
  fuchs_rosenthal: { label: "Fuchs-Rosenthal (0.2 mm)", depth_mm: 0.2, ruling_um: [250] },
  malassez: { label: "Malassez (0.2 mm)", depth_mm: 0.2, ruling_um: [200, 250] },
  makler: { label: "Makler (0.01 mm)", depth_mm: 0.01, ruling_um: [100] },
  kova: { label: "Kova (0.1 mm)", depth_mm: 0.1, ruling_um: [1000 / 3] },
  countess_3: {
    label: "Countess 3 (0.1 mm)", depth_mm: 0.1, ruling_um: [250],
    default_px_per_micron: 1.1481, default_frame_width_px: 2592, default_grid_mode: "free_fov", default_dilution: 1,
  },
};
const chamberSpec = (type) => CHAMBER_SPECS[type] || CHAMBER_SPECS.neubauer_improved;

/** Cells/mL per cell on 1 mm², by chamber. Kept for existing callers; derived from CHAMBER_SPECS. */
export const CHAMBER_FACTORS = Object.fromEntries(
  Object.entries(CHAMBER_SPECS).map(([key, c]) => [key, { depthMm: c.depth_mm, factorPerMl: 1000 / c.depth_mm, label: c.label }])
);

/** Counting squares per side and their size, by grid mode. free_fov counts the whole frame. */
const GRID_LAYOUTS = {
  single_square_1mm: { n: 1, squareUm: 1000, defaults: [0] },
  full_grid_3mm: { n: 3, squareUm: 1000, defaults: [0, 2, 6, 8] },
  center_5x5_1mm: { n: 5, squareUm: 200, defaults: [0, 4, 12, 20, 24] },
};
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
    ...overrides,
  };
}

/** Working resolution allowed for the 3x3 mm grid, where a cell is only a few pixels wide at the default. */
const FULL_GRID_PROCESSING_DIM = 2048;
/** Below this many working pixels across, cells start to be missed. */
const MIN_CELL_WORK_PX = 7;

const isPositive = (v) => Number.isFinite(v) && v > 0;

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
    if (!isPositive(scale)) warnings.push(`Invalid scale (${params.manual_px_per_micron} px/µm) ignored.`);
    params.manual_px_per_micron = isPositive(scale) ? scale : null;
  }
  const dim = number("max_processing_dim");
  params.max_processing_dim = isPositive(dim) ? Math.max(64, Math.round(dim)) : base.max_processing_dim;
  return { params, warnings };
}

/** Dilution to compute with, and whether the given one was unusable. */
function resolveDilution(value) {
  const dilution = value === null || value === "" ? NaN : Number(value);
  return isPositive(dilution) ? { dilution, invalid: false } : { dilution: 1, invalid: true };
}

/**
 * Settings for one image: `params` plus what follows from the image and the chamber. These are not returned
 * with the result, because they would then carry over to the next photo.
 */
function settingsForImage(params, width) {
  const used = { ...params };
  const chamber = chamberSpec(params.chamber_type);
  if (chamber.default_px_per_micron && !params.manual_px_per_micron) {
    // A Countess slide has no ruling, so there is nothing to detect, straighten or remove.
    used.grid_mode = chamber.default_grid_mode;
    used.manual_px_per_micron = (chamber.default_px_per_micron * width) / chamber.default_frame_width_px;
    used.enable_grid_suppression = false;
    used.auto_deskew = false;
  }
  if (used.grid_mode === "full_grid_3mm" && params.max_processing_dim >= defaultParams().max_processing_dim) {
    used.max_processing_dim = Math.max(params.max_processing_dim, FULL_GRID_PROCESSING_DIM);
  }
  return used;
}

// ---------- Fast Math & Array Primitives ----------

function medianFloat(arr) {
  const n = arr.length;
  if (n === 0) return 0;
  const s = Float32Array.from(arr).sort();
  return (n & 1) ? s[n >> 1] : 0.5 * (s[(n >> 1) - 1] + s[n >> 1]);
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
    for (let k = 1; k <= radius; k++) {
      const above = Math.max(0, y - k) * w, below = Math.min(h - 1, y + k) * w, weight = kernel[radius + k];
      for (let x = 0; x < w; x++) sums[x] += (tmp[above + x] + tmp[below + x]) * weight;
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

function preprocessRGBA(rgba, origW, origH, maxDim) {
  const longSide = Math.max(origW, origH);
  let scale = 1.0;
  let w = origW, h = origH;
  if (longSide > maxDim) {
    scale = maxDim / longSide;
    w = Math.max(1, Math.round(origW * scale));
    h = Math.max(1, Math.round(origH * scale));
  }

  const origCount = origW * origH;
  const r0 = new Float32Array(origCount);
  const g0 = new Float32Array(origCount);
  const b0 = new Float32Array(origCount);
  const inv255 = 1 / 255;
  for (let i = 0; i < origCount; i++) {
    const p = i * 4;
    r0[i] = rgba[p] * inv255;
    g0[i] = rgba[p + 1] * inv255;
    b0[i] = rgba[p + 2] * inv255;
  }

  const r = scale < 1 ? resizeBilinear(r0, origW, origH, w, h) : r0;
  const g = scale < 1 ? resizeBilinear(g0, origW, origH, w, h) : g0;
  const b = scale < 1 ? resizeBilinear(b0, origW, origH, w, h) : b0;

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

  // Focus & glare QC
  const focusScore = computeFocusScore(flatLuma, fovMask, w, h);
  let glareCount = 0;
  for (let i = 0; i < count; i++) {
    if (fovMask[i] && luma[i] >= 0.98) glareCount++;
  }
  const glareRatio = fovOn > 0 ? Math.round((glareCount / fovOn) * 10000) / 10000 : 0;

  return {
    w, h, origW, origH, scale,
    luma, flatR, flatG, flatB, flatLuma, illum,
    fovMask, vignetteDetected, fovCircle, fovCoverage,
    focusScore, glareRatio, uniformity, isGrayscale,
  };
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
  if (centerMed < 0.12 || cornerMed > centerMed * 0.52) {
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
  const circle = fitEyepieceCircle(raw, sw, sh, luma, w, h);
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

function computeFocusScore(flatLuma, fovMask, w, h) {
  if (w < 5 || h < 5) return 0;
  const inner = erodeMask(fovMask, w, h, 3);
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
  const pairs = !!chamber.double_ruled && !isCenter;
  const manualScale = params.manual_px_per_micron > 0 ? params.manual_px_per_micron : 0;

  const tilt = { rotation_deg: 0, rotation_cx: ((w - 1) / 2) * invScale, rotation_cy: ((h - 1) / 2) * invScale };
  let view = prep.fovMask;
  let darkDev = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    darkDev[i] = view[i] ? Math.max(0, Math.min(1, 1 - flatLuma[i])) : 0;
  }
  // The dark rim of an eyepiece looks like a line wherever it runs along an axis, so lines are searched for
  // a little further in.
  const c = prep.fovCircle;
  if (c) {
    const rSq = (0.97 * c.r) ** 2;
    view = view.map((v, i) => (v && (i % w - c.cx) ** 2 + (Math.floor(i / w) - c.cy) ** 2 <= rSq ? 1 : 0));
  }

  const minSep = (n) => (pairs ? Math.max(4, Math.floor(n / 160)) : Math.max(6, Math.floor(n / 45)));
  const findLines = (dark, mask) => ({
    dark, mask, h: findAxisLines(dark, mask, w, h, true, minSep(h)), v: findAxisLines(dark, mask, w, h, false, minSep(w)),
  });
  let found = null;
  // A free field with a known scale and no ruling to remove needs no deskewing.
  if (params.auto_deskew !== false && !(params.grid_mode === "free_fov" && manualScale && !params.enable_grid_suppression)) {
    const deg = estimateTilt(darkDev, view, w, h);
    if (deg) {
      const turned = findLines(rotateToGrid(darkDev, w, h, deg), rotateToGrid(view, w, h, deg));
      if (turned.h.lines.length >= 2 && turned.v.lines.length >= 2) {
        found = turned;
        tilt.rotation_deg = deg;
      }
    }
  }
  if (!found) found = findLines(darkDev, view);
  ({ dark: darkDev, mask: view } = found);
  const { lines: hLines, strength: hStrength } = found.h;
  const { lines: vLines, strength: vStrength } = found.v;

  const rows = ruledRows(darkDev, hLines, w, h, true), cols = ruledRows(darkDev, vLines, w, h, false);
  const gridMask = rulingMask(rows, cols, prep.fovMask, w, h, tilt.rotation_deg);

  // Rulings every 0.05 mm can be under 3.5% of the frame when 1 mm fills it.
  const minSpacing = isFull ? 0.035 : 0.022;
  const spacingOf = (lines, dim) => (pairs ? repeatPeriod(lines, dim * minSpacing, dim * 0.92) : null) ?? estimateSpacing(lines, dim, minSpacing);
  const spH = spacingOf(hLines, h);
  const spV = spacingOf(vLines, w);
  const spacings = [spH, spV].filter((v) => v !== null);
  let subSpacingWork = spacings.length ? spacings.reduce((a, b) => a + b, 0) / spacings.length : null;

  // Distance between rulings along x and y, in µm.
  const rulings = chamber.ruling_um;
  let pitchX = Math.max(...rulings), pitchY = Math.min(...rulings);
  if (spV !== null && spH !== null && spV < spH) [pitchX, pitchY] = [pitchY, pitchX]; // Malassez the other way round
  let foundUm = null; // distance between the lines found, where that differs from the pitch above

  let autoDetected = false;
  let confidence = 0;
  let pxPerUmOrig = 0;

  if (manualScale) {
    pxPerUmOrig = manualScale;
  } else if (subSpacingWork !== null && hLines.length >= 2 && vLines.length >= 2) {
    const minDim = Math.min(w, h);
    let largeSqWork;
    if (rulings.length > 1 || rulings[0] !== 250) {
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
        largeSqWork = (ratio >= 0.05 && ratio <= 0.14) ? subSpacingWork * 4 : subSpacingWork;
      } else if (isCenter) {
        // Normally the 0.2 mm squares. Tighter lines are the 0.05 mm rulings inside them, or every second
        // one: take the largest 1 mm span that real lines confirm. Wider ones are the outer border alone.
        if (ratio < 0.08) {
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
          if (perMm) pitchX = pitchY = 1000 / perMm;
        }
      }
      if (pitchX === pitchY) foundUm = (1000 * subSpacingWork) / largeSqWork;
    }
    pxPerUmOrig = (largeSqWork * invScale) / 1000;
    autoDetected = true;
    confidence = Math.max(0, Math.min(1, 0.5 * (hStrength + vStrength)));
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
  const place = { ...tilt, fov_circle: null };
  if (c) place.fov_circle = { cx: r2(c.cx * invScale), cy: r2(c.cy * invScale), r: r2(c.r * invScale) };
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

  const inpaintedLuma = params.enable_grid_suppression && gridMask.includes(1)
    ? removeRulings(prep, gridMask, rows, cols, tilt.rotation_deg, params.max_cell_diameter_um * 0.5 * pxPerUmOrig * scale)
    : new Float32Array(flatLuma);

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
      confidence: Math.round(confidence * 1000) / 1000,
      h_line_positions: hLines.map((y) => Math.round(y * invScale * 10) / 10),
      v_line_positions: vLines.map((x) => Math.round(x * invScale * 10) / 10),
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

/** Flags every row (or column) covered by a ruling, including the close companions of a triple line. */
function ruledRows(darkDev, lines, w, h, horizontal) {
  const n = horizontal ? h : w, len = horizontal ? w : h;
  const flags = new Uint8Array(n);
  const lineHW = Math.max(1, Math.round(Math.min(w, h) / 420));
  const tripleSearch = Math.max(4, Math.round(Math.min(w, h) / 140));
  for (const line of lines) {
    const lo = Math.max(0, line - tripleSearch), hi = Math.min(n - 1, line + tripleSearch);
    const prof = new Float32Array(hi - lo + 1);
    for (let p = lo; p <= hi; p++) {
      let s = 0;
      for (let k = 0; k < len; k++) s += horizontal ? darkDev[p * w + k] : darkDev[k * w + p];
      prof[p - lo] = s / len;
    }
    const peak = prof[line - lo];
    for (let p = lo; p <= hi; p++) {
      if (Math.abs(p - line) <= lineHW || prof[p - lo] >= peak * 0.42) flags.fill(1, Math.max(0, p - 1), Math.min(n, p + 2));
    }
  }
  return flags;
}

/** Image pixels on a flagged row or column of the grid. */
function rulingMask(rows, cols, fovMask, w, h, deg) {
  const mask = new Uint8Array(w * h);
  const cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180), cx = (w - 1) / 2, cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!fovMask[i]) continue;
      const gx = deg ? Math.round(cx + cos * (x - cx) - sin * (y - cy)) : x;
      const gy = deg ? Math.round(cy + sin * (x - cx) + cos * (y - cy)) : y;
      // Turned a few degrees, a corner of the image can fall outside the arrays.
      if (rows[gy] || cols[gx]) mask[i] = 1;
    }
  }
  return mask;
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

function findAxisLines(darkDev, fovMask, w, h, horizontal, minSep) {
  const n = horizontal ? h : w;
  const m = horizontal ? w : h;
  const minSpan = Math.max(32, m * 0.28);

  const bg = gaussianBlur(darkDev, w, h, 4.0);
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
 * Luma without the ruling lines. A line dims whatever it crosses by a constant factor, so dividing by that
 * factor brings back a cell lying across it. Pixels that then look like background, with background around
 * them, are filled from their surroundings instead, which leaves no trace of the line itself.
 */
function removeRulings({ flatLuma, fovMask, w, h }, gridMask, rows, cols, deg, maxR) {
  const count = w * h;
  const valid = new Float32Array(count);
  const masked = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    if (!gridMask[i]) {
      valid[i] = 1;
      masked[i] = flatLuma[i];
    }
  }
  const num = gaussianBlur(masked, w, h, 3.5);
  const den = gaussianBlur(valid, w, h, 3.5);

  // Outside the eyepiece view the luma means nothing; zeros are skipped by lineDimming.
  const seen = flatLuma.map((v, i) => (fovMask[i] ? v : 0));
  const straight = deg ? rotateToGrid(seen, w, h, deg) : seen;
  const rowDim = lineDimming(straight, rows, w, h, true, maxR);
  const colDim = lineDimming(straight, cols, w, h, false, maxR);
  const cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180), cx = (w - 1) / 2, cy = (h - 1) / 2;
  const out = new Float32Array(flatLuma);
  for (let i = 0; i < count; i++) {
    if (!gridMask[i]) continue;
    const x = i % w, y = Math.floor(i / w);
    const gx = deg ? cx + cos * (x - cx) - sin * (y - cy) : x;
    const gy = deg ? cy + sin * (x - cx) + cos * (y - cy) : y;
    const restored = flatLuma[i] / (dimmingAt(rowDim, gy, gx) * dimmingAt(colDim, gx, gy)); // NaN near a line's end
    const around = num[i] / Math.max(1e-4, den[i]);
    if (restored < 0.86 || restored > 1.1 || (restored > 0 && Math.abs(around - 1) > 0.04)) out[i] = Math.min(2, restored);
    else if (flatLuma[i] < 0.96) out[i] = Math.max(flatLuma[i], around);
  }
  return out;
}

/** Length of line (working px) looked at on either side of a point to measure its dimming. */
const rulingReach = (maxR) => Math.max(16, Math.min(80, Math.ceil(3 * maxR)));

/**
 * How much each flagged row (or column) of the straightened luma is dimmed along its length, from medians
 * over a few cell widths before and after each point, so that a cell on the line does not show in it. NaN
 * where the two sides disagree or one is out of view: the line may end there, and dividing by it would then
 * leave a bright spot.
 */
function lineDimming(luma, flags, w, h, horizontal, maxR) {
  const len = horizontal ? w : h;
  const reach = rulingReach(maxR);
  const hop = Math.max(4, reach >> 2);
  return Array.from(flags, (flag, p) => {
    if (!flag) return null;
    const side = (from, to) => {
      const vals = [];
      for (let k = Math.max(0, from); k <= Math.min(len - 1, to); k++) {
        const v = horizontal ? luma[p * w + k] : luma[k * w + p];
        if (v > 0) vals.push(v);
      }
      return vals.length >= 3 ? medianFloat(vals) : NaN;
    };
    const knots = [];
    for (let k = 0; k < len + hop; k += hop) {
      const a = side(k - reach, k), b = side(k, k + reach);
      if (a >= 0.985 && b >= 0.985) knots.push(1);
      else knots.push(Math.abs(a - b) <= 0.06 ? Math.max(0.4, (a + b) / 2) : NaN);
    }
    return { hop, knots };
  });
}

function dimmingAt(lines, pos, along) {
  const value = (p) => {
    const line = lines[p];
    if (!line) return 1;
    const k = Math.max(0, Math.min(line.knots.length - 1.001, along / line.hop)), k0 = Math.floor(k);
    return line.knots[k0] + (line.knots[k0 + 1] - line.knots[k0]) * (k - k0);
  };
  const p0 = Math.floor(pos), f = pos - p0;
  return f < 1e-6 ? value(p0) : value(p0) * (1 - f) + value(p0 + 1) * f;
}

// ---------- Stage 3: Multi-Scale LoG + Watershed Clump Splitting + Viability ----------

/** Stain thresholds that decide what is a cell. The user's own settings only decide its live or dead label. */
const STAIN_DEFAULTS = defaultParams();
/** Stained hits on a live cell's rim that are paler than this b* are color fringes of the lens. */
const FRINGE_LAB_B = -12;

function detectCells(prep, grid, params, returnDebug) {
  const { w, h, flatR, flatG, flatB, fovMask, scale } = prep;
  const luma = grid.inpaintedLuma;
  const count = w * h;
  const pxPerUmWork = grid.calibration.px_per_micron * scale;

  const minR = Math.max(1.5, params.min_cell_diameter_um * 0.5 * pxPerUmWork);
  const maxR = Math.min(Math.min(w, h) * 0.12, Math.max(minR + 2.2, params.max_cell_diameter_um * 0.5 * pxPerUmWork));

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
    const bExc = Math.max(0, Math.min(1, flatB[i] - flatR[i] - 2 * blueNoise));
    blueExcess[i] = bExc;
    const dark = Math.max(0, Math.min(1, 1 - luma[i]));
    const blueSig = Math.min(1, bExc * 2.5);
    darkCombined[i] = Math.max(dark, blueSig * 0.9);
    if (fovMask[i] && i % sampling === 0) fovLumaSamples.push(luma[i]);
  }
  if (fovLumaSamples.length < 64) return { cells: [], debugLayers: {}, warnings: [] };

  const bgMed = medianFloat(fovLumaSamples);
  const bgMad = medianFloat(fovLumaSamples.map((v) => Math.abs(v - bgMed))) * 1.4826;
  const noiseSigma = Math.max(0.012, bgMad);

  // Multi-scale LoG sigmas
  const minSigma = Math.max(0.85, (minR * 0.65) / Math.SQRT2);
  const maxSigma = Math.min(14.0, Math.max(minSigma + 0.6, (maxR * 0.80) / Math.SQRT2));
  const numScales = Math.max(4, Math.min(6, Math.round(Math.log2(maxSigma / minSigma) * 2.4) + 2));
  const sigmas = [];
  for (let k = 0; k < numScales; k++) {
    const t = numScales > 1 ? k / (numScales - 1) : 0;
    sigmas.push(minSigma * Math.pow(maxSigma / minSigma, t));
  }

  const liveMax = new Float32Array(count);
  const liveBestS = new Float32Array(count).fill(sigmas[0]);
  const darkMax = new Float32Array(count);
  const darkBestS = new Float32Array(count).fill(sigmas[0]);

  for (const sf of sigmas) {
    const logLive = negativeScaleNormalizedLoG(luma, w, h, sf);
    const logDark = negativeScaleNormalizedLoG(darkCombined, w, h, sf);
    for (let i = 0; i < count; i++) {
      if (logLive[i] > liveMax[i]) { liveMax[i] = logLive[i]; liveBestS[i] = sf; }
      if (logDark[i] > darkMax[i]) { darkMax[i] = logDark[i]; darkBestS[i] = sf; }
    }
  }

  const borderMargin = Math.max(2, Math.round(minR * 0.6));
  const innerFOV = erodeMask(fovMask, w, h, borderMargin);
  let hasInner = false;
  for (let i = 0; i < count; i++) if (innerFOV[i]) { hasInner = true; break; }
  const useFOV = hasInner ? innerFOV : fovMask;
  for (let i = 0; i < count; i++) {
    if (!useFOV[i]) { liveMax[i] = 0; darkMax[i] = 0; }
  }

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

  const context = { luma, darkCombined, blueNoise, prep, grid, params, maxR, sensScale, noiseSigma, liveThresh, invScale };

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

  // The gap between two dark halos looks like a small bright cell. Going from strongest to weakest, drop
  // hits inside a stronger cell, and nearby hits with under 30% of its contrast. The distances and the
  // ratio match the Python engine (GHOST_* in detector.py).
  liveCands.sort((a, b) => b.strength - a.strength);
  const minOuter = (0.85 * params.min_cell_diameter_um * pxPerUmWork) / (2 * OUTER_TO_CELL);
  for (const { x, y, r, cell, outer, strength } of liveCands) {
    if (outer < minOuter) continue;
    const contrast = cell.core_contrast;
    const isGhost = liveWorkCircles.some((k) => {
      const d = Math.hypot(k.x - x, k.y - y);
      return d < 0.7 * k.outer || (d < 2 * k.outer && contrast < 0.3 * k.contrast);
    });
    if (isGhost) continue;
    // radius_px stays the bright core, which signal measurement relies on.
    cell.outer_radius_px = Math.round(outer * invScale * 100) / 100;
    cell.diameter_um = Math.round(((2 * outer * OUTER_TO_CELL) / pxPerUmWork) * 100) / 100;
    validatedLive.push(cell);
    liveWorkCircles.push({ x, y, r, outer, contrast, strength, isLive: cell.is_live });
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

  const tooLarge = removeLargeBlobs(darkFgClean, prep, 40 * Math.PI * maxR * maxR);

  const darkCands = params.split_clumps
    ? detectDarkWithWatershed(darkFgClean, darkMax, darkBestS, blueExcess, w, h, minR, maxR, darkPeakR, darkThresh, params)
    : detectDarkSimple(darkFgClean, darkMax, darkBestS, w, h, darkPeakR, darkThresh);

  const validatedDark = [];
  for (const cand of darkCands) {
    if (cand.r < minR * 0.65 || cand.r > maxR * 1.25) continue;
    const cell = validateCandidate(
      cand, context, liveWorkCircles
    );
    if (!cell) continue;
    const isArtifact = liveWorkCircles.some((k) => {
      const d = Math.hypot(cand.x - k.x, cand.y - k.y);
      if (!k.isLive) return d < 0.7 * k.outer; // the same stained cell, already found by its bright center
      return d < k.outer && cell.lab_b > FRINGE_LAB_B && k.strength > Math.abs(cell.core_contrast);
    });
    if (!isArtifact) validatedDark.push(cell);
  }

  const found = [...validatedLive, ...validatedDark].filter((c) => !tooLarge.count || !tooLarge.covers(c.x * scale, c.y * scale, Math.max(3, (c.outer_radius_px ?? c.radius_px) * scale)));
  const kept = nmsCircles(found, params.nms_iou_threshold);
  kept.sort((a, b) => {
    const ra = Math.round(a.y / 20), rb = Math.round(b.y / 20);
    return ra === rb ? a.x - b.x : ra - rb;
  });
  kept.forEach((c, i) => { c.id = i + 1; });

  const warnings = [];
  if (tooLarge.count) {
    warnings.push(`Ignored ${tooLarge.count} dark area${tooLarge.count === 1 ? "" : "s"} far larger than a cell (dye precipitate, debris or a dense clump). Cells there are not counted; check the photo.`);
  }
  // A typical cell lies between the size limits; the geometric mean of the default ones is 14 µm.
  const typicalPx = Math.sqrt(params.min_cell_diameter_um * params.max_cell_diameter_um) * pxPerUmWork;
  if (typicalPx < MIN_CELL_WORK_PX) {
    warnings.push(`Cells are only about ${typicalPx.toFixed(1)} px wide. Small ones may be missed, live ones first, so viability may read low. Use a higher magnification or a sharper, larger photo.`);
  }

  const debugLayers = {};
  if (returnDebug) {
    const toU8 = (arr, gain) => {
      const out = new Uint8ClampedArray(count);
      for (let i = 0; i < count; i++) out[i] = Math.max(0, Math.min(255, Math.round(arr[i] * gain)));
      return { width: w, height: h, gray: out };
    };
    const blueVis = new Float32Array(count);
    for (let i = 0; i < count; i++) blueVis[i] = Math.min(1, blueExcess[i] * 2.5);
    debugLayers.illumination = toU8(prep.illum, 255);
    debugLayers.flat_luma = toU8(prep.flatLuma, 180);
    debugLayers.grid_mask = toU8(grid.gridMask, 255);
    debugLayers.blue_map = toU8(blueVis, 255);
  }

  return { cells: kept, debugLayers, warnings };
}

/** Connected areas (4 neighbors) of the pixels where `mask` equals `value`, as lists of pixel indices. */
function connectedAreas(mask, w, value) {
  const seen = new Uint8Array(mask.length);
  const areas = [];
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== value || seen[i]) continue;
    const pts = [i];
    seen[i] = 1;
    const visit = (q) => { if (mask[q] === value && !seen[q]) { seen[q] = 1; pts.push(q); } };
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k], x = p % w;
      if (x > 0) visit(p - 1);
      if (x + 1 < w) visit(p + 1);
      if (p >= w) visit(p - w);
      if (p + w < mask.length) visit(p + w);
    }
    areas.push(pts);
  }
  return areas;
}

/**
 * Clears connected dark areas larger than `maxArea` from `mask`, which would otherwise be cut into hundreds
 * of cells. Returns how many there were, and a test for whether a circle lies mostly on one.
 */
function removeLargeBlobs(mask, { w, h, luma, fovMask }, maxArea) {
  // Flat-fielding evens out the middle of a wide blob and leaves only its rim dark. Parts closed in by dark
  // pixels are therefore judged on the brightness of the photo itself before anything is measured.
  const typical = medianFloat(luma.filter((_, i) => fovMask[i] && !mask[i] && i % 3 === 0));
  const filled = mask.slice();
  for (const pts of connectedAreas(mask, w, 0)) {
    let sum = 0, n = 0;
    for (const p of pts) if (fovMask[p]) { sum += luma[p]; n++; }
    if (n && sum / n < 0.7 * typical) for (const p of pts) filled[p] = 1;
  }
  const large = new Uint8Array(w * h);
  let count = 0;
  for (const pts of connectedAreas(filled, w, 1)) {
    if (pts.length <= maxArea) continue;
    count++;
    for (const p of pts) { large[p] = 1; mask[p] = 0; }
  }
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
  return { count, covers };
}

/** Mean Trypan Blue color inside a circle (working px), on the flat-fielded image with its ruling lines. */
function stainWithin({ w, h, flatR, flatG, flatB }, cx, cy, r) {
  let n = 0, excess = 0, sat = 0, val = 0, labL = 0, labA = 0, labB = 0;
  const hues = [];
  const unit = (v) => Math.min(1, Math.max(0, v * 0.8));
  for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, Math.floor(cy + r)); y++) {
    for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, Math.floor(cx + r)); x++) {
      if (Math.hypot(x - cx, y - cy) > r) continue;
      const i = y * w + x, rgb = [unit(flatR[i]), unit(flatG[i]), unit(flatB[i])];
      const [hh, ss, vv] = rgbToHsv(...rgb), [ll, aa, bb] = rgbToLab(...rgb);
      n++;
      excess += flatB[i] - flatR[i];
      hues.push(hh);
      sat += ss; val += vv; labL += ll; labA += aa; labB += bb;
    }
  }
  const k = Math.max(n, 1);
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
const RAYS = Array.from({ length: 16 }, (_, k) => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)]);

/**
 * Outer edge of a bright-core cell, in working pixels: where the angular-median profile has recovered
 * to a quarter of the depth of its first dark ring, at most 1.8 times the ring radius.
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
  let edge = ring;
  while (edge < n - 1 && profile[edge] < 0.25 * profile[ring]) edge++;
  const core = (profile[0] + profile[1] + profile[2]) / 3;
  // Inside a clump the profile can run on into the neighbors, which would then be taken for ghosts.
  return { outer: 0.5 * Math.min(edge, 1.8 * ring), strength: Math.abs(core) - profile[ring] };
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

    const { circ: ccCirc, aspect: ccAspect } = shapeMetrics(pts, w);
    let blueSum = 0;
    for (const p of pts) blueSum += blueExcess[p];
    if (blueSum / pts.length < STAIN_DEFAULTS.blue_excess_threshold * 0.7 && ccAspect > 2.35 && ccCirc < 0.45) continue;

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
  if (n <= 3) return { circ: 0, aspect: 99 };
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
  return { circ, aspect: Math.sqrt(lam1 / lam2) };
}

function validateCandidate(cand, { luma, darkCombined, blueNoise, prep, grid, params, maxR, sensScale, noiseSigma, liveThresh, invScale }, liveWorkCircles) {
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
  const ringLo = Math.max(1.0, rW * 0.72), ringHi = Math.max(2.6, rW * 1.35);
  const bgLo = Math.max(2.2, rW * 1.35), bgHi = Math.max(4.2, rW * 1.85);

  let coreLumaSum = 0, coreCount = 0, coreMaxLuma = -1, coreDarkSum = 0;

  let ringLumaSum = 0, ringCount = 0;
  const bgLumas = [], bgDarks = [];
  const ringSectorMin = new Float64Array(8).fill(99);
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
      if (dist >= ringLo && dist <= ringHi) {
        ringCount++;
        ringLumaSum += lv;
        const sec = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) & 7;
        if (lv < ringSectorMin[sec]) ringSectorMin[sec] = lv;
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
  const isBlueInt = !cand.isBright && signal > 0.18 && color.excess > Math.max(0.08, 3 * blueNoise);
  const stained = (isDarkInt || isBlueInt) && isStained(color, STAIN_DEFAULTS);
  const isDead = (isDarkInt || stained) && isStained(color, params);

  if (cand.isBright && !stained) {
    if (coreContrast < Math.max(0.032 * sensScale, noiseSigma * 1.6)) return null;
    // What little is left of a removed ruling line is small and faint, but stronger near the rim of an
    // eyepiece, where a line is seen on one side only and its dimming is less certain.
    const onLine = grid.gridMask[Math.max(0, Math.min(h - 1, Math.round(cy))) * w + Math.max(0, Math.min(w - 1, Math.round(cx)))];
    const rim = prep.fovCircle;
    const nearRim = rim ? rim.r - Math.hypot(cx - rim.cx, cy - rim.cy) < rulingReach(maxR) : prep.vignetteDetected;
    if (onLine && rW < 3.0 && coreContrast < (nearRim ? 0.24 : 0.16)) return null;
    const secThresh = coreLuma - Math.max(0.065 * sensScale, noiseSigma * 2.3);
    let darkSec = 0;
    for (let s = 0; s < 8; s++) if (ringSectorMin[s] < secThresh) darkSec++;
    if (darkSec < 6) return null;
  } else {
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
  };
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

/** Exact two-sided 95% Poisson upper limit, in cells, when none are counted: -ln(0.025). */
const ZERO_COUNT_UPPER_95 = 3.6889;

/**
 * Counts, concentration and its uncertainty. `live_count`, `dead_count` and `total_count` are every cell
 * found; the `included_*` counts and all derived numbers come from the counted squares and nothing else.
 * Also refreshes `cal.square_coverages`, so that they follow a grid that was dragged.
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
  const customDepth = Number(params.custom_depth_mm);
  const hasCustomDepth = Number.isFinite(customDepth) && customDepth > 0;
  const depthMm = hasCustomDepth ? customDepth : chamber.depth_mm;
  const { dilution, invalid: invalidDilution } = resolveDilution(params.dilution_factor);
  // 1 mm² x depth in mm = µL; 1000 µL = 1 mL.
  const perMlPerCell = (1000 / (countedAreaMm2 * depthMm)) * dilution;
  const conc = includedTotal * perMlPerCell;
  const viability = includedTotal > 0 ? (100 * includedLive) / includedTotal : 0;

  let cvPct = 0, ciLow = 0, ciHigh = ZERO_COUNT_UPPER_95 * perMlPerCell;
  if (includedTotal > 0) {
    const rootN = Math.sqrt(includedTotal);
    cvPct = 100 / rootN;
    ciLow = Math.max(0, conc - (1.96 * conc) / rootN);
    ciHigh = conc + (1.96 * conc) / rootN;
  }

  const clippedSquares = coverages.filter((_, i) => isClipped(i)).length;
  const countedClipped = selectedIndices.filter(isClipped).length;
  const warnings = [];
  if (invalidDilution) warnings.push(`Invalid dilution factor (${params.dilution_factor}); using 1.`);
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
  let densityStatus = "optimal";
  const isPerMm2 = isPartial || !isCenter5x5;
  const unit = isPartial ? "mm²" : "sq";
  // The 5x5 squares suit small, dense cells: a standard 1:200 red cell count gives about 100 in each.
  const [lowMean, highMean, ideal] = isPerMm2 ? [20, 200, "25–150"] : [5, 150, "10–120"];
  if (meanPerSq === 0) densityStatus = "low";
  else if (meanPerSq < lowMean) {
    densityStatus = "low";
    warnings.push(`Low density (${meanPerSq.toFixed(1)}/${unit}; ideal ${ideal}).`);
  } else if (meanPerSq > highMean) {
    densityStatus = "high";
    warnings.push(`High density (${meanPerSq.toFixed(1)}/${unit}; consider diluting).`);
  }
  if (outlierSet.size) warnings.push("Uneven counts across squares; gently resuspend.");

  return {
    live_count: totalLive,
    dead_count: totalDead,
    total_count: totalLive + totalDead,
    included_live: includedLive,
    included_dead: includedDead,
    included_total: includedTotal,
    viability_percent: Math.round(viability * 100) / 100,
    // Live and dead cannot be told apart without color. The flag lives on the calibration so that
    // recounting after an edit keeps it.
    viability_available: !cal.is_grayscale,
    // Mean per counted square: 1 mm², or 0.04 mm² in center_5x5_1mm mode. Partial grids report it per mm².
    mean_per_large_square: Math.round(meanPerSq * 100) / 100,
    concentration_per_ml: Math.round(conc * 10) / 10,
    poisson_cv_percent: Math.round(cvPct * 100) / 100,
    concentration_ci95_low: Math.round(ciLow * 10) / 10,
    concentration_ci95_high: Math.round(ciHigh * 10) / 10,
    squares_counted: squaresCounted,
    counted_area_mm2: Math.round(countedAreaMm2 * 10000) / 10000,
    is_partial_grid: isPartial,
    clipped_squares: clippedSquares,
    dilution_factor: dilution,
    chamber_type: params.chamber_type,
    chamber_depth_mm: depthMm,
    custom_depth_mm: hasCustomDepth ? customDepth : null,
    grid_mode: cal.grid_mode,
    per_square,
    density_status: densityStatus,
    warnings,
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
  const effConc = concentration_per_ml * (use_live_only ? viability_percent / 100 : 1);
  const mult = 1 + Math.max(0, overage_percent) / 100;
  const totalCells = target_cells_per_well * Math.max(1, num_wells) * mult;
  const totalVol = volume_per_well_ml * Math.max(1, num_wells) * mult;

  if (effConc <= 0) {
    return {
      total_cells_needed: Math.round(totalCells),
      total_final_volume_ml: Math.round(totalVol * 1000) / 1000,
      cell_suspension_ml: 0,
      fresh_media_ml: Math.round(totalVol * 1000) / 1000,
      feasible: false,
      guidance: "Concentration is 0 cells/mL.",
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

export function analyzeRGBA(rgba, width, height, userParams = {}, returnDebug = true) {
  const tStart = performance.now();
  const { params, warnings: paramWarnings } = sanitizeParams(defaultParams(userParams));
  const used = settingsForImage(params, width);

  const t0 = performance.now();
  const prep = preprocessRGBA(rgba, width, height, used.max_processing_dim);
  const tPre = performance.now() - t0;

  const t1 = performance.now();
  const grid = analyzeGrid(prep, used);
  // The scale comes from the chamber, not from the user or a ruling.
  if (used.manual_px_per_micron !== params.manual_px_per_micron) grid.calibration.known_scale = true;
  const tGrid = performance.now() - t1;

  const t2 = performance.now();
  const { cells, debugLayers, warnings: detectionWarnings } = detectCells(prep, grid, used, returnDebug);
  const tDet = performance.now() - t2;
  // A few blue cells on a neutral background barely move the percentile, but they do prove color.
  grid.calibration.is_grayscale = prep.isGrayscale && cells.every((c) => c.is_live);

  const t3 = performance.now();
  const summary = summarizeCounts(cells, grid.calibration, params, width, height);
  params.dilution_factor = summary.dilution_factor;
  const warnings = [...paramWarnings, ...summary.warnings, ...detectionWarnings];
  let qcStatus = "pass";
  if (prep.focusScore < params.min_focus_score) {
    warnings.push(`Soft focus (${prep.focusScore.toFixed(0)}).`);
    qcStatus = "warn";
  }
  if (prep.glareRatio > params.max_glare_ratio) {
    warnings.push(`High glare (${(prep.glareRatio * 100).toFixed(1)}%).`);
    qcStatus = "warn";
  }
  if (prep.uniformity < 0.65) {
    warnings.push(`Uneven lighting (${Math.round(prep.uniformity * 100)}%); corrected.`);
    if (qcStatus === "pass") qcStatus = "warn";
  }
  if (prep.focusScore < params.min_focus_score * 0.35) qcStatus = "fail";
  if (grid.calibration.scale_estimated) {
    // Concentration goes with the square of the scale, so a guessed one must not pass.
    const isFree = grid.calibration.grid_mode === "free_fov";
    warnings.unshift(isFree
      ? "Scale unknown: no grid lines found and no scale set. The concentration is a guess; set the scale."
      : "Grid not found: the scale and the counted squares are guesses, and so is the concentration. Align the grid by hand, set the scale, or retake the photo.");
    qcStatus = isFree && qcStatus !== "fail" ? "warn" : "fail";
  }

  const quality = {
    focus_score: prep.focusScore,
    glare_ratio: prep.glareRatio,
    illumination_uniformity: Math.round(prep.uniformity * 1000) / 1000,
    eyepiece_vignette_detected: prep.vignetteDetected,
    fov_coverage_ratio: Math.round(prep.fovCoverage * 1000) / 1000,
    warnings,
    qc_status: qcStatus,
  };
  const tCount = performance.now() - t3;

  return {
    image_width: width,
    image_height: height,
    cells,
    calibration: grid.calibration,
    quality,
    summary,
    params,
    timings_ms: {
      preprocess: Math.round(tPre * 10) / 10,
      grid_detection: Math.round(tGrid * 10) / 10,
      cell_detection: Math.round(tDet * 10) / 10,
      counting: Math.round(tCount * 10) / 10,
      total: Math.round((performance.now() - tStart) * 10) / 10,
    },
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

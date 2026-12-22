/**
 * CytoCount — Pure JavaScript / Float32Array On-Device Hemocytometer CV Engine
 * Runs 100% client-side inside a Web Worker (or Node.js for benchmarking).
 * Zero external dependencies, deterministic, offline-first.
 */

/**
 * Counting chambers. `depth_mm` sets the counted volume. The countess_3 `default_*` fields are
 * suggestions for callers and are never applied here: 1.1481 px/µm holds for the full 2592 px frame,
 * so a resized frame needs it scaled by the same ratio.
 */
export const CHAMBER_SPECS = {
  neubauer_improved: { label: "Neubauer Improved (0.1 mm)", depth_mm: 0.1 },
  burker: { label: "Bürker (0.1 mm)", depth_mm: 0.1 },
  burker_turk: { label: "Bürker-Türk (0.1 mm)", depth_mm: 0.1 },
  fuchs_rosenthal: { label: "Fuchs-Rosenthal (0.2 mm)", depth_mm: 0.2 },
  malassez: { label: "Malassez (0.2 mm)", depth_mm: 0.2 },
  makler: { label: "Makler (0.01 mm)", depth_mm: 0.01 },
  kova: { label: "Kova (0.1 mm)", depth_mm: 0.1 },
  countess_3: {
    label: "Countess 3 (0.1 mm)", depth_mm: 0.1,
    default_px_per_micron: 1.1481, default_grid_mode: "free_fov", default_dilution: 1,
  },
};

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

/** Squares to count once clipping is known. Clipped squares are used only when no square is complete. */
function resolveVisibleSquares(selected, cal, coverages) {
  const all = coverages.map((_, i) => i);
  const isIntact = (i) => coverages[i] >= MIN_COVERAGE;
  const intact = all.filter(isIntact);
  if (!intact.length) {
    const best = Math.max(...coverages);
    return all.filter((i) => coverages[i] >= best * 0.5);
  }
  if (cal.is_partial_grid) {
    const chosen = [...new Set(selected || [])].sort((a, b) => a - b);
    const valid = chosen.filter(isIntact);
    return valid.length ? valid : intact;
  }
  const squares = resolveSelectedSquares(selected, cal.grid_mode);
  const valid = squares.filter(isIntact);
  if (valid.length === squares.length) return squares;
  // One corner left of the default four is too little to go on.
  const isDefault = squares.join() === gridLayout(cal.grid_mode).defaults.join();
  return valid.length >= (isDefault ? 2 : 1) ? valid : intact;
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
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        let sx = x + k;
        if (sx < 0) sx = 0;
        else if (sx >= w) sx = w - 1;
        acc += src[row + sx] * kernel[k + radius];
      }
      tmp[row + x] = acc;
    }
  }

  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        let sy = y + k;
        if (sy < 0) sy = 0;
        else if (sy >= h) sy = h - 1;
        acc += tmp[sy * w + x] * kernel[k + radius];
      }
      out[row + x] = acc;
    }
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
  const { fovMask, vignetteDetected } = detectEyepieceFOV(luma, w, h);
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
    fovMask, vignetteDetected, fovCoverage,
    focusScore, glareRatio, uniformity, isGrayscale,
  };
}

/** True when the raw pixels inside the field of view carry no color (99th percentile spread <= 3/255). */
function detectGrayscale(rgba, origW, origH, fovMask, w, h) {
  const step = Math.max(1, Math.floor(Math.sqrt((origW * origH) / 250000)));
  const hist = new Uint32Array(256);
  let n = 0;
  for (let y = 0; y < origH; y += step) {
    const maskRow = Math.min(h - 1, Math.floor((y * h) / origH)) * w;
    for (let x = 0; x < origW; x += step) {
      if (!fovMask[maskRow + Math.min(w - 1, Math.floor((x * w) / origW))]) continue;
      const p = (y * origW + x) * 4;
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      hist[Math.max(r, g, b) - Math.min(r, g, b)]++;
      n++;
    }
  }
  return n > 0 && hist[0] + hist[1] + hist[2] + hist[3] >= 0.99 * n;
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

  const cs = Math.max(8, Math.floor(Math.min(w, h) / 12));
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
    return { fovMask: all, vignetteDetected: false };
  }

  const sw = Math.max(16, w >> 2);
  const sh = Math.max(16, h >> 2);
  const small = resizeBilinear(luma, w, h, sw, sh);
  const smooth = gaussianBlur(small, sw, sh, Math.max(1.5, Math.min(sw, sh) / 40));
  const thresh = Math.max(0.08, centerMed * 0.32);
  const raw = new Uint8Array(sw * sh);
  for (let i = 0; i < raw.length; i++) raw[i] = smooth[i] > thresh ? 1 : 0;
  const eroded = erodeMask(raw, sw, sh, Math.max(1, Math.floor(Math.min(sw, sh) / 55)));

  const mask = new Uint8Array(count);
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
    return { fovMask: mask, vignetteDetected: false };
  }
  return { fovMask: mask, vignetteDetected: true };
}

function flatField(r, g, b, luma, fovMask, w, h) {
  const count = w * h;
  const ds = Math.min(w, h) >= 256 ? 4 : 1;
  const sw = Math.max(16, Math.floor(w / ds));
  const sh = Math.max(16, Math.floor(h / ds));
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

function analyzeGrid(prep, params) {
  const { w, h, flatLuma, fovMask, scale } = prep;
  const count = w * h;
  const darkDev = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    darkDev[i] = fovMask[i] ? Math.max(0, Math.min(1, 1 - flatLuma[i])) : 0;
  }

  const { lines: hLines, strength: hStrength } = findAxisLines(darkDev, fovMask, w, h, true);
  const { lines: vLines, strength: vStrength } = findAxisLines(darkDev, fovMask, w, h, false);

  const gridMask = new Uint8Array(count);
  const lineHW = Math.max(1, Math.round(Math.min(w, h) / 420));
  const tripleSearch = Math.max(4, Math.round(Math.min(w, h) / 140));

  for (const y of hLines) {
    const yLo = Math.max(0, y - tripleSearch);
    const yHi = Math.min(h - 1, y + tripleSearch);
    const prof = new Float32Array(yHi - yLo + 1);
    for (let yy = yLo; yy <= yHi; yy++) {
      let s = 0;
      const base = yy * w;
      for (let x = 0; x < w; x++) s += darkDev[base + x];
      prof[yy - yLo] = s / w;
    }
    const peak = prof[y - yLo];
    for (let yy = yLo; yy <= yHi; yy++) {
      if (Math.abs(yy - y) <= lineHW || prof[yy - yLo] >= peak * 0.42) {
        for (let ky = Math.max(0, yy - 1); ky <= Math.min(h - 1, yy + 1); ky++) {
          const base = ky * w;
          for (let x = 0; x < w; x++) if (fovMask[base + x]) gridMask[base + x] = 1;
        }
      }
    }
  }

  for (const x of vLines) {
    const xLo = Math.max(0, x - tripleSearch);
    const xHi = Math.min(w - 1, x + tripleSearch);
    const prof = new Float32Array(xHi - xLo + 1);
    for (let xx = xLo; xx <= xHi; xx++) {
      let s = 0;
      for (let y = 0; y < h; y++) s += darkDev[y * w + xx];
      prof[xx - xLo] = s / h;
    }
    const peak = prof[x - xLo];
    for (let xx = xLo; xx <= xHi; xx++) {
      if (Math.abs(xx - x) <= lineHW || prof[xx - xLo] >= peak * 0.42) {
        for (let kx = Math.max(0, xx - 1); kx <= Math.min(w - 1, xx + 1); kx++) {
          for (let y = 0; y < h; y++) if (fovMask[y * w + kx]) gridMask[y * w + kx] = 1;
        }
      }
    }
  }

  // The center square is also ruled every 0.05 mm, which can be under 3.5% of the frame.
  const minSpacing = params.grid_mode === "center_5x5_1mm" ? 0.022 : 0.035;
  const spH = estimateSpacing(hLines, h, minSpacing);
  const spV = estimateSpacing(vLines, w, minSpacing);
  const spacings = [spH, spV].filter((v) => v !== null);
  const subSpacingWork = spacings.length ? spacings.reduce((a, b) => a + b, 0) / spacings.length : null;

  const invScale = 1 / Math.max(scale, 1e-6);
  let autoDetected = false;
  let confidence = 0;
  let subsPerMm = 4; // sub-squares along 1 mm in single_square_1mm mode
  let pxPerUmOrig = 0;

  if (params.manual_px_per_micron && params.manual_px_per_micron > 0) {
    pxPerUmOrig = params.manual_px_per_micron;
  } else if (subSpacingWork !== null && hLines.length >= 2 && vLines.length >= 2) {
    const minDim = Math.min(w, h);
    const ratio = subSpacingWork / minDim;
    let largeSqWork;
    if (params.grid_mode === "single_square_1mm") {
      // Above 0.32 the frame is narrower than the 1 mm square, so these are still its 0.25 mm rulings.
      if (ratio >= 0.08 && ratio <= 0.48) largeSqWork = subSpacingWork * 4;
      else if (ratio >= 0.04 && ratio < 0.08) { largeSqWork = subSpacingWork * 5; subsPerMm = 5; }
      else largeSqWork = subSpacingWork;
    } else if (params.grid_mode === "full_grid_3mm") {
      largeSqWork = (ratio >= 0.05 && ratio <= 0.14) ? subSpacingWork * 4 : subSpacingWork;
    } else if (params.grid_mode === "center_5x5_1mm") {
      // Normally the 0.2 mm squares. Tighter lines are the 0.05 mm rulings inside them, or every second
      // one: take the largest 1 mm span that real lines confirm. Wider ones are the outer border alone.
      if (ratio < 0.08) {
        const perMm = [20, 10, 5].find((k) =>
          findSpan(vLines, subSpacingWork * k, w) !== null && findSpan(hLines, subSpacingWork * k, h) !== null);
        largeSqWork = subSpacingWork * (perMm || 20);
      }
      else if (ratio <= 0.5) largeSqWork = subSpacingWork * 5;
      else largeSqWork = subSpacingWork;
    } else {
      largeSqWork = ratio < 0.3 ? subSpacingWork * 4 : subSpacingWork;
    }
    pxPerUmOrig = (largeSqWork * invScale) / 1000;
    autoDetected = true;
    confidence = Math.max(0, Math.min(1, 0.5 * (hStrength + vStrength)));
  } else {
    const fovSpan = Math.min(w, h);
    const largeSqWork = params.grid_mode === "full_grid_3mm" ? (fovSpan * 0.9) / 3 : fovSpan * 0.82;
    pxPerUmOrig = (largeSqWork * invScale) / 1000;
  }

  const largeSqOrig = 1000 * pxPerUmOrig;
  const spanSq = params.grid_mode === "full_grid_3mm" ? 3 : 1;
  const gridWOrig = largeSqOrig * spanSq;
  const gridHOrig = largeSqOrig * spanSq;
  const origW = w * invScale;
  const origH = h * invScale;

  let originX = Math.max(0, (origW - gridWOrig) * 0.5);
  let originY = Math.max(0, (origH - gridHOrig) * 0.5);
  if (params.grid_mode === "center_5x5_1mm") {
    // A missed or extra outer line would shift every small square by one, so the origin needs a pair
    // of lines one full grid apart.
    originX = (findSpan(vLines, gridWOrig / invScale, w) ?? originX / invScale) * invScale;
    originY = (findSpan(hLines, gridHOrig / invScale, h) ?? originY / invScale) * invScale;
  } else if (autoDetected && vLines.length >= 2 && hLines.length >= 2) {
    const spanV = (vLines[vLines.length - 1] - vLines[0]) * invScale;
    const spanH = (hLines[hLines.length - 1] - hLines[0]) * invScale;
    if (Math.abs(spanV - gridWOrig) <= gridWOrig * 0.35) originX = vLines[0] * invScale;
    if (Math.abs(spanH - gridHOrig) <= gridHOrig * 0.35) originY = hLines[0] * invScale;
  }

  const scaleKnown = autoDetected || params.manual_px_per_micron > 0;
  const isSingle = params.grid_mode === "single_square_1mm";
  if (scaleKnown && params.grid_mode !== "free_fov") {
    // With an edge out of view, the first visible line is not the edge of the grid.
    const spacing = autoDetected ? subSpacingWork : 250 * pxPerUmOrig * scale;
    const steps = Math.round((gridWOrig * scale) / spacing);
    const clippedX = clippedOrigin(vLines, spacing, steps, fovMask, w, h, false, isSingle);
    const clippedY = clippedOrigin(hLines, spacing, steps, fovMask, w, h, true, isSingle);
    if (clippedX !== null) originX = clippedX * invScale;
    if (clippedY !== null) originY = clippedY * invScale;
  }

  const n = gridLayout(params.grid_mode).n;
  const stepPx = gridWOrig / n;
  let coverages = params.grid_mode === "free_fov"
    ? [1] // the visible area is measured directly, through fov_area_fraction
    : squareCoverages(latticeRects(originX, originY, stepPx, stepPx, n, n), prep);
  let partial = null;
  if (isSingle && scaleKnown && coverages[0] < MIN_COVERAGE) {
    const nominal = (1000 / subsPerMm) * pxPerUmOrig;
    const ax = latticeAxis(vLines, nominal * scale, originX * scale, prep.origW * scale);
    const ay = latticeAxis(hLines, nominal * scale, originY * scale, prep.origH * scale);
    const [x0, y0, dx, dy] = [ax.origin, ay.origin, ax.step, ay.step].map((v) => Math.round(v * invScale * 100) / 100);
    const cov = squareCoverages(latticeRects(x0, y0, dx, dy, ay.count, ax.count), prep);
    if (cov.some((c) => c >= MIN_COVERAGE)) {
      partial = { rows: ay.count, cols: ax.count, area: 1 / (subsPerMm * subsPerMm), x0, y0, dx, dy };
      coverages = cov;
    }
  }

  let hasGrid = false;
  for (let i = 0; i < count; i++) if (gridMask[i]) { hasGrid = true; break; }
  const inpaintedLuma = params.enable_grid_suppression && hasGrid
    ? inpaintGridLines(flatLuma, gridMask, w, h)
    : new Float32Array(flatLuma);

  return {
    calibration: {
      px_per_micron: Math.round(pxPerUmOrig * 100000) / 100000,
      grid_mode: params.grid_mode,
      origin_x: Math.round(originX * 100) / 100,
      origin_y: Math.round(originY * 100) / 100,
      grid_width_px: Math.round(gridWOrig * 100) / 100,
      grid_height_px: Math.round(gridHOrig * 100) / 100,
      rotation_deg: 0,
      auto_detected: autoDetected,
      confidence: Math.round(confidence * 1000) / 1000,
      h_line_positions: hLines.map((y) => Math.round(y * invScale * 10) / 10),
      v_line_positions: vLines.map((x) => Math.round(x * invScale * 10) / 10),
      sub_spacing_px: subSpacingWork !== null ? Math.round(subSpacingWork * invScale * 100) / 100 : null,
      large_square_px: Math.round(largeSqOrig * 100) / 100,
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
      // Visible fraction of each counting square, row by row, kept so recounts need no mask.
      square_coverages: coverages,
    },
    gridMask,
    inpaintedLuma,
  };
}

/** Squares of a rows x cols lattice as [x0, y0, x1, y1], row by row. */
function latticeRects(x0, y0, dx, dy, rows, cols) {
  return Array.from({ length: rows * cols }, (_, i) => {
    const x = x0 + (i % cols) * dx, y = y0 + Math.floor(i / cols) * dy;
    return [x, y, x + dx, y + dy];
  });
}

/** Fraction of each square (original px) that lies inside both the image and the eyepiece view. */
function squareCoverages(rects, prep) {
  const { w, h, origW, origH, fovMask, vignetteDetected } = prep;
  return rects.map(([x0, y0, x1, y1]) => {
    const cx0 = Math.max(0, x0), cy0 = Math.max(0, y0), cx1 = Math.min(origW, x1), cy1 = Math.min(origH, y1);
    if (cx1 <= cx0 || cy1 <= cy0) return 0;
    let cov = ((cx1 - cx0) * (cy1 - cy0)) / ((x1 - x0) * (y1 - y0));
    if (vignetteDetected) {
      const ix0 = Math.floor((cx0 * w) / origW), ix1 = Math.max(ix0 + 1, Math.min(w, Math.round((cx1 * w) / origW)));
      const iy0 = Math.floor((cy0 * h) / origH), iy1 = Math.max(iy0 + 1, Math.min(h, Math.round((cy1 * h) / origH)));
      let on = 0;
      for (let y = iy0; y < iy1; y++) for (let x = ix0; x < ix1; x++) on += fovMask[y * w + x];
      cov *= on / ((ix1 - ix0) * (iy1 - iy0));
    }
    return Math.round(cov * 10000) / 10000;
  });
}

/** Evenly spaced lattice through the detected lines: { phase, step, lo, hi }, or null if fewer than two fit. */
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
  return { phase, step, lo, hi };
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

  const dim = horizontal ? h : w, len = horizontal ? w : h;
  const outOfView = (pos) => {
    const p = Math.round(pos);
    if (p < step * 0.04 || p > dim - 1 - step * 0.04) return true;
    let on = 0;
    for (let k = 0; k < len; k++) on += horizontal ? fovMask[p * w + k] : fovMask[k * w + p];
    return on < Math.max(32, len * 0.28); // findAxisLines ignores shorter lines
  };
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

function findAxisLines(darkDev, fovMask, w, h, horizontal) {
  const n = horizontal ? h : w;
  const m = horizontal ? w : h;
  const minSpan = Math.max(32, m * 0.28);

  const bg = gaussianBlur(darkDev, w, h, 4.0);
  const count = w * h;
  const ridge = new Float32Array(count);
  const fovRidges = [];
  for (let i = 0; i < count; i++) {
    const v = fovMask[i] ? Math.max(0, darkDev[i] - bg[i]) : 0;
    ridge[i] = v;
    if (fovMask[i] && (i & 7) === 0) fovRidges.push(v);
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
  const minSep = Math.max(6, Math.floor(n / 45));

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

function inpaintGridLines(flatLuma, gridMask, w, h) {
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
  const out = new Float32Array(flatLuma);
  for (let i = 0; i < count; i++) {
    if (gridMask[i] && flatLuma[i] < 0.96) {
      const fill = num[i] / Math.max(1e-4, den[i]);
      out[i] = Math.max(flatLuma[i], fill);
    }
  }
  return out;
}

// ---------- Stage 3: Multi-Scale LoG + Watershed Clump Splitting + Viability ----------

function detectCells(prep, grid, params, returnDebug) {
  const { w, h, flatR, flatG, flatB, fovMask, scale } = prep;
  const luma = grid.inpaintedLuma;
  const count = w * h;
  const pxPerUmWork = grid.calibration.px_per_micron * scale;

  const minR = Math.max(1.5, params.min_cell_diameter_um * 0.5 * pxPerUmWork);
  const maxR = Math.min(Math.min(w, h) * 0.12, Math.max(minR + 2.2, params.max_cell_diameter_um * 0.5 * pxPerUmWork));

  const darkCombined = new Float32Array(count);
  const blueExcess = new Float32Array(count);
  const fovLumaSamples = [];
  for (let i = 0; i < count; i++) {
    const bExc = Math.max(0, Math.min(1, flatB[i] - flatR[i]));
    blueExcess[i] = bExc;
    const dark = Math.max(0, Math.min(1, 1 - luma[i]));
    const blueSig = Math.min(1, bExc * 2.5);
    darkCombined[i] = Math.max(dark, blueSig * 0.9);
    if (fovMask[i] && (i & 3) === 0) fovLumaSamples.push(luma[i]);
  }
  if (fovLumaSamples.length < 64) return { cells: [], debugLayers: {} };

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
        luma, prep, grid, params, sensScale, noiseSigma, liveThresh, invScale, []
      );
      if (cell) liveCands.push({ x, y, r: rEst, cell, ...outerProfile(luma, w, h, x, y, bgMed, maxR) });
    }
  }

  // The gap between two dark halos looks like a small bright cell. Going from strongest to weakest, drop
  // hits inside a stronger cell, and nearby hits with under 30% of its contrast. The distances and the
  // ratio match the Python engine (GHOST_* in detector.py).
  liveCands.sort((a, b) => b.strength - a.strength);
  const minOuter = (0.85 * params.min_cell_diameter_um * pxPerUmWork) / (2 * OUTER_TO_CELL);
  for (const { x, y, r, cell, outer } of liveCands) {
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
    liveWorkCircles.push({ x, y, r, outer, contrast });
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
  const bluePixMin = params.blue_excess_threshold * 0.8;
  for (let i = 0; i < count; i++) {
    darkFgClean[i] = darkFg[i] && (!liveHaloExcl[i] || blueExcess[i] >= bluePixMin) ? 1 : 0;
  }

  const darkCands = params.split_clumps
    ? detectDarkWithWatershed(darkFgClean, darkMax, darkBestS, blueExcess, w, h, minR, maxR, darkPeakR, darkThresh, params)
    : detectDarkSimple(darkFgClean, darkMax, darkBestS, w, h, darkPeakR, darkThresh);

  const validatedDark = [];
  for (const cand of darkCands) {
    if (cand.r < minR * 0.65 || cand.r > maxR * 1.25) continue;
    const cell = validateCandidate(
      cand, luma, prep, grid, params, sensScale, noiseSigma, liveThresh, invScale, liveWorkCircles
    );
    if (cell) validatedDark.push(cell);
  }

  const kept = nmsCircles([...validatedLive, ...validatedDark], params.nms_iou_threshold);
  kept.sort((a, b) => {
    const ra = Math.round(a.y / 20), rb = Math.round(b.y / 20);
    return ra === rb ? a.x - b.x : ra - rb;
  });
  kept.forEach((c, i) => { c.id = i + 1; });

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

  return { cells: kept, debugLayers };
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
    if (blueSum / pts.length < params.blue_excess_threshold * 0.7 && ccAspect > 2.35 && ccCirc < 0.45) continue;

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
      // Priority-flood watershed splitting inside component
      const ptSet = new Set(pts);
      const regionOf = new Map();
      const frontier = [];
      seeds.forEach((sp, idx) => {
        const lbl = idx + 1;
        regionOf.set(sp, lbl);
        frontier.push({ score: darkMax[sp], idx: sp, label: lbl });
      });
      while (frontier.length) {
        let bestPos = 0;
        for (let i = 1; i < frontier.length; i++) {
          if (frontier[i].score > frontier[bestPos].score) bestPos = i;
        }
        const cur = frontier.splice(bestPos, 1)[0];
        const cx = cur.idx % w, cy = (cur.idx / w) | 0;
        const nbs = [
          cx > 0 ? cur.idx - 1 : -1,
          cx + 1 < w ? cur.idx + 1 : -1,
          cy > 0 ? cur.idx - w : -1,
          cy + 1 < h ? cur.idx + w : -1,
        ];
        for (const nb of nbs) {
          if (nb >= 0 && ptSet.has(nb) && !regionOf.has(nb)) {
            regionOf.set(nb, cur.label);
            frontier.push({ score: darkMax[nb], idx: nb, label: cur.label });
          }
        }
      }

      const buckets = Array.from({ length: seeds.length + 1 }, () => []);
      for (const [p, lbl] of regionOf.entries()) buckets[lbl].push(p);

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

function validateCandidate(cand, luma, prep, grid, params, sensScale, noiseSigma, liveThresh, invScale, liveWorkCircles) {
  const { w, h, flatR, flatG, flatB } = prep;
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

  let coreLumaSum = 0, coreCount = 0, coreMaxLuma = -1;
  let coreBlueSum = 0, coreSatSum = 0, coreValSum = 0;
  let coreLabLSum = 0, coreLabASum = 0, coreLabBSum = 0;
  const coreHues = [];

  let ringLumaSum = 0, ringCount = 0;
  const bgLumas = [];
  const ringSectorMin = new Float64Array(8).fill(99);
  const bgSectorMax = new Float64Array(8).fill(-99);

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
        const fr = flatR[idx], fg = flatG[idx], fb = flatB[idx];
        coreBlueSum += fb - fr;
        const nr = Math.min(1, Math.max(0, fr * 0.8));
        const ng = Math.min(1, Math.max(0, fg * 0.8));
        const nb = Math.min(1, Math.max(0, fb * 0.8));
        const [hh, ss, vv] = rgbToHsv(nr, ng, nb);
        const [ll, aa, bb] = rgbToLab(nr, ng, nb);
        coreHues.push(hh);
        coreSatSum += ss; coreValSum += vv;
        coreLabLSum += ll; coreLabASum += aa; coreLabBSum += bb;
      }
      if (dist >= ringLo && dist <= ringHi) {
        ringCount++;
        ringLumaSum += lv;
        const sec = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) & 7;
        if (lv < ringSectorMin[sec]) ringSectorMin[sec] = lv;
      }
      if (dist >= bgLo && dist <= bgHi) {
        bgLumas.push(lv);
        const sec = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) & 7;
        if (lv > bgSectorMax[sec]) bgSectorMax[sec] = lv;
      }
    }
  }
  if (!coreCount || !bgLumas.length) return null;

  const coreLuma = coreLumaSum / coreCount;
  const bgLuma = medianFloat(bgLumas);
  const coreContrast = coreLuma - bgLuma;
  const ringLuma = ringCount > 0 ? ringLumaSum / ringCount : bgLuma;
  const haloContrast = coreLuma - ringLuma;

  const bExcess = coreBlueSum / coreCount;
  const meanH = circularMeanDeg(coreHues);
  const meanS = coreSatSum / coreCount;
  const meanV = coreValSum / coreCount;
  const meanLabL = coreLabLSum / coreCount;
  const meanLabA = coreLabASum / coreCount;
  const meanLabB = coreLabBSum / coreCount;

  const hueInBlue = params.blue_hue_min <= params.blue_hue_max
    ? (meanH >= params.blue_hue_min && meanH <= params.blue_hue_max)
    : (meanH >= params.blue_hue_min || meanH <= params.blue_hue_max);
  const isBlueLab = meanLabB <= params.blue_lab_b_threshold;
  const isBlueRgb = bExcess >= params.blue_excess_threshold;
  const isBlueHsv = hueInBlue && meanS >= params.min_blue_saturation;
  const isDarkInt = coreContrast < -0.04;
  const votes = (isBlueLab ? 1 : 0) + (isBlueRgb ? 1 : 0) + (isBlueHsv ? 1 : 0);
  const isDead = isDarkInt && (votes >= 2 || (isBlueLab && isBlueRgb));

  if (cand.isBright && !isDead) {
    // Reject tiny bright gaps trapped inside triple-ruling grid lines
    const cxI = Math.max(0, Math.min(w - 1, Math.round(cx)));
    const cyI = Math.max(0, Math.min(h - 1, Math.round(cy)));
    if (grid.gridMask[cyI * w + cxI] && rW < 3.0) return null;
    if (coreContrast < Math.max(0.032 * sensScale, noiseSigma * 1.6)) return null;
    const secThresh = coreLuma - Math.max(0.065 * sensScale, noiseSigma * 2.3);
    let darkSec = 0;
    for (let s = 0; s < 8; s++) if (ringSectorMin[s] < secThresh) darkSec++;
    if (darkSec < 6) return null;
  } else {
    if (-coreContrast < Math.max(0.09 * sensScale, noiseSigma * 3.2)) return null;
    if (!isDead) {
      // Unstained dark hits this close to a live cell are pieces of its rim.
      for (const lc of liveWorkCircles) {
        if (Math.hypot(cx - lc.x, cy - lc.y) < Math.max(lc.r * 1.65 + rW, lc.outer * 1.5)) return null;
      }
      if (coreMaxLuma > bgLuma + 0.04) return null;
      if (-coreContrast < Math.max(0.16 * sensScale, noiseSigma * 4.8)) return null;
    }
    const outerThresh = coreLuma + Math.max(0.075 * sensScale, noiseSigma * 2.5);
    let brightSec = 0;
    for (let s = 0; s < 8; s++) if (bgSectorMax[s] > outerThresh) brightSec++;
    if (brightSec < (isDead ? 5 : 7)) return null;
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
    ? Math.max(0.5, Math.min(0.99, 0.55 + 0.35 * baseConf + Math.max(0, Math.min(0.18, -meanLabB / 25))))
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
    hue: Math.round(meanH * 10) / 10,
    saturation: Math.round(meanS * 1000) / 1000,
    value: Math.round(meanV * 1000) / 1000,
    lab_l: Math.round(meanLabL * 100) / 100,
    lab_a: Math.round(meanLabA * 100) / 100,
    lab_b: Math.round(meanLabB * 100) / 100,
    core_contrast: Math.round(coreContrast * 1000) / 1000,
    was_clump_split: cand.wasSplit,
    square_index: null,
    is_included: true,
    is_manual: false,
  };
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

/** Square index for a point: top and left edges belong to the square, bottom and right do not. */
export function mapToSquare(xPx, yPx, cal) {
  if (cal.grid_mode === "free_fov") return 0;
  if (cal.is_partial_grid) {
    const c = Math.floor((xPx - cal.sub_square_origin_x) / cal.sub_square_step_x + 1e-9);
    const r = Math.floor((yPx - cal.sub_square_origin_y) / cal.sub_square_step_y + 1e-9);
    return c < 0 || r < 0 || c >= cal.sub_grid_cols || r >= cal.sub_grid_rows ? null : r * cal.sub_grid_cols + c;
  }
  const { n, squareUm } = gridLayout(cal.grid_mode);
  const squarePx = Math.max(cal.px_per_micron, 1e-6) * squareUm;
  // The epsilon keeps a point exactly on an edge from rounding into the square before it.
  const col = Math.floor((xPx - cal.origin_x) / squarePx + 1e-9);
  const row = Math.floor((yPx - cal.origin_y) / squarePx + 1e-9);
  return col < 0 || row < 0 || col >= n || row >= n ? null : row * n + col;
}

function robustInliers(values, threshold = 2.8) {
  const n = values.length;
  if (n < 4) return values.map(() => true);
  const med = medianNumber(values);
  const mad = medianNumber(values.map((v) => Math.abs(v - med)));
  if (mad <= 1e-9) return values.map(() => true);
  return values.map((v) => Math.abs((0.6745 * (v - med)) / mad) <= threshold);
}

export function summarizeCounts(cells, cal, params, imageWidth, imageHeight) {
  const { n: nGrid, squareUm } = gridLayout(cal.grid_mode);
  const isCenter5x5 = cal.grid_mode === "center_5x5_1mm";
  const isPartial = !!cal.is_partial_grid;
  const nCols = isPartial ? cal.sub_grid_cols : nGrid;
  const totalSquares = isPartial ? cal.sub_grid_rows * nCols : nGrid * nGrid;
  // Records saved before coverage existed, and calibrations built elsewhere, count as fully visible.
  let coverages = Array.from({ length: totalSquares }, (_, i) => cal.square_coverages?.[i] ?? 1);
  if (cal.square_coverages && cal.grid_mode !== "free_fov") {
    // The grid can be dragged after analysis: never treat a square that left the image as complete.
    const rects = isPartial
      ? latticeRects(cal.sub_square_origin_x, cal.sub_square_origin_y, cal.sub_square_step_x, cal.sub_square_step_y, cal.sub_grid_rows, nCols)
      : latticeRects(cal.origin_x, cal.origin_y, cal.grid_width_px / nGrid, cal.grid_height_px / nGrid, nGrid, nGrid);
    const inFrame = squareCoverages(rects, { origW: imageWidth, origH: imageHeight });
    coverages = coverages.map((c, i) => Math.min(c, inFrame[i]));
  }
  const isClipped = (i) => coverages[i] < MIN_COVERAGE;
  // When no square is complete, clipped ones are counted over their visible area.
  const visible = (i) => (isClipped(i) ? Math.max(coverages[i], MIN_EFFECTIVE_COVERAGE) : 1);
  const selectedSet = new Set(resolveVisibleSquares(params.selected_squares, cal, coverages));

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
  const selectedTotals = selectedIndices.map((i) => liveBySq[i] + deadBySq[i]);
  // Sub-squares of a partial grid hold too few cells for an outlier test.
  const inliers = isPartial ? selectedTotals.map(() => true) : robustInliers(selectedIndices.map((i, k) => selectedTotals[k] / visible(i)), 2.8);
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
      const r2 = (v) => Math.round(v * 100) / 100;
      const { sub_square_origin_x: ox, sub_square_origin_y: oy, sub_square_step_x: dx, sub_square_step_y: dy } = cal;
      Object.assign(per_square[idx], {
        x0: r2(ox + col * dx), y0: r2(oy + row * dy), x1: r2(ox + (col + 1) * dx), y1: r2(oy + (row + 1) * dy),
      });
    }
  }

  const includedLive = selectedIndices.reduce((s, i) => s + liveBySq[i], 0);
  const includedDead = selectedIndices.reduce((s, i) => s + deadBySq[i], 0);
  const includedTotal = includedLive + includedDead;

  let meanPerSq = 0, squaresCounted = 1, countedAreaMm2 = 0;
  if (cal.grid_mode === "free_fov") {
    const ppm = Math.max(cal.px_per_micron, 1e-6);
    const areaMm2 = (imageWidth / (ppm * 1000)) * (imageHeight / (ppm * 1000)) * Math.max(cal.fov_area_fraction ?? 1, 0.1);
    countedAreaMm2 = Math.max(areaMm2, 1e-4);
    meanPerSq = includedTotal / countedAreaMm2;
    squaresCounted = 1;
  } else if (isPartial) {
    countedAreaMm2 = selectedIndices.reduce((s, i) => s + visible(i), 0) * cal.sub_square_area_mm2;
    meanPerSq = includedTotal / Math.max(countedAreaMm2, 1e-4);
    squaresCounted = selectedIndices.length;
  } else {
    // Small squares hold few cells, so an uneven or empty one is flagged but still counted.
    const kept = selectedIndices.filter((i) => isCenter5x5 || !outlierSet.has(i));
    const used = kept.length >= 2 ? kept : selectedIndices;
    const usedArea = used.reduce((s, i) => s + visible(i), 0);
    meanPerSq = used.reduce((s, i) => s + liveBySq[i] + deadBySq[i], 0) / Math.max(usedArea, MIN_EFFECTIVE_COVERAGE);
    squaresCounted = used.length;
    countedAreaMm2 = usedArea * (squareUm / 1000) ** 2;
  }

  const chamber = CHAMBER_SPECS[params.chamber_type] || CHAMBER_SPECS.neubauer_improved;
  const customDepth = Number(params.custom_depth_mm);
  const hasCustomDepth = Number.isFinite(customDepth) && customDepth > 0;
  const depthMm = hasCustomDepth ? customDepth : chamber.depth_mm;
  // 1 mm² x depth in mm = µL; 1000 µL = 1 mL. free_fov and partial grids are already per mm².
  const squaresPerMm2 = (1000 / squareUm) ** 2;
  const conc = (meanPerSq * squaresPerMm2 * 1000 / depthMm) * params.dilution_factor;
  const vLive = includedTotal > 0 ? includedLive : totalLive;
  const vDead = includedTotal > 0 ? includedDead : totalDead;
  const vTot = vLive + vDead;
  const viability = vTot > 0 ? (100 * vLive) / vTot : 0;

  let cvPct = 0, ciLow = 0, ciHigh = 0;
  if (includedTotal > 0) {
    const rootN = Math.sqrt(includedTotal);
    cvPct = 100 / rootN;
    const se = conc / rootN;
    ciLow = Math.max(0, conc - 1.96 * se);
    ciHigh = conc + 1.96 * se;
  }

  const clippedSquares = coverages.filter((_, i) => isClipped(i)).length;
  const countedClipped = selectedIndices.filter(isClipped).length;
  const warnings = [];
  if (isPartial) {
    const side = Math.sqrt(cal.sub_square_area_mm2);
    warnings.push(`Partial grid: the 1 mm square is not fully in view. Counted ${squaresCounted} sub-square${squaresCounted === 1 ? "" : "s"} of ${side}×${side} mm (${countedAreaMm2.toFixed(3)} mm²).`);
  } else if (clippedSquares && !countedClipped) {
    warnings.push(`${clippedSquares} of ${totalSquares} squares ${clippedSquares === 1 ? "is" : "are"} cut off by the image or eyepiece edge and not counted.`);
  }
  if (countedClipped) {
    warnings.push(totalSquares === 1
      ? `Only ${Math.round(coverages[0] * 100)}% of the 1 mm square is in view; counted over the visible area.`
      : "No square is fully in view; counted over the visible area.");
  }
  let densityStatus = "optimal";
  const unit = isPartial ? "mm²" : "sq";
  // The 5x5 squares suit small, dense cells: a standard 1:200 red cell count gives about 100 in each.
  const [lowMean, highMean, ideal] = isCenter5x5 ? [5, 150, "10–120"] : [20, 200, "25–150"];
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
    dilution_factor: params.dilution_factor,
    chamber_type: params.chamber_type,
    chamber_depth_mm: depthMm,
    custom_depth_mm: hasCustomDepth ? customDepth : null,
    grid_mode: cal.grid_mode,
    per_square,
    density_status: densityStatus,
    warnings,
  };
}

/**
 * Combine replicate photos of one sample, given as [{ name, summary }].
 * Every photo has equal weight in the mean concentration. Outliers are flagged, never dropped.
 * SD and CV describe the spread between photos and are null for a single one. The 95% interval covers
 * counting (Poisson) error only, as for a single count. Viability pools only photos that can tell live
 * from dead.
 */
export function poolReplicateSummaries(entries) {
  const perEntry = (entries || []).map(({ name, summary: s }, index) => {
    const live = s.included_live ?? s.live_count ?? 0;
    const dead = s.included_dead ?? s.dead_count ?? 0;
    return {
      index,
      name: name || `Photo ${index + 1}`,
      live, dead, total: live + dead,
      viability_available: s.viability_available !== false,
      viability_percent: s.viability_percent ?? 0,
      concentration_per_ml: Number.isFinite(s.concentration_per_ml) ? s.concentration_per_ml : 0,
      is_outlier: false,
    };
  });
  const n = perEntry.length;
  const sum = (list, key) => list.reduce((acc, e) => acc + e[key], 0);
  const totalLive = sum(perEntry, "live"), totalDead = sum(perEntry, "dead");
  const total = totalLive + totalDead;

  const conc = perEntry.map((e) => e.concentration_per_ml);
  const mean = n ? sum(perEntry, "concentration_per_ml") / n : 0;
  const sd = n >= 2 ? Math.sqrt(conc.reduce((acc, c) => acc + (c - mean) ** 2, 0) / (n - 1)) : null;

  if (n >= 3) {
    // The counting-noise floor stops near-identical photos from flagging a trivial difference, and
    // keeps the test working when the median deviation is zero.
    const mid = medianNumber(conc);
    const mad = 1.4826 * medianNumber(conc.map((c) => Math.abs(c - mid)));
    const spread = Math.max(mad, mid / Math.sqrt(Math.max(1, medianNumber(perEntry.map((e) => e.total)))));
    if (spread > 0) for (const e of perEntry) e.is_outlier = Math.abs(e.concentration_per_ml - mid) > 2.8 * spread;
  }

  const poissonRel = total > 0 ? 1 / Math.sqrt(total) : 0;
  // Var(c) = c² / cells for each photo, which also holds when photos differ in volume or dilution.
  const half = n ? (1.96 * Math.sqrt(perEntry.reduce((acc, e) => acc + (e.total ? e.concentration_per_ml ** 2 / e.total : 0), 0))) / n : 0;

  const stained = perEntry.filter((e) => e.viability_available);
  const stainedTotal = sum(stained, "total");
  const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
  return {
    count: n,
    total_cells: total,
    total_live: totalLive,
    total_dead: totalDead,
    viability_percent: stainedTotal > 0 ? r2((100 * sum(stained, "live")) / stainedTotal) : 0,
    viability_available: stained.length > 0,
    mean_concentration_per_ml: r1(mean),
    sd_concentration_per_ml: sd === null ? null : r1(sd),
    cv_percent: sd === null || mean <= 0 ? null : r2((100 * sd) / mean),
    poisson_cv_percent: r2(100 * poissonRel),
    ci95_low: r1(Math.max(0, mean - half)),
    ci95_high: r1(mean + half),
    mean_per_photo: n ? r2(total / n) : 0,
    outlier_indices: perEntry.filter((e) => e.is_outlier).map((e) => e.index),
    per_entry: perEntry,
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
  const params = defaultParams(userParams);

  const t0 = performance.now();
  const prep = preprocessRGBA(rgba, width, height, params.max_processing_dim);
  const tPre = performance.now() - t0;

  const t1 = performance.now();
  const grid = analyzeGrid(prep, params);
  const tGrid = performance.now() - t1;

  const t2 = performance.now();
  const { cells, debugLayers } = detectCells(prep, grid, params, returnDebug);
  const tDet = performance.now() - t2;
  // A few blue cells on a neutral background barely move the percentile, but they do prove color.
  grid.calibration.is_grayscale = prep.isGrayscale && cells.every((c) => c.is_live);

  const t3 = performance.now();
  const summary = summarizeCounts(cells, grid.calibration, params, width, height);
  const warnings = [...summary.warnings];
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

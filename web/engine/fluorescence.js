/**
 * CytoCount: client-side fluorescence engine (browser, Web Worker, and Node.js).
 *
 * Every cell gets one number per channel: mean interior signal minus the median of a local ring, on a
 * background-subtracted plane, in the camera's own units. Gating is a plain comparison against that
 * number, so moving a threshold never re-runs the image analysis.
 */
import { analyzeRGBA, defaultParams, gaussianBlur, resizeBilinear, summarizeCounts } from "./cv-core.js";
import { decodeTIFF } from "./tiff-decoder.js";

export const FL_CHANNELS = [
  { key: "GFP", label: "GFP", color: [48, 209, 88] },
  { key: "RFP", label: "RFP / mCherry", color: [255, 69, 58] },
  { key: "CFP", label: "CFP / DAPI", color: [50, 173, 230] },
];

export const AOPI_CHANNELS = [
  { key: "AO", label: "AO (Nucleated Green)", color: [48, 209, 88] },
  { key: "PI", label: "PI (Dead Red)", color: [255, 69, 58] },
];

export const ALL_FL_CHANNELS = [...FL_CHANNELS, ...AOPI_CHANNELS];

export function channelColorRGB(key) {
  const found = ALL_FL_CHANNELS.find((c) => c.key === key);
  return found ? found.color : [180, 180, 180];
}

/**
 * Countess 3 full frame. The instrument's own CSVs report count / concentration = 0.3823 µL per frame
 * (identical in the three runs checked); at 0.1 mm depth that is 3.823 mm², i.e. 1.148 px/µm.
 */
export const COUNTESS_FRAME = { width: 2592, height: 1944, volumeUl: 0.3823, pxPerUm: 1.1481 };

const DETECTION_K = 5;       // fluorescence-only detection: core signal over noise
const LOG_NOISE_CAP = 4;      // blob response noise, relative to that of uncorrelated pixels
const MIN_NOISE = 0.5;        // half a camera count: rounding hides anything smaller
const CROWDED_COVERAGE = 0.75; // above this share of covered pixels, cell-free pixels are too few to trust
const OVERLAP_REACH = 1.3;    // cell radii within which two cells share core pixels
const SCALE_WARNING = "Image scale unknown; cell size and concentration are estimated. Set scale in Settings.";
const Z_95 = 1.959963984540054; // exact two-sided 95% standard normal quantile

/** Exact Wilson score 95% CI for a percentage in [0, 100], or { low: null, high: null } when total === 0. */
export function wilsonPercentCi95(positive, total, z = Z_95) {
  if (!Number.isFinite(total) || total <= 0) return { low: null, high: null };
  const p = Math.min(1, Math.max(0, positive / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return {
    low: round(Math.max(0, (center - margin) * 100), 2),
    high: round(Math.min(100, (center + margin) * 100), 2),
  };
}

/** Extract brightfield crowding / dynamic-range diagnostics so they are never silently dropped on paired captures. */
function extractBrightfieldDiagnostics(bfSummary, bfQuality, fallbackSummary) {
  const src = bfSummary || fallbackSummary || {};
  const rangeStatus = src.range_status ?? null;
  const rangeReason = typeof src.range_reason === "string" ? src.range_reason : "";
  const unexplainedPct =
    src.unexplained_pct !== null && src.unexplained_pct !== undefined && Number.isFinite(Number(src.unexplained_pct))
      ? Number(src.unexplained_pct)
      : null;
  const codeSet = new Set();
  for (const list of [bfSummary?.warning_codes, bfQuality?.warning_codes, fallbackSummary?.warning_codes]) {
    if (Array.isArray(list)) {
      for (const code of list) if (typeof code === "string" && code) codeSet.add(code);
    }
  }
  if (rangeStatus === "saturated") codeSet.add("CROWDING_SATURATED");
  else if (rangeStatus === "crowded") codeSet.add("CROWDING_CAUTION");
  return {
    range_status: rangeStatus,
    range_reason: rangeReason,
    unexplained_pct: unexplainedPct,
    warning_codes: [...codeSet],
  };
}

function appendBrightfieldCrowdingWarning(warnings, diag) {
  const isSaturated = diag.warning_codes.includes("CROWDING_SATURATED") || diag.range_status === "saturated";
  const isCrowded = !isSaturated && (diag.warning_codes.includes("CROWDING_CAUTION") || diag.range_status === "crowded");
  if (isSaturated) {
    const msg =
      diag.range_reason ||
      "Brightfield sample is overcrowded / saturated; some cells may be missed. Dilute sample before recounting.";
    if (!warnings.includes(msg)) warnings.push(msg);
  } else if (isCrowded) {
    const msg = diag.range_reason || "Brightfield sample is crowded; consider higher dilution.";
    if (!warnings.includes(msg)) warnings.push(msg);
  }
}

export function defaultFluorescenceParams(overrides = {}) {
  return defaultParams({
    grid_mode: "free_fov",
    enable_grid_suppression: false,
    dilution_factor: 1,
    background_sigma_px: 24,
    threshold_k: 4,        // auto threshold in units of camera noise, as in fluorescence.py
    px_per_micron: null,   // working-resolution scale; null = unknown
    thresholds: {},        // manual overrides, e.g. { GFP: 12.5 }
    assay_mode: "standard", // "standard" or "aopi" (Acridine Orange / Propidium Iodide nucleated viability)
    detection_max_dim: 1200,
    ...overrides,
  });
}

/** Resolve AO (green) and PI (red) channel keys when AO/PI mode is active, or null otherwise. */
export function resolveAOPIChannels(channelKeys, assayMode = "standard") {
  const keys = Array.isArray(channelKeys) ? channelKeys : [];
  if (keys.includes("AO") && keys.includes("PI")) return { aoKey: "AO", piKey: "PI" };
  if (assayMode === "aopi") {
    const aoKey = keys.find((k) => k === "AO" || k === "GFP") || null;
    const piKey = keys.find((k) => k === "PI" || k === "RFP") || null;
    if (aoKey && piKey) return { aoKey, piKey };
  }
  return null;
}

/**
 * AO/PI dual-fluorescence nucleated viability:
 * - Dead nucleated = PI+ (whether AO+ or AO-, accounting for PI FRET quenching of AO)
 * - Live nucleated = AO+ && !PI+
 * - Anucleate RBCs / platelets / debris = AO- && PI- (excluded from nucleated counts and viability)
 */
export function computeAOPIViability(cells, thresholds, perMlPerCell = 0, { aoKey = "AO", piKey = "PI", scaleKnown = true } = {}) {
  const included = cells.filter((c) => c.is_included !== false);
  let liveNucleated = 0;
  let deadNucleated = 0;
  let anucleateIgnored = 0;
  let doublePositiveDead = 0;
  let piOnlyQuenchedDead = 0;

  const tAO = thresholds[aoKey];
  const tPI = thresholds[piKey];
  for (const c of cells) {
    const aoPos = (c.fl?.[aoKey] ?? -Infinity) >= tAO;
    const piPos = (c.fl?.[piKey] ?? -Infinity) >= tPI;
    if (piPos) {
      c.aopi_class = "dead";
      c.is_live = false;
      if (c.is_included !== false) {
        deadNucleated++;
        if (aoPos) doublePositiveDead++;
        else piOnlyQuenchedDead++;
      }
    } else if (aoPos) {
      c.aopi_class = "live";
      c.is_live = true;
      if (c.is_included !== false) liveNucleated++;
    } else {
      c.aopi_class = "anucleate";
      c.is_live = false;
      if (c.is_included !== false) anucleateIgnored++;
    }
  }

  const totalNucleated = liveNucleated + deadNucleated;
  const viability = totalNucleated > 0 ? round((100 * liveNucleated) / totalNucleated, 2) : null;
  const viabCi = wilsonPercentCi95(liveNucleated, totalNucleated);
  const [ciLowN, ciHighN] = poissonGarwood95(totalNucleated);
  const factor = scaleKnown && perMlPerCell > 0 ? perMlPerCell : 0;

  return {
    enabled: true,
    ao_channel: aoKey,
    pi_channel: piKey,
    live_nucleated: liveNucleated,
    dead_nucleated: deadNucleated,
    total_nucleated: totalNucleated,
    double_positive_dead: doublePositiveDead,
    pi_only_quenched_dead: piOnlyQuenchedDead,
    rbc_or_unlabeled_ignored: anucleateIgnored,
    bf_objects_total: included.length,
    viability_percent: viability,
    viability_ci95_low: viabCi.low,
    viability_ci95_high: viabCi.high,
    nucleated_concentration_per_ml: round(totalNucleated * factor, 1),
    nucleated_concentration_ci95_low: round(ciLowN * factor, 1),
    nucleated_concentration_ci95_high: round(ciHighN * factor, 1),
    live_nucleated_concentration_per_ml: round(liveNucleated * factor, 1),
    dead_nucleated_concentration_per_ml: round(deadNucleated * factor, 1),
  };
}

// ---------- Small helpers ----------

function median(values) {
  const n = values.length;
  if (!n) return 0;
  const s = Float32Array.from(values).sort();
  return n & 1 ? s[n >> 1] : 0.5 * (s[(n >> 1) - 1] + s[n >> 1]);
}

function medianMad(values) {
  const med = median(values);
  return { med, sigma: 1.4826 * median(Float32Array.from(values, (v) => Math.abs(v - med))) };
}

/** Median and MAD-sigma of a plane from an even subsample (fast on megapixel images). */
function planeStats(plane, target = 40000) {
  const step = Math.max(1, Math.floor(plane.length / target)) | 1;
  const pick = new Float32Array(Math.ceil(plane.length / step));
  for (let i = 0, k = 0; i < plane.length; i += step, k++) pick[k] = plane[i];
  return medianMad(pick);
}

/** Quantiles of a plane from an even subsample. */
function quantiles(values, qs) {
  const step = Math.max(1, Math.floor(values.length / 40000)) | 1;
  const pick = new Float32Array(Math.ceil(values.length / step));
  for (let i = 0, k = 0; i < values.length; i += step, k++) pick[k] = values[i];
  pick.sort();
  return qs.map((q) => pick[Math.min(pick.length - 1, Math.floor(q * pick.length))] ?? 0);
}

/** Center and noise of the background from its dark side (quantile q and q / 2), which cells cannot reach. */
function lowStats(values, q) {
  const [upper, lower] = quantiles(values, [q, q / 2]);
  const [z, zHalf] = q === 0.2 ? [0.8416, 1.2816] : [1.2816, 1.6449]; // normal quantiles of q and q / 2
  const sigma = (upper - lower) / (zHalf - z);
  return { med: upper + z * sigma, sigma };
}

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** Scalar plane from RGBA. max(R,G,B) keeps false-colored channel exports at full strength. */
export function planeFromRGBA(rgba) {
  const out = new Float32Array(rgba.length >> 2);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = Math.max(rgba[p], rgba[p + 1], rgba[p + 2]);
  return out;
}

/** Scalar plane from decodeTIFF().samples, in native camera units. */
export function planeFromSamples(samples, channels = 1) {
  if (channels === 1) return Float32Array.from(samples);
  const out = new Float32Array(samples.length / channels);
  for (let i = 0, p = 0; i < out.length; i++, p += channels) out[i] = Math.max(samples[p], samples[p + 1], samples[p + 2]);
  return out;
}

function toPlane(data) {
  return data instanceof Float32Array ? data : planeFromRGBA(data);
}

// ---------- Background subtraction ----------

/**
 * Top-hat style background removal: a wide blur, repeated with bright pixels clipped to the previous
 * estimate so cells do not lift their own background. Runs on a 4x-reduced plane.
 *
 * The first estimate comes from the 20th percentile of cell-free pixels, or the 10th percentile of the
 * image when `mask` is missing or covers most of it. The median would be a cell in a crowded field.
 */
export function subtractBackground(plane, w, h, sigma = 24, mask = null) {
  const f = sigma >= 12 ? 4 : 1;
  const sw = Math.max(1, Math.ceil(w / f));
  const sh = Math.max(1, Math.ceil(h / f));
  const small = new Float32Array(sw * sh);
  const hits = new Float32Array(sw * sh);
  const covered = new Float32Array(sw * sh);
  for (let y = 0; y < h; y++) {
    const row = Math.floor(y / f) * sw;
    for (let x = 0; x < w; x++) {
      const k = row + Math.floor(x / f), i = y * w + x;
      small[k] += plane[i];
      hits[k]++;
      if (mask && mask[i]) covered[k]++;
    }
  }
  const free = [];
  for (let i = 0; i < small.length; i++) {
    small[i] /= hits[i];
    if (!covered[i]) free.push(i);
  }
  const crowded = coverage(mask) > CROWDED_COVERAGE || free.length < 100;
  const q = crowded || !mask ? 0.1 : 0.2;
  const backgroundOf = (values) => lowStats(crowded ? values : Float32Array.from(free, (i) => values[i]), q);

  let { med, sigma: noise } = backgroundOf(small);
  let bg = new Float32Array(small.length).fill(med);
  let spread = Math.max(noise * 3, 1e-3);
  const clipped = new Float32Array(small.length);
  const resid = new Float32Array(small.length);
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 0; i < small.length; i++) clipped[i] = Math.min(small[i], bg[i] + spread);
    bg = gaussianBlur(clipped, sw, sh, sigma / f);
    for (let i = 0; i < small.length; i++) resid[i] = small[i] - bg[i];
    ({ med, sigma: noise } = backgroundOf(resid));
    spread = Math.max(med + 2.5 * noise, 1e-3);
  }
  // Clipped cells still lift the field a little; put cell-free pixels back at zero.
  const full = resizeBilinear(bg, sw, sh, w, h);
  const out = new Float32Array(plane.length);
  for (let i = 0; i < out.length; i++) out[i] = plane[i] - full[i] - med;
  return out;
}

/** Share of pixels under the mask. */
function coverage(mask) {
  if (!mask) return 0;
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n / mask.length;
}

// ---------- Per-cell measurement ----------

/**
 * How far a cell reaches. For brightfield cells `radius_px` is only the bright core, which is right for
 * the interior mean but would put the local ring inside the cell.
 */
const outerRadius = (c) => (c.outer_radius_px > c.radius_px ? c.outer_radius_px : c.radius_px);

/** Pixels any cell may cover, used to keep neighbors out of the local ring. */
function occupancyMask(cells, w, h, ppm) {
  const mask = new Uint8Array(w * h);
  for (const c of cells) {
    const r = Math.max(c.radius_px * 1.15, outerRadius(c), 8.5 * ppm);
    const y0 = Math.max(0, Math.floor(c.y - r)), y1 = Math.min(h - 1, Math.ceil(c.y + r));
    for (let y = y0; y <= y1; y++) {
      const half2 = r * r - (y - c.y) ** 2;
      if (half2 < 0) continue;
      const half = Math.sqrt(half2);
      const a = Math.max(0, Math.ceil(c.x - half)), b = Math.min(w - 1, Math.floor(c.x + half));
      if (b >= a) mask.fill(1, y * w + a, y * w + b + 1);
    }
  }
  return mask;
}

/** Interior mean minus ring median. The ring starts outside a typical cell even when `outer` is small. */
function measureAt(signal, w, h, x, y, radius, ppm, mask, outer = radius) {
  const rin = Math.max(1.5, radius * 0.8);
  const r1 = Math.max(radius * 1.35, outer, 10 * ppm);
  const r2 = r1 + Math.max(3, 6 * ppm);
  const x0 = Math.max(0, Math.floor(x - r2)), x1 = Math.min(w - 1, Math.ceil(x + r2));
  const y0 = Math.max(0, Math.floor(y - r2)), y1 = Math.min(h - 1, Math.ceil(y + r2));
  let sum = 0, n = 0;
  const ring = [];
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const d2 = (px - x) ** 2 + (py - y) ** 2;
      const i = py * w + px;
      if (d2 <= rin * rin) { sum += signal[i]; n++; }
      else if (d2 >= r1 * r1 && d2 <= r2 * r2 && !(mask && mask[i])) ring.push(signal[i]);
    }
  }
  if (!n) return 0;
  // 50/50 blend of global top-hat background (0) and local ring median:
  // validated on 82 real Countess 3 FL captures (pure ring subtraction drops F1 in clumps).
  return sum / n - (ring.length >= 12 ? 0.5 * median(ring) : 0);
}

/** Measure hand-added cells against already background-subtracted planes. */
export function measureCells(cells, signals, w, h, ppm, allCells = cells) {
  const mask = occupancyMask(allCells, w, h, ppm);
  for (const c of cells) {
    c.fl = c.fl || {};
    for (const [key, signal] of Object.entries(signals)) {
      c.fl[key] = round(measureAt(signal, w, h, c.x, c.y, c.radius_px, ppm, mask, outerRadius(c)), 2);
    }
  }
  return cells;
}

/** White point for rendering only: bright cells reach full color, empty fields do not amplify noise. */
function displayMax(signal, cells, key, auto) {
  const step = Math.max(1, Math.floor(signal.length / 60000)) | 1;
  const pick = new Float32Array(Math.ceil(signal.length / step));
  for (let i = 0, k = 0; i < signal.length; i += step, k++) pick[k] = signal[i];
  pick.sort();
  const pos = cells.map((c) => c.fl[key]).filter((v) => v >= auto).sort((a, b) => a - b);
  const cellTop = pos.length ? pos[Math.floor(pos.length * 0.9)] : 0;
  return round(Math.max(pick[Math.floor(pick.length * 0.998)], cellTop, auto * 4), 2);
}

/**
 * Cell-free pixels minus the mean of the cell-free pixels in the (2r + 1)-pixel box around them: camera
 * noise. Covered pixels are left out of the mean too, or bright neighbors would pass for noise.
 */
function backgroundResidual(src, mask, w, h, r, step, whole) {
  const sums = new Float64Array((w + 1) * (h + 1)), counts = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let s = 0, n = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, k = (y + 1) * (w + 1) + x + 1;
      if (!mask[i]) { s += src[i]; n++; }
      sums[k] = sums[k - w - 1] + s;
      counts[k] = counts[k - w - 1] + n;
    }
  }
  const out = [];
  for (let i = 0; i < src.length; i += step) {
    if (mask[i]) continue;
    const x = i % w, y = (i - x) / w;
    const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1), y0 = Math.max(0, y - r) * (w + 1), y1 = Math.min(h, y + r + 1) * (w + 1);
    const n = counts[y1 + x1] - counts[y0 + x1] - counts[y1 + x0] + counts[y0 + x0];
    // Half a count of dither keeps whole-number pixels from rounding the spread itself to a whole number.
    const dither = whole ? ((i * 0.618034) % 1) - 0.5 : 0;
    if (n >= 9) out.push(src[i] + dither - (sums[y1 + x1] - sums[y0 + x1] - sums[y1 + x0] + sums[y0 + x0]) / n);
  }
  return out;
}

/**
 * Second differences of the darkest fifth of the image, scaled to camera noise. They ignore anything
 * smooth, so they still work when cells leave no free background.
 */
function darkResidual(src, w, h, step) {
  const smooth = gaussianBlur(src, w, h, 2);
  const { med } = lowStats(smooth, 0.2);
  const out = [];
  for (let i = w + 1; i < src.length - w - 1; i += step) {
    if (smooth[i] > med || i % w === 0 || i % w === w - 1) continue;
    out.push((4 * src[i] - 2 * (src[i - 1] + src[i + 1] + src[i - w] + src[i + w])
      + src[i - w - 1] + src[i - w + 1] + src[i + w - 1] + src[i + w + 1]) / 6);
  }
  return out;
}

/** MAD-sigma of the values below the median, which light left over from cells cannot widen. */
function lowerSigma(values) {
  const center = median(values);
  return 1.4826 * median(values.filter((v) => v < center).map((v) => center - v));
}

/**
 * How much of the camera noise linear interpolation from n to m pixels removes, as a factor on sigma. The
 * `noise_gain` of an image is this for the width times this for the height.
 */
export function interpolationGain(n, m) {
  let kept = 0;
  for (let i = 0; i < m; i++) {
    const at = ((i + 0.5) * n) / m - 0.5, t = at - Math.floor(at);
    kept += t * t + (1 - t) * (1 - t);
  }
  return Math.sqrt(m / kept);
}

/** True for a plane of whole numbers, as cameras record them. Shrinking an image leaves fractions. */
function isWhole(plane) {
  const step = Math.max(1, Math.floor(plane.length / 5000)) | 1;
  let fractional = 0, n = 0;
  for (let i = 0; i < plane.length; i += step, n++) if (plane[i] !== Math.floor(plane[i])) fractional++;
  return fractional <= 0.2 * n;
}

/**
 * Background median + k x camera noise. The noise is the high-pass residual of pixels no cell covers,
 * lower half only so that residual glow does not inflate it (`noise_of` in fluorescence.py). The cells
 * themselves cannot define the null: the median cell is a positive one once more than half are labeled.
 *
 * Shrinking an image averages neighbors, so 4 sigma of a reduced plane is a much lower gate than 4 sigma of
 * the original. `noiseGain` undoes that. When it is not given, a plane with fractions was reduced, and the
 * expected gain is 1.5 (2/3 of sigma is left).
 */
function backgroundThreshold(signal, mask, w, h, k, whole, noiseGain) {
  const gain = noiseGain > 0 ? noiseGain : whole ? 1 : 1.5;
  const step = Math.max(1, Math.floor(signal.length / 60000)) | 1;
  const crowded = coverage(mask) > CROWDED_COVERAGE;
  const level = [];
  for (let i = 0; i < signal.length; i += step) if (!mask[i]) level.push(signal[i]);
  const med = crowded || level.length < 500 ? 0 : median(level); // subtractBackground already centered it
  let resid = backgroundResidual(signal, mask, w, h, Math.max(2, Math.round(7 / gain)), step, whole); // 15 camera pixels, as in Python
  if (crowded || resid.length < 500) resid = darkResidual(signal, w, h, step);
  const noise = Math.max(lowerSigma(resid) * gain, MIN_NOISE);
  return { threshold: med + k * noise, median: med, sigma: noise };
}

/** True when a fifth of the cell interior is at the camera limit. One hot pixel is not a saturated cell. */
function isSaturated(raw, w, h, c, white) {
  const r = Math.max(1.5, c.radius_px * 0.8);
  let n = 0, full = 0;
  for (let y = Math.max(0, Math.ceil(c.y - r)); y <= Math.min(h - 1, c.y + r); y++) {
    for (let x = Math.max(0, Math.ceil(c.x - r)); x <= Math.min(w - 1, c.x + r); x++) {
      if ((x - c.x) ** 2 + (y - c.y) ** 2 > r * r) continue;
      n++;
      if (raw[y * w + x] >= white) full++;
    }
  }
  return n > 0 && full >= 0.2 * n;
}

// ---------- Gating, co-expression, histogram ----------

/**
 * Apply thresholds to stored intensities. This is all that runs while a slider moves.
 * Percentages use included cells only, matching the concentration. With `labeledOnly` (no brightfield), a
 * cell below every threshold does not count at all, unless it was added by hand.
 */
export function gateCells(cells, thresholds, concentrationPerMl = 0, { labeledOnly = false } = {}) {
  const keys = Object.keys(thresholds);
  const nCombos = 1 << keys.length;
  const combos = new Uint32Array(nCombos);
  const sums = new Float64Array(keys.length);
  let total = 0;
  for (const c of cells) {
    let bits = 0;
    const pos = {};
    for (let k = 0; k < keys.length; k++) {
      const on = (c.fl?.[keys[k]] ?? 0) >= thresholds[keys[k]];
      pos[keys[k]] = on;
      if (on) bits |= 1 << k;
    }
    c.pos = pos;
    if (c.is_included === false || (labeledOnly && !bits && !c.is_manual)) continue;
    total++;
    combos[bits]++;
    for (let k = 0; k < keys.length; k++) if (bits & (1 << k)) sums[k] += c.fl[keys[k]];
  }
  const share = (n) => {
    const ci = wilsonPercentCi95(n, total);
    return {
      positive: n,
      total_cells: total,
      percent: total ? round((100 * n) / total, 2) : 0,
      percent_ci95_low: ci.low,
      percent_ci95_high: ci.high,
      concentration_per_ml: total ? round((concentrationPerMl * n) / total, 1) : 0,
    };
  };
  const countWith = (want) => {
    let n = 0;
    for (let b = 0; b < nCombos; b++) if ((b & want) === want) n += combos[b];
    return n;
  };
  const channels = {};
  keys.forEach((key, k) => {
    const n = countWith(1 << k);
    channels[key] = { ...share(n), mean_positive_intensity: n ? round(sums[k] / n, 2) : 0 };
  });
  const coexpression = [];
  for (let b = 1; b < nCombos; b++) {
    const members = keys.filter((_, k) => b & (1 << k));
    if (members.length >= 2) coexpression.push({ keys: members, label: members.map((m) => `${m}+`).join(""), ...share(countWith(b)) });
  }
  coexpression.sort((a, b) => a.keys.length - b.keys.length);
  return { total, total_cells: total, channels, coexpression, negative: share(combos[0]) };
}

/** 32-bin histogram of per-cell intensity. The top bin also holds the brightest ~1%. */
export function intensityHistogram(cells, key, autoThreshold = 0, bins = 32) {
  const vals = cells.filter((c) => c.is_included !== false).map((c) => c.fl?.[key] ?? 0).sort((a, b) => a - b);
  const at = (p) => (vals.length ? vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] : 0);
  const min = Math.min(0, at(0.005));
  const max = Math.max(at(0.99) * 1.05, autoThreshold * 2, min + 1);
  const counts = new Array(bins).fill(0);
  for (const v of vals) counts[Math.max(0, Math.min(bins - 1, Math.floor(((v - min) / (max - min)) * bins)))]++;
  return { min: round(min, 3), max: round(max, 3), counts };
}

// ---------- Brightfield cells + fluorescence channels ----------

/**
 * Score existing cells in every fluorescence channel.
 * @param {Array} bfCells cells with x, y, radius_px
 * @param {Array<{key:string, data:Float32Array|Uint8ClampedArray, white?:number, bit_depth?:number, noise_gain?:number}>} channels
 *   aligned to the cells; `white`, `bit_depth`, and `noise_gain` come from the decode_tiff task. A reduced
 *   image that is not a TIFF needs `noise_gain` too (see interpolationGain), or its gate is too low.
 * @param {object} params needs width, height, px_per_micron
 */
export function analyzeFluorescenceChannels(bfCells, channels, params = {}) {
  const t0 = performance.now();
  const { width: w, height: h } = params;
  if (!channels.length) throw new Error("No fluorescence channel");
  const p = { ...defaultFluorescenceParams(), ...params };
  const ppm = p.px_per_micron || w / 2258;
  const mask = occupancyMask(bfCells, w, h, ppm);
  for (const c of bfCells) c.fl = {};

  const signals = {};
  const info = {};
  const thresholds = {};
  const covered = coverage(mask);
  const crowded = covered > CROWDED_COVERAGE;
  const warnings = p.px_per_micron ? [] : [SCALE_WARNING];
  for (const ch of channels) {
    const raw = toPlane(ch.data);
    if (raw.length !== w * h) throw new Error(`${ch.key} image size does not match`);
    const signal = subtractBackground(raw, w, h, p.background_sigma_px, mask);
    signals[ch.key] = signal;
    let saturated = 0;
    const white = ch.white || 255;
    for (const c of bfCells) {
      c.fl[ch.key] = round(measureAt(signal, w, h, c.x, c.y, c.radius_px, ppm, mask, outerRadius(c)), 2);
      if (isSaturated(raw, w, h, c, white * 0.995)) saturated++;
    }
    const nul = backgroundThreshold(signal, mask, w, h, p.threshold_k, isWhole(raw), ch.noise_gain);
    const auto = round(nul.threshold, 2);
    const manual = p.thresholds?.[ch.key];
    thresholds[ch.key] = Number.isFinite(manual) ? manual : auto;
    if (crowded) warnings.push(`${ch.key}: cells cover ${Math.round(100 * covered)}% of the image, so little background is left and the automatic threshold is approximate. Dilute the sample or gate on a control.`);
    if (!(auto > 0)) warnings.push(`${ch.key}: the automatic threshold is ${auto}, so background would count as positive. Set it by hand or gate on a control.`);
    info[ch.key] = {
      auto_threshold: auto,
      display_max: displayMax(signal, bfCells, ch.key, auto),
      background_median: round(nul.median, 3),
      background_sigma: round(nul.sigma, 3),
      saturated_percent: bfCells.length ? round((100 * saturated) / bfCells.length, 1) : 0,
      histogram: intensityHistogram(bfCells, ch.key, auto),
      white_level: white,
      bit_depth: ch.bit_depth || Math.ceil(Math.log2(white + 1)),
    };
  }
  const gate = gateCells(bfCells, thresholds, p.concentration_per_ml || 0);
  const bfSummary = params.brightfield_summary || params.brightfield?.summary || null;
  const bfQuality = params.brightfield?.quality || null;
  const hasExplicitBfDiag =
    bfSummary !== null ||
    params.range_status !== undefined ||
    params.range_reason !== undefined ||
    params.unexplained_pct !== undefined ||
    params.warning_codes !== undefined;
  const bfDiag = hasExplicitBfDiag
    ? extractBrightfieldDiagnostics(
        bfSummary || {
          range_status: params.range_status,
          range_reason: params.range_reason,
          unexplained_pct: params.unexplained_pct,
          warning_codes: params.warning_codes,
        },
        bfQuality,
        null
      )
    : null;
  if (bfDiag) appendBrightfieldCrowdingWarning(warnings, bfDiag);
  return {
    cells: bfCells,
    signals,
    thresholds,
    info,
    warnings,
    ...(bfDiag || {}),
    ...gate,
    elapsed_ms: round(performance.now() - t0, 1),
  };
}

// ---------- Fluorescence-only detection ----------

function negativeLoG(src, w, h, sigma) {
  const b = gaussianBlur(src, w, h, sigma);
  const out = new Float32Array(w * h);
  const s2 = sigma * sigma;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      out[i] = s2 * (4 * b[i] - b[i - 1] - b[i + 1] - b[i - w] - b[i + w]);
    }
  }
  return out;
}

/** Radius where the angular mean falls to half of the core signal (interpolated). */
function halfMaxRadius(signal, w, h, x, y, core, rMax) {
  let prev = core;
  for (let r = 1; r <= rMax; r += 0.5) {
    let s = 0, n = 0;
    for (let a = 0; a < 16; a++) {
      const px = Math.round(x + r * Math.cos((a * Math.PI) / 8)), py = Math.round(y + r * Math.sin((a * Math.PI) / 8));
      if (px >= 0 && py >= 0 && px < w && py < h) { s += signal[py * w + px]; n++; }
    }
    const v = n ? s / n : 0;
    if (v < core * 0.5) return r - 0.5 * Math.min(1, (core * 0.5 - v) / Math.max(prev - v, 1e-6));
    prev = v;
  }
  return rMax;
}

/** Find cells in one fluorescence image with no brightfield: background removal, multi-scale LoG, peaks. */
export function analyzeFluorescenceOnly(channelRGBA, width, height, params = {}) {
  const t0 = performance.now();
  const p = { ...defaultFluorescenceParams(), ...params };
  const ppmFull = p.px_per_micron || width / 2258;
  const scale = Math.min(1, p.detection_max_dim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const ppm = ppmFull * scale;
  const signal = subtractBackground(resizeBilinear(toPlane(channelRGBA), width, height, w, h), w, h, p.background_sigma_px * scale);

  const noise = Math.max(Math.min(planeStats(signal).sigma, lowStats(signal, 0.1).sigma), scale < 1 ? MIN_NOISE / 1.5 : MIN_NOISE);

  const rMin = Math.max(1.8, (p.min_cell_diameter_um / 2) * ppm);
  const rMax = Math.max(rMin * 1.5, (p.max_cell_diameter_um / 2) * ppm);
  const nScales = 5;
  const best = new Float32Array(w * h);
  const bestR = new Float32Array(w * h);
  const k = 9 - 7 * p.sensitivity;
  for (let s = 0; s < nScales; s++) {
    // Largest scales only merge neighbors, so stop at 70% of the maximum radius.
    const r = rMin * Math.pow((rMax * 0.7) / rMin, s / (nScales - 1));
    const log = negativeLoG(signal, w, h, r / Math.SQRT2);
    const { med, sigma } = planeStats(log);
    // Crowded cells widen the response itself, so cap it at a few times what the noise alone gives.
    const cut = med + k * Math.max(Math.min(sigma, (LOG_NOISE_CAP * 0.4 * noise * Math.SQRT2) / r), 1e-3);
    for (let i = 0; i < log.length; i++) if (log[i] > cut && log[i] > best[i]) { best[i] = log[i]; bestR[i] = r; }
  }

  const peaks = [];
  const win = Math.max(2, Math.round(rMin * 0.8));
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const v = best[y * w + x];
      if (v <= 0) continue;
      let isMax = true;
      for (let dy = -win; dy <= win && isMax; dy++) {
        for (let dx = -win; dx <= win; dx++) {
          const xx = x + dx, yy = y + dy;
          if ((!dx && !dy) || xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const o = best[yy * w + xx];
          if (o > v || (o === v && (dy < 0 || (dy === 0 && dx < 0)))) { isMax = false; break; }
        }
      }
      if (isMax) peaks.push({ x, y, v, r: bestR[y * w + x] });
    }
  }

  peaks.sort((a, b) => b.v - a.v);
  const kept = [];
  for (const q of peaks) {
    const core = measureAt(signal, w, h, q.x, q.y, Math.max(1.8, q.r * 0.6), ppm, null);
    if (core < DETECTION_K * noise) continue;
    q.r = halfMaxRadius(signal, w, h, q.x, q.y, core, rMax);
    if (q.r < rMin) continue; // hot pixels and debris
    if (kept.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < 0.8 * Math.max(o.r, q.r))) continue;
    kept.push({ ...q, core });
  }

  const cells = kept.map((q, i) => makeCell(i + 1, (q.x + 0.5) / scale - 0.5, (q.y + 0.5) / scale - 0.5, q.r / scale, ppmFull, Math.min(1, q.core / (3 * DETECTION_K * noise))));
  // In a sheet of touching cells the background estimate settles on their edges, so the few true gaps read
  // far below it. Noise alone puts the 5th percentile at -1.6 sigma.
  const [dark] = quantiles(signal, [0.05]);
  const too_dense = -dark > 4 * Math.max(lowerSigma(darkResidual(signal, w, h, 5)), MIN_NOISE);
  return { cells, count: cells.length, too_dense, noise_sigma: round(noise, 3), warnings: p.px_per_micron ? [] : [SCALE_WARNING], elapsed_ms: round(performance.now() - t0, 1) };
}

/** Same record shape as cv-core cells, so drawing, editing, history, and exports share one path. */
export function makeCell(id, x, y, radius, ppm, confidence = 1, manual = false) {
  return {
    id, x: round(x), y: round(y), radius_px: round(radius),
    diameter_um: round((2 * radius) / ppm, 1), area_px: Math.round(Math.PI * radius * radius),
    circularity: 1, solidity: 1, is_live: true, confidence: round(confidence, 3),
    hue: 0, saturation: 0, value: 0, lab_l: 50, lab_a: 0, lab_b: 0, core_contrast: 0,
    was_clump_split: false, square_index: null, is_included: true, is_manual: manual,
  };
}

/** Cells from several channels, each mapped to the bits of the channels it was found in. The same cell seen twice is kept once. */
function mergeDetections(lists) {
  const merged = new Map();
  lists.forEach((cells, channel) => {
    const before = [...merged.keys()];
    for (const c of cells) {
      const twin = before.find((m) => Math.hypot(m.x - c.x, m.y - c.y) < 0.8 * Math.max(m.radius_px, c.radius_px));
      if (twin) merged.set(twin, merged.get(twin) | (1 << channel));
      else merged.set(c, 1 << channel);
    }
  });
  return merged;
}

/**
 * Flag cells of different channels that sit closer than OVERLAP_REACH radii: each is measured partly on
 * the other's light, so both can look double positive. Returns how many there are.
 */
function flagSharedCores(cells, foundIn) {
  for (let i = 0; i < cells.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = cells[i], b = cells[j];
      if (foundIn.get(a) & foundIn.get(b) || Math.hypot(a.x - b.x, a.y - b.y) >= OVERLAP_REACH * Math.max(a.radius_px, b.radius_px)) continue;
      a.shares_core = b.shares_core = true;
    }
  }
  return cells.filter((c) => c.shares_core).length;
}

// ---------- Full job: shared by the worker and the main-thread fallback ----------

/**
 * @param {{bf?:{rgba:Uint8ClampedArray}|null, channels:Array, width:number, height:number, params:object}} job
 * @returns {{result:object, signals:Object<string,Float32Array>}} `result` has the same shape as analyzeRGBA.
 */
export function runFluorescenceJob({ bf, channels, width, height, params }) {
  const t0 = performance.now();
  const p = { ...defaultFluorescenceParams(), ...params };
  let scaleKnown = p.px_per_micron > 0;
  const guess = width / 2258;
  let base, detections, dense = [];
  let bfSourceSummary = null;
  let bfSourceQuality = null;
  if (bf) {
    const suppliedAnalysis = bf.analysis || (!bf.rgba && bf.cells && bf.calibration ? bf : null);
    if (bf.rgba) {
      const useGrid = p.grid_mode !== "free_fov";
      base = analyzeRGBA(bf.rgba, width, height, {
        ...p,
        manual_px_per_micron: scaleKnown ? p.px_per_micron : useGrid ? null : guess,
        enable_grid_suppression: useGrid,
      }, false);
      if (useGrid && base.calibration.auto_detected) scaleKnown = true;
      bfSourceSummary = bf.summary || bf.analysis?.summary || base.summary || null;
      bfSourceQuality = bf.quality || bf.analysis?.quality || base.quality || null;
      // Clump splitting can leave rim fragments smaller than the minimum cell size; they are not cells.
      base.cells = base.cells.filter((c) => c.diameter_um >= 0.85 * p.min_cell_diameter_um);
    } else if (suppliedAnalysis) {
      base = {
        image_width: suppliedAnalysis.image_width || width,
        image_height: suppliedAnalysis.image_height || height,
        cells: suppliedAnalysis.cells.map((c) => ({ ...c })),
        calibration: { ...suppliedAnalysis.calibration },
        quality: suppliedAnalysis.quality ? { ...suppliedAnalysis.quality } : { focus_score: 0, glare_ratio: 0, illumination_uniformity: 1, warnings: [], qc_status: "pass" },
        summary: suppliedAnalysis.summary ? { ...suppliedAnalysis.summary } : null,
        timings_ms: { ...(suppliedAnalysis.timings_ms || {}) },
      };
      if (base.calibration.px_per_micron > 0 && (base.calibration.auto_detected || p.px_per_micron > 0)) {
        scaleKnown = true;
      }
      bfSourceSummary = bf.summary || suppliedAnalysis.summary || null;
      bfSourceQuality = bf.quality || suppliedAnalysis.quality || null;
    } else {
      throw new Error("Brightfield input must provide rgba or a pre-computed brightfield analysis");
    }
  } else {
    const ppm = p.px_per_micron || guess;
    const found = channels.map((ch) => analyzeFluorescenceOnly(ch.data, width, height, { ...p, px_per_micron: ppm }));
    dense = channels.filter((_, i) => found[i].too_dense).map((ch) => ch.key);
    detections = mergeDetections(found.map((x) => x.cells));
    base = {
      image_width: width, image_height: height,
      cells: [...detections.keys()],
      calibration: {
        px_per_micron: round(ppm, 5), grid_mode: "free_fov", origin_x: 0, origin_y: 0,
        grid_width_px: width, grid_height_px: height, rotation_deg: 0, auto_detected: false,
        confidence: 0, h_line_positions: [], v_line_positions: [], sub_spacing_px: null, large_square_px: round(1000 * ppm),
      },
      quality: { focus_score: 0, glare_ratio: 0, illumination_uniformity: 1, warnings: [], qc_status: "pass" },
      timings_ms: {},
    };
  }
  base.debug_layers = {};
  base.summary = summarizeCounts(base.cells, base.calibration, p, width, height);
  const fl = analyzeFluorescenceChannels(base.cells, channels, {
    ...p, width, height,
    px_per_micron: base.calibration.px_per_micron,
    concentration_per_ml: base.summary.concentration_per_ml,
  });

  if (!bf) {
    // Without brightfield a cell exists only because it is labeled: drop peaks below every threshold. Peaks
    // between the automatic and the active gate stay in the list, uncounted, so the slider can bring them back.
    base.cells = base.cells.filter((c) => channels.some(({ key }) => c.fl[key] >= Math.min(fl.info[key].auto_threshold, fl.thresholds[key])));
    base.cells.forEach((c, i) => { c.id = i + 1; });
    base.summary = summarizeCounts(base.cells, base.calibration, p, width, height);
  }

  const warnings = scaleKnown ? [...fl.warnings] : [SCALE_WARNING, ...fl.warnings];
  const nShared = bf ? 0 : flagSharedCores(base.cells, detections);
  if (nShared) warnings.push(`${nShared} cells overlap a cell of another color. They share pixels, so they can look double positive.`);
  for (const ch of channels) {
    const sat = fl.info[ch.key].saturated_percent;
    if (sat >= 5) warnings.push(`${ch.key}: ${sat.toFixed(0)}% of cells are saturated. Positivity still holds; intensities are capped.`);
  }
  for (const key of dense) warnings.push(`${key}: cells are too dense to separate without brightfield, so some may be missed. Dilute the sample or add a brightfield image.`);
  if (!bf) warnings.push("No brightfield: unlabeled cells are not counted, so percentages are of labeled cells only.");

  let diag;
  if (bf) {
    diag = extractBrightfieldDiagnostics(bfSourceSummary, bfSourceQuality, base.summary);
    appendBrightfieldCrowdingWarning(warnings, diag);
  } else {
    diag = extractBrightfieldDiagnostics(null, null, base.summary);
    if (dense.length > 0) {
      diag.range_status = "saturated";
      diag.range_reason = `${dense.join(", ")}: cells are too dense to separate without brightfield.`;
      if (!diag.warning_codes.includes("CROWDING_SATURATED")) diag.warning_codes.push("CROWDING_SATURATED");
    }
  }
  if (diag.range_status !== null) base.summary.range_status = diag.range_status;
  if (diag.range_reason || base.summary.range_reason === undefined) base.summary.range_reason = diag.range_reason;
  if (diag.unexplained_pct !== null || base.summary.unexplained_pct === undefined) base.summary.unexplained_pct = diag.unexplained_pct;
  base.summary.warning_codes = [...diag.warning_codes];

  const aopiPair = resolveAOPIChannels(channels.map((c) => c.key), p.assay_mode);
  base.summary.fluorescence = {
    has_brightfield: !!bf,
    scale_known: scaleKnown,
    assay_mode: aopiPair ? "aopi" : "standard",
    channels: channels.map((c) => c.key),
    thresholds: fl.thresholds,
    info: fl.info,
    total: fl.total,
    total_cells: fl.total,
    by_channel: fl.channels,
    coexpression: fl.coexpression,
    negative: fl.negative,
    aopi: null,
    range_status: diag.range_status,
    range_reason: diag.range_reason,
    unexplained_pct: diag.unexplained_pct,
    warning_codes: [...diag.warning_codes],
    warnings,
  };
  refreshFluorescence(base.summary, base.cells, { histograms: !bf });
  base.params = p;
  base.timings_ms.fluorescence = fl.elapsed_ms;
  base.timings_ms.total = round(performance.now() - t0, 1);
  return { result: base, signals: fl.signals };
}

/**
 * Without brightfield only labeled cells count, so the totals follow the active thresholds. The totals of
 * all detected cells are kept on the summary, because this runs again on every slider step.
 */
function poissonGarwood95(n) {
  const z = 1.959963984540054;
  if (n <= 0) return [0, 3.6888794541139363];
  const low = n * Math.pow(1 - 1 / (9 * n) - z / (3 * Math.sqrt(n)), 3);
  const k = n + 1;
  const high = k * Math.pow(1 - 1 / (9 * k) + z / (3 * Math.sqrt(k)), 3);
  return [Math.max(0, low), high];
}

function countLabeled(summary, n) {
  const area = Number(summary.counted_area_mm2) || 0;
  const depth = Number(summary.chamber_depth_mm) || 0;
  const dilution = Number(summary.dilution_factor) || 1;
  const sq = Math.max(1, Number(summary.squares_counted) || 1);
  const perMlPerCell = area > 0 && depth > 0 ? (1000 * dilution) / (area * depth) : 0;
  const conc = n * perMlPerCell;
  const [ciLowN, ciHighN] = poissonGarwood95(n);
  Object.assign(summary, {
    included_live: n, included_dead: 0, included_total: n,
    concentration_per_ml: round(conc, 1), mean_per_large_square: round(n / sq, 2),
    poisson_cv_percent: n ? round(100 / Math.sqrt(n), 2) : 0,
    concentration_ci95_low: round(ciLowN * perMlPerCell, 1),
    concentration_ci95_high: round(ciHighN * perMlPerCell, 1),
  });
}

/** Recount after an edit, threshold change, or dilution change. Mutates and returns the summary. */
export function refreshFluorescence(summary, cells, { histograms = false } = {}) {
  const f = summary.fluorescence;
  const labeledOnly = f.has_brightfield === false;
  const area = Number(summary.counted_area_mm2) || 0;
  const depth = Number(summary.chamber_depth_mm) || 0;
  const dilution = Number(summary.dilution_factor) || 1;
  const sq = Math.max(1, Number(summary.squares_counted) || 1);
  const perMlPerCell = area > 0 && depth > 0 ? (1000 * dilution) / (area * depth) : 0;

  if (labeledOnly) countLabeled(summary, gateCells(cells, f.thresholds, 0, { labeledOnly }).total);
  const g = gateCells(cells, f.thresholds, f.scale_known ? summary.concentration_per_ml : 0, { labeledOnly });
  if (!f.scale_known) {
    // Without a scale the counted volume is unknown. Zero is what the shared UI treats as "no value".
    for (const k of ["concentration_per_ml", "concentration_ci95_low", "concentration_ci95_high", "mean_per_large_square"]) summary[k] = 0;
    summary.warnings = [];
  }
  f.total = g.total;
  f.total_cells = g.total;
  f.by_channel = g.channels;
  f.coexpression = g.coexpression;
  f.negative = g.negative;

  const aopiPair = resolveAOPIChannels(f.channels, f.assay_mode);
  if (aopiPair) {
    f.assay_mode = "aopi";
    const aopi = computeAOPIViability(cells, f.thresholds, perMlPerCell, {
      aoKey: aopiPair.aoKey,
      piKey: aopiPair.piKey,
      scaleKnown: f.scale_known !== false,
    });
    f.aopi = aopi;
    // Feed exact nucleated concentration and viability into the unified summary & calculators
    Object.assign(summary, {
      live_count: aopi.live_nucleated,
      dead_count: aopi.dead_nucleated,
      total_count: aopi.total_nucleated,
      included_live: aopi.live_nucleated,
      included_dead: aopi.dead_nucleated,
      included_total: aopi.total_nucleated,
      viability_percent: aopi.viability_percent,
      viability_ci95_low: aopi.viability_ci95_low,
      viability_ci95_high: aopi.viability_ci95_high,
      viability_available: aopi.total_nucleated > 0,
      viability_applicable: true,
      concentration_per_ml: aopi.nucleated_concentration_per_ml,
      concentration_ci95_low: aopi.nucleated_concentration_ci95_low,
      concentration_ci95_high: aopi.nucleated_concentration_ci95_high,
      mean_per_large_square: f.scale_known ? round(aopi.total_nucleated / sq, 2) : 0,
      poisson_cv_percent: aopi.total_nucleated > 0 ? round(100 / Math.sqrt(aopi.total_nucleated), 2) : 0,
    });
  } else {
    f.aopi = null;
  }

  if (histograms) for (const key of f.channels) f.info[key].histogram = intensityHistogram(cells, key, f.info[key].auto_threshold);
  return summary;
}

// ---------- Offline demo ----------

/** Brightfield + GFP (62% positive) + RFP (35%), 22% double positive, with ground truth per cell. */
export function generateSyntheticFluorescenceDemo({ width = 1200, height = 900, count = 180, seed = 7 } = {}) {
  let state = seed >>> 0;
  const rand = () => { // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const ppm = 0.75;
  const w = width, h = height;

  const cells = [];
  for (let tries = 0; cells.length < count && tries < count * 200; tries++) {
    const r = Math.max(5.6, Math.min(10, 7.8 + 0.9 * normal())) * ppm;
    const x = 16 + rand() * (w - 32), y = 16 + rand() * (h - 32);
    if (cells.every((c) => Math.hypot(c.x - x, c.y - y) > (c.radius_px + r) * 1.25)) cells.push({ x, y, radius_px: r });
  }
  const n = cells.length;
  const nBoth = Math.round(n * 0.22), nG = Math.round(n * 0.62), nR = Math.round(n * 0.35);
  // Positions are random, so list order is a random assignment.
  cells.forEach((c, i) => {
    c.gfp = i < nG;
    c.rfp = i < nBoth || (i >= nG && i < nG + nR - nBoth);
    // Log-normal expression; unlabeled cells keep a faint autofluorescence.
    c.gfpAmp = c.gfp ? Math.min(190, 72 * Math.exp(0.45 * normal())) : 1.2 + 0.8 * rand();
    c.rfpAmp = c.rfp ? Math.min(180, 58 * Math.exp(0.45 * normal())) : 0.8 + 0.6 * rand();
  });

  const planes = { bf: new Float32Array(w * h), GFP: new Float32Array(w * h), RFP: new Float32Array(w * h) };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / w - 0.5, v = y / h - 0.5, i = y * w + x;
      planes.bf[i] = 132 + 10 * u - 18 * (u * u + v * v);
      planes.GFP[i] = 30 + 8 * u + 4 * v - 14 * (u * u + v * v);
      planes.RFP[i] = 16 - 5 * u + 3 * v - 8 * (u * u + v * v);
    }
  }
  for (const c of cells) {
    const reach = Math.ceil(c.radius_px * 2.6);
    const y0 = Math.max(0, Math.floor(c.y - reach)), y1 = Math.min(h - 1, Math.ceil(c.y + reach));
    const x0 = Math.max(0, Math.floor(c.x - reach)), x1 = Math.min(w - 1, Math.ceil(c.x + reach));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - c.x, y - c.y) / c.radius_px, i = y * w + x;
        planes.bf[i] += 62 * Math.exp(-((d / 0.5) ** 2)) - 88 * Math.exp(-(((d - 0.92) / 0.2) ** 2));
        const body = 1 / (1 + Math.exp((d - 0.92) * 9)) + 0.05 * Math.exp(-((d / 1.6) ** 2));
        planes.GFP[i] += c.gfpAmp * body;
        planes.RFP[i] += c.rfpAmp * body;
      }
    }
  }
  const finish = (plane, noise) => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, p = 0; i < plane.length; i++, p += 4) {
      rgba[p] = rgba[p + 1] = rgba[p + 2] = plane[i] + noise * normal();
      rgba[p + 3] = 255;
    }
    return rgba;
  };
  return {
    width: w, height: h, px_per_micron: ppm,
    bf: finish(planes.bf, 2),
    channels: { GFP: finish(planes.GFP, 1.8), RFP: finish(planes.RFP, 1.5) },
    ground_truth: cells,
    meta: { gt_count: n, gfp_percent: (100 * nG) / n, rfp_percent: (100 * nR) / n, double_percent: (100 * nBoth) / n },
  };
}

/**
 * Synthetic PBMC + RBC AO/PI dual-fluorescence slide:
 * 120 nucleated PBMCs (80% viable: 96 AO+ PI- live, 12 AO+ PI+ dead, 12 AO- PI+ FRET-quenched dead)
 * plus 60 unstained anucleate RBCs (AO- PI-) visible in brightfield that AO/PI must ignore.
 */
export function generateSyntheticAOPIDemo({
  width = 1200,
  height = 900,
  nucleatedCount = 120,
  rbcCount = 60,
  viabilityFraction = 0.8,
  seed = 19,
} = {}) {
  let state = seed >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, 1 - rand()))) * Math.cos(2 * Math.PI * rand());
  const ppm = 0.85;
  const w = width, h = height;
  const totalTarget = nucleatedCount + rbcCount;
  const cells = [];

  for (let tries = 0; cells.length < totalTarget && tries < totalTarget * 250; tries++) {
    const isNucleated = cells.length < nucleatedCount;
    // PBMCs: 70% ~8.5 um lymphocytes + 30% ~13.5 um monocytes; RBCs: ~7.0 um anucleate discs
    const isMonocyte = isNucleated && rand() < 0.3;
    const diamUm = isNucleated
      ? (isMonocyte ? Math.max(11, Math.min(16, 13.5 + 1.0 * normal())) : Math.max(7.2, Math.min(10.5, 8.8 + 0.7 * normal())))
      : Math.max(6.2, Math.min(8.2, 7.2 + 0.4 * normal()));
    const r = 0.5 * diamUm * ppm;
    const x = 18 + rand() * (w - 36), y = 18 + rand() * (h - 36);
    if (cells.every((c) => Math.hypot(c.x - x, c.y - y) > (c.radius_px + r) * 1.28)) {
      cells.push({ x, y, radius_px: r, diameter_um: diamUm, isNucleated });
    }
  }

  const nucleated = cells.filter((c) => c.isNucleated);
  const nLive = Math.round(nucleated.length * viabilityFraction);
  const nDead = nucleated.length - nLive;
  const nQuenchedDead = Math.floor(nDead / 2);

  nucleated.forEach((c, i) => {
    if (i < nLive) {
      c.aopi_gt = "live";
      c.aoAmp = Math.min(195, 92 * Math.exp(0.28 * normal()));
      c.piAmp = 0.6 + 0.5 * rand();
    } else if (i < nLive + nQuenchedDead) {
      // PI FRET quenches AO in membrane-compromised dead cells
      c.aopi_gt = "dead";
      c.aoAmp = 1.0 + 0.6 * rand();
      c.piAmp = Math.min(200, 105 * Math.exp(0.28 * normal()));
    } else {
      c.aopi_gt = "dead";
      c.aoAmp = Math.min(165, 58 * Math.exp(0.25 * normal()));
      c.piAmp = Math.min(200, 96 * Math.exp(0.28 * normal()));
    }
  });
  for (const c of cells) {
    if (!c.isNucleated) {
      c.aopi_gt = "anucleate";
      c.aoAmp = 0.7 + 0.5 * rand();
      c.piAmp = 0.5 + 0.4 * rand();
    }
  }

  const planes = { bf: new Float32Array(w * h), AO: new Float32Array(w * h), PI: new Float32Array(w * h) };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / w - 0.5, v = y / h - 0.5, i = y * w + x;
      planes.bf[i] = 136 + 8 * u - 14 * (u * u + v * v);
      planes.AO[i] = 18 + 4 * u - 8 * (u * u + v * v);
      planes.PI[i] = 14 - 3 * u - 6 * (u * u + v * v);
    }
  }
  for (const c of cells) {
    const reach = Math.ceil(c.radius_px * 2.5);
    const y0 = Math.max(0, Math.floor(c.y - reach)), y1 = Math.min(h - 1, Math.ceil(c.y + reach));
    const x0 = Math.max(0, Math.floor(c.x - reach)), x1 = Math.min(w - 1, Math.ceil(c.x + reach));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - c.x, y - c.y) / c.radius_px, i = y * w + x;
        planes.bf[i] += 58 * Math.exp(-((d / 0.52) ** 2)) - 84 * Math.exp(-(((d - 0.92) / 0.2) ** 2));
        const body = 1 / (1 + Math.exp((d - 0.9) * 9)) + 0.04 * Math.exp(-((d / 1.5) ** 2));
        planes.AO[i] += c.aoAmp * body;
        planes.PI[i] += c.piAmp * body;
      }
    }
  }
  const finish = (plane, noise) => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, p = 0; i < plane.length; i++, p += 4) {
      rgba[p] = rgba[p + 1] = rgba[p + 2] = plane[i] + noise * normal();
      rgba[p + 3] = 255;
    }
    return rgba;
  };
  return {
    width: w,
    height: h,
    px_per_micron: ppm,
    bf: finish(planes.bf, 1.8),
    channels: { AO: finish(planes.AO, 1.5), PI: finish(planes.PI, 1.4) },
    ground_truth: cells,
    meta: {
      gt_nucleated: nucleated.length,
      gt_live_nucleated: nLive,
      gt_dead_nucleated: nDead,
      gt_rbc: cells.length - nucleated.length,
      gt_viability_percent: round((100 * nLive) / Math.max(1, nucleated.length), 2),
    },
  };
}

// ---------- Tasks shared by worker.js and the main-thread fallback ----------

export const FLUORESCENCE_TASKS = new Set(["decode_tiff", "fluorescence", "fluorescence_demo", "aopi_demo"]);

/** Run one task. Returns { data, transfer } where transfer lists the buffers that may be moved. */
export function runFluorescenceTask(type, payload) {
  if (type === "decode_tiff") {
    const t = decodeTIFF(payload.buffer);
    const scale = Math.min(1, payload.maxSide / Math.max(t.width, t.height));
    const w = Math.max(1, Math.round(t.width * scale)), h = Math.max(1, Math.round(t.height * scale));
    const plane = resizeBilinear(planeFromSamples(t.samples, t.channels), t.width, t.height, w, h);
    const isCountess = t.width === COUNTESS_FRAME.width && t.height === COUNTESS_FRAME.height && t.software.startsWith("ip64.dll");
    const data = {
      plane, rgba: t.rgba, width: w, height: h, origWidth: t.width, origHeight: t.height,
      white: t.whiteLevel, bit_depth: t.bitDepth, noise_gain: interpolationGain(t.width, w) * interpolationGain(t.height, h),
      pxPerUm: isCountess ? COUNTESS_FRAME.pxPerUm : null,
    };
    return { data, transfer: [plane.buffer, t.rgba.buffer] };
  }
  if (type === "fluorescence") {
    const data = runFluorescenceJob(payload);
    return { data, transfer: Object.values(data.signals).map((x) => x.buffer) };
  }
  if (type === "fluorescence_demo") {
    const d = generateSyntheticFluorescenceDemo();
    const channels = Object.entries(d.channels).map(([key, rgba]) => ({ key, data: planeFromRGBA(rgba), white: 255 }));
    const data = runFluorescenceJob({
      bf: { rgba: d.bf }, channels, width: d.width, height: d.height,
      params: { ...payload.params, px_per_micron: d.px_per_micron, grid_mode: "free_fov", thresholds: {} },
    });
    data.result.demo_meta = d.meta;
    data.images = { bf: d.bf, channels, width: d.width, height: d.height, pxPerUm: d.px_per_micron };
    return { data, transfer: [d.bf.buffer, ...channels.map((c) => c.data.buffer), ...Object.values(data.signals).map((x) => x.buffer)] };
  }
  if (type === "aopi_demo") {
    const d = generateSyntheticAOPIDemo();
    const channels = Object.entries(d.channels).map(([key, rgba]) => ({ key, data: planeFromRGBA(rgba), white: 255 }));
    const data = runFluorescenceJob({
      bf: { rgba: d.bf },
      channels,
      width: d.width,
      height: d.height,
      params: {
        ...payload.params,
        assay_mode: "aopi",
        cell_profile: "pbmc_mixed",
        min_cell_diameter_um: 5.0,
        max_cell_diameter_um: 22.0,
        px_per_micron: d.px_per_micron,
        grid_mode: "free_fov",
        thresholds: {},
      },
    });
    data.result.demo_meta = d.meta;
    data.images = { bf: d.bf, channels, width: d.width, height: d.height, pxPerUm: d.px_per_micron };
    return { data, transfer: [d.bf.buffer, ...channels.map((c) => c.data.buffer), ...Object.values(data.signals).map((x) => x.buffer)] };
  }
  throw new Error(`Unknown task: ${type}`);
}

/**
 * CytoCount - Control-Anchored Fluorescence Gating & Linear Spillover Compensation.
 *
 * Pure ES module with zero external dependencies (works in browser, Web Worker, and Node.js).
 * Matches `engine/cytocount/fl_compensation.py` numerically, except that Python trims bright control cells
 * without the minimum of 10 cells and the 5% limit used here.
 *
 * Features:
 * 1. Control-anchored gating (`calibrateFromControl`): locks empirical false-positive-controlled
 *    per-channel positivity thresholds from a single unstained / wild-type (WT) negative control
 *    with a safe sigma floor for small-N controls.
 * 2. Linear spillover compensation (`buildSpilloverMatrix`, `estimateSpilloverFromSingleStain`,
 *    `applySpilloverCompensation`): flow-cytometry-style linear spectral unmixing (`S_comp = M^-1 * S_raw`)
 *    that preserves `cell.fl_raw` for live, drift-free, bit-for-bit reversible slider updates.
 */

const MAD_SCALE = 1.4826;
const MIN_SIGMA_FLOOR_ABS = 0.25;
const OUTLIER_SIGMAS = 10.0; // control cells this far above the median are debris or stray labeled cells
const OUTLIER_MIN_CELLS = 10;
const OUTLIER_MAX_FRACTION = 0.05; // more than this is a population, not debris
const SINGULAR_DET_EPS = 1e-6;
const HIGH_CONDITION_WARN = 10.0;
const IDENTITY_TOL = 1e-12;

// ---------- Exact Float64 Statistical Primitives ----------

/**
 * Exact linear-interpolated quantile (Hyndman & Fan Type 7, identical to numpy.quantile linear).
 * Uses float64 arithmetic for exact parity with Python.
 *
 * @param {ArrayLike<number>} values
 * @param {number} q Quantile in [0, 1].
 * @returns {number}
 */
export function linearQuantile(values, q) {
  if (!Number.isFinite(q) || q < 0 || q > 1) {
    throw new RangeError(`quantile must be in [0, 1], got ${q}`);
  }
  const n = values.length;
  if (n === 0) return 0.0;
  const sorted = Float64Array.from(values);
  sorted.sort();
  if (n === 1) return sorted[0];
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, n - 1);
  const frac = pos - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

/**
 * Compute median and Gaussian-consistent MAD-sigma (`1.4826 * median(|x - median|)`).
 *
 * @param {ArrayLike<number>} values
 * @returns {{ median: number, mad: number }}
 */
export function medianMad(values) {
  const n = values.length;
  if (n === 0) return { median: 0.0, mad: 0.0 };
  const med = linearQuantile(values, 0.5);
  const absDev = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    absDev[i] = Math.abs(values[i] - med);
  }
  const mad = MAD_SCALE * linearQuantile(absDev, 0.5);
  return { median: med, mad };
}

// ---------- Cell Intensity Access Helpers ----------

function isCellIncluded(cell) {
  return cell != null && cell.is_included !== false;
}

function getCellIntensity(cell, ch, useRaw = false) {
  if (cell == null) return 0.0;
  if (useRaw && cell.fl_raw && Object.prototype.hasOwnProperty.call(cell.fl_raw, ch)) {
    const v = Number(cell.fl_raw[ch]);
    return Number.isFinite(v) ? v : 0.0;
  }
  if (cell.fl && Object.prototype.hasOwnProperty.call(cell.fl, ch)) {
    const v = Number(cell.fl[ch]);
    return Number.isFinite(v) ? v : 0.0;
  }
  if (cell.channels && cell.channels[ch] != null) {
    const entry = cell.channels[ch];
    const v = typeof entry === "object" ? Number(entry.signal) : Number(entry);
    return Number.isFinite(v) ? v : 0.0;
  }
  if (Object.prototype.hasOwnProperty.call(cell, ch)) {
    const v = Number(cell[ch]);
    return Number.isFinite(v) ? v : 0.0;
  }
  return 0.0;
}

function inferChannels(cells) {
  for (const c of cells) {
    if (!c) continue;
    if (c.fl && typeof c.fl === "object") {
      const keys = Object.keys(c.fl);
      if (keys.length > 0) return keys;
    }
    if (c.channels && typeof c.channels === "object") {
      const keys = Object.keys(c.channels);
      if (keys.length > 0) return keys;
    }
  }
  return [];
}

function cloneCellShallow(cell) {
  if (!cell || typeof cell !== "object") return cell;
  const copy = { ...cell };
  if (cell.fl && typeof cell.fl === "object") copy.fl = { ...cell.fl };
  if (cell.fl_raw && typeof cell.fl_raw === "object") copy.fl_raw = { ...cell.fl_raw };
  if (cell.channels && typeof cell.channels === "object") {
    copy.channels = {};
    for (const [k, v] of Object.entries(cell.channels)) {
      copy.channels[k] = v && typeof v === "object" ? { ...v } : v;
    }
  }
  return copy;
}

// ---------- 1. Control-Anchored Fluorescence Gating ----------

/**
 * Calibrate per-channel positivity thresholds from an unstained / wild-type (WT) negative control.
 *
 * Filters to included cells (`is_included !== false`), computes the exact linear-interpolated
 * quantile plus median and MAD-sigma per channel, and floors each threshold safely at:
 *   `max(q_val, control_median + min_sigma_floor * max(control_mad, channel_noise_sigma, 0.25))`
 *
 * Cells more than 10 of those sigmas above the median are left out of the quantile when the control has at
 * least 10 cells and they are under 5% of it. They still count in `control_fp_percent`.
 *
 * @param {Array<object>} cells Control cells with `cell.fl[ch]` (or `cell.channels[ch].signal`).
 * @param {string[]|null} [channels=null] Channel keys to calibrate; inferred from cells if omitted.
 * @param {object} [options={}]
 * @param {number} [options.quantile=0.995] Target quantile in [0, 1] (0.995 = 0.5% FP ceiling).
 * @param {number} [options.min_sigma_floor=3.0] Minimum sigma floor multiplier above control median.
 * @param {Record<string, number>} [options.noise_sigmas={}] Optional per-channel background noise sigmas.
 * @param {string} [options.control_name="WT Control"] Label for the control sample.
 * @param {number|Record<string, number>|null} [options.white_level=null] Saturation value of the control
 *   images (e.g. 255 or 4095), stored so that a sample with another intensity scale can be recognized.
 * @param {number|Record<string, number>|null} [options.bit_depth=null] Bit depth of the control images, stored as is.
 * @returns {object} Calibration report with `valid`, `thresholds`, `channels`, `control_fp_percent`, `n_cells`,
 *   `quantile`, `min_sigma_floor`, `control_name`, `white_level`, `bit_depth`, and `warnings`.
 *   Without included cells `valid` is false and `thresholds` is empty, so there is no gate to lock.
 */
export function calibrateFromControl(cells, channels = null, options = {}) {
  const opts = options || {};
  const quantile = opts.quantile !== undefined ? Number(opts.quantile) : 0.995;
  const minSigmaFloor =
    opts.min_sigma_floor !== undefined
      ? Number(opts.min_sigma_floor)
      : opts.minSigmaFloor !== undefined
        ? Number(opts.minSigmaFloor)
        : 3.0;
  const noiseSigmas = opts.noise_sigmas || opts.noiseSigmas || {};
  const controlName =
    opts.control_name !== undefined
      ? String(opts.control_name)
      : opts.controlName !== undefined
        ? String(opts.controlName)
        : "WT Control";

  if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1) {
    throw new RangeError(`quantile must be in [0, 1], got ${quantile}`);
  }
  if (!Number.isFinite(minSigmaFloor) || minSigmaFloor < 0) {
    throw new RangeError(`min_sigma_floor must be non-negative, got ${minSigmaFloor}`);
  }

  const cellList = Array.isArray(cells) ? cells : [];
  const included = cellList.filter(isCellIncluded);
  const channelKeys =
    Array.isArray(channels) && channels.length > 0 ? [...channels] : inferChannels(included.length ? included : cellList);

  const warnings = [];
  const nCells = included.length;
  if (nCells === 0) {
    warnings.push("Control sample has 0 included cells; no gate was locked. Keep the auto thresholds or use another control.");
  } else if (nCells < 30) {
    warnings.push(
      `Control sample has only ${nCells} included cells; empirical quantile may be coarse and floor protection is active.`
    );
  }

  const channelResults = {};
  const thresholds = {};
  const perChannelValues = {};

  for (const ch of nCells > 0 ? channelKeys : []) {
    const rawNoise = noiseSigmas && Object.prototype.hasOwnProperty.call(noiseSigmas, ch) ? Number(noiseSigmas[ch]) : 0.0;
    const channelNoiseSigma = Number.isFinite(rawNoise) && rawNoise > 0 ? rawNoise : 0.0;

    const vals = new Float64Array(nCells);
    for (let i = 0; i < nCells; i++) {
      vals[i] = getCellIntensity(included[i], ch, false);
    }
    perChannelValues[ch] = vals;

    const { median: controlMedian, mad: controlMad } = medianMad(vals);
    const sigmaEff = Math.max(controlMad, channelNoiseSigma, MIN_SIGMA_FLOOR_ABS);
    const typical = vals.filter((v) => v <= controlMedian + OUTLIER_SIGMAS * sigmaEff);
    const nBright = nCells - typical.length;
    const trimmed = nBright > 0 && nCells >= OUTLIER_MIN_CELLS && nBright < OUTLIER_MAX_FRACTION * nCells;
    if (nBright > 0) {
      const share = `${nBright} of ${nCells} control cells (${((100 * nBright) / nCells).toFixed(1)}%)`;
      warnings.push(
        trimmed
          ? `${ch}: left ${share} out of the gate because they are more than ${OUTLIER_SIGMAS} sigma above the median; check the control for debris or labeled cells.`
          : `${ch}: ${share} are more than ${OUTLIER_SIGMAS} sigma above the median and raise the gate; the control may contain labeled cells.`
      );
    }
    const qVal = linearQuantile(trimmed ? typical : vals, quantile);
    const floorThreshold = controlMedian + minSigmaFloor * sigmaEff;
    const threshold = Math.max(qVal, floorThreshold);

    let fpCount = 0;
    for (let i = 0; i < nCells; i++) {
      if (vals[i] >= threshold) fpCount++;
    }
    const controlFpPercent = (100.0 * fpCount) / nCells;

    thresholds[ch] = threshold;
    channelResults[ch] = {
      threshold,
      quantile_value: qVal,
      control_median: controlMedian,
      control_mad: controlMad,
      control_fp_percent: controlFpPercent,
      n_outliers: trimmed ? nBright : 0,
    };
  }

  // Experiment-wide control false positive rate: included control cells positive in any channel
  let anyFpCount = 0;
  if (nCells > 0 && channelKeys.length > 0) {
    for (let i = 0; i < nCells; i++) {
      let isPos = false;
      for (const ch of channelKeys) {
        if (perChannelValues[ch][i] >= thresholds[ch]) {
          isPos = true;
          break;
        }
      }
      if (isPos) anyFpCount++;
    }
  }
  const overallFpPercent = nCells > 0 ? (100.0 * anyFpCount) / nCells : 0.0;

  return {
    valid: nCells > 0 && channelKeys.length > 0,
    control_name: controlName,
    n_cells: nCells,
    quantile,
    min_sigma_floor: minSigmaFloor,
    control_fp_percent: overallFpPercent,
    thresholds,
    channels: channelResults,
    white_level: opts.white_level ?? null,
    bit_depth: opts.bit_depth ?? null,
    warnings,
  };
}

// ---------- Matrix Inversion & Conditioning Helpers ----------

function matrixInfNorm(mat) {
  let maxRowSum = 0.0;
  for (let i = 0; i < mat.length; i++) {
    let rowSum = 0.0;
    const row = mat[i];
    for (let j = 0; j < row.length; j++) {
      rowSum += Math.abs(row[j]);
    }
    if (rowSum > maxRowSum) maxRowSum = rowSum;
  }
  return maxRowSum;
}

function isIdentityMatrix(mat, tol = IDENTITY_TOL) {
  const k = mat.length;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      const target = i === j ? 1.0 : 0.0;
      if (Math.abs(mat[i][j] - target) > tol) return false;
    }
  }
  return true;
}

/**
 * Invert a K x K matrix with exact analytical 1x1, 2x2, 3x3 formulas and
 * partial-pivoting Gauss-Jordan elimination for K >= 4.
 *
 * @param {number[][]} m
 * @returns {{ determinant: number, inverse: number[][] }}
 */
function invertSquareMatrix(m) {
  const k = m.length;
  if (k === 0) {
    throw new Error("Spillover matrix cannot be empty.");
  }

  if (k === 1) {
    const det = m[0][0];
    if (!Number.isFinite(det) || Math.abs(det) < SINGULAR_DET_EPS) {
      throw new Error(`Spillover matrix is singular or nearly singular (det=${det}); cannot invert.`);
    }
    return { determinant: det, inverse: [[1.0 / det]] };
  }

  if (k === 2) {
    const [[a, b], [c, d]] = m;
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < SINGULAR_DET_EPS) {
      throw new Error(`Spillover matrix is singular or nearly singular (det=${det}); cannot invert.`);
    }
    return {
      determinant: det,
      inverse: [
        [d / det, -b / det],
        [-c / det, a / det],
      ],
    };
  }

  if (k === 3) {
    const [[a, b, c], [d, e, f], [g, h, i]] = m;
    const c00 = e * i - f * h;
    const c01 = -(d * i - f * g);
    const c02 = d * h - e * g;
    const det = a * c00 + b * c01 + c * c02;
    if (!Number.isFinite(det) || Math.abs(det) < SINGULAR_DET_EPS) {
      throw new Error(`Spillover matrix is singular or nearly singular (det=${det}); cannot invert.`);
    }
    const c10 = -(b * i - c * h);
    const c11 = a * i - c * g;
    const c12 = -(a * h - b * g);
    const c20 = b * f - c * e;
    const c21 = -(a * f - c * d);
    const c22 = a * e - b * d;
    return {
      determinant: det,
      inverse: [
        [c00 / det, c10 / det, c20 / det],
        [c01 / det, c11 / det, c21 / det],
        [c02 / det, c12 / det, c22 / det],
      ],
    };
  }

  // General K x K Gauss-Jordan elimination with partial pivoting
  const aug = Array.from({ length: k }, (_, row) => {
    const line = new Float64Array(2 * k);
    for (let col = 0; col < k; col++) line[col] = m[row][col];
    line[k + row] = 1.0;
    return line;
  });

  let detSign = 1.0;
  let detMag = 1.0;

  for (let col = 0; col < k; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(aug[col][col]);
    for (let r = col + 1; r < k; r++) {
      const cand = Math.abs(aug[r][col]);
      if (cand > pivotAbs) {
        pivotAbs = cand;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(pivotAbs) || pivotAbs < 1e-12) {
      throw new Error("Spillover matrix is singular or nearly singular (det=0); cannot invert.");
    }
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
      detSign = -detSign;
    }
    const pivot = aug[col][col];
    detMag *= pivot;
    for (let j = 0; j < 2 * k; j++) {
      aug[col][j] /= pivot;
    }
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      if (factor === 0) continue;
      for (let j = 0; j < 2 * k; j++) {
        aug[r][j] -= factor * aug[col][j];
      }
    }
  }

  const det = detSign * detMag;
  if (!Number.isFinite(det) || Math.abs(det) < SINGULAR_DET_EPS) {
    throw new Error(`Spillover matrix is singular or nearly singular (det=${det}); cannot invert.`);
  }
  const inverse = Array.from({ length: k }, (_, r) => Array.from(aug[r].slice(k)));
  return { determinant: det, inverse };
}

// ---------- 2A. Build Spillover Matrix ----------

/**
 * Build a K x K linear fluorescence spillover matrix M and its exact inverse M^-1.
 *
 * Convention:
 *   M[i][i] = 1.0
 *   M[target][source] = spillover_fraction (e.g. coeffs["GFP->RFP"] = 0.12 means
 *   12% of GFP signal leaks into RFP, so S_raw = M * S_true and S_comp = M^-1 * S_raw).
 *
 * @param {string[]} channels Ordered list of unique channel keys.
 * @param {Record<string, number|Record<string, number>>} [coeffs={}] Spillover fractions,
 *   keyed as `"SOURCE->TARGET": fraction` (or nested `{ SOURCE: { TARGET: fraction } }`).
 * @returns {object} `{ channels, coeffs, matrix, inverse, determinant, condition_number, is_identity, warnings }`
 */
export function buildSpilloverMatrix(channels, coeffs = {}) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error("channels must be a non-empty array of channel keys.");
  }
  const chList = channels.map((c) => String(c));
  const indexOf = new Map();
  for (let i = 0; i < chList.length; i++) {
    if (indexOf.has(chList[i])) {
      throw new Error(`Duplicate channel key in spillover matrix: ${chList[i]}`);
    }
    indexOf.set(chList[i], i);
  }

  const k = chList.length;
  const matrix = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => (i === j ? 1.0 : 0.0))
  );
  const warnings = [];
  const normalizedCoeffs = {};

  const assignCoeff = (src, tgt, rawVal) => {
    const val = Number(rawVal);
    if (!Number.isFinite(val)) {
      throw new RangeError(`Spillover coefficient for ${src}->${tgt} must be finite, got ${rawVal}`);
    }
    if (!indexOf.has(src) || !indexOf.has(tgt)) {
      warnings.push(`Ignored spillover entry ${src}->${tgt}: channel not in [${chList.join(", ")}].`);
      return;
    }
    if (src === tgt) {
      if (Math.abs(val - 1.0) > IDENTITY_TOL) {
        warnings.push(`Ignored non-unit diagonal spillover entry ${src}->${tgt} (${val}); diagonal is fixed at 1.0.`);
      }
      return;
    }
    if (val < 0 || val >= 1.0) {
      warnings.push(`Spillover coefficient ${src}->${tgt} (${val}) is outside the typical physical range [0, 1).`);
    }
    const row = indexOf.get(tgt);
    const col = indexOf.get(src);
    matrix[row][col] = val;
    normalizedCoeffs[`${src}->${tgt}`] = val;
  };

  if (coeffs && typeof coeffs === "object") {
    for (const [key, value] of Object.entries(coeffs)) {
      if (key.includes("->")) {
        const parts = key.split("->");
        if (parts.length !== 2) {
          throw new Error(`Invalid spillover key "${key}"; expected "SOURCE->TARGET".`);
        }
        assignCoeff(parts[0].trim(), parts[1].trim(), value);
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [tgt, v] of Object.entries(value)) {
          assignCoeff(key.trim(), tgt.trim(), v);
        }
      } else {
        throw new Error(`Invalid spillover key "${key}"; expected "SOURCE->TARGET".`);
      }
    }
  }

  const { determinant, inverse } = invertSquareMatrix(matrix);
  const conditionNumber = matrixInfNorm(matrix) * matrixInfNorm(inverse);
  if (conditionNumber > HIGH_CONDITION_WARN) {
    warnings.push(
      `High spillover matrix condition number (${conditionNumber.toFixed(2)}); compensation may amplify measurement noise.`
    );
  }

  return {
    channels: chList,
    coeffs: normalizedCoeffs,
    matrix,
    inverse,
    determinant,
    condition_number: conditionNumber,
    is_identity: isIdentityMatrix(matrix),
    warnings,
  };
}

// ---------- 2B. Estimate Spillover From Single-Stain Control ----------

/**
 * Estimate spillover fractions from a single-stained control (e.g., GFP-only cells).
 *
 * Computes the robust median slope:
 *   `median((target - target_neg_med) / (source - source_neg_med))`
 * over bright positive cells (`source >= positiveThreshold` and `source - source_neg_med > 1e-6`),
 * clamped to `[0, clamp_max]` (default `[0, 0.95]`).
 *
 * @param {Array<object>} cells Single-stain control cells.
 * @param {string} sourceChannel Stained primary channel (e.g., "GFP").
 * @param {string[]|string} targetChannels Unstained bleed-through channels (e.g., ["RFP", "CFP"]).
 * @param {number|null|undefined} positiveThreshold Threshold separating positive from negative cells in `sourceChannel`.
 * @param {object} [options={}]
 * @param {number} [options.min_positive_cells=5] Minimum positive cells before emitting a low-N warning.
 * @param {number} [options.clamp_max=0.95] Upper clamp for spillover fraction.
 * @param {boolean} [options.use_raw=true] Read `cell.fl_raw` when available so estimation is immune to active compensation.
 * @returns {object} `{ source_channel, target_channels, positive_threshold, n_cells, n_positive, n_negative, coeffs, details, warnings }`
 */
export function estimateSpilloverFromSingleStain(
  cells,
  sourceChannel,
  targetChannels,
  positiveThreshold,
  options = {}
) {
  const opts = options || {};
  const minPositiveCells =
    opts.min_positive_cells !== undefined
      ? Number(opts.min_positive_cells)
      : opts.minPositiveCells !== undefined
        ? Number(opts.minPositiveCells)
        : 5;
  const clampMax =
    opts.clamp_max !== undefined
      ? Number(opts.clamp_max)
      : opts.clampMax !== undefined
        ? Number(opts.clampMax)
        : 0.95;
  const useRaw =
    opts.use_raw !== undefined ? Boolean(opts.use_raw) : opts.useRaw !== undefined ? Boolean(opts.useRaw) : true;

  const srcCh = String(sourceChannel);
  const rawTargets = Array.isArray(targetChannels) ? targetChannels : [targetChannels];
  const targets = rawTargets.map((t) => String(t)).filter((t) => t !== srcCh);

  const included = (Array.isArray(cells) ? cells : []).filter(isCellIncluded);
  const nCells = included.length;
  const warnings = [];

  const srcVals = new Float64Array(nCells);
  for (let i = 0; i < nCells; i++) {
    srcVals[i] = getCellIntensity(included[i], srcCh, useRaw);
  }

  let threshold = positiveThreshold;
  if (threshold === null || threshold === undefined) {
    const { median: med, mad } = medianMad(srcVals);
    threshold = med + 3.0 * Math.max(mad, MIN_SIGMA_FLOOR_ABS);
  } else {
    threshold = Number(threshold);
    if (!Number.isFinite(threshold)) {
      throw new RangeError(`positiveThreshold must be finite, got ${positiveThreshold}`);
    }
  }

  const posIndices = [];
  const negIndices = [];
  for (let i = 0; i < nCells; i++) {
    if (srcVals[i] >= threshold) posIndices.push(i);
    else negIndices.push(i);
  }

  if (posIndices.length < minPositiveCells) {
    warnings.push(
      `Only ${posIndices.length} positive ${srcCh} cells found above threshold ${threshold.toFixed(2)} (recommended >= ${minPositiveCells}).`
    );
  }

  let sourceNegMed = 0.0;
  if (negIndices.length > 0) {
    const negSrc = new Float64Array(negIndices.length);
    for (let i = 0; i < negIndices.length; i++) negSrc[i] = srcVals[negIndices[i]];
    sourceNegMed = linearQuantile(negSrc, 0.5);
  } else if (nCells > 0) {
    warnings.push(
      `No negative ${srcCh} reference cells below threshold ${threshold.toFixed(2)}; using 0.0 baseline.`
    );
  }

  const coeffs = {};
  const details = {};

  for (const tgtCh of targets) {
    let targetNegMed = 0.0;
    if (negIndices.length > 0) {
      const negTgt = new Float64Array(negIndices.length);
      for (let i = 0; i < negIndices.length; i++) {
        negTgt[i] = getCellIntensity(included[negIndices[i]], tgtCh, useRaw);
      }
      targetNegMed = linearQuantile(negTgt, 0.5);
    }

    const slopes = [];
    for (let i = 0; i < posIndices.length; i++) {
      const idx = posIndices[i];
      const denom = srcVals[idx] - sourceNegMed;
      if (denom <= 1e-6) continue;
      const tgtVal = getCellIntensity(included[idx], tgtCh, useRaw);
      slopes.push((tgtVal - targetNegMed) / denom);
    }

    let rawSlope = 0.0;
    let slopeMad = 0.0;
    if (slopes.length > 0) {
      const stats = medianMad(slopes);
      rawSlope = stats.median;
      slopeMad = stats.mad;
    }

    let coefficient = rawSlope;
    if (coefficient < 0.0) {
      coefficient = 0.0;
    } else if (coefficient > clampMax) {
      warnings.push(
        `Estimated spillover ${srcCh}->${tgtCh} (${rawSlope.toFixed(4)}) exceeded ${clampMax}; clamped to ${clampMax}.`
      );
      coefficient = clampMax;
    }

    coeffs[`${srcCh}->${tgtCh}`] = coefficient;
    details[tgtCh] = {
      coefficient,
      raw_slope: rawSlope,
      slope_mad: slopeMad,
      source_neg_median: sourceNegMed,
      target_neg_median: targetNegMed,
      n_positive: slopes.length,
      n_negative: negIndices.length,
    };
  }

  return {
    source_channel: srcCh,
    target_channels: targets,
    positive_threshold: threshold,
    n_cells: nCells,
    n_positive: posIndices.length,
    n_negative: negIndices.length,
    coeffs,
    details,
    warnings,
  };
}

// ---------- 2C. Apply Spillover Compensation & Restore Raw ----------

function snapshotCellRaw(cell, channels) {
  if (!cell.fl_raw || typeof cell.fl_raw !== "object") {
    cell.fl_raw = {};
    if (cell.fl && typeof cell.fl === "object") {
      for (const [k, v] of Object.entries(cell.fl)) {
        cell.fl_raw[k] = Number(v);
      }
    } else if (cell.channels && typeof cell.channels === "object") {
      for (const [k, v] of Object.entries(cell.channels)) {
        cell.fl_raw[k] = typeof v === "object" ? Number(v.signal) : Number(v);
      }
    }
  }
  for (const ch of channels) {
    if (!Object.prototype.hasOwnProperty.call(cell.fl_raw, ch)) {
      cell.fl_raw[ch] = getCellIntensity(cell, ch, false);
    }
  }
}

function writeCellIntensity(cell, ch, value) {
  if (!cell.fl || typeof cell.fl !== "object") {
    cell.fl = {};
  }
  cell.fl[ch] = value;
  if (cell.channels && cell.channels[ch] && typeof cell.channels[ch] === "object") {
    cell.channels[ch].signal = value;
  }
}

/**
 * Restore original raw intensities (`fl_raw`) bit-for-bit on every cell.
 *
 * @param {Array<object>} cells
 * @param {string[]|null} [channels=null] Optional channel subset; restores all `fl_raw` keys when omitted.
 * @returns {Array<object>}
 */
export function restoreRawIntensities(cells, channels = null) {
  const list = Array.isArray(cells) ? cells : [];
  for (const cell of list) {
    if (!cell || !cell.fl_raw || typeof cell.fl_raw !== "object") continue;
    const keys = Array.isArray(channels) && channels.length > 0 ? channels : Object.keys(cell.fl_raw);
    for (const ch of keys) {
      if (Object.prototype.hasOwnProperty.call(cell.fl_raw, ch)) {
        writeCellIntensity(cell, ch, cell.fl_raw[ch]);
      }
    }
  }
  return list;
}

/**
 * Apply linear spillover compensation `S_comp = M^-1 * S_raw` to each cell while preserving `fl_raw`.
 *
 * Passing `spilloverMatrix = null`, an identity spillover matrix, or `{ restore_raw: true }`
 * restores `fl_raw` bit-for-bit with zero floating-point drift.
 *
 * @param {Array<object>} cells Cell array with `cell.fl[ch]`.
 * @param {string[]|null} channels Channel keys corresponding to the spillover matrix.
 * @param {object|number[][]|null} spilloverMatrix Output of `buildSpilloverMatrix`, raw K x K matrix `M`, or `null` to turn off compensation.
 * @param {object} [options={}]
 * @param {boolean} [options.in_place=true] Mutate cells in place (true) or return shallow-cloned compensated cells (false).
 * @param {boolean} [options.restore_raw=false] Explicitly restore `fl_raw` bit-for-bit.
 * @returns {Array<object>} Compensated cells.
 */
export function applySpilloverCompensation(cells, channels, spilloverMatrix, options = {}) {
  const opts = options || {};
  const inPlace =
    opts.in_place !== undefined ? Boolean(opts.in_place) : opts.inPlace !== undefined ? Boolean(opts.inPlace) : true;
  const restoreRaw =
    opts.restore_raw !== undefined
      ? Boolean(opts.restore_raw)
      : opts.restoreRaw !== undefined
        ? Boolean(opts.restoreRaw)
        : false;

  const srcCells = Array.isArray(cells) ? cells : [];
  const targetCells = inPlace ? srcCells : srcCells.map(cloneCellShallow);

  // Resolve matrix, channel order, and identity short-circuit
  let matrixChannels = Array.isArray(channels) && channels.length > 0 ? channels.map(String) : null;
  let inverse = null;
  let turnOff = restoreRaw || spilloverMatrix == null;

  if (!turnOff) {
    if (Array.isArray(spilloverMatrix)) {
      if (!matrixChannels) {
        matrixChannels = inferChannels(targetCells);
      }
      if (spilloverMatrix.length !== matrixChannels.length) {
        throw new Error(
          `Raw spillover matrix dimension (${spilloverMatrix.length}) does not match channels length (${matrixChannels.length}).`
        );
      }
      if (isIdentityMatrix(spilloverMatrix)) {
        turnOff = true;
      } else {
        inverse = invertSquareMatrix(spilloverMatrix).inverse;
      }
    } else if (typeof spilloverMatrix === "object" && Array.isArray(spilloverMatrix.inverse)) {
      const smChannels = Array.isArray(spilloverMatrix.channels) ? spilloverMatrix.channels.map(String) : matrixChannels;
      if (!smChannels || smChannels.length !== spilloverMatrix.inverse.length) {
        throw new Error("SpilloverMatrix channels do not match inverse dimensions.");
      }
      if (matrixChannels) {
        const providedSet = new Set(matrixChannels);
        for (const ch of smChannels) {
          if (!providedSet.has(ch)) {
            throw new Error(`SpilloverMatrix channel "${ch}" is missing from provided channels [${matrixChannels.join(", ")}].`);
          }
        }
      }
      matrixChannels = smChannels;
      if (spilloverMatrix.is_identity === true || isIdentityMatrix(spilloverMatrix.matrix || spilloverMatrix.inverse)) {
        turnOff = true;
      } else {
        inverse = spilloverMatrix.inverse;
      }
    } else {
      throw new Error("spilloverMatrix must be a SpilloverMatrix object, a 2D array, or null.");
    }
  }

  const allChannels =
    Array.isArray(channels) && channels.length > 0
      ? [...new Set([...channels.map(String), ...(matrixChannels || [])])]
      : matrixChannels || inferChannels(targetCells);

  if (turnOff) {
    for (const cell of targetCells) {
      if (!cell) continue;
      snapshotCellRaw(cell, allChannels);
    }
    return restoreRawIntensities(targetCells, allChannels.length > 0 ? allChannels : null);
  }

  const k = matrixChannels.length;
  const rawVec = new Float64Array(k);

  for (const cell of targetCells) {
    if (!cell) continue;
    snapshotCellRaw(cell, allChannels);

    for (let j = 0; j < k; j++) {
      rawVec[j] = cell.fl_raw[matrixChannels[j]];
    }

    for (let i = 0; i < k; i++) {
      const invRow = inverse[i];
      let sum = 0.0;
      for (let j = 0; j < k; j++) {
        sum += invRow[j] * rawVec[j];
      }
      writeCellIntensity(cell, matrixChannels[i], sum);
    }

    // Any extra channels outside the spillover matrix stay at their exact raw value
    for (const ch of allChannels) {
      if (!matrixChannels.includes(ch)) {
        writeCellIntensity(cell, ch, cell.fl_raw[ch]);
      }
    }
  }

  return targetCells;
}

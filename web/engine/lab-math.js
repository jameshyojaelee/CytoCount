/**
 * CytoCount - Wet-Lab Calculators & Growth Analytics (pure ES module, zero dependencies).
 *
 * Covers:
 * 1. Pellet resuspension & cryopreservation vial planning
 * 2. 10x Genomics Chromium (3' v3.1 & GEM-X v4) single-cell / single-nuclei loading
 * 3. Automatic passage doubling time (Td), cumulative population doublings (PD),
 *    and minimal inline SVG growth curves from CytoCount History records.
 * 4. Low-count bench advisor & chamber working-range calculator.
 */

// Exact two-sided 95% standard normal quantile: Phi^-1(0.975)
const Z_95 = 1.959963984540054;
const PACKING_CAUTION = 0.15;

// ---------- Internal numeric & formatting helpers ----------

function logGamma(z) {
  const coeffs = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const t = z - 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < coeffs.length; i++) {
    x += coeffs[i] / (t + i + 1);
  }
  const g = t + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (t + 0.5) * Math.log(g) - g + Math.log(x);
}

/** Regularized lower incomplete gamma P(a, x) for a > 0, x >= 0. */
function gammaP(a, x) {
  if (x <= 0) return 0;
  const lnGa = logGamma(a);
  if (x < a + 1) {
    let ap = a;
    let term = 1 / a;
    let sum = term;
    for (let n = 1; n <= 200; n++) {
      ap += 1;
      term *= x / ap;
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-14) break;
    }
    return clamp(sum * Math.exp(-x + a * Math.log(x) - lnGa), 0, 1);
  }
  let b = x + 1 - a;
  let c = 1 / 1e-30;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 200; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < 1e-30) d = 1e-30;
    c = b + an / c;
    if (Math.abs(c) < 1e-30) c = 1e-30;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  const q = Math.exp(-x + a * Math.log(x) - lnGa) * h;
  return clamp(1 - q, 0, 1);
}

/** Inverse of P(a, x) = p for p in {0.025, 0.975} using Wilson-Hilferty + Newton refinement. */
function gammaPInv95(a, upper) {
  const p = upper ? 0.975 : 0.025;
  if (a === 1) return -Math.log(1 - p);
  const nu = 2 * a;
  const z = upper ? Z_95 : -Z_95;
  const w = 1 - 2 / (9 * nu) + z * Math.sqrt(2 / (9 * nu));
  let x = Math.max(1e-6, 0.5 * nu * w * w * w);
  const lnGa = logGamma(a);
  for (let iter = 0; iter < 12; iter++) {
    const err = gammaP(a, x) - p;
    if (Math.abs(err) < 1e-13) break;
    const pdf = Math.exp((a - 1) * Math.log(x) - x - lnGa);
    if (!Number.isFinite(pdf) || pdf <= 0) break;
    const step = err / pdf;
    const next = x - step;
    x = next > 0 ? next : x * 0.5;
    if (Math.abs(step) <= 1e-12 * Math.max(1, x)) break;
  }
  return x;
}

/** Exact two-sided 95% Garwood Poisson confidence interval on an observed integer count N >= 0. */
function garwoodPoissonCi95(n) {
  if (!Number.isFinite(n) || n <= 0) return [0, -Math.log(0.025)];
  return [gammaPInv95(n, false), gammaPInv95(n + 1, true)];
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Percent clamped to 0-100, or null when missing. Number(null) is 0, so null must be caught first. */
function optionalPercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, 0, 100) : null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value, decimals = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const r = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(r, -0) ? 0 : r;
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length & 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function formatConcShort(conc) {
  if (!Number.isFinite(conc) || conc <= 0) return "0";
  if (conc >= 1e5 || conc < 1e2) {
    const exp = Math.floor(Math.log10(conc));
    const mant = conc / 10 ** exp;
    return `${mant.toFixed(1)}e${exp}`;
  }
  return Math.round(conc).toLocaleString("en-US");
}

function formatSpanLabel(hours) {
  if (!Number.isFinite(hours) || hours <= 0) return "0h";
  if (hours >= 96) return `${round(hours / 24, 1)}d`;
  return `${round(hours, 1)}h`;
}

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ---------- 1. Pellet Resuspension & Cryopreservation Planner ----------

/**
 * Computes exact post-spin resuspension volume, direct dilution option, and cryovial yield.
 *
 * @param {object} input
 * @param {number} input.concentration_per_ml - Measured stock concentration (cells/mL).
 * @param {number} input.current_volume_ml - Current suspension volume (mL).
 * @param {number} [input.viability_percent=100] - Sample viability (0 to 100%), or null when unknown.
 * @param {boolean} [input.use_live_only=true] - Scale concentration by viability when true.
 * @param {number} [input.target_concentration_per_ml=1e6] - Target concentration (cells/mL).
 * @param {number} [input.vial_volume_ml=1.0] - Volume per aliquot or cryovial (mL).
 * @param {number} [input.pellet_dead_volume_ul=0] - Residual pellet + supernatant volume (µL).
 * @param {string} [input.cell_profile="cell_line"] - Sample profile ("cell_line", "nuclei", etc.).
 * @param {boolean} [input.viability_applicable=true] - When false (or cell_profile === "nuclei"), forces total-count basis.
 */
export function computeResuspensionPlan({
  concentration_per_ml,
  current_volume_ml,
  viability_percent = 100,
  use_live_only = true,
  target_concentration_per_ml = 1e6,
  vial_volume_ml = 1.0,
  pellet_dead_volume_ul = 0,
  cell_profile = "cell_line",
  viability_applicable = true,
} = {}) {
  const rawConc = Math.max(0, finiteNumber(concentration_per_ml, 0));
  const currentVolMl = Math.max(0, finiteNumber(current_volume_ml, 0));
  const viability = optionalPercent(viability_percent);
  const targetConc = finiteNumber(target_concentration_per_ml, 1e6);
  const vialVolMl = Math.max(0, finiteNumber(vial_volume_ml, 1.0));
  const deadVolUl = Math.max(0, finiteNumber(pellet_dead_volume_ul, 0));
  const isNuclei = String(cell_profile || "cell_line").toLowerCase() === "nuclei";
  const viabilityApplicable = viability_applicable !== false && !isNuclei;
  const effectiveUseLive = Boolean(use_live_only) && viabilityApplicable;
  const entityPlural = isNuclei ? "nuclei" : "cells";

  const effectiveConc = rawConc * (effectiveUseLive && viability !== null ? viability / 100 : 1);
  const totalCells = effectiveConc * currentVolMl;
  const warnings = [];

  if (effectiveUseLive && viability === null) {
    warnings.push("Viability unknown; volumes use total cells.");
  }
  if (targetConc <= 0) {
    warnings.push(`Target concentration must be greater than 0 ${entityPlural}/mL.`);
  }
  if (effectiveConc <= 0) {
    warnings.push(`Effective ${isNuclei ? "nuclei" : "cell"} concentration is 0 ${entityPlural}/mL.`);
  }
  if (currentVolMl <= 0) {
    warnings.push("Current volume must be greater than 0 mL.");
  }

  if (effectiveConc <= 0 || currentVolMl <= 0 || targetConc <= 0) {
    return {
      feasible: false,
      achievable_concentration_per_ml: 0,
      effective_concentration_per_ml: round(effectiveConc, 4),
      total_cells: round(totalCells, 2),
      target_resuspension_ul: 0,
      resuspend_volume_ml: 0,
      resuspend_volume_ul: 0,
      buffer_to_add_ul: 0,
      buffer_to_add_ml: 0,
      vial_count_exact: 0,
      full_vials: 0,
      cells_per_vial: vialVolMl > 0 && targetConc > 0 ? Math.round(targetConc * vialVolMl) : 0,
      can_dilute_directly: false,
      direct_add_media_ml: 0,
      warnings,
      guidance: warnings[0] || "Invalid resuspension inputs.",
    };
  }

  const targetVolUl = (totalCells / targetConc) * 1000;
  // The tube already holds the dead volume, so the final volume cannot be smaller than that.
  const feasible = deadVolUl <= targetVolUl * (1 + 1e-9);
  const resuspendVolUl = feasible ? targetVolUl : deadVolUl;
  const resuspendVolMl = resuspendVolUl / 1000;
  const achievableConc = feasible ? targetConc : totalCells / resuspendVolMl;
  const bufferToAddUl = Math.max(0, resuspendVolUl - deadVolUl);
  const vialCountExact = vialVolMl > 0 ? resuspendVolMl / vialVolMl : 0;
  const fullVials = vialVolMl > 0 ? Math.floor(vialCountExact + 1e-12) : 0;
  const cellsPerVial = vialVolMl > 0 ? achievableConc * vialVolMl : 0;

  const canDiluteDirectly = effectiveConc >= targetConc;
  const directAddMediaMl = canDiluteDirectly ? Math.max(0, targetVolUl / 1000 - currentVolMl) : 0;

  if (targetVolUl < 50) {
    warnings.push(
      `Low pellet resuspension volume (${round(targetVolUl, 1)} µL < 50 µL). Pipetting loss and residual supernatant may skew final concentration.`
    );
  }
  if (!feasible) {
    warnings.push(
      `Pellet dead volume (${round(deadVolUl, 1)} µL) exceeds the target resuspension volume (${round(targetVolUl, 1)} µL); the highest reachable concentration is ${formatConcShort(achievableConc)} ${entityPlural}/mL.`
    );
  }
  if (effectiveUseLive && viability !== null && viability < 70) {
    warnings.push(
      `Viability is below 70% (${round(viability, 1)}%). Consider dead-cell removal before freezing or downstream prep.`
    );
  }
  if (vialVolMl > 0 && fullVials < 1) {
    warnings.push(
      `Total volume (${round(resuspendVolMl, 3)} mL) is less than one full ${round(vialVolMl, 2)} mL vial.`
    );
  }

  let guidance;
  if (!feasible) {
    guidance = `Target not reachable by spin-down: ${round(deadVolUl, 1)} µL already remains with the pellet, giving ${formatConcShort(achievableConc)} ${entityPlural}/mL with no buffer added (target ${formatConcShort(targetConc)}). Remove more supernatant, start with more ${entityPlural}, or lower the target.`;
  } else if (canDiluteDirectly) {
    if (directAddMediaMl < 1e-6) {
      guidance = `Suspension is already at target (${formatConcShort(targetConc)} ${entityPlural}/mL, ${round(resuspendVolMl, 3)} mL total).`;
    } else {
      guidance = `No spin-down required: add ${round(directAddMediaMl, 3)} mL media/buffer directly to reach ${round(resuspendVolMl, 3)} mL (${fullVials} full vials), or spin down and add ${round(bufferToAddUl, 1)} µL fresh buffer.`;
    }
  } else {
    guidance = `Spin down ${round(currentVolMl, 3)} mL and resuspend pellet with ${round(bufferToAddUl, 1)} µL buffer (final ${round(resuspendVolMl, 3)} mL, ${fullVials} full vials).`;
  }

  return {
    feasible,
    achievable_concentration_per_ml: round(achievableConc, 4),
    effective_concentration_per_ml: round(effectiveConc, 4),
    total_cells: round(totalCells, 2),
    target_resuspension_ul: round(targetVolUl, 3),
    resuspend_volume_ml: round(resuspendVolMl, 4),
    resuspend_volume_ul: round(resuspendVolUl, 3),
    buffer_to_add_ul: round(bufferToAddUl, 3),
    buffer_to_add_ml: round(bufferToAddUl / 1000, 4),
    vial_count_exact: round(vialCountExact, 4),
    full_vials: fullVials,
    cells_per_vial: Math.round(cellsPerVial),
    can_dilute_directly: canDiluteDirectly,
    direct_add_media_ml: round(directAddMediaMl, 4),
    warnings,
    guidance,
  };
}

// ---------- 2. 10x Genomics Chromium Single-Cell Loading Calculator ----------

// Buffer for diluting or resuspending the cell stock itself. Never water: hypotonic shock lyses cells.
const CELL_STOCK_BUFFER = "PBS + 0.04% BSA";
// Below this transfer volume the 10x tables flag higher cell load variability.
const LOW_TRANSFER_VOLUME_UL = 2.0;
// Cells to start with per cell needed when a spin is required (typical pellet loss allowance).
const SPIN_LOSS_FACTOR = 1.25;

// Constants from the 10x Genomics user guides: CG000315 Rev E (3' v3.1) and CG000731 Rev B (GEM-X 3' v4).
export const CHROMIUM_PRESETS = Object.freeze({
  "3p_v3.1": Object.freeze({
    id: "3p_v3.1",
    name: "Chromium Next GEM 3' v3.1",
    capture_efficiency: 1 / 1.65,
    load_factor: 1.65,
    load_multiplier: 1.65,
    max_cell_plus_diluent_ul: 43.2,
    max_sample_volume_ul: 43.2,
    diluent: "Nuclease-free water",
    min_pipette_volume_ul: 1.0,
    optimal_min_cells_per_ul: 700,
    optimal_max_cells_per_ul: 1200,
    optimal_target_cells_per_ul: 1000,
    high_recovery_window: null,
    multiplet_pct_per_1k: 0.8,
    max_recommended_recovery: 10000,
    notes:
      "10x Genomics CG000315 Rev E: load ~1.65x target cell recovery (~61% capture), 43.2 µL combined cell suspension + nuclease-free water added to Master Mix, optimal stock 700 to 1,200 cells/µL, ~0.8% multiplet rate per 1,000 recovered cells.",
  }),
  gem_x_v4: Object.freeze({
    id: "gem_x_v4",
    name: "Chromium GEM-X 3' v4",
    capture_efficiency: 1 / 1.45,
    load_factor: 1.45,
    load_multiplier: 1.45,
    max_cell_plus_diluent_ul: 36.6, // 65 µL total - 28.4 µL Master Mix
    max_sample_volume_ul: 36.6,
    diluent: "PBS",
    min_pipette_volume_ul: 1.0,
    optimal_min_cells_per_ul: 700,
    optimal_max_cells_per_ul: 1200,
    optimal_target_cells_per_ul: 1000,
    high_recovery_window: Object.freeze({ from_recovery: 10000, min: 1300, max: 1600, target: 1500 }),
    multiplet_pct_per_1k: 0.4,
    max_recommended_recovery: 20000,
    notes:
      "10x Genomics CG000731 Rev B: load ~1.45x target cell recovery (~69% capture), 36.6 µL combined cell suspension + PBS added to Master Mix, optimal stock 700 to 1,200 cells/µL (500 to 10,000 recovered) or 1,300 to 1,600 cells/µL (10,000 to 20,000 recovered), ~0.4% multiplet rate per 1,000 recovered cells.",
  }),
});

/** Optimal stock window. The GEM-X guide lists exactly 10,000 under both windows, so either is accepted there. */
function chromiumWindow(presetCfg, targetRecovery) {
  const base = {
    min: presetCfg.optimal_min_cells_per_ul,
    max: presetCfg.optimal_max_cells_per_ul,
    target: presetCfg.optimal_target_cells_per_ul,
  };
  const high = presetCfg.high_recovery_window;
  if (!high || targetRecovery < high.from_recovery) return base;
  if (targetRecovery === high.from_recovery) return { min: base.min, max: high.max, target: high.target };
  return { min: high.min, max: high.max, target: high.target };
}

/** First supplied stock volume, in µL. Unusable values become 0 so they fail the sufficiency check. */
function resolveStockVolumeUl(stockUl, sampleMl, currentMl) {
  if (stockUl !== undefined && stockUl !== null) return Math.max(0, finiteNumber(stockUl, 0));
  if (sampleMl !== undefined && sampleMl !== null) return Math.max(0, finiteNumber(sampleMl, 0) * 1000);
  if (currentMl !== undefined && currentMl !== null) return Math.max(0, finiteNumber(currentMl, 0) * 1000);
  return 1000;
}

const formatCount = (n) => Math.round(n).toLocaleString("en-US");

/**
 * Computes 10x Genomics Chromium cell suspension + diluent volumes and prep recommendations.
 *
 * `cell_suspension_ul`, `diluent_ul` and `water_ul` (alias of `diluent_ul`) are only set when the stock can be
 * loaded as is. When it must be diluted or concentrated first they are null, `needs_adjustment` is true, and the
 * `adjusted_*` fields hold the volumes for the adjusted stock. All volumes are rounded to 0.1 µL, and cells and
 * diluent are rounded independently, as in the 10x tables.
 *
 * @param {object} input
 * @param {number} input.concentration_per_ml - Measured concentration (cells/mL).
 * @param {number|null} [input.viability_percent=null] - Viability (0 to 100%), or null when unknown (grayscale image).
 * @param {boolean} [input.use_live_only=true] - Use viable concentration when viability is known.
 * @param {number} [input.target_recovery=10000] - Target recovered cells.
 * @param {number} [input.capture_efficiency] - Override preset capture efficiency.
 * @param {number} [input.max_sample_volume_ul] - Override max cell + diluent volume (µL).
 * @param {string} [input.preset="3p_v3.1"] - Preset key from CHROMIUM_PRESETS ("3p_v3.1" or "gem_x_v4").
 * @param {number} [input.stock_volume_ul] - Stock volume available (µL). Takes precedence over the mL inputs.
 * @param {number} [input.sample_volume_ml] - Stock volume available (mL).
 * @param {number} [input.current_volume_ml] - Stock volume available (mL). 1.0 mL when no volume is given.
 * @param {number} [input.pellet_dead_volume_ul=0] - Residual volume left on the pellet after a spin (µL).
 * @param {string} [input.cell_profile="cell_line"] - Sample profile ("cell_line", "nuclei", etc.).
 * @param {boolean} [input.viability_applicable=true] - When false (or cell_profile === "nuclei"), forces total-count basis.
 * @param {number|null} [input.concentration_ci95_low=null] - Optional lower 95% CI on concentration (cells/mL).
 * @param {number|null} [input.concentration_ci95_high=null] - Optional upper 95% CI on concentration (cells/mL).
 * @param {number|null} [input.included_total=null] - Optional number of counted cells/nuclei for low-N uncertainty propagation.
 */
export function computeSingleCellLoading({
  concentration_per_ml,
  viability_percent = null,
  use_live_only = true,
  target_recovery = 10000,
  capture_efficiency,
  max_sample_volume_ul,
  preset = "3p_v3.1",
  stock_volume_ul,
  sample_volume_ml,
  current_volume_ml,
  pellet_dead_volume_ul = 0,
  cell_profile = "cell_line",
  viability_applicable = true,
  concentration_ci95_low = null,
  concentration_ci95_high = null,
  included_total = null,
} = {}) {
  const presetCfg = CHROMIUM_PRESETS[preset] || CHROMIUM_PRESETS["3p_v3.1"];
  const eff =
    capture_efficiency !== undefined && capture_efficiency !== null
      ? finiteNumber(capture_efficiency, presetCfg.capture_efficiency)
      : presetCfg.capture_efficiency;
  const maxVolUl =
    max_sample_volume_ul !== undefined && max_sample_volume_ul !== null
      ? finiteNumber(max_sample_volume_ul, presetCfg.max_cell_plus_diluent_ul)
      : presetCfg.max_cell_plus_diluent_ul;
  const minPipetteUl = presetCfg.min_pipette_volume_ul;

  const rawConc = Math.max(0, finiteNumber(concentration_per_ml, 0));
  const viability = optionalPercent(viability_percent);
  const isNuclei = String(cell_profile || "cell_line").toLowerCase() === "nuclei";
  const viabilityApplicable = viability_applicable !== false && !isNuclei;
  const liveBasis = viabilityApplicable && Boolean(use_live_only) && viability !== null;
  const targetRecovery = Math.max(0, finiteNumber(target_recovery, 10000));
  const stockVolUl = resolveStockVolumeUl(stock_volume_ul, sample_volume_ml, current_volume_ml);
  const deadVolUl = Math.max(0, finiteNumber(pellet_dead_volume_ul, 0));

  const effectiveConcPerMl = rawConc * (liveBasis ? viability / 100 : 1);
  const cellsPerUl = effectiveConcPerMl / 1000;
  const cellsToLoad = eff > 0 ? Math.round(targetRecovery / eff) : 0;
  const availableCells = cellsPerUl * stockVolUl;
  // Dead cells ride along when the volume is set by viable cells; otherwise every counted cell/nucleus is in cellsToLoad.
  const totalPerCounted = liveBasis ? (viability > 0 ? 100 / viability : null) : 1;
  const totalCellsToLoad = totalPerCounted === null ? null : Math.round(cellsToLoad * totalPerCounted);
  const multipletPct = (targetRecovery / 1000) * presetCfg.multiplet_pct_per_1k;
  const win = chromiumWindow(presetCfg, targetRecovery);
  const entityPlural = isNuclei ? "nuclei" : "cells";
  const suspensionLabel = isNuclei ? "nuclei suspension" : "cell suspension";
  const unitPerUl = isNuclei ? "nuclei/µL" : "cells/µL";
  const windowLabel = `${formatCount(win.min)} to ${formatCount(win.max)} ${unitPerUl}`;
  const cellWord = isNuclei ? "nuclei" : liveBasis ? "viable cells" : "cells";

  const warnings = [];
  if (viabilityApplicable) {
    if (viability === null) {
      warnings.push(
        "Viability unknown (grayscale image); verify >=70% viability before loading 10x Chromium."
      );
    } else {
      if (viability < 70) {
        warnings.push(
          `Critical: viability is ${round(viability, 1)}% (< 70% threshold). Low viability elevates ambient RNA and degrades 10x single-cell library quality; remove dead cells before loading.`
        );
      }
      if (viability < 90 && viability > 0) {
        warnings.push(
          liveBasis
            ? `Viability is ${round(viability, 1)}% (< 90%): dead cells raise the total loaded to ${formatCount(totalCellsToLoad)}, so the actual multiplet rate can reach ~${round(multipletPct * totalPerCounted, 1)}% instead of ~${round(multipletPct, 1)}%.`
            : `Viability is ${round(viability, 1)}% (< 90%): only ~${formatCount((cellsToLoad * viability) / 100)} of ${formatCount(cellsToLoad)} loaded cells are viable. Dead cells still form multiplets, so loading more to compensate increases the actual multiplet rate.`
        );
      }
    }
  }
  if (targetRecovery > presetCfg.max_recommended_recovery) {
    warnings.push(
      `Target recovery (${formatCount(targetRecovery)}) exceeds standard ${presetCfg.name} guideline (${formatCount(presetCfg.max_recommended_recovery)}).`
    );
  }

  // Low-N counting uncertainty propagation onto expected recovered cells/nuclei (counting error only).
  const nIncluded =
    included_total !== null && included_total !== undefined && included_total !== ""
      ? finiteNumber(included_total, NaN)
      : null;
  const ciLowIn =
    concentration_ci95_low !== null && concentration_ci95_low !== undefined && concentration_ci95_low !== ""
      ? finiteNumber(concentration_ci95_low, NaN)
      : null;
  const ciHighIn =
    concentration_ci95_high !== null && concentration_ci95_high !== undefined && concentration_ci95_high !== ""
      ? finiteNumber(concentration_ci95_high, NaN)
      : null;
  const hasExplicitCi =
    ciLowIn !== null && ciHighIn !== null && Number.isFinite(ciLowIn) && Number.isFinite(ciHighIn) && ciLowIn >= 0 && ciHighIn >= ciLowIn;
  const isLowN = nIncluded !== null && Number.isFinite(nIncluded) && nIncluded > 0 && nIncluded < 100;
  const explicitLooksLowN =
    nIncluded === null && hasExplicitCi && rawConc > 0 && (ciHighIn - ciLowIn) / (2 * rawConc) > 0.196;

  let recoveryCiLow = null;
  let recoveryCiHigh = null;
  let recoveryUncertaintyNote = null;
  if ((isLowN || explicitLooksLowN) && targetRecovery > 0 && rawConc > 0) {
    let ratioLow;
    let ratioHigh;
    if (hasExplicitCi) {
      ratioLow = ciLowIn / rawConc;
      ratioHigh = ciHighIn / rawConc;
    } else {
      const [loCnt, hiCnt] = garwoodPoissonCi95(nIncluded);
      ratioLow = loCnt / nIncluded;
      ratioHigh = hiCnt / nIncluded;
    }
    recoveryCiLow = Math.max(0, Math.round(targetRecovery * ratioLow));
    recoveryCiHigh = Math.max(recoveryCiLow, Math.round(targetRecovery * ratioHigh));
    const countTag = isLowN ? ` (N = ${Math.round(nIncluded)})` : "";
    recoveryUncertaintyNote = `Low-N counting uncertainty${countTag}: expected recovery ~${formatCount(recoveryCiLow)} to ${formatCount(recoveryCiHigh)} ${entityPlural} (95% CI, counting error only).`;
    warnings.push(recoveryUncertaintyNote);
  }

  const result = (fields) => {
    const { text, ...rest } = fields;
    return {
      preset: presetCfg.id,
      preset_name: presetCfg.name,
      diluent: presetCfg.diluent,
      cells_per_ul: round(cellsPerUl, 3),
      cells_to_load: cellsToLoad,
      total_cells_to_load: totalCellsToLoad,
      available_cells: Math.round(availableCells),
      stock_volume_ul: round(stockVolUl, 3),
      cell_suspension_ul: null,
      diluent_ul: null,
      water_ul: null,
      max_sample_volume_ul: round(maxVolUl, 3),
      max_cell_plus_diluent_ul: round(maxVolUl, 3),
      feasible: false,
      recommended_action: "insufficient",
      needs_adjustment: false,
      adjusted_concentration_cells_per_ul: null,
      adjusted_cell_suspension_ul: null,
      adjusted_diluent_ul: null,
      recommended_dilution_factor: 1,
      recommended_concentration_factor: 1,
      recommended_resuspend_volume_ul: null,
      recommended_buffer_to_add_ul: null,
      optimal_window_cells_per_ul: [win.min, win.max],
      estimated_multiplet_pct: round(multipletPct, 2),
      recovery_ci95_low: recoveryCiLow,
      recovery_ci95_high: recoveryCiHigh,
      recovery_uncertainty_note: recoveryUncertaintyNote,
      ...rest,
      warnings,
      guidance: text,
      recommendation_text: text,
    };
  };

  const inputProblems = [];
  if (cellsPerUl <= 0) inputProblems.push(`Effective ${isNuclei ? "nuclei" : "cell"} concentration is 0 ${unitPerUl}.`);
  if (eff <= 0) inputProblems.push("Capture efficiency must be greater than 0.");
  if (maxVolUl <= 0) inputProblems.push("Max sample volume must be greater than 0 µL.");
  if (eff > 0 && cellsToLoad <= 0) inputProblems.push(`Target recovery must be greater than 0 ${entityPlural}.`);
  if (stockVolUl <= 0) inputProblems.push("Stock volume must be greater than 0 µL.");
  if (inputProblems.length) {
    warnings.push(...inputProblems);
    return result({ text: `Cannot calculate loading: ${inputProblems[0]}` });
  }

  // Volumes for one reaction from a stock at the given concentration.
  const volumesAt = (concPerUl) => {
    const raw = cellsToLoad / concPerUl;
    return { raw, cells: round(raw, 1), diluent: round(Math.max(0, maxVolUl - raw), 1) };
  };
  const diluentInline = presetCfg.diluent === "PBS" ? "PBS" : "nuclease-free water";
  const waterCaution = presetCfg.diluent === "PBS" ? "" : ` DO NOT add water directly to ${entityPlural}.`;
  const warnLowTransfer = (rawUl) => {
    if (rawUl < LOW_TRANSFER_VOLUME_UL - 1e-9) {
      warnings.push(
        `${isNuclei ? "Nuclei" : "Cell"} suspension transfer (${round(rawUl, 2)} µL) is below ${LOW_TRANSFER_VOLUME_UL.toFixed(1)} µL; pipetting variability may shift the number of ${entityPlural} loaded.`
      );
    }
  };

  const stock = volumesAt(cellsPerUl);

  if (availableCells < cellsToLoad * (1 - 1e-9)) {
    const maxRecovery = Math.floor(availableCells * eff);
    warnings.push(
      `Insufficient ${entityPlural}: ${formatCount(availableCells)} ${cellWord} in ${round(stockVolUl, 1)} µL stock, ${formatCount(cellsToLoad)} needed (${round(stock.raw, 1)} µL at the current concentration).`
    );
    return result({
      text: `Insufficient ${entityPlural}: the stock holds ${formatCount(availableCells)} ${cellWord} but ${formatCount(cellsToLoad)} are needed. Lower target recovery to ${formatCount(maxRecovery)} or less, or collect more ${entityPlural}.`,
    });
  }

  // The fewest cells/µL that still fits the reaction; only matters above the window for very high targets.
  const minLoadableConc = Math.ceil(cellsToLoad / maxVolUl - 1e-9);
  // One goal for both directions: the window target, eased toward the window minimum when that keeps the transfer
  // above the pipetting minimum. Never outside the window just to gain volume.
  const goalConc = Math.max(win.min, minLoadableConc, Math.min(win.target, Math.floor(cellsToLoad / minPipetteUl)));
  const upperConc = Math.max(win.max, minLoadableConc);
  const exceedsVolume = stock.raw > maxVolUl + 1e-9;

  if (exceedsVolume || cellsPerUl < win.min) {
    if (exceedsVolume) {
      warnings.push(
        `Required ${suspensionLabel} (${round(stock.raw, 1)} µL) exceeds max sample volume (${round(maxVolUl, 1)} µL).`
      );
    }
    if (cellsPerUl < win.min) {
      warnings.push(`Stock concentration (${round(cellsPerUl, 1)} ${unitPerUl}) is below the optimal ${windowLabel} window.`);
    }

    // The pellet cannot be resuspended in less than its own dead volume.
    const resuspendUl = Math.max(availableCells / goalConc, deadVolUl);
    const reachableConc = availableCells / resuspendUl;
    if (reachableConc < minLoadableConc || reachableConc <= cellsPerUl) {
      warnings.push(
        `Pellet dead volume (${round(deadVolUl, 1)} µL) limits the resuspended stock to ${round(reachableConc, 1)} ${unitPerUl}.`
      );
      return result({
        text: `Insufficient ${entityPlural} to concentrate: ${formatCount(availableCells)} ${cellWord} in ${round(deadVolUl, 1)} µL pellet dead volume reach only ${formatCount(reachableConc)} ${unitPerUl}. Collect more ${entityPlural}, reduce residual supernatant, or lower target recovery.`,
      });
    }
    if (reachableConc < win.min) {
      warnings.push(
        `Pellet dead volume (${round(deadVolUl, 1)} µL) limits the resuspended stock to ${round(reachableConc, 1)} ${unitPerUl}, below the optimal window.`
      );
    }
    if (availableCells < cellsToLoad * SPIN_LOSS_FACTOR) {
      warnings.push(
        `Spin loss risk: ${formatCount(availableCells)} ${cellWord} is less than ${SPIN_LOSS_FACTOR}x the ${formatCount(cellsToLoad)} needed; losses during centrifugation may leave too few ${entityPlural}.`
      );
    }

    const adjusted = volumesAt(reachableConc);
    warnLowTransfer(adjusted.raw);
    const factor = round(reachableConc / cellsPerUl, 2);
    const bufferUl = round(resuspendUl - deadVolUl, 1);
    const pelletStep =
      deadVolUl > 0
        ? `add ${bufferUl.toFixed(1)} µL ${CELL_STOCK_BUFFER} to the pellet (${round(deadVolUl, 1)} µL residual, ${round(resuspendUl, 1)} µL final)`
        : `resuspend pellet in ${bufferUl.toFixed(1)} µL ${CELL_STOCK_BUFFER}`;
    return result({
      feasible: !exceedsVolume,
      recommended_action: "concentrate",
      needs_adjustment: true,
      adjusted_concentration_cells_per_ul: round(reachableConc, 1),
      adjusted_cell_suspension_ul: adjusted.cells,
      adjusted_diluent_ul: adjusted.diluent,
      recommended_concentration_factor: factor,
      recommended_resuspend_volume_ul: round(resuspendUl, 2),
      recommended_buffer_to_add_ul: bufferUl,
      text: `Concentrate ${factor}x: spin down ${round(stockVolUl / 1000, 3)} mL and ${pelletStep}. After concentrating to ${formatCount(reachableConc)} ${unitPerUl} (recount to confirm): add ${adjusted.diluent.toFixed(1)} µL ${diluentInline} to Master Mix, then add ${adjusted.cells.toFixed(1)} µL ${entityPlural}.${waterCaution}`,
    });
  }

  const belowPipette = stock.raw < minPipetteUl - 1e-9 && cellsPerUl > goalConc;

  if (belowPipette || cellsPerUl > upperConc) {
    if (belowPipette) {
      warnings.push(
        `Required ${suspensionLabel} (${round(stock.raw, 2)} µL) is below the ${minPipetteUl.toFixed(1)} µL minimum accurate pipetting volume.`
      );
    }
    if (cellsPerUl > upperConc) {
      warnings.push(`Stock concentration (${round(cellsPerUl, 1)} ${unitPerUl}) exceeds the optimal ${windowLabel} window.`);
    }
    const adjusted = volumesAt(goalConc);
    warnLowTransfer(adjusted.raw);
    const factor = round(cellsPerUl / goalConc, 2);
    return result({
      feasible: !belowPipette,
      recommended_action: "dilute",
      needs_adjustment: true,
      adjusted_concentration_cells_per_ul: goalConc,
      adjusted_cell_suspension_ul: adjusted.cells,
      adjusted_diluent_ul: adjusted.diluent,
      recommended_dilution_factor: factor,
      text: `Dilute ${factor}x with ${CELL_STOCK_BUFFER} (1 part ${entityPlural} + ${round(factor - 1, 2)} parts buffer). After diluting to ${formatCount(goalConc)} ${unitPerUl} (recount to confirm): add ${adjusted.diluent.toFixed(1)} µL ${diluentInline} to Master Mix, then add ${adjusted.cells.toFixed(1)} µL ${entityPlural}.${waterCaution}`,
    });
  }

  warnLowTransfer(stock.raw);
  return result({
    cell_suspension_ul: stock.cells,
    diluent_ul: stock.diluent,
    water_ul: stock.diluent,
    feasible: true,
    recommended_action: "ready",
    text: `Add ${stock.diluent.toFixed(1)} µL ${diluentInline} to Master Mix${waterCaution ? " first" : ""}, then add ${stock.cells.toFixed(1)} µL ${suspensionLabel}.${waterCaution} Loads ${formatCount(cellsToLoad)} ${cellWord}.`,
  });
}

// ---------- 2b. Low-Count Bench Advisor & Chamber Working Range ----------

/**
 * Cheapest-first bench advice when counted cells are below 100 (Poisson CV > 10%).
 *
 * Returns ordered options:
 * (a) Count more equal squares (counting error only)
 * (b) Use a lower dilution if dilution_factor > 1.25
 * (c) Concentrate by centrifugation (reusing computeResuspensionPlan), noting that the
 *     recount describes the concentrated tube and centrifugation loses some cells.
 *
 * @param {object} input
 * @param {number} input.included_total - Number of cells/nuclei counted so far.
 * @param {number} [input.squares_counted=1] - Number of squares already counted.
 * @param {number} [input.counted_area_mm2=1.0] - Counted area in mm^2.
 * @param {number} [input.chamber_depth_mm=0.1] - Chamber depth in mm.
 * @param {number} [input.dilution_factor=1.0] - Dilution factor applied before loading.
 * @param {number} [input.concentration_per_ml] - Measured stock concentration (cells/mL).
 * @param {number} [input.current_volume_ml=1.0] - Available sample volume in mL.
 * @param {number} [input.pellet_dead_volume_ul=0] - Residual pellet volume in µL.
 * @param {string} [input.cell_profile="cell_line"] - Sample profile ("cell_line", "nuclei", etc.).
 */
export function computeLowCountAdvice({
  included_total,
  squares_counted = 1,
  counted_area_mm2 = 1.0,
  chamber_depth_mm = 0.1,
  dilution_factor = 1.0,
  concentration_per_ml,
  current_volume_ml = 1.0,
  pellet_dead_volume_ul = 0,
  cell_profile = "cell_line",
} = {}) {
  const n = Math.max(0, Math.round(finiteNumber(included_total, 0)));
  const squaresCounted = Math.max(1, Math.round(finiteNumber(squares_counted, 1)));
  const areaMm2 = Math.max(0, finiteNumber(counted_area_mm2, 0));
  const depthMm = Math.max(0, finiteNumber(chamber_depth_mm, 0));
  const dilution = Math.max(0, finiteNumber(dilution_factor, 1.0));
  const currentVolMl = Math.max(0, finiteNumber(current_volume_ml, 1.0));
  const deadVolUl = Math.max(0, finiteNumber(pellet_dead_volume_ul, 0));
  const isNuclei = String(cell_profile || "cell_line").toLowerCase() === "nuclei";
  const entityPlural = isNuclei ? "nuclei" : "cells";

  const derivedConc =
    n > 0 && areaMm2 > 0 && depthMm > 0 && dilution > 0 ? (n * 1000 * dilution) / (areaMm2 * depthMm) : 0;
  const rawConc = finiteNumber(concentration_per_ml, NaN);
  const conc = Number.isFinite(rawConc) && rawConc > 0 ? rawConc : derivedConc;

  const currentCvPct = n > 0 ? round(100 / Math.sqrt(n), 2) : null;
  const needsAdvice = n < 100;
  const extraEqualSquares = n > 0 ? Math.max(0, Math.ceil(100 / n) - 1) : null;
  const extraIndividualSquares = n > 0 ? Math.max(0, Math.ceil((100 - n) / (n / squaresCounted))) : null;

  const targetConcFor100 =
    areaMm2 > 0 && depthMm > 0 && dilution > 0 ? (100 * 1000 * dilution) / (areaMm2 * depthMm) : 0;
  const concentrationFoldRaw = conc > 0 && targetConcFor100 > 0 ? targetConcFor100 / conc : null;
  const concentrationFold = concentrationFoldRaw !== null ? round(concentrationFoldRaw, 2) : null;

  const options = [];
  let lowerDilution = null;
  let spinDown = null;

  if (needsAdvice) {
    // (a) Cheapest: count more equal squares (counting error only)
    if (extraEqualSquares !== null && extraEqualSquares > 0) {
      const squareNote =
        squaresCounted > 1
          ? `Count ${extraEqualSquares} more equal ${squaresCounted}-square set(s) (${extraIndividualSquares} individual squares) to reach >=100 ${entityPlural} (<=10% CV, counting error only).`
          : `Count ${extraEqualSquares} more equal square(s) to reach >=100 ${entityPlural} (<=10% CV, counting error only).`;
      options.push({
        kind: "count_more_squares",
        extra_equal_squares: extraEqualSquares,
        extra_individual_squares: extraIndividualSquares,
        target_cv_percent: 10,
        basis: "counting error only",
        summary: squareNote,
      });
    } else if (n === 0) {
      options.push({
        kind: "count_more_squares",
        extra_equal_squares: null,
        extra_individual_squares: null,
        target_cv_percent: 10,
        basis: "counting error only",
        summary: `Zero ${entityPlural} counted; scan additional squares or confirm sample loading (counting error only).`,
      });
    }

    // (b) Lower dilution if dilution_factor > 1.25
    if (dilution > 1.25) {
      const idealDilution = n > 0 ? dilution * (n / 100) : 1.0;
      const suggestedDilution = round(clamp(idealDilution, 1.0, dilution), 2);
      const expectedCount = n > 0 ? Math.round(n * (dilution / suggestedDilution)) : null;
      lowerDilution = {
        current_dilution_factor: round(dilution, 2),
        suggested_dilution_factor: suggestedDilution,
        expected_count: expectedCount,
        summary:
          expectedCount !== null
            ? `Reduce dilution from ${round(dilution, 2)}x to ${suggestedDilution}x to raise the expected count to ~${expectedCount} ${entityPlural}.`
            : `Reduce dilution from ${round(dilution, 2)}x to ${suggestedDilution}x and recount.`,
      };
      options.push({ kind: "lower_dilution", ...lowerDilution });
    }

    // (c) Spin-down concentration fold reusing computeResuspensionPlan
    if (concentrationFoldRaw !== null && concentrationFoldRaw > 1 && targetConcFor100 > 0) {
      const resuspensionPlan =
        currentVolMl > 0
          ? computeResuspensionPlan({
              concentration_per_ml: conc,
              current_volume_ml: currentVolMl,
              viability_percent: null,
              use_live_only: false,
              viability_applicable: false,
              cell_profile,
              target_concentration_per_ml: targetConcFor100,
              pellet_dead_volume_ul: deadVolUl,
            })
          : null;
      const caveat = `Note: the new count describes the concentrated tube, and centrifugation loses some ${entityPlural}.`;
      spinDown = {
        concentration_fold: concentrationFold,
        target_concentration_per_ml: round(targetConcFor100, 1),
        resuspension_plan: resuspensionPlan,
        note: caveat,
        summary: resuspensionPlan
          ? `Concentrate ${concentrationFold}x (${round(resuspendVolText(resuspensionPlan), 1)} µL final volume) to reach ~100 ${entityPlural} per counted area. ${caveat}`
          : `Concentrate ${concentrationFold}x to reach ~100 ${entityPlural} per counted area. ${caveat}`,
      };
      options.push({ kind: "spin_down", ...spinDown });
    }
  }

  return {
    needs_advice: needsAdvice,
    included_total: n,
    current_cv_percent: currentCvPct,
    extra_equal_squares: extraEqualSquares,
    extra_individual_squares: extraIndividualSquares,
    lower_dilution: lowerDilution,
    concentration_fold: concentrationFold,
    spin_down: spinDown,
    options,
  };
}

function resuspendVolText(plan) {
  return plan ? plan.resuspend_volume_ul : 0;
}

/**
 * Estimates the practical working concentration range of a counting chamber configuration.
 *
 * Lower bounds use exact N * 1000 * dilution / (area * depth) for N = 30 (severe low-count floor)
 * and N = 100 (<=10% Poisson CV target). Upper caution uses 15% geometric area packing:
 * 0.15 / (pi * (d_mm / 2)^2) * (1000 / depth) * dilution.
 *
 * @param {object} input
 * @param {number} input.chamber_depth_mm - Chamber depth in mm (e.g. 0.1 for Neubauer).
 * @param {number} input.counted_area_mm2 - Counted area in mm^2 (e.g. 1.0 or 4.0).
 * @param {number} input.dilution_factor - Sample dilution factor (e.g. 2.0).
 * @param {number} [input.median_diameter_um=14] - Typical cell/nucleus diameter in µm.
 */
export function computeChamberWorkingRange({
  chamber_depth_mm,
  counted_area_mm2,
  dilution_factor,
  median_diameter_um = 14,
} = {}) {
  const depth = finiteNumber(chamber_depth_mm, 0);
  const area = finiteNumber(counted_area_mm2, 0);
  const dilution = finiteNumber(dilution_factor, 0);
  const diamUm = finiteNumber(median_diameter_um, 14);

  if (depth <= 0 || area <= 0 || dilution <= 0 || diamUm <= 0) {
    return {
      n30_cells_per_ml: 0,
      n100_cells_per_ml: 0,
      upper_caution_cells_per_ml: 0,
      packing_caution: PACKING_CAUTION,
      note: "Estimated upper limit",
    };
  }

  const perCell = (1000 * dilution) / (area * depth);
  const dMm = diamUm / 1000;
  const cellAreaMm2 = Math.PI * (dMm / 2) ** 2;
  const upperCaution = (PACKING_CAUTION / cellAreaMm2) * (1000 / depth) * dilution;

  return {
    n30_cells_per_ml: round(30 * perCell, 1),
    n100_cells_per_ml: round(100 * perCell, 1),
    upper_caution_cells_per_ml: round(upperCaution, 1),
    packing_caution: PACKING_CAUTION,
    note: "Estimated upper limit",
  };
}

// ---------- 3. Automatic Passage Doubling Time (Td) & Growth Curves ----------

// Only explicitly labelled tokens are stripped. Bare numbers and single letters are part of many cell line
// names (MCF-7, PC-3, T24, Schneider S2) and must keep lines apart.
const ISO_DATE = "(?:19|20)\\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\\d|3[01])";
const LABELLED_TOKEN = `(?:(?!p53$|p53\\))(?:p|pass|passage)\\s*#?\\d+|(?:rep|replicate)\\s*#?\\d+|day\\s*#?\\d+|\\d+\\s*(?:h|hr|hrs)|${ISO_DATE})`;
const TRAILING_TOKEN_PATTERNS = [
  // Parenthetical: "(P4)", "(Day 2)", "(rep 1)", "(48h)"
  new RegExp(`\\s*\\(${LABELLED_TOKEN}\\)$`, "i"),
  // Delimited: "_P12", " rep2", "_Day3", "_48h", "_2026-12-22"
  new RegExp(`[\\s_\\-.]+${LABELLED_TOKEN}$`, "i"),
];
// Zero-padded photo index: "_01" to "_09". "_10" is left alone because it could be MCF_10.
const PADDED_INDEX = /_0\d$/;
// "Clone_01" and "Clone_02" are different biology, not repeat counts.
const IDENTITY_STEM = /(?:^|[\s_\-.])(?:clone|donor|patient|subject|mouse|animal|line|sample|well|plate|flask|tube|condition|group)$/i;
// Names assigned by the app or a camera say nothing about which culture was counted.
const AUTO_NAME = /^(?:(?:capture|photo|sample)(?:[\s_\-]*\d.*|_.*)?|(?:img|image|dsc|dscn|pxl)[\s_\-]*\d.*|untitled)$/i;

const REPLICATE_WINDOW_HOURS = 1;
const SPLIT_RATIO_NOTE = "Enter split ratio to compute doubling time across passages";

/**
 * Strips trailing labelled passage, replicate, day, hour or date tokens, and a zero-padded "_01" index,
 * to group longitudinal counts belonging to the same cell line.
 *
 * Examples:
 * - "HEK293_01" → "HEK293"
 * - "HeLa_P4_rep2" → "HeLa"
 * - "CHO-K1_Day3" → "CHO-K1"
 * - "MCF-7", "MCF-10", "Clone_1" and "Donor 2" are unchanged
 */
export function normalizeCellLinePrefix(name) {
  const raw = String(name ?? "").trim();
  if (!raw) return "Untitled";

  let current = raw;
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of TRAILING_TOKEN_PATTERNS) {
      const next = current.replace(pattern, "").trim();
      if (next && next !== current) {
        current = next;
        changed = true;
      }
    }
    const stem = current.replace(PADDED_INDEX, "").trim();
    if (stem && stem !== current && !IDENTITY_STEM.test(stem)) {
      current = stem;
      changed = true;
    }
  }
  return current;
}

function passageNumber(name) {
  const m = /(?:^|[\s_\-.(])(?:p|pass|passage)\s*#?(\d+)(?=$|[\s_\-.)])/i.exec(name);
  return m ? Number(m[1]) : null;
}

function firstPositive(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return finiteNumber(v, 0) > 0 ? Number(v) : null;
  }
  return null;
}

function extractRecordMetrics(record) {
  const summary = record?.analysis?.summary || record?.summary || {};
  const totalConc = finiteNumber(summary.concentration_per_ml ?? record?.concentration_per_ml ?? NaN, NaN);
  const viability =
    summary.fluorescence || summary.viability_available === false
      ? null
      : optionalPercent(summary.viability_percent ?? record?.viability_percent);
  const sources = [record, record?.metadata, record?.analysis, summary];

  return {
    totalConc,
    viability,
    // null means "not recorded", which is different from an explicit 1 ("not split")
    splitRatio: firstPositive(...sources.map((s) => s?.split_ratio)),
    seededConc: firstPositive(...sources.map((s) => s?.seeded_concentration_per_ml)),
  };
}

const mean = (values) => values.reduce((acc, v) => acc + v, 0) / values.length;
const compatible = (a, b) => a === null || b === null || a === b;

/**
 * Averages counts taken less than `windowHours` after the first one into a single timepoint. Counts that record
 * a different passage, split or seeding density are kept apart: they are not replicates.
 */
function mergeReplicates(items, windowHours) {
  const clusters = [];
  for (const item of items) {
    const c = clusters[clusters.length - 1];
    if (
      c &&
      (item.ts - c.items[0].ts) / 3600000 < windowHours &&
      compatible(c.passage, item.passage) &&
      compatible(c.splitRatio, item.splitRatio) &&
      compatible(c.seededConc, item.seededConc)
    ) {
      c.items.push(item);
      c.passage ??= item.passage;
      c.splitRatio ??= item.splitRatio;
      c.seededConc ??= item.seededConc;
    } else {
      clusters.push({
        items: [item],
        passage: item.passage,
        splitRatio: item.splitRatio,
        seededConc: item.seededConc,
      });
    }
  }
  return clusters.map((c) => {
    const first = c.items[0];
    const viabs = c.items.map((i) => i.viability).filter((v) => v !== null);
    const ts = mean(c.items.map((i) => i.ts));
    return {
      ...c,
      ids: c.items.map((i) => i.rec.id ?? null),
      displayName: first.displayName,
      ts,
      createdAt: c.items.length === 1 ? first.rec.created_at : new Date(ts).toISOString(),
      conc: mean(c.items.map((i) => i.conc)),
      viability: viabs.length ? mean(viabs) : null,
    };
  });
}

/**
 * True when counts go up and down in a way that only unrecorded passaging explains: a rise after a drop, a drop
 * of 2x or more, or a culture hovering within one doubling. A growth curve with a small lag-phase dip or a
 * plateau is not flagged.
 */
function looksPassaged(timepoints) {
  let rose = false;
  let dropped = false;
  let realDrop = false;
  let sawtooth = false;
  let bigDrop = false;
  for (let i = 1; i < timepoints.length; i++) {
    if (timepoints[i].splitRatio !== null || timepoints[i].seededConc !== null) continue;
    const ratio = timepoints[i].conc / timepoints[i - 1].conc;
    if (ratio > 1) {
      rose = true;
      if (realDrop) sawtooth = true;
    } else if (ratio < 1) {
      dropped = true;
      if (rose || ratio < 0.8) realDrop = true;
      if (ratio <= 0.5) bigDrop = true;
    }
  }
  if (!rose || !dropped) return false;
  const concs = timepoints.map((t) => t.conc);
  return sawtooth || bigDrop || Math.max(...concs) / Math.min(...concs) < 2;
}

/**
 * Turns saved CytoCount History records into grouped growth curves, doubling times (Td),
 * and cumulative population doublings (PD).
 *
 * Counts within 1 h are averaged into one timepoint, so `count` is timepoints and `record_count` is records.
 * Td is null when there is no net growth or when an unrecorded split makes it unknowable; `notes` says why.
 *
 * @param {Array<object>} historyRecords - Saved CytoCount sample records.
 * @param {object} [options]
 * @param {string} [options.prefix=""] - Optional cell-line prefix filter.
 * @param {number} [options.min_interval_hours=1] - Minimum interval (hours) for Td calculation.
 * @param {boolean} [options.use_live_only=true] - Use viable concentration when every count in a series has viability.
 */
export function computeGrowthAnalytics(historyRecords, options = {}) {
  const records = Array.isArray(historyRecords) ? historyRecords : [];
  const prefixFilter = String(options.prefix || "").trim().toLowerCase();
  const minIntervalHours = Math.max(0, finiteNumber(options.min_interval_hours, 1));
  const useLiveOnly = options.use_live_only !== false;

  const grouped = new Map();
  let autoNamedCount = 0;

  for (let idx = 0; idx < records.length; idx++) {
    const rec = records[idx];
    if (!rec) continue;
    const ts = Date.parse(rec.created_at);
    if (!Number.isFinite(ts)) continue;

    const metrics = extractRecordMetrics(rec);
    if (!Number.isFinite(metrics.totalConc) || metrics.totalConc <= 0) continue;

    const displayName = String(rec.name || "Untitled").trim() || "Untitled";
    if (AUTO_NAME.test(displayName)) {
      autoNamedCount += 1;
      continue;
    }
    const normPrefix = normalizeCellLinePrefix(displayName);
    const key = normPrefix.toLowerCase();

    if (prefixFilter) {
      const nameLower = displayName.toLowerCase();
      if (key !== prefixFilter && !key.startsWith(prefixFilter) && !nameLower.startsWith(prefixFilter)) {
        continue;
      }
    }

    if (!grouped.has(key)) {
      grouped.set(key, { prefix: normPrefix, items: [] });
    }
    grouped.get(key).items.push({
      rec,
      ts,
      idx,
      displayName,
      passage: passageNumber(displayName),
      ...metrics,
    });
  }

  const allTds = [];
  const allViabs = [];
  const seriesList = [];

  for (const group of grouped.values()) {
    const notes = [];

    // One basis per series: comparing a viable count with a total count would fake growth.
    const withViability = group.items.filter((i) => i.viability !== null).length;
    const liveBasis = useLiveOnly && withViability === group.items.length;
    if (useLiveOnly && withViability > 0 && !liveBasis) {
      notes.push("Some counts have no viability; growth uses total cells");
    }
    const items = group.items
      .map((i) => ({ ...i, conc: liveBasis ? (i.totalConc * i.viability) / 100 : i.totalConc }))
      .filter((i) => i.conc > 0)
      .sort((a, b) => a.ts - b.ts || a.idx - b.idx);
    if (items.length < group.items.length) {
      notes.push(`${group.items.length - items.length} count(s) with 0 viable cells left out`);
    }
    if (!items.length) continue;

    const timepoints = mergeReplicates(items, REPLICATE_WINDOW_HOURS);
    const passaged = looksPassaged(timepoints);
    const t0 = timepoints[0].ts;
    const points = [];
    const intervals = [];
    const seriesTds = [];
    const seriesViabs = [];
    let cumulativePd = 0;
    let needsSplit = false;
    let noGrowth = false;

    for (let i = 0; i < timepoints.length; i++) {
      const item = timepoints[i];
      const tHours = (item.ts - t0) / 3600000;
      const log10Conc = Math.log10(item.conc);

      let dtHours = 0;
      let fold = null;
      let tdHours = null;
      let pd = 0;

      if (i > 0) {
        const prev = timepoints[i - 1];
        dtHours = (item.ts - prev.ts) / 3600000;

        if (dtHours >= minIntervalHours) {
          const recorded = item.splitRatio !== null || item.seededConc !== null;
          const newPassage = prev.passage !== null && item.passage !== null && item.passage > prev.passage;
          fold = item.seededConc !== null ? item.conc / item.seededConc : (item.conc / prev.conc) * (item.splitRatio ?? 1);

          if (!recorded && (passaged || (newPassage && fold < 2))) {
            // The dilution between these counts is unknown, so neither Td nor PD can be derived.
            needsSplit = true;
            fold = null;
            pd = null;
          } else {
            if (fold > 1) {
              tdHours = (dtHours * Math.LN2) / Math.log(fold);
              seriesTds.push(tdHours);
            } else {
              noGrowth = true;
            }
            pd = Math.log2(fold);
            cumulativePd += pd;
          }

          intervals.push({
            from_id: prev.ids[0],
            to_id: item.ids[0],
            from_label: prev.displayName,
            to_label: item.displayName,
            dt_hours: round(dtHours, 4),
            split_ratio: item.splitRatio,
            fold: fold !== null ? round(fold, 4) : null,
            doubling_time_hours: tdHours !== null ? round(tdHours, 4) : null,
            population_doublings: pd !== null ? round(pd, 4) : null,
            cumulative_pd: round(cumulativePd, 4),
          });
        }
      }

      if (item.viability !== null) {
        seriesViabs.push(item.viability);
        allViabs.push(item.viability);
      }

      points.push({
        id: item.ids[0],
        record_ids: item.ids,
        replicate_count: item.ids.length,
        label: item.displayName,
        created_at: item.createdAt,
        t_hours: round(tHours, 4),
        dt_hours: round(dtHours, 4),
        concentration_per_ml: round(item.conc, 4),
        log10_conc: round(log10Conc, 4),
        viability_percent: item.viability !== null ? round(item.viability, 2) : null,
        split_ratio: item.splitRatio,
        fold: fold !== null ? round(fold, 4) : null,
        td_hours: tdHours !== null ? round(tdHours, 4) : null,
        doubling_time_hours: tdHours !== null ? round(tdHours, 4) : null,
        population_doublings: pd !== null ? round(pd, 4) : null,
        cumulative_pd: round(cumulativePd, 4),
      });
    }

    if (needsSplit) notes.push(SPLIT_RATIO_NOTE);
    if (noGrowth) notes.push("No net growth in at least one interval; doubling time not calculated there");

    const lastPt = points[points.length - 1];
    // A culture that lost cells overall has no meaningful doubling time, even if one interval rose.
    const medTd = cumulativePd > 0 ? median(seriesTds) : null;
    if (medTd !== null) allTds.push(...seriesTds);

    seriesList.push({
      prefix: group.prefix,
      count: points.length,
      record_count: items.length,
      concentration_basis: liveBasis ? "viable" : "total",
      median_td_hours: medTd !== null ? round(medTd, 4) : null,
      mean_viability_percent: seriesViabs.length ? round(mean(seriesViabs), 2) : null,
      total_span_hours: round(lastPt.t_hours, 4),
      total_cumulative_pd: round(cumulativePd, 4),
      latest_concentration_per_ml: lastPt.concentration_per_ml,
      latest_created_at: lastPt.created_at,
      needs_split_ratio: needsSplit,
      notes,
      points,
      intervals,
    });
  }

  // Sort series by most recent record timestamp descending, then prefix alphabetically.
  seriesList.sort((a, b) => {
    const dt = Date.parse(b.latest_created_at) - Date.parse(a.latest_created_at);
    if (dt !== 0) return dt;
    return a.prefix.localeCompare(b.prefix);
  });

  const overallMedianTd = median(allTds);
  const maxSpan = seriesList.reduce((acc, s) => Math.max(acc, s.total_span_hours), 0);

  return {
    series: seriesList,
    series_count: seriesList.length,
    total_records: seriesList.reduce((acc, s) => acc + s.record_count, 0),
    excluded_auto_named: autoNamedCount,
    median_td_hours: overallMedianTd !== null ? round(overallMedianTd, 4) : null,
    mean_viability_percent: allViabs.length ? round(mean(allViabs), 2) : null,
    total_span_hours: round(maxSpan, 4),
    notes: [...new Set(seriesList.flatMap((s) => s.notes))],
    points: seriesList.length === 1 ? seriesList[0].points : [],
  };
}

// ---------- 4. Minimal Inline SVG Growth Curve Renderer ----------

let svgGradCounter = 0;

/**
 * Renders a crisp minimal inline SVG growth curve (log10 concentration + viability dots)
 * styled in Apple Pro neutral light/dark palettes with zero external libraries.
 *
 * @param {object|Array} series - A single series object from computeGrowthAnalytics, a points array,
 *   or the full computeGrowthAnalytics result (uses series[0]).
 * @param {object} [options]
 * @param {number} [options.width=320]
 * @param {number} [options.height=136]
 * @param {"light"|"dark"} [options.theme="light"]
 */
export function renderGrowthSparklineSVG(series, { width = 320, height = 136, theme = "light" } = {}) {
  const W = Math.max(100, Math.round(finiteNumber(width, 320)));
  const H = Math.max(60, Math.round(finiteNumber(height, 136)));
  const isDark = theme === "dark";

  const palette = isDark
    ? {
        bg: "#1b1b1e",
        border: "rgba(255,255,255,0.08)",
        grid: "rgba(255,255,255,0.08)",
        text: "#8e8e93",
        title: "#f5f5f7",
        line: "#f5f5f7",
        areaTop: "rgba(245,245,247,0.14)",
        areaBottom: "rgba(245,245,247,0.0)",
        live: "#30d158",
        warn: "#ff9f0a",
        dead: "#ff453a",
        neutral: "#0a84ff",
        dotStroke: "#1b1b1e",
      }
    : {
        bg: "#ffffff",
        border: "rgba(0,0,0,0.08)",
        grid: "rgba(0,0,0,0.07)",
        text: "#6e6e73",
        title: "#1d1d1f",
        line: "#1d1d1f",
        areaTop: "rgba(29,29,31,0.10)",
        areaBottom: "rgba(29,29,31,0.0)",
        live: "#248a3d",
        warn: "#b25000",
        dead: "#d70015",
        neutral: "#0071e3",
        dotStroke: "#ffffff",
      };

  // Unwrap input flexibly
  let targetSeries = series;
  if (series && !Array.isArray(series) && Array.isArray(series.series)) {
    targetSeries = series.series[0] || null;
  }
  const rawPoints = Array.isArray(targetSeries)
    ? targetSeries
    : Array.isArray(targetSeries?.points)
      ? targetSeries.points
      : [];

  const validPoints = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const p = rawPoints[i];
    if (!p) continue;
    const t = finiteNumber(p.t_hours, NaN);
    let y = finiteNumber(p.log10_conc, NaN);
    const conc = finiteNumber(p.concentration_per_ml, NaN);
    if (!Number.isFinite(y) && Number.isFinite(conc) && conc > 0) {
      y = Math.log10(conc);
    }
    if (!Number.isFinite(t) || !Number.isFinite(y)) continue;
    validPoints.push({
      t,
      y,
      conc: Number.isFinite(conc) && conc > 0 ? conc : 10 ** y,
      viab: p.viability_percent !== null && p.viability_percent !== undefined && Number.isFinite(Number(p.viability_percent))
        ? clamp(Number(p.viability_percent), 0, 100)
        : null,
      td: p.td_hours !== null && p.td_hours !== undefined && Number.isFinite(Number(p.td_hours))
        ? Number(p.td_hours)
        : null,
      label: String(p.label || `Point ${i + 1}`),
    });
  }

  const fontStack = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', sans-serif";
  const prefixLabel = !Array.isArray(targetSeries) && targetSeries?.prefix ? String(targetSeries.prefix) : "";
  const medianTd =
    !Array.isArray(targetSeries) &&
    targetSeries?.median_td_hours !== null &&
    targetSeries?.median_td_hours !== undefined &&
    Number.isFinite(Number(targetSeries.median_td_hours))
      ? Number(targetSeries.median_td_hours)
      : null;

  if (!validPoints.length) {
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Growth curve (no data)">`,
      `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="${palette.bg}" stroke="${palette.border}" />`,
      `<text x="${round(W / 2, 2)}" y="${round(H / 2 + 4, 2)}" text-anchor="middle" font-family="${fontStack}" font-size="11" fill="${palette.text}">No growth data</text>`,
      `</svg>`,
    ].join("");
  }

  const padTop = prefixLabel || medianTd !== null ? 24 : 14;
  const padBottom = 22;
  const padLeft = 46;
  const padRight = 14;
  const plotW = Math.max(20, W - padLeft - padRight);
  const plotH = Math.max(20, H - padTop - padBottom);

  let tMin = validPoints[0].t;
  let tMax = validPoints[0].t;
  let yMin = validPoints[0].y;
  let yMax = validPoints[0].y;
  for (const p of validPoints) {
    if (p.t < tMin) tMin = p.t;
    if (p.t > tMax) tMax = p.t;
    if (p.y < yMin) yMin = p.y;
    if (p.y > yMax) yMax = p.y;
  }

  const ySpanRaw = yMax - yMin;
  const yPad = ySpanRaw < 0.2 ? 0.35 : ySpanRaw * 0.14;
  const yLo = yMin - yPad;
  const yHi = yMax + yPad;
  const yRange = Math.max(1e-6, yHi - yLo);
  const tRange = tMax - tMin;

  const mapX = (t) =>
    tRange > 0 ? round(padLeft + ((t - tMin) / tRange) * plotW, 2) : round(padLeft + plotW / 2, 2);
  const mapY = (y) => round(padTop + (1 - (y - yLo) / yRange) * plotH, 2);

  const coords = validPoints.map((p) => ({ ...p, x: mapX(p.t), py: mapY(p.y) }));
  const gradId = `cc-growth-grad-${++svgGradCounter}`;

  const parts = [];
  const ariaTitle = prefixLabel ? `${prefixLabel} growth curve` : "Growth curve";
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeXml(ariaTitle)}">`
  );
  parts.push(
    `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${palette.areaTop}" /><stop offset="100%" stop-color="${palette.areaBottom}" /></linearGradient></defs>`
  );
  parts.push(
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="${palette.bg}" stroke="${palette.border}" />`
  );

  // Header line (prefix on left, median Td on right)
  if (prefixLabel) {
    parts.push(
      `<text x="${padLeft}" y="15" font-family="${fontStack}" font-size="11" font-weight="600" fill="${palette.title}">${escapeXml(prefixLabel)}</text>`
    );
  }
  if (medianTd !== null) {
    parts.push(
      `<text x="${W - padRight}" y="15" text-anchor="end" font-family="${fontStack}" font-size="10.5" font-weight="500" fill="${palette.text}">Td ${round(medianTd, 1)} h</text>`
    );
  }

  // Horizontal gridlines (bottom, mid, top)
  const yTicks = [yLo, 0.5 * (yLo + yHi), yHi];
  for (const yt of yTicks) {
    const gy = mapY(yt);
    parts.push(
      `<line x1="${padLeft}" y1="${gy}" x2="${W - padRight}" y2="${gy}" stroke="${palette.grid}" stroke-width="1" />`
    );
    parts.push(
      `<text x="${padLeft - 6}" y="${round(gy + 3, 2)}" text-anchor="end" font-family="${fontStack}" font-size="9.5" fill="${palette.text}">${escapeXml(formatConcShort(10 ** yt))}</text>`
    );
  }

  // Area + polyline when 2+ points exist
  if (coords.length >= 2) {
    const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x},${c.py}`).join(" ");
    const baselineY = round(padTop + plotH, 2);
    const areaPath = `${linePath} L${coords[coords.length - 1].x},${baselineY} L${coords[0].x},${baselineY} Z`;
    parts.push(`<path d="${areaPath}" fill="url(#${gradId})" />`);
    parts.push(
      `<path d="${linePath}" fill="none" stroke="${palette.line}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />`
    );
  }

  // Data points colored by viability
  for (const c of coords) {
    let dotFill = palette.neutral;
    if (c.viab !== null) {
      if (c.viab >= 80) dotFill = palette.live;
      else if (c.viab >= 60) dotFill = palette.warn;
      else dotFill = palette.dead;
    }
    const tipParts = [`${c.label}: ${formatConcShort(c.conc)} cells/mL`, `t=${formatSpanLabel(c.t)}`];
    if (c.viab !== null) tipParts.push(`viability ${round(c.viab, 1)}%`);
    if (c.td !== null) tipParts.push(`Td ${round(c.td, 1)} h`);

    parts.push(
      `<circle cx="${c.x}" cy="${c.py}" r="3.4" fill="${dotFill}" stroke="${palette.dotStroke}" stroke-width="1.25"><title>${escapeXml(tipParts.join(", "))}</title></circle>`
    );
  }

  // X-axis start and end labels
  const axisY = round(H - 7, 2);
  parts.push(
    `<text x="${padLeft}" y="${axisY}" font-family="${fontStack}" font-size="9.5" fill="${palette.text}">${escapeXml(formatSpanLabel(tMin))}</text>`
  );
  if (tRange > 0) {
    parts.push(
      `<text x="${W - padRight}" y="${axisY}" text-anchor="end" font-family="${fontStack}" font-size="9.5" fill="${palette.text}">${escapeXml(formatSpanLabel(tMax))}</text>`
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}

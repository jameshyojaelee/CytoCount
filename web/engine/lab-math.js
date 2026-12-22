/**
 * CytoCount - Wet-Lab Calculators & Growth Analytics (pure ES module, zero dependencies).
 *
 * Covers:
 * 1. Pellet resuspension & cryopreservation vial planning
 * 2. 10x Genomics Chromium (3' v3.1 & GEM-X v4) single-cell loading
 * 3. Automatic passage doubling time (Td), cumulative population doublings (PD),
 *    and minimal inline SVG growth curves from CytoCount History records.
 */

// ---------- Internal numeric & formatting helpers ----------

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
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
 * @param {number} [input.viability_percent=100] - Sample viability (0 to 100%).
 * @param {boolean} [input.use_live_only=true] - Scale concentration by viability when true.
 * @param {number} [input.target_concentration_per_ml=1e6] - Target concentration (cells/mL).
 * @param {number} [input.vial_volume_ml=1.0] - Volume per aliquot or cryovial (mL).
 * @param {number} [input.pellet_dead_volume_ul=0] - Residual pellet + supernatant volume (uL).
 */
export function computeResuspensionPlan({
  concentration_per_ml,
  current_volume_ml,
  viability_percent = 100,
  use_live_only = true,
  target_concentration_per_ml = 1e6,
  vial_volume_ml = 1.0,
  pellet_dead_volume_ul = 0,
} = {}) {
  const rawConc = Math.max(0, finiteNumber(concentration_per_ml, 0));
  const currentVolMl = Math.max(0, finiteNumber(current_volume_ml, 0));
  const viability = clamp(finiteNumber(viability_percent, 100), 0, 100);
  const targetConc = finiteNumber(target_concentration_per_ml, 1e6);
  const vialVolMl = Math.max(0, finiteNumber(vial_volume_ml, 1.0));
  const deadVolUl = Math.max(0, finiteNumber(pellet_dead_volume_ul, 0));

  const effectiveConc = rawConc * (use_live_only ? viability / 100 : 1);
  const totalCells = effectiveConc * currentVolMl;
  const warnings = [];

  if (targetConc <= 0) {
    warnings.push("Target concentration must be greater than 0 cells/mL.");
  }
  if (effectiveConc <= 0) {
    warnings.push("Effective cell concentration is 0 cells/mL.");
  }
  if (currentVolMl <= 0) {
    warnings.push("Current volume must be greater than 0 mL.");
  }

  if (effectiveConc <= 0 || currentVolMl <= 0 || targetConc <= 0) {
    return {
      effective_concentration_per_ml: round(effectiveConc, 4),
      total_cells: round(totalCells, 2),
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

  const resuspendVolMl = totalCells / targetConc;
  const resuspendVolUl = resuspendVolMl * 1000;
  const bufferToAddUl = Math.max(0, resuspendVolUl - deadVolUl);
  const vialCountExact = vialVolMl > 0 ? resuspendVolMl / vialVolMl : 0;
  const fullVials = vialVolMl > 0 ? Math.floor(vialCountExact + 1e-12) : 0;
  const cellsPerVial = vialVolMl > 0 ? targetConc * vialVolMl : 0;

  const canDiluteDirectly = effectiveConc >= targetConc;
  const directAddMediaMl = canDiluteDirectly ? Math.max(0, resuspendVolMl - currentVolMl) : 0;

  if (resuspendVolUl < 50) {
    warnings.push(
      `Low pellet resuspension volume (${round(resuspendVolUl, 1)} uL < 50 uL). Pipetting loss and residual supernatant may skew final concentration.`
    );
  }
  if (deadVolUl > 0 && resuspendVolUl <= deadVolUl) {
    warnings.push(
      `Target resuspension volume (${round(resuspendVolUl, 1)} uL) does not exceed pellet dead volume (${round(deadVolUl, 1)} uL); final concentration will be lower than target.`
    );
  }
  if (use_live_only && viability < 70) {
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
  if (canDiluteDirectly) {
    if (directAddMediaMl < 1e-6) {
      guidance = `Suspension is already at target (${formatConcShort(targetConc)} cells/mL, ${round(resuspendVolMl, 3)} mL total).`;
    } else {
      guidance = `No spin-down required: add ${round(directAddMediaMl, 3)} mL media/buffer directly to reach ${round(resuspendVolMl, 3)} mL (${fullVials} full vials), or spin down and add ${round(bufferToAddUl, 1)} uL fresh buffer.`;
    }
  } else {
    guidance = `Spin down ${round(currentVolMl, 3)} mL and resuspend pellet with ${round(bufferToAddUl, 1)} uL buffer (final ${round(resuspendVolMl, 3)} mL, ${fullVials} full vials).`;
  }

  return {
    effective_concentration_per_ml: round(effectiveConc, 4),
    total_cells: round(totalCells, 2),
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

export const CHROMIUM_PRESETS = Object.freeze({
  "3p_v3.1": Object.freeze({
    id: "3p_v3.1",
    name: "Chromium Next GEM 3' v3.1",
    capture_efficiency: 1 / 1.65,
    load_multiplier: 1.65,
    max_sample_volume_ul: 43.2,
    min_pipette_volume_ul: 1.0,
    optimal_min_cells_per_ul: 700,
    optimal_max_cells_per_ul: 1200,
    optimal_target_cells_per_ul: 1000,
    multiplet_pct_per_1k: 0.8,
    max_recommended_recovery: 10000,
    notes:
      "Standard 10x Genomics 3' v3.1 loading: ~1.65x target cell recovery (capture efficiency ~60.6%), max 43.2 uL combined cell suspension + water, optimal stock 700 to 1,200 cells/uL, ~0.8% multiplet rate per 1,000 recovered cells.",
  }),
  gem_x_v4: Object.freeze({
    id: "gem_x_v4",
    name: "Chromium GEM-X 3' v4",
    capture_efficiency: 0.8,
    load_multiplier: 1.25,
    max_sample_volume_ul: 46.6,
    min_pipette_volume_ul: 1.0,
    optimal_min_cells_per_ul: 700,
    optimal_max_cells_per_ul: 1200,
    optimal_target_cells_per_ul: 1000,
    multiplet_pct_per_1k: 0.4,
    max_recommended_recovery: 20000,
    notes:
      "10x Genomics GEM-X 3' v4 loading: ~80% capture efficiency (~1.25x load factor), max 46.6 uL combined cell suspension + water, optimal stock 700 to 1,200 cells/uL, ~0.4% multiplet rate per 1,000 recovered cells.",
  }),
});

/**
 * Computes exact 10x Genomics Chromium cell suspension + water volumes and prep recommendations.
 *
 * @param {object} input
 * @param {number} input.concentration_per_ml - Measured concentration (cells/mL).
 * @param {number} [input.viability_percent=100] - Sample viability (0 to 100%).
 * @param {boolean} [input.use_live_only=true] - Use viable concentration when true.
 * @param {number} [input.target_recovery=10000] - Target recovered cells.
 * @param {number} [input.capture_efficiency] - Override preset capture efficiency (default 1/1.65 for 3' v3.1).
 * @param {number} [input.max_sample_volume_ul] - Override max cell + water volume in uL (default 43.2).
 * @param {string} [input.preset="3p_v3.1"] - Preset key from CHROMIUM_PRESETS ("3p_v3.1" or "gem_x_v4").
 * @param {number} [input.current_volume_ml=1.0] - Current sample volume (mL) for spin-down resuspension estimate.
 */
export function computeSingleCellLoading({
  concentration_per_ml,
  viability_percent = 100,
  use_live_only = true,
  target_recovery = 10000,
  capture_efficiency,
  max_sample_volume_ul,
  preset = "3p_v3.1",
  current_volume_ml = 1.0,
} = {}) {
  const presetCfg = CHROMIUM_PRESETS[preset] || CHROMIUM_PRESETS["3p_v3.1"];
  const eff =
    capture_efficiency !== undefined && capture_efficiency !== null
      ? finiteNumber(capture_efficiency, presetCfg.capture_efficiency)
      : presetCfg.capture_efficiency;
  const maxVolUl =
    max_sample_volume_ul !== undefined && max_sample_volume_ul !== null
      ? finiteNumber(max_sample_volume_ul, presetCfg.max_sample_volume_ul)
      : presetCfg.max_sample_volume_ul;
  const minPipetteUl = presetCfg.min_pipette_volume_ul;
  const optMin = presetCfg.optimal_min_cells_per_ul;
  const optMax = presetCfg.optimal_max_cells_per_ul;
  const optTarget = presetCfg.optimal_target_cells_per_ul;

  const rawConc = Math.max(0, finiteNumber(concentration_per_ml, 0));
  const viability = clamp(finiteNumber(viability_percent, 100), 0, 100);
  const targetRecovery = Math.max(0, finiteNumber(target_recovery, 10000));
  const currentVolMl = Math.max(0.05, finiteNumber(current_volume_ml, 1.0));

  const effectiveConcPerMl = rawConc * (use_live_only ? viability / 100 : 1);
  const cellsPerUl = effectiveConcPerMl / 1000;
  const cellsToLoad = eff > 0 ? Math.round(targetRecovery / eff) : 0;
  const estimatedMultipletPct = round((targetRecovery / 1000) * presetCfg.multiplet_pct_per_1k, 2);

  const warnings = [];
  if (viability < 70) {
    warnings.push(
      `Viability is ${round(viability, 1)}% (< 70% threshold). Low viability elevates ambient RNA and degrades 10x single-cell library quality.`
    );
  }
  if (targetRecovery > presetCfg.max_recommended_recovery) {
    warnings.push(
      `Target recovery (${Math.round(targetRecovery).toLocaleString("en-US")}) exceeds standard ${presetCfg.name} guideline (${presetCfg.max_recommended_recovery.toLocaleString("en-US")}).`
    );
  }

  if (cellsPerUl <= 0 || eff <= 0 || maxVolUl <= 0 || cellsToLoad <= 0) {
    if (cellsPerUl <= 0) warnings.push("Effective cell concentration is 0 cells/uL.");
    if (eff <= 0) warnings.push("Capture efficiency must be greater than 0.");
    if (maxVolUl <= 0) warnings.push("Max sample volume must be greater than 0 uL.");
    return {
      preset: presetCfg.id,
      preset_name: presetCfg.name,
      cells_per_ul: round(cellsPerUl, 3),
      cells_to_load: cellsToLoad,
      cell_suspension_ul: 0,
      water_ul: round(Math.max(0, maxVolUl), 3),
      max_sample_volume_ul: round(maxVolUl, 3),
      feasible: false,
      recommended_action: "concentrate",
      recommended_dilution_factor: null,
      recommended_concentration_factor: null,
      recommended_resuspend_volume_ul: 0,
      optimal_window_cells_per_ul: [optMin, optMax],
      estimated_multiplet_pct: estimatedMultipletPct,
      warnings,
      recommendation_text: "Cannot load 0 cells/uL. Recount or concentrate the suspension.",
    };
  }

  const rawCellVolUl = cellsToLoad / cellsPerUl;
  const cellVolUl = round(rawCellVolUl, 3);
  const feasible = rawCellVolUl <= maxVolUl + 1e-9 && rawCellVolUl >= minPipetteUl - 1e-9;
  const waterUl = rawCellVolUl <= maxVolUl ? round(Math.max(0, maxVolUl - rawCellVolUl), 3) : 0;

  let recommendedAction = "ready";
  let dilutionFactor = 1;
  let concentrationFactor = 1;
  let resuspendVolumeUl = null;
  let recommendationText = "";

  if (rawCellVolUl > maxVolUl + 1e-9 || cellsPerUl < optMin) {
    recommendedAction = "concentrate";
    const neededConcPerUl = Math.max(optTarget, Math.ceil(cellsToLoad / maxVolUl));
    concentrationFactor = round(neededConcPerUl / cellsPerUl, 2);
    // Resuspend total cells in current_volume_ml to reach neededConcPerUl
    const totalCellsInSample = effectiveConcPerMl * currentVolMl;
    resuspendVolumeUl = round(totalCellsInSample / neededConcPerUl, 2);

    if (rawCellVolUl > maxVolUl + 1e-9) {
      warnings.push(
        `Required cell suspension (${round(rawCellVolUl, 1)} uL) exceeds max sample volume (${round(maxVolUl, 1)} uL).`
      );
    }
    if (cellsPerUl < optMin) {
      warnings.push(
        `Stock concentration (${round(cellsPerUl, 1)} cells/uL) is below the optimal ${optMin} to ${optMax.toLocaleString("en-US")} cells/uL window.`
      );
    }
    recommendationText = `Concentrate ${concentrationFactor}x: spin down ${round(currentVolMl, 2)} mL and resuspend pellet in ${resuspendVolumeUl} uL to reach ${neededConcPerUl.toLocaleString("en-US")} cells/uL.`;
  } else if (rawCellVolUl < minPipetteUl - 1e-9 || cellsPerUl > optMax) {
    recommendedAction = "dilute";
    const targetConcPerUl = Math.min(optTarget, Math.floor(cellsToLoad / minPipetteUl));
    const safeTarget = Math.max(100, targetConcPerUl);
    dilutionFactor = round(cellsPerUl / safeTarget, 2);

    if (rawCellVolUl < minPipetteUl - 1e-9) {
      warnings.push(
        `Required cell suspension (${round(rawCellVolUl, 2)} uL) is below the ${minPipetteUl.toFixed(1)} uL minimum accurate pipetting volume.`
      );
    }
    if (cellsPerUl > optMax) {
      warnings.push(
        `Stock concentration (${round(cellsPerUl, 1)} cells/uL) exceeds the optimal ${optMin} to ${optMax.toLocaleString("en-US")} cells/uL window.`
      );
    }
    const bufferParts = round(Math.max(0, dilutionFactor - 1), 2);
    recommendationText = `Dilute ${dilutionFactor}x (1 part cells + ${bufferParts} parts buffer/media) to bring stock near ${safeTarget.toLocaleString("en-US")} cells/uL.`;
  } else {
    recommendedAction = "ready";
    recommendationText = `Ready to load: mix ${round(cellVolUl, 1)} uL cell suspension + ${round(waterUl, 1)} uL water (${cellsToLoad.toLocaleString("en-US")} cells loaded).`;
  }

  return {
    preset: presetCfg.id,
    preset_name: presetCfg.name,
    cells_per_ul: round(cellsPerUl, 3),
    cells_to_load: cellsToLoad,
    cell_suspension_ul: cellVolUl,
    water_ul: waterUl,
    max_sample_volume_ul: round(maxVolUl, 3),
    feasible,
    recommended_action: recommendedAction,
    recommended_dilution_factor: recommendedAction === "dilute" ? dilutionFactor : 1,
    recommended_concentration_factor: recommendedAction === "concentrate" ? concentrationFactor : 1,
    recommended_resuspend_volume_ul: resuspendVolumeUl,
    optimal_window_cells_per_ul: [optMin, optMax],
    estimated_multiplet_pct: estimatedMultipletPct,
    warnings,
    recommendation_text: recommendationText,
  };
}

// ---------- 3. Automatic Passage Doubling Time (Td) & Growth Curves ----------

const TRAILING_TOKEN_PATTERNS = [
  // Parenthetical suffixes: "(P4)", "(Day 2)", "(rep 1)", "(48h)", "(01)"
  /\s*\((?:(?:p|pass|passage|d|day|t|rep|r|sample|s)\s*#?\s*\d+|\d+\s*(?:h|hr|hrs|d)|\d+)\s*\)$/i,
  // ISO or compact date suffixes: "_2026-12-22", "_20261222"
  /[\s_\-.]+(?:\d{4}[-_]?\d{2}[-_]?\d{2})$/,
  // Passage suffixes: "_P4", "-p12", " pass 3", "_passage2"
  /[\s_\-.]+(?:p|pass|passage)\s*#?\d+$/i,
  // Day / timepoint suffixes: "_D2", "_Day3", "_T24", "_48h", "_24hr"
  /[\s_\-.]+(?:(?:d|day|t)\s*\d+|\d+\s*(?:h|hr|hrs))$/i,
  // Replicate / flask / well suffixes: "_rep1", "_R2", "_flask3", "_well2"
  /[\s_\-.]+(?:rep|replicate|r|sample|s|flask|well|plate)\s*#?\d+$/i,
  // Trailing numeric index: "_01", "-2", " #3"
  /[\s_\-.#]+\d+$/,
];

/**
 * Strips trailing passage, day, timepoint, replicate, date, or numeric index suffixes
 * to group longitudinal counts belonging to the same cell line.
 *
 * Examples:
 * - "HEK293_01" -> "HEK293"
 * - "HeLa_P4_rep2" -> "HeLa"
 * - "CHO-K1_Day3" -> "CHO-K1"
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
  }
  return current || raw;
}

function extractRecordMetrics(record, useLiveOnly) {
  const summary = record?.analysis?.summary || record?.summary || {};
  const rawConc = finiteNumber(
    summary.concentration_per_ml !== undefined ? summary.concentration_per_ml : record?.concentration_per_ml,
    NaN
  );
  const viabilityAvailable =
    summary.viability_available !== undefined
      ? Boolean(summary.viability_available)
      : summary.viability_percent !== undefined || record?.viability_percent !== undefined;
  const rawViab = finiteNumber(
    summary.viability_percent !== undefined ? summary.viability_percent : record?.viability_percent,
    NaN
  );
  const viability = viabilityAvailable && Number.isFinite(rawViab) ? clamp(rawViab, 0, 100) : null;

  const conc =
    Number.isFinite(rawConc) && rawConc > 0
      ? useLiveOnly && viability !== null
        ? rawConc * (viability / 100)
        : rawConc
      : NaN;

  const splitRaw =
    record?.split_ratio ??
    record?.metadata?.split_ratio ??
    record?.analysis?.split_ratio ??
    summary.split_ratio ??
    null;
  const splitRatio = splitRaw !== null && finiteNumber(splitRaw, 0) > 0 ? finiteNumber(splitRaw, 1) : 1;

  const seededRaw =
    record?.seeded_concentration_per_ml ??
    record?.metadata?.seeded_concentration_per_ml ??
    record?.analysis?.seeded_concentration_per_ml ??
    summary.seeded_concentration_per_ml ??
    null;
  const seededConc = seededRaw !== null && finiteNumber(seededRaw, 0) > 0 ? finiteNumber(seededRaw, 0) : null;

  return { conc, viability, splitRatio, seededConc };
}

/**
 * Turns saved CytoCount History records into grouped growth curves, doubling times (Td),
 * and cumulative population doublings (PD).
 *
 * @param {Array<object>} historyRecords - Saved CytoCount sample records.
 * @param {object} [options]
 * @param {string} [options.prefix=""] - Optional cell-line prefix filter.
 * @param {number} [options.min_interval_hours=1] - Minimum interval (hours) for Td calculation.
 * @param {boolean} [options.use_live_only=false] - Multiply concentration by viability when true.
 */
export function computeGrowthAnalytics(historyRecords, options = {}) {
  const records = Array.isArray(historyRecords) ? historyRecords : [];
  const prefixFilter = String(options.prefix || "").trim().toLowerCase();
  const minIntervalHours = Math.max(0, finiteNumber(options.min_interval_hours, 1));
  const useLiveOnly = Boolean(options.use_live_only);

  const grouped = new Map();

  for (let idx = 0; idx < records.length; idx++) {
    const rec = records[idx];
    if (!rec) continue;
    const ts = Date.parse(rec.created_at);
    if (!Number.isFinite(ts)) continue;

    const metrics = extractRecordMetrics(rec, useLiveOnly);
    if (!Number.isFinite(metrics.conc) || metrics.conc <= 0) continue;

    const displayName = String(rec.name || "Untitled").trim() || "Untitled";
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
      ...metrics,
    });
  }

  const allTds = [];
  const allViabs = [];
  const seriesList = [];

  for (const group of grouped.values()) {
    group.items.sort((a, b) => a.ts - b.ts || a.idx - b.idx);
    const t0 = group.items[0].ts;
    const points = [];
    const intervals = [];
    const seriesTds = [];
    const seriesViabs = [];
    let cumulativePd = 0;

    for (let i = 0; i < group.items.length; i++) {
      const item = group.items[i];
      const tHours = (item.ts - t0) / 3600000;
      const log10Conc = Math.log10(item.conc);

      let dtHours = 0;
      let fold = null;
      let tdHours = null;
      let pd = 0;

      if (i > 0) {
        const prev = group.items[i - 1];
        dtHours = (item.ts - prev.ts) / 3600000;

        if (dtHours >= minIntervalHours) {
          if (item.seededConc && item.seededConc > 0) {
            fold = item.conc / item.seededConc;
          } else {
            fold = (item.conc / prev.conc) * (item.splitRatio || 1);
          }

          if (fold > 1) {
            tdHours = (dtHours * Math.LN2) / Math.log(fold);
            seriesTds.push(tdHours);
            allTds.push(tdHours);
          }
          pd = fold > 0 ? Math.log2(fold) : 0;
          cumulativePd += pd;

          intervals.push({
            from_id: prev.rec.id ?? null,
            to_id: item.rec.id ?? null,
            from_label: prev.displayName,
            to_label: item.displayName,
            dt_hours: round(dtHours, 4),
            split_ratio: item.splitRatio,
            fold: round(fold, 4),
            doubling_time_hours: tdHours !== null ? round(tdHours, 4) : null,
            population_doublings: round(pd, 4),
            cumulative_pd: round(cumulativePd, 4),
          });
        }
      }

      if (item.viability !== null) {
        seriesViabs.push(item.viability);
        allViabs.push(item.viability);
      }

      points.push({
        id: item.rec.id ?? null,
        label: item.displayName,
        created_at: item.rec.created_at,
        t_hours: round(tHours, 4),
        dt_hours: round(dtHours, 4),
        concentration_per_ml: round(item.conc, 4),
        log10_conc: round(log10Conc, 4),
        viability_percent: item.viability !== null ? round(item.viability, 2) : null,
        split_ratio: item.splitRatio,
        fold: fold !== null ? round(fold, 4) : null,
        td_hours: tdHours !== null ? round(tdHours, 4) : null,
        doubling_time_hours: tdHours !== null ? round(tdHours, 4) : null,
        population_doublings: round(pd, 4),
        cumulative_pd: round(cumulativePd, 4),
      });
    }

    const lastPt = points[points.length - 1];
    const medTd = median(seriesTds);
    const meanViab = seriesViabs.length
      ? seriesViabs.reduce((acc, v) => acc + v, 0) / seriesViabs.length
      : null;

    seriesList.push({
      prefix: group.prefix,
      count: points.length,
      median_td_hours: medTd !== null ? round(medTd, 4) : null,
      mean_viability_percent: meanViab !== null ? round(meanViab, 2) : null,
      total_span_hours: round(lastPt.t_hours, 4),
      total_cumulative_pd: round(cumulativePd, 4),
      latest_concentration_per_ml: lastPt.concentration_per_ml,
      latest_created_at: lastPt.created_at,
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
  const overallMeanViab = allViabs.length
    ? allViabs.reduce((acc, v) => acc + v, 0) / allViabs.length
    : null;
  const maxSpan = seriesList.reduce((acc, s) => Math.max(acc, s.total_span_hours), 0);

  return {
    series: seriesList,
    series_count: seriesList.length,
    total_records: seriesList.reduce((acc, s) => acc + s.count, 0),
    median_td_hours: overallMedianTd !== null ? round(overallMedianTd, 4) : null,
    mean_viability_percent: overallMeanViab !== null ? round(overallMeanViab, 2) : null,
    total_span_hours: round(maxSpan, 4),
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

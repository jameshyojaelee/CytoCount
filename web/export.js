/**
 * CytoCount: 100% Client-Side Exporters (CSV, Annotated PNG, and Pure-JS PDF Report).
 * Zero external libraries; works completely offline.
 */

import { isCompensated } from "./db.js";

/** Written into exports, so a number can be traced to the engine that made it. Same version as in pyproject.toml. */
export const ENGINE_NAME = "js";
export const ENGINE_VERSION = "2.9.0";

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** One CSV cell. Text a spreadsheet would run as a formula gets a leading apostrophe. */
export function csvCell(v) {
  let s = String(v ?? "");
  if (typeof v === "string" && /^[=+\-@\t\r\n]/.test(s) && !NUMERIC.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Without color, live and dead cells cannot be told apart. */
export const isGrayscale = (s) => s?.viability_available === false;

/** Viability in percent, or null when there is none to show. `quality` may be the stored one or that of `effectiveQuality`. */
export const viabilityOf = (s, quality) => (noViabilityReason(s, quality) ? null : s.viability_percent);

/** Below this scale a 15 µm cell is under 2 px wide, so nothing can be counted. */
const MIN_PLAUSIBLE_PX_PER_UM = 0.1;

/** Problems with a scale or grid set by hand, which the engine takes as given. */
function manualScaleWarnings(cal, s) {
  if (!cal || cal.auto_detected || cal.scale_estimated || cal.known_scale) return [];
  const out = [];
  const px = cal.px_per_micron;
  if (Number.isFinite(px) && px < MIN_PLAUSIBLE_PX_PER_UM) out.push(`Check the scale: at ${px.toFixed(3)} px/µm, cells are too small to count.`);
  const squareMm2 = { single_square_1mm: 1, full_grid_3mm: 1, center_5x5_1mm: 0.04 }[cal.grid_mode];
  if (squareMm2 && !cal.is_partial_grid && s?.counted_area_mm2 < 0.5 * squareMm2 * s.squares_counted) {
    out.push("Check the scale and grid position: less than half of the counted grid is in the photo.");
  }
  return out;
}

// ---------- QC codes and verdict ----------

// `warning_codes`, `verdict_priority`, `range_statuses`, `range_thresholds` and `focus_scale` of contract/spec.json.
export const WARNING_CODES = Object.freeze([
  "SCALE_ESTIMATED", "SCALE_AMBIGUOUS", "FOCUS_FAIL", "FOCUS_SOFT", "CROWDING_SATURATED", "CROWDING_CAUTION",
  "PACKING_HIGH", "CLIPPED_GRID", "PARTIAL_GRID", "UNEVEN_SQUARES", "LOW_COUNT", "RULING_ARTIFACTS",
  "LARGE_AREA_IGNORED", "SMALL_CELL_RES", "INVERTED_PHASE", "VIABILITY_UNAVAILABLE", "GLARE_HIGH", "UNEVEN_LIGHTING",
]);
export const VERDICT_PRIORITY = Object.freeze([
  "SCALE_ESTIMATED", "SCALE_AMBIGUOUS", "FOCUS_FAIL", "CROWDING_SATURATED", "FOCUS_SOFT", "CLIPPED_GRID",
  "PACKING_HIGH", "CROWDING_CAUTION", "UNEVEN_SQUARES", "LOW_COUNT",
]);
export const RANGE_STATUSES = Object.freeze(["none", "low_severe", "low_caution", "optimal", "crowded", "saturated"]);
const LOW_SEVERE_N = 30, LOW_CAUTION_N = 100;
const FOCUS_SOFT_BELOW = 25, FOCUS_FAIL_BELOW = 10;

/** Codes about density, the grid, or the stain. They do not lower `qc_status`; any other code is a doubt about the photo. */
const NOT_A_PHOTO_DOUBT = new Set([
  "CROWDING_SATURATED", "CROWDING_CAUTION", "PACKING_HIGH", "CLIPPED_GRID", "PARTIAL_GRID", "UNEVEN_SQUARES", "LOW_COUNT",
  "VIABILITY_UNAVAILABLE",
]);
const isPhotoDoubt = (code) => !NOT_A_PHOTO_DOUBT.has(code);
/** Codes that depend on which squares and cells are counted, so an edit can settle them. */
const COUNT_CODES = new Set(["CLIPPED_GRID", "PARTIAL_GRID", "UNEVEN_SQUARES", "LOW_COUNT", "CROWDING_CAUTION", "PACKING_HIGH"]);

/** Only for records saved before engines wrote `warning_codes`: how their warnings begin or read. */
const PROSE_CODES = [
  [/^(Grid not found|Grid lines not detected|Scale unknown)/i, "SCALE_ESTIMATED"],
  [/^(Ambiguous|Ruling spacing is ambiguous|Check the scale)/i, "SCALE_AMBIGUOUS"],
  [/^(Soft focus|Low focus|Out of focus)/i, "FOCUS_SOFT"], // the focus score tells whether it failed
  [/^(Cells not resolved|Too dense to count|Overcrowded)/i, "CROWDING_SATURATED"],
  [/^(Crowded|High (cell )?density)/i, "CROWDING_CAUTION"],
  [/^Partial grid/i, "PARTIAL_GRID"],
  [/^Clipped grid|cut off by the image|counted over the visible area/i, "CLIPPED_GRID"],
  [/^Uneven (counts|distribution)/i, "UNEVEN_SQUARES"],
  [/^Low (cell )?density/i, "LOW_COUNT"],
  [/lie on (grid|the ruling) lines/i, "RULING_ARTIFACTS"],
  [/^Ignored .*dark area/i, "LARGE_AREA_IGNORED"],
  [/^Cells are (only about|very small)/i, "SMALL_CELL_RES"],
  [/^Many cells are dark with a bright halo/i, "INVERTED_PHASE"],
  [/^Viability unavailable/i, "VIABILITY_UNAVAILABLE"],
  [/^High glare/i, "GLARE_HIGH"],
  [/^Uneven (lighting|illumination)/i, "UNEVEN_LIGHTING"],
];

/** Warning code of a warning text, or "" when it has none. Pooled warnings may start with the photos, as in "#1, #2: ". */
function warningCodeOf(text) {
  const plain = String(text ?? "").replace(/^#\d+(, #\d+)*: /, "");
  return PROSE_CODES.find(([pattern]) => pattern.test(plain))?.[1] ?? "";
}

/** Codes of a quality or summary object, plus the warnings that have none. Texts are read only when it has no codes. */
function codesIn(part) {
  if (part?.warning_codes?.length) return { codes: part.warning_codes, uncoded: [] };
  const texts = part?.warnings || [];
  return { codes: texts.map(warningCodeOf).filter(Boolean), uncoded: texts.filter((w) => !warningCodeOf(w)) };
}

/** Focus code for a score, or "" when it is sharp or unknown. `minScore` is where soft focus starts. */
function focusCode(score, minScore = FOCUS_SOFT_BELOW) {
  if (!Number.isFinite(score) || score >= minScore) return "";
  return score < (minScore * FOCUS_FAIL_BELOW) / FOCUS_SOFT_BELOW ? "FOCUS_FAIL" : "FOCUS_SOFT";
}

/** Range status the engine measured, or "" for counts saved before it did. */
const measuredRange = (s) => (RANGE_STATUSES.includes(s?.range_status) ? s.range_status : "");

const isSaturated = (s, quality) =>
  measuredRange(s) ? s.range_status === "saturated" : [s, quality].some((x) => codesIn(x).codes.includes("CROWDING_SATURATED"));

function isFocusFailed(s, quality) {
  const codes = [s, quality].flatMap((x) => codesIn(x).codes);
  if (codes.includes("FOCUS_FAIL")) return true;
  // The score depends on the size of a cell, so it proves nothing while the scale is in doubt.
  return !quality?.warning_codes?.includes("FOCUS_SOFT") && !codes.includes("SCALE_AMBIGUOUS") && !s?.is_pooled &&
    quality?.qc_status !== "pass" && focusCode(quality?.focus_score) === "FOCUS_FAIL";
}

/** Why a brightfield count has no viability to show, or "" when it has one. */
function noViabilityReason(s, quality) {
  if (!s) return "unknown";
  if (s.viability_applicable === false) return "nuclei";
  if (isSaturated(s, quality)) return "saturated";
  if (isFocusFailed(s, quality)) return "focus";
  if (s.included_total === 0) return "empty";
  if (isGrayscale(s)) return [s, quality].some((x) => codesIn(x).codes.includes("SMALL_CELL_RES")) ? "small cells" : "grayscale";
  return Number.isFinite(s.viability_percent) ? "" : "unknown";
}

/**
 * QC of a brightfield count, shared by the screen, the voice readout, and the exports. The engine judges
 * the photo as it was counted. A scale set by hand since then settles the warnings about an unknown one.
 * `status` is about the photo only, as `qc_status` is in every engine: density and low counts are in `range_status`,
 * and `resolveVerdict` weighs both. `warning_codes` holds the codes that still apply, in contract order.
 */
export function effectiveQuality({ quality, calibration: cal, summary: s, params } = {}) {
  const q = quality || {};
  // Engines copy the warnings of the first count into the quality. Only the summary is counted again after an edit.
  const isStale = (code) => COUNT_CODES.has(code) && Array.isArray(q.warning_codes?.length ? s?.warning_codes : s?.warnings);
  const first = codesIn(q), latest = codesIn(s);
  const codes = new Set([...first.codes.filter((code) => !isStale(code)), ...latest.codes]);
  // An engine that writes codes gives one to every doubt. Only without codes is an unknown text a doubt in itself.
  const uncoded = [q, s].some((x) => Array.isArray(x?.warning_codes)) ? [] : [...first.uncoded, ...latest.uncoded];
  const old = (q.warnings || []).filter((w) => !(Array.isArray(s?.warnings) && COUNT_CODES.has(warningCodeOf(w)) && !s.warnings.includes(w)));
  let warnings = [...new Set([...old, ...(s?.warnings || [])])];

  const isGuessed = cal?.scale_estimated === true || s?.scale_estimated === true;
  let isSettled = false;
  if (cal?.user_adjusted && !isGuessed) {
    // Only resizing the grid settles an ambiguous scale, and it sets the flag to false. Moving or turning it does not.
    const settled = cal.scale_ambiguous === false ? ["SCALE_ESTIMATED", "SCALE_AMBIGUOUS"] : ["SCALE_ESTIMATED"];
    isSettled = settled.filter((code) => codes.delete(code)).length > 0;
    warnings = warnings.filter((w) => !settled.includes(warningCodeOf(w)));
  }
  if (isGuessed) codes.add("SCALE_ESTIMATED");
  if (cal?.scale_ambiguous) codes.add("SCALE_AMBIGUOUS");
  const scaleEstimated = codes.has("SCALE_ESTIMATED");
  const ambiguous = codes.has("SCALE_AMBIGUOUS");
  const manual = manualScaleWarnings(cal, s);
  if (manual.length) codes.add("SCALE_AMBIGUOUS");
  const checkScale = scaleEstimated || codes.has("SCALE_AMBIGUOUS");
  warnings.unshift(...manual);

  // An engine that names the focus problem is believed. Otherwise the score decides, unless the scale it rests on is unclear.
  const isNamed = [q, s].some((x) => x?.warning_codes?.some((code) => /^FOCUS_/.test(code)));
  if (!isNamed && !s?.fluorescence && !s?.is_pooled) {
    const focus = focusCode(q.focus_score, params?.min_focus_score);
    if (focus) {
      codes.delete("FOCUS_SOFT");
      codes.add(ambiguous ? "FOCUS_SOFT" : focus);
    }
  }

  // The summary is counted again after every edit, so its range and total overrule codes from the first count.
  const range = measuredRange(s), n = s?.included_total;
  if (range) {
    codes.delete("CROWDING_SATURATED");
    codes.delete("CROWDING_CAUTION");
    if (range === "saturated") codes.add("CROWDING_SATURATED");
    else if (range === "crowded") codes.add("CROWDING_CAUTION");
    else codes.delete("PACKING_HIGH");
  } else if (s?.density_status === "high" && !codes.has("CROWDING_SATURATED")) codes.add("CROWDING_CAUTION");
  if (range || Number.isFinite(n)) {
    if (range ? range === "low_severe" : n > 0 && n < LOW_SEVERE_N) codes.add("LOW_COUNT");
    else codes.delete("LOW_COUNT");
  }

  const hasDoubt = [...codes].some(isPhotoDoubt);
  let status = q.qc_status || s?.qc_status || "pass";
  // The scale was the problem, and it is known now. Any other problem with the photo is still there.
  if (isSettled && !ambiguous) status = hasDoubt || uncoded.length ? "warn" : "pass";
  if (scaleEstimated || codes.has("FOCUS_FAIL")) status = "fail";
  else if (status === "pass" && hasDoubt) status = "warn";
  const order = (code) => (WARNING_CODES.indexOf(code) + 1 || WARNING_CODES.length + 1);
  return {
    status, warnings, scaleEstimated, checkScale, ambiguous,
    warning_codes: [...codes].sort((a, b) => order(a) - order(b)),
    isAssessed: Boolean(q.qc_status || s?.qc_status),
  };
}

/** Line 1 of every export of a count whose cells were not resolved. */
export const SATURATED_WARNING =
  "WARNING: CELLS NOT RESOLVED (too dense, too small, or blurred; count likely reads much lower). Dilute 10x and recount.";

const verdictText = (severity, title, detail, actionLabel = null, actionType = null) => ({ severity, title, detail, actionLabel, actionType });

const VERDICTS = {
  SCALE_ESTIMATED: verdictText("fail", "Grid not found", "The scale is a guess, and so is the concentration. Use 2-Tap Scale or align the grid.", "2-Tap Scale", "two_tap"),
  SCALE_AMBIGUOUS: verdictText("warn", "Check scale", "The scale is uncertain, so the concentration may be off many times over.", "Check Scale", "two_tap"),
  FOCUS_FAIL: verdictText("fail", "Out of focus", "Too blurred to count or to tell live from dead. Refocus and retake the photo.", "Retake", "retake"),
  CROWDING_SATURATED: verdictText("fail", "Cells not resolved", "Cells not resolved: too dense, too small, or blurred. Count likely reads much lower. Dilute 10x and recount.", "Dilute 10x", "show_mix"),
  FOCUS_SOFT: verdictText("warn", "Soft focus", "Some cells may be missed or misread. Refocus and retake if they look blurred.", "Retake", "retake"),
  CLIPPED_GRID: verdictText("caution", "Grid cut off", "Some squares are cut off by the photo or eyepiece edge. Only the visible area was counted.", "Retake", "retake"),
  PACKING_HIGH: verdictText("caution", "Cells tightly packed", "Touching cells may be counted as one. Dilute and recount.", "Show mix", "show_mix"),
  CROWDING_CAUTION: verdictText("caution", "Crowded", "Touching cells may be counted as one. Consider diluting.", "Show mix", "show_mix"),
  UNEVEN_SQUARES: verdictText("caution", "Uneven squares", "Squares differ by more than chance. Resuspend gently, then count more.", "Pool more", "pool_more"),
  LOW_COUNT: verdictText("caution", "Low count", "", "Pool more", "pool_more"),
  // Doubts about the photo without a place in `verdict_priority`. They come after it, so that no doubtful photo reads as good.
  SMALL_CELL_RES: verdictText("warn", "Cells very small", "Many may be missed, and viability can be off either way. Use a higher magnification.", "Retake", "retake"),
  INVERTED_PHASE: verdictText("warn", "Dark cells, bright halo", "Looks like phase contrast or poor focus. Refocus until live cells have bright centers.", "Retake", "retake"),
  RULING_ARTIFACTS: verdictText("warn", "Check grid lines", "Many counted objects lie on grid lines. Some may be parts of the lines."),
  LARGE_AREA_IGNORED: verdictText("warn", "Dark area ignored", "Cells inside a large dark area were not counted. Check the photo."),
  GLARE_HIGH: verdictText("warn", "High glare", "Bright areas may hide cells. Lower the light and retake.", "Retake", "retake"),
  UNEVEN_LIGHTING: verdictText("warn", "Uneven lighting", "Corrected, but cells in dark corners may be missed.", "Retake", "retake"),
  QC_FAIL: verdictText("fail", "Unverified count", "The photo failed quality control. Check focus and grid, or retake it.", "Retake", "retake"),
  QC_WARN: verdictText("warn", "Check photo", "Quality control raised a doubt. Check the photo before using the count."),
};
const NEEDS_OVERRIDE = ["SCALE_ESTIMATED", "SCALE_AMBIGUOUS", "FOCUS_FAIL", "CROWDING_SATURATED"];

const unitOf = (s) => (s?.viability_applicable === false ? "nuclei" : "cells");

/** "+/-57% (95% CI 1.0e5 to 3.6e5 cells/mL)", from the wider side of the interval. "" when unknown or zero. */
function uncertaintyText(s) {
  const c = s.concentration_per_ml, low = s.concentration_ci95_low, high = s.concentration_ci95_high;
  if (!(c > 0)) return "";
  const hasLimits = Number.isFinite(low) && high > c;
  const percent = hasLimits ? (100 * Math.max(high - c, c - low)) / c : 1.96 * s.poisson_cv_percent;
  if (!Number.isFinite(percent)) return "";
  return `+/-${Math.round(percent)}%${hasLimits ? ` (95% CI ${formatConcPlain(low)} to ${formatConcPlain(high)} ${unitOf(s)}/mL)` : ""}`;
}

/** What a count of zero still allows, as in "< 36,889 cells/mL (95% upper limit)". "" when the counted volume is unknown. */
function zeroCountText(s, params) {
  const high = s.concentration_ci95_high > 0
    ? s.concentration_ci95_high
    : (ZERO_COUNT_UPPER_95 * 1000 * s.dilution_factor) / (s.counted_area_mm2 * depthOf(s, params));
  return high > 0 && Number.isFinite(high) ? `< ${formatConcPlain(high)} ${unitOf(s)}/mL (95% upper limit)` : "";
}

/**
 * The one thing to tell the user about a count, picked by `verdict_priority` of the contract. Takes an analysis, a
 * History record, or the result of `poolReplicateRecords`. Null when there is no count.
 * `withholdViability` and `requireRecipeOverride` look at every active code, not only at the one shown.
 * Codes besides those of the contract: OK, NONE_DETECTED, and QC_WARN or QC_FAIL when the engine gave no reason.
 */
export function resolveVerdict(analysisOrPool) {
  const a = analysisOrPool?.analysis || analysisOrPool;
  if (!a || typeof a !== "object") return null;
  const s = withApplicability(a.summary || (Number.isFinite(a.included_total) ? a : {}), a.params);
  const n = s.included_total;
  const verdict = (code, text, rest) => ({ code, ...text, withholdViability: false, requireRecipeOverride: false, rangeStatus: null, warning_codes: [], ...rest });
  if (s.fluorescence) {
    // Focus and density are judged in brightfield; propagate any paired BF crowding verdict instead of hiding it.
    const f = s.fluorescence;
    const flCodes = new Set([
      ...(Array.isArray(s.warning_codes) ? s.warning_codes : []),
      ...(Array.isArray(f.warning_codes) ? f.warning_codes : []),
      ...(Array.isArray(a.quality?.warning_codes) ? a.quality.warning_codes : []),
    ]);
    const flRange =
      measuredRange(s) ||
      measuredRange(f) ||
      (flCodes.has("CROWDING_SATURATED") ? "saturated" : flCodes.has("CROWDING_CAUTION") ? "crowded" : null);
    if (flRange === "saturated") flCodes.add("CROWDING_SATURATED");
    else if (flRange === "crowded") flCodes.add("CROWDING_CAUTION");
    const orderedFlCodes = WARNING_CODES.filter((c) => flCodes.has(c));
    if (flCodes.has("CROWDING_SATURATED")) {
      return verdict("CROWDING_SATURATED", { ...VERDICTS.CROWDING_SATURATED }, {
        withholdViability: true,
        requireRecipeOverride: true,
        rangeStatus: "saturated",
        warning_codes: orderedFlCodes,
      });
    }
    if (flCodes.has("CROWDING_CAUTION")) {
      return verdict("CROWDING_CAUTION", { ...VERDICTS.CROWDING_CAUTION }, {
        requireRecipeOverride: f.scale_known === false,
        rangeStatus: "crowded",
        warning_codes: orderedFlCodes,
      });
    }
    return verdict("OK", verdictText("pass", `${f.total ?? 0} cells`, ""), {
      requireRecipeOverride: f.scale_known === false,
      rangeStatus: flRange,
      warning_codes: orderedFlCodes,
    });
  }

  const { status, warnings, warning_codes } = effectiveQuality({ quality: a.quality, calibration: a.calibration, summary: s, params: a.params });
  const active = new Set(warning_codes);
  const isUnexplained = status === "fail" && !["SCALE_ESTIMATED", "SCALE_AMBIGUOUS", "FOCUS_FAIL"].some((code) => active.has(code));
  let code = VERDICT_PRIORITY.find((c) => active.has(c));
  if (isUnexplained && code !== "CROWDING_SATURATED") code = "QC_FAIL";
  code ??= Object.keys(VERDICTS).find((c) => active.has(c)) ?? (status === "warn" ? "QC_WARN" : n === 0 ? "NONE_DETECTED" : "OK");

  const rest = {
    withholdViability: active.has("FOCUS_FAIL") || active.has("CROWDING_SATURATED") || (active.has("SMALL_CELL_RES") && isGrayscale(s)),
    requireRecipeOverride: isUnexplained || NEEDS_OVERRIDE.some((c) => active.has(c)),
    rangeStatus: measuredRange(s) || (active.has("CROWDING_SATURATED") ? "saturated" : active.has("CROWDING_CAUTION") ? "crowded" : countRange(n)),
    warning_codes,
  };
  const none = n === 0 ? `0 ${unitOf(s)} counted${zeroCountText(s, a.params) && `: ${zeroCountText(s, a.params)}`}.` : "";
  if (code === "NONE_DETECTED") return verdict(code, verdictText("pass", "None detected", none), rest);
  if (code === "OK") return verdict(code, verdictText("pass", `Good · ${n ?? 0} ${unitOf(s)}`, ""), rest);

  const text = { ...VERDICTS[code] };
  // The warning itself says more where the size of the problem varies, or which photo of a pool has it.
  const isSpecific = code === "SCALE_AMBIGUOUS" || !VERDICT_PRIORITY.includes(code) || (s.is_pooled && code !== "CROWDING_SATURATED");
  const said = isSpecific && warnings.find((w) => code.startsWith("QC_") || isAbout(w, code));
  if (code === "LOW_COUNT") {
    const range = uncertaintyText(s);
    text.detail = `${n ?? "Few"} ${unitOf(s)}${range && `, ${range}`}. Count more squares or pool more photos.`;
  } else if (said) text.detail = said;
  if (none && text.severity !== "fail") text.detail += ` ${none}`;
  return verdict(code, text, rest);
}

const isAbout = (warning, code) => warningCodeOf(warning) === (code === "FOCUS_FAIL" ? "FOCUS_SOFT" : code);

/** Range status that follows from the count alone. Null from 100 cells up, where only a measured density can tell. */
const countRange = (n) => (n === 0 ? "none" : n > 0 && n < LOW_SEVERE_N ? "low_severe" : n > 0 && n < LOW_CAUTION_N ? "low_caution" : null);

export const CHAMBERS = {
  neubauer_improved: { name: "Neubauer", depth: 0.1 },
  burker: { name: "Bürker", depth: 0.1 },
  burker_turk: { name: "Bürker-Türk", depth: 0.1 },
  fuchs_rosenthal: { name: "Fuchs-Rosenthal", depth: 0.2 },
  malassez: { name: "Malassez", depth: 0.2 },
  makler: { name: "Makler", depth: 0.01 },
  kova: { name: "Kova", depth: 0.1 },
  countess_3: { name: "Countess 3", depth: 0.1 },
};

const roundArea = (v) => Math.round(v * 1e6) / 1e6;

export const chamberDepth = (type, customDepth) => (customDepth > 0 ? customDepth : CHAMBERS[type]?.depth ?? null);

// ---------- Replicate pooling ----------

const median = (v) => {
  const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sum = (v) => v.reduce((a, b) => a + b, 0);
const paramsOf = (r) => r?.params || r?.analysis?.params || {};
/** The Python and Swift engines keep `viability_applicable` in the params. Here it is read from the summary only. */
const withApplicability = (s, params) =>
  s && params?.viability_applicable === false && s.viability_applicable !== false ? { ...s, viability_applicable: false } : s;
const summaryOf = (r) => withApplicability(r?.summary || r?.analysis?.summary || r || {}, paramsOf(r));
const calibrationOf = (r) => r?.calibration || r?.analysis?.calibration;
const qualityOf = (r) => r?.quality || r?.analysis?.quality;

/** Depth the count was made with, in mm. "mixed" for a pool of different depths, null when unknown. */
function depthOf(s, params) {
  if (s.chamber_depth_mm > 0 || s.chamber_depth_mm === "mixed") return s.chamber_depth_mm;
  const custom = s.custom_depth_mm ?? params?.custom_depth_mm;
  return s.chamber_type === "mixed" || custom === "mixed" ? "mixed" : chamberDepth(s.chamber_type, custom);
}

export const SATURATED_POOL_BLOCKER =
  "Cells not resolved: too dense, too small, or blurred. This count likely reads much lower and would pull the mean down. Dilute 10x and recount.";

/**
 * Why a record cannot go into a pool, or "" when it can. Only `SATURATED_POOL_BLOCKER` can be overridden, and it is
 * checked last, so an override never lets a record in that has another problem. Low and crowded counts are fine.
 */
export function poolBlocker(record, { allowSaturatedOverride = false } = {}) {
  const s = summaryOf(record);
  const quality = qualityOf(record);
  if (record?.is_pooled || s.is_pooled) return "Already pooled";
  if (s.fluorescence) return "Fluorescence counts can't be pooled";
  if (effectiveQuality({ quality, calibration: calibrationOf(record), summary: s, params: paramsOf(record) }).scaleEstimated) {
    return "Uncalibrated capture (grid not found). Align scale before pooling.";
  }
  if (!Number.isFinite(s.concentration_per_ml)) return "No concentration";
  if (!Number.isFinite(s.included_total)) return "Record is incomplete";
  if (!allowSaturatedOverride && isSaturated(s, quality)) return SATURATED_POOL_BLOCKER;
  return "";
}

// ---------- Statistics of contract/math/math_vectors.json ----------

const Z_95 = 1.959963984540054; // two-sided 95% of the normal distribution
const ZERO_COUNT_UPPER_95 = 3.688879454113936; // upper limit for the cells behind a count of 0: -ln(0.025)

/** Two-sided 95% quantile of Student's t: the point where the exact coverage reaches 0.95, found by bisection. */
export function studentT95(df) {
  // Chance of a value within +/-t, as a finite sum over powers of cos² with tan(theta) = t / sqrt(df).
  const coverage = (t) => {
    const theta = Math.atan(t / Math.sqrt(df)), c2 = Math.cos(theta) ** 2, isOdd = df % 2 === 1;
    let term = isOdd ? Math.cos(theta) : 1, total = df === 1 ? 0 : term;
    for (let k = isOdd ? 3 : 2; k < df; k += 2) {
      term *= (c2 * (k - 1)) / k;
      total += term;
    }
    return isOdd ? ((theta + Math.sin(theta) * total) * 2) / Math.PI : Math.sin(theta) * total;
  };
  let low = 1.9, high = 13;
  for (;;) {
    const mid = (low + high) / 2;
    if (mid <= low || mid >= high) return mid;
    if (coverage(mid) < 0.95) low = mid;
    else high = mid;
  }
}

/** Wilson score interval in percent for `live` of `total` cells, or null without cells. */
export function wilsonInterval95(live, total) {
  if (!(total > 0) || !(live >= 0 && live <= total)) return null;
  const p = live / total, z2 = Z_95 * Z_95, scale = 100 / (1 + z2 / total);
  const center = p + z2 / (2 * total);
  const half = Z_95 * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return {
    low: live === 0 ? 0 : Math.max(0, center - half) * scale,
    high: live === total ? 100 : Math.min(100, (center + half) * scale),
  };
}

/** What a pooled warning says about photos with one of these codes. */
const PHOTO_NOTES = {
  FOCUS_FAIL: "out of focus. Retake or remove before using the mean.",
  CROWDING_SATURATED: "cells not resolved, so the mean likely reads much lower. Dilute 10x and recount.",
  CROWDING_CAUTION: "crowded, so touching cells may be counted as one. Consider diluting.",
};

/**
 * Combine replicate photos of one sample. Takes History records, pool entries, or bare summaries.
 * The mean is weighted by counted volume (area x depth), which is a plain mean when volumes are equal.
 * If any photo's volume is unknown, all photos weigh the same. Outliers are flagged, never dropped.
 * SD and CV describe the plain spread between photos. The 95% interval follows that spread and is
 * never narrower than counting noise.
 *
 * A record marked `isDuplicate` stays in `replicates`, so that they line up with the input, but counts for nothing.
 * `summary` and `quality` have the shape of a single count, so a pool can be judged, saved and exported like one.
 * `exact` holds the results before rounding. `replicates[].record_index` is the place in `records`.
 */
export function poolReplicateRecords(records, { allowSaturatedOverride = false } = {}) {
  const usable = [], leftOut = [];
  (records || []).forEach((r, index) => {
    const blocker = poolBlocker(r, { allowSaturatedOverride });
    if (!blocker) usable.push({ r, index });
    else if (blocker === SATURATED_POOL_BLOCKER) leftOut.push(r.name || `Photo ${index + 1}`);
  });
  if (!usable.length) return null;
  const photos = usable.map(({ r, index }, i) => {
    const s = summaryOf(r);
    const judged = effectiveQuality({ quality: qualityOf(r), calibration: calibrationOf(r), summary: s, params: paramsOf(r) });
    const rep = {
      name: r.name || `#${i + 1}`,
      record_index: index,
      live: s.included_live || 0, dead: s.included_dead || 0, total: s.included_total,
      concentration_per_ml: s.concentration_per_ml,
      viability_percent: viabilityOf(s, judged),
      dilution_factor: s.dilution_factor, chamber_type: s.chamber_type, grid_mode: s.grid_mode,
      custom_depth_mm: s.custom_depth_mm ?? paramsOf(r).custom_depth_mm ?? null,
      chamber_depth_mm: depthOf(s, paramsOf(r)),
      squares_counted: s.squares_counted || 1,
      mean_per_large_square: s.mean_per_large_square,
      counted_area_mm2: s.counted_area_mm2 ?? null,
      is_partial_grid: !!s.is_partial_grid,
      range_status: measuredRange(s) || (judged.warning_codes.includes("CROWDING_SATURATED") ? "saturated" : null),
      is_outlier: false,
      is_duplicate: r.isDuplicate === true || r.is_duplicate === true,
    };
    return { rep, s, judged, focusScore: qualityOf(r)?.focus_score, label: `#${i + 1}` };
  });
  // The photo a duplicate repeats may have been removed since. One photo always counts.
  if (photos.every((p) => p.rep.is_duplicate)) photos[0].rep.is_duplicate = false;
  const used = photos.filter((p) => !p.rep.is_duplicate);
  const reps = used.map((p) => p.rep);
  const labels = (test) => used.filter(test).map((p) => p.label);

  const n = reps.length;
  const conc = reps.map((r) => r.concentration_per_ml);
  const volumes = reps.map((r) => r.counted_area_mm2 * r.chamber_depth_mm); // 1 mm2 x 1 mm = 1 uL
  const volumesKnown = volumes.every((v) => Number.isFinite(v) && v > 0);
  const volume = volumesKnown ? sum(volumes) : null;
  const weights = volumes.map((v) => (volumesKnown ? v / volume : 1 / n));
  const mean = sum(conc.map((c, i) => c * weights[i]));
  const plainMean = sum(conc) / n;
  const sd = n > 1 ? Math.sqrt(sum(conc.map((c) => (c - plainMean) ** 2)) / (n - 1)) : null;
  const cv = sd !== null && mean > 0 ? (100 * sd) / mean : null;

  // A photo stands out when it is further from the median than both the spread of the others
  // and plain counting noise would explain.
  if (n >= 3) {
    const mid = median(conc);
    const mad = 1.4826 * median(conc.map((c) => Math.abs(c - mid)));
    const midCount = Math.max(1, median(reps.map((r) => r.total)));
    const scale = Math.max(mad, mid / Math.sqrt(midCount));
    if (scale > 0) reps.forEach((r) => (r.is_outlier = Math.abs(r.concentration_per_ml - mid) > 2.8 * scale));
  }

  const same = (key) => (reps.every((r) => r[key] === reps[0][key]) ? reps[0][key] : "mixed");
  // Live, dead, and viability use only photos where live and dead can be told apart. The total uses all.
  const stained = reps.filter((r) => r.viability_percent !== null);
  const live = sum(stained.map((r) => r.live)), dead = sum(stained.map((r) => r.dead));
  const total = sum(reps.map((r) => r.total));
  const viability = live + dead ? (100 * live) / (live + dead) : null;
  const viabilityCI = wilsonInterval95(live, live + dead);

  const counting = Math.sqrt(sum(reps.map((r, i) => (r.total > 0 ? (weights[i] * conc[i]) ** 2 / r.total : 0))));
  const countingHalf = 1.96 * counting;
  // sqrt(sum of squared weights) is 1/sqrt(n) for equal volumes and grows when one photo dominates.
  const spreadHalf = n > 1 ? studentT95(n - 1) * sd * Math.sqrt(sum(weights.map((w) => w * w))) : 0;
  const half = Math.max(countingHalf, spreadHalf);
  let ciLow = Math.max(0, mean - half), ciHigh = mean + half;
  if (total === 0) {
    // The photos add up to one larger empty volume. Without volumes there is no upper limit to give.
    const undiluted = volumesKnown ? sum(reps.map((r, i) => volumes[i] / (1000 * r.dilution_factor))) : 0;
    ciLow = 0;
    ciHigh = undiluted > 0 && Number.isFinite(undiluted) ? ZERO_COUNT_UPPER_95 / undiluted : null;
  }

  const codes = new Set(used.flatMap((p) => p.judged.warning_codes));
  // The worst density of any photo holds for the pool. Without one, the pooled total decides, since pooling cures a low count.
  // A photo with a density warning but no measured range leaves it open: a range from the total would hide the warning.
  const worst = ["saturated", "crowded"].find((status) => reps.some((r) => r.range_status === status));
  const isDense = codes.has("CROWDING_CAUTION") || codes.has("PACKING_HIGH");
  const range = worst || (isDense ? null : countRange(total) || (reps.every((r) => r.range_status) ? "optimal" : null));
  const nuclei = used.filter((p) => p.s.viability_applicable === false).length;
  const counted = `${total} ${nuclei === n ? "nuclei" : "cells"} in ${n} ${n > 1 ? "photos" : "photo"}`;
  const rangeReason = worst
    ? used.filter((p) => p.rep.range_status === worst).map((p) => `${p.label}: ${p.s.range_reason || worst}`).join(" ")
    : { none: `${counted}.`, low_severe: `Low count (${counted}); pool more photos.`, low_caution: `Moderate count (${counted}); 100 bring the counting CV to 10%.` }[range] || "";

  codes.delete("LOW_COUNT");
  if (range === "low_severe") codes.add("LOW_COUNT");
  if (stained.length) codes.delete("VIABILITY_UNAVAILABLE");
  const warningCodes = WARNING_CODES.filter((code) => codes.has(code));

  const warnings = [];
  const ambiguous = labels((p) => p.judged.warning_codes.includes("SCALE_AMBIGUOUS"));
  if (ambiguous.length) {
    warnings.push(`${ambiguous.join(", ")}: ambiguous scale, so the concentration may be off many times over. Set the scale of ${ambiguous.length > 1 ? "these photos" : "this photo"} before using the mean.`);
  }
  for (const [code, note] of Object.entries(PHOTO_NOTES)) {
    const found = labels((p) => p.judged.warning_codes.includes(code));
    if (found.length) warnings.push(`${found.join(", ")}: ${note}`);
  }
  if (leftOut.length) warnings.push(`Left out because cells were not resolved: ${leftOut.join(", ")}.`);
  const repeats = photos.filter((p) => p.rep.is_duplicate).map((p) => p.label);
  if (repeats.length) warnings.push(`${repeats.join(", ")} ${repeats.length > 1 ? "repeat other photos and are" : "repeats another photo and is"} not counted.`);
  const mixed = [["dilution_factor", "dilutions"], ["chamber_type", "chambers"], ["custom_depth_mm", "depths"], ["grid_mode", "grid modes"]]
    .filter(([key]) => same(key) === "mixed").map(([, label]) => label);
  if (nuclei && nuclei < n) mixed.push("nuclei and cell counts");
  if (mixed.length) warnings.push(`Mixed ${mixed.join(", ")}.`);
  const out = labels((p) => p.rep.is_outlier);
  if (out.length) warnings.push(`${out.join(", ")} ${out.length > 1 ? "differ" : "differs"} from the rest.`);
  if (n > 1 && !volumesKnown) warnings.push("Counted area is unknown for some photos, so all photos have equal weight.");
  const unstained = reps.filter((r) => r.viability_percent === null && r.total > 0).length; // a blank photo says nothing about viability
  const isWithheld = codes.has("FOCUS_FAIL") || codes.has("CROWDING_SATURATED"); // the pool shows no viability then
  if (stained.length && unstained && !isWithheld) warnings.push(`Viability from ${n - unstained} of ${n} photos.`);

  // The worst photo sets the status. It stays unknown when the rest passed and one was never judged.
  const status = ["fail", "warn"].find((v) => used.some((p) => p.judged.status === v)) || (used.every((p) => p.judged.isAssessed) ? "pass" : null);
  const known = (values) => values.filter(Number.isFinite);
  const packed = used.map((p, i) => ({ value: p.s.packing_fraction, weight: weights[i] })).filter((p) => Number.isFinite(p.value));
  const unexplained = known(used.map((p) => p.s.unexplained_pct)), focus = known(used.map((p) => p.focusScore));
  const densities = used.map((p) => p.s.density_status);
  const density = densities.includes("high") ? "high" : !densities.every(Boolean) ? null : densities.every((v) => v === "low") ? "low" : "optimal";

  const rounded = (digits) => (v) => (v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits);
  const r1 = rounded(1), r2 = rounded(2);
  const summary = {
    is_pooled: true,
    replicate_count: n,
    duplicates_excluded: repeats.length,
    weighting: volumesKnown ? "volume" : "equal",
    live_count: live, dead_count: dead, total_count: total,
    included_live: live, included_dead: dead, included_total: total,
    viability_applicable: nuclei < n,
    viability_available: stained.length > 0,
    viability_percent: r2(viability ?? 0),
    viability_ci95_low: r2(viabilityCI?.low ?? null),
    viability_ci95_high: r2(viabilityCI?.high ?? null),
    concentration_per_ml: r1(mean),
    between_photo_sd: r1(sd),
    between_photo_cv_percent: r2(cv),
    poisson_cv_percent: mean > 0 ? r2((100 * counting) / mean) : 0,
    concentration_ci95_low: r1(ciLow),
    concentration_ci95_high: r1(ciHigh),
    mean_per_large_square: r2(sum(reps.map((r, i) => (r.mean_per_large_square || 0) * weights[i]))),
    squares_counted: sum(reps.map((r) => r.squares_counted)),
    // Photos counted before areas were recorded leave the total unknown.
    counted_area_mm2: reps.every((r) => r.counted_area_mm2 > 0) ? roundArea(sum(reps.map((r) => r.counted_area_mm2))) : null,
    is_partial_grid: reps.some((r) => r.is_partial_grid),
    dilution_factor: same("dilution_factor"), chamber_type: same("chamber_type"),
    custom_depth_mm: same("custom_depth_mm"), chamber_depth_mm: same("chamber_depth_mm"), grid_mode: same("grid_mode"),
    per_square: [],
    density_status: density,
    range_status: range,
    range_reason: rangeReason,
    unexplained_pct: unexplained.length ? Math.max(...unexplained) : null,
    packing_fraction: packed.length ? rounded(6)(sum(packed.map((p) => p.value * p.weight)) / sum(packed.map((p) => p.weight))) : null,
    qc_status: status,
    warning_codes: warningCodes,
    warnings,
  };
  return {
    summary,
    quality: { qc_status: status, warnings: [...warnings], warning_codes: warningCodes, focus_score: focus.length ? Math.min(...focus) : null },
    replicates: photos.map((p) => p.rep),
    warnings,
    duplicates_excluded: repeats.length,
    exact: {
      weights,
      concentration_per_ml: mean, between_photo_sd: sd, between_photo_cv_percent: cv,
      counting_half_width: countingHalf, spread_half_width: spreadHalf,
      concentration_ci95_low: ciLow, concentration_ci95_high: ciHigh,
      viability_live: live, viability_dead: dead, viability_percent: viability,
      viability_ci95_low: viabilityCI?.low ?? null, viability_ci95_high: viabilityCI?.high ?? null,
    },
  };
}

/** "HEK_01" to "HEK_04" become "HEK_01-04"; anything less regular becomes "<first name>_pooled". */
export function pooledName(records) {
  const parts = records.map((r) => String(r.name || "").match(/^(.+)_(\d+)$/));
  if (records.length > 1 && parts.every((p) => p && p[1] === parts[0][1])) {
    const nums = parts.map((p) => p[2]).sort((a, b) => a - b);
    if (nums.every((v, i) => !i || +v === +nums[i - 1] + 1)) return `${parts[0][1]}_${nums[0]}-${nums[nums.length - 1]}`;
  }
  return `${records[0]?.name || "Sample"}_pooled`;
}

/** One line per photo, for the notes of a pooled record. */
export const replicateNotes = (reps) =>
  `Pooled ${reps.filter((r) => !r.is_duplicate).length} photos: ` +
  reps.map((r) => `${r.name} ${r.total}${r.viability_percent === null ? "" : ` (${r.live}L/${r.dead}D)`}${r.is_outlier ? " outlier" : ""}${r.is_duplicate ? " duplicate, not counted" : ""}`).join("; ");

// ---------- Fluorescence ----------

const CHANNEL_COLORS = { GFP: "#30d158", RFP: "#ff453a", CFP: "#32ade6", AO: "#30d158", PI: "#ff453a" };
const comboLabel = (f, c) => (f.channels.length === 2 ? "Double+" : c.label);

/**
 * Rings for fluorescence results: one circle per cell, split evenly between the channels it is
 * positive for. Unlabeled cells get a thin gray ring.
 */
export function drawFluorescenceRings(ctx, analysis, { lineWidth = 2, showNegative = true, showExcluded = true, hoverId = null } = {}) {
  const ppm = Math.max(analysis.calibration.px_per_micron, 1e-6);
  const keys = analysis.summary.fluorescence.channels;
  for (const c of analysis.cells) {
    if (!c.is_included && !showExcluded) continue;
    const pos = c.is_included ? keys.filter((k) => c.pos?.[k]) : [];
    if (!pos.length && !showNegative) continue;
    const r = Math.max(c.radius_px * 1.15, 8.5 * ppm) + lineWidth;
    ctx.lineWidth = c.id === hoverId ? lineWidth * 1.9 : pos.length ? lineWidth : lineWidth * 0.6;
    const n = Math.max(1, pos.length);
    for (let i = 0; i < n; i++) {
      const from = -Math.PI / 2 + (i * 2 * Math.PI) / n;
      ctx.strokeStyle = pos.length ? (CHANNEL_COLORS[pos[i]] || "#a3a3a3") : "rgba(152, 152, 157, 0.75)";
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, from, from + (2 * Math.PI) / n);
      ctx.stroke();
    }
  }
}

/**
 * Active spillover settings as text, e.g. "GFP->RFP 5.0%", or "" when compensation is off.
 * Settings are { "GFP->RFP": 0.05 } in the saved params or fluorescence summary, or passed in with the export.
 */
function spilloverText(analysis, fallback) {
  const f = analysis?.summary?.fluorescence;
  if (!f) return "";
  const active = Object.entries(f.spillover ?? analysis.params?.spillover ?? fallback ?? {})
    .filter(([pair, v]) => v > 0 && pair.split("->").every((k) => f.channels?.includes(k)));
  if (active.length) return active.map(([pair, v]) => `${pair} ${(v * 100).toFixed(1)}%`).join("; ");
  // Compensated cells keep their raw values, so an unrecorded setting still shows.
  return analysis.is_compensated || isCompensated(analysis) ? "applied (settings not recorded)" : "";
}

function buildFluorescenceDetectionsCSV(analysis) {
  const f = analysis.summary.fluorescence;
  const headers = ["cell_id", "x_px", "y_px", "radius_px", "diameter_um", "confidence", "is_included", "is_manual"];
  for (const k of f.channels) headers.push(`${k.toLowerCase()}_intensity`, `${k.toLowerCase()}_positive`);
  const lines = [headers.join(",")];
  for (const c of analysis.cells || []) {
    const row = [c.id, c.x, c.y, c.radius_px, f.scale_known ? c.diameter_um : "", c.confidence, c.is_included, c.is_manual];
    for (const k of f.channels) row.push(c.fl?.[k] ?? "", !!c.pos?.[k]);
    lines.push(row.map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

// ---------- CSV ----------

const FL_KEYS = ["GFP", "RFP", "CFP"];
const num = (v) => (Number.isFinite(v) ? v : "");

/** ISO time, or "" when the value is not a date. */
const isoDate = (v) => {
  const d = v ? new Date(v) : new Date(NaN);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
};

/**
 * The columns shared by the single and History CSV, one object per record.
 * live_count, dead_count, and total_count are the cells inside the counted squares.
 * A record without a readable summary keeps its name and notes, with blank results.
 */
function summaryRow(record, { channels, combos, spillover, exportedAt }) {
  const a = record.analysis || {};
  const readable = Number.isFinite(a.summary?.concentration_per_ml);
  const s = readable ? withApplicability(a.summary, a.params) : {};
  const f = s.fluorescence;
  // Without brightfield there is no image quality to report, only placeholders.
  const q = (f && !f.has_brightfield ? null : a.quality) || {};
  const judged = readable && !f ? effectiveQuality({ ...a, summary: s }) : null;
  const viability = f ? null : viabilityOf(s, judged);
  const hasSplit = viability !== null || (!f && noViabilityReason(s, judged) === "empty"); // no cells is also no live and no dead ones
  const createdAt = isoDate(record.created_at);
  const hasConc = !f || f.scale_known;
  const conc = (v) => (hasConc && Number.isFinite(v) ? Math.round(v) : "");
  const pooled = !!s.is_pooled;
  const row = {
    timestamp_utc: createdAt || exportedAt,
    sample_name: record.name,
    project: record.project,
    operator: record.operator,
    created_at: createdAt,
    mode: !readable ? "" : f ? "fluorescence" : "brightfield",
    chamber_type: s.chamber_type,
    chamber_depth_mm: readable ? depthOf(s, a.params) : "",
    grid_mode: s.grid_mode,
    dilution_factor: s.dilution_factor,
    squares_counted: s.squares_counted,
    counted_area_mm2: hasConc ? num(s.counted_area_mm2) : "",
    is_partial_grid: readable ? !!s.is_partial_grid : "",
    live_count: hasSplit ? num(s.included_live) : "",
    dead_count: hasSplit ? num(s.included_dead) : "",
    total_count: num(f ? f.total : s.included_total),
    viability_available: readable ? viability !== null : "",
    viability_percent: viability ?? "",
    mean_per_large_square: hasConc ? num(s.mean_per_large_square) : "",
    concentration_cells_per_ml: conc(s.concentration_per_ml),
    ci95_low_cells_per_ml: conc(s.concentration_ci95_low),
    ci95_high_cells_per_ml: conc(s.concentration_ci95_high),
    poisson_cv_percent: num(s.poisson_cv_percent),
    px_per_micron: hasConc ? num(a.calibration?.px_per_micron) : "",
    focus_score: num(q.focus_score),
    glare_ratio: num(q.glare_ratio),
    // About the photo only, as in the other engines. Density and low counts are in range_status.
    qc_status: !readable ? "incomplete_record" : f ? q.qc_status : judged.isAssessed || judged.status !== "pass" ? judged.status : "",
    pooled_photos: pooled ? s.replicate_count : "",
    between_photo_sd_cells_per_ml: pooled ? conc(s.between_photo_sd) : "",
    between_photo_cv_percent: pooled ? num(s.between_photo_cv_percent) : "",
  };
  if (channels.length) row.counted_from = !f ? "" : f.has_brightfield ? "brightfield" : "fluorescence";
  for (const k of channels) {
    const ch = f?.by_channel?.[k], info = f?.info?.[k], cut = f?.thresholds?.[k], id = k.toLowerCase();
    row[`${id}_threshold`] = num(cut);
    row[`${id}_threshold_source`] = !Number.isFinite(cut) || !info ? "" : cut === info.auto_threshold ? "auto" : "manual";
    row[`${id}_positive_cells`] = ch?.positive;
    row[`${id}_positive_percent`] = ch?.percent;
    row[`${id}_positive_cells_per_ml`] = conc(ch?.concentration_per_ml);
    row[`${id}_mean_positive_intensity`] = num(ch?.mean_positive_intensity);
    row[`${id}_saturated_percent`] = num(info?.saturated_percent);
  }
  for (const key of combos) {
    const c = f?.coexpression?.find((x) => x.keys.join("_") === key), id = key.toLowerCase();
    row[`${id}_positive_cells`] = c?.positive;
    row[`${id}_positive_percent`] = c?.percent;
    row[`${id}_positive_cells_per_ml`] = conc(c?.concentration_per_ml);
  }
  if (channels.length) {
    row.unlabeled_cells = f?.negative?.positive;
    row.unlabeled_percent = f?.negative?.percent;
  }
  if (spillover) row.spillover = spilloverText(a, record.spillover);
  row.notes = record.notes;
  // Last, so that the older columns keep their places. Blank range columns mean that it was not measured.
  row.range_status = measuredRange(s);
  row.range_reason = s.range_reason;
  row.unexplained_pct = num(s.unexplained_pct);
  row.engine = readable ? ENGINE_NAME : "";
  row.engine_version = readable ? s.engine_version || a.engine_version || ENGINE_VERSION : "";
  return row;
}

/** One RFC 4180 row per record. Takes History records in the order they should appear. */
export function buildBulkHistoryCSV(records) {
  const usable = (records || []).filter((r) => r && typeof r === "object");
  if (!usable.length) return "";
  const fluor = usable.map((r) => r.analysis?.summary?.fluorescence).filter(Boolean);
  const columns = {
    channels: FL_KEYS.filter((k) => fluor.some((f) => f.channels?.includes(k))),
    combos: [...new Set(fluor.flatMap((f) => (f.coexpression || []).map((c) => c.keys.join("_"))))],
    spillover: usable.some((r) => spilloverText(r.analysis, r.spillover)),
    exportedAt: new Date().toISOString(),
  };
  const rows = usable.map((r) => summaryRow(r, columns));
  const headers = Object.keys(rows[0]);
  return [headers, ...rows.map((row) => headers.map((h) => row[h]))].map((v) => v.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** The open count as a one-row CSV with the same columns as the History CSV. */
export function buildSummaryCSV(analysis, { sampleName = "Sample", project = "", operator = "", notes = "", created_at = null, spillover } = {}) {
  return buildBulkHistoryCSV([
    { analysis, name: sampleName, project, operator, notes, spillover, created_at: created_at || analysis.created_at },
  ]);
}

export function buildDetectionsCSV(analysis) {
  if (analysis.summary.fluorescence) return buildFluorescenceDetectionsCSV(analysis);
  const headers = [
    "cell_id", "x_px", "y_px", "radius_px", "diameter_um", "area_px",
    "circularity", "solidity", "label", "confidence", "square_index",
    "is_included", "was_clump_split", "is_manual", "lab_b",
  ];
  const lines = [headers.join(",")];
  const s = withApplicability(analysis.summary, analysis.params);
  const judged = effectiveQuality({ ...analysis, summary: s });
  const reason = noViabilityReason(s, judged);
  const stained = !reason || reason === "empty";
  for (const c of analysis.cells || []) {
    lines.push([
      c.id, c.x, c.y, c.radius_px, c.diameter_um, c.area_px,
      c.circularity, c.solidity, stained ? (c.is_live ? "live" : "dead") : "", c.confidence,
      c.square_index ?? "", c.is_included, c.was_clump_split, c.is_manual, c.lab_b,
    ].map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

/** Every counting square with its rectangle in image px, cut to the photo. */
function squareRects({ calibration: cal, summary, image_width: imgW, image_height: imgH }) {
  const side = { full_grid_3mm: 3, center_5x5_1mm: 5 }[cal.grid_mode] || 1;
  const cols = cal.is_partial_grid ? cal.sub_grid_cols : side;
  const [ox, oy, w, h] = cal.is_partial_grid
    ? [cal.sub_square_origin_x, cal.sub_square_origin_y, cal.sub_square_step_x, cal.sub_square_step_y]
    : [cal.origin_x, cal.origin_y, cal.grid_width_px / side, cal.grid_height_px / side];
  const clamp = (v, max) => Math.max(0, Math.min(max, v));
  return (summary.per_square || []).map((sq) => {
    const x = ox + (sq.index % cols) * w, y = oy + Math.floor(sq.index / cols) * h;
    const x0 = clamp(x, imgW), y0 = clamp(y, imgH);
    return { sq, x: x0, y: y0, w: clamp(x + w, imgW) - x0, h: clamp(y + h, imgH) - y0 };
  }).filter((r) => r.w > 0 && r.h > 0);
}

/**
 * Outline the counted part of a cropped grid: its top and left edges count (solid), its bottom and
 * right edges do not (dashed). Lines between two counted squares are plain.
 */
function drawCountedEdges(ctx, rects, cols, { lineWidth, stroke, included, excluded }) {
  const counted = new Set(rects.filter((r) => r.sq.selected).map((r) => r.sq.index));
  const shared = new Path2D(), inside = new Path2D(), outside = new Path2D();
  const line = (path, x0, y0, x1, y1) => { path.moveTo(x0, y0); path.lineTo(x1, y1); };
  for (const { sq, x, y, w, h } of rects) {
    if (!sq.selected) continue;
    const i = sq.index, col = i % cols;
    line(counted.has(i - cols) ? shared : inside, x, y, x + w, y);
    line(col > 0 && counted.has(i - 1) ? shared : inside, x, y, x, y + h);
    if (!counted.has(i + cols)) line(outside, x, y + h, x + w, y + h);
    if (col === cols - 1 || !counted.has(i + 1)) line(outside, x + w, y, x + w, y + h);
  }
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = stroke;
  ctx.stroke(shared);
  ctx.lineWidth = lineWidth * 1.3;
  ctx.strokeStyle = excluded;
  ctx.setLineDash([lineWidth * 4, lineWidth * 3]);
  ctx.stroke(outside);
  ctx.setLineDash([]);
  ctx.strokeStyle = included;
  ctx.stroke(inside);
}

/** Tint the counted squares and dim the uncounted ones cut off by the frame or eyepiece. */
export function drawSquares(ctx, analysis, { lineWidth = 1.2, stroke = "#0071e3", included = "#248a3d", excluded = "#d70015" } = {}) {
  const cal = analysis.calibration;
  const partial = !!cal.is_partial_grid;
  const rects = squareRects(analysis);
  ctx.save();
  ctx.setLineDash([]);
  if (partial) {
    ctx.lineWidth = lineWidth * 0.7;
    ctx.strokeStyle = "rgba(110, 110, 115, 0.45)";
    for (const r of rects) ctx.strokeRect(r.x, r.y, r.w, r.h);
  }
  ctx.fillStyle = "rgba(16, 16, 18, 0.3)";
  for (const r of rects) if (r.sq.is_clipped && !r.sq.selected) ctx.fillRect(r.x, r.y, r.w, r.h);
  if (partial || cal.grid_mode === "center_5x5_1mm") {
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = stroke;
    ctx.fillStyle = "rgba(10, 132, 255, 0.08)";
    for (const r of rects) {
      if (!r.sq.selected) continue;
      ctx.fillRect(r.x, r.y, r.w, r.h);
      if (!partial) ctx.strokeRect(r.x, r.y, r.w, r.h);
    }
  }
  if (partial) drawCountedEdges(ctx, rects, cal.sub_grid_cols, { lineWidth, stroke, included, excluded });
  ctx.restore();
}

export function renderAnnotatedCanvas(baseImage, analysis) {
  const canvas = document.createElement("canvas");
  canvas.width = analysis.image_width;
  canvas.height = analysis.image_height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(baseImage, 0, 0, canvas.width, canvas.height);

  const cal = analysis.calibration;
  const lw = Math.max(1.8, canvas.width / 460);
  const rotRad = ((cal.rotation_deg || 0) * Math.PI) / 180;
  ctx.save();
  if (Math.abs(rotRad) > 1e-6) {
    const rcx = cal.rotation_cx ?? canvas.width / 2;
    const rcy = cal.rotation_cy ?? canvas.height / 2;
    ctx.translate(rcx, rcy);
    ctx.rotate(-rotRad);
    ctx.translate(-rcx, -rcy);
  }
  if (cal.is_partial_grid) {
    drawSquares(ctx, analysis, { lineWidth: lw * 0.7 });
  } else if (cal.grid_mode !== "free_fov" && cal.grid_width_px > 10) {
    drawSquares(ctx, analysis, { lineWidth: lw * 0.7 });
    const ox = cal.origin_x, oy = cal.origin_y, gw = cal.grid_width_px, gh = cal.grid_height_px;
    ctx.lineWidth = lw;
    ctx.strokeStyle = "#248a3d";
    ctx.beginPath();
    ctx.moveTo(ox, oy + gh); ctx.lineTo(ox, oy); ctx.lineTo(ox + gw, oy);
    ctx.stroke();

    ctx.strokeStyle = "#d70015";
    ctx.setLineDash([lw * 4, lw * 3]);
    ctx.beginPath();
    ctx.moveTo(ox + gw, oy); ctx.lineTo(ox + gw, oy + gh); ctx.lineTo(ox, oy + gh);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();

  if (analysis.summary.fluorescence) {
    drawFluorescenceRings(ctx, analysis, { lineWidth: lw });
    return canvas;
  }

  // Green and red mean live and dead, so where those are withheld or do not apply every counted cell is blue.
  const isNeutral = ["nuclei", "saturated", "focus"].includes(noViabilityReason(withApplicability(analysis.summary, analysis.params), effectiveQuality(analysis)));
  for (const c of analysis.cells || []) {
    const r = Math.max(4.5, c.radius_px);
    ctx.strokeStyle = !c.is_included ? "#86868b" : isNeutral ? "#0071e3" : c.is_live ? "#248a3d" : "#d70015";
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  return canvas;
}

// ---------- PDF ----------

const PDF_CHARS = {
  "\u00b5": "u", "\u03bc": "u", "\u00b2": "2", "\u00b3": "3", "\u00d7": "x", "\u00f7": "/", "\u00b1": "+/-", "\u00b0": " deg", "\u00b7": "-",
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2212": "-", "\u2022": "-", "\u2026": "...",
  "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2190": "<-", "\u2192": "->", "\u2264": "<=", "\u2265": ">=", "\u2248": "~",
  "\u00df": "ss", "\u00e6": "ae", "\u00c6": "AE", "\u0153": "oe", "\u0152": "OE", "\u00f8": "o", "\u00d8": "O", "\u0142": "l", "\u0141": "L",
  "\u0111": "d", "\u0110": "D", "\u0131": "i", "\u00a9": "(c)", "\u00ae": "(R)", "\u2122": "TM", "\u20ac": "EUR",
};
const GREEK = Object.fromEntries(
  "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma sigma tau upsilon phi chi psi omega"
    .split(" ").flatMap((name, i) => {
      const lower = String.fromCharCode(0x3b1 + i), upper = lower.toUpperCase(); // 0x3c2 and 0x3c3 are both sigma
      return [[upper, name[0].toUpperCase() + name.slice(1)], [lower, name]];
    })
);

/** Text the built-in PDF fonts can draw. Accents are dropped, common symbols spelled out, the rest is "?". */
export function pdfText(value) {
  return Array.from(String(value ?? "").replace(/[^\S\n]+/g, " ").normalize("NFC"), (ch) => {
    if (/[\x20-\x7e\n]/.test(ch)) return ch;
    const known = PDF_CHARS[ch] ?? GREEK[ch];
    if (known !== undefined) return known;
    if (/[\p{M}\p{C}]/u.test(ch)) return "";
    return ch.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/g, "") || "?";
  }).join("");
}

// Helvetica advance widths for characters 32 to 126, in 1/1000 of the font size.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const PAGE = { left: 44, right: 568, top: 742, bottom: 60, maxChars: 110 };

/** Break text into lines that fit the page. Keeps line breaks and splits words longer than a line. */
export function wrapPdfText(value, size = 9.5, bold = false) {
  const limit = ((PAGE.right - PAGE.left) * 1000) / (size * (bold ? 1.1 : 1)); // bold is up to 10% wider
  const widthOf = (str) => sum(Array.from(str, (ch) => HELVETICA[ch.charCodeAt(0) - 32]));
  const fits = (str) => str.length <= PAGE.maxChars && widthOf(str) <= limit;
  const lines = [];
  for (const paragraph of pdfText(value).split("\n")) {
    let line = "";
    for (let word of paragraph.trimEnd().split(" ")) {
      const joined = line ? `${line} ${word}` : word;
      if (fits(joined)) { line = joined; continue; }
      if (line) lines.push(line);
      while (!fits(word)) {
        let n = Math.min(word.length, PAGE.maxChars);
        while (!fits(word.slice(0, n))) n--;
        lines.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

/** Drawing operators for one or more pages, filled from the top down. */
class PdfPages {
  constructor() {
    this.pages = [[]];
    this.y = PAGE.top + 18;
  }
  get ops() { return this.pages[this.pages.length - 1]; }
  newPage() {
    this.pages.push([]);
    this.y = PAGE.top + 18;
  }
  drawText(text, x, y, size, bold = false) {
    const escaped = pdfText(text).replace(/[()\\]/g, "\\$&");
    this.ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${y.toFixed(1)} Td (${escaped}) Tj ET`);
  }
  /** Wrapped text below what is already there. `gap` is the distance from the line above. */
  put(text, { bold = false, size = 9.5, gap = 16 } = {}) {
    wrapPdfText(text, size, bold).forEach((line, i) => {
      this.y -= i ? size * 1.3 : gap;
      if (this.y < PAGE.bottom) {
        this.newPage();
        this.y -= 18;
      }
      this.drawText(line, PAGE.left, this.y, size, bold);
    });
  }
}

const SEVERITIES = ["pass", "caution", "warn", "fail"];

/** What the PDF and the share text say about a brightfield count. `label` is the worse of photo QC and verdict. */
function qcReport(analysis) {
  const judged = effectiveQuality(analysis);
  const verdict = resolveVerdict(analysis);
  const label = SEVERITIES[Math.max(SEVERITIES.indexOf(judged.status), SEVERITIES.indexOf(verdict.severity))];
  return {
    judged, verdict,
    label: label === "pass" && !judged.isAssessed ? "not assessed" : label,
    isSaturated: verdict.rangeStatus === "saturated",
    noViability: noViabilityReason(withApplicability(analysis.summary, analysis.params), judged),
  };
}

const NO_VIABILITY = { focus: "withheld, out of focus", "small cells": "withheld, cells too small", grayscale: "grayscale image", empty: "no cells counted", unknown: "not recorded" };
const dilutionText = (v) => (typeof v === "string" ? v : `${v ?? 1}x`);
/** Fewer than 100 cells, where counting error matters most. */
const isLowCount = (s) => s.included_total > 0 && s.included_total < LOW_CAUTION_N;

/** 95% interval of the viability, e.g. "62.1% to 96.3%". "" when there is none. */
function viabilityIntervalText(s) {
  const limits = Number.isFinite(s.viability_ci95_low) && Number.isFinite(s.viability_ci95_high)
    ? { low: s.viability_ci95_low, high: s.viability_ci95_high }
    : wilsonInterval95(s.included_live, s.included_live + s.included_dead);
  return limits ? `${limits.low.toFixed(1)}% to ${limits.high.toFixed(1)}%` : "";
}

/** "low_severe: Low count (12 cells ...)", or "" when the density was not measured. */
const rangeText = (s) => {
  const range = measuredRange(s);
  return range && `${range}${s.range_reason ? `: ${s.range_reason}` : ""}`;
};

/** "3 photos, between-photo CV 5.4%, 1 duplicate not counted" */
const pooledText = (s) => [
  `${s.replicate_count} ${s.replicate_count === 1 ? "photo" : "photos"}`,
  Number.isFinite(s.between_photo_cv_percent) && `between-photo CV ${s.between_photo_cv_percent.toFixed(1)}%`,
  s.duplicates_excluded > 0 && `${s.duplicates_excluded} ${s.duplicates_excluded === 1 ? "duplicate" : "duplicates"} not counted`,
].filter(Boolean).join(", ");

const sci = (v) => (Number.isFinite(v) ? v.toExponential(2) : "-");
const fixed = (v, digits) => (Number.isFinite(v) ? v.toFixed(digits) : "-");

function putFluorescenceMetrics(doc, analysis, spillover) {
  const s = analysis.summary;
  const f = s.fluorescence;
  if (f.scale_known) {
    doc.put(`Concentration: ${sci(s.concentration_per_ml)} cells/mL   (${f.total} cells)`, { bold: true, size: 12, gap: 30 });
    doc.put(`95% Poisson CI: [${sci(s.concentration_ci95_low)} - ${sci(s.concentration_ci95_high)}] cells/mL   (CV: +/-${fixed(s.poisson_cv_percent, 1)}%)`, { size: 10 });
  } else {
    doc.put(`Cells: ${f.total}   (image scale not set, so no concentration)`, { bold: true, size: 12, gap: 30 });
  }
  f.channels.forEach((k, i) => {
    const ch = f.by_channel[k], cut = f.thresholds?.[k];
    const manual = cut !== f.info?.[k]?.auto_threshold;
    doc.put(`${k}+: ${fixed(ch.percent, 1)}%   (${ch.positive} of ${f.total})   |   Threshold: ${fixed(cut, 1)} ${manual ? "manual" : "auto"}   |   Mean intensity of positives: ${fixed(ch.mean_positive_intensity, 1)}`, { size: 10, gap: i ? 15 : 21 });
  });
  if (f.coexpression?.length) {
    doc.put(f.coexpression.map((c) => `${comboLabel(f, c)}: ${fixed(c.percent, 1)}% (${c.positive})`).join("   |   "), { size: 10, gap: 15 });
  }
  const spill = spilloverText(analysis, spillover);
  if (spill) doc.put(`Spillover compensation: ${spill}`);
  doc.put(`Counted from: ${f.has_brightfield ? "brightfield" : "fluorescence only (labeled cells)"}   |   Dilution: ${s.dilution_factor}x${f.scale_known ? `   |   Scale: ${fixed(analysis.calibration?.px_per_micron, 4)} px/um` : ""}`);
  if (f.scale_known && s.counted_area_mm2 > 0) doc.put(`Counted area: ${s.counted_area_mm2.toFixed(2)} mm2`);
}

function putBrightfieldMetrics(doc, analysis, report) {
  const s = withApplicability(analysis.summary, analysis.params), q = analysis.quality || {};
  const n = s.included_total, unit = unitOf(s);
  const depth = depthOf(s, analysis.params);
  const square = s.is_partial_grid ? "mm2" : s.grid_mode === "center_5x5_1mm" ? "0.2x0.2 mm square" : "1x1 mm square";
  doc.put(`Concentration: ${sci(s.concentration_per_ml)} ${unit}/mL`, { bold: true, size: 12, gap: 30 });
  doc.put(`95% ${s.is_pooled ? "" : "Poisson "}CI: [${sci(s.concentration_ci95_low)} - ${sci(s.concentration_ci95_high)}] ${unit}/mL   (CV: +/-${fixed(s.poisson_cv_percent, 1)}%)`, { size: 10 });
  if (isLowCount(s) && !report.isSaturated && uncertaintyText(s)) doc.put(`Low count, N = ${n}: ${uncertaintyText(s)}`, { size: 10, bold: true });
  if (n === 0 && !report.isSaturated && zeroCountText(s, analysis.params)) doc.put(`None detected: ${zeroCountText(s, analysis.params)}`, { size: 10 });
  if (s.is_pooled) doc.put(`Pooled: ${pooledText(s)}`, { size: 10 });
  if (report.noViability === "nuclei") doc.put(`Total nuclei: ${n}`, { bold: true, size: 12, gap: 22 });
  else if (report.isSaturated) doc.put(`Total: ${n} (cells not resolved)`, { bold: true, size: 12, gap: 22 });
  else {
    const viability = report.noViability ? null : s.viability_percent;
    const interval = isLowCount(s) && viabilityIntervalText(s);
    const split = s.included_live + s.included_dead === n ? `Live: ${s.included_live}   |   Dead: ${s.included_dead}   |   ` : "";
    doc.put(viability === null
      ? `Viability: N/A (${NO_VIABILITY[report.noViability]})   (Total: ${n})`
      : `Viability: ${viability.toFixed(1)}%${interval ? ` (95% CI ${interval})` : ""}   (${split}Total: ${n})`, { bold: true, size: 12, gap: 22 });
  }
  doc.put(`Mean per ${square}: ${fixed(s.mean_per_large_square, 1)}   |   Dilution: ${dilutionText(s.dilution_factor)}   |   Chamber: ${s.chamber_type}${depth ? ` (${depth === "mixed" ? "mixed depths" : `${depth} mm`})` : ""}`, { size: 10 });
  if (!s.is_pooled) doc.put(`Calibration: ${fixed(analysis.calibration?.px_per_micron, 4)} px/um   |   Focus: ${fixed(q.focus_score, 0)}   |   Glare: ${fixed(q.glare_ratio * 100, 1)}%   |   Uniformity: ${fixed(q.illumination_uniformity * 100, 0)}%`);
  if (rangeText(s)) doc.put(`Range: ${rangeText(s)}`);
  if (s.counted_area_mm2 > 0) {
    doc.put(`Counted area: ${s.counted_area_mm2.toFixed(2)} mm2${s.is_partial_grid ? `   (partial grid, ${s.squares_counted} squares)` : ""}`);
  }
}

/** The annotated photo as JPEG bytes, at most 900 px on its long side. */
function annotatedJpeg(baseImage, analysis) {
  const ann = renderAnnotatedCanvas(baseImage, analysis);
  const scale = Math.min(1, 900 / Math.max(ann.width, ann.height));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(ann.width * scale));
  out.height = Math.max(1, Math.round(ann.height * scale));
  out.getContext("2d").drawImage(ann, 0, 0, out.width, out.height);
  const bin = atob(out.toDataURL("image/jpeg", 0.88).split(",")[1]);
  return { bytes: Uint8Array.from(bin, (ch) => ch.charCodeAt(0)), width: out.width, height: out.height };
}

/**
 * Pure JavaScript PDF 1.4 report builder with embedded JPEG annotated micrograph.
 * Dated by `created_at` when the count was saved. Long notes and warnings wrap, onto a second page if needed.
 */
export async function buildPDFBlob(baseImage, analysis, { sampleName = "Sample", project = "", operator = "", notes = "", created_at = null, spillover } = {}) {
  const s = analysis.summary;
  const q = analysis.quality;
  const fluor = s.fluorescence;
  const jpeg = baseImage ? annotatedJpeg(baseImage, analysis) : null;

  const report = fluor ? null : qcReport(analysis);

  const doc = new PdfPages();
  if (report?.isSaturated) doc.put(SATURATED_WARNING, { bold: true, size: 11, gap: 14 });
  const date = isoDate(created_at || analysis.created_at) || new Date().toISOString();
  doc.put(`CytoCount - ${sampleName}`, { bold: true, size: 18, gap: report?.isSaturated ? 28 : 18 });
  doc.put(`Date: ${date.slice(0, 16).replace("T", " ")} UTC   |   Project: ${project || "-"}   |   Initials: ${operator || "-"}`, { gap: 18 });
  if (fluor) putFluorescenceMetrics(doc, analysis, spillover);
  else putBrightfieldMetrics(doc, analysis, report);

  // Without brightfield the stored status is only a placeholder.
  const status = report ? report.label : fluor.has_brightfield ? q?.qc_status || "not assessed" : "not assessed (no brightfield)";
  const warnings = report?.judged.warnings ?? [...new Set([...(q?.warnings || []), ...(fluor.warnings || []), ...(s.warnings || [])])];
  const problem = report && report.verdict.severity !== "pass" ? report.verdict : null;
  doc.put(`QC status: ${status}${problem ? `   |   ${problem.title}` : warnings.length ? "" : "   |   Warnings: none"}`, { bold: status !== "pass" || warnings.length > 0 });
  // The banner, the low count line, or one of the warnings below may already say it.
  if (problem && !report.isSaturated && problem.code !== "LOW_COUNT" && !warnings.includes(problem.detail)) doc.put(problem.detail, { gap: 13 });
  warnings.forEach((w) => doc.put(`Warning: ${w}`, { gap: 13 }));
  if (notes) doc.put(`Notes: ${notes}`);

  // Divider, then the photo centered below it, on a new page when too little room is left.
  const minPhoto = 180;
  let dividerY = doc.y - 14;
  if (jpeg && dividerY - 90 < minPhoto) {
    doc.newPage();
    dividerY = PAGE.top;
  }
  doc.ops.push(`0.85 0.85 0.87 RG 0.75 w ${PAGE.left} ${dividerY.toFixed(1)} m ${PAGE.right} ${dividerY.toFixed(1)} l S`);
  if (jpeg) {
    const scale = Math.min(460 / jpeg.width, Math.min(440, dividerY - 90) / jpeg.height);
    const w = jpeg.width * scale, h = jpeg.height * scale;
    const y = dividerY - 18 - h;
    doc.ops.push(`q ${w.toFixed(1)} 0 0 ${h.toFixed(1)} ${((612 - w) / 2).toFixed(1)} ${y.toFixed(1)} cm /Im0 Do Q`);
    const caption = fluor
      ? `Rings: ${fluor.channels.map((k) => `${{ GFP: "green", RFP: "red", CFP: "blue" }[k]} = ${k}+`).join(", ")}, split = positive for both, gray = unlabeled.`
      : report.noViability
      ? "Annotated micrograph: counted cells ringed. Top/left borders included; bottom/right excluded."
      : "Annotated micrograph: green = live, red = dead. Top/left borders included; bottom/right excluded.";
    doc.drawText(caption, PAGE.left, y - 16, 8.5);
  }

  const count = doc.pages.length;
  const footer = "CytoCount - Research use only. Not a medical diagnostic device.";
  doc.pages.forEach((ops, i) =>
    ops.push(`BT /F1 8 Tf ${PAGE.left} 36 Td (${footer}${count > 1 ? `   Page ${i + 1} of ${count}` : ""}) Tj ET`)
  );

  // Assemble PDF objects: 1 catalog, 2 page tree, 3-4 fonts, 5 photo, then a page and its content per page.
  const encoder = new TextEncoder();
  const chunks = [];
  const offsets = [];
  let byteLen = 0;
  const push = (data) => {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    chunks.push(bytes);
    byteLen += bytes.length;
  };
  const addObject = (dict, stream = null) => {
    offsets.push(byteLen);
    push(`${offsets.length} 0 obj\n${dict}\n`);
    if (stream) {
      push("stream\n");
      push(stream);
      push("\nendstream\n");
    }
    push("endobj\n");
  };

  push("%PDF-1.4\n%\xFF\xFF\xFF\xFF\n");
  const firstPage = jpeg ? 6 : 5;
  addObject("<< /Type /Catalog /Pages 2 0 R >>");
  addObject(`<< /Type /Pages /Kids [${doc.pages.map((_, i) => `${firstPage + 2 * i} 0 R`).join(" ")}] /Count ${count} >>`);
  addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  if (jpeg) {
    addObject(`<< /Type /XObject /Subtype /Image /Width ${jpeg.width} /Height ${jpeg.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.bytes.length} >>`, jpeg.bytes);
  }
  const resources = `<< /Font << /F1 3 0 R /F2 4 0 R >>${jpeg ? " /XObject << /Im0 5 0 R >>" : ""} >>`;
  doc.pages.forEach((ops, i) => {
    const content = encoder.encode(ops.join("\n"));
    addObject(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${firstPage + 2 * i + 1} 0 R >>`);
    addObject(`<< /Length ${content.length} >>`, content);
  });

  const xrefPos = byteLen;
  const size = offsets.length + 1;
  push(`xref\n0 ${size}\n0000000000 65535 f \n`);
  offsets.forEach((offset) => push(`${String(offset).padStart(10, "0")} 00000 n \n`));
  push(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);
  return new Blob(chunks, { type: "application/pdf" });
}

/** File name without path separators, spaces, or characters that Windows and macOS reject. */
export const safeFilename = (name) =>
  String(name || "").replace(/[\s/\\:*?"<>|\u0000-\u001f]+/g, "_").replace(/^\.+/, "") || "cytocount";

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = safeFilename(filename);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const cleanInline = (v) => String(v ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();

/** Plain-text concentration string suited for SMS, email, and lab notes. */
export function formatConcPlain(v) {
  if (!Number.isFinite(v) || v < 0) return "--";
  if (v === 0) return "0";
  if (v >= 1e5) return v.toExponential(2).replace("+", "");
  return Math.round(v).toLocaleString("en-US");
}

/** Concise plain-text count summary for native share sheets and email bodies. */
export function buildShareSummaryText(analysis, { sampleName = "Sample", project = "", operator = "", notes = "" } = {}) {
  if (!analysis || !analysis.summary) return "";
  const s = withApplicability(analysis.summary, analysis.params);
  const f = s.fluorescence;
  const name = cleanInline(sampleName) || "Sample";
  const lines = [`Sample: ${name}`];

  if (f) {
    const conc = f.scale_known ? `${formatConcPlain(s.concentration_per_ml)} cells/mL` : "Scale not set";
    lines.push(`Concentration: ${conc} (${f.total} total cells)`);
    for (const k of f.channels || []) {
      const ch = f.by_channel?.[k];
      if (!ch) continue;
      lines.push(`${k}+: ${Number(ch.percent || 0).toFixed(1)}% (${ch.positive}/${f.total})`);
    }
    if (f.negative) {
      lines.push(`Unlabeled: ${Number(f.negative.percent || 0).toFixed(1)}% (${f.negative.positive}/${f.total})`);
    }
  } else {
    const { judged, verdict, label, isSaturated: isUnresolved, noViability } = qcReport(analysis);
    const est = judged.scaleEstimated;
    const total = Number(s.included_total || 0), unit = unitOf(s);
    if (isUnresolved) lines.unshift(SATURATED_WARNING);
    if (s.is_pooled) lines.push(`Pooled: ${pooledText(s)}`);
    const countDetail = total > 0 && noViability === "grayscale"
      ? `(${total} cells counted, grayscale)`
      : noViability || s.included_live + s.included_dead !== total
        ? `(${total} ${unit} counted)`
        : `(${total} counted: ${s.included_live} live, ${s.included_dead} dead)`;
    lines.push(`Concentration: ${formatConcPlain(s.concentration_per_ml)} ${unit}/mL${est ? " (ESTIMATE - grid not found)" : ""} ${countDetail}`);
    // Counting error says nothing about cells that were never resolved.
    const spread = !isUnresolved && (isLowCount(s) || s.is_pooled) && uncertaintyText(s);
    if (spread) lines.push(`Uncertainty: ${spread}`);
    const limit = total === 0 && !isUnresolved && zeroCountText(s, analysis.params);
    if (limit) lines.push(`None detected: ${limit}`);
    if (noViability === "nuclei") lines.push(`Total nuclei: ${total}`);
    else if (!isUnresolved) {
      const interval = !noViability && isLowCount(s) && viabilityIntervalText(s);
      const reason = { grayscale: " (grayscale)", focus: " (withheld, out of focus)", "small cells": " (withheld, cells too small)" }[noViability] ?? "";
      lines.push(`Viability: ${noViability ? `N/A${reason}` : `${s.viability_percent.toFixed(1)}%${interval ? ` (95% CI ${interval})` : ""}`}`);
    }
    const chamberName = CHAMBERS[s.chamber_type]?.name || s.chamber_type || "Custom";
    const depth = depthOf(s, analysis.params);
    const area = Number.isFinite(s.counted_area_mm2) && s.counted_area_mm2 > 0 ? `${s.counted_area_mm2.toFixed(3)} mm2` : "--";
    lines.push(`Chamber: ${chamberName}${depth ? ` (${depth === "mixed" ? "mixed depths" : `${depth} mm`})` : ""} | Dilution: ${dilutionText(s.dilution_factor)} | Area: ${area}`);
    if (rangeText(s) || s.is_pooled) lines.push(`Range: ${cleanInline(rangeText(s)) || "not measured"}`);
    // The warning that explains the verdict, else the verdict itself. A passing count names its first note.
    const note = est
      ? "grid not found; align scale before using concentration"
      : isUnresolved
        ? "cells not resolved; dilute 10x and recount"
        : verdict.severity === "pass"
          ? judged.warnings[0]
          : verdict.code === "LOW_COUNT" // the uncertainty has its own line above
            ? `low count, N = ${total}; count more squares or pool more photos`
            : judged.warnings.find((w) => isAbout(w, verdict.code)) ?? verdict.detail;
    lines.push(`QC: ${label === "not assessed" ? label : label.toUpperCase()}${note ? ` (${cleanInline(note)})` : ""}`);
    if (s.is_pooled) {
      for (const w of judged.warnings) if (w !== note) lines.push(`Note: ${cleanInline(w)}`);
    } else if (s.density_status === "high" && !lines[lines.length - 1].toLowerCase().includes("high density")) {
      const per = s.is_partial_grid || s.grid_mode === "free_fov" ? "mm2" : "sq";
      lines.push(`Note: High density (${Math.round(s.mean_per_large_square || 0)}/${per}); consider diluting.`);
    }
  }

  const metaParts = [];
  if (cleanInline(project)) metaParts.push(`Project: ${cleanInline(project)}`);
  if (cleanInline(operator)) metaParts.push(`Operator: ${cleanInline(operator)}`);
  if (metaParts.length) lines.push(metaParts.join(" | "));
  const cleanNotes = cleanInline(notes);
  if (cleanNotes) lines.push(`Notes: ${cleanNotes.length > 200 ? `${cleanNotes.slice(0, 197)}...` : cleanNotes}`);
  return lines.join("\n");
}

const isUnresolvedRecord = (r) => !r.analysis?.summary?.fluorescence && resolveVerdict(r)?.rangeStatus === "saturated";

/** Compact plain-text summary accompanying a shared History CSV. */
export function buildHistoryShareText(records) {
  const usable = (records || []).filter((r) => r && typeof r === "object");
  if (!usable.length) return "";
  const lines = [`CytoCount History (${usable.length} ${usable.length === 1 ? "count" : "counts"})`];
  // Names every affected count, also those that are only in the attached CSV.
  const unresolved = usable.filter((r) => isUnresolvedRecord(r)).map((r) => cleanInline(r.name || "Untitled"));
  if (unresolved.length) lines.unshift(SATURATED_WARNING, `Affects: ${unresolved.join(", ")}`);
  const preview = usable.slice(0, 5);
  for (const r of preview) {
    const a = r.analysis || {};
    const s = withApplicability(a.summary || {}, a.params);
    const f = s.fluorescence;
    const name = cleanInline(r.name || "Untitled");
    if (f) {
      const conc = f.scale_known ? `${formatConcPlain(s.concentration_per_ml)}/mL` : `${f.total} cells`;
      lines.push(`- ${name}: ${conc}`);
    } else {
      const judged = effectiveQuality(a);
      const viab = viabilityOf(s, judged);
      const range = resolveVerdict(a)?.rangeStatus;
      const spread = isLowCount(s) && range !== "saturated" ? uncertaintyText(s).replace(/ \(.*/, "") : "";
      const conc = `${formatConcPlain(s.concentration_per_ml)}/mL${judged.scaleEstimated ? " (est)" : ""}${spread && ` ${spread}`}`;
      const detail = range === "saturated" ? "CELLS NOT RESOLVED, likely much higher"
        : s.viability_applicable === false ? `${s.included_total} nuclei`
        : viab === null ? "viab N/A" : `${viab.toFixed(1)}% viable`;
      lines.push(`- ${name}: ${conc}, ${detail}${range === "crowded" ? ", crowded" : ""}`);
    }
  }
  if (usable.length > preview.length) {
    lines.push(`... and ${usable.length - preview.length} more in attached CSV`);
  }
  return lines.join("\n");
}

/** Build a safe mailto: URI, capping body length so mobile mail clients never drop it. */
export function buildMailtoURL({ subject = "CytoCount", body = "", maxBodyChars = 1800 } = {}) {
  const cleanSub = cleanInline(subject) || "CytoCount";
  let safeBody = String(body ?? "").replace(/\r\n/g, "\n");
  if (safeBody.length > maxBodyChars) {
    const suffix = "\n...(truncated; use Share CSV for full file)";
    safeBody = safeBody.slice(0, Math.max(0, maxBodyChars - suffix.length)).trimEnd() + suffix;
  }
  return `mailto:?subject=${encodeURIComponent(cleanSub)}&body=${encodeURIComponent(safeBody)}`;
}

/** Build email subject, body (human summary + Summary CSV), and mailto: URL for an open analysis. */
export function buildEmailExport(analysis, meta = {}) {
  const sampleName = cleanInline(meta.sampleName) || "Sample";
  const subject = `CytoCount: ${sampleName}`;
  const summary = buildShareSummaryText(analysis, meta);
  const csv = buildSummaryCSV(analysis, meta).replace(/^\uFEFF/, "").trim();
  const body = csv ? `${summary}\n\nSummary CSV:\n${csv}` : summary;
  return { subject, body, url: buildMailtoURL({ subject, body }) };
}

/** Open a mailto: link via an anchor click so PWAs and SPAs never navigate away. */
export function openMailto(url, doc = globalThis.document) {
  if (!String(url).startsWith("mailto:")) throw new Error("Invalid mailto URL");
  const a = doc.createElement("a");
  a.href = url;
  a.style.display = "none";
  doc.body.appendChild(a);
  a.click();
  a.remove();
}

function tryCanShare(nav, payload) {
  try {
    return typeof nav?.canShare === "function" && Boolean(nav.canShare(payload));
  } catch {
    return false;
  }
}

/** True when the current browser supports native Web Share with file attachments. */
export function canShareFiles(nav = globalThis.navigator, filename = "cytocount.csv", mimeType = "text/csv") {
  if (!nav || typeof nav.share !== "function" || typeof nav.canShare !== "function" || typeof File !== "function") {
    return false;
  }
  const baseType = String(mimeType || "application/octet-stream").split(";")[0].trim() || "application/octet-stream";
  try {
    const probe = new File(["a"], safeFilename(filename), { type: baseType });
    return tryCanShare(nav, { files: [probe] });
  } catch {
    return false;
  }
}

/**
 * Share a generated file via the OS Share Sheet (Messages, Mail, AirDrop, etc.) when supported,
 * falling back cleanly to a direct file download on browsers without file-share support.
 * Returns { method: "share" | "cancelled" | "download" | "download_fallback", filename }.
 */
export async function shareOrDownloadFile(
  blob,
  filename,
  { title = "", text = "", nav = globalThis.navigator, download = triggerDownload } = {}
) {
  const safeName = safeFilename(filename);
  const baseType = String(blob?.type || "application/octet-stream").split(";")[0].trim() || "application/octet-stream";
  if (nav && typeof nav.share === "function" && typeof nav.canShare === "function" && typeof File === "function") {
    let file = null;
    try {
      file = new File([blob], safeName, { type: baseType });
    } catch {
      file = null;
    }
    if (file) {
      const candidates = [];
      if (title && text) candidates.push({ files: [file], title, text });
      if (title) candidates.push({ files: [file], title });
      candidates.push({ files: [file] });
      const payload = candidates.find((p) => tryCanShare(nav, p));
      if (payload) {
        try {
          await nav.share(payload);
          return { method: "share", filename: safeName };
        } catch (err) {
          if (err?.name === "AbortError") {
            return { method: "cancelled", filename: safeName };
          }
          download(blob, safeName);
          return { method: "download_fallback", filename: safeName, error: err };
        }
      }
    }
  }
  download(blob, safeName);
  return { method: "download", filename: safeName };
}

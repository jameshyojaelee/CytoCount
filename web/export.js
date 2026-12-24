/**
 * CytoCount: 100% Client-Side Exporters (CSV, Annotated PNG, and Pure-JS PDF Report).
 * Zero external libraries; works completely offline.
 */

import { isCompensated } from "./db.js";

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** One CSV cell. Text a spreadsheet would run as a formula gets a leading apostrophe. */
export function csvCell(v) {
  let s = String(v ?? "");
  if (typeof v === "string" && /^[=+\-@\t\r\n]/.test(s) && !NUMERIC.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Without color, live and dead cells cannot be told apart. */
export const isGrayscale = (s) => s?.viability_available === false;

/** Viability in percent, or null when there is none: a grayscale image, or no counted cells. */
export const viabilityOf = (s) =>
  !s || isGrayscale(s) || s.included_total === 0 || !Number.isFinite(s.viability_percent) ? null : s.viability_percent;

/** Below this scale a 15 µm cell is under 2 px wide, so nothing can be counted. */
const MIN_PLAUSIBLE_PX_PER_UM = 0.1;

/** Problems with a scale or grid set by hand, which the engine takes as given. */
function manualScaleWarnings(cal, s) {
  if (!cal || cal.auto_detected || cal.scale_estimated || cal.known_scale) return [];
  const out = [];
  if (cal.px_per_micron < MIN_PLAUSIBLE_PX_PER_UM) out.push(`Check the scale: at ${cal.px_per_micron.toFixed(3)} px/µm, cells are too small to count.`);
  const squareMm2 = { single_square_1mm: 1, full_grid_3mm: 1, center_5x5_1mm: 0.04 }[cal.grid_mode];
  if (squareMm2 && !cal.is_partial_grid && s?.counted_area_mm2 < 0.5 * squareMm2 * s.squares_counted) {
    out.push("Check the scale and grid position: less than half of the counted grid is in the photo.");
  }
  return out;
}

/** Notes about density and cut-off squares. Any other warning, also one added to the engine later, is a doubt about the photo. */
const HARMLESS_NOTE = /^(Partial grid|Low density|High density|Uneven counts)|cut off by the image|counted over the visible area/i;

/**
 * QC verdict of a brightfield count, shared by the screen, the voice readout, and the exports. The engine judges
 * the photo as it was counted. A scale set by hand since then settles the warnings about an unknown one.
 */
export function effectiveQuality({ quality, calibration: cal, summary: s, params } = {}) {
  const q = quality || {};
  const scaleEstimated = cal?.scale_estimated === true;
  let warnings = [...new Set([...(q.warnings || []), ...(s?.warnings || [])])];
  const asCounted = warnings.length;
  if (cal?.user_adjusted && !scaleEstimated) {
    // Only resizing the grid settles an ambiguous scale, and it sets the flag to false. Moving or turning it does not.
    warnings = warnings.filter((w) => !/^(Grid not found|Scale unknown)/i.test(w) && !(cal.scale_ambiguous === false && /^Ambiguous/i.test(w)));
  }
  const isSettled = warnings.length < asCounted;
  const ambiguous = Boolean(cal?.scale_ambiguous) || warnings.some((w) => /^Ambiguous/i.test(w));
  const manual = manualScaleWarnings(cal, s);
  const checkScale = ambiguous || manual.length > 0 || warnings.some((w) => /scale unknown|grid not found/i.test(w));
  warnings.unshift(...manual);

  let status = q.qc_status || "pass";
  if (scaleEstimated) status = "fail";
  else if (isSettled && !ambiguous && (q.focus_score ?? 100) >= (params?.min_focus_score ?? 25) * 0.35) {
    // The scale was the problem, and it is known now. Any other problem with the photo is still there.
    status = warnings.some((w) => !HARMLESS_NOTE.test(w)) ? "warn" : "pass";
  }
  if (status === "pass" && checkScale) status = "warn";
  return { status, warnings, scaleEstimated, checkScale, ambiguous };
}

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
const summaryOf = (r) => r?.summary || r?.analysis?.summary || r || {};
const paramsOf = (r) => r?.params || r?.analysis?.params || {};

/** Depth the count was made with, in mm. "mixed" for a pool of different depths, null when unknown. */
function depthOf(s, params) {
  if (s.chamber_depth_mm > 0 || s.chamber_depth_mm === "mixed") return s.chamber_depth_mm;
  const custom = s.custom_depth_mm ?? params?.custom_depth_mm;
  return s.chamber_type === "mixed" || custom === "mixed" ? "mixed" : chamberDepth(s.chamber_type, custom);
}

/** Why a record cannot go into a pool, or "" when it can. */
export function poolBlocker(record) {
  const s = summaryOf(record);
  const cal = record?.calibration || record?.analysis?.calibration;
  if (record?.is_pooled || s.is_pooled) return "Already pooled";
  if (s.fluorescence) return "Fluorescence counts can't be pooled";
  if (cal?.scale_estimated === true || s.scale_estimated === true) {
    return "Uncalibrated capture (grid not found). Align scale before pooling.";
  }
  if (!Number.isFinite(s.concentration_per_ml)) return "No concentration";
  if (!Number.isFinite(s.included_total)) return "Record is incomplete";
  return "";
}

// Two-sided 95% Student t for 1..30 degrees of freedom.
const T95 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042,
];

/**
 * Combine replicate photos of one sample. Takes History records, pool entries, or bare summaries.
 * The mean is weighted by counted volume (area x depth), which is a plain mean when volumes are equal.
 * If any photo's volume is unknown, all photos weigh the same. Outliers are flagged, never dropped.
 * SD and CV describe the plain spread between photos. The 95% interval follows that spread and is
 * never narrower than counting noise.
 * `summary` has the shape of a single-count summary, so it can be saved and exported like one.
 */
export function poolReplicateRecords(records) {
  const usable = (records || []).filter((r) => !poolBlocker(r));
  if (!usable.length) return null;
  const reps = usable.map((r, i) => {
    const s = summaryOf(r);
    return {
      name: r.name || `#${i + 1}`,
      live: s.included_live || 0, dead: s.included_dead || 0, total: s.included_total,
      concentration_per_ml: s.concentration_per_ml,
      viability_percent: viabilityOf(s),
      dilution_factor: s.dilution_factor, chamber_type: s.chamber_type, grid_mode: s.grid_mode,
      custom_depth_mm: s.custom_depth_mm ?? paramsOf(r).custom_depth_mm ?? null,
      chamber_depth_mm: depthOf(s, paramsOf(r)),
      squares_counted: s.squares_counted || 1,
      mean_per_large_square: s.mean_per_large_square,
      counted_area_mm2: s.counted_area_mm2 ?? null,
      is_partial_grid: !!s.is_partial_grid,
      is_outlier: false,
    };
  });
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
  const ambiguous = usable.map((r, i) => (r.calibration?.scale_ambiguous || (r.analysis && effectiveQuality(r.analysis).ambiguous) ? `#${i + 1}` : "")).filter(Boolean);
  // Live, dead, and viability use only photos where live and dead can be told apart. The total uses all.
  const stained = reps.filter((r) => r.viability_percent !== null);
  const live = sum(stained.map((r) => r.live)), dead = sum(stained.map((r) => r.dead));
  const total = sum(reps.map((r) => r.total));
  const viability = live + dead ? (100 * live) / (live + dead) : 0;
  // Counting error: 1/sqrt(cells) when every cell stands for the same volume, else propagated per photo.
  const propagated = Math.sqrt(sum(reps.map((r, i) => (r.total > 0 ? (weights[i] * conc[i]) ** 2 / r.total : 0))));
  const rel = !(total > 0 && mean > 0) ? 0
    : volumesKnown && same("dilution_factor") !== "mixed" ? 1 / Math.sqrt(total) : propagated / mean;
  // sqrt(sum of squared weights) is 1/sqrt(n) for equal volumes and grows when one photo dominates.
  const spread = n > 1 ? (T95[n - 2] ?? 1.96) * sd * Math.sqrt(sum(weights.map((w) => w * w))) : 0;
  const half = Math.max(1.96 * mean * rel, spread);

  const warnings = [];
  const mixed = [["dilution_factor", "dilutions"], ["chamber_type", "chambers"], ["custom_depth_mm", "depths"], ["grid_mode", "grid modes"]]
    .filter(([key]) => same(key) === "mixed").map(([, label]) => label);
  if (mixed.length) warnings.push(`Mixed ${mixed.join(", ")}.`);
  const out = reps.map((r, i) => (r.is_outlier ? `#${i + 1}` : "")).filter(Boolean);
  if (out.length) warnings.push(`${out.join(", ")} ${out.length > 1 ? "differ" : "differs"} from the rest.`);
  if (n > 1 && !volumesKnown) warnings.push("Counted area is unknown for some photos, so all photos have equal weight.");
  if (ambiguous.length) {
    warnings.unshift(`${ambiguous.join(", ")}: ambiguous scale, so the concentration may be off many times over. Set the scale of ${ambiguous.length > 1 ? "these photos" : "this photo"} before using the mean.`);
  }
  const unstained = reps.filter((r) => r.viability_percent === null && r.total > 0).length; // a blank photo says nothing about viability
  if (stained.length && unstained) warnings.push(`Viability from ${n - unstained} of ${n} photos.`);

  const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
  const summary = {
    is_pooled: true,
    replicate_count: n,
    weighting: volumesKnown ? "volume" : "equal",
    live_count: live, dead_count: dead, total_count: total,
    included_live: live, included_dead: dead, included_total: total,
    viability_available: stained.length > 0,
    viability_percent: r2(viability),
    concentration_per_ml: r1(mean),
    between_photo_sd: sd === null ? null : r1(sd),
    between_photo_cv_percent: cv === null ? null : r2(cv),
    poisson_cv_percent: r2(100 * rel),
    concentration_ci95_low: r1(Math.max(0, mean - half)),
    concentration_ci95_high: r1(mean + half),
    mean_per_large_square: r2(sum(reps.map((r, i) => (r.mean_per_large_square || 0) * weights[i]))),
    squares_counted: sum(reps.map((r) => r.squares_counted)),
    // Photos counted before areas were recorded leave the total unknown.
    counted_area_mm2: reps.every((r) => r.counted_area_mm2 > 0) ? roundArea(sum(reps.map((r) => r.counted_area_mm2))) : null,
    is_partial_grid: reps.some((r) => r.is_partial_grid),
    dilution_factor: same("dilution_factor"), chamber_type: same("chamber_type"),
    custom_depth_mm: same("custom_depth_mm"), chamber_depth_mm: same("chamber_depth_mm"), grid_mode: same("grid_mode"),
    per_square: [],
    warnings,
  };
  return { summary, replicates: reps, warnings };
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
  `Pooled ${reps.length} photos: ` +
  reps.map((r) => `${r.name} ${r.total}${r.viability_percent === null ? "" : ` (${r.live}L/${r.dead}D)`}${r.is_outlier ? " outlier" : ""}`).join("; ");

// ---------- Fluorescence ----------

const CHANNEL_COLORS = { GFP: "#30d158", RFP: "#ff453a", CFP: "#32ade6" };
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
      ctx.strokeStyle = pos.length ? CHANNEL_COLORS[pos[i]] : "rgba(152, 152, 157, 0.75)";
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
  const s = readable ? a.summary : {};
  const f = s.fluorescence;
  // Without brightfield there is no image quality to report, only placeholders.
  const q = (f && !f.has_brightfield ? null : a.quality) || {};
  const viability = f ? null : viabilityOf(s);
  const hasSplit = viability !== null || (!f && s.included_total === 0); // no cells is also no live and no dead ones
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
    qc_status: !readable ? "incomplete_record" : f || !a.quality ? q.qc_status : effectiveQuality(a).status,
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
  const stained = !isGrayscale(analysis.summary);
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

  for (const c of analysis.cells || []) {
    const r = Math.max(4.5, c.radius_px);
    ctx.strokeStyle = !c.is_included ? "#86868b" : (c.is_live ? "#248a3d" : "#d70015");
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

function putBrightfieldMetrics(doc, analysis) {
  const s = analysis.summary, q = analysis.quality || {};
  const viability = viabilityOf(s);
  const depth = depthOf(s, analysis.params);
  const square = s.is_partial_grid ? "mm2" : s.grid_mode === "center_5x5_1mm" ? "0.2x0.2 mm square" : "1x1 mm square";
  doc.put(`Concentration: ${sci(s.concentration_per_ml)} cells/mL`, { bold: true, size: 12, gap: 30 });
  doc.put(`95% Poisson CI: [${sci(s.concentration_ci95_low)} - ${sci(s.concentration_ci95_high)}] cells/mL   (CV: +/-${fixed(s.poisson_cv_percent, 1)}%)`, { size: 10 });
  doc.put(viability === null
    ? `Viability: N/A (${s.included_total === 0 ? "no cells counted" : "grayscale image"})   (Total: ${s.included_total})`
    : `Viability: ${viability.toFixed(1)}%   (Live: ${s.included_live}   |   Dead: ${s.included_dead}   |   Total: ${s.included_total})`, { bold: true, size: 12, gap: 22 });
  doc.put(`Mean per ${square}: ${fixed(s.mean_per_large_square, 1)}   |   Dilution: ${s.dilution_factor}x   |   Chamber: ${s.chamber_type}${depth ? ` (${depth} mm)` : ""}`, { size: 10 });
  doc.put(`Calibration: ${fixed(analysis.calibration?.px_per_micron, 4)} px/um   |   Focus: ${fixed(q.focus_score, 0)}   |   Glare: ${fixed(q.glare_ratio * 100, 1)}%   |   Uniformity: ${fixed(q.illumination_uniformity * 100, 0)}%`);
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

  const doc = new PdfPages();
  const date = isoDate(created_at || analysis.created_at) || new Date().toISOString();
  doc.put(`CytoCount - ${sampleName}`, { bold: true, size: 18, gap: 18 });
  doc.put(`Date: ${date.slice(0, 16).replace("T", " ")} UTC   |   Project: ${project || "-"}   |   Initials: ${operator || "-"}`, { gap: 18 });
  if (fluor) putFluorescenceMetrics(doc, analysis, spillover);
  else putBrightfieldMetrics(doc, analysis);

  // Without brightfield the stored status is only a placeholder.
  const verdict = fluor || !q ? null : effectiveQuality(analysis);
  const status = fluor && !fluor.has_brightfield ? "not assessed (no brightfield)" : verdict?.status || q?.qc_status || "not assessed";
  const warnings = verdict?.warnings ?? [...new Set([...(q?.warnings || []), ...(fluor?.warnings || []), ...(s.warnings || [])])];
  doc.put(`QC status: ${status}${warnings.length ? "" : "   |   Warnings: none"}`, { bold: status !== "pass" || warnings.length > 0 });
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
      : viabilityOf(s) === null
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
  const s = analysis.summary;
  const f = s.fluorescence;
  const cal = analysis.calibration || {};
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
    const eq = analysis.quality ? effectiveQuality(analysis) : null;
    const est = eq ? eq.scaleEstimated : cal.scale_estimated === true;
    const gray = isGrayscale(s);
    const viab = viabilityOf(s);
    const total = Number(s.included_total || 0);
    const countDetail = total === 0
      ? "(0 cells counted)"
      : gray
        ? `(${total} cells counted, grayscale)`
        : `(${total} counted: ${s.included_live} live, ${s.included_dead} dead)`;
    const concStr = `${formatConcPlain(s.concentration_per_ml)} cells/mL${est ? " (ESTIMATE - grid not found)" : ""}`;
    lines.push(`Concentration: ${concStr} ${countDetail}`);
    lines.push(`Viability: ${viab === null ? (gray ? "N/A (grayscale)" : "N/A") : `${viab.toFixed(1)}%`}`);
    const chamberName = CHAMBERS[s.chamber_type]?.name || s.chamber_type || "Custom";
    const depth = chamberDepth(s.chamber_type, s.custom_depth_mm);
    const area = Number.isFinite(s.counted_area_mm2) && s.counted_area_mm2 > 0 ? `${s.counted_area_mm2.toFixed(3)} mm2` : "--";
    lines.push(`Chamber: ${chamberName}${depth ? ` (${depth} mm)` : ""} | Dilution: ${s.dilution_factor ?? 1}x | Area: ${area}`);
    const status = (eq?.status || analysis.quality?.qc_status || "pass").toUpperCase();
    if (est) {
      lines.push("QC: FAIL (grid not found; align scale before using concentration)");
    } else if (eq?.warnings?.length) {
      lines.push(`QC: ${status} (${cleanInline(eq.warnings[0])})`);
    } else {
      lines.push(`QC: ${status}`);
    }
    if (s.density_status === "high" && !lines[lines.length - 1].toLowerCase().includes("high density")) {
      const unit = s.is_partial_grid || s.grid_mode === "free_fov" ? "mm2" : "sq";
      lines.push(`Note: High density (${Math.round(s.mean_per_large_square || 0)}/${unit}); consider diluting.`);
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

/** Compact plain-text summary accompanying a shared History CSV. */
export function buildHistoryShareText(records) {
  const usable = (records || []).filter((r) => r && typeof r === "object");
  if (!usable.length) return "";
  const lines = [`CytoCount History (${usable.length} ${usable.length === 1 ? "count" : "counts"})`];
  const preview = usable.slice(0, 5);
  for (const r of preview) {
    const a = r.analysis || {};
    const s = a.summary || {};
    const f = s.fluorescence;
    const name = cleanInline(r.name || "Untitled");
    if (f) {
      const conc = f.scale_known ? `${formatConcPlain(s.concentration_per_ml)}/mL` : `${f.total} cells`;
      lines.push(`- ${name}: ${conc}`);
    } else {
      const est = a.calibration?.scale_estimated === true ? " (est)" : "";
      const viab = viabilityOf(s);
      const vStr = viab === null ? "viab N/A" : `${viab.toFixed(1)}% viable`;
      lines.push(`- ${name}: ${formatConcPlain(s.concentration_per_ml)}/mL${est}, ${vStr}`);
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

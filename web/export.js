/**
 * CytoCount — 100% Client-Side Exporters (CSV, Annotated PNG, and Pure-JS PDF Report).
 * Zero external libraries; works completely offline.
 */

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Viability in percent, or null when the image cannot tell live from dead (grayscale). */
export const viabilityOf = (s) =>
  s.viability_available === false || !Number.isFinite(s.viability_percent) ? null : s.viability_percent;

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
const summaryOf = (r) => r.summary || r.analysis?.summary || r;
const paramsOf = (r) => r.params || r.analysis?.params || {};

/** Why a record cannot go into a pool, or "" when it can. */
export function poolBlocker(record) {
  const s = summaryOf(record);
  if (record.is_pooled || s.is_pooled) return "Already pooled";
  if (s.fluorescence) return "Fluorescence counts can't be pooled";
  if (!Number.isFinite(s.concentration_per_ml)) return "No concentration";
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
 * Every photo counts once toward the mean. Outliers are flagged, never dropped.
 * The 95% interval follows the spread between photos and is never narrower than counting noise.
 * `summary` has the shape of a single-count summary, so it can be saved and exported like one.
 */
export function poolReplicateRecords(records) {
  const usable = (records || []).filter((r) => !poolBlocker(r));
  if (!usable.length) return null;
  const reps = usable.map((r, i) => {
    const s = summaryOf(r);
    return {
      name: r.name || `#${i + 1}`,
      live: s.included_live, dead: s.included_dead, total: s.included_total,
      concentration_per_ml: s.concentration_per_ml,
      viability_percent: viabilityOf(s),
      dilution_factor: s.dilution_factor, chamber_type: s.chamber_type, grid_mode: s.grid_mode,
      custom_depth_mm: s.custom_depth_mm ?? paramsOf(r).custom_depth_mm ?? null,
      squares_counted: s.squares_counted || 1,
      mean_per_large_square: s.mean_per_large_square,
      counted_area_mm2: s.counted_area_mm2 ?? null,
      is_partial_grid: !!s.is_partial_grid,
      is_outlier: false,
    };
  });
  const n = reps.length;
  const conc = reps.map((r) => r.concentration_per_ml);
  const mean = sum(conc) / n;
  const sd = n > 1 ? Math.sqrt(sum(conc.map((c) => (c - mean) ** 2)) / (n - 1)) : null;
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
  const viability = live + dead ? (100 * live) / (live + dead) : 0;
  const rel = total > 0 ? 1 / Math.sqrt(total) : 0;
  const half = Math.max(1.96 * mean * rel, n > 1 ? ((T95[n - 2] ?? 1.96) * sd) / Math.sqrt(n) : 0);

  const warnings = [];
  const mixed = [["dilution_factor", "dilutions"], ["chamber_type", "chambers"], ["custom_depth_mm", "depths"], ["grid_mode", "grid modes"]]
    .filter(([key]) => same(key) === "mixed").map(([, label]) => label);
  if (mixed.length) warnings.push(`Mixed ${mixed.join(", ")}.`);
  const out = reps.map((r, i) => (r.is_outlier ? `#${i + 1}` : "")).filter(Boolean);
  if (out.length) warnings.push(`${out.join(", ")} ${out.length > 1 ? "differ" : "differs"} from the rest.`);
  if (stained.length && stained.length < n) warnings.push(`Viability from ${stained.length} of ${n} photos.`);

  const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
  const summary = {
    is_pooled: true,
    replicate_count: n,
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
    mean_per_large_square: r2(sum(reps.map((r) => r.mean_per_large_square || 0)) / n),
    squares_counted: sum(reps.map((r) => r.squares_counted)),
    // Photos counted before areas were recorded leave the total unknown.
    counted_area_mm2: reps.every((r) => r.counted_area_mm2 > 0) ? roundArea(sum(reps.map((r) => r.counted_area_mm2))) : null,
    is_partial_grid: reps.some((r) => r.is_partial_grid),
    dilution_factor: same("dilution_factor"), chamber_type: same("chamber_type"),
    custom_depth_mm: same("custom_depth_mm"), grid_mode: same("grid_mode"),
    per_square: [],
    warnings,
  };
  return { summary, replicates: reps, warnings };
}

/** "HEK_01" to "HEK_04" become "HEK_01-04"; anything less regular becomes "<first name>_pooled". */
export function pooledName(records) {
  const parts = records.map((r) => (r.name || "").match(/^(.+)_(\d+)$/));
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

function buildFluorescenceSummaryCSV(analysis, { sampleName, project, operator }) {
  const s = analysis.summary;
  const f = s.fluorescence;
  const conc = (v) => (f.scale_known ? v.toExponential(4) : "");
  const cols = [
    ["timestamp_utc", new Date().toISOString()], ["sample_name", sampleName], ["project", project], ["operator", operator],
    ["mode", "fluorescence"], ["counted_from", f.has_brightfield ? "brightfield" : "fluorescence"],
    ["chamber_type", s.chamber_type], ["dilution_factor", s.dilution_factor],
    ["counted_area_mm2", f.scale_known ? s.counted_area_mm2 ?? "" : ""], ["is_partial_grid", !!s.is_partial_grid],
    ["total_cells", f.total],
    ["concentration_cells_per_ml", conc(s.concentration_per_ml)],
    ["ci95_low_cells_per_ml", conc(s.concentration_ci95_low)], ["ci95_high_cells_per_ml", conc(s.concentration_ci95_high)],
    ["poisson_cv_percent", s.poisson_cv_percent],
    ["px_per_micron", f.scale_known ? analysis.calibration.px_per_micron : ""],
  ];
  for (const key of f.channels) {
    const ch = f.by_channel[key], id = key.toLowerCase();
    cols.push(
      [`${id}_threshold`, f.thresholds[key]],
      [`${id}_threshold_source`, f.thresholds[key] === f.info[key].auto_threshold ? "auto" : "manual"],
      [`${id}_positive_cells`, ch.positive], [`${id}_positive_percent`, ch.percent],
      [`${id}_positive_cells_per_ml`, conc(ch.concentration_per_ml)],
      [`${id}_mean_positive_intensity`, ch.mean_positive_intensity],
      [`${id}_saturated_percent`, f.info[key].saturated_percent]
    );
  }
  for (const c of f.coexpression) {
    const id = c.keys.join("_").toLowerCase();
    cols.push([`${id}_positive_cells`, c.positive], [`${id}_positive_percent`, c.percent], [`${id}_positive_cells_per_ml`, conc(c.concentration_per_ml)]);
  }
  cols.push(["unlabeled_cells", f.negative.positive], ["unlabeled_percent", f.negative.percent]);
  return cols.map((c) => c[0]).join(",") + "\n" + cols.map((c) => csvEscape(c[1])).join(",") + "\n";
}

function buildFluorescenceDetectionsCSV(analysis) {
  const f = analysis.summary.fluorescence;
  const headers = ["cell_id", "x_px", "y_px", "radius_px", "diameter_um", "confidence", "is_included", "is_manual"];
  for (const k of f.channels) headers.push(`${k.toLowerCase()}_intensity`, `${k.toLowerCase()}_positive`);
  const lines = [headers.join(",")];
  for (const c of analysis.cells || []) {
    const row = [c.id, c.x, c.y, c.radius_px, f.scale_known ? c.diameter_um : "", c.confidence, c.is_included, c.is_manual];
    for (const k of f.channels) row.push(c.fl?.[k] ?? "", !!c.pos?.[k]);
    lines.push(row.join(","));
  }
  return lines.join("\n") + "\n";
}

/** Fluorescence text block for the PDF. Returns the y position where the block ends. */
function pushFluorescenceLines(lines, esc, analysis, notes) {
  const s = analysis.summary;
  const f = s.fluorescence;
  let y = 742 - 18;
  const put = (text, { bold = false, size = 10, gap = 16 } = {}) => {
    y -= gap;
    lines.push(`/${bold ? "F2" : "F1"} ${size} Tf 0 -${gap} Td (` + esc(text) + ") Tj");
  };
  if (f.scale_known) {
    put(`Concentration: ${s.concentration_per_ml.toExponential(2)} cells/mL   (${f.total} cells)`, { bold: true, size: 12, gap: 30 });
    put(`95% Poisson CI: [${s.concentration_ci95_low.toExponential(2)} - ${s.concentration_ci95_high.toExponential(2)}] cells/mL   (CV: +/-${s.poisson_cv_percent.toFixed(1)}%)`);
  } else {
    put(`Cells: ${f.total}   (image scale not set, so no concentration)`, { bold: true, size: 12, gap: 30 });
  }
  f.channels.forEach((k, i) => {
    const ch = f.by_channel[k];
    const manual = f.thresholds[k] !== f.info[k].auto_threshold;
    put(`${k}+: ${ch.percent.toFixed(1)}%   (${ch.positive} of ${f.total})   |   Threshold: ${f.thresholds[k].toFixed(1)} ${manual ? "manual" : "auto"}   |   Mean intensity of positives: ${ch.mean_positive_intensity.toFixed(1)}`, { gap: i ? 15 : 21 });
  });
  if (f.coexpression.length) {
    put(f.coexpression.map((c) => `${comboLabel(f, c)}: ${c.percent.toFixed(1)}% (${c.positive})`).join("   |   "), { gap: 15 });
  }
  put(`Counted from: ${f.has_brightfield ? "brightfield" : "fluorescence only (labeled cells)"}   |   Dilution: ${s.dilution_factor}x${f.scale_known ? `   |   Scale: ${analysis.calibration.px_per_micron.toFixed(4)} px/um` : ""}`, { size: 9.5 });
  if (f.scale_known && s.counted_area_mm2 > 0) put(`Counted area: ${s.counted_area_mm2.toFixed(2)} mm2`, { size: 9.5 });
  if (notes) put(`Notes: ${notes.slice(0, 110)}`, { size: 9.5 });
  return y;
}

// ---------- CSV ----------

export function buildSummaryCSV(analysis, { sampleName = "Sample", project = "", operator = "" } = {}) {
  if (analysis.summary.fluorescence) return buildFluorescenceSummaryCSV(analysis, { sampleName, project, operator });
  const s = analysis.summary;
  const q = analysis.quality;
  const c = analysis.calibration;
  const headers = [
    "timestamp_utc", "sample_name", "project", "operator", "chamber_type", "grid_mode",
    "dilution_factor", "squares_counted", "counted_area_mm2", "is_partial_grid", "included_live", "included_dead", "included_total",
    "viability_percent", "mean_per_large_square", "concentration_cells_per_ml",
    "ci95_low_cells_per_ml", "ci95_high_cells_per_ml", "poisson_cv_percent",
    "px_per_micron", "focus_score", "glare_ratio", "qc_status",
  ];
  const row = [
    new Date().toISOString(), sampleName, project, operator, s.chamber_type, s.grid_mode,
    s.dilution_factor, s.squares_counted, s.counted_area_mm2 ?? "", !!s.is_partial_grid, s.included_live, s.included_dead, s.included_total,
    viabilityOf(s) ?? "", s.mean_per_large_square, s.concentration_per_ml.toExponential(4),
    s.concentration_ci95_low.toExponential(4), s.concentration_ci95_high.toExponential(4),
    s.poisson_cv_percent, c.px_per_micron, q.focus_score, q.glare_ratio, q.qc_status,
  ];
  return headers.join(",") + "\n" + row.map(csvEscape).join(",") + "\n";
}

const FL_KEYS = ["GFP", "RFP", "CFP"];

/** One RFC 4180 row per record. Takes History records in the order they should appear. */
export function buildBulkHistoryCSV(records) {
  const fluor = records.map((r) => r.analysis.summary.fluorescence).filter(Boolean);
  const channels = FL_KEYS.filter((k) => fluor.some((f) => f.channels.includes(k)));
  const combos = [...new Set(fluor.flatMap((f) => (f.coexpression || []).map((c) => c.keys.join("_"))))];
  const num = (v) => (Number.isFinite(v) ? v : "");

  const rows = records.map((r) => {
    const s = r.analysis.summary;
    const f = s.fluorescence;
    const noStain = !!f || viabilityOf(s) === null;
    const hasConc = !f || f.scale_known;
    const conc = (v) => (hasConc && Number.isFinite(v) ? Math.round(v) : "");
    const customDepth = s.custom_depth_mm ?? r.analysis.params?.custom_depth_mm;
    const depth = s.chamber_type === "mixed" || customDepth === "mixed" ? "mixed" : chamberDepth(s.chamber_type, customDepth);
    const row = {
      timestamp_utc: r.created_at,
      sample_name: r.name,
      project: r.project,
      operator: r.operator,
      mode: f ? "fluorescence" : "brightfield",
      chamber_type: s.chamber_type,
      chamber_depth_mm: depth,
      grid_mode: s.grid_mode,
      dilution_factor: s.dilution_factor,
      squares_counted: s.squares_counted,
      counted_area_mm2: hasConc ? num(s.counted_area_mm2) : "",
      is_partial_grid: !!s.is_partial_grid,
      live: noStain ? "" : s.included_live,
      dead: noStain ? "" : s.included_dead,
      total: f ? f.total : s.included_total,
      viability_percent: noStain ? "" : s.viability_percent,
      concentration_cells_per_ml: conc(s.concentration_per_ml),
      ci95_low_cells_per_ml: conc(s.concentration_ci95_low),
      ci95_high_cells_per_ml: conc(s.concentration_ci95_high),
      poisson_cv_percent: num(s.poisson_cv_percent),
      pooled_photos: s.is_pooled ? s.replicate_count : "",
      between_photo_sd_cells_per_ml: s.is_pooled ? conc(s.between_photo_sd ?? NaN) : "",
      between_photo_cv_percent: s.is_pooled ? num(s.between_photo_cv_percent) : "",
    };
    for (const k of channels) {
      const ch = f?.by_channel[k], id = k.toLowerCase();
      row[`${id}_positive_cells`] = ch?.positive;
      row[`${id}_positive_percent`] = ch?.percent;
      row[`${id}_positive_cells_per_ml`] = ch ? conc(ch.concentration_per_ml) : "";
    }
    for (const key of combos) {
      const c = f?.coexpression?.find((x) => x.keys.join("_") === key), id = key.toLowerCase();
      row[`${id}_positive_cells`] = c?.positive;
      row[`${id}_positive_percent`] = c?.percent;
    }
    row.notes = r.notes;
    return row;
  });
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  return [headers, ...rows.map((row) => headers.map((h) => row[h]))].map((v) => v.map(csvEscape).join(",")).join("\r\n") + "\r\n";
}

export function buildDetectionsCSV(analysis) {
  if (analysis.summary.fluorescence) return buildFluorescenceDetectionsCSV(analysis);
  const headers = [
    "cell_id", "x_px", "y_px", "radius_px", "diameter_um", "area_px",
    "circularity", "solidity", "label", "confidence", "square_index",
    "is_included", "was_clump_split", "is_manual", "lab_b",
  ];
  const lines = [headers.join(",")];
  const stained = viabilityOf(analysis.summary) !== null;
  for (const c of analysis.cells || []) {
    lines.push([
      c.id, c.x, c.y, c.radius_px, c.diameter_um, c.area_px,
      c.circularity, c.solidity, stained ? (c.is_live ? "live" : "dead") : "", c.confidence,
      c.square_index ?? "", c.is_included, c.was_clump_split, c.is_manual, c.lab_b,
    ].join(","));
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

/**
 * Pure JavaScript PDF 1.4 report builder with embedded JPEG annotated micrograph.
 */
export async function buildPDFBlob(baseImage, analysis, { sampleName = "Sample", project = "", operator = "", notes = "" } = {}) {
  const s = analysis.summary;
  const q = analysis.quality;
  const cal = analysis.calibration;

  // Render crisp annotated JPEG for embedding
  let jpegBytes = null;
  let imgW = 0, imgH = 0;
  if (baseImage) {
    const ann = renderAnnotatedCanvas(baseImage, analysis);
    const maxDim = 900;
    const scale = Math.min(1, maxDim / Math.max(ann.width, ann.height));
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(ann.width * scale));
    out.height = Math.max(1, Math.round(ann.height * scale));
    out.getContext("2d").drawImage(ann, 0, 0, out.width, out.height);
    imgW = out.width;
    imgH = out.height;
    const dataUrl = out.toDataURL("image/jpeg", 0.88);
    const bin = atob(dataUrl.split(",")[1]);
    jpegBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) jpegBytes[i] = bin.charCodeAt(i);
  }

  const esc = (str) => String(str || "").replace(/[^\x20-\x7E]/g, " ").replace(/([()\\])/g, "\\$1");
  const lines = [];
  lines.push("BT");
  lines.push("/F2 18 Tf 44 742 Td (" + esc(`CytoCount - ${sampleName}`) + ") Tj");
  lines.push("/F1 9.5 Tf 0 -18 Td (" + esc(`Date: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC   |   Project: ${project || "-"}   |   Initials: ${operator || "-"}`) + ") Tj");

  // Metrics block
  const fluor = s.fluorescence;
  let dividerY = 590;
  if (fluor) {
    dividerY = pushFluorescenceLines(lines, esc, analysis, notes) - 18;
  } else {
    lines.push("/F2 12 Tf 0 -30 Td (" + esc(`Concentration: ${s.concentration_per_ml.toExponential(2)} cells/mL`) + ") Tj");
    lines.push("/F1 10 Tf 0 -16 Td (" + esc(`95% Poisson CI: [${s.concentration_ci95_low.toExponential(2)} - ${s.concentration_ci95_high.toExponential(2)}] cells/mL   (CV: +/-${s.poisson_cv_percent.toFixed(1)}%)`) + ") Tj");
    lines.push("/F2 12 Tf 0 -22 Td (" + esc(viabilityOf(s) === null
      ? `Viability: N/A (grayscale image)   (Total: ${s.included_total})`
      : `Viability: ${s.viability_percent.toFixed(1)}%   (Live: ${s.included_live}   |   Dead: ${s.included_dead}   |   Total: ${s.included_total})`) + ") Tj");
    lines.push("/F1 10 Tf 0 -16 Td (" + esc(`Mean per ${s.is_partial_grid ? "mm2" : s.grid_mode === "center_5x5_1mm" ? "0.2x0.2 mm square" : "1x1 mm square"}: ${s.mean_per_large_square.toFixed(1)}   |   Dilution: ${s.dilution_factor}x   |   Chamber: ${s.chamber_type}${analysis.params?.custom_depth_mm > 0 ? ` (${analysis.params.custom_depth_mm} mm)` : ""}`) + ") Tj");
    lines.push("/F1 9.5 Tf 0 -16 Td (" + esc(`Calibration: ${cal.px_per_micron.toFixed(4)} px/um   |   Focus: ${q.focus_score.toFixed(0)}   |   Glare: ${(q.glare_ratio * 100).toFixed(1)}%   |   Uniformity: ${Math.round(q.illumination_uniformity * 100)}%`) + ") Tj");
    if (s.counted_area_mm2 > 0) {
      dividerY -= 16;
      lines.push("/F1 9.5 Tf 0 -16 Td (" + esc(`Counted area: ${s.counted_area_mm2.toFixed(2)} mm2${s.is_partial_grid ? `   (partial grid, ${s.squares_counted} squares)` : ""}`) + ") Tj");
    }
    if (notes) {
      lines.push("/F1 9.5 Tf 0 -16 Td (" + esc(`Notes: ${notes.slice(0, 110)}`) + ") Tj");
    }
  }
  lines.push("ET");

  // Divider line
  lines.push(`0.85 0.85 0.87 RG 0.75 w 44 ${dividerY} m 568 ${dividerY} l S`);

  // Embed image centered below metrics
  if (jpegBytes) {
    const maxW = 460, maxH = Math.min(440, dividerY - 90);
    const sc = Math.min(maxW / imgW, maxH / imgH);
    const dw = imgW * sc, dh = imgH * sc;
    const ix = (612 - dw) * 0.5;
    const iy = dividerY - 18 - dh;
    lines.push(`q ${dw.toFixed(1)} 0 0 ${dh.toFixed(1)} ${ix.toFixed(1)} ${iy.toFixed(1)} cm /Im0 Do Q`);
    const caption = fluor
      ? `Rings: ${fluor.channels.map((k) => `${{ GFP: "green", RFP: "red", CFP: "blue" }[k]} = ${k}+`).join(", ")}, split = positive for both, gray = unlabeled.`
      : viabilityOf(s) === null
      ? "Annotated micrograph: counted cells ringed. Top/left borders included; bottom/right excluded."
      : "Annotated micrograph: green = live, red = dead. Top/left borders included; bottom/right excluded.";
    lines.push("BT /F1 8.5 Tf 44 " + (iy - 16).toFixed(1) + " Td (" + esc(caption) + ") Tj ET");
  }

  lines.push("BT /F1 8 Tf 44 36 Td (CytoCount - Research use only. Not a medical diagnostic device.) Tj ET");
  const streamText = lines.join("\n");
  const encoder = new TextEncoder();
  const streamBytes = encoder.encode(streamText);

  // Assemble PDF objects
  const chunks = [];
  const offsets = [0];
  let byteLen = 0;
  const pushStr = (str) => { const b = encoder.encode(str); chunks.push(b); byteLen += b.length; };
  const pushBytes = (b) => { chunks.push(b); byteLen += b.length; };

  pushStr("%PDF-1.4\n%\xFF\xFF\xFF\xFF\n");
  const startObj = (n) => { offsets[n] = byteLen; pushStr(`${n} 0 obj\n`); };

  startObj(1); pushStr("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  startObj(2); pushStr("<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
  startObj(3);
  const xobj = jpegBytes ? " /XObject << /Im0 7 0 R >>" : "";
  pushStr(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >>${xobj} >> /Contents 6 0 R >>\nendobj\n`);
  startObj(4); pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  startObj(5); pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n");
  startObj(6);
  pushStr(`<< /Length ${streamBytes.length} >>\nstream\n`);
  pushBytes(streamBytes);
  pushStr("\nendstream\nendobj\n");

  if (jpegBytes) {
    startObj(7);
    pushStr(`<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
    pushBytes(jpegBytes);
    pushStr("\nendstream\nendobj\n");
  }

  const xrefPos = byteLen;
  const numObjs = jpegBytes ? 8 : 7;
  pushStr(`xref\n0 ${numObjs}\n0000000000 65535 f \n`);
  for (let i = 1; i < numObjs; i++) {
    pushStr(String(offsets[i]).padStart(10, "0") + " 00000 n \n");
  }
  pushStr(`trailer\n<< /Size ${numObjs} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);
  return new Blob(chunks, { type: "application/pdf" });
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

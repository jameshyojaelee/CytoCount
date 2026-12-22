/**
 * CytoCount — 100% Client-Side Exporters (CSV, Annotated PNG, and Pure-JS PDF Report).
 * Zero external libraries; works completely offline.
 */

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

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
    ["chamber_type", s.chamber_type], ["dilution_factor", s.dilution_factor], ["total_cells", f.total],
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
    "dilution_factor", "squares_counted", "included_live", "included_dead", "included_total",
    "viability_percent", "mean_per_large_square", "concentration_cells_per_ml",
    "ci95_low_cells_per_ml", "ci95_high_cells_per_ml", "poisson_cv_percent",
    "px_per_micron", "focus_score", "glare_ratio", "qc_status",
  ];
  const row = [
    new Date().toISOString(), sampleName, project, operator, s.chamber_type, s.grid_mode,
    s.dilution_factor, s.squares_counted, s.included_live, s.included_dead, s.included_total,
    s.viability_percent, s.mean_per_large_square, s.concentration_per_ml.toExponential(4),
    s.concentration_ci95_low.toExponential(4), s.concentration_ci95_high.toExponential(4),
    s.poisson_cv_percent, c.px_per_micron, q.focus_score, q.glare_ratio, q.qc_status,
  ];
  return headers.join(",") + "\n" + row.map(csvEscape).join(",") + "\n";
}

export function buildDetectionsCSV(analysis) {
  if (analysis.summary.fluorescence) return buildFluorescenceDetectionsCSV(analysis);
  const headers = [
    "cell_id", "x_px", "y_px", "radius_px", "diameter_um", "area_px",
    "circularity", "solidity", "label", "confidence", "square_index",
    "is_included", "was_clump_split", "is_manual", "lab_b",
  ];
  const lines = [headers.join(",")];
  for (const c of analysis.cells || []) {
    lines.push([
      c.id, c.x, c.y, c.radius_px, c.diameter_um, c.area_px,
      c.circularity, c.solidity, c.is_live ? "live" : "dead", c.confidence,
      c.square_index ?? "", c.is_included, c.was_clump_split, c.is_manual, c.lab_b,
    ].join(","));
  }
  return lines.join("\n") + "\n";
}

export function renderAnnotatedCanvas(baseImage, analysis) {
  const canvas = document.createElement("canvas");
  canvas.width = analysis.image_width;
  canvas.height = analysis.image_height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(baseImage, 0, 0, canvas.width, canvas.height);

  const cal = analysis.calibration;
  const lw = Math.max(1.8, canvas.width / 460);
  if (cal.grid_mode !== "free_fov" && cal.grid_width_px > 10) {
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
    lines.push("/F2 12 Tf 0 -22 Td (" + esc(`Viability: ${s.viability_percent.toFixed(1)}%   (Live: ${s.included_live}   |   Dead: ${s.included_dead}   |   Total: ${s.included_total})`) + ") Tj");
    lines.push("/F1 10 Tf 0 -16 Td (" + esc(`Mean per 1x1 mm square: ${s.mean_per_large_square.toFixed(1)}   |   Dilution: ${s.dilution_factor}x   |   Chamber: ${s.chamber_type}`) + ") Tj");
    lines.push("/F1 9.5 Tf 0 -16 Td (" + esc(`Calibration: ${cal.px_per_micron.toFixed(4)} px/um   |   Focus: ${q.focus_score.toFixed(0)}   |   Glare: ${(q.glare_ratio * 100).toFixed(1)}%   |   Uniformity: ${Math.round(q.illumination_uniformity * 100)}%`) + ") Tj");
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

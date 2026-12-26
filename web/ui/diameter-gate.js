/**
 * CytoCount - Interactive Post-Count Diameter Gate Histogram (pure ES module, zero dependencies).
 *
 * Allows instant post-count size gating (e.g. cutting <5 µm platelets/debris or isolating
 * lymphocyte vs monocyte peaks in PBMCs) with zero CV re-runs. Moving the sliders back to
 * full range restores every cell bit-for-bit.
 */

export const DIAMETER_GATE_PRESETS = Object.freeze([
  { id: "all", label: "All", min: null, max: null },
  { id: "cut_debris", label: ">= 5 µm", min: 5, max: null },
  { id: "lymphocytes", label: "Lymph 5-11", min: 5, max: 11 },
  { id: "monocytes", label: "Mono 11-22", min: 11, max: 22 },
]);

/** Snapshot each cell's original grid inclusion state once before any diameter gate is applied. */
export function ensureBaseInclusion(cells) {
  if (!Array.isArray(cells)) return;
  for (const c of cells) {
    if (c._base_included === undefined) c._base_included = c.is_included !== false;
  }
}

/**
 * Compute natural histogram bounds [rangeMin, rangeMax] in µm across all grid-included cells.
 * Falls back to [4, 34] when no cells have valid diameters.
 */
export function diameterBounds(cells) {
  const diams = (cells || [])
    .filter((c) => (c._base_included !== undefined ? c._base_included : c.is_included !== false))
    .map((c) => Number(c.diameter_um))
    .filter((d) => Number.isFinite(d) && d > 0);
  if (!diams.length) return { rangeMin: 4, rangeMax: 34, count: 0, diameters: [] };
  const lo = Math.max(2, Math.floor(Math.min(...diams) - 1));
  const hi = Math.min(60, Math.ceil(Math.max(...diams) + 1));
  return { rangeMin: lo, rangeMax: Math.max(lo + 4, hi), count: diams.length, diameters: diams };
}

/**
 * Non-destructively apply a [minUm, maxUm] diameter gate to `cells`.
 * When `minUm === null && maxUm === null` (or inactive), every cell is restored to `_base_included`.
 * Returns counts of kept vs gated-out cells.
 */
export function applyDiameterGate(cells, minUm, maxUm) {
  if (!Array.isArray(cells)) return { active: false, kept: 0, gatedOut: 0, totalBase: 0 };
  ensureBaseInclusion(cells);
  const hasMin = Number.isFinite(minUm);
  const hasMax = Number.isFinite(maxUm);
  const active = hasMin || hasMax;
  let kept = 0;
  let gatedOut = 0;
  let totalBase = 0;

  for (const c of cells) {
    const base = c._base_included !== false;
    if (!base) {
      c.gated_out = false;
      c.is_included = false;
      continue;
    }
    totalBase++;
    if (!active) {
      c.gated_out = false;
      c.is_included = true;
      kept++;
      continue;
    }
    const d = Number(c.diameter_um);
    const inRange = Number.isFinite(d) && (!hasMin || d >= minUm - 1e-9) && (!hasMax || d <= maxUm + 1e-9);
    c.gated_out = !inRange;
    c.is_included = inRange;
    if (inRange) kept++;
    else gatedOut++;
  }
  return { active, kept, gatedOut, totalBase };
}

/**
 * Build histogram bins and detect up to 2 modal diameter peaks (e.g. lymphocyte + monocyte peaks).
 */
export function buildDiameterHistogram(cells, { binWidthUm = 1, rangeMin = null, rangeMax = null } = {}) {
  const bounds = diameterBounds(cells);
  const lo = Number.isFinite(rangeMin) ? rangeMin : bounds.rangeMin;
  const hi = Number.isFinite(rangeMax) ? rangeMax : bounds.rangeMax;
  const width = Math.max(0.5, Number(binWidthUm) || 1);
  const nBins = Math.max(4, Math.min(48, Math.ceil((hi - lo) / width)));
  const step = (hi - lo) / nBins;
  const counts = new Array(nBins).fill(0);
  const liveCounts = new Array(nBins).fill(0);

  for (const c of cells || []) {
    const base = c._base_included !== undefined ? c._base_included : c.is_included !== false;
    if (!base) continue;
    const d = Number(c.diameter_um);
    if (!Number.isFinite(d) || d <= 0) continue;
    const idx = Math.max(0, Math.min(nBins - 1, Math.floor((d - lo) / step)));
    counts[idx]++;
    if (c.is_live) liveCounts[idx]++;
  }

  // Smooth with a [0.25, 0.5, 0.25] kernel to locate robust modal peaks
  const smooth = counts.map((v, i) => 0.25 * (counts[i - 1] ?? v) + 0.5 * v + 0.25 * (counts[i + 1] ?? v));
  const maxSmooth = Math.max(0, ...smooth);
  const peaks = [];
  if (bounds.count >= 10 && maxSmooth >= 2) {
    for (let i = 0; i < nBins; i++) {
      const left = i > 0 ? smooth[i - 1] : -1;
      const right = i < nBins - 1 ? smooth[i + 1] : -1;
      if (smooth[i] >= left && smooth[i] > right && smooth[i] >= 0.22 * maxSmooth) {
        peaks.push({
          centerUm: Math.round((lo + (i + 0.5) * step) * 10) / 10,
          height: smooth[i],
          binIndex: i,
        });
      }
    }
    peaks.sort((a, b) => b.height - a.height);
    // Keep top 2 peaks separated by at least 3.5 µm
    const keptPeaks = [];
    for (const pk of peaks) {
      if (keptPeaks.every((k) => Math.abs(k.centerUm - pk.centerUm) >= 3.5)) keptPeaks.push(pk);
      if (keptPeaks.length === 2) break;
    }
    keptPeaks.sort((a, b) => a.centerUm - b.centerUm);
    peaks.length = 0;
    peaks.push(...keptPeaks);
  }

  return {
    rangeMin: lo,
    rangeMax: hi,
    step,
    counts,
    liveCounts,
    maxCount: Math.max(1, ...counts),
    total: bounds.count,
    peaks,
  };
}

/**
 * Render a compact, theme-aware inline SVG histogram for the diameter gate card.
 */
export function renderDiameterHistogramSVG(hist, { minUm = null, maxUm = null, width = 260, height = 74 } = {}) {
  if (!hist || !hist.counts.length) {
    return `<svg viewBox="0 0 ${width} ${height}" class="diam-hist-svg" role="img" aria-label="Empty diameter histogram"></svg>`;
  }
  const padL = 6, padR = 6, padT = 14, padB = 16;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = hist.counts.length;
  const barW = plotW / n;
  const effMin = Number.isFinite(minUm) ? minUm : hist.rangeMin;
  const effMax = Number.isFinite(maxUm) ? maxUm : hist.rangeMax;
  const span = Math.max(1e-6, hist.rangeMax - hist.rangeMin);
  const toX = (um) => padL + Math.max(0, Math.min(1, (um - hist.rangeMin) / span)) * plotW;

  const bars = hist.counts.map((c, i) => {
    const center = hist.rangeMin + (i + 0.5) * hist.step;
    const inGate = center >= effMin - 1e-9 && center <= effMax + 1e-9;
    const bh = c > 0 ? Math.max(2, (c / hist.maxCount) * plotH) : 0;
    const x = (padL + i * barW + 0.5).toFixed(1);
    const y = (padT + plotH - bh).toFixed(1);
    const w = Math.max(1.5, barW - 1).toFixed(1);
    const cls = inGate ? "diam-bar diam-bar-in" : "diam-bar diam-bar-out";
    return `<rect x="${x}" y="${y}" width="${w}" height="${bh.toFixed(1)}" rx="1" class="${cls}"/>`;
  }).join("");

  const peakMarks = (hist.peaks || []).map((pk) => {
    const px = toX(pk.centerUm).toFixed(1);
    return `<text x="${px}" y="10" text-anchor="middle" class="diam-peak-lbl">${pk.centerUm.toFixed(1)}</text>`;
  }).join("");

  const xLo = toX(effMin).toFixed(1);
  const xHi = toX(effMax).toFixed(1);
  const gateLines =
    (Number.isFinite(minUm) ? `<line x1="${xLo}" y1="${padT}" x2="${xLo}" y2="${padT + plotH}" class="diam-gate-line"/>` : "") +
    (Number.isFinite(maxUm) ? `<line x1="${xHi}" y1="${padT}" x2="${xHi}" y2="${padT + plotH}" class="diam-gate-line"/>` : "");

  const axisLabels = `
    <text x="${padL}" y="${height - 3}" text-anchor="start" class="diam-axis-lbl">${hist.rangeMin} µm</text>
    <text x="${(padL + plotW / 2).toFixed(1)}" y="${height - 3}" text-anchor="middle" class="diam-axis-lbl">${Math.round((hist.rangeMin + hist.rangeMax) / 2)} µm</text>
    <text x="${width - padR}" y="${height - 3}" text-anchor="end" class="diam-axis-lbl">${hist.rangeMax} µm</text>
  `;

  return `<svg viewBox="0 0 ${width} ${height}" class="diam-hist-svg" role="img" aria-label="Cell diameter distribution in microns">${bars}${gateLines}${peakMarks}${axisLabels}</svg>`;
}

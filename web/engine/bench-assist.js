/**
 * CytoCount Bench Assist
 * - Glove-friendly spoken audio readout for hands-free TC hood operation
 * - One-tap microscope color profile calibrator (warm halogen vs. cool LED Trypan Blue)
 * - Cell-constellation fingerprints that recognize the same square photographed twice
 *
 * Pure ES module, zero external dependencies, offline-first.
 */

export const MICROSCOPE_PROFILES_STORAGE_KEY = "cytocount_microscope_profiles_v1";

// ---------- Shared Helpers ----------

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function roundTo(v, digits) {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

function medianSorted(sorted) {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = n >> 1;
  return (n & 1) ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function medianNumber(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return medianSorted(sorted);
}

function percentileSorted(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function formatTrimmedDecimal(value, maxDecimals) {
  const fixed = value.toFixed(maxDecimals);
  return fixed.replace(/\.0+$/, "").replace(/(\.\d*?[1-9])0+$/, "$1");
}

function sanitizeSpokenText(text) {
  if (text == null) return "";
  return String(text)
    .replace(/[\u2014\u2013]/g, " ")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatCellCount(count) {
  const n = Math.max(0, Math.round(Number(count) || 0));
  return n === 1 ? "1 cell" : `${n} cells`;
}

function makeProfileId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `mp_${globalThis.crypto.randomUUID()}`;
  }
  return `mp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// ---------- 1. Glove-Friendly Audio Readout (Hands-Free TC Hood Mode) ----------

/**
 * Convert raw concentration (cells/mL) into natural spoken bench phrasing.
 * Examples:
 * - 1420000 -> "1.42 million per mil"
 * - 450000 -> "450 thousand per mil"
 * - 85000 -> "85 thousand per mil"
 * - 0 -> "zero cells"
 */
export function formatConcentrationSpeech(concPerMl) {
  const v = Number(concPerMl);
  if (!Number.isFinite(v) || v <= 0) return "zero cells";

  if (v >= 1e9) {
    const billions = v / 1e9;
    const dec = billions >= 100 ? 0 : billions >= 10 ? 1 : 2;
    return `${formatTrimmedDecimal(billions, dec)} billion per mil`;
  }

  // Promote values that would round to 1000 thousand into 1 million.
  if (v >= 999500) {
    const millions = v / 1e6;
    const dec = millions >= 100 ? 0 : millions >= 10 ? 1 : 2;
    return `${formatTrimmedDecimal(millions, dec)} million per mil`;
  }

  if (v >= 1000) {
    const thousands = v / 1000;
    const numStr = thousands >= 10
      ? String(Math.round(thousands))
      : formatTrimmedDecimal(thousands, 1);
    return `${numStr} thousand per mil`;
  }

  return `${Math.max(1, Math.round(v))} per mil`;
}

const VOICE_VERDICT_MESSAGES = Object.freeze({
  SCALE_ESTIMATED: "Grid not found. Align scale before reading concentration.",
  SCALE_AMBIGUOUS: "Scale uncertain. Check grid before reading concentration.",
  FOCUS_FAIL: "Image blurry. Refocus and retake.",
  CROWDING_SATURATED: "Cells not resolved. Dilute or refocus, then recount.",
  QC_FAIL_GENERIC: "Quality check failed. Check focus and grid before reading concentration.",
});

const VOICE_VERDICT_PRIORITY = [
  "SCALE_ESTIMATED",
  "SCALE_AMBIGUOUS",
  "FOCUS_FAIL",
  "CROWDING_SATURATED",
];

function collectVoiceWarningCodes({ warning_codes, summary, quality, calibration, scale_estimated, range_status, focus_score, qc_status }) {
  const codes = new Set();
  const addList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        codes.add(item.trim().toUpperCase());
      }
    }
  };

  addList(warning_codes);
  addList(summary?.warning_codes);
  addList(quality?.warning_codes);
  addList(calibration?.warning_codes);

  const scaleEstimated = Boolean(
    scale_estimated === true ||
    calibration?.scale_estimated === true ||
    summary?.scale_estimated === true
  );
  if (scaleEstimated) {
    codes.add("SCALE_ESTIMATED");
  }

  const resolvedRange = range_status ?? summary?.range_status ?? null;
  if (resolvedRange === "saturated") {
    codes.add("CROWDING_SATURATED");
  }

  const resolvedQc = qc_status ?? quality?.qc_status ?? summary?.qc_status ?? null;
  const resolvedFocus = focus_score ?? quality?.focus_score ?? summary?.focus_score;
  if (resolvedQc === "fail" && resolvedFocus !== undefined && resolvedFocus !== null && Number.isFinite(Number(resolvedFocus)) && Number(resolvedFocus) < 25) {
    codes.add("FOCUS_FAIL");
  }

  // Fallback inference from textual warnings when structured codes were not passed
  const textWarnings = [
    ...(Array.isArray(quality?.warnings) ? quality.warnings : []),
    ...(Array.isArray(summary?.warnings) ? summary.warnings : []),
    ...(Array.isArray(calibration?.warnings) ? calibration.warnings : []),
  ];
  for (const w of textWarnings) {
    if (typeof w !== "string") continue;
    const low = w.toLowerCase();
    if (low.includes("grid lines not detected") || low.includes("scale is estimated")) {
      codes.add("SCALE_ESTIMATED");
    } else if (low.includes("ruling spacing is ambiguous") || low.includes("scale ambiguous")) {
      codes.add("SCALE_AMBIGUOUS");
    } else if (resolvedQc === "fail" && (low.includes("low focus") || low.includes("soft focus") || low.includes("blurry"))) {
      codes.add("FOCUS_FAIL");
    } else if (low.includes("saturated") || low.includes("not resolved") || low.includes("overcrowded")) {
      codes.add("CROWDING_SATURATED");
    }
  }

  return { codes, resolvedRange, resolvedQc };
}

/**
 * Format a concise, calm bench-ready spoken summary for brightfield, pooled replicates,
 * or fluorescence counts. Zero em dashes, zero robotic jargon.
 * Maps canonical blocking warning codes (SCALE_ESTIMATED, SCALE_AMBIGUOUS, FOCUS_FAIL,
 * CROWDING_SATURATED) to specific corrective guidance instead of speaking guessed or
 * invalid concentrations. Appends "low count" after concentration when range_status is
 * "low_severe".
 */
export function formatSpokenSummary({
  sampleName,
  summary,
  poolSummary,
  calibration,
  quality,
  warning_codes,
  range_status,
  scale_estimated,
  focus_score,
  qc_status,
} = {}) {
  const cleanName = sanitizeSpokenText(sampleName).replace(/\.+$/, "");
  const namePrefix = cleanName ? `${cleanName}.` : "";

  // Pooled replicate readout
  if (poolSummary && typeof poolSummary === "object") {
    const squareNum = Number(poolSummary.count ?? poolSummary.per_entry?.length ?? 0);
    const prefix = squareNum > 0 ? `Square ${squareNum} added.` : namePrefix;
    const meanConc = Number(poolSummary.mean_concentration_per_ml ?? poolSummary.concentration_per_ml ?? 0);
    const totalCells = poolSummary.total_cells;
    const isEmpty = (!Number.isFinite(meanConc) || meanConc <= 0) && (totalCells === undefined || totalCells <= 0);

    if (isEmpty) {
      return [prefix, "Pool mean zero cells."].filter(Boolean).join(" ");
    }

    const concPhrase = formatConcentrationSpeech(meanConc);
    const poolLowSevere = (range_status ?? poolSummary.range_status) === "low_severe";
    const hasViability = poolSummary.viability_available !== false && Number.isFinite(Number(poolSummary.viability_percent));
    const poolClauses = [`Pool mean ${concPhrase}`];
    if (poolLowSevere) {
      poolClauses.push("low count");
    }
    if (hasViability) {
      poolClauses.push(`${Math.round(Number(poolSummary.viability_percent))} percent viable`);
    }

    return [prefix, `${poolClauses.join(", ")}.`].filter(Boolean).join(" ");
  }

  if (!summary || typeof summary !== "object") {
    return namePrefix ? `${namePrefix} No count available.` : "No count available.";
  }

  // Fluorescence readout
  if (summary.fluorescence && typeof summary.fluorescence === "object") {
    const fl = summary.fluorescence;
    const totalCells = Number(fl.total ?? summary.included_total ?? summary.total_count ?? 0);
    if (!Number.isFinite(totalCells) || totalCells <= 0) {
      return [namePrefix, "Zero cells."].filter(Boolean).join(" ");
    }

    const channelPhrases = [];
    if (fl.by_channel && typeof fl.by_channel === "object") {
      const keys = Array.isArray(fl.channels) && fl.channels.length
        ? fl.channels
        : Object.keys(fl.by_channel);
      for (const ch of keys) {
        const key = typeof ch === "string" ? ch : ch?.key || ch?.name;
        if (!key || !fl.by_channel[key]) continue;
        const pct = Math.round(Number(fl.by_channel[key].percent ?? 0));
        channelPhrases.push(`${sanitizeSpokenText(key)} ${pct} percent`);
      }
    } else if (Array.isArray(fl.channels)) {
      for (const ch of fl.channels) {
        if (!ch || typeof ch !== "object") continue;
        const key = ch.key || ch.name;
        if (!key) continue;
        const pct = Math.round(Number(ch.percent ?? 0));
        channelPhrases.push(`${sanitizeSpokenText(key)} ${pct} percent`);
      }
    }

    const parts = [namePrefix, `${formatCellCount(totalCells)}.`];
    if (channelPhrases.length) {
      parts.push(`${channelPhrases.join(", ")}.`);
    }
    return parts.filter(Boolean).join(" ");
  }

  // Refuse to speak a guessed, blurry, ambiguous-scale, or saturated brightfield concentration.
  const { codes, resolvedRange, resolvedQc } = collectVoiceWarningCodes({
    warning_codes,
    summary,
    quality,
    calibration,
    scale_estimated,
    range_status,
    focus_score,
    qc_status,
  });

  for (const code of VOICE_VERDICT_PRIORITY) {
    if (codes.has(code)) {
      return [namePrefix, VOICE_VERDICT_MESSAGES[code]].filter(Boolean).join(" ");
    }
  }
  if (resolvedQc === "fail") {
    return [namePrefix, VOICE_VERDICT_MESSAGES.QC_FAIL_GENERIC].filter(Boolean).join(" ");
  }

  // Standard brightfield readout
  const conc = Number(summary.concentration_per_ml ?? 0);
  const cellCount = Number(
    summary.included_total ??
    summary.total_count ??
    ((summary.live_count ?? 0) + (summary.dead_count ?? 0))
  );
  const hasViability = summary.viability_available !== false && Number.isFinite(Number(summary.viability_percent));
  const isLowSevere = resolvedRange === "low_severe";

  if ((!Number.isFinite(conc) || conc <= 0) && (!Number.isFinite(cellCount) || cellCount <= 0)) {
    return [namePrefix, "Zero cells."].filter(Boolean).join(" ");
  }

  if (!Number.isFinite(conc) || conc <= 0) {
    const clauses = [formatCellCount(cellCount)];
    if (isLowSevere) {
      clauses.push("low count");
    }
    if (hasViability) {
      clauses.push(`${Math.round(Number(summary.viability_percent))} percent viable`);
    }
    return [namePrefix, `${clauses.join(", ")}.`].filter(Boolean).join(" ");
  }

  const clauses = [formatConcentrationSpeech(conc)];
  if (isLowSevere) {
    clauses.push("low count");
  }
  if (hasViability) {
    clauses.push(`${Math.round(Number(summary.viability_percent))} percent viable`);
  }
  clauses.push(formatCellCount(cellCount));

  return [namePrefix, `${clauses.join(", ")}.`].filter(Boolean).join(" ");
}

/**
 * Create a safe speech announcer wrapping Web SpeechSynthesis.
 * No-op in Node or unsupported browsers. Always cancels stale queued utterances
 * before speaking the latest count so rapid capture never creates an audio backlog.
 */
export function createSpeechAnnouncer(options = {}) {
  let enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
  let rate = clamp(Number.isFinite(Number(options.rate)) ? Number(options.rate) : 1.08, 0.5, 2.0);
  const pitch = clamp(Number.isFinite(Number(options.pitch)) ? Number(options.pitch) : 1.0, 0.5, 2.0);
  const volume = clamp(Number.isFinite(Number(options.volume)) ? Number(options.volume) : 1.0, 0.0, 1.0);
  const lang = typeof options.lang === "string" && options.lang.trim() ? options.lang.trim() : "en-US";
  const injectedSynth = options.speechSynthesis;
  const injectedUtterance = options.Utterance;

  const getSynth = () => {
    if (injectedSynth !== undefined) return injectedSynth;
    return typeof globalThis !== "undefined" ? globalThis.speechSynthesis || null : null;
  };

  const getUtteranceCtor = () => {
    if (injectedUtterance !== undefined) return injectedUtterance;
    return typeof globalThis !== "undefined" ? globalThis.SpeechSynthesisUtterance || null : null;
  };

  let lastSpoken = "";
  let unlocked = false;

  function stop() {
    const synth = getSynth();
    if (!synth || typeof synth.cancel !== "function") return;
    try {
      synth.cancel();
    } catch {
      // Ignore browser speechSynthesis cancellation errors.
    }
  }

  function speak(text) {
    const clean = sanitizeSpokenText(text);
    if (!enabled || !clean) return false;
    const synth = getSynth();
    if (!synth || typeof synth.speak !== "function") return false;

    try {
      if (typeof synth.cancel === "function") {
        synth.cancel();
      }
      const UtteranceCtor = getUtteranceCtor();
      const utterance = typeof UtteranceCtor === "function"
        ? new UtteranceCtor(clean)
        : { text: clean };
      utterance.rate = rate;
      utterance.pitch = pitch;
      utterance.volume = volume;
      utterance.lang = lang;
      synth.speak(utterance);
      lastSpoken = clean;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * iOS WebKit mutes speech until one utterance is spoken inside a user gesture, so call this directly
   * from a tap handler, with no await before it. Says "Voice on", or a silent "." with { silent: true };
   * the text is never empty because WebKit ignores empty utterances. Works while disabled, and does
   * nothing once unlocked.
   */
  function unlock({ silent = false } = {}) {
    if (unlocked) return true;
    const synth = getSynth();
    if (!synth || typeof synth.speak !== "function") return false;
    try {
      const text = silent ? "." : "Voice on";
      const UtteranceCtor = getUtteranceCtor();
      const utterance = typeof UtteranceCtor === "function" ? new UtteranceCtor(text) : { text };
      utterance.rate = silent ? 2 : rate;
      utterance.pitch = pitch;
      utterance.volume = silent ? 0 : volume * 0.5;
      utterance.lang = lang;
      synth.speak(utterance);
      unlocked = true;
    } catch {
      // Stay locked so that the next tap tries again.
    }
    return unlocked;
  }

  return {
    get unlocked() {
      return unlocked;
    },
    unlock,
    get enabled() {
      return enabled;
    },
    set enabled(value) {
      enabled = Boolean(value);
      if (!enabled) stop();
    },
    setEnabled(value) {
      enabled = Boolean(value);
      if (!enabled) stop();
      return enabled;
    },
    get rate() {
      return rate;
    },
    set rate(value) {
      if (Number.isFinite(Number(value))) {
        rate = clamp(Number(value), 0.5, 2.0);
      }
    },
    setRate(value) {
      if (Number.isFinite(Number(value))) {
        rate = clamp(Number(value), 0.5, 2.0);
      }
      return rate;
    },
    get lastSpoken() {
      return lastSpoken;
    },
    isSupported() {
      const synth = getSynth();
      return Boolean(synth && typeof synth.speak === "function");
    },
    speak,
    speakSummary(summaryArgs) {
      return speak(formatSpokenSummary(summaryArgs));
    },
    stop,
  };
}

// ---------- 2. One-Tap Microscope Color Profile Calibrator ----------

/**
 * Exact sRGB -> XYZ (D65) -> CIE LAB [L*, a*, b*] conversion matching cv-core.js.
 * Accepts normalized [0, 1] RGB floats or 8-bit [0, 255] values.
 */
export function rgbToLabSample(r, g, b) {
  const scale = (r > 1 || g > 1 || b > 1) ? 1 / 255 : 1;
  const pivot = (c) => {
    const x = clamp(c * scale, 0, 1);
    return x > 0.04045 ? Math.pow((x + 0.055) / 1.055, 2.4) : x / 12.92;
  };
  const lr = pivot(r);
  const lg = pivot(g);
  const lb = pivot(b);
  const x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const y = (0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb) / 1.00000;
  const z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(Math.max(0, t)) : (903.3 * t + 16) / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * Estimate microscope background illuminant from bright cell-free glass pixels
 * (70th to 92nd luminance percentiles, ignoring dark eyepiece corners and cell cores).
 * Returns background median [bgR, bgG, bgB], blueToRed ratio, lampType, and
 * normalized von Kries white-balance gains [gainR, gainG, gainB].
 */
export function estimateBackgroundIlluminant(rgba, width, height) {
  if (!rgba || !width || !height || rgba.length < width * height * 4) {
    throw new Error("Invalid RGBA buffer or dimensions for illuminant estimation.");
  }

  const totalPixels = width * height;
  const step = Math.max(1, Math.floor(Math.sqrt(totalPixels / 30000)));
  const allSamples = [];
  const brightSamples = [];

  for (let y = 0; y < height; y += step) {
    const row = y * width;
    for (let x = 0; x < width; x += step) {
      const p = (row + x) * 4;
      if (rgba[p + 3] === 0) continue;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const sample = { r, g, b, luma };
      allSamples.push(sample);
      if (luma > 12) brightSamples.push(sample);
    }
  }

  const pool = brightSamples.length >= 16 ? brightSamples : allSamples;
  if (!pool.length) {
    return {
      bgRgb: [210, 210, 210],
      blueToRed: 1,
      lampType: "Neutral white",
      wbGains: [1, 1, 1],
      sampleCount: 0,
    };
  }

  const lumas = pool.map((s) => s.luma).sort((a, b) => a - b);
  const p70 = percentileSorted(lumas, 70);
  const p92 = percentileSorted(lumas, 92);

  const bgRs = [];
  const bgGs = [];
  const bgBs = [];
  for (let i = 0; i < pool.length; i++) {
    const s = pool[i];
    if (s.luma >= p70 && s.luma <= p92) {
      bgRs.push(s.r);
      bgGs.push(s.g);
      bgBs.push(s.b);
    }
  }

  if (!bgRs.length) {
    for (let i = 0; i < pool.length; i++) {
      bgRs.push(pool[i].r);
      bgGs.push(pool[i].g);
      bgBs.push(pool[i].b);
    }
  }

  const bgR = medianNumber(bgRs);
  const bgG = medianNumber(bgGs);
  const bgB = medianNumber(bgBs);
  const blueToRed = bgB / Math.max(bgR, 1);

  let lampType = "Neutral white";
  if (blueToRed < 0.88) lampType = "Warm halogen";
  else if (blueToRed > 1.06) lampType = "Cool LED";

  const refLuma = Math.max(1, 0.2126 * bgR + 0.7152 * bgG + 0.0722 * bgB);
  const gainR = clamp(refLuma / Math.max(bgR, 1), 0.4, 2.5);
  const gainG = clamp(refLuma / Math.max(bgG, 1), 0.4, 2.5);
  const gainB = clamp(refLuma / Math.max(bgB, 1), 0.4, 2.5);

  return {
    bgRgb: [roundTo(bgR, 1), roundTo(bgG, 1), roundTo(bgB, 1)],
    blueToRed: roundTo(blueToRed, 4),
    lampType,
    wbGains: [roundTo(gainR, 4), roundTo(gainG, 4), roundTo(gainB, 4)],
    sampleCount: bgRs.length,
  };
}

/**
 * Sample the white-balanced core color metrics of a cell directly from RGBA pixels.
 * Uses the inner 55% radius core matching cv-core.js.
 */
export function sampleWhiteBalancedCellCore(rgba, width, height, cell, wbGains = [1, 1, 1]) {
  if (!rgba || !width || !height || !cell) return null;
  const cx = Number(cell.x);
  const cy = Number(cell.y);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;

  const radius = Number.isFinite(Number(cell.radius_px)) && Number(cell.radius_px) > 0
    ? Number(cell.radius_px)
    : 6;
  const coreR = Math.max(1.5, radius * 0.55);

  const x0 = Math.max(0, Math.floor(cx - coreR));
  const x1 = Math.min(width - 1, Math.ceil(cx + coreR));
  const y0 = Math.max(0, Math.floor(cy - coreR));
  const y1 = Math.min(height - 1, Math.ceil(cy + coreR));
  if (x0 > x1 || y0 > y1) return null;

  const [gR, gG, gB] = wbGains;
  const inv255 = 1 / 255;
  let sumL = 0;
  let sumA = 0;
  let sumB = 0;
  let sumExcess = 0;
  let count = 0;

  for (let py = y0; py <= y1; py++) {
    const dy = py - cy;
    const row = py * width;
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx;
      if (dx * dx + dy * dy > coreR * coreR) continue;
      const p = (row + px) * 4;
      const wr = clamp(rgba[p] * gR * inv255, 0, 1);
      const wg = clamp(rgba[p + 1] * gG * inv255, 0, 1);
      const wb = clamp(rgba[p + 2] * gB * inv255, 0, 1);
      const [l, a, b] = rgbToLabSample(wr, wg, wb);
      sumL += l;
      sumA += a;
      sumB += b;
      sumExcess += wb - wr;
      count++;
    }
  }

  if (!count) return null;
  return {
    lab_l: sumL / count,
    lab_a: sumA / count,
    lab_b: sumB / count,
    blue_excess: sumExcess / count,
    pixel_count: count,
  };
}

function isSameCell(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.id != null && b.id != null && a.id === b.id) return true;
  if (Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(b.x) && Number.isFinite(b.y)) {
    const rad = Math.max(Number(a.radius_px) || 6, Number(b.radius_px) || 6);
    return Math.hypot(a.x - b.x, a.y - b.y) <= rad * 0.9;
  }
  return false;
}

// cv-core.js divides each channel by the local background and converts 0.80 times that to LAB, so
// calibrated thresholds only mean something in that space.
const FLAT_LAB_SCALE = 0.8;
const NO_BLUE_CELL = "Tap a blue-stained dead cell (no blue cell found at tap).";
const TOO_PALE = "This cell is too pale to calibrate from. Tap a darker blue dead cell.";
const DARK_CONTRAST = -0.04; // same darkness test as cv-core.js
const MIN_DEAD_TO_LIVE = 1.5; // b* units
// Cap tightening so a single tap on an intensely stained dead cell never suppresses moderate dead cells on later slides.
const LAB_B_LIMITS = [-6.5, -2.5];
const BLUE_EXCESS_LIMITS = [0.015, 0.06];
const DEFAULT_LAB_B = -4.5; // cv-core.js default threshold

/** Inverse of rgbToLabSample for LAB values inside the sRGB gamut. Returns [r, g, b] in 0..1. */
function labToRgb(l, a, b) {
  const fy = (l + 16) / 116;
  const finv = (t) => (t ** 3 > 0.008856 ? t ** 3 : (116 * t - 16) / 903.3);
  const x = finv(fy + a / 500) * 0.95047;
  const y = finv(fy);
  const z = finv(fy - b / 200) * 1.08883;
  const gamma = (v) => clamp(v > 0.0031308 ? 1.055 * Math.pow(v, 1 / 2.4) - 0.055 : 12.92 * v, 0, 1);
  return [
    gamma(3.2404542 * x - 1.5371385 * y - 0.4985314 * z),
    gamma(-0.969266 * x + 1.8760108 * y + 0.041556 * z),
    gamma(0.0556434 * x - 0.2040259 * y + 1.0572252 * z),
  ];
}

function flatRgbFeatures([r, g, b]) {
  const [labL, labA, labB] = rgbToLabSample(...[r, g, b].map((v) => clamp(v * FLAT_LAB_SCALE, 0, 1)));
  return { lab_l: labL, lab_a: labA, lab_b: labB, blue_excess: b - r };
}

/** Core color of a spot relative to the glass around it, as cv-core.js sees it after flat-fielding. */
function sampleFlatCellCore(rgba, width, height, cell) {
  const cx = Number(cell.x);
  const cy = Number(cell.y);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  const radius = Number(cell.radius_px) > 0 ? Number(cell.radius_px) : 6;
  const coreR = Math.max(1.5, radius * 0.55);
  const ringIn = Math.max(coreR + 2, radius * 1.6);
  const ringOut = Math.max(ringIn + 3, radius * 2.8);

  const core = [0, 0, 0];
  let coreCount = 0;
  const ring = [[], [], []];
  for (let y = Math.max(0, Math.floor(cy - ringOut)); y <= Math.min(height - 1, Math.ceil(cy + ringOut)); y++) {
    for (let x = Math.max(0, Math.floor(cx - ringOut)); x <= Math.min(width - 1, Math.ceil(cx + ringOut)); x++) {
      const d = Math.hypot(x - cx, y - cy);
      const p = (y * width + x) * 4;
      if (d <= coreR) {
        coreCount++;
        for (let c = 0; c < 3; c++) core[c] += rgba[p + c];
      } else if (d >= ringIn && d <= ringOut) {
        for (let c = 0; c < 3; c++) ring[c].push(rgba[p + c]);
      }
    }
  }
  if (!coreCount || ring[0].length < 8) return null;
  const flat = core.map((sum, c) => sum / coreCount / Math.max(medianNumber(ring[c]), 12));
  const luma = 0.2126 * flat[0] + 0.7152 * flat[1] + 0.0722 * flat[2];
  return { ...flatRgbFeatures(flat), contrast: luma - 1 };
}

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * Color features of a cell in the space cv-core.js compares its thresholds in. Uses, in order, the
 * cell's `flatRGB` (background = 1), the `lab_b` that cv-core.js measured, and the image pixels.
 * `contrast` is null when neither the cell nor the image tells how dark the core is.
 */
function calibrationFeatures(cell, image) {
  const sampled = image ? sampleFlatCellCore(image.rgba, image.width, image.height, cell) : null;
  const contrast = isNumber(cell.core_contrast) && !cell.is_manual
    ? cell.core_contrast
    : sampled ? sampled.contrast : null;

  const flat = cell.flatRGB;
  if (flat && flat.length >= 3 && isNumber(flat[0]) && isNumber(flat[1]) && isNumber(flat[2])) {
    return { ...flatRgbFeatures(flat), contrast };
  }
  // Cells added by hand carry placeholder colors.
  if (isNumber(cell.lab_b) && !cell.is_manual) {
    let blueExcess = -cell.lab_b * 0.01;
    if (isNumber(cell.blue_excess)) {
      blueExcess = cell.blue_excess;
    } else if (isNumber(cell.lab_l) && isNumber(cell.lab_a)) {
      const [r, , b] = labToRgb(cell.lab_l, cell.lab_a, cell.lab_b);
      blueExcess = (b - r) / FLAT_LAB_SCALE;
    }
    return { lab_b: cell.lab_b, blue_excess: blueExcess, contrast };
  }
  return sampled;
}

/**
 * Calibrate a reusable microscope Trypan Blue color profile from one user tap
 * on a known dead (Trypan Blue stained) cell.
 *
 * Returns `{ valid: true, ...profile }`, or `{ valid: false, warning }` when the tapped spot is not a
 * usable blue-stained cell. The tapped cell may be one that cv-core.js called live, because fixing that
 * is what calibration is for. `flatRGB` (or `tappedCell.flatRGB`) optionally gives the tapped core color
 * relative to the background; see calibrationFeatures for the other color sources.
 *
 * Profile contract: cv-core.js already performs per-channel local flat-field white balance, so saved
 * profiles apply only `blue_lab_b_threshold` and `blue_excess_threshold` (matching app.js:profileParams),
 * alongside diagnostic lamp metadata (`lamp_type`, `bg_rgb`).
 */
export function calibrateMicroscopeProfile({
  name,
  rgba,
  width,
  height,
  tappedCell,
  flatRGB,
  cells = [],
} = {}) {
  if (!tappedCell || typeof tappedCell !== "object") {
    throw new Error("A tapped dead cell is required to calibrate a microscope profile.");
  }

  const hasImage = Boolean(rgba && width > 0 && height > 0 && rgba.length >= width * height * 4);
  const image = hasImage ? { rgba, width, height } : null;
  const illuminant = hasImage
    ? estimateBackgroundIlluminant(rgba, width, height)
    : {
        bgRgb: [210, 210, 210],
        blueToRed: 1,
        lampType: "Neutral white",
        wbGains: [1, 1, 1],
        sampleCount: 0,
      };

  const dead = calibrationFeatures(flatRGB ? { ...tappedCell, flatRGB } : tappedCell, image);
  const isDark = (f) => f.contrast === null || f.contrast < DARK_CONTRAST;
  if (!dead || !isDark(dead) || dead.lab_b >= -2.0 || dead.blue_excess <= 0.015) {
    return { valid: false, warning: NO_BLUE_CELL };
  }

  const others = (cells || [])
    .filter((cell) => cell && !isSameCell(cell, tappedCell))
    .map((cell) => calibrationFeatures(cell, image))
    .filter(Boolean);

  // Anchor the live cluster near the upper (least-blue) 85th percentile so even
  // low-viability slides exclude other Trypan Blue dead cells cleanly.
  let live = { lab_b: 0, blue_excess: 0 };
  if (others.length > 0) {
    const upperRef = percentileSorted(others.map((s) => s.lab_b).sort((a, b) => a - b), 85);
    const cut = dead.lab_b + Math.max(1.2, Math.abs(upperRef - dead.lab_b) * 0.45);
    // A bright core is a live cell even when the whole field has a blue haze.
    const liveCells = others.filter((s) => s.lab_b > cut || (s.contrast !== null && s.contrast > 0));
    // With nothing but dead cells around, unstained cells are assumed to look like the glass.
    if (liveCells.length > 0) {
      live = {
        lab_b: medianNumber(liveCells.map((s) => s.lab_b)),
        blue_excess: medianNumber(liveCells.map((s) => s.blue_excess)),
      };
    }
  }
  if (live.lab_b - dead.lab_b < MIN_DEAD_TO_LIVE) return { valid: false, warning: NO_BLUE_CELL };

  // 45% of the way from the tapped cell to the live median, but not so strict that paler dead cells on
  // the same slide are lost. Those never pull the threshold past the cv-core.js default.
  let labB = dead.lab_b + 0.45 * (live.lab_b - dead.lab_b);
  const paleDead = others.filter((s) => isDark(s) && s.blue_excess > 0.015 && s.lab_b < live.lab_b - 3);
  if (paleDead.length > 0) {
    const palest = Math.max(...paleDead.map((s) => s.lab_b));
    labB = Math.max(labB, Math.min(DEFAULT_LAB_B, palest + 0.3 * (live.lab_b - palest)));
  }
  const blueLabBThreshold = roundTo(clamp(labB, ...LAB_B_LIMITS), 2);
  // The same relative position on the blue-excess axis, so both tests draw the line at the same cell.
  const position = clamp((blueLabBThreshold - dead.lab_b) / (live.lab_b - dead.lab_b), 0, 1);
  const excess = dead.blue_excess + position * (live.blue_excess - dead.blue_excess);
  const blueExcessThreshold = roundTo(clamp(excess, ...BLUE_EXCESS_LIMITS), 4);

  // A profile must call its own dead cell dead and the typical live cell live.
  if (dead.lab_b > blueLabBThreshold || dead.blue_excess < blueExcessThreshold || live.lab_b <= blueLabBThreshold) {
    return { valid: false, warning: TOO_PALE };
  }

  const cleanName = sanitizeSpokenText(name) || `${illuminant.lampType} profile`;
  const deadLabBRounded = roundTo(dead.lab_b, 2);
  const liveLabBRounded = roundTo(live.lab_b, 2);
  const summaryText =
    `${illuminant.lampType} calibrated. Dead b* ${deadLabBRounded}, live b* ${liveLabBRounded}, ` +
    `threshold ${blueLabBThreshold}.`;

  return {
    valid: true,
    id: makeProfileId(),
    name: cleanName,
    created_at: new Date().toISOString(),
    lamp_type: illuminant.lampType,
    bg_rgb: illuminant.bgRgb,
    dead_lab_b: deadLabBRounded,
    live_lab_b: liveLabBRounded,
    blue_lab_b_threshold: blueLabBThreshold,
    blue_excess_threshold: blueExcessThreshold,
    summary_text: summaryText,
  };
}

// ---------- 3. Microscope Profile Persistence ----------

function resolveStorage(storage) {
  if (storage === null) return null;
  if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
    return storage;
  }
  try {
    if (typeof globalThis === "undefined") return null;
    if (typeof globalThis.window !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    if (desc && "value" in desc && desc.value && typeof desc.value.getItem === "function") {
      return desc.value;
    }
  } catch {
    return null;
  }
  return null;
}

/** Load saved microscope color profiles from storage (localStorage or injectable mock). */
export function loadMicroscopeProfiles(storage) {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(MICROSCOPE_PROFILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item === "object" && typeof item.id === "string");
  } catch {
    return [];
  }
}

/** Save or update a microscope color profile and return the updated list. */
export function saveMicroscopeProfile(profile, storage) {
  if (!profile || typeof profile !== "object") {
    throw new Error("Cannot save an invalid microscope profile.");
  }
  // A rejected calibration tap has no thresholds; storing it would break every later count.
  if (profile.valid === false) {
    throw new Error(profile.warning || "Cannot save an invalid microscope profile.");
  }
  const normalized = {
    ...profile,
    id: typeof profile.id === "string" && profile.id.trim() ? profile.id.trim() : makeProfileId(),
    created_at: profile.created_at || new Date().toISOString(),
  };

  const existing = loadMicroscopeProfiles(storage);
  const idx = existing.findIndex((p) => p.id === normalized.id);
  const updated = idx >= 0
    ? existing.map((p, i) => (i === idx ? normalized : p))
    : [normalized, ...existing];

  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(MICROSCOPE_PROFILES_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // Ignore storage quota or restricted-mode errors.
    }
  }
  return updated;
}

/** Delete a microscope color profile by ID and return the updated list. */
export function deleteMicroscopeProfile(id, storage) {
  const existing = loadMicroscopeProfiles(storage);
  const updated = existing.filter((p) => p.id !== id);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(MICROSCOPE_PROFILES_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // Ignore storage errors.
    }
  }
  return updated;
}

// ---------- 4. Duplicate Square Detector (Cell Constellations) ----------

const CONSTELLATION_MIN_CELLS = 5;
const CONSTELLATION_MAX_CELLS = 400;
const VOTE_SEEDS = 40;
const VOTE_BIN_UM = 8;
const VOTE_ANGLES_DEG = [0, -1.3, 1.3, -2.6, 2.6, -3.9, 3.9];
const MATCH_RADIUS_UM = 8;
const MAX_TILT_DEG = 6;
const MAX_SCALE_ERROR = 0.04;
const MIN_MATCHED = 4;
const MIN_MATCHED_FRACTION = 0.5;

/**
 * Fingerprint of a photo for compareConstellations: the detected cell centers in um, highest contrast
 * first. It depends only on where the cells are relative to each other, not on light, vignette, or the
 * detected grid origin (which can jump by a whole sub-square). Plain JSON, so it can be stored.
 */
export function computeConstellationFingerprint(cells, calibration) {
  const pxPerUm = Number(calibration?.px_per_micron) > 0 ? Number(calibration.px_per_micron) : 1;
  const strength = (c) => Math.abs(Number(c.core_contrast) || 0);
  const points = (cells || [])
    .filter((c) => c && Number.isFinite(c.x) && Number.isFinite(c.y))
    .sort((a, b) => strength(b) - strength(a))
    .slice(0, CONSTELLATION_MAX_CELLS)
    .map((c) => [roundTo(c.x / pxPerUm, 1), roundTo(c.y / pxPerUm, 1)]);
  return { version: 1, count: points.length, points };
}

/** Offsets (b - a) that many point pairs share, best first, for a set of small rotations. */
function voteForOffsets(a, b) {
  const votes = new Map();
  const candidates = [];
  const key = (ix, iy) => (ix + 4096) * 8192 + iy + 4096;
  // With enough seeds, a real match always has a bin with several votes, so single votes are skipped.
  const minCenter = a.length >= 20 ? 2 : 1;
  for (const deg of VOTE_ANGLES_DEG) {
    const cos = Math.cos((deg * Math.PI) / 180);
    const sin = Math.sin((deg * Math.PI) / 180);
    votes.clear();
    for (const [ax, ay] of a.slice(0, VOTE_SEEDS)) {
      const rx = cos * ax - sin * ay;
      const ry = sin * ax + cos * ay;
      for (const [bx, by] of b) {
        const k = key(Math.round((bx - rx) / VOTE_BIN_UM), Math.round((by - ry) / VOTE_BIN_UM));
        votes.set(k, (votes.get(k) || 0) + 1);
      }
    }
    let best = { score: 0 };
    for (const [k, center] of votes) {
      if (center < minCenter) continue;
      let score = 0;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) score += votes.get(k + dx * 8192 + dy) || 0;
      }
      // The center bin breaks ties between neighboring windows that hold the same votes.
      score += center * 0.01;
      if (score > best.score) best = { score, k };
    }
    if (!best.score) continue;
    const ix = Math.floor(best.k / 8192) - 4096;
    const iy = (best.k % 8192) - 4096;
    candidates.push({ score: best.score, m: [cos, sin, ix * VOTE_BIN_UM, iy * VOTE_BIN_UM] });
  }
  return candidates.sort((p, q) => q.score - p.score);
}

/** One-to-one pairs of a (moved by m) and b that lie within `radius`, closest first. */
function matchPoints(a, b, [c, s, tx, ty], radius) {
  const pairs = [];
  for (let i = 0; i < a.length; i++) {
    const x = c * a[i][0] - s * a[i][1] + tx;
    const y = s * a[i][0] + c * a[i][1] + ty;
    for (let j = 0; j < b.length; j++) {
      const d = (b[j][0] - x) ** 2 + (b[j][1] - y) ** 2;
      if (d <= radius * radius) pairs.push([d, i, j]);
    }
  }
  pairs.sort((p, q) => p[0] - q[0]);
  const usedA = new Set();
  const usedB = new Set();
  const matched = [];
  for (const [, i, j] of pairs) {
    if (usedA.has(i) || usedB.has(j)) continue;
    usedA.add(i);
    usedB.add(j);
    matched.push([a[i], b[j]]);
  }
  return matched;
}

/** Least-squares rotation, scale, and shift that carries the first point of each pair to the second. */
function fitSimilarity(pairs) {
  const mean = (k, axis) => pairs.reduce((sum, p) => sum + p[k][axis], 0) / pairs.length;
  const [ax, ay, bx, by] = [mean(0, 0), mean(0, 1), mean(1, 0), mean(1, 1)];
  let dot = 0;
  let cross = 0;
  let norm = 0;
  for (const [p, q] of pairs) {
    const [ux, uy, vx, vy] = [p[0] - ax, p[1] - ay, q[0] - bx, q[1] - by];
    dot += ux * vx + uy * vy;
    cross += ux * vy - uy * vx;
    norm += ux * ux + uy * uy;
  }
  const c = norm > 0 ? dot / norm : 1;
  const s = norm > 0 ? cross / norm : 0;
  return [c, s, bx - c * ax + s * ay, by - s * ax - c * ay];
}

/**
 * Decide whether two fingerprints show the same square. Looks for one small rotation and shift that
 * puts at least half of the cells of the sparser photo onto cells of the other one. Distance histograms
 * are not used: random squares of the same density have nearly identical ones.
 *
 * Fewer than 5 cells in either photo is too little evidence and never counts as a duplicate.
 */
export function compareConstellations(fpA, fpB) {
  const a = fpA?.points || [];
  const b = fpB?.points || [];
  const result = { isDuplicate: false, score: 0, matched: 0, shift_um: null, rotation_deg: null };
  const smaller = Math.min(a.length, b.length);
  if (smaller < CONSTELLATION_MIN_CELLS) return result;

  // Rotate about the middle of photo A, so that a small angle error only moves cells a little.
  const cx = medianNumber(a.map((p) => p[0]));
  const cy = medianNumber(a.map((p) => p[1]));
  const centered = (pts) => pts.map(([x, y]) => [x - cx, y - cy]);
  const pa = centered(a);
  const pb = centered(b);

  for (const { m: start } of voteForOffsets(pa, pb).slice(0, 3)) {
    let m = start;
    let pairs = matchPoints(pa, pb, m, MATCH_RADIUS_UM * 2);
    for (const radius of [MATCH_RADIUS_UM * 1.5, MATCH_RADIUS_UM, MATCH_RADIUS_UM]) {
      if (pairs.length < 3) break;
      m = fitSimilarity(pairs);
      pairs = matchPoints(pa, pb, m, radius);
    }
    const tilt = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
    if (Math.abs(Math.hypot(m[0], m[1]) - 1) > MAX_SCALE_ERROR || Math.abs(tilt) > MAX_TILT_DEG) continue;
    if (pairs.length > result.matched) {
      result.matched = pairs.length;
      result.score = roundTo(pairs.length / smaller, 3);
      result.shift_um = [roundTo(m[2], 1), roundTo(m[3], 1)];
      result.rotation_deg = roundTo(tilt, 2);
    }
  }

  // In very dense photos some cells land on each other by chance alone, so ask for more agreement.
  const spread = (axis) => Math.max(...b.map((p) => p[axis])) - Math.min(...b.map((p) => p[axis]));
  const chance = (b.length * Math.PI * MATCH_RADIUS_UM ** 2) / Math.max(1, spread(0) * spread(1));
  const minFraction = clamp(2 * chance, MIN_MATCHED_FRACTION, 0.75);
  result.isDuplicate = result.matched >= MIN_MATCHED && result.score >= minFraction;
  return result;
}

// ---------- 4. Guided Multi-Square Bench Progress ----------

function isDuplicateEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.isDuplicate === true || entry.is_duplicate === true) return true;
  if (entry.duplicate_of !== undefined && entry.duplicate_of !== null && entry.duplicate_of !== "") {
    return true;
  }
  return false;
}

function entryCellCount(entry) {
  if (!entry || typeof entry !== "object") return 0;
  const raw =
    entry.included_total ??
    entry.summary?.included_total ??
    entry.total_count ??
    entry.summary?.total_count ??
    entry.cells_counted ??
    entry.count ??
    (Array.isArray(entry.cells) ? entry.cells.length : 0);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function entrySquareCount(entry) {
  if (!entry || typeof entry !== "object") return 1;
  const raw = entry.squares_counted ?? entry.summary?.squares_counted;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
}

/**
 * Compute guided multi-square capture progress for bench counting.
 * Excludes entries flagged as duplicates (`isDuplicate` / `duplicate_of`), computes
 * Poisson counting error CV% (`100 / sqrt(uniqueCells)`), estimates extra squares
 * needed to reach `targetCells` (100 cells = +/-10% counting CV), and formats a
 * crisp zero-em-dash bench prompt.
 */
export function computeGuidedProgress(entries, { targetSquares = 4, targetCells = 100 } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const safeTargetSquares = Math.max(1, Math.round(Number(targetSquares) || 4));
  const safeTargetCells = Math.max(1, Math.round(Number(targetCells) || 100));

  let uniqueSquares = 0;
  let uniqueCells = 0;
  let duplicateEntries = 0;

  for (const entry of list) {
    if (isDuplicateEntry(entry)) {
      duplicateEntries++;
      continue;
    }
    uniqueSquares += entrySquareCount(entry);
    uniqueCells += entryCellCount(entry);
  }

  const currentCvPct = uniqueCells > 0 ? roundTo(100 / Math.sqrt(uniqueCells), 1) : null;
  const extraSquaresFor10PctCv = uniqueCells > 0
    ? Math.max(
        0,
        Math.ceil((safeTargetCells - uniqueCells) / Math.max(1, uniqueCells / Math.max(1, uniqueSquares)))
      )
    : safeTargetSquares;

  const remainingSquares = Math.max(0, safeTargetSquares - uniqueSquares);
  const isReady = uniqueSquares >= safeTargetSquares && uniqueCells >= safeTargetCells;

  let prompt;
  if (isReady) {
    const sqWord = uniqueSquares === 1 ? "square" : "squares";
    prompt = `Ready \u00b7 ${uniqueSquares} ${sqWord} \u00b7 ${formatCellCount(uniqueCells)}`;
  } else if (uniqueSquares === 0) {
    prompt = `Square 0 of ${safeTargetSquares} \u00b7 0 cells -> capture corner 1`;
  } else if (uniqueSquares < safeTargetSquares) {
    if (uniqueCells > 0) {
      const cvRounded = Math.round(100 / Math.sqrt(uniqueCells));
      prompt = `Square ${uniqueSquares} of ${safeTargetSquares} \u00b7 ${formatCellCount(uniqueCells)} \u00b7 +/-${cvRounded}% counting error -> move to next corner`;
    } else {
      prompt = `Square ${uniqueSquares} of ${safeTargetSquares} \u00b7 0 cells -> move to next corner`;
    }
  } else if (uniqueCells > 0) {
    const cvRounded = Math.round(100 / Math.sqrt(uniqueCells));
    const moreWord = extraSquaresFor10PctCv === 1 ? "square" : "squares";
    prompt = `Square ${uniqueSquares} of ${safeTargetSquares} \u00b7 ${formatCellCount(uniqueCells)} \u00b7 +/-${cvRounded}% counting error -> count ${extraSquaresFor10PctCv} more ${moreWord}`;
  } else {
    prompt = `Square ${uniqueSquares} of ${safeTargetSquares} \u00b7 0 cells -> low count, check dilution or capture more squares`;
  }

  return {
    totalEntries: list.length,
    duplicateEntries,
    uniqueSquares,
    uniqueCells,
    targetSquares: safeTargetSquares,
    targetCells: safeTargetCells,
    remainingSquares,
    currentCvPct,
    extraSquaresFor10PctCv,
    isReady,
    prompt,
  };
}

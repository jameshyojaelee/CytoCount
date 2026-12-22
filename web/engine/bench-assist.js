/**
 * CytoCount Bench Assist
 * - Glove-friendly spoken audio readout for hands-free TC hood operation
 * - One-tap microscope color profile calibrator (warm halogen vs. cool LED Trypan Blue)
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

/**
 * Format a concise, calm bench-ready spoken summary for brightfield, pooled replicates,
 * or fluorescence counts. Zero em dashes, zero robotic jargon.
 */
export function formatSpokenSummary({ sampleName, summary, poolSummary } = {}) {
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
    const hasViability = poolSummary.viability_available !== false && Number.isFinite(Number(poolSummary.viability_percent));
    const tail = hasViability
      ? `Pool mean ${concPhrase}, ${Math.round(Number(poolSummary.viability_percent))} percent viable.`
      : `Pool mean ${concPhrase}.`;

    return [prefix, tail].filter(Boolean).join(" ");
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

  // Standard brightfield readout
  const conc = Number(summary.concentration_per_ml ?? 0);
  const cellCount = Number(
    summary.included_total ??
    summary.total_count ??
    ((summary.live_count ?? 0) + (summary.dead_count ?? 0))
  );
  const hasViability = summary.viability_available !== false && Number.isFinite(Number(summary.viability_percent));

  if ((!Number.isFinite(conc) || conc <= 0) && (!Number.isFinite(cellCount) || cellCount <= 0)) {
    return [namePrefix, "Zero cells."].filter(Boolean).join(" ");
  }

  if (!Number.isFinite(conc) || conc <= 0) {
    const clauses = [formatCellCount(cellCount)];
    if (hasViability) {
      clauses.push(`${Math.round(Number(summary.viability_percent))} percent viable`);
    }
    return [namePrefix, `${clauses.join(", ")}.`].filter(Boolean).join(" ");
  }

  const clauses = [formatConcentrationSpeech(conc)];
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

  return {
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

/**
 * Calibrate a reusable microscope Trypan Blue color profile from one user tap
 * on a known dead (Trypan Blue stained) cell.
 */
export function calibrateMicroscopeProfile({
  name,
  rgba,
  width,
  height,
  tappedCell,
  cells = [],
} = {}) {
  if (!tappedCell || typeof tappedCell !== "object") {
    throw new Error("A tapped dead cell is required to calibrate a microscope profile.");
  }

  const hasImage = Boolean(rgba && width > 0 && height > 0 && rgba.length >= width * height * 4);
  const illuminant = hasImage
    ? estimateBackgroundIlluminant(rgba, width, height)
    : {
        bgRgb: [210, 210, 210],
        blueToRed: 1,
        lampType: "Neutral white",
        wbGains: [1, 1, 1],
        sampleCount: 0,
      };

  const sampledDead = hasImage
    ? sampleWhiteBalancedCellCore(rgba, width, height, tappedCell, illuminant.wbGains)
    : null;

  const deadLabB = sampledDead
    ? sampledDead.lab_b
    : Number.isFinite(Number(tappedCell.lab_b))
      ? Number(tappedCell.lab_b)
      : -8.0;

  const deadBlueExcess = sampledDead
    ? sampledDead.blue_excess
    : Number.isFinite(Number(tappedCell.blue_excess))
      ? Number(tappedCell.blue_excess)
      : Math.max(0.02, -deadLabB * 0.012);

  // Sample other detected cells to locate the unstained/live median after white balance.
  const otherSamples = [];
  for (const cell of cells || []) {
    if (!cell || isSameCell(cell, tappedCell)) continue;
    const sampled = hasImage
      ? sampleWhiteBalancedCellCore(rgba, width, height, cell, illuminant.wbGains)
      : null;
    if (sampled) {
      otherSamples.push(sampled);
    } else if (Number.isFinite(Number(cell.lab_b))) {
      otherSamples.push({
        lab_b: Number(cell.lab_b),
        blue_excess: Number.isFinite(Number(cell.blue_excess))
          ? Number(cell.blue_excess)
          : Math.max(-0.05, -Number(cell.lab_b) * 0.012),
      });
    }
  }

  let liveLabB = 0.0;
  let liveBlueExcess = 0.0;

  if (otherSamples.length > 0) {
    // Anchor the live cluster near the upper (least-blue) 85th percentile so even
    // low-viability slides exclude other Trypan Blue dead cells cleanly.
    const sortedB = otherSamples.map((s) => s.lab_b).sort((a, b) => a - b);
    const upperRef = percentileSorted(sortedB, 85);
    const minSeparation = Math.max(1.2, Math.abs(upperRef - deadLabB) * 0.45);
    const blueCut = deadLabB + minSeparation;

    const liveCandidates = otherSamples.filter(
      (s) => s.lab_b > blueCut && s.lab_b > deadLabB + 1.0
    );

    if (liveCandidates.length > 0) {
      liveLabB = medianNumber(liveCandidates.map((s) => s.lab_b));
      liveBlueExcess = medianNumber(liveCandidates.map((s) => s.blue_excess));
    } else {
      // Fallback: if all other cells look unstained relative to a very weak tap, keep those warmer than deadLabB.
      const warmer = otherSamples.filter((s) => s.lab_b > deadLabB);
      if (warmer.length > 0) {
        liveLabB = medianNumber(warmer.map((s) => s.lab_b));
        liveBlueExcess = medianNumber(warmer.map((s) => s.blue_excess));
      }
    }
  }

  // Place calibrated thresholds ~45% of the way from the tapped dead cell toward the live median.
  const rawLabThresh = deadLabB + 0.45 * (liveLabB - deadLabB);
  const blueLabBThreshold = roundTo(clamp(rawLabThresh, -18.0, -1.0), 2);

  const rawExcessThresh = deadBlueExcess + 0.45 * (liveBlueExcess - deadBlueExcess);
  const blueExcessThreshold = roundTo(clamp(rawExcessThresh, 0.01, 0.25), 4);

  const cleanName = sanitizeSpokenText(name) || `${illuminant.lampType} profile`;
  const deadLabBRounded = roundTo(deadLabB, 2);
  const liveLabBRounded = roundTo(liveLabB, 2);
  const summaryText =
    `${illuminant.lampType} calibrated. Dead b* ${deadLabBRounded}, live b* ${liveLabBRounded}, ` +
    `threshold ${blueLabBThreshold}.`;

  return {
    id: makeProfileId(),
    name: cleanName,
    created_at: new Date().toISOString(),
    lamp_type: illuminant.lampType,
    bg_rgb: illuminant.bgRgb,
    wb_gains: illuminant.wbGains,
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

import assert from "node:assert/strict";
import { analyzeRGBA, generateSyntheticSlide, rgbToLab } from "./cv-core.js";
import {
  MICROSCOPE_PROFILES_STORAGE_KEY,
  formatConcentrationSpeech,
  formatSpokenSummary,
  createSpeechAnnouncer,
  rgbToLabSample,
  estimateBackgroundIlluminant,
  sampleWhiteBalancedCellCore,
  calibrateMicroscopeProfile,
  loadMicroscopeProfiles,
  saveMicroscopeProfile,
  deleteMicroscopeProfile,
  computeConstellationFingerprint,
  compareConstellations,
  computeGuidedProgress,
} from "./bench-assist.js";

function assertNoEmDash(text, label) {
  assert.equal(text.includes("\u2014"), false, `${label} must not contain an em dash: ${text}`);
}

/**
 * Render a realistic synthetic brightfield hemocytometer slide under a given lamp spectrum.
 * Includes optional dark eyepiece vignette corners, illumination gradient, live unstained cells,
 * and Trypan Blue dead cells.
 */
function buildSyntheticLampSlide({
  width = 320,
  height = 320,
  bgRgb,
  liveRgb,
  deadRgb,
  vignette = true,
}) {
  const rgba = new Uint8ClampedArray(width * height * 4);

  // Fill glass background with mild center-to-edge illumination falloff and optional dark eyepiece corners.
  for (let y = 0; y < height; y++) {
    const ny = y / height - 0.5;
    for (let x = 0; x < width; x++) {
      const nx = x / width - 0.5;
      const rNorm = Math.hypot(nx, ny);
      let illum = Math.max(0.86, Math.min(1.06, 1.02 - 0.18 * (nx * nx + ny * ny)));
      if (vignette && rNorm > 0.48) {
        illum = 0.03; // Dark eyepiece vignette corners
      }
      const p = (y * width + x) * 4;
      rgba[p] = Math.max(0, Math.min(255, Math.round(bgRgb[0] * illum)));
      rgba[p + 1] = Math.max(0, Math.min(255, Math.round(bgRgb[1] * illum)));
      rgba[p + 2] = Math.max(0, Math.min(255, Math.round(bgRgb[2] * illum)));
      rgba[p + 3] = 255;
    }
  }

  // Deterministic live and dead cell layout well inside the FOV
  const cells = [
    // Live cells (8 cells)
    { id: 1, x: 95, y: 100, radius_px: 8, is_live: true },
    { id: 2, x: 145, y: 95, radius_px: 8, is_live: true },
    { id: 3, x: 205, y: 105, radius_px: 8, is_live: true },
    { id: 4, x: 105, y: 165, radius_px: 8, is_live: true },
    { id: 5, x: 165, y: 160, radius_px: 8, is_live: true },
    { id: 6, x: 225, y: 165, radius_px: 8, is_live: true },
    { id: 7, x: 120, y: 220, radius_px: 8, is_live: true },
    { id: 8, x: 185, y: 220, radius_px: 8, is_live: true },
    // Dead Trypan Blue cells (4 cells)
    { id: 9, x: 135, y: 130, radius_px: 8, is_live: false },
    { id: 10, x: 195, y: 135, radius_px: 8, is_live: false },
    { id: 11, x: 150, y: 195, radius_px: 8, is_live: false },
    { id: 12, x: 215, y: 200, radius_px: 8, is_live: false },
  ];

  // Paint cells with subtle per-cell natural variation
  for (let idx = 0; idx < cells.length; idx++) {
    const c = cells[idx];
    const jitter = ((idx % 3) - 1) * 3;
    const base = c.is_live ? liveRgb : deadRgb;
    const pad = Math.ceil(c.radius_px * 1.4);
    for (let py = Math.max(0, c.y - pad); py <= Math.min(height - 1, c.y + pad); py++) {
      for (let px = Math.max(0, c.x - pad); px <= Math.min(width - 1, c.x + pad); px++) {
        const d = Math.hypot(px - c.x, py - c.y) / c.radius_px;
        if (d > 1.15) continue;
        const p = (py * width + px) * 4;
        if (d <= 0.75) {
          rgba[p] = Math.max(0, Math.min(255, Math.round(base[0] + jitter)));
          rgba[p + 1] = Math.max(0, Math.min(255, Math.round(base[1] + jitter)));
          rgba[p + 2] = Math.max(0, Math.min(255, Math.round(base[2] + jitter)));
        } else {
          // Dark phase rim around cell boundary
          rgba[p] = Math.round(rgba[p] * 0.62);
          rgba[p + 1] = Math.round(rgba[p + 1] * 0.62);
          rgba[p + 2] = Math.round(rgba[p + 2] * 0.62);
        }
      }
    }
  }

  return { rgba, width, height, cells };
}

function createMockStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

/** Deterministic PRNG (Mulberry32) so tests are reproducible. */
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Re-photograph a slide: shifted and tilted crop, dimmed, with an optional round eyepiece vignette. */
function photograph(slide, side, { dx = 0, dy = 0, tilt = 0, exposure = 1, vignette = false } = {}) {
  const { rgba: src, width: w } = slide;
  const out = new Uint8ClampedArray(side * side * 4).fill(255);
  const cos = Math.cos((tilt * Math.PI) / 180);
  const sin = Math.sin((tilt * Math.PI) / 180);
  const mid = side / 2;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const u = w / 2 + dx + cos * (x - mid) + sin * (y - mid);
      const v = w / 2 + dy - sin * (x - mid) + cos * (y - mid);
      const [x0, y0] = [Math.floor(u), Math.floor(v)];
      const [fx, fy] = [u - x0, v - y0];
      const p = (y0 * w + x0) * 4;
      const light = vignette ? 1 / (1 + Math.exp((Math.hypot(x - mid, y - mid) - side * 0.48) / 9)) : 1;
      for (let c = 0; c < 3; c++) {
        const value =
          (src[p + c] * (1 - fx) + src[p + 4 + c] * fx) * (1 - fy) +
          (src[p + w * 4 + c] * (1 - fx) + src[p + w * 4 + 4 + c] * fx) * fy;
        out[(y * side + x) * 4 + c] = value * exposure * light + 4 * (1 - light);
      }
    }
  }
  return out;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

// ---------- Test 1: Spoken concentration & summary formatting ----------

test("formatConcentrationSpeech covers million, thousand, sub-thousand, and zero", () => {
  assert.equal(formatConcentrationSpeech(1420000), "1.42 million per mil");
  assert.equal(formatConcentrationSpeech(1380000), "1.38 million per mil");
  assert.equal(formatConcentrationSpeech(1000000), "1 million per mil");
  assert.equal(formatConcentrationSpeech(1500000), "1.5 million per mil");
  assert.equal(formatConcentrationSpeech(999600), "1 million per mil");
  assert.equal(formatConcentrationSpeech(450000), "450 thousand per mil");
  assert.equal(formatConcentrationSpeech(85000), "85 thousand per mil");
  assert.equal(formatConcentrationSpeech(2500), "2.5 thousand per mil");
  assert.equal(formatConcentrationSpeech(500), "500 per mil");
  assert.equal(formatConcentrationSpeech(0), "zero cells");
  assert.equal(formatConcentrationSpeech(-10), "zero cells");
  assert.equal(formatConcentrationSpeech(Number.NaN), "zero cells");
});

test("formatSpokenSummary formats brightfield, grayscale, pooled, and fluorescence with zero em dashes", () => {
  const bf = formatSpokenSummary({
    sampleName: "HEK P4 02",
    summary: {
      concentration_per_ml: 1420000,
      viability_percent: 94.2,
      included_total: 55,
      viability_available: true,
    },
  });
  assert.equal(bf, "HEK P4 02. 1.42 million per mil, 94 percent viable, 55 cells.");
  assertNoEmDash(bf, "brightfield summary");

  const bfGray = formatSpokenSummary({
    sampleName: "HEK P4 02",
    summary: {
      concentration_per_ml: 1420000,
      viability_percent: 100,
      included_total: 55,
      viability_available: false,
    },
  });
  assert.equal(bfGray, "HEK P4 02. 1.42 million per mil, 55 cells.");
  assertNoEmDash(bfGray, "grayscale summary");

  const bfBlank = formatSpokenSummary({
    sampleName: "Blank control",
    summary: {
      concentration_per_ml: 0,
      viability_percent: 0,
      included_total: 0,
      viability_available: true,
    },
  });
  assert.equal(bfBlank, "Blank control. Zero cells.");
  assertNoEmDash(bfBlank, "blank summary");

  const pooled = formatSpokenSummary({
    sampleName: "HEK P4",
    poolSummary: {
      count: 4,
      mean_concentration_per_ml: 1380000,
      viability_percent: 93.1,
      viability_available: true,
      total_cells: 218,
    },
  });
  assert.equal(pooled, "Square 4 added. Pool mean 1.38 million per mil, 93 percent viable.");
  assertNoEmDash(pooled, "pooled summary");

  const pooledGray = formatSpokenSummary({
    poolSummary: {
      count: 3,
      mean_concentration_per_ml: 450000,
      viability_available: false,
      total_cells: 68,
    },
  });
  assert.equal(pooledGray, "Square 3 added. Pool mean 450 thousand per mil.");
  assertNoEmDash(pooledGray, "pooled grayscale summary");

  const fl = formatSpokenSummary({
    sampleName: "Sample 1",
    summary: {
      included_total: 180,
      fluorescence: {
        total: 180,
        channels: ["GFP", "RFP"],
        by_channel: {
          GFP: { positive: 112, percent: 62.2 },
          RFP: { positive: 63, percent: 35.0 },
        },
      },
    },
  });
  assert.equal(fl, "Sample 1. 180 cells. GFP 62 percent, RFP 35 percent.");
  assertNoEmDash(fl, "fluorescence summary");

  // Em dashes injected into sample names are stripped cleanly.
  const sanitized = formatSpokenSummary({
    sampleName: "HEK\u2014P4_02",
    summary: {
      concentration_per_ml: 85000,
      viability_percent: 88,
      included_total: 12,
      viability_available: true,
    },
  });
  assert.equal(sanitized, "HEK P4 02. 85 thousand per mil, 88 percent viable, 12 cells.");
  assertNoEmDash(sanitized, "sanitized summary");
});

test("formatSpokenSummary maps blocking warning codes cleanly and appends low count on low_severe", () => {
  const guessed = {
    concentration_per_ml: 1420000,
    viability_percent: 94.2,
    included_total: 55,
    viability_available: true,
  };

  // 1) SCALE_ESTIMATED (legacy calibration flag or explicit warning_codes)
  const estWithName = formatSpokenSummary({
    sampleName: "HEK P4 02",
    summary: guessed,
    calibration: { scale_estimated: true },
    quality: { qc_status: "fail" },
  });
  assert.equal(estWithName, "HEK P4 02. Grid not found. Align scale before reading concentration.");
  assert.equal(estWithName.includes("1.42"), false);
  assert.equal(estWithName.includes("million"), false);
  assertNoEmDash(estWithName, "estimated scale summary");

  const estNoName = formatSpokenSummary({
    summary: guessed,
    calibration: { scale_estimated: true },
    quality: { qc_status: "warn" },
  });
  assert.equal(estNoName, "Grid not found. Align scale before reading concentration.");
  assertNoEmDash(estNoName, "estimated scale no name");

  // 2) SCALE_AMBIGUOUS
  const ambig = formatSpokenSummary({
    sampleName: "HEK P4 02",
    summary: guessed,
    warning_codes: ["SCALE_AMBIGUOUS"],
    qc_status: "fail",
  });
  assert.equal(ambig, "HEK P4 02. Scale uncertain. Check grid before reading concentration.");
  assert.equal(ambig.includes("1.42"), false);
  assertNoEmDash(ambig, "ambiguous scale summary");

  // 3) FOCUS_FAIL (explicit warning code OR low focus_score with qc fail)
  const focusFailCode = formatSpokenSummary({
    sampleName: "Blurry slide",
    summary: guessed,
    calibration: { scale_estimated: false },
    quality: { qc_status: "fail" },
    warning_codes: ["FOCUS_FAIL"],
  });
  assert.equal(focusFailCode, "Blurry slide. Image blurry. Refocus and retake.");
  assert.equal(focusFailCode.includes("Grid not found"), false);
  assert.equal(focusFailCode.includes("1.42"), false);
  assertNoEmDash(focusFailCode, "focus fail code summary");

  const focusFailScore = formatSpokenSummary({
    sampleName: "Blurry slide",
    summary: guessed,
    scale_estimated: false,
    focus_score: 4.2,
    qc_status: "fail",
  });
  assert.equal(focusFailScore, "Blurry slide. Image blurry. Refocus and retake.");
  assertNoEmDash(focusFailScore, "focus fail score summary");

  // 4) CROWDING_SATURATED (via warning_codes OR range_status === "saturated")
  const crowdedCode = formatSpokenSummary({
    sampleName: "Dense culture",
    summary: guessed,
    warning_codes: ["CROWDING_SATURATED"],
    qc_status: "warn",
  });
  assert.equal(crowdedCode, "Dense culture. Cells not resolved. Dilute or refocus, then recount.");
  assert.equal(crowdedCode.includes("1.42"), false);
  assertNoEmDash(crowdedCode, "crowding saturated code summary");

  const saturatedRange = formatSpokenSummary({
    summary: { ...guessed, range_status: "saturated" },
    quality: { qc_status: "pass" },
  });
  assert.equal(saturatedRange, "Cells not resolved. Dilute or refocus, then recount.");
  assertNoEmDash(saturatedRange, "saturated range summary");

  // 5) Priority order: SCALE_ESTIMATED > SCALE_AMBIGUOUS > FOCUS_FAIL > CROWDING_SATURATED
  const priority1 = formatSpokenSummary({
    summary: guessed,
    warning_codes: ["CROWDING_SATURATED", "FOCUS_FAIL", "SCALE_AMBIGUOUS", "SCALE_ESTIMATED"],
  });
  assert.equal(priority1, "Grid not found. Align scale before reading concentration.");

  const priority2 = formatSpokenSummary({
    summary: guessed,
    warning_codes: ["CROWDING_SATURATED", "FOCUS_FAIL", "SCALE_AMBIGUOUS"],
  });
  assert.equal(priority2, "Scale uncertain. Check grid before reading concentration.");

  const priority3 = formatSpokenSummary({
    summary: guessed,
    warning_codes: ["CROWDING_SATURATED", "FOCUS_FAIL"],
  });
  assert.equal(priority3, "Image blurry. Refocus and retake.");

  // 6) Generic qc_status === "fail" without scale_estimated must NOT claim "Grid not found"
  const genericFail = formatSpokenSummary({
    sampleName: "Slide A",
    summary: guessed,
    calibration: { scale_estimated: false },
    quality: { qc_status: "fail" },
  });
  assert.equal(genericFail.includes("Grid not found"), false);
  assert.equal(genericFail.includes("1.42"), false);
  assertNoEmDash(genericFail, "generic fail summary");

  // 7) range_status === "low_severe" appends "low count" right after concentration
  const lowSevere = formatSpokenSummary({
    sampleName: "Dilute sample",
    summary: {
      concentration_per_ml: 240000,
      viability_percent: 88.0,
      included_total: 12,
      viability_available: true,
      range_status: "low_severe",
    },
    quality: { qc_status: "pass" },
  });
  assert.equal(lowSevere, "Dilute sample. 240 thousand per mil, low count, 88 percent viable, 12 cells.");
  assertNoEmDash(lowSevere, "low_severe brightfield summary");

  const lowSevereTopLevel = formatSpokenSummary({
    summary: {
      concentration_per_ml: 180000,
      included_total: 9,
      viability_available: false,
    },
    range_status: "low_severe",
  });
  assert.equal(lowSevereTopLevel, "180 thousand per mil, low count, 9 cells.");
  assertNoEmDash(lowSevereTopLevel, "low_severe top-level summary");

  // 8) Normal passing capture remains backward-compatible
  const ok = formatSpokenSummary({
    sampleName: "HEK P4 02",
    summary: guessed,
    calibration: { scale_estimated: false },
    quality: { qc_status: "pass" },
  });
  assert.equal(ok, "HEK P4 02. 1.42 million per mil, 94 percent viable, 55 cells.");
});

test("createSpeechAnnouncer is a safe no-op in Node and cancels stale utterances when active", () => {
  // Safe no-op in Node without globalThis.speechSynthesis
  const nodeAnnouncer = createSpeechAnnouncer();
  assert.equal(nodeAnnouncer.isSupported(), false);
  assert.equal(nodeAnnouncer.rate, 1.08);
  assert.equal(nodeAnnouncer.speak("1.42 million per mil"), false);
  nodeAnnouncer.stop(); // Must not throw

  // Mock speechSynthesis behavior
  const events = [];
  const mockSynth = {
    cancel() {
      events.push({ type: "cancel" });
    },
    speak(utterance) {
      events.push({ type: "speak", text: utterance.text, rate: utterance.rate });
    },
  };
  class MockUtterance {
    constructor(text) {
      this.text = text;
    }
  }

  const announcer = createSpeechAnnouncer({
    speechSynthesis: mockSynth,
    Utterance: MockUtterance,
  });
  assert.equal(announcer.isSupported(), true);
  assert.equal(announcer.rate, 1.08);

  assert.equal(announcer.speak("Count 1"), true);
  assert.equal(announcer.speak("Count 2"), true);
  assert.deepEqual(events, [
    { type: "cancel" },
    { type: "speak", text: "Count 1", rate: 1.08 },
    { type: "cancel" },
    { type: "speak", text: "Count 2", rate: 1.08 },
  ]);

  // Disabling immediately cancels speech and blocks subsequent speak calls
  announcer.enabled = false;
  assert.equal(events[events.length - 1].type, "cancel");
  assert.equal(announcer.speak("Count 3"), false);
  assert.equal(events.length, 5);

  announcer.setEnabled(true);
  announcer.setRate(1.25);
  assert.equal(announcer.speak("Count 4"), true);
  assert.deepEqual(events[events.length - 1], { type: "speak", text: "Count 4", rate: 1.25 });
});

test("unlock() speaks a non-empty utterance synchronously, once, even while disabled", () => {
  assert.equal(createSpeechAnnouncer().unlock(), false, "nothing to unlock without speechSynthesis");

  const spoken = [];
  let fail = true;
  const synth = {
    cancel() {},
    speak(utterance) {
      if (fail) throw new Error("blocked");
      spoken.push(utterance);
    },
  };
  class MockUtterance {
    constructor(text) {
      this.text = text;
    }
  }
  const options = { enabled: false, speechSynthesis: synth, Utterance: MockUtterance };
  const announcer = createSpeechAnnouncer(options);
  assert.equal(announcer.unlocked, false);
  assert.equal(announcer.unlock(), false, "a blocked attempt must not count as unlocked");
  assert.equal(announcer.unlocked, false);

  fail = false;
  assert.equal(announcer.unlock(), true);
  assert.equal(spoken.length, 1, "must speak before unlock() returns");
  assert.equal(spoken[0].text, "Voice on");
  assert.ok(spoken[0].volume > 0 && spoken[0].volume < 1);
  assert.equal(announcer.unlocked, true);
  assert.equal(announcer.lastSpoken, "", "the confirmation is not a count readout");
  assert.equal(announcer.unlock(), true);
  assert.equal(spoken.length, 1, "later taps stay quiet");

  const quiet = createSpeechAnnouncer(options);
  assert.equal(quiet.unlock({ silent: true }), true);
  assert.ok(spoken[1].text.trim().length > 0, "WebKit ignores empty utterances");
  assert.equal(spoken[1].volume, 0);
});

// ---------- Test 2: CIE LAB parity & Warm Halogen vs Cool LED Calibration ----------

test("rgbToLabSample matches cv-core.js rgbToLab exactly", () => {
  const probes = [
    [0.9, 0.83, 0.66],
    [0.76, 0.83, 0.91],
    [0.35, 0.48, 0.68],
    [0.5, 0.5, 0.5],
    [0.02, 0.03, 0.04],
  ];
  for (const [r, g, b] of probes) {
    const ref = rgbToLab(r, g, b);
    const gotFloat = rgbToLabSample(r, g, b);
    const gotByte = rgbToLabSample(r * 255, g * 255, b * 255);
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(gotFloat[k] - ref[k]) < 1e-9, `float mismatch on channel ${k}`);
      assert.ok(Math.abs(gotByte[k] - ref[k]) < 1e-9, `8-bit mismatch on channel ${k}`);
    }
  }
});

test("Warm Yellow Halogen (3200 K) vs Cool LED (6500 K) illuminant & calibration separation", () => {
  // Warm Yellow Halogen (3200 K): bg RGB = [230, 212, 168]
  // Unstained live cell looks warm ivory; Trypan Blue dead cell looks greenish-gray raw ([122, 132, 114])
  // where raw B < R! White balance reveals true negative b*.
  const halogenSlide = buildSyntheticLampSlide({
    bgRgb: [230, 212, 168],
    liveRgb: [222, 205, 163],
    deadRgb: [122, 132, 114],
    vignette: true,
  });

  // Cool LED (6500 K): bg RGB = [195, 212, 232]
  // Unstained live cell looks slightly cool white raw ([186, 203, 224], raw b* ~ -8.0);
  // Trypan Blue dead cell looks crisp dark blue ([72, 102, 152]).
  const coolLedSlide = buildSyntheticLampSlide({
    bgRgb: [195, 212, 232],
    liveRgb: [186, 203, 224],
    deadRgb: [72, 102, 152],
    vignette: true,
  });

  // Neutral white slide sanity check
  const neutralSlide = buildSyntheticLampSlide({
    bgRgb: [214, 215, 212],
    liveRgb: [206, 207, 204],
    deadRgb: [88, 112, 152],
    vignette: false,
  });

  const halIllum = estimateBackgroundIlluminant(halogenSlide.rgba, halogenSlide.width, halogenSlide.height);
  const ledIllum = estimateBackgroundIlluminant(coolLedSlide.rgba, coolLedSlide.width, coolLedSlide.height);
  const neuIllum = estimateBackgroundIlluminant(neutralSlide.rgba, neutralSlide.width, neutralSlide.height);

  assert.equal(halIllum.lampType, "Warm halogen");
  assert.ok(halIllum.blueToRed < 0.88, `Expected Warm halogen blueToRed < 0.88, got ${halIllum.blueToRed}`);
  assert.ok(Math.abs(halIllum.bgRgb[0] - 230) <= 6, `Halogen bgR expected ~230, got ${halIllum.bgRgb[0]}`);
  assert.ok(Math.abs(halIllum.bgRgb[2] - 168) <= 6, `Halogen bgB expected ~168, got ${halIllum.bgRgb[2]}`);

  assert.equal(ledIllum.lampType, "Cool LED");
  assert.ok(ledIllum.blueToRed > 1.06, `Expected Cool LED blueToRed > 1.06, got ${ledIllum.blueToRed}`);
  assert.ok(Math.abs(ledIllum.bgRgb[0] - 195) <= 6, `Cool LED bgR expected ~195, got ${ledIllum.bgRgb[0]}`);
  assert.ok(Math.abs(ledIllum.bgRgb[2] - 232) <= 6, `Cool LED bgB expected ~232, got ${ledIllum.bgRgb[2]}`);

  assert.equal(neuIllum.lampType, "Neutral white");

  // Confirm von Kries gains neutralize each background to neutral gray (a* ~ 0, b* ~ 0)
  for (const illum of [halIllum, ledIllum, neuIllum]) {
    const wbR = (illum.bgRgb[0] * illum.wbGains[0]) / 255;
    const wbG = (illum.bgRgb[1] * illum.wbGains[1]) / 255;
    const wbB = (illum.bgRgb[2] * illum.wbGains[2]) / 255;
    const [, aStar, bStar] = rgbToLabSample(wbR, wbG, wbB);
    assert.ok(Math.abs(aStar) < 0.5, `${illum.lampType} WB background a* should be ~0, got ${aStar}`);
    assert.ok(Math.abs(bStar) < 0.5, `${illum.lampType} WB background b* should be ~0, got ${bStar}`);
  }

  // Calibrate one-tap profiles from a single tapped dead cell (without leaking is_live!)
  const stripLabels = (cells) => cells.map(({ id, x, y, radius_px }) => ({ id, x, y, radius_px }));

  const halTapped = { id: 9, x: 135, y: 130, radius_px: 8 };
  const halProfile = calibrateMicroscopeProfile({
    name: "Olympus CKX41 Halogen",
    rgba: halogenSlide.rgba,
    width: halogenSlide.width,
    height: halogenSlide.height,
    tappedCell: halTapped,
    cells: stripLabels(halogenSlide.cells),
  });

  const ledTapped = { id: 9, x: 135, y: 130, radius_px: 8 };
  const ledProfile = calibrateMicroscopeProfile({
    name: "EVOS Cool LED",
    rgba: coolLedSlide.rgba,
    width: coolLedSlide.width,
    height: coolLedSlide.height,
    tappedCell: ledTapped,
    cells: stripLabels(coolLedSlide.cells),
  });

  assert.equal(halProfile.lamp_type, "Warm halogen");
  assert.equal(ledProfile.lamp_type, "Cool LED");
  assertNoEmDash(halProfile.summary_text, "halogen summary_text");
  assertNoEmDash(ledProfile.summary_text, "cool LED summary_text");

  // Thresholds must obey tightening caps and remain distinctly tailored to each lamp
  assert.equal("wb_gains" in halProfile, false, "profile must not carry unused wb_gains");
  assert.equal("wb_gains" in ledProfile, false, "profile must not carry unused wb_gains");
  assert.ok(halProfile.blue_lab_b_threshold >= -6.5 && halProfile.blue_lab_b_threshold <= -2.5);
  assert.ok(ledProfile.blue_lab_b_threshold >= -6.5 && ledProfile.blue_lab_b_threshold <= -2.5);
  assert.ok(halProfile.blue_excess_threshold >= 0.015 && halProfile.blue_excess_threshold <= 0.06);
  assert.ok(ledProfile.blue_excess_threshold >= 0.015 && ledProfile.blue_excess_threshold <= 0.06);
  assert.ok(
    ledProfile.blue_lab_b_threshold < halProfile.blue_lab_b_threshold &&
      Math.abs(halProfile.blue_lab_b_threshold - ledProfile.blue_lab_b_threshold) > 1.0,
    `Expected distinct thresholds between lamps, got halogen=${halProfile.blue_lab_b_threshold} vs led=${ledProfile.blue_lab_b_threshold}`
  );

  // Verify 100% live vs dead separation on BOTH slides using each calibrated profile!
  const verifySeparation = (slide, profile, illum) => {
    for (const c of slide.cells) {
      const m = sampleWhiteBalancedCellCore(slide.rgba, slide.width, slide.height, c, illum.wbGains);
      const predDead =
        m.lab_b <= profile.blue_lab_b_threshold &&
        m.blue_excess >= profile.blue_excess_threshold;
      const expectedDead = !c.is_live;
      assert.equal(
        predDead,
        expectedDead,
        `${profile.lamp_type} misclassified cell ${c.id}: lab_b=${m.lab_b.toFixed(2)} (thresh ${profile.blue_lab_b_threshold}), excess=${m.blue_excess.toFixed(3)} (thresh ${profile.blue_excess_threshold})`
      );
    }
  };

  verifySeparation(halogenSlide, halProfile, halIllum);
  verifySeparation(coolLedSlide, ledProfile, ledIllum);

  // Confirm clean JSON serializability
  const roundTripped = JSON.parse(JSON.stringify(halProfile));
  assert.deepEqual(roundTripped, halProfile);

  console.log(
    `  Halogen: bg=${JSON.stringify(halProfile.bg_rgb)}, dead_b=${halProfile.dead_lab_b}, live_b=${halProfile.live_lab_b}, thresh_b=${halProfile.blue_lab_b_threshold}, thresh_excess=${halProfile.blue_excess_threshold}`
  );
  console.log(
    `  Cool LED: bg=${JSON.stringify(ledProfile.bg_rgb)}, dead_b=${ledProfile.dead_lab_b}, live_b=${ledProfile.live_lab_b}, thresh_b=${ledProfile.blue_lab_b_threshold}, thresh_excess=${ledProfile.blue_excess_threshold}`
  );
});

test("calibration rejects blank glass, grid lines, live cells, and pale taps; saving a rejection throws", () => {
  const size = 200;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let i = 0; i < size * size; i++) {
    const x = i % size;
    const y = Math.floor(i / size);
    const onLine = Math.abs(x - 40) <= 2;
    const inLive = Math.hypot(x - 100, y - 60) <= 8;
    const inPale = Math.hypot(x - 100, y - 140) <= 8;
    const color = onLine ? [130, 131, 128] : inLive ? [236, 238, 235] : inPale ? [180, 183, 183] : [210, 211, 208];
    rgba.set(color, i * 4);
  }
  const image = { rgba, width: size, height: size };
  const taps = {
    "blank glass": { x: 160, y: 100, radius_px: 7 },
    "grid line": { x: 40, y: 100, radius_px: 4 },
    "live cell": { x: 100, y: 60, radius_px: 8 },
    "gray speck": { x: 100, y: 140, radius_px: 8 },
    "live cell measured by cv-core": { x: 100, y: 60, radius_px: 8, lab_l: 90, lab_a: 0, lab_b: -3.1, core_contrast: 0.12 },
    "hand-added marker on glass": { x: 160, y: 100, radius_px: 7, lab_l: 50, lab_a: 0, lab_b: 0, core_contrast: 0, is_manual: true },
  };
  for (const [name, tappedCell] of Object.entries(taps)) {
    const result = calibrateMicroscopeProfile({ ...image, tappedCell, cells: [] });
    assert.deepEqual(
      result, { valid: false, warning: "Tap a blue-stained dead cell (no blue cell found at tap)." }, name
    );
    const storage = createMockStorage();
    assert.throws(() => saveMicroscopeProfile(result, storage), /no blue cell found/);
    assert.deepEqual(loadMicroscopeProfiles(storage), []);
  }

  // Blue, but not separable from the live cells around it
  const haze = [1, 2, 3, 4].map((id) => ({ id, x: id * 30, y: 20, radius_px: 6, lab_b: -4.2, blue_excess: 0.04, core_contrast: 0.1 }));
  const unseparated = calibrateMicroscopeProfile({
    tappedCell: { x: 0, y: 0, radius_px: 6, lab_b: -5, blue_excess: 0.045, core_contrast: -0.2 }, cells: haze,
  });
  assert.equal(unseparated.valid, false);

  // Too pale for the allowed threshold range: a saved profile would reject its own cell.
  const pale = calibrateMicroscopeProfile({
    tappedCell: { x: 0, y: 0, radius_px: 6, lab_b: -2.3, blue_excess: 0.03, core_contrast: -0.1 }, cells: [],
  });
  assert.equal(pale.valid, false);
  assertNoEmDash(pale.warning, "pale warning");
});

test("calibration uses cv-core's 0.80 flat-field color space for lab_b, flatRGB, and pixels", () => {
  const flat = [0.42, 0.55, 0.78]; // relative to the background
  const [labL, labA, labB] = rgbToLab(...flat.map((v) => v * 0.8));
  const at = { x: 60, y: 60, radius_px: 8 };
  const size = 120;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let i = 0; i < size * size; i++) {
    const inside = Math.hypot((i % size) - 60, Math.floor(i / size) - 60) <= 9;
    [230, 212, 168].forEach((bg, c) => { rgba[i * 4 + c] = inside ? bg * flat[c] : bg; });
  }
  const profiles = {
    "cv-core cell": calibrateMicroscopeProfile({
      tappedCell: { ...at, lab_l: labL, lab_a: labA, lab_b: labB, core_contrast: -0.4, is_live: true },
    }),
    "tappedCell.flatRGB": calibrateMicroscopeProfile({ tappedCell: { ...at, flatRGB: flat } }),
    "flatRGB argument": calibrateMicroscopeProfile({ tappedCell: at, flatRGB: flat }),
    "halogen pixels": calibrateMicroscopeProfile({ tappedCell: at, rgba, width: size, height: size }),
  };
  for (const [name, p] of Object.entries(profiles)) {
    assert.equal(p.valid, true, name);
    assert.ok(Math.abs(p.dead_lab_b - labB) < 0.35, `${name}: dead b* ${p.dead_lab_b}, cv-core measures ${labB.toFixed(2)}`);
    assert.ok(Math.abs(p.blue_excess_threshold - profiles["cv-core cell"].blue_excess_threshold) < 0.006, name);
  }
});

test("calibrated thresholds keep pale dead cells when cv-core.js re-counts the slide", () => {
  const slide = generateSyntheticSlide({
    width: 640, height: 640, grid_mode: "single_square_1mm", numLive: 24, numDead: 24, vignette: false, seed: 505,
  });
  const w = slide.width;
  const deadCells = slide.ground_truth.filter((c) => !c.is_live);
  const lamp = [1.08, 1, 0.78]; // warm halogen
  const rgba = Uint8ClampedArray.from(slide.rgba);
  // Fade every third dead cell to under half of its stain.
  for (const c of deadCells.filter((_, k) => k % 3 === 2)) {
    const r = Math.ceil(c.radius_px * 1.7);
    for (let y = Math.round(c.y) - r; y <= c.y + r; y++) {
      for (let x = Math.round(c.x) - r; x <= c.x + r; x++) {
        if (Math.hypot(x - c.x, y - c.y) > r) continue;
        const p = (y * w + x) * 4;
        for (let k = 0; k < 3; k++) rgba[p + k] = rgba[p + k] * 0.42 + 208 * 0.58;
      }
    }
  }
  for (let p = 0; p < rgba.length; p += 4) for (let k = 0; k < 3; k++) rgba[p + k] *= lamp[k];

  const analyze = (params) => analyzeRGBA(rgba, w, w, params, false);
  const at = (analysis, c) => analysis.cells.find((d) => Math.hypot(d.x - c.x, d.y - c.y) < c.radius_px);
  const first = analyze({});
  const darkest = deadCells.map((c) => at(first, c)).filter(Boolean).sort((a, b) => a.lab_b - b.lab_b)[0];
  const profile = calibrateMicroscopeProfile({ rgba, width: w, height: w, tappedCell: darkest, cells: first.cells });
  assert.equal(profile.valid, true);
  assert.ok(darkest.lab_b < -20, `Setup: expected a very dark tap, got b* ${darkest.lab_b}`);
  assert.ok(profile.blue_lab_b_threshold >= -6.5 && profile.blue_lab_b_threshold <= -2.5);
  assert.ok(profile.blue_excess_threshold >= 0.015 && profile.blue_excess_threshold <= 0.06);

  const again = analyze({
    blue_lab_b_threshold: profile.blue_lab_b_threshold, blue_excess_threshold: profile.blue_excess_threshold,
  });
  const called = (analysis, isLive) => slide.ground_truth
    .filter((c) => c.is_live === isLive && at(analysis, c)?.is_live === false).length;
  assert.ok(called(again, false) >= called(first, false) - 1,
    `dead cells found fell from ${called(first, false)} to ${called(again, false)} of ${deadCells.length}`);
  assert.ok(called(again, false) >= 0.9 * deadCells.length);
  assert.equal(called(again, true), 0, "no live cell may be called dead");
  console.log(`  tap b* ${darkest.lab_b} gives threshold ${profile.blue_lab_b_threshold}; ${called(again, false)}/${deadCells.length} dead found`);
});

test("single-tap dark dead cell calibration caps tightening to preserve moderate dead-cell recall", () => {
  const liveCluster = [1, 2, 3, 4, 5].map((id) => ({
    id, x: id * 40, y: 80, radius_px: 8, lab_b: -0.2, blue_excess: 0.005, core_contrast: 0.14,
  }));
  const veryDarkTap = {
    id: 99, x: 160, y: 160, radius_px: 8, lab_b: -28.0, blue_excess: 0.25, core_contrast: -0.62,
  };
  const profile = calibrateMicroscopeProfile({
    name: "Dark tap cap check",
    tappedCell: veryDarkTap,
    cells: liveCluster,
  });
  assert.equal(profile.valid, true);
  assert.equal("wb_gains" in profile, false);
  assert.ok(
    profile.blue_lab_b_threshold >= -6.5,
    `Expected blue_lab_b_threshold >= -6.5, got ${profile.blue_lab_b_threshold}`
  );
  assert.ok(
    profile.blue_excess_threshold <= 0.06,
    `Expected blue_excess_threshold <= 0.06, got ${profile.blue_excess_threshold}`
  );

  // Moderate dead cells on subsequent slides must still be recalled
  const moderateDead = { lab_b: -8.5, blue_excess: 0.08 };
  assert.equal(
    moderateDead.lab_b <= profile.blue_lab_b_threshold &&
      moderateDead.blue_excess >= profile.blue_excess_threshold,
    true,
    "Moderate dead cell must still classify as dead after a very dark calibration tap"
  );
  // Live cells must still stay live
  const typicalLive = { lab_b: -1.0, blue_excess: 0.01 };
  assert.equal(
    typicalLive.lab_b <= profile.blue_lab_b_threshold &&
      typicalLive.blue_excess >= profile.blue_excess_threshold,
    false,
    "Typical live cell must remain live"
  );
});

// ---------- Test 3: Profile Storage CRUD Round-Trip ----------

test("load/save/deleteMicroscopeProfile CRUD round-trip with mock storage", () => {
  const storage = createMockStorage();

  // Empty initially
  assert.deepEqual(loadMicroscopeProfiles(storage), []);

  // Save two profiles
  const p1 = {
    id: "prof_halogen",
    name: "TC Hood 1 Halogen",
    created_at: "2026-12-22T10:00:00.000Z",
    lamp_type: "Warm halogen",
    bg_rgb: [230, 212, 168],
    dead_lab_b: -7.5,
    live_lab_b: 0.1,
    blue_lab_b_threshold: -4.08,
    blue_excess_threshold: 0.055,
    summary_text: "Warm halogen calibrated. Dead b* -7.5, live b* 0.1, threshold -4.08.",
  };
  const p2 = {
    id: "prof_led",
    name: "Bench 2 Cool LED",
    created_at: "2026-12-22T10:05:00.000Z",
    lamp_type: "Cool LED",
    bg_rgb: [195, 212, 232],
    dead_lab_b: -24.1,
    live_lab_b: -0.3,
    blue_lab_b_threshold: -6.5,
    blue_excess_threshold: 0.06,
    summary_text: "Cool LED calibrated. Dead b* -24.1, live b* -0.3, threshold -6.5.",
  };

  saveMicroscopeProfile(p1, storage);
  saveMicroscopeProfile(p2, storage);

  const loaded = loadMicroscopeProfiles(storage);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].id, "prof_led");
  assert.equal(loaded[1].id, "prof_halogen");

  // Upsert existing profile by ID
  const p1Updated = { ...p1, name: "TC Hood 1 Halogen (10x)", blue_lab_b_threshold: -3.85 };
  saveMicroscopeProfile(p1Updated, storage);
  const afterUpdate = loadMicroscopeProfiles(storage);
  assert.equal(afterUpdate.length, 2);
  const found = afterUpdate.find((p) => p.id === "prof_halogen");
  assert.equal(found.name, "TC Hood 1 Halogen (10x)");
  assert.equal(found.blue_lab_b_threshold, -3.85);

  // Delete one profile
  const afterDelete = deleteMicroscopeProfile("prof_led", storage);
  assert.equal(afterDelete.length, 1);
  assert.equal(afterDelete[0].id, "prof_halogen");
  assert.equal(loadMicroscopeProfiles(storage).length, 1);

  // Corrupted JSON resilience
  storage.setItem(MICROSCOPE_PROFILES_STORAGE_KEY, "{not-valid-json");
  assert.deepEqual(loadMicroscopeProfiles(storage), []);

  // Missing storage resilience (Node without localStorage)
  assert.deepEqual(loadMicroscopeProfiles(null), []);
});

// ---------- Test 4: Duplicate Square Detector ----------

const PX_PER_UM = 0.6;
const randomSquare = (n, random) => Array.from({ length: n }, () => ({
  x: 80 + random() * 600, y: 80 + random() * 600, core_contrast: 0.1 + random() * 0.3,
}));
// Fingerprints go through JSON because the pool is kept in sessionStorage.
const fingerprint = (cells, pxPerUm = PX_PER_UM) =>
  JSON.parse(JSON.stringify(computeConstellationFingerprint(cells, { px_per_micron: pxPerUm })));

test("compareConstellations: 0 false positives over 20 distinct squares at every density", () => {
  const random = makeRng(41);
  for (const n of [0, 5, 8, 20, 55, 150]) {
    const squares = Array.from({ length: 20 }, () => fingerprint(randomSquare(n, random)));
    let highest = 0;
    for (let i = 0; i < squares.length; i++) {
      for (let j = 0; j < i; j++) {
        const r = compareConstellations(squares[i], squares[j]);
        highest = Math.max(highest, r.score);
        assert.equal(r.isDuplicate, false, `${n} cells: squares ${i} and ${j} matched ${JSON.stringify(r)}`);
      }
    }
    console.log(`  ${n} cells: 0 of 190 pairs flagged, best chance match ${Math.round(highest * 100)}%`);
  }
});

test("compareConstellations: finds re-photographed squares despite shift, tilt, zoom, and 15% changed cells", () => {
  const random = makeRng(42);
  const spread = (limit) => (random() * 2 - 1) * limit;
  const retake = (cells, { shift = 0, tilt = 0, changed = 0, zoom = 1 }) => {
    const angle = (tilt * Math.PI) / 180;
    const [dx, dy] = [spread(shift), spread(shift)];
    const lost = Math.round(cells.length * changed);
    const kept = cells.map((c) => ({ c, order: random() })).sort((a, b) => a.order - b.order).slice(lost);
    return [
      ...kept.map(({ c }) => ({
        x: 380 + zoom * (Math.cos(angle) * (c.x - 380) - Math.sin(angle) * (c.y - 380)) + dx + spread(1),
        y: 380 + zoom * (Math.sin(angle) * (c.x - 380) + Math.cos(angle) * (c.y - 380)) + dy + spread(1),
        core_contrast: c.core_contrast * (1 + spread(0.4)),
      })),
      ...randomSquare(lost, random),
    ];
  };
  const conditions = {
    "15 px shift": { shift: 15 },
    "2 degree tilt": { tilt: 2 },
    "15% missing and 15% extra": { changed: 0.15 },
    "all of these": { shift: 15, tilt: -2, changed: 0.15 },
    "all, with a 1.5% scale error": { shift: 15, tilt: 2, changed: 0.15, zoom: 1.015 },
  };
  for (const [name, change] of Object.entries(conditions)) {
    let found = 0;
    let total = 0;
    for (const n of [5, 20, 55, 150]) {
      for (let k = 0; k < 20; k++) {
        const cells = randomSquare(n, random);
        const r = compareConstellations(fingerprint(cells), fingerprint(retake(cells, change)));
        total++;
        if (r.isDuplicate) found++;
      }
    }
    assert.ok(found >= 0.95 * total, `${name}: found ${found} of ${total}`);
    console.log(`  ${name}: ${found}/${total} found`);
  }

  // The same square at another zoom level is still the same square.
  const cells = randomSquare(30, random);
  const zoomed = cells.map((c) => ({ ...c, x: c.x * 2, y: c.y * 2 }));
  assert.equal(compareConstellations(fingerprint(cells), fingerprint(zoomed, PX_PER_UM * 2)).isDuplicate, true);
});

test("compareConstellations: too few cells and bad input never count as duplicates", () => {
  const cells = randomSquare(4, makeRng(3));
  const four = fingerprint(cells);
  assert.equal(compareConstellations(four, four).isDuplicate, false);
  const five = fingerprint([...cells, { x: 300, y: 300, core_contrast: 0.2 }]);
  assert.equal(compareConstellations(four, five).isDuplicate, false);
  assert.equal(compareConstellations(five, five).isDuplicate, true);
  assert.equal(compareConstellations(null, undefined).isDuplicate, false);
  assert.deepEqual(computeConstellationFingerprint(null, null).points, []);
  // Cells stacked on one spot, or on one line, must not break the fit.
  const stacked = fingerprint(Array.from({ length: 6 }, () => ({ x: 10, y: 10 })));
  assert.equal(typeof compareConstellations(stacked, stacked).isDuplicate, "boolean");
});

test("duplicate detection end to end: analyzed photos sharing one grid position, with and without vignette", () => {
  const SIDE = 640;
  for (const vignette of [false, true]) {
    // A phone mounted slightly askew tilts every photo the same way.
    const tilt = vignette ? 2 : 0;
    for (const n of [0, 20, 55]) {
      const slides = [1, 2, 3, 4].map((seed) => generateSyntheticSlide({
        width: 700, height: 700, grid_mode: "single_square_1mm",
        numLive: Math.round(n * 0.8), numDead: n - Math.round(n * 0.8), debris: 4, vignette: false, seed: 1000 * n + seed,
      }));
      const shoot = (slide, options) => {
        const { cells, calibration } = analyzeRGBA(photograph(slide, SIDE, { vignette, ...options }), SIDE, SIDE, {}, false);
        return computeConstellationFingerprint(cells, calibration);
      };
      const photos = slides.map((s) => shoot(s, { tilt }));
      for (let i = 0; i < photos.length; i++) {
        for (let j = 0; j < i; j++) {
          const r = compareConstellations(photos[i], photos[j]);
          assert.equal(r.isDuplicate, false, `vignette ${vignette}, ${n} cells: ${JSON.stringify(r)}`);
        }
      }
      if (n === 0) continue;
      const retakes = [{ dx: 15, dy: -15, tilt }, { dx: -9, dy: 6, tilt: 2 - tilt, exposure: 0.7 }];
      retakes.forEach((options, k) => {
        const r = compareConstellations(photos[k], shoot(slides[k], options));
        assert.equal(r.isDuplicate, true, `vignette ${vignette}, ${n} cells, retake ${k}: ${JSON.stringify(r)}`);
      });
    }
  }
});

test("computeGuidedProgress excludes duplicates, computes CV and extra squares, and formats bench prompts", () => {
  // Empty / missing input
  const empty = computeGuidedProgress([]);
  assert.equal(empty.uniqueSquares, 0);
  assert.equal(empty.uniqueCells, 0);
  assert.equal(empty.currentCvPct, null);
  assert.equal(empty.extraSquaresFor10PctCv, 4);
  assert.equal(empty.isReady, false);
  assertNoEmDash(empty.prompt, "empty guided prompt");

  // 2 unique squares (62 cells) + 2 duplicates (one via isDuplicate, one via duplicate_of)
  const partial = computeGuidedProgress([
    { id: "sq1", included_total: 30 },
    { id: "sq1_dup", included_total: 30, isDuplicate: true },
    { id: "sq2", summary: { included_total: 32 } },
    { id: "sq2_dup", summary: { included_total: 32 }, duplicate_of: "sq2" },
  ]);
  assert.equal(partial.totalEntries, 4);
  assert.equal(partial.duplicateEntries, 2);
  assert.equal(partial.uniqueSquares, 2);
  assert.equal(partial.uniqueCells, 62);
  assert.equal(partial.currentCvPct, 12.7);
  // ceil((100 - 62) / max(1, 62 / 2)) = ceil(38 / 31) = 2
  assert.equal(partial.extraSquaresFor10PctCv, 2);
  assert.equal(partial.isReady, false);
  assert.equal(
    partial.prompt,
    "Square 2 of 4 \u00b7 62 cells \u00b7 +/-13% counting error -> move to next corner"
  );
  assertNoEmDash(partial.prompt, "partial guided prompt");

  // 4 unique squares with 184 cells -> Ready
  const ready = computeGuidedProgress([
    { included_total: 46 },
    { included_total: 48 },
    { included_total: 44 },
    { included_total: 46 },
    { included_total: 46, isDuplicate: true },
  ]);
  assert.equal(ready.uniqueSquares, 4);
  assert.equal(ready.uniqueCells, 184);
  assert.equal(ready.extraSquaresFor10PctCv, 0);
  assert.equal(ready.isReady, true);
  assert.equal(ready.prompt, "Ready \u00b7 4 squares \u00b7 184 cells");
  assertNoEmDash(ready.prompt, "ready guided prompt");

  // 4 unique squares but low cell count (48 cells) -> recommends extra squares for +/-10% CV
  const lowAfter4 = computeGuidedProgress([
    { included_total: 12 },
    { included_total: 10 },
    { included_total: 14 },
    { included_total: 12 },
  ]);
  assert.equal(lowAfter4.uniqueSquares, 4);
  assert.equal(lowAfter4.uniqueCells, 48);
  assert.equal(lowAfter4.isReady, false);
  // ceil((100 - 48) / max(1, 48 / 4)) = ceil(52 / 12) = 5
  assert.equal(lowAfter4.extraSquaresFor10PctCv, 5);
  assert.ok(lowAfter4.prompt.includes("count 5 more squares"));
  assertNoEmDash(lowAfter4.prompt, "lowAfter4 guided prompt");
});

console.log(`\nAll ${passed} bench-assist tests passed.`);

import assert from "node:assert/strict";
import { rgbToLab } from "./cv-core.js";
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

  // Thresholds must be within safe clamps and distinctly tailored to each lamp
  assert.ok(halProfile.blue_lab_b_threshold >= -18.0 && halProfile.blue_lab_b_threshold <= -1.0);
  assert.ok(ledProfile.blue_lab_b_threshold >= -18.0 && ledProfile.blue_lab_b_threshold <= -1.0);
  assert.ok(halProfile.blue_excess_threshold >= 0.01 && halProfile.blue_excess_threshold <= 0.25);
  assert.ok(ledProfile.blue_excess_threshold >= 0.01 && ledProfile.blue_excess_threshold <= 0.25);
  assert.ok(
    Math.abs(halProfile.blue_lab_b_threshold - ledProfile.blue_lab_b_threshold) > 4.0,
    `Expected distinct thresholds between lamps, got halogen=${halProfile.blue_lab_b_threshold} vs led=${ledProfile.blue_lab_b_threshold}`
  );

  // Verify 100% live vs dead separation on BOTH slides using each calibrated profile!
  const verifySeparation = (slide, profile) => {
    for (const c of slide.cells) {
      const m = sampleWhiteBalancedCellCore(slide.rgba, slide.width, slide.height, c, profile.wb_gains);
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

  verifySeparation(halogenSlide, halProfile);
  verifySeparation(coolLedSlide, ledProfile);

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
    wb_gains: [0.9246, 1.0031, 1.2658],
    dead_lab_b: -7.5,
    live_lab_b: 0.1,
    blue_lab_b_threshold: -4.08,
    blue_excess_threshold: 0.062,
    summary_text: "Warm halogen calibrated. Dead b* -7.5, live b* 0.1, threshold -4.08.",
  };
  const p2 = {
    id: "prof_led",
    name: "Bench 2 Cool LED",
    created_at: "2026-12-22T10:05:00.000Z",
    lamp_type: "Cool LED",
    bg_rgb: [195, 212, 232],
    wb_gains: [1.0761, 0.9898, 0.9044],
    dead_lab_b: -24.1,
    live_lab_b: -0.3,
    blue_lab_b_threshold: -13.39,
    blue_excess_threshold: 0.195,
    summary_text: "Cool LED calibrated. Dead b* -24.1, live b* -0.3, threshold -13.39.",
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

console.log(`\nAll ${passed} bench-assist tests passed.`);

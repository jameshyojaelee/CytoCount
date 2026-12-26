/**
 * Unit, biological-scenario, reversibility, and JS-Python parity tests for
 * `web/engine/fl-compensation.js`, plus tests for `fluorescence.js` and `tiff-decoder.js`.
 *
 * Run with:
 *   node --check web/engine/fl-compensation.js && node web/engine/test_fl_compensation.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  applySpilloverCompensation,
  buildSpilloverMatrix,
  calibrateFromControl,
  estimateSpilloverFromSingleStain,
  linearQuantile,
  medianMad,
  restoreRawIntensities,
} from "./fl-compensation.js";
import { analyzeRGBA, defaultParams } from "./cv-core.js";
import {
  analyzeFluorescenceChannels,
  gateCells,
  interpolationGain,
  measureCells,
  refreshFluorescence,
  runFluorescenceJob,
  runFluorescenceTask,
} from "./fluorescence.js";
import { decodeTIFF, isTIFF } from "./tiff-decoder.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

// ---------- Deterministic PRNG (Mulberry32 + Box-Muller) ----------

function makeRng(seed) {
  let a = seed >>> 0;
  const rand = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = (mean = 0, sd = 1) => {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    return mean + sd * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  return { rand, normal };
}

function approxEqual(actual, expected, tol = 1e-10, label = "value") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} (+/- ${tol}), got ${actual} (diff=${Math.abs(actual - expected)})`
  );
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log("Running JS tests for fl-compensation.js, fluorescence.js, and tiff-decoder.js ...");

// ---------- 1. Primitives & Edge Cases ----------

test("linearQuantile and medianMad match exact analytical values", () => {
  const arr = [10, 2, 8, 4, 6];
  approxEqual(linearQuantile(arr, 0.0), 2.0, 1e-12);
  approxEqual(linearQuantile(arr, 0.25), 4.0, 1e-12);
  approxEqual(linearQuantile(arr, 0.5), 6.0, 1e-12);
  approxEqual(linearQuantile(arr, 0.75), 8.0, 1e-12);
  approxEqual(linearQuantile(arr, 1.0), 10.0, 1e-12);
  approxEqual(linearQuantile(arr, 0.995), 9.96, 1e-12);

  const { median, mad } = medianMad(arr);
  approxEqual(median, 6.0, 1e-12);
  approxEqual(mad, 1.4826 * 2.0, 1e-12);
});

test("WT control gating locks FP <= 1% on WT and achieves > 98% recall on transduced positives", () => {
  const rng = makeRng(20260401);

  // 400 unstained WT cells: zero-centered background-subtracted autofluorescence noise
  const wtCells = [];
  for (let i = 0; i < 400; i++) {
    wtCells.push({
      id: i,
      is_included: true,
      fl: {
        GFP: rng.normal(0.5, 1.6),
        RFP: rng.normal(0.3, 1.4),
      },
    });
  }
  // Add bright excluded debris that must NOT corrupt calibration
  wtCells.push({ id: 9991, is_included: false, fl: { GFP: 240.0, RFP: 220.0 } });
  wtCells.push({ id: 9992, is_included: false, fl: { GFP: 195.0, RFP: 185.0 } });

  const cal = calibrateFromControl(wtCells, ["GFP", "RFP"], {
    quantile: 0.995,
    min_sigma_floor: 3.0,
    noise_sigmas: { GFP: 1.5, RFP: 1.3 },
    control_name: "HEK293T WT Unstained",
  });

  assert.equal(cal.n_cells, 400);
  assert.equal(cal.quantile, 0.995);
  assert.equal(cal.control_name, "HEK293T WT Unstained");
  assert.ok(cal.channels.GFP.control_fp_percent <= 1.0, `GFP WT FP% too high: ${cal.channels.GFP.control_fp_percent}`);
  assert.ok(cal.channels.RFP.control_fp_percent <= 1.0, `RFP WT FP% too high: ${cal.channels.RFP.control_fp_percent}`);
  assert.ok(cal.control_fp_percent <= 1.0, `Overall WT FP% too high: ${cal.control_fp_percent}`);

  // Confirm gateCells agrees identically with calibrateFromControl FP%
  const wtGate = gateCells(wtCells, cal.thresholds);
  approxEqual(wtGate.channels.GFP.percent, Math.round(cal.channels.GFP.control_fp_percent * 100) / 100, 0.01);
  approxEqual(wtGate.channels.RFP.percent, Math.round(cal.channels.RFP.control_fp_percent * 100) / 100, 0.01);

  // Transduced sample: 300 true GFP+ cells (log-normal brightness) + 300 negative cells
  const transduced = [];
  for (let i = 0; i < 300; i++) {
    const gfpTrue = 55.0 * Math.exp(0.35 * rng.normal(0, 1));
    transduced.push({
      id: i,
      is_included: true,
      truth_gfp: true,
      fl: { GFP: gfpTrue + rng.normal(0.5, 1.6), RFP: rng.normal(0.3, 1.4) },
    });
  }
  for (let i = 300; i < 600; i++) {
    transduced.push({
      id: i,
      is_included: true,
      truth_gfp: false,
      fl: { GFP: rng.normal(0.5, 1.6), RFP: rng.normal(0.3, 1.4) },
    });
  }

  let tp = 0;
  let fp = 0;
  for (const c of transduced) {
    const calledPos = c.fl.GFP >= cal.thresholds.GFP;
    if (c.truth_gfp && calledPos) tp++;
    if (!c.truth_gfp && calledPos) fp++;
  }
  const recall = tp / 300;
  const negFpRate = fp / 300;
  assert.ok(recall > 0.98, `Expected recall > 98%, got ${(recall * 100).toFixed(2)}%`);
  assert.ok(negFpRate <= 0.02, `Expected negative FP <= 2%, got ${(negFpRate * 100).toFixed(2)}%`);
});

test("Small-N controls keep a floor and zero-cell controls lock no gate", () => {
  const zeroControl = [
    { id: 1, is_included: true, fl: { GFP: 0.0, RFP: 0.0 } },
    { id: 2, is_included: true, fl: { GFP: 0.0, RFP: 0.0 } },
    { id: 3, is_included: true, fl: { GFP: 0.0, RFP: 0.0 } },
  ];
  const calSmall = calibrateFromControl(zeroControl, ["GFP", "RFP"], {
    quantile: 0.995,
    min_sigma_floor: 3.0,
    noise_sigmas: { GFP: 0.0, RFP: 1.2 },
  });
  // GFP uses absolute floor 0.25 -> 3.0 * 0.25 = 0.75; RFP uses noise_sigma 1.2 -> 3.0 * 1.2 = 3.6
  approxEqual(calSmall.thresholds.GFP, 0.75, 1e-12);
  approxEqual(calSmall.thresholds.RFP, 3.6, 1e-12);
  assert.equal(calSmall.channels.GFP.control_fp_percent, 0.0);
  assert.ok(calSmall.warnings.length >= 1);

  const calEmpty = calibrateFromControl([], ["GFP"], { min_sigma_floor: 3.0 });
  assert.equal(calEmpty.n_cells, 0);
  assert.equal(calSmall.valid, true);
  for (const empty of [calEmpty, calibrateFromControl([{ is_included: false, fl: { GFP: 9 } }], ["GFP"])]) {
    assert.equal(empty.valid, false);
    assert.deepEqual(empty.thresholds, {}, "an empty control must not lock a gate");
    assert.match(empty.warnings[0], /no gate was locked/);
  }
});

test("Bright debris in the control is trimmed, but a labeled population is not", () => {
  const rng = makeRng(77);
  const control = (n, nBright) => [
    ...Array.from({ length: n - nBright }, () => ({ fl: { GFP: rng.normal(0.5, 1.6) } })),
    ...Array.from({ length: nBright }, () => ({ fl: { GFP: 240 } })),
  ];
  const trimmed = calibrateFromControl(control(300, 6), ["GFP"], { white_level: 4095, bit_depth: 16 });
  assert.ok(trimmed.thresholds.GFP > 4 && trimmed.thresholds.GFP < 8, `gate ${trimmed.thresholds.GFP}`);
  assert.equal(trimmed.channels.GFP.n_outliers, 6);
  assert.ok(trimmed.channels.GFP.control_fp_percent >= 2, "trimmed cells still count as false positives");
  assert.ok(trimmed.warnings.some((w) => /left 6 of 300/.test(w)));
  assert.deepEqual([trimmed.white_level, trimmed.bit_depth], [4095, 16]);

  const population = calibrateFromControl(control(300, 15), ["GFP"]); // exactly 5%
  assert.equal(population.channels.GFP.n_outliers, 0);
  assert.equal(population.thresholds.GFP, 240);
  assert.ok(population.warnings.some((w) => /may contain labeled cells/.test(w)));

  const clean = calibrateFromControl(control(300, 0), ["GFP"]);
  assert.deepEqual([clean.warnings, clean.channels.GFP.n_outliers, clean.white_level], [[], 0, null]);
});

// ---------- 2. 15% GFP->RFP Bleed-Through Scenario ----------

test("15% GFP->RFP bleed-through fake Double+ (>=40%) drops to < 1% after estimation + compensation", () => {
  const rng = makeRng(20260402);
  const TRUE_BLEED = 0.15;

  // Step 1: WT negative control (400 cells) to lock thresholds
  const wtCells = [];
  for (let i = 0; i < 400; i++) {
    wtCells.push({
      id: i,
      is_included: true,
      fl: { GFP: rng.normal(0.4, 1.5), RFP: rng.normal(0.2, 1.3) },
    });
  }
  const cal = calibrateFromControl(wtCells, ["GFP", "RFP"], { quantile: 0.995 });
  assert.ok(cal.channels.GFP.control_fp_percent <= 1.0);
  assert.ok(cal.channels.RFP.control_fp_percent <= 1.0);

  // Step 2: Single-stained GFP-only control (200 GFP+ bright + 150 unstained internal negatives)
  const singleStain = [];
  for (let i = 0; i < 200; i++) {
    const gTrue = 30.0 + 130.0 * rng.rand(); // spans 30..160 -> bleed = 4.5..24 into RFP!
    const rTrue = 0.0;
    const gMeas = gTrue + rng.normal(0.4, 1.5);
    const rMeas = rTrue + TRUE_BLEED * gTrue + rng.normal(0.2, 1.3);
    singleStain.push({ id: i, is_included: true, truth: "GFP_only", fl: { GFP: gMeas, RFP: rMeas } });
  }
  for (let i = 200; i < 350; i++) {
    singleStain.push({
      id: i,
      is_included: true,
      truth: "neg",
      fl: { GFP: rng.normal(0.4, 1.5), RFP: rng.normal(0.2, 1.3) },
    });
  }

  // Check fake Double+ BEFORE compensation on the 200 GFP-only cells
  const gfpOnlyCells = singleStain.filter((c) => c.truth === "GFP_only");
  const fakeDoubleBefore =
    (100.0 * gfpOnlyCells.filter((c) => c.fl.GFP >= cal.thresholds.GFP && c.fl.RFP >= cal.thresholds.RFP).length) /
    gfpOnlyCells.length;
  assert.ok(
    fakeDoubleBefore >= 40.0,
    `Expected >= 40% fake Double+ before compensation, got ${fakeDoubleBefore.toFixed(2)}%`
  );

  // Step 3: Estimate spillover from single-stain control
  const est = estimateSpilloverFromSingleStain(singleStain, "GFP", ["RFP"], cal.thresholds.GFP);
  approxEqual(est.coeffs["GFP->RFP"], TRUE_BLEED, 0.015, "estimated GFP->RFP");
  assert.ok(est.n_positive >= 198 && est.n_positive <= 203, `Unexpected n_positive: ${est.n_positive}`);
  assert.equal(est.n_positive + est.n_negative, 350);

  // Step 4: Build spillover matrix and apply compensation
  const sm = buildSpilloverMatrix(["GFP", "RFP"], est.coeffs);
  applySpilloverCompensation(singleStain, ["GFP", "RFP"], sm);

  const fakeDoubleAfter =
    (100.0 * gfpOnlyCells.filter((c) => c.fl.GFP >= cal.thresholds.GFP && c.fl.RFP >= cal.thresholds.RFP).length) /
    gfpOnlyCells.length;
  const gfpRecallAfter =
    (100.0 * gfpOnlyCells.filter((c) => c.fl.GFP >= cal.thresholds.GFP).length) / gfpOnlyCells.length;

  assert.ok(
    fakeDoubleAfter < 1.0,
    `Expected < 1% fake Double+ after compensation, got ${fakeDoubleAfter.toFixed(2)}%`
  );
  assert.ok(gfpRecallAfter > 98.0, `Expected > 98% GFP recall after compensation, got ${gfpRecallAfter.toFixed(2)}%`);

  // Step 5: Verify mixed sample with true Double+ retains > 98% Double+ recall
  const mixed = [];
  for (let i = 0; i < 150; i++) {
    const gTrue = 50.0 + 90.0 * rng.rand();
    const rTrue = 45.0 + 85.0 * rng.rand();
    mixed.push({
      id: i,
      is_included: true,
      fl: { GFP: gTrue + rng.normal(0.4, 1.5), RFP: rTrue + TRUE_BLEED * gTrue + rng.normal(0.2, 1.3) },
    });
  }
  applySpilloverCompensation(mixed, ["GFP", "RFP"], sm);
  const trueDoubleRecall =
    (100.0 * mixed.filter((c) => c.fl.GFP >= cal.thresholds.GFP && c.fl.RFP >= cal.thresholds.RFP).length) /
    mixed.length;
  assert.ok(
    trueDoubleRecall > 98.0,
    `Expected > 98% recall on true Double+ cells, got ${trueDoubleRecall.toFixed(2)}%`
  );
});

// ---------- 3. Matrix Math, 3x3 & 4x4 Inverses, Validation, Warnings ----------

test("buildSpilloverMatrix 2x2, 3x3, and 4x4 inverses satisfy M * M^-1 == I and validate conditioning", () => {
  // 3x3 bidirectional spillover (GFP, RFP, CFP)
  const sm3 = buildSpilloverMatrix(["GFP", "RFP", "CFP"], {
    "GFP->RFP": 0.14,
    "GFP->CFP": 0.06,
    "CFP->GFP": 0.18,
    "RFP->GFP": 0.03,
    "CFP->RFP": 0.02,
    "RFP->CFP": 0.01,
  });
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      let prod = 0;
      for (let k = 0; k < 3; k++) prod += sm3.matrix[i][k] * sm3.inverse[k][j];
      approxEqual(prod, i === j ? 1.0 : 0.0, 1e-12, `3x3 M*M^-1[${i}][${j}]`);
    }
  }
  assert.equal(sm3.is_identity, false);
  assert.equal(sm3.warnings.length, 0);

  // 4x4 Gauss-Jordan fallback
  const sm4 = buildSpilloverMatrix(["CH1", "CH2", "CH3", "CH4"], {
    "CH1->CH2": 0.15,
    "CH2->CH3": 0.12,
    "CH3->CH4": 0.09,
    "CH4->CH1": 0.04,
  });
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      let prod = 0;
      for (let k = 0; k < 4; k++) prod += sm4.matrix[i][k] * sm4.inverse[k][j];
      approxEqual(prod, i === j ? 1.0 : 0.0, 1e-12, `4x4 M*M^-1[${i}][${j}]`);
    }
  }

  // Singular matrix throws
  assert.throws(
    () => buildSpilloverMatrix(["GFP", "RFP"], { "GFP->RFP": 1.0, "RFP->GFP": 1.0 }),
    /singular/i
  );

  // High condition number warns
  const ill = buildSpilloverMatrix(["GFP", "RFP"], { "GFP->RFP": 0.9, "RFP->GFP": 0.9 });
  assert.ok(ill.condition_number > 10.0);
  assert.ok(ill.warnings.some((w) => w.toLowerCase().includes("condition number")));
});

// ---------- 4. Reversibility & Zero Drift ----------

test("Reversibility: slider updates accumulate zero drift and toggling off restores fl_raw bit-for-bit", () => {
  const original = [
    { id: 1, is_included: true, fl: { GFP: 123.45678912345, RFP: 19.87654321098, CFP: 7.12345678901 } },
    { id: 2, is_included: true, fl: { GFP: 0.1234567890123, RFP: 88.76543210987, CFP: 42.42424242424 } },
    { id: 3, is_included: false, fl: { GFP: 64.25, RFP: 11.5, CFP: -0.3333333333333 } },
  ];
  const snapshotBefore = original.map((c) => ({ ...c.fl }));

  // Drag slider across many values
  const steps = [0.05, 0.12, 0.25, 0.08, 0.19, 0.15];
  for (const s of steps) {
    const sm = buildSpilloverMatrix(["GFP", "RFP", "CFP"], { "GFP->RFP": s, "CFP->GFP": s * 0.5 });
    applySpilloverCompensation(original, ["GFP", "RFP", "CFP"], sm);
  }

  // Compare against a clean single-pass application of 0.15 (zero drift!)
  const fresh = snapshotBefore.map((fl, i) => ({ id: i + 1, is_included: i !== 2, fl: { ...fl } }));
  const smFinal = buildSpilloverMatrix(["GFP", "RFP", "CFP"], { "GFP->RFP": 0.15, "CFP->GFP": 0.075 });
  applySpilloverCompensation(fresh, ["GFP", "RFP", "CFP"], smFinal);
  for (let i = 0; i < original.length; i++) {
    for (const ch of ["GFP", "RFP", "CFP"]) {
      assert.ok(
        Object.is(original[i].fl[ch], fresh[i].fl[ch]),
        `Drift detected on cell ${i} ${ch}: ${original[i].fl[ch]} !== ${fresh[i].fl[ch]}`
      );
    }
  }

  // Toggle compensation off via null -> exact bit-for-bit restoration
  applySpilloverCompensation(original, ["GFP", "RFP", "CFP"], null);
  for (let i = 0; i < original.length; i++) {
    for (const ch of ["GFP", "RFP", "CFP"]) {
      assert.ok(
        Object.is(original[i].fl[ch], snapshotBefore[i][ch]),
        `Bit-for-bit restore via null failed on cell ${i} ${ch}`
      );
      assert.ok(
        Object.is(original[i].fl_raw[ch], snapshotBefore[i][ch]),
        `fl_raw mutated on cell ${i} ${ch}`
      );
    }
  }

  // Re-apply then toggle off via identity matrix -> exact bit-for-bit restoration
  applySpilloverCompensation(original, ["GFP", "RFP", "CFP"], smFinal);
  const idMat = buildSpilloverMatrix(["GFP", "RFP", "CFP"], {});
  applySpilloverCompensation(original, ["GFP", "RFP", "CFP"], idMat);
  for (let i = 0; i < original.length; i++) {
    for (const ch of ["GFP", "RFP", "CFP"]) {
      assert.ok(
        Object.is(original[i].fl[ch], snapshotBefore[i][ch]),
        `Bit-for-bit restore via identity failed on cell ${i} ${ch}`
      );
    }
  }

  // Re-apply then restoreRawIntensities -> exact bit-for-bit restoration
  applySpilloverCompensation(original, ["GFP", "RFP", "CFP"], smFinal);
  restoreRawIntensities(original);
  for (let i = 0; i < original.length; i++) {
    for (const ch of ["GFP", "RFP", "CFP"]) {
      assert.ok(
        Object.is(original[i].fl[ch], snapshotBefore[i][ch]),
        `Bit-for-bit restore via restoreRawIntensities failed on cell ${i} ${ch}`
      );
    }
  }
});

test("Zero em dashes in source module and emitted warnings", () => {
  for (const file of ["fl-compensation.js", "fluorescence.js", "tiff-decoder.js"]) {
    assert.equal(fs.readFileSync(path.join(__dirname, file), "utf8").includes("\u2014"), false, `${file} must contain zero em dashes`);
  }

  const calWarn = calibrateFromControl([{ id: 1, fl: { GFP: 0 } }], ["GFP"]).warnings;
  const smWarn = buildSpilloverMatrix(["GFP", "RFP"], { "GFP->RFP": 0.9, "RFP->GFP": 0.9, "X->Y": 0.1 }).warnings;
  const estWarn = estimateSpilloverFromSingleStain([{ id: 1, fl: { GFP: 10, RFP: 12 } }], "GFP", ["RFP"], 5.0).warnings;
  for (const w of [...calWarn, ...smWarn, ...estWarn]) {
    assert.equal(w.includes("\u2014"), false, `Warning contains em dash: ${w}`);
  }
});

// ---------- 5. Exact Cross-Language JS <-> Python Numerical Parity ----------

test("Exact numerical parity with Python engine/cytocount/fl_compensation.py (< 1e-10)", () => {
  const venvPython = path.join(REPO_ROOT, ".venv", "bin", "python");
  const pythonBin = fs.existsSync(venvPython) ? venvPython : "python3";

  const rng = makeRng(20260499);
  const channels = ["GFP", "RFP", "CFP"];

  const wtCells = [];
  for (let i = 0; i < 120; i++) {
    wtCells.push({
      id: i,
      is_included: i % 19 !== 0,
      fl: {
        GFP: Number(rng.normal(0.5, 1.4).toFixed(6)),
        RFP: Number(rng.normal(0.2, 1.2).toFixed(6)),
        CFP: Number(rng.normal(-0.1, 1.1).toFixed(6)),
      },
    });
  }

  const singleStain = [];
  for (let i = 0; i < 80; i++) {
    const isPos = i < 50;
    const g = isPos ? 35 + 110 * rng.rand() : rng.normal(0.5, 1.4);
    const r = (isPos ? 0.15 * g : 0) + rng.normal(0.2, 1.2);
    const c = (isPos ? 0.06 * g : 0) + rng.normal(-0.1, 1.1);
    singleStain.push({
      id: i,
      is_included: true,
      fl: {
        GFP: Number(g.toFixed(6)),
        RFP: Number(r.toFixed(6)),
        CFP: Number(c.toFixed(6)),
      },
    });
  }

  const sampleCells = [];
  for (let i = 0; i < 25; i++) {
    sampleCells.push({
      id: i,
      is_included: true,
      fl: {
        GFP: Number((20 + 100 * rng.rand()).toFixed(6)),
        RFP: Number((10 + 90 * rng.rand()).toFixed(6)),
        CFP: Number((5 + 80 * rng.rand()).toFixed(6)),
      },
    });
  }

  const jsCal = calibrateFromControl(wtCells, channels, {
    quantile: 0.995,
    min_sigma_floor: 3.0,
    noise_sigmas: { GFP: 1.2, RFP: 1.1, CFP: 0.9 },
    control_name: "Parity WT",
  });
  const jsEst = estimateSpilloverFromSingleStain(singleStain, "GFP", ["RFP", "CFP"], jsCal.thresholds.GFP);
  const coeffs = { ...jsEst.coeffs, "RFP->GFP": 0.03, "CFP->GFP": 0.07, "CFP->RFP": 0.02 };
  const jsSm = buildSpilloverMatrix(channels, coeffs);
  const jsComp = applySpilloverCompensation(sampleCells, channels, jsSm, { in_place: false });

  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, "engine"))})
from cytocount.fl_compensation import (
    calibrate_from_control,
    estimate_spillover_from_single_stain,
    build_spillover_matrix,
    apply_spillover_compensation,
)
payload = json.loads(sys.stdin.read())
channels = payload["channels"]
cal = calibrate_from_control(
    payload["wtCells"], channels,
    quantile=0.995, min_sigma_floor=3.0,
    noise_sigmas={"GFP": 1.2, "RFP": 1.1, "CFP": 0.9},
    control_name="Parity WT",
)
est = estimate_spillover_from_single_stain(payload["singleStain"], "GFP", ["RFP", "CFP"], cal.thresholds["GFP"])
coeffs = dict(est.coeffs)
coeffs.update({"RFP->GFP": 0.03, "CFP->GFP": 0.07, "CFP->RFP": 0.02})
sm = build_spillover_matrix(channels, coeffs)
comp = apply_spillover_compensation(payload["sampleCells"], channels, sm, in_place=False)
print(json.dumps({
    "cal": cal.to_dict(),
    "est": est.to_dict(),
    "sm": sm.to_dict(),
    "comp": [c["fl"] for c in comp],
}))
`;

  const stdout = execFileSync(pythonBin, ["-c", pyScript], {
    input: JSON.stringify({ channels, wtCells, singleStain, sampleCells }),
    encoding: "utf8",
  });
  const py = JSON.parse(stdout);

  // Compare calibration
  assert.equal(jsCal.n_cells, py.cal.n_cells);
  approxEqual(jsCal.control_fp_percent, py.cal.control_fp_percent, 1e-10, "control_fp_percent");
  for (const ch of channels) {
    for (const field of ["threshold", "quantile_value", "control_median", "control_mad", "control_fp_percent"]) {
      approxEqual(jsCal.channels[ch][field], py.cal.channels[ch][field], 1e-10, `cal.${ch}.${field}`);
    }
  }

  // Compare single-stain estimation
  for (const tgt of ["RFP", "CFP"]) {
    approxEqual(jsEst.coeffs[`GFP->${tgt}`], py.est.coeffs[`GFP->${tgt}`], 1e-10, `est.coeffs[GFP->${tgt}]`);
    for (const field of ["coefficient", "raw_slope", "slope_mad", "source_neg_median", "target_neg_median"]) {
      approxEqual(jsEst.details[tgt][field], py.est.details[tgt][field], 1e-10, `est.details.${tgt}.${field}`);
    }
  }

  // Compare spillover matrix & inverse
  approxEqual(jsSm.determinant, py.sm.determinant, 1e-10, "sm.determinant");
  approxEqual(jsSm.condition_number, py.sm.condition_number, 1e-10, "sm.condition_number");
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      approxEqual(jsSm.matrix[i][j], py.sm.matrix[i][j], 1e-10, `sm.matrix[${i}][${j}]`);
      approxEqual(jsSm.inverse[i][j], py.sm.inverse[i][j], 1e-10, `sm.inverse[${i}][${j}]`);
    }
  }

  // Compare compensated cell intensities
  for (let i = 0; i < sampleCells.length; i++) {
    for (const ch of channels) {
      approxEqual(jsComp[i].fl[ch], py.comp[i][ch], 1e-10, `comp[${i}].${ch}`);
    }
  }
});

// ---------- 6. TIFF Decoder ----------

/** Little-endian TIFF whose pages all point at the same strip. */
function makeTIFF({ w, h, data, bits = 16, spp = 1, pages = 1, compression = 1, description = "", version = 42, subfiles = [], extra = null }) {
  const text = description ? description + "\0" : "";
  const nTags = 10 + (text ? 1 : 0) + (extra === null ? 0 : 1);
  const ifdSize = 2 + nTags * 12 + 4;
  const textAt = 8 + pages * ifdSize, dataAt = textAt + text.length + (text.length & 1);
  const out = new Uint8Array(dataAt + data.byteLength);
  const v = new DataView(out.buffer);
  out[0] = out[1] = 0x49;
  v.setUint16(2, version, true);
  v.setUint32(4, 8, true);
  for (let page = 0; page < pages; page++) {
    const tags = [
      [254, 4, subfiles[page] || 0], [256, 4, w], [257, 4, h], [258, 3, bits], [259, 3, compression], [262, 3, 1],
      ...(text ? [[270, 2, textAt, text.length]] : []),
      [273, 4, dataAt], [277, 3, spp], [278, 4, h], [279, 4, data.byteLength],
      ...(extra === null ? [] : [[338, 3, extra]]),
    ];
    let o = 8 + page * ifdSize;
    v.setUint16(o, nTags, true);
    o += 2;
    for (const [tag, type, value, count = 1] of tags) {
      v.setUint16(o, tag, true);
      v.setUint16(o + 2, type, true);
      v.setUint32(o + 4, count, true);
      if (type === 3) v.setUint16(o + 8, value, true);
      else v.setUint32(o + 8, value, true);
      o += 12;
    }
    v.setUint32(o, page < pages - 1 ? 8 + (page + 1) * ifdSize : 0, true);
  }
  for (let i = 0; i < text.length; i++) out[textAt + i] = text.charCodeAt(i);
  out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), dataAt);
  return out;
}

/** 12-bit brightfield frame: dark rims around bright cores on a noisy background. */
function brightfield16(nCells, contrast = 1) {
  const rng = makeRng(5), w = 700, h = 600;
  const plane = Float32Array.from({ length: w * h }, () => rng.normal(1800, 22 * contrast));
  const cells = [];
  while (cells.length < nCells) {
    const c = { x: 40 + rng.rand() * (w - 80), y: 40 + rng.rand() * (h - 80) };
    if (cells.every((o) => Math.hypot(o.x - c.x, o.y - c.y) > 30)) cells.push(c);
  }
  for (const c of cells) {
    for (let y = Math.floor(c.y - 25); y < c.y + 25; y++) {
      for (let x = Math.floor(c.x - 25); x < c.x + 25; x++) {
        const d = Math.hypot(x - c.x, y - c.y) / 8;
        plane[y * w + x] += contrast * (800 * Math.exp(-((d / 0.5) ** 2)) - 900 * Math.exp(-(((d - 0.95) / 0.22) ** 2)));
      }
    }
  }
  return { w, h, data: Uint16Array.from(plane, (v) => Math.max(0, Math.min(4095, Math.round(v)))) };
}

test("16-bit TIFF: hot pixels do not flatten the image, and few cells are not stretched into noise", () => {
  const countCells = (image) => {
    const t = decodeTIFF(makeTIFF(image));
    const params = defaultParams({ grid_mode: "free_fov", manual_px_per_micron: 1, enable_grid_suppression: false });
    return { t, n: analyzeRGBA(t.rgba, t.width, t.height, params, false).cells.length };
  };
  const image = brightfield16(60);
  const clean = countCells(image);
  image.data[1234] = 20000;
  image.data[4321] = 0;
  const hot = countCells(image);
  assert.equal(clean.n, 60);
  assert.equal(hot.n, 60);
  assert.ok(hot.t.displayMax < 3000 && hot.t.displayMin > 500, `range ${hot.t.displayMin} to ${hot.t.displayMax}`);
  assert.equal(hot.t.samples[1234], 20000, "measurements keep the camera values");
  assert.deepEqual([hot.t.whiteLevel, hot.t.bitDepth, hot.t.pageCount], [4095, 16, 1]);

  const faint = brightfield16(60, 0.15); // about 250 counts from rim to core, 1% of the hot pixel
  faint.data[1234] = 20000;
  assert.equal(countCells(faint).n, 60, "faint cells survive a hot pixel");

  const sparse = countCells(brightfield16(3));
  assert.equal(sparse.n, 3);
  assert.ok(sparse.t.displayMax - sparse.t.displayMin > 800, "a sparse field keeps its cells in range");

  const constant = decodeTIFF(makeTIFF({ w: 32, h: 32, data: new Uint16Array(1024).fill(700) }));
  assert.deepEqual([constant.displayMin, constant.displayMax], [700, 700]);
});

test("Stacks are rejected; thumbnails, masks, and alpha are not mistaken for planes", () => {
  const base = { w: 32, h: 32, data: new Uint16Array(3 * 1024).fill(500) };
  const planes = (n) => new RegExp(`Multi-page TIFF \\(${n} planes\\) is not supported yet; export single-channel 2D TIFFs`);
  assert.throws(() => decodeTIFF(makeTIFF({ ...base, pages: 3 })), planes(3));
  assert.throws(() => decodeTIFF(makeTIFF({ ...base, spp: 3 })), planes(3));
  assert.throws(() => decodeTIFF(makeTIFF({ ...base, spp: 2, extra: 0 })), planes(2));
  assert.throws(() => decodeTIFF(makeTIFF({ ...base, description: "ImageJ=1.53\nimages=7\nslices=7\n" })), planes(7));

  assert.equal(decodeTIFF(makeTIFF({ ...base, description: "ImageJ=1.53\nunit=um\n" })).width, 32);
  assert.equal(decodeTIFF(makeTIFF({ ...base, pages: 3, subfiles: [0, 1, 4] })).width, 32);
  assert.equal(decodeTIFF(makeTIFF({ ...base, spp: 2, extra: 2 })).channels, 1);
  const loop = makeTIFF(base);
  new DataView(loop.buffer).setUint32(8 + 2 + 10 * 12, 8, true); // next directory = this one
  assert.equal(decodeTIFF(loop).width, 32);
  const stray = makeTIFF(base);
  new DataView(stray.buffer).setUint32(8 + 2 + 10 * 12, 0x7fffffff, true);
  assert.equal(decodeTIFF(stray).width, 32);
});

test("Tiny malformed TIFFs are rejected before anything large is allocated, and BigTIFF says so", () => {
  const tiny = { data: new Uint8Array(270), compression: 5 };
  const cases = [
    [{ w: 10900, h: 10900 }, /too large.*50 megapixels/],
    [{ w: 7000, h: 7000 }, /too large.*256 MB/],
    [{ w: 6000, h: 3000 }, /truncated/],
    [{ w: 6000, h: 3000, compression: 1 }, /truncated/],
    [{ w: 6000, h: 3000, compression: 32773 }, /truncated/],
  ];
  for (const [size, message] of cases) {
    const file = makeTIFF({ ...tiny, ...size });
    assert.ok(file.length <= 420, `${file.length} bytes`);
    const before = process.memoryUsage().arrayBuffers;
    assert.throws(() => decodeTIFF(file), message);
    assert.ok(process.memoryUsage().arrayBuffers - before < 2 ** 20, "allocated before checking");
  }
  const big = makeTIFF({ w: 8, h: 8, data: new Uint16Array(64), version: 43 });
  assert.equal(isTIFF(big), true, "BigTIFF must reach decodeTIFF for its message");
  assert.throws(() => decodeTIFF(big), { message: "BigTIFF files are not supported" });
  assert.throws(() => decodeTIFF(new Uint8Array(16)), /Not a TIFF/);
});

// ---------- 7. Fluorescence Engine ----------

/** 8-bit field of flat round cells (radius 8 px at 1 px/um) on a hexagonal lattice. */
function flField({ pitch, positive, amp = 60, noise = 2, auto = 0.6, seed = 11, w = 600, h = 480 }) {
  const rng = makeRng(seed), R = 8;
  const plane = new Float32Array(w * h).fill(20), cells = [];
  for (let j = 0, y = 14; y < h - 14; y = 14 + ++j * pitch * 0.866) {
    for (let x = 14 + (j & 1) * pitch * 0.5; x < w - 14; x += pitch) {
      const truth = rng.rand() < positive;
      cells.push({ x, y, radius_px: R * 0.7, outer_radius_px: R * 1.3, is_included: true, truth });
      const a = truth ? amp * Math.exp(rng.normal(0, 0.25)) : auto;
      for (let py = Math.max(0, Math.floor(y - 18)); py < Math.min(h, y + 18); py++) {
        for (let px = Math.max(0, Math.floor(x - 18)); px < Math.min(w, x + 18); px++) {
          plane[py * w + px] += a / (1 + Math.exp((Math.hypot(px - x, py - y) / R - 0.95) * 9));
        }
      }
    }
  }
  return { w, h, cells, plane: Float32Array.from(plane, (v) => Math.max(0, Math.min(255, Math.round(v + rng.normal(0, noise))))) };
}

function scoreField(f, params = {}) {
  const r = analyzeFluorescenceChannels(f.cells, [{ key: "GFP", data: f.plane, white: 255 }], { width: f.w, height: f.h, px_per_micron: 1, ...params });
  const called = (c) => c.fl.GFP >= r.thresholds.GFP;
  const pos = f.cells.filter((c) => c.truth), neg = f.cells.filter((c) => !c.truth);
  return { r, recall: pos.length ? pos.filter(called).length / pos.length : 1, fp: neg.filter(called).length };
}

test("fluorescence_demo stays exact: 180/180 cells and every call right", () => {
  const { data } = runFluorescenceTask("fluorescence_demo", { params: {} });
  const f = data.result.summary.fluorescence;
  assert.deepEqual([f.total, f.by_channel.GFP.positive, f.by_channel.RFP.positive, f.coexpression[0].positive], [180, 112, 63, 40]);
  assert.deepEqual(f.warnings, []);
});

test("Crowded 85% positive fields: noise and gate match a sparse field", () => {
  const crowded = scoreField(flField({ pitch: 19, positive: 0.85 }));
  assert.ok(crowded.recall > 0.99 && crowded.fp === 0, `recall ${crowded.recall}, false positives ${crowded.fp}`);
  approxEqual(crowded.r.info.GFP.background_sigma, 2, 0.4, "camera noise");
  assert.ok(crowded.r.warnings.some((w) => /little background is left/.test(w)));
  const sparse = scoreField(flField({ pitch: 40, positive: 0.85 }));
  assert.ok(sparse.recall === 1 && sparse.fp === 0);
  approxEqual(sparse.r.info.GFP.background_sigma, 2, 0.2, "camera noise");
  assert.deepEqual(sparse.r.warnings, []);
});

test("Crowded fields without brightfield: cells are found, and a merged sheet is reported", () => {
  const run = (pitch) => {
    const f = flField({ pitch, positive: 0.85 });
    const { result } = runFluorescenceJob({ bf: null, channels: [{ key: "GFP", data: f.plane, white: 255 }], width: f.w, height: f.h, params: { px_per_micron: 1 } });
    return { share: result.summary.fluorescence.total / f.cells.filter((c) => c.truth).length, warnings: result.summary.fluorescence.warnings };
  };
  const crowded = run(22);
  assert.ok(crowded.share > 0.97 && crowded.share < 1.03, `found ${crowded.share}`);
  assert.equal(crowded.warnings.some((w) => /too dense/.test(w)), false);
  assert.ok(run(17.5).warnings.some((w) => /too dense/.test(w)));
});

test("Low-noise images: autofluorescence stays negative at noise 0.5 and below", () => {
  for (const noise of [0.5, 0.2]) {
    const { r, fp } = scoreField(flField({ pitch: 40, positive: 0, noise, auto: 1.5 }));
    assert.equal(fp, 0, `noise ${noise}: ${fp} false positives`);
    assert.ok(r.info.GFP.background_sigma >= 0.5);
    assert.ok(r.info.GFP.auto_threshold >= 1.9);
  }
});

test("Low-noise images without brightfield: unlabeled cells and a black background add nothing", () => {
  for (const positive of [0, 0.5]) {
    for (const black of [0, 20]) {
      const f = flField({ pitch: 40, positive, noise: 0.2, auto: 1.5 });
      const data = f.plane.map((v) => Math.max(0, v - black));
      const { result } = runFluorescenceJob({ bf: null, channels: [{ key: "GFP", data, white: 255 }], width: f.w, height: f.h, params: { px_per_micron: 1 } });
      assert.equal(result.summary.fluorescence.total, f.cells.filter((c) => c.truth).length);
    }
  }
});

test("The automatic gate is the same for an image and its downsampled copy", () => {
  const f = flField({ pitch: 40, positive: 0.5, w: 1000, h: 800 });
  const file = makeTIFF({ w: f.w, h: f.h, data: Uint16Array.from(f.plane) });
  const threshold = (maxSide, pass) => {
    const t = runFluorescenceTask("decode_tiff", { buffer: file.slice().buffer, maxSide }).data;
    const s = t.width / f.w;
    const cells = f.cells.map((c) => ({ ...c, x: c.x * s, y: c.y * s, radius_px: c.radius_px * s, outer_radius_px: c.outer_radius_px * s }));
    const channel = { key: "GFP", data: t.plane, white: t.white, ...pass(t) };
    return analyzeFluorescenceChannels(cells, [{ ...channel, bit_depth: t.bit_depth }], { width: t.width, height: t.height, px_per_micron: s }).info.GFP;
  };
  const full = threshold(1000, () => ({}));
  approxEqual(full.background_sigma, 2, 0.2, "full-size noise");
  approxEqual(threshold(617, () => ({})).background_sigma, 2, 0.35, "reduced, inferred gain");
  approxEqual(threshold(617, (t) => ({ noise_gain: t.noise_gain })).background_sigma, 2, 0.35, "reduced, reported gain");
  const rounded = (t) => ({ data: t.plane.map(Math.round), noise_gain: interpolationGain(1000, 617) * interpolationGain(800, 494) });
  approxEqual(threshold(617, rounded).background_sigma, 2, 0.35, "reduced and rounded, as from a canvas");
  approxEqual(threshold(500, (t) => ({ noise_gain: t.noise_gain })).background_sigma, 2, 0.35, "halved, reported gain");
  assert.deepEqual([full.white_level, full.bit_depth], [1023, 16]);
});

test("The local ring starts outside outer_radius_px", () => {
  const w = 120, h = 120, plane = new Float32Array(w * h);
  // A 14 px cell body whose brightfield core is only 5 px: a ring from the core would lie on the body.
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.hypot(x - 60, y - 60) <= 14) plane[y * w + x] = 100;
  const core = { x: 60, y: 60, radius_px: 5 };
  const [body] = measureCells([{ ...core, outer_radius_px: 15 }], { GFP: plane }, w, h, 0.5);
  const [coreOnly] = measureCells([{ ...core }], { GFP: plane }, w, h, 0.5);
  assert.equal(body.fl.GFP, 100);
  assert.ok(coreOnly.fl.GFP < 75, "without the outer radius the ring reads the cell itself");
  const [smaller] = measureCells([{ ...core, outer_radius_px: 3 }], { GFP: plane }, w, h, 0.5);
  assert.equal(smaller.fl.GFP, coreOnly.fl.GFP, "an outer radius below the core is ignored");
});

test("Saturation: one hot pixel neither hides nor fakes it", () => {
  const w = 400, h = 300, n = w * h;
  const image = (value) => {
    const rng = makeRng(3), data = Uint16Array.from({ length: n }, () => rng.normal(300, 10));
    const cells = [];
    for (let y = 40; y < h - 30; y += 60) for (let x = 40; x < w - 30; x += 60) {
      cells.push({ x, y, radius_px: 8, is_included: true });
      for (let py = y - 9; py <= y + 9; py++) for (let px = x - 9; px <= x + 9; px++) if (Math.hypot(px - x, py - y) <= 9) data[py * w + px] = value;
    }
    return { data, cells };
  };
  const saturated = ({ data, cells }) => {
    const t = runFluorescenceTask("decode_tiff", { buffer: makeTIFF({ w, h, data }).buffer, maxSide: 1600 }).data;
    return { white: t.white, percent: analyzeFluorescenceChannels(cells, [{ key: "GFP", data: t.plane, white: t.white }], { width: w, height: h, px_per_micron: 1 }).info.GFP.saturated_percent };
  };
  const clipped = image(4095);
  clipped.data[77] = 20000;
  assert.deepEqual(saturated(clipped), { white: 4095, percent: 100 });
  const dim = image(2000);
  for (const c of dim.cells) dim.data[c.y * w + c.x] = 4095; // one hot pixel in the middle of each cell
  assert.deepEqual(saturated(dim), { white: 4095, percent: 0 });
});

test("Without brightfield, totals follow the active threshold and come back", () => {
  const f = flField({ pitch: 40, positive: 1, amp: 50 });
  const job = (params) => runFluorescenceJob({ bf: null, channels: [{ key: "GFP", data: f.plane, white: 255 }], width: f.w, height: f.h, params: { px_per_micron: 1, ...params } }).result;
  const { summary, cells } = job({});
  const before = structuredClone(summary);
  assert.equal(before.fluorescence.total, f.cells.length);

  const cut = cells.map((c) => c.fl.GFP).sort((a, b) => a - b)[Math.floor(cells.length / 2)];
  const above = cells.filter((c) => c.fl.GFP >= cut).length;
  summary.fluorescence.thresholds.GFP = cut;
  for (let i = 0; i < 3; i++) refreshFluorescence(summary, cells); // slider steps must not compound
  assert.equal(summary.fluorescence.total, above);
  assert.equal(summary.included_total, above);
  assert.equal(summary.fluorescence.by_channel.GFP.percent, 100);
  approxEqual(summary.concentration_per_ml / before.concentration_per_ml, above / cells.length, 1e-3, "concentration");
  approxEqual(summary.fluorescence.by_channel.GFP.concentration_per_ml, summary.concentration_per_ml, 0.2, "positive concentration");
  assert.ok(summary.concentration_ci95_low < summary.concentration_per_ml && summary.concentration_ci95_high > summary.concentration_per_ml);

  summary.fluorescence.thresholds.GFP = before.fluorescence.thresholds.GFP;
  refreshFluorescence(summary, cells);
  for (const k of ["included_total", "concentration_per_ml", "concentration_ci95_low", "concentration_ci95_high", "mean_per_large_square", "poisson_cv_percent"]) {
    approxEqual(summary[k], before[k], 1e-9, k);
  }
  assert.equal(job({ thresholds: { GFP: cut } }).summary.fluorescence.total, above, "a gate carried into the job counts the same");

  summary.fluorescence.thresholds.GFP = 1e6;
  refreshFluorescence(summary, cells);
  assert.deepEqual([summary.fluorescence.total, summary.concentration_per_ml], [0, 0]);
  cells[0].is_manual = true;
  assert.equal(refreshFluorescence(summary, cells).fluorescence.total, 1, "hand-added cells always count");
});

test("Without brightfield, touching cells of different colors are flagged", () => {
  const w = 400, h = 300;
  const disk = (list) => {
    const rng = makeRng(21), plane = Float32Array.from({ length: w * h }, () => Math.round(rng.normal(20, 1.5)));
    for (const [cx, cy] of list) for (let y = cy - 9; y <= cy + 9; y++) for (let x = cx - 9; x <= cx + 9; x++) if (Math.hypot(x - cx, y - cy) <= 8) plane[y * w + x] += 80;
    return plane;
  };
  const run = (gfp, rfp) => runFluorescenceJob({
    bf: null, channels: [{ key: "GFP", data: disk(gfp), white: 255 }, { key: "RFP", data: disk(rfp), white: 255 }], width: w, height: h, params: { px_per_micron: 1 },
  }).result;
  const near = run([[100, 100], [300, 200]], [[109, 100], [60, 220]]);
  assert.equal(near.cells.length, 4);
  assert.equal(near.cells.filter((c) => c.shares_core).length, 2);
  assert.ok(near.summary.fluorescence.warnings.some((x) => /^2 cells overlap a cell of another color/.test(x)));
  const apart = run([[100, 100]], [[100, 100], [200, 100]]);
  assert.equal(apart.cells.length, 2);
  assert.equal(apart.cells.some((c) => c.shares_core), false);
});

test("A guessed image scale is always announced", () => {
  const message = "Image scale unknown; cell size and concentration are estimated. Set scale in Settings.";
  const f = flField({ pitch: 40, positive: 1 });
  const channels = [{ key: "GFP", data: f.plane, white: 255 }];
  const warningsFor = (px_per_micron) => runFluorescenceJob({ bf: null, channels, width: f.w, height: f.h, params: { px_per_micron } }).result.summary.fluorescence.warnings;
  assert.equal(warningsFor(null).filter((x) => x === message).length, 1);
  assert.equal(warningsFor(1).includes(message), false);
  assert.ok(scoreField(f, { px_per_micron: null }).r.warnings.includes(message));
});

test("AO/PI dual-fluorescence mode excludes 100% of anucleate RBCs and handles PI FRET quenching", () => {
  const { data } = runFluorescenceTask("aopi_demo", { params: {} });
  const r = data.result;
  const aopi = r.summary.fluorescence.aopi;
  assert.ok(aopi && aopi.enabled, "expected aopi summary block");
  assert.equal(r.summary.fluorescence.assay_mode, "aopi");
  assert.equal(aopi.live_nucleated, r.demo_meta.gt_live_nucleated);
  assert.equal(aopi.dead_nucleated, r.demo_meta.gt_dead_nucleated);
  assert.equal(aopi.total_nucleated, r.demo_meta.gt_nucleated);
  assert.equal(aopi.rbc_or_unlabeled_ignored, r.demo_meta.gt_rbc);
  assert.ok(aopi.pi_only_quenched_dead >= 10, "expected PI-only FRET-quenched dead nucleated cells");
  assert.ok(aopi.double_positive_dead >= 10, "expected AO+PI+ dead nucleated cells");
  approxEqual(aopi.viability_percent, r.demo_meta.gt_viability_percent, 0.05, "AO/PI viability");
  assert.equal(r.summary.included_total, aopi.total_nucleated);
  assert.equal(r.summary.viability_percent, aopi.viability_percent);
  assert.ok(r.summary.viability_ci95_low < aopi.viability_percent && r.summary.viability_ci95_high > aopi.viability_percent);
  assert.ok(r.summary.concentration_per_ml > 0 && r.summary.concentration_ci95_low < r.summary.concentration_per_ml);

  // Raising PI threshold above all signals turns dead cells into live (for AO+ ones) dynamically
  const origPiThr = r.summary.fluorescence.thresholds.PI;
  r.summary.fluorescence.thresholds.PI = 1e6;
  refreshFluorescence(r.summary, r.cells);
  assert.equal(r.summary.fluorescence.aopi.dead_nucleated, 0);
  assert.equal(r.summary.viability_percent, 100);
  r.summary.fluorescence.thresholds.PI = origPiThr;
  refreshFluorescence(r.summary, r.cells);
  assert.equal(r.summary.fluorescence.aopi.dead_nucleated, r.demo_meta.gt_dead_nucleated);
});

console.log(`\nAll ${passed} JS tests passed.`);

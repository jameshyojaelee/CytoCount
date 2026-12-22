/**
 * Unit, biological-scenario, reversibility, and JS-Python parity tests for
 * `web/engine/fl-compensation.js`.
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
import { gateCells } from "./fluorescence.js";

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

console.log("Running JS tests for web/engine/fl-compensation.js ...");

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

test("Small-N and zero-cell controls cannot collapse thresholds to 0", () => {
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
  approxEqual(calEmpty.thresholds.GFP, 0.75, 1e-12);
  assert.ok(calEmpty.warnings.length >= 1);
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
  const src = fs.readFileSync(path.join(__dirname, "fl-compensation.js"), "utf8");
  assert.equal(src.includes("\u2014"), false, "fl-compensation.js must contain zero em dashes");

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

console.log(`\nAll ${passed} JS tests passed.`);

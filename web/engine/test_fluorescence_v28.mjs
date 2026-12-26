/**
 * Phase 2 v2.8 unit tests for fluorescence Wilson score 95% CI, per-channel N display,
 * brightfield crowding propagation, BF-absent too_dense, and exact fluorescence_demo parity.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  analyzeFluorescenceChannels,
  gateCells,
  refreshFluorescence,
  runFluorescenceJob,
  runFluorescenceTask,
  wilsonPercentCi95,
} from "./fluorescence.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const Z_95 = 1.959963984540054;
let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function assertClose(actual, expected, tol = 1e-2, label = "") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label ? label + ": " : ""}expected ${expected} (+/- ${tol}), got ${actual}`
  );
}

function wilsonRef(k, n) {
  if (n <= 0) return { low: null, high: null };
  const p = k / n;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (Z_95 / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    low: Math.round(Math.max(0, (center - margin) * 100) * 100) / 100,
    high: Math.round(Math.min(100, (center + margin) * 100) * 100) / 100,
  };
}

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

function syntheticField({ pitch, positive, amp = 60, noise = 2, auto = 0.6, seed = 11, w = 500, h = 400 }) {
  const rng = makeRng(seed);
  const R = 8;
  const plane = new Float32Array(w * h).fill(20);
  const cells = [];
  for (let j = 0, y = 14; y < h - 14; y = 14 + ++j * pitch * 0.866) {
    for (let x = 14 + (j & 1) * pitch * 0.5; x < w - 14; x += pitch) {
      const truth = rng.rand() < positive;
      cells.push({
        id: cells.length + 1,
        x,
        y,
        radius_px: R * 0.7,
        outer_radius_px: R * 1.3,
        diameter_um: 14,
        is_live: true,
        is_included: true,
        truth,
      });
      const a = truth ? amp * Math.exp(rng.normal(0, 0.25)) : auto;
      for (let py = Math.max(0, Math.floor(y - 18)); py < Math.min(h, y + 18); py++) {
        for (let px = Math.max(0, Math.floor(x - 18)); px < Math.min(w, x + 18); px++) {
          plane[py * w + px] += a / (1 + Math.exp((Math.hypot(px - x, py - y) / R - 0.95) * 9));
        }
      }
    }
  }
  return {
    w,
    h,
    cells,
    plane: Float32Array.from(plane, (v) => Math.max(0, Math.min(255, Math.round(v + rng.normal(0, noise))))),
  };
}

// ---------- 0. Typography check ----------

test("Zero em dashes in fluorescence.js and test_fluorescence_v28.mjs", () => {
  for (const name of ["fluorescence.js", "test_fluorescence_v28.mjs"]) {
    const src = readFileSync(join(__dirname, name), "utf8");
    assert.equal(src.includes("\u2014"), false, `Found em dash in ${name}`);
  }
});

// ---------- 1. Wilson score 95% CI across N=0, 15, 100 ----------

test("Wilson 95% CI exact across N=0, N=15, and N=100 for channels, coexpression, and negative", () => {
  // N = 0 => null CIs and total_cells = 0
  const zero = gateCells([], { GFP: 10, RFP: 10 }, 0);
  assert.equal(zero.total, 0);
  assert.equal(zero.total_cells, 0);
  assert.equal(zero.channels.GFP.total_cells, 0);
  assert.equal(zero.channels.GFP.percent_ci95_low, null);
  assert.equal(zero.channels.GFP.percent_ci95_high, null);
  assert.equal(zero.coexpression[0].total_cells, 0);
  assert.equal(zero.coexpression[0].percent_ci95_low, null);
  assert.equal(zero.coexpression[0].percent_ci95_high, null);
  assert.equal(zero.negative.total_cells, 0);
  assert.equal(zero.negative.percent_ci95_low, null);
  assert.equal(zero.negative.percent_ci95_high, null);

  // N = 15: 13 GFP+, 5 RFP+, 4 double+, 1 negative
  const cells15 = [];
  for (let i = 0; i < 15; i++) {
    const gfp = i < 13 ? 50 : 0;
    const rfp = i < 4 || i === 13 ? 50 : 0;
    cells15.push({ id: i + 1, is_included: true, fl: { GFP: gfp, RFP: rfp } });
  }
  const g15 = gateCells(cells15, { GFP: 10, RFP: 10 }, 1.5e6);
  assert.equal(g15.total, 15);
  assert.equal(g15.total_cells, 15);
  const gfp15Ref = wilsonRef(13, 15);
  const rfp15Ref = wilsonRef(5, 15);
  const dbl15Ref = wilsonRef(4, 15);
  const neg15Ref = wilsonRef(1, 15);

  assert.equal(g15.channels.GFP.total_cells, 15);
  assertClose(g15.channels.GFP.percent_ci95_low, gfp15Ref.low, 0.01, "13/15 low");
  assertClose(g15.channels.GFP.percent_ci95_high, gfp15Ref.high, 0.01, "13/15 high");
  assertClose(g15.channels.GFP.percent_ci95_low, 62.12, 0.02);
  assertClose(g15.channels.GFP.percent_ci95_high, 96.26, 0.02);

  assert.equal(g15.channels.RFP.total_cells, 15);
  assert.equal(g15.channels.RFP.percent_ci95_low, rfp15Ref.low);
  assert.equal(g15.channels.RFP.percent_ci95_high, rfp15Ref.high);

  assert.equal(g15.coexpression[0].total_cells, 15);
  assert.equal(g15.coexpression[0].percent_ci95_low, dbl15Ref.low);
  assert.equal(g15.coexpression[0].percent_ci95_high, dbl15Ref.high);

  assert.equal(g15.negative.total_cells, 15);
  assert.equal(g15.negative.percent_ci95_low, neg15Ref.low);
  assert.equal(g15.negative.percent_ci95_high, neg15Ref.high);

  // N = 100: 90 GFP+, 10 negative, plus 5 excluded cells that must not change N=100
  const cells100 = [];
  for (let i = 0; i < 100; i++) {
    cells100.push({ id: i + 1, is_included: true, fl: { GFP: i < 90 ? 50 : 0 } });
  }
  for (let i = 0; i < 5; i++) {
    cells100.push({ id: 200 + i, is_included: false, fl: { GFP: 50 } });
  }
  const g100 = gateCells(cells100, { GFP: 10 }, 2e6);
  assert.equal(g100.total_cells, 100);
  assert.equal(g100.channels.GFP.total_cells, 100);
  assertClose(g100.channels.GFP.percent_ci95_low, 82.56, 0.02);
  assertClose(g100.channels.GFP.percent_ci95_high, 94.48, 0.02);
  assert.equal(g100.negative.total_cells, 100);
  assert.deepEqual(wilsonPercentCi95(100, 100), { low: 96.3, high: 100 });
  assert.deepEqual(wilsonPercentCi95(0, 100), { low: 0, high: 3.7 });
});

// ---------- 2. Paired brightfield saturation & caution propagation ----------

test("Paired BF+FL propagates range_status, range_reason, unexplained_pct, and CROWDING_SATURATED", () => {
  const f = syntheticField({ pitch: 35, positive: 0.6, seed: 42 });
  const bfResult = {
    image_width: f.w,
    image_height: f.h,
    cells: f.cells,
    calibration: {
      px_per_micron: 1.0,
      grid_mode: "free_fov",
      origin_x: 0,
      origin_y: 0,
      grid_width_px: f.w,
      grid_height_px: f.h,
      rotation_deg: 0,
      auto_detected: true,
    },
    quality: {
      focus_score: 60,
      glare_ratio: 0.01,
      illumination_uniformity: 0.95,
      warnings: [],
      qc_status: "warn",
      warning_codes: ["PACKING_HIGH"],
    },
    summary: {
      range_status: "saturated",
      range_reason: "Overcrowded / saturated (unexplained foreground 34.5% >= 30%); dilute sample before recounting.",
      unexplained_pct: 34.5,
      warning_codes: ["CROWDING_SATURATED"],
    },
  };

  const { result } = runFluorescenceJob({
    bf: bfResult,
    channels: [{ key: "GFP", data: f.plane, white: 255 }],
    width: f.w,
    height: f.h,
    params: { px_per_micron: 1.0 },
  });

  const s = result.summary;
  const fl = s.fluorescence;
  assert.equal(s.range_status, "saturated");
  assert.equal(fl.range_status, "saturated");
  assert.equal(s.unexplained_pct, 34.5);
  assert.equal(fl.unexplained_pct, 34.5);
  assert.ok(s.range_reason.includes("34.5%"));
  assert.equal(fl.range_reason, s.range_reason);
  assert.ok(s.warning_codes.includes("CROWDING_SATURATED"));
  assert.ok(s.warning_codes.includes("PACKING_HIGH"));
  assert.ok(fl.warning_codes.includes("CROWDING_SATURATED"));
  assert.ok(fl.warnings.some((w) => w.includes("34.5%")));

  // Also test CROWDING_CAUTION propagation on analyzeFluorescenceChannels directly
  const direct = analyzeFluorescenceChannels(
    f.cells.map((c) => ({ ...c })),
    [{ key: "GFP", data: f.plane, white: 255 }],
    {
      width: f.w,
      height: f.h,
      px_per_micron: 1.0,
      brightfield_summary: {
        range_status: "crowded",
        range_reason: "Crowded sample (unexplained foreground 18.0% >= 15%); consider higher dilution.",
        unexplained_pct: 18.0,
        warning_codes: ["CROWDING_CAUTION"],
      },
    }
  );
  assert.equal(direct.range_status, "crowded");
  assert.equal(direct.unexplained_pct, 18.0);
  assert.ok(direct.warning_codes.includes("CROWDING_CAUTION"));
  assert.ok(direct.warnings.some((w) => w.includes("18.0%")));
  assert.equal(direct.total_cells, f.cells.length);
  assert.equal(direct.channels.GFP.total_cells, f.cells.length);
  assert.ok(direct.channels.GFP.percent_ci95_low < direct.channels.GFP.percent);
  assert.ok(direct.channels.GFP.percent_ci95_high > direct.channels.GFP.percent);
});

// ---------- 3. BF-absent too_dense remains intact ----------

test("BF-absent dense sheet still triggers too_dense warning and CROWDING_SATURATED code", () => {
  const dense = syntheticField({ pitch: 17.5, positive: 0.85, seed: 11, w: 600, h: 480 });
  const { result } = runFluorescenceJob({
    bf: null,
    channels: [{ key: "GFP", data: dense.plane, white: 255 }],
    width: dense.w,
    height: dense.h,
    params: { px_per_micron: 1.0 },
  });
  const fl = result.summary.fluorescence;
  assert.equal(fl.has_brightfield, false);
  assert.ok(fl.warnings.some((w) => /too dense/.test(w)));
  assert.ok(fl.warning_codes.includes("CROWDING_SATURATED"));
  assert.equal(fl.range_status, "saturated");
  assert.equal(fl.total_cells, fl.total);
  assert.equal(fl.by_channel.GFP.total_cells, fl.total);
});

// ---------- 4. fluorescence_demo exact 180/180 parity + Wilson CIs ----------

test("fluorescence_demo stays exact 180/180 with exact Wilson CIs and zero spurious warnings", () => {
  const { data } = runFluorescenceTask("fluorescence_demo", { params: {} });
  const fl = data.result.summary.fluorescence;
  assert.equal(fl.total, 180);
  assert.equal(fl.total_cells, 180);
  assert.deepEqual(
    [fl.by_channel.GFP.positive, fl.by_channel.RFP.positive, fl.coexpression[0].positive],
    [112, 63, 40]
  );
  assert.deepEqual(fl.warnings, []);

  // Verify exact Wilson 95% CIs on GFP (112/180), RFP (63/180), double+ (40/180), and negative
  for (const [entry, pos] of [
    [fl.by_channel.GFP, 112],
    [fl.by_channel.RFP, 63],
    [fl.coexpression[0], 40],
    [fl.negative, fl.negative.positive],
  ]) {
    const ref = wilsonRef(pos, 180);
    assert.equal(entry.total_cells, 180);
    assert.equal(entry.percent_ci95_low, ref.low);
    assert.equal(entry.percent_ci95_high, ref.high);
  }

  // Moving a slider via refreshFluorescence keeps total_cells and updates Wilson CIs cleanly
  fl.thresholds.GFP = 1e6;
  refreshFluorescence(data.result.summary, data.result.cells);
  assert.equal(fl.total_cells, 180);
  assert.equal(fl.by_channel.GFP.positive, 0);
  assert.deepEqual([fl.by_channel.GFP.percent_ci95_low, fl.by_channel.GFP.percent_ci95_high], [0, 2.09]);
});

console.log(`\nAll ${passed} fluorescence v2.8 tests passed.`);

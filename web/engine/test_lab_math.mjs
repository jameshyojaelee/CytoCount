import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  CHROMIUM_PRESETS,
  computeResuspensionPlan,
  computeSingleCellLoading,
  computeLowCountAdvice,
  computeChamberWorkingRange,
  normalizeCellLinePrefix,
  computeGrowthAnalytics,
  renderGrowthSparklineSVG,
} from "./lab-math.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function assertClose(actual, expected, tol = 1e-6, label = "") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label ? label + ": " : ""}expected ${expected} (+/- ${tol}), got ${actual}`
  );
}

// One 10x reaction with a clean, fully viable 1,000 cells/µL stock unless overridden.
const load = (overrides) =>
  computeSingleCellLoading({ concentration_per_ml: 1.0e6, viability_percent: 100, target_recovery: 10000, ...overrides });

// ---------- 0. Static constraint check ----------

test("lab-math.js typography: zero em dashes, µL and → throughout", () => {
  const src = readFileSync(join(__dirname, "lab-math.js"), "utf8");
  assert.equal(src.includes("\u2014"), false, "Found prohibited em dash in lab-math.js");
  assert.equal(/uL\b|->|\u03bc/.test(src), false, "Use µL (U+00B5) and → in lab-math.js");
});

// ---------- 1. Pellet Resuspension & Cryopreservation ----------

test("Resuspension: exact hand-calculated cryo vial & direct dilution case", () => {
  const plan = computeResuspensionPlan({
    concentration_per_ml: 2.0e6,
    current_volume_ml: 5.0,
    viability_percent: 100,
    use_live_only: true,
    target_concentration_per_ml: 1.0e6,
    vial_volume_ml: 1.0,
    pellet_dead_volume_ul: 0,
  });

  assertClose(plan.effective_concentration_per_ml, 2.0e6, 1e-6, "effective_concentration_per_ml");
  assertClose(plan.total_cells, 1.0e7, 1e-6, "total_cells");
  assertClose(plan.resuspend_volume_ml, 10.0, 1e-6, "resuspend_volume_ml");
  assertClose(plan.resuspend_volume_ul, 10000, 1e-6, "resuspend_volume_ul");
  assertClose(plan.buffer_to_add_ul, 10000, 1e-6, "buffer_to_add_ul");
  assertClose(plan.vial_count_exact, 10.0, 1e-6, "vial_count_exact");
  assert.equal(plan.full_vials, 10);
  assert.equal(plan.cells_per_vial, 1.0e6);
  assert.equal(plan.can_dilute_directly, true);
  assertClose(plan.direct_add_media_ml, 5.0, 1e-6, "direct_add_media_ml");
  assert.equal(plan.warnings.length, 0);
});

test("Resuspension: viability scaling, pellet dead volume, spin-down required, low-volume warning", () => {
  const plan = computeResuspensionPlan({
    concentration_per_ml: 5.0e5,
    current_volume_ml: 0.1,
    viability_percent: 80,
    use_live_only: true,
    target_concentration_per_ml: 1.0e6,
    vial_volume_ml: 1.0,
    pellet_dead_volume_ul: 15,
  });

  // 5e5 * 0.8 = 4e5 live/mL; 4e5 * 0.1 mL = 40,000 live cells
  // Target 1e6/mL → 0.04 mL = 40 µL final → 40 - 15 = 25 µL buffer to add
  assertClose(plan.effective_concentration_per_ml, 4.0e5, 1e-6);
  assertClose(plan.total_cells, 4.0e4, 1e-6);
  assertClose(plan.resuspend_volume_ml, 0.04, 1e-6);
  assertClose(plan.resuspend_volume_ul, 40, 1e-6);
  assertClose(plan.buffer_to_add_ul, 25, 1e-6);
  assert.equal(plan.can_dilute_directly, false);
  assertClose(plan.direct_add_media_ml, 0, 1e-6);
  assert.equal(plan.full_vials, 0);
  assert.ok(
    plan.warnings.some((w) => w.includes("50 µL")),
    "Expected low resuspension volume (< 50 µL) warning"
  );
  for (const w of plan.warnings) assert.equal(w.includes("\u2014"), false);
});

test("Resuspension: zero concentration handled cleanly without NaN", () => {
  const plan = computeResuspensionPlan({
    concentration_per_ml: 0,
    current_volume_ml: 5.0,
  });
  assert.equal(plan.resuspend_volume_ml, 0);
  assert.equal(plan.can_dilute_directly, false);
  assert.ok(plan.warnings.length > 0);
});

test("Resuspension: pellet dead volume above the target volume is infeasible", () => {
  // 1e5/mL x 0.1 mL = 10,000 cells; 1e6/mL needs 10 µL, but 50 µL is already in the tube → 2e5/mL
  const plan = computeResuspensionPlan({
    concentration_per_ml: 1.0e5,
    current_volume_ml: 0.1,
    target_concentration_per_ml: 1.0e6,
    pellet_dead_volume_ul: 50,
  });
  assert.equal(plan.feasible, false);
  assertClose(plan.achievable_concentration_per_ml, 2.0e5);
  assertClose(plan.target_resuspension_ul, 10);
  assertClose(plan.resuspend_volume_ul, 50);
  assert.equal(plan.buffer_to_add_ul, 0);
  assert.equal(plan.cells_per_vial, 200000);
  assert.equal(plan.guidance.includes("0.01 mL"), false, plan.guidance);
  assert.ok(plan.guidance.includes("50 µL") && plan.guidance.includes("2.0e5"), plan.guidance);

  const exact = computeResuspensionPlan({
    concentration_per_ml: 5.0e5,
    current_volume_ml: 0.1,
    target_concentration_per_ml: 1.0e6,
    pellet_dead_volume_ul: 50,
  });
  assert.equal(exact.feasible, true);
  assertClose(exact.achievable_concentration_per_ml, 1.0e6);
});

test("Resuspension: unknown viability uses total cells and says so", () => {
  const plan = computeResuspensionPlan({ concentration_per_ml: 2.0e6, current_volume_ml: 5, viability_percent: null });
  assertClose(plan.total_cells, 1.0e7);
  assert.ok(plan.warnings.some((w) => w.includes("Viability unknown")));
});

// ---------- 2. 10x Genomics Chromium Single-Cell Loading ----------

test("10x Chromium presets match CG000315 Rev E and CG000731 Rev B constants", () => {
  const v31 = CHROMIUM_PRESETS["3p_v3.1"];
  const v4 = CHROMIUM_PRESETS.gem_x_v4;
  assert.equal(v31.max_cell_plus_diluent_ul, 43.2);
  assert.equal(v31.max_sample_volume_ul, 43.2);
  assert.equal(v31.load_factor, 1.65);
  assert.equal(v31.multiplet_pct_per_1k, 0.8);
  assert.equal(v31.diluent, "Nuclease-free water");
  assert.equal(v4.max_cell_plus_diluent_ul, 36.6);
  assert.equal(v4.max_sample_volume_ul, 36.6);
  assertClose(v4.max_cell_plus_diluent_ul, 65 - 28.4, 1e-9, "65 µL total less 28.4 µL Master Mix");
  assert.equal(v4.load_factor, 1.45);
  assertClose(v4.capture_efficiency, 1 / 1.45, 1e-12);
  assert.equal(v4.multiplet_pct_per_1k, 0.4);
  assert.equal(v4.diluent, "PBS");
});

// Transcribed from the Cell Suspension Volume Calculator Tables: [stock cells/µL, recovery, cells µL, diluent µL]
const TABLE_V31 = [
  // CG000315 Rev E, page 27
  [700, 5000, 11.8, 31.4], [700, 10000, 23.6, 19.6],
  [800, 2000, 4.1, 39.1], [800, 6000, 12.4, 30.8], [800, 10000, 20.6, 22.6],
  [1000, 2000, 3.3, 39.9], [1000, 3000, 5.0, 38.3], [1000, 4000, 6.6, 36.6], [1000, 5000, 8.3, 35.0],
  [1000, 6000, 9.9, 33.3], [1000, 7000, 11.6, 31.7], [1000, 8000, 13.2, 30.0], [1000, 9000, 14.9, 28.4],
  [1000, 10000, 16.5, 26.7],
  [1200, 5000, 6.9, 36.3], [1200, 10000, 13.8, 29.5],
];
const TABLE_V4 = [
  // CG000731 Rev B, page 34 (500 to 10,000)
  [700, 1000, 2.1, 34.5], [700, 5000, 10.4, 26.2], [700, 10000, 20.7, 15.9],
  [1000, 2000, 2.9, 33.7], [1000, 3000, 4.4, 32.3], [1000, 4000, 5.8, 30.8], [1000, 5000, 7.3, 29.4],
  [1000, 6000, 8.7, 27.9], [1000, 7000, 10.2, 26.5], [1000, 8000, 11.6, 25.0], [1000, 9000, 13.1, 23.6],
  [1000, 10000, 14.5, 22.1],
  [1200, 5000, 6.0, 30.6], [1200, 10000, 12.1, 24.5],
  // CG000731 Rev B, page 35 (10,000 to 20,000)
  [1300, 11000, 12.3, 24.3], [1300, 15000, 16.7, 19.9], [1300, 20000, 22.3, 14.3],
  [1400, 13000, 13.5, 23.1], [1400, 20000, 20.7, 15.9],
  [1500, 10000, 9.7, 26.9], [1500, 12000, 11.6, 25.0], [1500, 15000, 14.5, 22.1], [1500, 20000, 19.3, 17.3],
  [1600, 16000, 14.5, 22.1], [1600, 20000, 18.1, 18.5],
];

for (const [preset, label, table] of [
  ["3p_v3.1", "CG000315 Rev E v3.1", TABLE_V31],
  ["gem_x_v4", "CG000731 Rev B GEM-X v4", TABLE_V4],
]) {
  test(`10x Chromium: ${table.length} official ${label} table entries, fields equal printed volumes`, () => {
    for (const [conc, target, cells, diluent] of table) {
      const res = load({ preset, concentration_per_ml: conc * 1000, target_recovery: target });
      const at = `${conc}/µL at ${target}`;
      assert.equal(res.recommended_action, "ready", at);
      assert.equal(res.feasible, true, at);
      assert.equal(res.needs_adjustment, false, at);
      assert.equal(res.cell_suspension_ul, cells, at);
      assert.equal(res.diluent_ul, diluent, at);
      assert.equal(res.water_ul, res.diluent_ul, at);
      assert.ok(res.guidance.includes(`Add ${res.water_ul.toFixed(1)} µL`), res.guidance);
      assert.ok(res.guidance.includes(`then add ${res.cell_suspension_ul.toFixed(1)} µL cell suspension`), res.guidance);
      assert.equal(res.recommendation_text, res.guidance);
    }
  });
}

test("10x Chromium: loaded cells and multiplet rate match both guides", () => {
  const a = load({ target_recovery: 10000 });
  assert.equal(a.cells_to_load, 16500);
  assertClose(a.estimated_multiplet_pct, 8.0);
  assert.equal(a.warnings.length, 0);
  const b = load({ preset: "gem_x_v4", concentration_per_ml: 1.5e6, target_recovery: 20000 });
  assert.equal(b.cells_to_load, 29000);
  assertClose(b.estimated_multiplet_pct, 8.0);
  assert.equal(b.warnings.length, 0);
});

test("10x Chromium: GEM-X window follows target recovery", () => {
  const at = (perUl, target_recovery) =>
    load({ preset: "gem_x_v4", concentration_per_ml: perUl * 1000, target_recovery, stock_volume_ul: 1000 });
  assert.deepEqual(at(1000, 9999).optimal_window_cells_per_ul, [700, 1200]);
  assert.deepEqual(at(1500, 10001).optimal_window_cells_per_ul, [1300, 1600]);
  assert.equal(at(1500, 20000).recommended_action, "ready");
  assert.equal(at(1000, 20000).recommended_action, "concentrate");
  assert.equal(at(1000, 20000).adjusted_concentration_cells_per_ul, 1500);
  assert.equal(at(1500, 5000).recommended_action, "dilute");
  assert.equal(at(1500, 5000).adjusted_concentration_cells_per_ul, 1000);
  // Exactly 10,000 is shaded as optimal in both official tables (pages 34 and 35).
  assert.equal(at(1000, 10000).recommended_action, "ready");
  assert.equal(at(1500, 10000).recommended_action, "ready");
});

test("10x Chromium: guidance never mixes water into cells", () => {
  const ready31 = load({});
  assert.equal(
    ready31.guidance,
    "Add 26.7 µL nuclease-free water to Master Mix first, then add 16.5 µL cell suspension. DO NOT add water directly to cells. Loads 16,500 viable cells."
  );
  const ready4 = load({ preset: "gem_x_v4" });
  assert.ok(ready4.guidance.startsWith("Add 22.1 µL PBS to Master Mix, then add 14.5 µL cell suspension."));

  for (const preset of ["3p_v3.1", "gem_x_v4"]) {
    for (const perUl of [100, 400, 1000, 1500, 5000, 20000]) {
      const { guidance, warnings, diluent } = load({ preset, concentration_per_ml: perUl * 1000 });
      const text = [guidance, ...warnings].join(" ");
      assert.equal(/\+ [\d.]+ µL (?:nuclease-free )?water/i.test(text), false, text);
      assert.equal(/uL|->|\u2014/.test(text), false, text);
      if (diluent === "PBS") {
        assert.equal(/water/i.test(text), false, text);
      } else {
        assert.ok(guidance.includes("water to Master Mix"), guidance);
        assert.ok(guidance.includes("DO NOT add water directly to cells."), guidance);
      }
      // The stock itself is only ever diluted or resuspended in isotonic buffer.
      if (/^(Dilute|Concentrate)/.test(guidance)) assert.ok(guidance.split("After ")[0].includes("PBS + 0.04% BSA"), guidance);
    }
  }
});

test("10x Chromium: too dilute (100 cells/µL) gives only post-concentration volumes", () => {
  const res = load({ concentration_per_ml: 1.0e5, viability_percent: 95, use_live_only: false, current_volume_ml: 1.0 });
  assertClose(res.cells_per_ul, 100);
  assert.equal(res.cells_to_load, 16500);
  assert.equal(res.feasible, false);
  assert.equal(res.recommended_action, "concentrate");
  assert.equal(res.needs_adjustment, true);
  assert.equal(res.cell_suspension_ul, null);
  assert.equal(res.water_ul, null);
  assert.equal(res.diluent_ul, null);
  assertClose(res.recommended_concentration_factor, 10);
  assertClose(res.recommended_resuspend_volume_ul, 100);
  assert.equal(res.adjusted_concentration_cells_per_ul, 1000);
  assert.equal(res.adjusted_cell_suspension_ul, 16.5);
  assert.equal(res.adjusted_diluent_ul, 26.7);
  assert.ok(res.warnings.some((w) => w.includes("165 µL") && w.includes("43.2 µL")));
  assert.ok(
    res.guidance.includes(
      "After concentrating to 1,000 cells/µL (recount to confirm): add 26.7 µL nuclease-free water to Master Mix, then add 16.5 µL cells."
    ),
    res.guidance
  );
});

test("10x Chromium: loadable but dilute stock (500 cells/µL) never exposes the 33 µL raw volume", () => {
  const res = load({ concentration_per_ml: 5.0e5 });
  assert.equal(res.recommended_action, "concentrate");
  assert.equal(res.feasible, true);
  assert.equal(res.cell_suspension_ul, null);
  assert.equal(res.adjusted_cell_suspension_ul, 16.5);
  assert.equal(res.guidance.includes("33"), false);
});

test("10x Chromium: too concentrated (5,000 cells/µL) → 5x dilution with post-dilution volumes", () => {
  const res = load({ concentration_per_ml: 5.0e6 });
  assert.equal(res.feasible, true);
  assert.equal(res.recommended_action, "dilute");
  assert.equal(res.needs_adjustment, true);
  assert.equal(res.cell_suspension_ul, null);
  assert.equal(res.water_ul, null);
  assertClose(res.recommended_dilution_factor, 5);
  assert.equal(res.adjusted_cell_suspension_ul, 16.5);
  assert.equal(res.adjusted_diluent_ul, 26.7);
  assert.ok(res.warnings.some((w) => w.includes("700 to 1,200")));
  assert.ok(res.guidance.includes("After diluting to 1,000 cells/µL (recount to confirm): add 26.7 µL"));
});

test("10x Chromium: following the adjustment always lands on a ready stock with the promised volumes", () => {
  let adjusted = 0;
  for (const preset of ["3p_v3.1", "gem_x_v4"]) {
    for (const target_recovery of [100, 500, 1000, 5000, 10000, 15000, 20000, 40000]) {
      for (const perUl of [50, 300, 699, 700, 1000, 1200, 1201, 1299, 1500, 1601, 3000, 12000]) {
        const base = { preset, target_recovery, stock_volume_ul: 5000 };
        const res = load({ ...base, concentration_per_ml: perUl * 1000 });
        if (!res.needs_adjustment) {
          assert.ok(res.recommended_action === "ready" || res.recommended_action === "insufficient");
          continue;
        }
        adjusted += 1;
        const again = load({ ...base, concentration_per_ml: res.adjusted_concentration_cells_per_ul * 1000 });
        const at = `${preset} ${target_recovery} ${perUl}`;
        assert.equal(again.recommended_action, "ready", at);
        assert.equal(again.cell_suspension_ul, res.adjusted_cell_suspension_ul, at);
        assert.equal(again.diluent_ul, res.adjusted_diluent_ul, at);
      }
    }
  }
  assert.ok(adjusted > 50, `only ${adjusted} adjusted cases exercised`);
});

test("10x Chromium: insufficient cells or stock volume", () => {
  // 10 µL at 1,000/µL holds 10,000 cells; 16,500 are needed. The old code treated this as 50 µL.
  for (const volume of [{ stock_volume_ul: 10 }, { sample_volume_ml: 0.01 }, { current_volume_ml: 0.01 }]) {
    const res = load(volume);
    assert.equal(res.feasible, false);
    assert.equal(res.recommended_action, "insufficient");
    assert.equal(res.stock_volume_ul, 10);
    assert.equal(res.available_cells, 10000);
    assert.equal(res.cell_suspension_ul, null);
    assert.equal(res.adjusted_cell_suspension_ul, null);
    // 10,000 / 1.65 = 6,060
    assert.ok(res.guidance.includes("Insufficient cells") && res.guidance.includes("6,060"), res.guidance);
  }
  // Exactly enough is enough; just under is not.
  assert.equal(load({ stock_volume_ul: 16.5 }).recommended_action, "ready");
  assert.equal(load({ stock_volume_ul: 16.4 }).recommended_action, "insufficient");
  // Viable cells count, not total: 20,000 total at 80% = 16,000 viable.
  assert.equal(load({ concentration_per_ml: 1.25e6, viability_percent: 80, stock_volume_ul: 16 }).recommended_action, "insufficient");
  // A concentrated stock that needs dilution can also be short.
  assert.equal(load({ concentration_per_ml: 5e6, stock_volume_ul: 3 }).recommended_action, "insufficient");
  // Explicit µL wins over mL, and unusable volumes fail safe.
  assert.equal(load({ stock_volume_ul: 10, current_volume_ml: 1 }).recommended_action, "insufficient");
  assert.equal(load({ stock_volume_ul: 0 }).feasible, false);
  assert.equal(load({ stock_volume_ul: NaN }).feasible, false);
  assert.equal(load({ concentration_per_ml: 0 }).feasible, false);
});

test("10x Chromium: spin loss and pellet dead volume when concentrating", () => {
  // 100/µL x 200 µL = 20,000 cells: over 16,500 but under 1.25x (20,625)
  const tight = load({ concentration_per_ml: 1e5, stock_volume_ul: 200 });
  assert.equal(tight.recommended_action, "concentrate");
  assert.ok(tight.warnings.some((w) => w.startsWith("Spin loss risk") && w.includes("1.25x")));
  assert.equal(load({ concentration_per_ml: 1e5, stock_volume_ul: 210 }).warnings.some((w) => w.startsWith("Spin loss")), false);

  // 100,000 cells → 100 µL final, 20 µL of it already on the pellet
  const dead = load({ concentration_per_ml: 1e5, stock_volume_ul: 1000, pellet_dead_volume_ul: 20 });
  assert.equal(dead.recommended_resuspend_volume_ul, 100);
  assert.equal(dead.recommended_buffer_to_add_ul, 80);

  // 20,000 cells in 25 µL residual reach 800/µL: in the window, 16,500 / 800 = 20.6 µL
  const limited = load({ concentration_per_ml: 1e5, stock_volume_ul: 200, pellet_dead_volume_ul: 25 });
  assert.equal(limited.adjusted_concentration_cells_per_ul, 800);
  assert.equal(limited.adjusted_cell_suspension_ul, 20.6);

  // 20,000 cells in 60 µL residual reach 333/µL: 49.5 µL would be needed, over 43.2 µL
  const blocked = load({ concentration_per_ml: 1e5, stock_volume_ul: 200, pellet_dead_volume_ul: 60 });
  assert.equal(blocked.feasible, false);
  assert.equal(blocked.recommended_action, "insufficient");
  assert.ok(blocked.guidance.includes("60 µL pellet dead volume"));
});

test("10x Chromium: unknown viability is not treated as 100% (or 0%)", () => {
  const msg = "Viability unknown (grayscale image); verify >=70% viability before loading 10x Chromium.";
  for (const v of [null, undefined, NaN]) {
    const res = load({ viability_percent: v });
    assert.ok(res.warnings.includes(msg), String(v));
    assert.equal(res.cell_suspension_ul, 16.5);
    assert.equal(res.guidance.includes("viable"), false, "must not call unassessed cells viable");
  }
  assert.equal(load({ viability_percent: 100 }).warnings.includes(msg), false);
});

test("10x Chromium: dead cells raise total loaded and multiplets", () => {
  // 1.25e6 total at 80% = 1,000 viable/µL; 16,500 / 0.8 = 20,625 total; 8% / 0.8 = 10%
  const res = load({ concentration_per_ml: 1.25e6, viability_percent: 80 });
  assert.equal(res.cells_to_load, 16500);
  assert.equal(res.total_cells_to_load, 20625);
  assert.ok(res.warnings.some((w) => w.includes("20,625") && w.includes("~10%") && w.includes("multiplet")));
  assert.equal(res.warnings.some((w) => w.startsWith("Critical")), false);

  const low = load({ preset: "gem_x_v4", viability_percent: 65, use_live_only: false });
  assert.equal(low.cells_to_load, 14500);
  assert.equal(low.total_cells_to_load, 14500); // every counted cell is already in the total
  assert.equal(low.cell_suspension_ul, 14.5);
  assert.equal(low.water_ul, 22.1);
  assertClose(low.estimated_multiplet_pct, 4.0);
  assert.ok(low.warnings.some((w) => w.startsWith("Critical") && w.includes("70%")));
  assert.equal(load({ viability_percent: 90 }).warnings.length, 0);
});

test("10x Chromium: transfers under 2.0 µL warn about pipetting variability", () => {
  const has = (r) => r.warnings.some((w) => w.includes("pipetting variability"));
  // GEM-X page 34 shades 1.8 µL (800/µL at 1,000) but not 2.1 µL (700/µL at 1,000)
  const low = load({ preset: "gem_x_v4", concentration_per_ml: 8e5, target_recovery: 1000 });
  assert.equal(low.cell_suspension_ul, 1.8);
  assert.equal(has(low), true);
  assert.equal(has(load({ preset: "gem_x_v4", concentration_per_ml: 7e5, target_recovery: 1000 })), false);
});

// ---------- 3. Doubling Time & Growth Curves ----------

test("Prefix normalization strips labelled passage, replicate, day, hour, date and _0N tokens", () => {
  for (const [name, prefix] of [
    ["HEK293_01", "HEK293"],
    ["HEK293_P4", "HEK293"],
    ["HEK293_P12", "HEK293"],
    ["HeLa_P10_rep2", "HeLa"],
    ["CHO-K1_Day3", "CHO-K1"],
    ["A549 (P3)", "A549"],
    ["iPSC_2026-12-20", "iPSC"],
    ["iPSC_20261220_P4", "iPSC"],
    ["Jurkat_48h", "Jurkat"],
    ["MCF-7_P12_rep1_01", "MCF-7"],
    ["", "Untitled"],
  ]) {
    assert.equal(normalizeCellLinePrefix(name), prefix, name);
  }
});

test("Prefix normalization never strips numbers that belong to the name", () => {
  for (const name of [
    "MCF-7", "MCF-10", "MCF_10", "PC-3", "PC-12", "PC_12", "HCT-116", "HCT-15", "SW-480", "SW-620", "SW 620",
    "Clone_1", "Clone_2", "Clone_01", "Donor 1", "Donor 2", "Donor_02", "COS-7", "BT-474", "Schneider_S2",
    "Bladder_T24", "HCT116_p53", "HUVEC (3D)", "Line_12345678",
  ]) {
    assert.equal(normalizeCellLinePrefix(name), name, name);
  }
});

const rec = (name, created_at, concentration_per_ml, viability_percent = 100, extra = {}) => ({
  id: `${name}@${created_at}`,
  name,
  created_at,
  analysis: {
    summary: { concentration_per_ml, viability_percent, viability_available: viability_percent !== null },
  },
  ...extra,
});

test("Growth analytics: MCF-7 and MCF-10 stay separate series", () => {
  const g = computeGrowthAnalytics([
    rec("MCF-7_P1", "2026-12-20T00:00:00Z", 2e5),
    rec("MCF-10_P1", "2026-12-21T00:00:00Z", 9e5),
    rec("MCF-7_P1", "2026-12-22T00:00:00Z", 8e5),
  ]);
  assert.deepEqual(g.series.map((s) => [s.prefix, s.count]).sort(), [["MCF-10", 1], ["MCF-7", 2]]);
  assertClose(g.median_td_hours, 24);
});

test("Growth analytics: auto-generated names are left out", () => {
  const names = ["Capture_101530", "Photo_2", "Sample_3", "Sample", "IMG_1234", "Untitled", ""];
  const g = computeGrowthAnalytics(names.map((n, i) => rec(n, `2026-12-${10 + i}T00:00:00Z`, 1e5 * (i + 1))));
  assert.equal(g.series_count, 0);
  assert.equal(g.excluded_auto_named, names.length);
  for (const name of ["Photosynthetic algae", "Sample HEK293 P4"]) {
    assert.equal(computeGrowthAnalytics([rec(name, "2026-12-10T00:00:00Z", 1e5)]).series_count, 1, name);
  }
});

test("Growth analytics: 2.0e5/mL to 8.0e5/mL over 48 hours → exact Td = 24.0 h, PD = 2.0", () => {
  // Intentionally out of order to test chronological sorting
  const analytics = computeGrowthAnalytics([
    rec("HEK293_P5", "2026-12-22T10:00:00Z", 8.0e5, 95),
    rec("HEK293_P4", "2026-12-20T10:00:00Z", 2.0e5, 95),
  ]);
  assert.equal(analytics.series_count, 1);
  assert.equal(analytics.total_records, 2);
  assertClose(analytics.median_td_hours, 24.0, 1e-6, "overall median_td_hours");
  assertClose(analytics.mean_viability_percent, 95.0, 1e-6, "mean_viability_percent");
  assertClose(analytics.total_span_hours, 48.0, 1e-6, "total_span_hours");

  const s = analytics.series[0];
  assert.equal(s.prefix, "HEK293");
  assert.equal(s.concentration_basis, "viable");
  assertClose(s.points[0].concentration_per_ml, 1.9e5);
  assertClose(s.median_td_hours, 24.0, 1e-6);
  assertClose(s.total_cumulative_pd, 2.0, 1e-6);
  assert.equal(s.points.length, 2);
  assertClose(s.points[0].t_hours, 0, 1e-6);
  assertClose(s.points[1].t_hours, 48, 1e-6);
  assertClose(s.points[1].td_hours, 24.0, 1e-6);
  assertClose(s.points[1].population_doublings, 2.0, 1e-6);
  assertClose(s.points[1].cumulative_pd, 2.0, 1e-6);
});

test("Growth analytics: viable basis by default, never mixed with total counts", () => {
  // Total doubles twice, but viability halves: viable cells double once in 48 h
  const dying = [rec("HeLa_P1", "2026-12-20T00:00:00Z", 2e5, 100), rec("HeLa_P1", "2026-12-22T00:00:00Z", 8e5, 50)];
  assertClose(computeGrowthAnalytics(dying).median_td_hours, 48);
  assertClose(computeGrowthAnalytics(dying, { use_live_only: false }).median_td_hours, 24);

  // A grayscale count has no viability, so the whole series falls back to total cells
  const mixed = computeGrowthAnalytics([dying[0], rec("HeLa_P1", "2026-12-22T00:00:00Z", 8e5, null)]).series[0];
  assert.equal(mixed.concentration_basis, "total");
  assertClose(mixed.median_td_hours, 24);
  assert.ok(mixed.notes.some((n) => n.includes("no viability")));

  // Fluorescence counts carry no trypan blue viability, whatever the summary says
  const fl = rec("HeLa_P1", "2026-12-20T00:00:00Z", 2e5, 0);
  fl.analysis.summary.fluorescence = { total: 10 };
  assert.equal(computeGrowthAnalytics([fl]).series[0].points[0].concentration_per_ml, 2e5);

  // viability_percent: null without the flag must not read as 0%
  const legacy = rec("HeLa_P1", "2026-12-20T00:00:00Z", 2e5);
  legacy.analysis.summary = { concentration_per_ml: 2e5, viability_percent: null };
  assert.equal(computeGrowthAnalytics([legacy]).series[0].points[0].concentration_per_ml, 2e5);
});

test("Growth analytics: replicates within 1 h average into one timepoint", () => {
  const g = computeGrowthAnalytics([
    rec("HEK293_P4_rep1", "2026-12-20T10:00:00Z", 1.8e5),
    rec("HEK293_P4_rep2", "2026-12-20T10:10:00Z", 2.0e5),
    rec("HEK293_P4_rep3", "2026-12-20T10:20:00Z", 2.2e5),
    rec("HEK293_P4_rep1", "2026-12-22T10:00:00Z", 7.0e5),
    rec("HEK293_P4_rep2", "2026-12-22T10:10:00Z", 8.0e5),
    rec("HEK293_P4_rep3", "2026-12-22T10:20:00Z", 9.0e5),
  ]);
  const s = g.series[0];
  assert.equal(s.count, 2);
  assert.equal(s.record_count, 6);
  assert.equal(g.total_records, 6);
  assertClose(s.points[0].concentration_per_ml, 2.0e5);
  assertClose(s.points[1].concentration_per_ml, 8.0e5);
  assert.equal(s.points[1].replicate_count, 3);
  assertClose(s.median_td_hours, 24.0);
  assertClose(s.total_cumulative_pd, 2.0);
});

test("Growth analytics: the 1 h window does not chain, and pre/post-split counts are not averaged", () => {
  const every40 = [0, 40, 80, 120].map((min) =>
    rec("HeLa_P1", new Date(Date.UTC(2026, 11, 20, 0, min)).toISOString(), 1e5)
  );
  assert.equal(computeGrowthAnalytics(every40).series[0].count, 2);

  const s = computeGrowthAnalytics([
    rec("HeLa_P4", "2026-12-20T08:00:00Z", 1.0e6),
    rec("HeLa_P5", "2026-12-20T08:30:00Z", 2.5e5),
    rec("HeLa_P5", "2026-12-20T12:30:00Z", 5.0e5),
  ]).series[0];
  assert.equal(s.count, 3);
  assert.equal(s.points[0].concentration_per_ml, 1.0e6);
});

test("Growth analytics: split_ratio, multi-line auto-grouping, prefix filter", () => {
  const records = [
    rec("HeLa_01", "2026-12-18T08:00:00Z", 1.0e6),
    rec("HeLa_02", "2026-12-18T08:30:00Z", 1.1e6), // averaged with HeLa_01: 1.05e6 at 08:15
    // 48 h later, split 1:4 and back to 1.05e6 → fold 4, PD 2, Td 24 h
    rec("HeLa_03", "2026-12-20T08:15:00Z", 1.05e6, 100, { split_ratio: 4 }),
    rec("Jurkat_P1", "2026-12-19T08:00:00Z", 3.0e5),
    rec("Jurkat_P2", "2026-12-21T08:00:00Z", 1.2e6),
  ];
  assert.equal(computeGrowthAnalytics(records).series_count, 2);

  const helaOnly = computeGrowthAnalytics(records, { prefix: "HeLa" });
  assert.equal(helaOnly.series_count, 1);
  const hs = helaOnly.series[0];
  assert.equal(hs.prefix, "HeLa");
  assert.equal(hs.count, 2);
  assert.equal(hs.points[0].td_hours, null);
  assert.equal(hs.points[0].split_ratio, null);
  assertClose(hs.points[1].td_hours, 24.0, 1e-6);
  assertClose(hs.total_cumulative_pd, 2.0, 1e-6);
  assert.deepEqual(hs.notes, []);
});

test("Growth analytics: steady-state culture without split ratios gives no Td", () => {
  const note = "Enter split ratio to compute doubling time across passages";
  const series = (concs, extra = () => ({}), label = () => "HEK293") =>
    computeGrowthAnalytics(
      concs.map((c, i) => rec(label(i), new Date(Date.UTC(2026, 11, 1 + 2 * i)).toISOString(), c, 100, extra(i)))
    ).series[0];

  for (const s of [
    series([1.0e6, 1.05e6, 0.95e6, 1.1e6]), // hovering harvest counts
    series([1.0e6, 1.1e6, 0.95e6]),
    series([2e5, 8e5, 2e5, 8e5]), // sawtooth
    series([1.0e6, 1.05e6], undefined, (i) => `HEK293_P${i + 4}`), // passaged once, count unchanged
  ]) {
    assert.equal(s.median_td_hours, null);
    assert.ok(s.points.every((p) => p.td_hours === null));
    assert.equal(s.needs_split_ratio, true);
    assert.ok(s.notes.includes(note));
  }

  // The same steady state with 1:4 splits recorded: fold = 4 every 48 h
  const recorded = series([1e6, 1e6, 1e6], (i) => (i ? { split_ratio: 4 } : {}));
  assertClose(recorded.median_td_hours, 24);
  assertClose(recorded.total_cumulative_pd, 4);
  assert.equal(recorded.needs_split_ratio, false);

  // A single growth curve that plateaus keeps its real exponential-phase Td
  const plateau = series([2e5, 8e5, 7.8e5]);
  assertClose(plateau.points[1].td_hours, 24);
  assert.equal(plateau.points[2].td_hours, null);
  assert.equal(plateau.needs_split_ratio, false);

  // Nor does a small dip after seeding hide the growth that follows
  const lag = series([2e5, 1.9e5, 4e5, 8e5]);
  assert.equal(lag.needs_split_ratio, false);
  assert.equal(lag.points[1].td_hours, null);
  assertClose(lag.points[3].td_hours, 48);
});

test("Growth analytics: no net growth gives no Td", () => {
  for (const concs of [[8e5, 4e5], [5e5, 5e5]]) {
    const g = computeGrowthAnalytics(concs.map((c, i) => rec("A549", `2026-12-2${i}T00:00:00Z`, c)));
    assert.equal(g.median_td_hours, null);
    assert.equal(g.series[0].points[1].td_hours, null);
    assert.ok(g.series[0].notes.some((n) => n.includes("No net growth")));
  }
  // Recorded splits, one rise (+1 PD) then a larger loss (-2 PD): net loss, so no summary Td
  const loss = computeGrowthAnalytics([
    rec("A549", "2026-12-20T00:00:00Z", 4e5),
    rec("A549", "2026-12-21T00:00:00Z", 8e5, 100, { split_ratio: 1 }),
    rec("A549", "2026-12-22T00:00:00Z", 2e5, 100, { split_ratio: 1 }),
  ]);
  assert.equal(loss.median_td_hours, null);
  assertClose(loss.series[0].points[1].td_hours, 24);
});

// ---------- 4. Inline SVG Growth Curve Renderer ----------

test("renderGrowthSparklineSVG emits valid <svg> with zero NaN across multi, single, empty, and dark theme", () => {
  const analytics = computeGrowthAnalytics([
    {
      id: "a1",
      name: "HEK293 & GFP_P1",
      created_at: "2026-12-20T00:00:00Z",
      analysis: { summary: { concentration_per_ml: 2.0e5, viability_percent: 95, viability_available: true } },
    },
    {
      id: "a2",
      name: "HEK293 & GFP_P2",
      created_at: "2026-12-22T00:00:00Z",
      analysis: { summary: { concentration_per_ml: 8.0e5, viability_percent: 72, viability_available: true } },
    },
    {
      id: "a3",
      name: "HEK293 & GFP_P3",
      created_at: "2026-12-24T00:00:00Z",
      analysis: { summary: { concentration_per_ml: 1.6e6, viability_percent: 55, viability_available: true } },
    },
  ]);

  const cases = [
    renderGrowthSparklineSVG(analytics.series[0], { width: 320, height: 140, theme: "light" }),
    renderGrowthSparklineSVG(analytics, { width: 320, height: 140, theme: "dark" }),
    renderGrowthSparklineSVG(analytics.series[0].points.slice(0, 1), { width: 240, height: 120, theme: "light" }),
    renderGrowthSparklineSVG([], { width: 240, height: 120, theme: "dark" }),
  ];

  for (const svg of cases) {
    assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"), "Must be valid <svg>...</svg>");
    assert.equal(svg.includes("NaN"), false, "SVG must contain zero NaN coordinates");
    assert.equal(svg.includes("Infinity"), false, "SVG must contain zero Infinity coordinates");
    assert.equal(svg.includes("\u2014"), false, "SVG must contain zero em dashes");
  }

  assert.ok(cases[0].includes("&amp;"), "XML escaping expected for '&' in label");
  assert.ok(cases[0].includes("<path ") && cases[0].includes("<circle "), "Multi-point SVG should include path and circles");
  assert.ok(cases[3].includes("No growth data"), "Empty SVG should render fallback text");
});

// ---------- 5. Nuclei Safety, Low-N Uncertainty, Low-Count Advisor & Working Range ----------

test("Nuclei & viability_applicable=false: prevents 20x over-concentration trap and suppresses viability warnings", () => {
  // 5% miscalled live on 1.0e6 nuclei/mL: with cell_line this would look like 50 nuclei/µL (20x spin-down trap!);
  // with cell_profile="nuclei" OR viability_applicable=false, total count is forced so 1,000 nuclei/µL loads directly.
  for (const opts of [
    { cell_profile: "nuclei", viability_percent: 5, use_live_only: true },
    { cell_profile: "nuclei", viability_percent: 0, use_live_only: true },
    { cell_profile: "nuclei", viability_percent: null, use_live_only: true },
    { cell_profile: "cell_line", viability_applicable: false, viability_percent: 5, use_live_only: true },
  ]) {
    const v31 = load({ preset: "3p_v3.1", concentration_per_ml: 1.0e6, target_recovery: 10000, ...opts });
    assert.equal(v31.recommended_action, "ready", JSON.stringify(opts));
    assert.equal(v31.cells_per_ul, 1000);
    assert.equal(v31.cells_to_load, 16500);
    assert.equal(v31.total_cells_to_load, 16500);
    assert.equal(v31.cell_suspension_ul, 16.5);
    assert.equal(v31.diluent_ul, 26.7);
    assert.equal(v31.warnings.length, 0, `unexpected warnings: ${v31.warnings.join("; ")}`);

    const v4 = load({ preset: "gem_x_v4", concentration_per_ml: 1.5e6, target_recovery: 20000, ...opts });
    assert.equal(v4.recommended_action, "ready");
    assert.equal(v4.cell_suspension_ul, 19.3);
    assert.equal(v4.diluent_ul, 17.3);
    assert.equal(v4.warnings.length, 0);

    if (opts.cell_profile === "nuclei") {
      assert.ok(v31.guidance.includes("nuclei"), v31.guidance);
      assert.ok(v31.guidance.includes("nuclei suspension"), v31.guidance);
    }
  }

  // Resuspension plan with nuclei / viability_applicable=false also ignores 5% miscalled viability
  const resup = computeResuspensionPlan({
    concentration_per_ml: 2.0e6,
    current_volume_ml: 1.0,
    viability_percent: 5,
    use_live_only: true,
    cell_profile: "nuclei",
    target_concentration_per_ml: 1.0e6,
  });
  assertClose(resup.effective_concentration_per_ml, 2.0e6);
  assertClose(resup.total_cells, 2.0e6);
  assertClose(resup.resuspend_volume_ml, 2.0);
  assert.equal(resup.can_dilute_directly, true);
  assert.equal(resup.warnings.some((w) => /viability|dead-cell/i.test(w)), false);

  const resupNa = computeResuspensionPlan({
    concentration_per_ml: 2.0e6,
    current_volume_ml: 1.0,
    viability_percent: 0,
    use_live_only: true,
    viability_applicable: false,
    target_concentration_per_ml: 1.0e6,
  });
  assertClose(resupNa.effective_concentration_per_ml, 2.0e6);
  assert.equal(resupNa.warnings.length, 0);
});

test("10x Chromium low-N uncertainty propagation: N=50 at 10,000 target gives ~7,422 to 13,184", () => {
  const lowN = load({ concentration_per_ml: 1.0e6, target_recovery: 10000, included_total: 50 });
  assertClose(lowN.recovery_ci95_low, 7422, 10, "N=50 lower recovery");
  assertClose(lowN.recovery_ci95_high, 13184, 10, "N=50 upper recovery");
  assert.ok(lowN.recovery_uncertainty_note && lowN.recovery_uncertainty_note.includes("counting error only"));
  assert.ok(lowN.warnings.includes(lowN.recovery_uncertainty_note));

  // Explicit concentration_ci95_low/high override is honored directly
  const explicit = load({
    concentration_per_ml: 1.0e6,
    target_recovery: 10000,
    included_total: 40,
    concentration_ci95_low: 7.1e5,
    concentration_ci95_high: 1.36e6,
  });
  assert.equal(explicit.recovery_ci95_low, 7100);
  assert.equal(explicit.recovery_ci95_high, 13600);

  // N >= 100 adds no low-N uncertainty warning
  const okN = load({ concentration_per_ml: 1.0e6, target_recovery: 10000, included_total: 120 });
  assert.equal(okN.recovery_ci95_low, null);
  assert.equal(okN.recovery_ci95_high, null);
  assert.equal(okN.recovery_uncertainty_note, null);
  assert.equal(okN.warnings.length, 0);

  // Nuclei wording on low-N note
  const nucLow = load({
    concentration_per_ml: 1.0e6,
    target_recovery: 10000,
    included_total: 25,
    cell_profile: "nuclei",
  });
  assert.ok(nucLow.recovery_uncertainty_note.includes("nuclei"));
  assert.ok(nucLow.recovery_ci95_low > 6000 && nucLow.recovery_ci95_high > 14000);
});

test("Low-count bench advisor: cheapest-first squares, lower dilution, and spin-down fold", () => {
  // N=25 in 1 mm^2 x 0.1 mm at 2x dilution => conc = 5.0e5 cells/mL, CV = 20%
  const adv = computeLowCountAdvice({
    included_total: 25,
    squares_counted: 1,
    counted_area_mm2: 1.0,
    chamber_depth_mm: 0.1,
    dilution_factor: 2.0,
    concentration_per_ml: 5.0e5,
    current_volume_ml: 1.0,
  });
  assert.equal(adv.needs_advice, true);
  assertClose(adv.current_cv_percent, 20.0, 0.01);
  assert.equal(adv.extra_equal_squares, 3); // Math.ceil(100 / 25) - 1 = 3
  assertClose(adv.concentration_fold, 4.0, 1e-6); // 100 * 1000 * 2 / (1 * 0.1 * 5e5) = 4
  assert.deepEqual(
    adv.options.map((o) => o.kind),
    ["count_more_squares", "lower_dilution", "spin_down"]
  );
  assert.ok(adv.options[0].summary.includes("counting error only"));
  assert.equal(adv.lower_dilution.suggested_dilution_factor, 1.0);
  assert.equal(adv.lower_dilution.expected_count, 50);
  assert.ok(adv.spin_down.resuspension_plan);
  assertClose(adv.spin_down.resuspension_plan.resuspend_volume_ul, 250, 1e-3);
  assert.ok(adv.spin_down.note.includes("concentrated tube") && adv.spin_down.note.includes("loses some"));

  // dilution_factor <= 1.25 omits lower_dilution step
  const noDil = computeLowCountAdvice({
    included_total: 50,
    squares_counted: 1,
    counted_area_mm2: 1.0,
    chamber_depth_mm: 0.1,
    dilution_factor: 1.2,
    concentration_per_ml: 6.0e5,
    current_volume_ml: 1.0,
  });
  assert.equal(noDil.extra_equal_squares, 1);
  assert.equal(noDil.lower_dilution, null);
  assert.deepEqual(
    noDil.options.map((o) => o.kind),
    ["count_more_squares", "spin_down"]
  );

  // N >= 100 needs no advice
  const ok = computeLowCountAdvice({
    included_total: 120,
    squares_counted: 4,
    counted_area_mm2: 4.0,
    chamber_depth_mm: 0.1,
    dilution_factor: 2.0,
    concentration_per_ml: 6.0e5,
  });
  assert.equal(ok.needs_advice, false);
  assert.equal(ok.extra_equal_squares, 0);
  assert.equal(ok.options.length, 0);
});

test("Chamber working range calculator: exact N=30, N=100, and 15% packing upper caution", () => {
  // Neubauer 1x1 mm square, depth 0.1 mm, 2x dilution, 14 µm cells
  const r1 = computeChamberWorkingRange({
    chamber_depth_mm: 0.1,
    counted_area_mm2: 1.0,
    dilution_factor: 2.0,
    median_diameter_um: 14,
  });
  assertClose(r1.n30_cells_per_ml, 6.0e5, 0.1);
  assertClose(r1.n100_cells_per_ml, 2.0e6, 0.1);
  const expectedUpper = (0.15 / (Math.PI * (0.014 / 2) ** 2)) * (1000 / 0.1) * 2.0;
  assertClose(r1.upper_caution_cells_per_ml, expectedUpper, 1.0);
  assert.equal(r1.packing_caution, 0.15);
  assert.equal(r1.note, "Estimated upper limit");

  // 4 corners (4 mm^2) lowers N=30 and N=100 by 4x, while packing density limit stays invariant to counted area
  const r4 = computeChamberWorkingRange({
    chamber_depth_mm: 0.1,
    counted_area_mm2: 4.0,
    dilution_factor: 2.0,
    median_diameter_um: 14,
  });
  assertClose(r4.n30_cells_per_ml, 1.5e5, 0.1);
  assertClose(r4.n100_cells_per_ml, 5.0e5, 0.1);
  assertClose(r4.upper_caution_cells_per_ml, expectedUpper, 1.0);

  // Smaller 7 µm cells allow 4x higher upper packing concentration than 14 µm cells
  const rSmall = computeChamberWorkingRange({
    chamber_depth_mm: 0.1,
    counted_area_mm2: 1.0,
    dilution_factor: 2.0,
    median_diameter_um: 7,
  });
  assertClose(rSmall.upper_caution_cells_per_ml, expectedUpper * 4, 2.0);
});

console.log(`\nAll ${passed} tests passed.`);

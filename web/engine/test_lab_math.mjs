import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  CHROMIUM_PRESETS,
  computeResuspensionPlan,
  computeSingleCellLoading,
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

// ---------- 0. Static constraint check ----------

test("lab-math.js contains zero em dashes", () => {
  const src = readFileSync(join(__dirname, "lab-math.js"), "utf8");
  assert.equal(src.includes("\u2014"), false, "Found prohibited em dash in lab-math.js");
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
  // Target 1e6/mL -> 0.04 mL = 40 uL final -> 40 - 15 = 25 uL buffer to add
  assertClose(plan.effective_concentration_per_ml, 4.0e5, 1e-6);
  assertClose(plan.total_cells, 4.0e4, 1e-6);
  assertClose(plan.resuspend_volume_ml, 0.04, 1e-6);
  assertClose(plan.resuspend_volume_ul, 40, 1e-6);
  assertClose(plan.buffer_to_add_ul, 25, 1e-6);
  assert.equal(plan.can_dilute_directly, false);
  assertClose(plan.direct_add_media_ml, 0, 1e-6);
  assert.equal(plan.full_vials, 0);
  assert.ok(
    plan.warnings.some((w) => w.includes("50 uL")),
    "Expected low resuspension volume (< 50 uL) warning"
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

// ---------- 2. 10x Genomics Chromium Single-Cell Loading ----------

test("10x Chromium presets exported with expected parameters and notes", () => {
  assert.ok(CHROMIUM_PRESETS["3p_v3.1"], "Missing 3p_v3.1 preset");
  assert.ok(CHROMIUM_PRESETS.gem_x_v4, "Missing gem_x_v4 preset");
  assertClose(CHROMIUM_PRESETS["3p_v3.1"].max_sample_volume_ul, 43.2, 1e-6);
  assertClose(CHROMIUM_PRESETS["3p_v3.1"].multiplet_pct_per_1k, 0.8, 1e-6);
  assertClose(CHROMIUM_PRESETS.gem_x_v4.multiplet_pct_per_1k, 0.4, 1e-6);
  assert.ok(CHROMIUM_PRESETS["3p_v3.1"].notes.length > 20);
  assert.ok(CHROMIUM_PRESETS.gem_x_v4.notes.length > 20);
});

test("10x Chromium 3' v3.1: optimal 1,000 cells/uL for 10,000 recovery", () => {
  const res = computeSingleCellLoading({
    concentration_per_ml: 1.0e6,
    viability_percent: 100,
    use_live_only: true,
    target_recovery: 10000,
  });

  assertClose(res.cells_per_ul, 1000, 1e-6, "cells_per_ul");
  assert.equal(res.cells_to_load, 16500);
  assertClose(res.cell_suspension_ul, 16.5, 1e-6, "cell_suspension_ul");
  assertClose(res.water_ul, 26.7, 1e-6, "water_ul");
  assertClose(res.cell_suspension_ul + res.water_ul, 43.2, 1e-6, "total_sample_ul");
  assert.equal(res.feasible, true);
  assert.equal(res.recommended_action, "ready");
  assertClose(res.estimated_multiplet_pct, 8.0, 1e-6, "estimated_multiplet_pct");
  assert.equal(res.warnings.length, 0);
});

test("10x Chromium: too dilute (100 cells/uL) -> infeasible & concentrate", () => {
  const res = computeSingleCellLoading({
    concentration_per_ml: 1.0e5, // 100 cells/uL
    viability_percent: 95,
    use_live_only: false,
    target_recovery: 10000,
    current_volume_ml: 1.0,
  });

  assertClose(res.cells_per_ul, 100, 1e-6);
  assert.equal(res.cells_to_load, 16500);
  assertClose(res.cell_suspension_ul, 165.0, 1e-6);
  assert.equal(res.feasible, false);
  assert.equal(res.recommended_action, "concentrate");
  assertClose(res.recommended_concentration_factor, 10, 1e-6);
  assertClose(res.recommended_resuspend_volume_ul, 100, 1e-6);
  assert.ok(res.warnings.length >= 2);
});

test("10x Chromium: too concentrated (5,000 cells/uL) -> recommends 5x dilution", () => {
  const res = computeSingleCellLoading({
    concentration_per_ml: 5.0e6, // 5,000 cells/uL
    viability_percent: 100,
    use_live_only: true,
    target_recovery: 10000,
  });

  assertClose(res.cells_per_ul, 5000, 1e-6);
  assertClose(res.cell_suspension_ul, 3.3, 1e-6);
  assertClose(res.water_ul, 39.9, 1e-6);
  assert.equal(res.feasible, true);
  assert.equal(res.recommended_action, "dilute");
  assertClose(res.recommended_dilution_factor, 5, 1e-6);
  assert.ok(res.warnings.some((w) => w.includes("700 to 1,200")));
});

test("10x Chromium: GEM-X v4 preset and low-viability warning", () => {
  const res = computeSingleCellLoading({
    concentration_per_ml: 1.0e6,
    viability_percent: 65,
    use_live_only: false,
    target_recovery: 10000,
    preset: "gem_x_v4",
  });

  assert.equal(res.preset, "gem_x_v4");
  assert.equal(res.cells_to_load, 12500);
  assertClose(res.cell_suspension_ul, 12.5, 1e-6);
  assertClose(res.water_ul, 34.1, 1e-6);
  assertClose(res.estimated_multiplet_pct, 4.0, 1e-6);
  assert.equal(res.feasible, true);
  assert.equal(res.recommended_action, "ready");
  assert.ok(res.warnings.some((w) => w.includes("70%")));
});

// ---------- 3. Doubling Time & Growth Curves ----------

test("Prefix normalization strips trailing passage, replicate, day, date, and index tokens", () => {
  assert.equal(normalizeCellLinePrefix("HEK293_01"), "HEK293");
  assert.equal(normalizeCellLinePrefix("HEK293_P4"), "HEK293");
  assert.equal(normalizeCellLinePrefix("HeLa_P10_rep2"), "HeLa");
  assert.equal(normalizeCellLinePrefix("CHO-K1_Day3"), "CHO-K1");
  assert.equal(normalizeCellLinePrefix("A549 (P3)"), "A549");
  assert.equal(normalizeCellLinePrefix("iPSC_2026-12-20"), "iPSC");
});

test("Growth analytics: 2.0e5/mL to 8.0e5/mL over 48 hours -> exact Td = 24.0 h, PD = 2.0", () => {
  const records = [
    {
      id: "r2",
      name: "HEK293_P5",
      created_at: "2026-12-22T10:00:00Z",
      analysis: {
        summary: {
          concentration_per_ml: 8.0e5,
          viability_percent: 96.0,
          viability_available: true,
        },
      },
    },
    // Intentionally out-of-order to test chronological sorting
    {
      id: "r1",
      name: "HEK293_P4",
      created_at: "2026-12-20T10:00:00Z",
      analysis: {
        summary: {
          concentration_per_ml: 2.0e5,
          viability_percent: 94.0,
          viability_available: true,
        },
      },
    },
  ];

  const analytics = computeGrowthAnalytics(records);
  assert.equal(analytics.series_count, 1);
  assert.equal(analytics.total_records, 2);
  assertClose(analytics.median_td_hours, 24.0, 1e-6, "overall median_td_hours");
  assertClose(analytics.mean_viability_percent, 95.0, 1e-6, "mean_viability_percent");
  assertClose(analytics.total_span_hours, 48.0, 1e-6, "total_span_hours");

  const s = analytics.series[0];
  assert.equal(s.prefix, "HEK293");
  assertClose(s.median_td_hours, 24.0, 1e-6);
  assertClose(s.total_cumulative_pd, 2.0, 1e-6);
  assert.equal(s.points.length, 2);
  assertClose(s.points[0].t_hours, 0, 1e-6);
  assertClose(s.points[1].t_hours, 48, 1e-6);
  assertClose(s.points[1].td_hours, 24.0, 1e-6);
  assertClose(s.points[1].population_doublings, 2.0, 1e-6);
  assertClose(s.points[1].cumulative_pd, 2.0, 1e-6);
});

test("Growth analytics: split_ratio, multi-line auto-grouping, prefix filter, and < 1h guard", () => {
  const records = [
    {
      id: "h1",
      name: "HeLa_01",
      created_at: "2026-12-18T08:00:00Z",
      analysis: { summary: { concentration_per_ml: 1.0e6, viability_percent: 92, viability_available: true } },
    },
    {
      // 30 minutes later: should not compute Td
      id: "h1b",
      name: "HeLa_02",
      created_at: "2026-12-18T08:30:00Z",
      analysis: { summary: { concentration_per_ml: 1.05e6, viability_percent: 93, viability_available: true } },
    },
    {
      // 48h after h1b, split 1:4 and back to 1.05e6 -> fold = 4 -> PD = 2, Td = 24h
      id: "h2",
      name: "HeLa_03",
      created_at: "2026-12-20T08:30:00Z",
      split_ratio: 4,
      analysis: { summary: { concentration_per_ml: 1.05e6, viability_percent: 95, viability_available: true } },
    },
    {
      id: "j1",
      name: "Jurkat_P1",
      created_at: "2026-12-19T08:00:00Z",
      analysis: { summary: { concentration_per_ml: 3.0e5, viability_percent: 90, viability_available: true } },
    },
    {
      id: "j2",
      name: "Jurkat_P2",
      created_at: "2026-12-21T08:00:00Z",
      analysis: { summary: { concentration_per_ml: 1.2e6, viability_percent: 91, viability_available: true } },
    },
  ];

  const all = computeGrowthAnalytics(records);
  assert.equal(all.series_count, 2);

  const helaOnly = computeGrowthAnalytics(records, { prefix: "HeLa" });
  assert.equal(helaOnly.series_count, 1);
  const hs = helaOnly.series[0];
  assert.equal(hs.prefix, "HeLa");
  assert.equal(hs.points[1].td_hours, null);
  assertClose(hs.points[2].td_hours, 24.0, 1e-6);
  assertClose(hs.total_cumulative_pd, 2.0, 1e-6);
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

console.log(`\nAll ${passed} tests passed.`);

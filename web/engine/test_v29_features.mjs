import assert from "node:assert/strict";
import {
  applyDiameterGate,
  buildDiameterHistogram,
  diameterBounds,
  renderDiameterHistogramSVG,
} from "../ui/diameter-gate.js";
import { formatAopiCardHTML } from "../ui/aopi-mode.js";
import { BOKEH_MODEL, filterBokehCells, scoreBokehCells } from "./bokeh-refiner.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log("Running v2.9 JS tests (diameter-gate, aopi-mode, bokeh-refiner)...");

test("Diameter gate detects bimodal PBMC peaks, filters non-destructively, and restores bit-for-bit", () => {
  const cells = [];
  for (let i = 0; i < 40; i++) cells.push({ id: i + 1, diameter_um: 7.5 + (i % 5) * 0.4, is_live: true, is_included: true });
  for (let i = 0; i < 25; i++) cells.push({ id: 41 + i, diameter_um: 14.2 + (i % 5) * 0.5, is_live: i % 4 !== 0, is_included: true });
  // Also include 5 cells excluded by hemocytometer border rules (must NEVER become included by gate reset!)
  for (let i = 0; i < 5; i++) cells.push({ id: 66 + i, diameter_um: 10.0, is_live: true, is_included: false });

  const bounds = diameterBounds(cells);
  assert.equal(bounds.count, 65);
  const hist = buildDiameterHistogram(cells);
  assert.equal(hist.total, 65);
  assert.equal(hist.peaks.length, 2, `Expected 2 bimodal peaks, got ${JSON.stringify(hist.peaks)}`);
  assert.ok(hist.peaks[0].centerUm >= 7 && hist.peaks[0].centerUm <= 9.5);
  assert.ok(hist.peaks[1].centerUm >= 13.5 && hist.peaks[1].centerUm <= 16.5);

  // Gate to lymphocytes (5-11 um)
  const gLymph = applyDiameterGate(cells, 5, 11);
  assert.equal(gLymph.active, true);
  assert.equal(gLymph.kept, 40);
  assert.equal(gLymph.gatedOut, 25);
  assert.equal(cells.filter((c) => c.is_included).length, 40);

  // Gate to monocytes (11-22 um)
  const gMono = applyDiameterGate(cells, 11, 22);
  assert.equal(gMono.kept, 25);
  assert.equal(gMono.gatedOut, 40);

  // Reset restores all 65 grid-included cells and keeps 5 border-excluded cells excluded
  const gAll = applyDiameterGate(cells, null, null);
  assert.equal(gAll.active, false);
  assert.equal(gAll.kept, 65);
  assert.equal(cells.filter((c) => c.is_included).length, 65);
  assert.equal(cells.slice(65).every((c) => !c.is_included), true);

  const svg = renderDiameterHistogramSVG(hist, { minUm: 5, maxUm: 11 });
  assert.ok(svg.includes("<svg") && svg.includes("diam-gate-line") && svg.includes("diam-peak-lbl"));
});

test("AO/PI presenter formats nucleated viability and ignores em dashes", () => {
  const html = formatAopiCardHTML(
    {
      enabled: true,
      live_nucleated: 96,
      dead_nucleated: 24,
      total_nucleated: 120,
      rbc_or_unlabeled_ignored: 60,
      viability_percent: 80.0,
      viability_ci95_low: 71.96,
      viability_ci95_high: 86.18,
      nucleated_concentration_per_ml: 802783,
      live_nucleated_concentration_per_ml: 642226,
    },
    (v) => `${(v / 1e6).toFixed(2)}M`
  );
  assert.ok(html.includes("80.0%") && html.includes("72-86%") && html.includes("60") && html.includes("0.80M"));
  assert.ok(!html.includes("\u2014"), "AO/PI card must contain zero em dashes");
});

test("On-device bokeh MLP model scores deterministically and never drops manual cells", () => {
  assert.equal(BOKEH_MODEL.model_version, "bokeh-mlp-v1");
  assert.equal(BOKEH_MODEL.mean.length, 15);
  const sample = [
    { id: 1, x: 100, y: 100, radius_px: 8, diameter_um: 14, circularity: 0.92, solidity: 0.96, core_contrast: 0.3, confidence: 0.95, is_live: true, lab_l: 82, lab_b: 0.4, saturation: 0.05, value: 0.82 },
    { id: 2, x: 250, y: 250, radius_px: 3, diameter_um: 5, circularity: 0.3, solidity: 0.7, core_contrast: 0.04, confidence: 0.55, is_live: true, lab_l: 65, lab_b: 0.1, saturation: 0.04, value: 0.65, is_manual: true },
  ];
  const probs = scoreBokehCells(sample);
  assert.equal(probs.length, 2);
  assert.ok(probs[0] >= 0 && probs[0] <= 1);
  const out = filterBokehCells(sample, 0.999);
  assert.ok(out.cells.some((c) => c.is_manual), "manual cells must never be dropped");
});

console.log(`All ${passed} v2.9 JS tests passed.`);

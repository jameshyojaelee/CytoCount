/**
 * Checks the JavaScript engine against contract/spec.json and contract/math/math_vectors.json, that a count from
 * cached stages is the same as a fresh one, and that slides which are hard to count are counted or flagged.
 * Run with: node web/engine/test_contract.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { inflateSync } from "node:zlib";

import * as Engine from "./cv-core.js";

const {
  CELL_PROFILES, CHAMBER_SPECS, ENGINE_VERSION, GRID_LAYOUTS, RANGE_STATUSES, RANGE_THRESHOLDS, WARNING_CODES,
  DEBUG_LAYER_NAMES, analyzeInStages, analyzeRGBA, buildDebugLayer, computeSeedingPlan, computeStage2LoG, defaultParams,
  dispersionPValue, finalizeDetection, gaussianBlur, mapToSquare, poissonInterval95, prepareStage1, summarizeCounts, wilsonInterval95,
} = Engine;

const readJson = (path) => JSON.parse(readFileSync(new URL(`../../contract/${path}`, import.meta.url), "utf8"));
const spec = readJson("spec.json"), vectors = readJson("math/math_vectors.json");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
  passed += 1;
  console.log(`PASS: ${name}`);
}

const { relative_tolerance: REL, absolute_tolerance: ABS, reported_decimals: DECIMALS } = vectors.comparison;
/** `field` names a value that the engine publishes rounded, which may be off by half a unit of its last decimal. */
function assertClose(actual, expected, label, field = null) {
  if (expected === null) return assert.equal(actual, null, `${label}: expected null, got ${actual}`);
  const rounding = field in DECIMALS ? 0.5 * 10 ** -DECIMALS[field] : 0;
  const allowed = Math.max(REL * Math.abs(expected), ABS) + rounding * (1 + 1e-9);
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= allowed, `${label}: expected ${expected}, got ${actual}`);
}

/** As assert.deepEqual, but names the first difference instead of printing two whole images. */
function assertSame(actual, expected, label) {
  if (isDeepStrictEqual(actual, expected)) return;
  const isObject = (v) => v !== null && typeof v === "object";
  for (const key of isObject(actual) && isObject(expected) ? new Set([...Object.keys(expected), ...Object.keys(actual)]) : []) assertSame(actual[key], expected[key], `${label}.${key}`);
  assert.fail(`${label}: expected ${String(expected).slice(0, 80)}, got ${String(actual).slice(0, 80)}`);
}

// ---------- Painted slides ----------

function randomFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Adds up to `n` cells with radii (px) from `r`, at least `gap` times the sum of the radii apart. */
function scatter(n, { size, r: [least, most], live = 1, gap = 1.05, seed = 1, start = [] }) {
  const random = randomFrom(seed), cells = [...start], margin = 14;
  for (let k = 0; k < n; k++) {
    for (let attempt = 0; attempt < 400; attempt++) {
      const r = least + (most - least) * random(), x = margin + random() * (size - 2 * margin), y = margin + random() * (size - 2 * margin);
      if (cells.some((c) => Math.hypot(c.x - x, c.y - y) < gap * (c.r + r))) continue;
      cells.push({ x, y, r, live: random() < live });
      break;
    }
  }
  return cells;
}

/** `n` clumps of seven touching live cells, one in the middle of the other six. */
function clumps(n, { size, r }) {
  const cells = [], perSide = Math.ceil(Math.sqrt(n));
  for (let k = 0; k < n; k++) {
    const x = ((k % perSide) + 0.5) * (size / perSide), y = (Math.floor(k / perSide) + 0.5) * (size / perSide);
    cells.push({ x, y, r, live: true });
    for (let j = 0; j < 6; j++) cells.push({ x: x + 1.95 * r * Math.cos((j * Math.PI) / 3 + k), y: y + 1.95 * r * Math.sin((j * Math.PI) / 3 + k), r, live: true });
  }
  return cells;
}

/** Live cells with a bright core and a dark rim, dead ones dark blue, on noisy glass. `lines` are ruling positions (px). */
function paint(cells, { size, blur = 0.65, noise = 0.0075, lines = [], blobs = [] }) {
  const planes = [0.83, 0.84, 0.82].map((v) => new Float32Array(size * size).fill(v));
  for (const at of lines) {
    for (let o = -1; o <= 1; o++) {
      for (let k = 0; k < size; k++) for (const p of planes) { p[(Math.round(at) + o) * size + k] *= 0.8; p[k * size + Math.round(at) + o] *= 0.8; }
    }
  }
  const each = (x0, y0, reach, draw) => {
    for (let y = Math.max(0, Math.floor(y0 - reach)); y <= Math.min(size - 1, y0 + reach); y++) {
      for (let x = Math.max(0, Math.floor(x0 - reach)); x <= Math.min(size - 1, x0 + reach); x++) draw(y * size + x, Math.hypot(x - x0, y - y0));
    }
  };
  for (const c of cells) {
    each(c.x, c.y, 1.8 * c.r, (i, dist) => {
      const d = dist / c.r;
      if (c.live) {
        const gain = 1 + 0.24 * Math.exp(-((d / 0.56) ** 2)) - 0.38 * Math.exp(-(((d - 0.88) / 0.2) ** 2));
        for (const p of planes) p[i] = Math.min(1, p[i] * gain);
      } else {
        const inside = Math.max(0, 1 - Math.min(1.5, d / 1.02) ** 3), rim = 0.25 * Math.exp(-(((d - 0.9) / 0.18) ** 2));
        [[0.86, 0.35], [0.68, 0.3], [0.28, 0.2]].forEach(([a, b], k) => { planes[k][i] = Math.max(0.04, planes[k][i] * (1 - 0.62 * (a * inside + b * rim))); });
      }
    });
  }
  for (const b of blobs) each(b.x, b.y, b.r, (i, d) => { if (d < b.r) for (const p of planes) p[i] *= 0.25; });
  const soft = planes.map((p) => gaussianBlur(p, size, size, blur)), random = randomFrom(7), rgba = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const n = (random() + random() - 1) * 2 * noise;
    for (let k = 0; k < 3; k++) rgba[4 * i + k] = Math.round((soft[k][i] + n) * 255);
    rgba[4 * i + 3] = 255;
  }
  return rgba;
}

/** The same slide turned by `deg` and seen through a round eyepiece in a photo of width by height. */
function throughEyepiece(rgba, size, { width, height, deg }) {
  const out = new Uint8ClampedArray(width * height * 4), cos = Math.cos((deg * Math.PI) / 180), sin = Math.sin((deg * Math.PI) / 180);
  const radius = 0.44 * Math.min(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - width / 2, dy = y - height / 2, to = 4 * (y * width + x), light = Math.max(0, Math.min(1, (radius - Math.hypot(dx, dy)) / 6));
      const sx = cos * dx + sin * dy + size / 2, sy = cos * dy - sin * dx + size / 2, x0 = Math.floor(sx), y0 = Math.floor(sy);
      out[to + 3] = 255;
      if (!light || x0 < 0 || y0 < 0 || x0 >= size - 1 || y0 >= size - 1) continue;
      const fx = sx - x0, fy = sy - y0, at = 4 * (y0 * size + x0), below = at + 4 * size;
      for (let k = 0; k < 3; k++) {
        out[to + k] = light * ((1 - fy) * ((1 - fx) * rgba[at + k] + fx * rgba[at + 4 + k]) + fy * ((1 - fx) * rgba[below + k] + fx * rgba[below + 4 + k]));
      }
    }
  }
  return out;
}

const field = (pxPerUm, params = {}) => ({ grid_mode: "free_fov", manual_px_per_micron: pxPerUm, ...params });
const profile = (key) => {
  const { label: _label, beta: _beta, ...params } = CELL_PROFILES[key];
  return { cell_profile: key, ...params };
};

/** Counts a painted slide and matches the cells to the painted ones: how many were found, invented, and labeled right. */
function countSlide(cells, size, params, look = {}) {
  const result = analyzeRGBA(paint(cells, { size, ...look }), size, size, params, false), left = new Set(cells);
  let found = 0, labeled = 0;
  for (const c of result.cells) {
    let best = null, least = Infinity;
    for (const g of left) {
      const d = Math.hypot(g.x - c.x, g.y - c.y);
      if (d < Math.max(3, 0.9 * g.r) && d < least) { best = g; least = d; }
    }
    if (!best) continue;
    left.delete(best);
    found += 1;
    if (best.live === c.is_live) labeled += 1;
  }
  return { ...result, found, invented: result.cells.length - found, labeled };
}

function assertFound({ found, invented, labeled }, cells, { share = 0.97, extra = 0.02 } = {}) {
  assert.ok(found >= share * cells.length, `found ${found} of ${cells.length} cells`);
  assert.ok(invented <= extra * cells.length, `${invented} hits that are no cells, among ${cells.length}`);
  assert.ok(labeled >= 0.98 * found, `${labeled} of ${found} cells labeled correctly`);
}

// ---------- Constants ----------

await test("Constants: chambers, grid modes and cell profiles match the contract", () => {
  assert.equal(ENGINE_VERSION, "2.8.0");
  assert.deepEqual(Object.keys(CHAMBER_SPECS).sort(), Object.keys(spec.chambers).sort());
  for (const [key, chamber] of Object.entries(spec.chambers)) {
    for (const [name, value] of Object.entries(chamber)) assert.deepEqual(CHAMBER_SPECS[key][name] ?? null, value, `${key}.${name}`);
  }
  assert.deepEqual(Object.keys(GRID_LAYOUTS).sort(), Object.keys(spec.grid_modes).sort());
  for (const [key, mode] of Object.entries(spec.grid_modes)) {
    const { n, squareUm, defaults } = GRID_LAYOUTS[key];
    assert.deepEqual({ squares_per_side: n, square_um: squareUm, default_selected_squares: defaults }, mode, key);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(CELL_PROFILES)), spec.cell_profiles);
});

await test("Constants: warning codes, range statuses and thresholds match the contract", () => {
  assert.deepEqual([...WARNING_CODES], spec.warning_codes);
  assert.deepEqual([...RANGE_STATUSES], spec.range_statuses);
  assert.deepEqual({ ...RANGE_THRESHOLDS }, spec.range_thresholds);
  assert.equal(defaultParams().min_focus_score, spec.focus_scale.soft_below);
});

await test("Defaults: cell line profile, 14 µm, viability by Trypan Blue; bad values fall back", () => {
  const { label: _label, beta: _beta, ...cellLine } = spec.cell_profiles.cell_line, params = defaultParams();
  assert.equal(params.cell_profile, "cell_line");
  for (const [name, value] of Object.entries(cellLine)) assert.equal(params[name], value, name);
  const bad = analyzeRGBA(new Uint8ClampedArray(64 * 64 * 4).fill(200), 64, 64, { expected_diameter_um: -3, cell_profile: "no such", stain_semantics: 7, viability_applicable: "x" }, false).params;
  assert.deepEqual([bad.expected_diameter_um, bad.cell_profile, bad.stain_semantics, bad.viability_applicable], [14, "cell_line", "trypan_live_dead", true]);
});

// ---------- Math ----------

await test(`Math: ${vectors.poisson_ci.cases.length} exact Poisson intervals`, () => {
  for (const c of vectors.poisson_ci.cases) {
    const [low, high] = poissonInterval95(c.n);
    assertClose(low, c.low, `${c.id} low`);
    assertClose(high, c.high, `${c.id} high`);
  }
  assert.deepEqual(poissonInterval95(0), [0, -Math.log(0.025)]);
});

await test(`Math: ${vectors.viability_ci.cases.length} Wilson intervals of viability`, () => {
  for (const c of vectors.viability_ci.cases) {
    const interval = wilsonInterval95(c.live, c.live + c.dead);
    if (c.low_percent === null) { assert.equal(interval, null, c.id); continue; }
    assertClose(interval[0], c.low_percent, `${c.id} low`);
    assertClose(interval[1], c.high_percent, `${c.id} high`);
  }
});

await test("Math: border cells belong to one square", () => {
  for (const c of vectors.border_inclusion.cases) for (const p of c.points) assert.equal(mapToSquare(p.x, p.y, { ...c.calibration }) ?? null, p.square, `${c.id} (${p.x}, ${p.y})`);
});

await test(`Math: ${vectors.summarize.cases.length} single photos through summarizeCounts`, () => {
  const isExact = new Set(["squares_counted", "live_count", "dead_count", "total_count", "included_live", "included_dead", "included_total", "viability_available"]);
  for (const c of vectors.summarize.cases) {
    const cells = c.cells.flatMap(({ repeat, ...cell }) => Array.from({ length: repeat }, () => ({ radius_px: 3, ...cell })));
    const summary = summarizeCounts(cells, { ...c.calibration, is_grayscale: c.is_grayscale }, { ...defaultParams(), ...c.params }, c.image_width, c.image_height);
    const indices = (key) => summary.per_square.filter((square) => square[key]).map((square) => square.index);
    const reported = { ...summary, selected_squares: indices("selected"), outlier_squares: indices("is_outlier") };
    for (const [name, value] of Object.entries(c.expected)) {
      const actual = reported[name], label = `${c.id}.${name}`;
      assert.notEqual(actual, undefined, `${label} is missing`);
      if (Array.isArray(value) || isExact.has(name)) assert.deepEqual(actual, value, label);
      else assertClose(actual, value, label, name);
    }
    if (!summary.viability_available) assert.deepEqual([summary.viability_ci95_low, summary.viability_ci95_high], [null, null], c.id);
  }
});

await test(`Math: ${vectors.seeding.cases.length} seeding plans`, () => {
  for (const c of vectors.seeding.cases) {
    const plan = computeSeedingPlan(c.input);
    for (const [name, value] of Object.entries(c.expected)) {
      if (typeof value === "boolean") assert.equal(plan[name], value, `${c.id}.${name}`); else assertClose(plan[name], value, `${c.id}.${name}`, name);
    }
  }
});

/** A summary of n cells of the given diameter (µm) on a 1 mm square, with what the photo showed besides them. */
function summaryOf(n, { diameter = 10, foreground, live = 1, params = {}, calibration = {}, at = () => [500, 500] } = {}) {
  const cells = Array.from({ length: n }, (_, k) => ({ x: at(k)[0], y: at(k)[1], radius_px: diameter / 2, diameter_um: diameter, is_live: k < live * n }));
  const cal = { grid_mode: "single_square_1mm", px_per_micron: 1, origin_x: 0, origin_y: 0, grid_width_px: 1000, grid_height_px: 1000, rotation_deg: 0, is_partial_grid: false, foreground, ...calibration };
  return summarizeCounts(cells, cal, { ...defaultParams(), ...params }, 1000, 1000);
}

await test("Range: every threshold applies from its exact value on", () => {
  const T = spec.range_thresholds, status = (n, options) => summaryOf(n, options).range_status;
  assert.deepEqual([0, 1, T.low_severe_n - 1, T.low_severe_n, T.low_caution_n - 1, T.low_caution_n].map((n) => status(n)),
    ["none", "low_severe", "low_severe", "low_caution", "low_caution", "optimal"]);
  const steps = [
    ["unexplained_pct", T.unexplained_caution_pct, "optimal", "crowded"], ["unexplained_pct", T.unexplained_saturated_pct, "crowded", "saturated"],
    ["occupied_pct", T.occupied_caution_pct, "optimal", "crowded"], ["large_blob_fov_fraction", T.large_blob_saturated_fov, "optimal", "saturated"],
  ];
  for (const [name, limit, below, from] of steps) {
    assert.equal(status(200, { foreground: { [name]: limit * (1 - 1e-9) } }), below, `${name} just below ${limit}`);
    assert.equal(status(200, { foreground: { [name]: limit } }), from, `${name} at ${limit}`);
  }
  const widthFor = (packing) => Math.sqrt((packing * 4e6) / (Math.PI * 1000));
  for (const [limit, below, from] of [[T.packing_caution, "optimal", "crowded"], [T.packing_high, "crowded", "saturated"]]) {
    assert.equal(status(1000, { diameter: widthFor(limit * (1 - 1e-6)) }), below, `packing just below ${limit}`);
    assert.equal(status(1000, { diameter: widthFor(limit * (1 + 1e-6)) }), from, `packing at ${limit}`);
  }
  const packed = summaryOf(1000, { diameter: widthFor(0.3) });
  assert.ok(packed.warning_codes.includes("PACKING_HIGH") && packed.warning_codes.includes("CROWDING_SATURATED"));
  assert.equal(packed.viability_available, false);
});

await test("Range: an empty count on a crowded slide is saturated, and blur comes first", () => {
  const foreground = { unexplained_pct: 40, occupied_pct: 45 }, empty = summaryOf(0, { foreground });
  assert.equal(empty.range_status, "saturated");
  assert.ok(empty.warning_codes.includes("CROWDING_SATURATED") && !empty.warning_codes.includes("LOW_COUNT"));
  assert.notEqual(empty.range_reason, "");
  const few = summaryOf(12, { foreground, live: 0.5 });
  assert.deepEqual([few.range_status, few.viability_available, few.viability_percent, few.viability_ci95_low], ["saturated", false, null, null]);
  assert.ok(!few.warnings.some((w) => /^Low density/.test(w)), "no advice to count more cells on a saturated slide");
  assert.equal(summaryOf(12, { foreground: { ...foreground, is_blurred: true } }).range_status, "low_severe");
});

await test("Uneven squares: flagged at p < 0.01, from four squares with five cells each", () => {
  assertClose(dispersionPValue([5, 5, 5, 5], [1, 1, 1, 1]), 1, "even squares");
  assert.equal(dispersionPValue([5, 5, 20], [1, 1, 1]), null, "three squares");
  assert.equal(dispersionPValue([4, 4, 4, 4], [1, 1, 1, 1]), null, "four cells per square");
  // Chi-square of 10, 20, 30, 40 is 20 with 3 degrees of freedom: p = 0.000169742 (scipy.stats.chi2.sf).
  assert.ok(Math.abs(dispersionPValue([10, 20, 30, 40], [1, 1, 1, 1]) - 0.00016974243555282632) < 1e-9);
  const corners = [[100, 100], [900, 100], [100, 900], [900, 900]], full = { grid_mode: "full_grid_3mm", px_per_micron: 1 / 3 };
  const spread = (counts) => summaryOf(counts.reduce((a, b) => a + b), { calibration: full, at: (k) => { let i = 0; while (k >= counts[i]) k -= counts[i++]; return corners[i]; } });
  assert.ok(spread([10, 20, 30, 40]).warning_codes.includes("UNEVEN_SQUARES"));
  assert.ok(!spread([25, 24, 26, 25]).warning_codes.includes("UNEVEN_SQUARES"));
});

// ---------- Contract images ----------

/** An 8-bit PNG without interlacing, as the contract images are, as { rgba, width, height }. */
function decodePng(file) {
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20), channels = { 0: 1, 2: 3, 6: 4 }[file[25]];
  assert.ok(file[24] === 8 && channels && file[28] === 0, "unsupported kind of PNG");
  const parts = [];
  for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at)) {
    if (file.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
  }
  const data = inflateSync(Buffer.concat(parts)), stride = width * channels, out = new Uint8Array(stride * height);
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    const filter = data[y * (stride + 1)];
    for (let k = 0; k < stride; k++) {
      const i = y * stride + k, left = k >= channels ? out[i - channels] : 0, up = y ? out[i - stride] : 0, corner = y && k >= channels ? out[i - stride - channels] : 0;
      const guess = left + up - corner, [a, b, c] = [left, up, corner].map((v) => Math.abs(guess - v));
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      out[i] = data[y * (stride + 1) + 1 + k] + [0, left, up, (left + up) >> 1, paeth][filter];
    }
  }
  for (let i = 0; i < width * height; i++) for (let k = 0; k < (channels < 3 ? 3 : channels); k++) rgba[4 * i + k] = out[i * channels + (channels < 3 ? 0 : k)];
  return { rgba, width, height };
}

const { fixtures } = readJson("images/manifest.json");
await test(`Images: range, quality and viability of the ${fixtures.length} contract images are as expected`, () => {
  for (const { id, filename, params, expected } of fixtures) {
    const { rgba, width, height } = decodePng(readFileSync(new URL(`../../contract/images/${filename}`, import.meta.url)));
    const { summary, quality } = analyzeRGBA(rgba, width, height, params, false);
    assert.equal(summary.range_status, expected.range_status_expected, id);
    assert.ok(expected.qc_status_allowed.includes(quality.qc_status), `${id}: ${quality.qc_status}`);
    assert.equal(summary.viability_available, expected.viability_available, `${id}: viability`);
    assert.equal(quality.warning_codes.includes("FOCUS_FAIL"), quality.focus_score < spec.focus_scale.fail_below, `${id}: focus`);
  }
});

// ---------- Hard slides ----------

const codesOf = (result) => result.quality.warning_codes;

await test("Crowded: ~3,000 dead cells per mm² are saturated, never a low count that passes", () => {
  const size = 500, cells = scatter(750, { size, r: [5.8, 7.5], live: 0, gap: 0.8, seed: 3 });
  assert.equal(cells.length, 750);
  const result = countSlide(cells, size, field(1)), { summary, quality } = result;
  assert.equal(summary.range_status, "saturated");
  assert.ok(codesOf(result).includes("CROWDING_SATURATED"));
  assert.notEqual(quality.qc_status, "pass");
  assert.deepEqual([summary.viability_available, summary.viability_percent], [false, null]);
  assert.ok(summary.unexplained_pct >= 10, `${summary.unexplained_pct}% unexplained`);
  assert.ok(result.found >= 0.9 * cells.length, `found ${result.found} of ${cells.length} cells`);
  assert.ok(result.cells.filter((c) => c.is_live).length <= 0.01 * cells.length, "gaps between dead cells are not live cells");
});

await test("Crowded: resolved cells at 500 per mm² and an empty field are not", () => {
  const size = 500, cells = scatter(125, { size, r: [5.8, 7.5], live: 0.8, seed: 3 }), result = countSlide(cells, size, field(1));
  assertFound(result, cells);
  assert.equal(result.summary.range_status, "optimal");
  assert.ok(result.summary.unexplained_pct < 1);
  const blank = countSlide([], size, field(1));
  assert.deepEqual([blank.cells.length, blank.summary.range_status, blank.summary.viability_percent], [0, "none", null]);
});

await test("Crowded: a strongly blurred slide is judged by its focus alone", () => {
  const size = 500, result = countSlide(scatter(750, { size, r: [5.8, 7.5], live: 0, gap: 0.8, seed: 3 }), size, field(1), { blur: 4 });
  assert.ok(codesOf(result).includes("FOCUS_FAIL"), codesOf(result).join());
  assert.ok(result.summary.unexplained_pct >= 10, "a slide that would be saturated if it were sharp");
  assert.ok(!codesOf(result).includes("CROWDING_SATURATED"));
  assert.equal(result.quality.qc_status, "fail");
  // Stain cannot be told from shade in a blur, also when the scale is in doubt.
  assert.deepEqual([result.summary.viability_available, result.summary.viability_percent], [false, null]);
  const { cells, calibration, params } = result, again = summarizeCounts(cells, { ...calibration, scale_ambiguous: true }, params, size, size);
  assert.deepEqual([again.viability_available, again.warning_codes.includes("VIABILITY_UNAVAILABLE")], [false, true]);
});

await test("Dye: a dark area that fills over 5% of the view withholds viability", () => {
  const size = 600, cells = scatter(60, { size: 300, r: [6, 7.5], live: 0.8, seed: 3 });
  const result = countSlide(cells, size, field(1), { blobs: [{ x: 430, y: 430, r: 95 }] });
  assert.ok(result.summary.large_blob_fov_fraction >= 0.05, `${result.summary.large_blob_fov_fraction}`);
  assert.ok(codesOf(result).includes("LARGE_AREA_IGNORED") && codesOf(result).includes("CROWDING_SATURATED"));
  assert.equal(result.summary.viability_available, false);
});

await test("Sizes: 7 and 15 µm cells on one slide are all counted", () => {
  const size = 700;
  for (const pxPerUm of [1, 1.5]) {
    for (const params of [{}, profile("pbmc_mixed")]) {
      const large = scatter(36, { size, r: [7 * pxPerUm, 8 * pxPerUm], live: 0.85, gap: 1.25, seed: 5 });
      const cells = scatter(84, { size, r: [3.4 * pxPerUm, 4 * pxPerUm], live: 0.85, gap: 1.25, seed: 6, start: large });
      assertFound(countSlide(cells, size, field(pxPerUm, params)), cells);
    }
  }
});

await test("Clumps: every cell of compact clumps of seven is counted, with and without single cells", () => {
  const size = 600;
  for (const pxPerUm of [1, 0.6]) {
    const r = 7 * pxPerUm;
    for (const n of [1, 16]) {
      const cells = clumps(n, { size, r });
      assertFound(countSlide(cells, size, field(pxPerUm)), cells);
    }
    const cells = scatter(20, { size, r: [0.9 * r, 1.1 * r], gap: 1.5, seed: 1, start: clumps(9, { size, r }) });
    assertFound(countSlide(cells, size, field(pxPerUm)), cells);
  }
});

await test("Few cells: single cells are counted, without halos", () => {
  const size = 400;
  for (const n of [1, 5, 15]) {
    const cells = scatter(n, { size, r: [6, 8], seed: n }), result = countSlide(cells, size, field(1));
    assert.deepEqual([result.found, result.invented], [n, 0]);
    assert.ok(codesOf(result).includes("LOW_COUNT"));
  }
});

await test("Close up: whole cells are counted with wide size limits, however many pixels they have", () => {
  const size = 900;
  for (const pxPerUm of [2, 2.6]) {
    const cells = scatter(40, { size, r: [6.5 * pxPerUm, 8 * pxPerUm], live: 0.8, gap: 1.4, seed: 7 });
    for (const [least, most] of [[4, 24], [6, 34], [8, 36]]) {
      assertFound(countSlide(cells, size, field(pxPerUm, { min_cell_diameter_um: least, max_cell_diameter_um: most }), { blur: pxPerUm * 0.65 }), cells);
    }
  }
});

await test("Small cells: a warning below 6.5 px, and no viability below 5.5 px", () => {
  const size = 500, at = (pxPerUm) => countSlide(scatter(60, { size, r: [6.5 * pxPerUm, 7.5 * pxPerUm], live: 0.8, seed: 4 }), size, field(pxPerUm));
  const [fine, small, tiny] = [0.5, 0.42, 0.38].map(at); // 7.0, 5.9 and 5.3 px
  assert.deepEqual([fine, small, tiny].map((r) => codesOf(r).includes("SMALL_CELL_RES")), [false, true, true]);
  assert.deepEqual([fine, small, tiny].map((r) => r.summary.viability_available), [true, true, false]);
  assert.deepEqual([tiny.summary.viability_percent, codesOf(tiny).includes("VIABILITY_UNAVAILABLE")], [null, true]);
});

await test("Nuclei: stained and unstained ones are counted, and viability is not a question", () => {
  const size = 500, cells = scatter(100, { size, r: [4.8, 6.6], live: 0.4, seed: 9 }), result = countSlide(cells, size, field(1.2, profile("nuclei")));
  assertFound(result, cells);
  const { summary } = result;
  assert.equal(summary.included_total, result.cells.length);
  assert.deepEqual([summary.viability_applicable, summary.viability_available, summary.viability_percent, summary.viability_ci95_low], [false, false, null, null]);
  assert.ok(!codesOf(result).includes("VIABILITY_UNAVAILABLE"));
  assert.ok(!result.quality.warnings.some((w) => /viab|dead|live/i.test(w)), result.quality.warnings.join(" "));
});

// ---------- Cached stages ----------

const SIZE = 800, WIDTH = 940, HEIGHT = 800;
const ruled = paint(scatter(220, { size: SIZE, r: [4.2, 5.4], live: 0.75, gap: 1.3, seed: 21 }), { size: SIZE, lines: [40, 220, 400, 580, 760] });
const eyepiece = throughEyepiece(ruled, SIZE, { width: WIDTH, height: HEIGHT, deg: 4 });
const BASE = { max_processing_dim: 900 }; // below the size of the photo, so the eyepiece view is cut out
const STEPS = [
  ["sensitivity", { sensitivity: 0.7 }], ["blue threshold", { sensitivity: 0.7, blue_excess_threshold: 0.12 }],
  ["smallest cell", { min_cell_diameter_um: 8 }], ["largest cell and sensitivity", { min_cell_diameter_um: 8, max_cell_diameter_um: 26, sensitivity: 0.4 }],
  ["5×5 grid", { grid_mode: "center_5x5_1mm" }], ["whole view at a set scale", { grid_mode: "free_fov", manual_px_per_micron: 0.72 }], ["back to the start", {}],
];
const withoutTimings = ({ timings_ms: _timings, ...result }) => result;

/** One hash of every number and text in the maps and lists of both stages, to see whether anything wrote to them. */
function fingerprint(value) {
  const hash = createHash("sha1"), seen = new Set();
  const walk = (v) => {
    if (ArrayBuffer.isView(v)) hash.update(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    else if (v && typeof v === "object") {
      if (seen.has(v)) return;
      seen.add(v);
      for (const key of Object.keys(v)) { hash.update(key); walk(v[key]); }
    } else hash.update(`${v};`);
  };
  walk(value);
  return hash.digest("hex");
}

await test(`Cache: ${STEPS.length} changed settings on a tilted eyepiece slide give what a fresh count gives, bit for bit`, () => {
  let stages = analyzeInStages(eyepiece, WIDTH, HEIGHT, BASE);
  assert.ok(stages.s1.crop && stages.result.calibration.auto_detected && Math.abs(stages.result.calibration.rotation_deg) > 2, "cut out, with the tilted grid found");
  assert.ok(stages.result.cells.length > 80);
  assertSame(withoutTimings(stages.result), withoutTimings(analyzeRGBA(eyepiece, WIDTH, HEIGHT, BASE, false)), "first count");
  assert.equal(stages.s1.crop.rgba, undefined, "the pixels are not kept");
  for (const [name, change] of STEPS) {
    const params = { ...BASE, ...change }, before = stages, untouched = fingerprint([before.s1, before.s2]);
    stages = analyzeInStages(null, WIDTH, HEIGHT, params, true, before);
    assert.ok(stages, `${name}: no pixels needed`);
    assert.equal(fingerprint([before.s1, before.s2]), untouched, `${name}: the cached stages are not written to`);
    const fresh = analyzeRGBA(eyepiece, WIDTH, HEIGHT, params, true);
    assertSame(withoutTimings(stages.result), withoutTimings(fresh), name);
    const { summary } = stages.result, again = summarizeCounts(structuredClone(fresh.cells), structuredClone(fresh.calibration), fresh.params, WIDTH, HEIGHT);
    assertSame(again, summary, `${name}: summarizeCounts alone`);
  }
});

await test("Cache: only what a setting changes is done again", () => {
  const first = analyzeInStages(eyepiece, WIDTH, HEIGHT, BASE);
  const again = (change) => analyzeInStages(null, WIDTH, HEIGHT, { ...BASE, ...change }, false, first);
  const recount = again({ sensitivity: 0.7 }), sizes = again({ min_cell_diameter_um: 8 }), grid = again({ grid_mode: "center_5x5_1mm" });
  assert.ok(recount.s1 === first.s1 && recount.s2 === first.s2);
  assert.ok(sizes.s1 === first.s1 && sizes.s2 !== first.s2);
  assert.ok(grid.s1 !== first.s1 && grid.s1.prep === first.s1.prep);
  assert.equal(again({ max_processing_dim: 700 }), null, "another working size needs the pixels");
});

await test("Stages: prepareStage1, computeStage2LoG and finalizeDetection add up to analyzeRGBA", () => {
  const s1 = prepareStage1(eyepiece, WIDTH, HEIGHT, BASE), s2 = computeStage2LoG(s1, BASE), whole = analyzeRGBA(eyepiece, WIDTH, HEIGHT, BASE);
  assertSame(withoutTimings(finalizeDetection(s1, s2, BASE, true)), withoutTimings(whole), "stages");
  assert.deepEqual(Object.keys(whole.debug_layers), DEBUG_LAYER_NAMES);
  for (const name of DEBUG_LAYER_NAMES) assertSame(buildDebugLayer(s1, s2, name), whole.debug_layers[name], name);
  assert.throws(() => buildDebugLayer(s1, s2, "constructor"), /Unknown debug layer/);
});

// ---------- Worker ----------

await test("Worker: analyze, recount, debug layers, one cached photo, focus stack", async () => {
  let answer = null;
  // Moves the listed buffers as postMessage does, so moving one that the cache still needs would show.
  globalThis.self = { postMessage: (message, transfer) => { answer = structuredClone(message, { transfer }); } };
  await import("./worker.js");
  const ask = (type, payload, id = 7) => { answer = null; globalThis.self.onmessage({ data: { id, type, payload } }); assert.equal(answer.id, id); return answer; };
  const photo = (params, more) => ({ buffer: eyepiece.slice().buffer, width: WIDTH, height: HEIGHT, params, ...more });

  const plain = ask("analyze", photo(BASE));
  assert.ok(plain.ok && plain.data === undefined, "read as { result } by app.js");
  assert.deepEqual(Object.keys(plain.result.debug_layers), [], "no debug layers unless asked for");
  assert.deepEqual(Object.keys(ask("analyze", photo(BASE, { returnDebug: true })).result.debug_layers), DEBUG_LAYER_NAMES);
  const isMiss = (reply) => reply.ok && reply.cacheMiss === true && reply.data.cacheMiss === true && !reply.result;
  assert.ok(isMiss(ask("recount", { imageId: "a", params: BASE })), "nothing is cached without an imageId");
  assert.ok(isMiss(ask("recount", { params: BASE })));

  assertSame(withoutTimings(ask("analyze", photo(BASE, { imageId: "a" })).result), withoutTimings(plain.result), "with an imageId");
  for (const [name, change] of [STEPS[0], STEPS[3], STEPS[4]]) {
    const params = { ...BASE, ...change }, reply = ask("recount", { imageId: "a", params });
    assertSame(withoutTimings(reply.result), withoutTimings(analyzeRGBA(eyepiece, WIDTH, HEIGHT, params, false)), name);
  }
  assert.ok(isMiss(ask("recount", { imageId: "a", params: { ...BASE, max_processing_dim: 700 } })));
  ask("recount", { imageId: "a", params: BASE });
  const layers = analyzeRGBA(eyepiece, WIDTH, HEIGHT, BASE).debug_layers;
  for (const name of [...DEBUG_LAYER_NAMES, DEBUG_LAYER_NAMES[0]]) {
    const reply = ask("get_debug_layer", { imageId: "a", layer: name });
    assertSame(reply.data.layer, layers[name], name);
    assertSame(reply.layer, layers[name], name);
  }
  assert.match(ask("get_debug_layer", { imageId: "a", layer: "nope" }).error, /Unknown debug layer/);

  const demo = ask("demo", { name: "blank_control", params: {}, imageId: "b" });
  assert.equal(demo.result.summary.included_total, 0);
  assert.equal(demo.imageBuffer.byteLength, demo.width * demo.height * 4);
  assert.deepEqual(Object.keys(demo.result.debug_layers), []);
  assert.ok(isMiss(ask("recount", { imageId: "a", params: BASE })) && isMiss(ask("get_debug_layer", { imageId: "a", layer: "blue_map" })), "a new photo replaces the last one");
  assert.ok(ask("recount", { imageId: "b", params: {} }).result);

  assert.match(ask("analyze", { ...photo(BASE), width: 5 }).error, /does not match its size/);
  assert.match(ask("nothing", {}).error, /Unknown task/);
  const frame = (blur) => ({ rgba: paint(scatter(20, { size: 160, r: [6, 8], seed: 2 }), { size: 160, blur }), width: 160, height: 160 });
  const fused = ask("fuse_focus_stack", { frames: [frame(0.6), frame(2)] });
  assert.ok(fused.ok, fused.error);
  assert.deepEqual([fused.data.width, fused.data.height, fused.data.rgba.length], [160, 160, 160 * 160 * 4]);
  assert.equal(ask("fuse_focus_stack", { frames: [] }).ok, false);
});

await test("Small-cell profiles keep up to 2400 px working resolution instead of downscaling to 1200 px", () => {
  // 2000x2000 plain frame: Cell Line scales down to 1200 px, while PBMC / Small / Nuclei stay native (2000 px)
  const w = 2000, h = 2000, rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 210; rgba[i + 1] = 212; rgba[i + 2] = 208; rgba[i + 3] = 255; }
  const pbmc = prepareStage1(rgba, w, h, { grid_mode: "free_fov", manual_px_per_micron: 1.0, cell_profile: "pbmc_mixed", expected_diameter_um: 7.5 });
  assert.equal(pbmc.prep.w, 2000);
  assert.equal(pbmc.prep.scale, 1);
  // Explicit lower max_processing_dim is still respected
  const capped = prepareStage1(rgba, w, h, { grid_mode: "free_fov", manual_px_per_micron: 1.0, cell_profile: "pbmc_mixed", expected_diameter_um: 7.5, max_processing_dim: 900 });
  assert.equal(capped.prep.w, 900);
  // Standard Cell Line still uses the 1200 px budget
  const line = prepareStage1(rgba, w, h, { grid_mode: "free_fov", manual_px_per_micron: 1.0, cell_profile: "cell_line", expected_diameter_um: 14.0 });
  assert.equal(line.prep.w, 1200);
});

console.log(`All ${passed} contract tests passed.`);

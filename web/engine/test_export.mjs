import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildBulkHistoryCSV,
  buildDetectionsCSV,
  buildEmailExport,
  buildHistoryShareText,
  buildMailtoURL,
  buildPDFBlob,
  buildShareSummaryText,
  buildSummaryCSV,
  canShareFiles,
  effectiveQuality,
  ENGINE_VERSION,
  formatConcPlain,
  openMailto,
  poolBlocker,
  poolReplicateRecords,
  RANGE_STATUSES,
  renderAnnotatedCanvas,
  replicateNotes,
  resolveVerdict,
  safeFilename,
  SATURATED_POOL_BLOCKER,
  SATURATED_WARNING,
  shareOrDownloadFile,
  studentT95,
  VERDICT_PRIORITY,
  viabilityOf,
  WARNING_CODES,
  wilsonInterval95,
} from "../export.js";

const readRepo = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const SPEC = JSON.parse(readRepo("contract/spec.json"));
const MATH = JSON.parse(readRepo("contract/math/math_vectors.json"));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${err?.stack || err}`);
    failed++;
  }
}

function makeBrightfieldAnalysis(overrides = {}) {
  return {
    image_width: 1600,
    image_height: 1200,
    created_at: "2026-12-24T12:00:00.000Z",
    params: { chamber_type: "fuchs_rosenthal", dilution_factor: 2, min_focus_score: 25 },
    calibration: {
      px_per_micron: 0.4965,
      auto_detected: true,
      scale_estimated: false,
      grid_mode: "single_square_1mm",
      is_partial_grid: false,
      ...overrides.calibration,
    },
    quality: {
      qc_status: "pass",
      focus_score: 68,
      glare_ratio: 0.01,
      warnings: [],
      ...overrides.quality,
    },
    summary: {
      included_live: 110,
      included_dead: 27,
      included_total: 137,
      live_count: 110,
      dead_count: 27,
      total_count: 137,
      viability_percent: 80.29,
      viability_available: true,
      concentration_per_ml: 1370000,
      concentration_ci95_low: 1140000,
      concentration_ci95_high: 1600000,
      poisson_cv_percent: 8.54,
      mean_per_large_square: 137,
      squares_counted: 1,
      counted_area_mm2: 1.0,
      dilution_factor: 2,
      chamber_type: "fuchs_rosenthal",
      custom_depth_mm: null,
      grid_mode: "single_square_1mm",
      density_status: "optimal",
      warnings: [],
      ...overrides.summary,
    },
  };
}

function makeFluorescenceAnalysis({ scaleKnown = true } = {}) {
  return {
    image_width: 1600,
    image_height: 1200,
    created_at: "2026-12-24T12:00:00.000Z",
    params: { chamber_type: "countess_3", dilution_factor: 1 },
    calibration: { px_per_micron: scaleKnown ? 1.148 : 0, scale_estimated: !scaleKnown },
    quality: { qc_status: "pass", warnings: [] },
    summary: {
      concentration_per_ml: scaleKnown ? 850000 : 0,
      counted_area_mm2: scaleKnown ? 1.2 : 0,
      dilution_factor: 1,
      chamber_type: "countess_3",
      fluorescence: {
        total: 120,
        scale_known: scaleKnown,
        has_brightfield: true,
        channels: ["GFP", "RFP"],
        by_channel: {
          GFP: { positive: 60, percent: 50.0, concentration_per_ml: scaleKnown ? 425000 : 0 },
          RFP: { positive: 24, percent: 20.0, concentration_per_ml: scaleKnown ? 170000 : 0 },
        },
        negative: { positive: 48, percent: 40.0 },
        coexpression: [],
        info: {},
        thresholds: {},
      },
    },
  };
}

console.log("Running export & mobile share tests...");

await test("formatConcPlain handles normal, zero, scientific, and invalid values", () => {
  assert.equal(formatConcPlain(0), "0");
  assert.equal(formatConcPlain(45000), "45,000");
  assert.equal(formatConcPlain(1460000), "1.46e6");
  assert.equal(formatConcPlain(NaN), "--");
  assert.equal(formatConcPlain(-10), "--");
  assert.equal(formatConcPlain(Infinity), "--");
});

await test("buildShareSummaryText formats brightfield passing count with metadata", () => {
  const txt = buildShareSummaryText(makeBrightfieldAnalysis(), {
    sampleName: "HEK293FT_P12",
    project: "CRISPR screen",
    operator: "JL",
    notes: "Post-trypsin 3 min",
  });
  assert.match(txt, /Sample: HEK293FT_P12/);
  assert.match(txt, /1\.37e6 cells\/mL \(137 counted: 110 live, 27 dead\)/);
  assert.match(txt, /Viability: 80\.3%/);
  assert.match(txt, /Chamber: Fuchs-Rosenthal \(0\.2 mm\) \| Dilution: 2x \| Area: 1\.000 mm2/);
  assert.match(txt, /QC: PASS/);
  assert.match(txt, /Project: CRISPR screen \| Operator: JL/);
  assert.match(txt, /Notes: Post-trypsin 3 min/);
  assert.equal(txt.includes("\u2014"), false);
});

await test("buildShareSummaryText flags uncalibrated estimates honestly", () => {
  const analysis = makeBrightfieldAnalysis({
    calibration: { scale_estimated: true, auto_detected: false },
    quality: { qc_status: "fail", warnings: ["Grid not found"] },
  });
  const txt = buildShareSummaryText(analysis, { sampleName: "NoGrid" });
  assert.match(txt, /ESTIMATE - grid not found/);
  assert.match(txt, /QC: FAIL \(grid not found; align scale before using concentration\)/);
});

await test("buildShareSummaryText omits live/dead split for grayscale and blank slides", () => {
  const gray = makeBrightfieldAnalysis({
    summary: { viability_available: false, included_total: 80, included_live: 80, included_dead: 0 },
  });
  const grayTxt = buildShareSummaryText(gray, { sampleName: "Mono" });
  assert.match(grayTxt, /80 cells counted, grayscale/);
  assert.match(grayTxt, /Viability: N\/A \(grayscale\)/);

  const blank = makeBrightfieldAnalysis({
    summary: { included_total: 0, included_live: 0, included_dead: 0, concentration_per_ml: 0, viability_percent: 0 },
  });
  const blankTxt = buildShareSummaryText(blank, { sampleName: "Blank" });
  assert.match(blankTxt, /0 cells\/mL \(0 cells counted\)/);
  assert.match(blankTxt, /Viability: N\/A$/m);
});

await test("buildShareSummaryText includes high-density dilution note", () => {
  const dense = makeBrightfieldAnalysis({
    summary: { density_status: "high", mean_per_large_square: 265, included_total: 265 },
  });
  const txt = buildShareSummaryText(dense, { sampleName: "Dense" });
  assert.match(txt, /High density \(265\/sq\); consider diluting/);
});

await test("buildShareSummaryText formats scaled and unscaled fluorescence sets", () => {
  const scaled = buildShareSummaryText(makeFluorescenceAnalysis({ scaleKnown: true }), { sampleName: "Fl_A" });
  assert.match(scaled, /8\.50e5 cells\/mL \(120 total cells\)/);
  assert.match(scaled, /GFP\+: 50\.0% \(60\/120\)/);
  assert.match(scaled, /RFP\+: 20\.0% \(24\/120\)/);
  assert.match(scaled, /Unlabeled: 40\.0% \(48\/120\)/);

  const unscaled = buildShareSummaryText(makeFluorescenceAnalysis({ scaleKnown: false }), { sampleName: "Fl_B" });
  assert.match(unscaled, /Concentration: Scale not set \(120 total cells\)/);
});

await test("buildHistoryShareText previews up to 5 records and summarizes overflow", () => {
  assert.equal(buildHistoryShareText([]), "");
  const records = Array.from({ length: 7 }, (_, i) => ({
    name: `HEK_${i + 1}`,
    analysis: makeBrightfieldAnalysis({
      calibration: i === 1 ? { scale_estimated: true } : {},
      summary: { concentration_per_ml: (i + 1) * 500000 },
    }),
  }));
  const txt = buildHistoryShareText(records);
  assert.match(txt, /^CytoCount History \(7 counts\)/);
  assert.match(txt, /- HEK_1: 5\.00e5\/mL, 80\.3% viable/);
  assert.match(txt, /- HEK_2: 1\.00e6\/mL \(est\), 80\.3% viable/);
  assert.match(txt, /\.\.\. and 2 more in attached CSV$/);
});

await test("buildEmailExport builds encoded mailto URL with summary and CSV without BOM", () => {
  const analysis = makeBrightfieldAnalysis();
  const { subject, body, url } = buildEmailExport(analysis, { sampleName: "HEK #1 & P2" });
  assert.equal(subject, "CytoCount: HEK #1 & P2");
  assert.match(body, /Sample: HEK #1 & P2/);
  assert.match(body, /Summary CSV:\ntimestamp_utc,sample_name,/);
  assert.equal(body.includes("\uFEFF"), false);
  assert.ok(url.startsWith("mailto:?subject=CytoCount%3A%20HEK%20%231%20%26%20P2&body="));
});

await test("buildMailtoURL caps huge bodies cleanly", () => {
  const url = buildMailtoURL({ subject: "Long", body: "A".repeat(4000), maxBodyChars: 400 });
  const decoded = decodeURIComponent(url.split("&body=")[1]);
  assert.ok(decoded.length <= 400);
  assert.match(decoded, /truncated; use Share CSV for full file/);
});

await test("openMailto rejects non-mailto schemes and clicks temporary anchor", () => {
  assert.throws(() => openMailto("javascript:alert(1)", {}), /Invalid mailto URL/);
  assert.throws(() => openMailto("https://example.com", {}), /Invalid mailto URL/);

  let clickedHref = null;
  let removed = false;
  const fakeDoc = {
    body: {
      appendChild(el) { this.last = el; },
    },
    createElement(tag) {
      assert.equal(tag, "a");
      return {
        style: {},
        click() { clickedHref = this.href; },
        remove() { removed = true; },
      };
    },
  };
  openMailto("mailto:?subject=Test&body=Hi", fakeDoc);
  assert.equal(clickedHref, "mailto:?subject=Test&body=Hi");
  assert.equal(removed, true);
});

await test("canShareFiles checks navigator.canShare with clean base MIME", () => {
  assert.equal(canShareFiles(null), false);
  assert.equal(canShareFiles({}), false);
  let seenType = null;
  const nav = {
    share: async () => {},
    canShare: ({ files }) => {
      seenType = files[0].type;
      return seenType === "text/csv";
    },
  };
  assert.equal(canShareFiles(nav, "s.csv", "text/csv;charset=utf-8"), true);
  assert.equal(seenType, "text/csv");
});

await test("shareOrDownloadFile uses native share with clean File MIME and skips download", async () => {
  const sharedPayloads = [];
  let downloaded = false;
  const nav = {
    canShare: (p) => Boolean(p.files?.length),
    share: async (p) => { sharedPayloads.push(p); },
  };
  const blob = new Blob(["\uFEFFa,b\n1,2\n"], { type: "text/csv;charset=utf-8" });
  const res = await shareOrDownloadFile(blob, "../../HEK:293*<p5>.csv", {
    title: "CytoCount: HEK",
    text: "Sample: HEK",
    nav,
    download: () => { downloaded = true; },
  });
  assert.equal(res.method, "share");
  assert.equal(downloaded, false);
  assert.equal(sharedPayloads.length, 1);
  const f = sharedPayloads[0].files[0];
  assert.equal(f.type, "text/csv");
  assert.equal(f.name, safeFilename("../../HEK:293*<p5>.csv"));
  assert.equal(sharedPayloads[0].title, "CytoCount: HEK");
  assert.equal(sharedPayloads[0].text, "Sample: HEK");
});

await test("shareOrDownloadFile handles iOS Safari quirk where files+text is rejected by canShare", async () => {
  const sharedPayloads = [];
  const nav = {
    canShare: (p) => Boolean(p.files?.length && !p.text && !p.title),
    share: async (p) => { sharedPayloads.push(p); },
  };
  const blob = new Blob(["a,b\n1,2\n"], { type: "text/csv;charset=utf-8" });
  const res = await shareOrDownloadFile(blob, "sample_summary.csv", {
    title: "Title",
    text: "Body",
    nav,
    download: () => { throw new Error("should not download"); },
  });
  assert.equal(res.method, "share");
  assert.deepEqual(Object.keys(sharedPayloads[0]), ["files"]);
});

await test("shareOrDownloadFile treats AbortError as cancelled without fallback download", async () => {
  let downloaded = false;
  const nav = {
    canShare: () => true,
    share: async () => {
      const err = new Error("Share canceled");
      err.name = "AbortError";
      throw err;
    },
  };
  const blob = new Blob(["a,b\n1,2\n"], { type: "text/csv" });
  const res = await shareOrDownloadFile(blob, "sample_summary.csv", {
    nav,
    download: () => { downloaded = true; },
  });
  assert.equal(res.method, "cancelled");
  assert.equal(downloaded, false);
});

await test("shareOrDownloadFile falls back to download on NotAllowedError or missing share API", async () => {
  const downloads = [];
  const navBlocked = {
    canShare: () => true,
    share: async () => {
      const err = new Error("Not allowed");
      err.name = "NotAllowedError";
      throw err;
    },
  };
  const blob = new Blob(["a,b\n1,2\n"], { type: "text/csv" });
  const res1 = await shareOrDownloadFile(blob, "sample_summary.csv", {
    nav: navBlocked,
    download: (_b, name) => downloads.push(name),
  });
  assert.equal(res1.method, "download_fallback");
  assert.deepEqual(downloads, ["sample_summary.csv"]);

  const res2 = await shareOrDownloadFile(blob, "desktop_summary.csv", {
    nav: {},
    download: (_b, name) => downloads.push(name),
  });
  assert.equal(res2.method, "download");
  assert.deepEqual(downloads, ["sample_summary.csv", "desktop_summary.csv"]);
});

await test("buildSummaryCSV and buildBulkHistoryCSV share identical headers and neutralize formulas", () => {
  const analysis = makeBrightfieldAnalysis();
  const single = buildSummaryCSV(analysis, { sampleName: "=CMD|'/C calc'!A0" });
  const bulk = buildBulkHistoryCSV([{ analysis, name: "=CMD|'/C calc'!A0" }]);
  assert.equal(single.split("\r\n")[0], bulk.split("\r\n")[0]);
  assert.ok(single.includes("'=CMD"));
});

// ---------- Contract: codes, columns, math ----------

const isClose = (actual, expected) =>
  expected === null
    ? actual === null
    : Number.isFinite(actual) &&
      Math.abs(actual - expected) <= Math.max(MATH.comparison.absolute_tolerance, MATH.comparison.relative_tolerance * Math.abs(expected));
const assertClose = (actual, expected, label) => assert.ok(isClose(actual, expected), `${label}: got ${actual}, expected ${expected}`);

/** The one data row of a CSV without quoted commas, as an object. */
function csvRow(csv, row = 1) {
  const [headers, ...rows] = csv.trimEnd().split("\r\n").map((line) => line.split(","));
  return Object.fromEntries(headers.map((h, i) => [h, rows[row - 1][i]]));
}

const LOW = {
  included_live: 10, included_dead: 2, included_total: 12, viability_percent: 83.33, concentration_per_ml: 240000,
  concentration_ci95_low: 124000, concentration_ci95_high: 419000, poisson_cv_percent: 28.87,
  range_status: "low_severe", range_reason: "Low count",
};
const EMPTY = {
  included_live: 0, included_dead: 0, included_total: 0, viability_percent: 0, concentration_per_ml: 0,
  concentration_ci95_low: 0, concentration_ci95_high: 73777.6, poisson_cv_percent: 0, range_status: "none",
};
const SATURATED = { range_status: "saturated", range_reason: "cell packing 31.0% >= 25%", unexplained_pct: 14.5, packing_fraction: 0.31 };
const withCodes = (codes, summary = {}, calibration = {}) => makeBrightfieldAnalysis({ quality: { warning_codes: codes }, summary, calibration });
const record = (name, summary = {}, extra = {}) => ({ name, analysis: makeBrightfieldAnalysis({ summary: { chamber_depth_mm: 0.2, ...summary } }), ...extra });
const pdfTextOf = async (analysis, meta) => (await (await buildPDFBlob(null, analysis, meta)).text()).replace(/\\([()\\])/g, "$1");

await test("codes, verdict priority, range statuses and version match the contract and pyproject.toml", () => {
  assert.deepEqual([...WARNING_CODES], SPEC.warning_codes);
  assert.deepEqual([...VERDICT_PRIORITY], SPEC.verdict_priority);
  assert.deepEqual([...RANGE_STATUSES], SPEC.range_statuses);
  assert.equal(ENGINE_VERSION, readRepo("pyproject.toml").match(/^version = "(.+)"/m)[1]);
});

await test("single and bulk CSV hold every required contract column", () => {
  const analysis = makeBrightfieldAnalysis({ summary: SATURATED });
  const old = makeBrightfieldAnalysis();
  for (const csv of [buildSummaryCSV(analysis), buildBulkHistoryCSV([{ analysis }, { analysis: old }])]) {
    const headers = csv.split("\r\n")[0].split(",");
    assert.deepEqual(SPEC.summary_csv_required_columns.filter((c) => !headers.includes(c)), []);
    assert.equal(new Set(headers).size, headers.length);
  }
  const row = csvRow(buildSummaryCSV(analysis));
  assert.equal(row.range_status, "saturated");
  assert.equal(row.range_reason, SATURATED.range_reason);
  assert.equal(row.unexplained_pct, "14.5");
  assert.equal(row.engine, "js");
  assert.equal(row.engine_version, ENGINE_VERSION);
  assert.equal(row.qc_status, "pass"); // the photo itself is fine, as in the Python and Swift engines
  assert.deepEqual([row.viability_percent, row.viability_available, row.live_count, row.dead_count, row.total_count], ["", "false", "", "", "137"]);
  // Never measured is blank, not "optimal". A version saved with the count wins over that of the exporter.
  const oldRow = csvRow(buildSummaryCSV(makeBrightfieldAnalysis({ summary: { engine_version: "2.6.0" } })));
  assert.deepEqual([oldRow.range_status, oldRow.unexplained_pct, oldRow.engine_version], ["", "", "2.6.0"]);
});

await test("Student t and Wilson limits match the contract", () => {
  // Published two-sided 95% quantiles (df 1, 2 and 3 also follow from the pooling vectors below).
  for (const [df, t] of [[1, 12.706204736174698], [2, 4.302652729749462], [3, 3.182446305283708], [30, 2.0422724563012378], [100, 1.9839715185235518]]) {
    assertClose(studentT95(df), t, `t for ${df}`);
  }
  for (const c of MATH.viability_ci.cases) {
    const ci = wilsonInterval95(c.live, c.live + c.dead);
    assertClose(ci?.low ?? null, c.low_percent, `${c.id} low`);
    assertClose(ci?.high ?? null, c.high_percent, `${c.id} high`);
  }
});

for (const { id, photos, expected } of MATH.pooling.cases) {
  await test(`pooling vector ${id}`, () => {
    const pooled = poolReplicateRecords(photos.map((p) => ({
      ...p,
      included_total: p.included_live + p.included_dead,
      viability_percent: (100 * p.included_live) / Math.max(1, p.included_live + p.included_dead),
    })));
    const { summary, exact } = pooled;
    assert.equal(summary.replicate_count, expected.replicate_count);
    assert.equal(summary.included_total, expected.included_total);
    assert.deepEqual([exact.viability_live, exact.viability_dead], [expected.viability_live, expected.viability_dead]);
    assert.deepEqual(pooled.replicates.flatMap((r, i) => (r.is_outlier ? [i] : [])), expected.outlier_photos);
    expected.weights.forEach((w, i) => assertClose(exact.weights[i], w, `weight ${i}`));
    const decimals = MATH.comparison.reported_decimals;
    for (const key of [
      "concentration_per_ml", "between_photo_sd", "between_photo_cv_percent", "counting_half_width", "spread_half_width",
      "concentration_ci95_low", "concentration_ci95_high", "viability_percent", "viability_ci95_low", "viability_ci95_high",
    ]) {
      assertClose(exact[key], expected[key], key);
      if (!(key in summary)) continue;
      // The summary is rounded: off by at most half a unit of the decimal the contract lists.
      if (expected[key] === null) assert.ok(summary[key] === null || !summary.viability_available, key);
      else assert.ok(Math.abs(summary[key] - expected[key]) <= 0.5 * 10 ** -decimals[key] + 1e-6, `${key}: ${summary[key]}`);
    }
  });
}

// ---------- Verdict ----------

await test("resolveVerdict follows the contract priority for every pair of codes", () => {
  const range = { CROWDING_SATURATED: "saturated", CROWDING_CAUTION: "crowded", PACKING_HIGH: "crowded", LOW_COUNT: "low_severe" };
  SPEC.verdict_priority.forEach((code, i) => {
    const alone = code === "LOW_COUNT" ? LOW : range[code] ? { range_status: range[code] } : {};
    assert.equal(resolveVerdict(withCodes([code], alone)).code, code);
    // Codes only: this count was saved without a range status, so nothing overrules them.
    const rest = SPEC.verdict_priority.slice(i).reverse();
    assert.equal(resolveVerdict(withCodes(rest, { included_total: 12 })).code, code);
  });
});

await test("resolveVerdict returns the agreed severity, action and withholding", () => {
  const seen = (analysis) => {
    const { severity, actionLabel, actionType, withholdViability, requireRecipeOverride } = resolveVerdict(analysis);
    return [severity, actionLabel, actionType, withholdViability, requireRecipeOverride];
  };
  assert.deepEqual(seen(withCodes(["SCALE_ESTIMATED"])), ["fail", "2-Tap Scale", "two_tap", false, true]);
  assert.deepEqual(seen(withCodes(["SCALE_AMBIGUOUS"])), ["warn", "Check Scale", "two_tap", false, true]);
  assert.deepEqual(seen(withCodes(["FOCUS_FAIL"])), ["fail", "Retake", "retake", true, true]);
  assert.deepEqual(seen(withCodes([], SATURATED)), ["fail", "Dilute 10x", "show_mix", true, true]);
  assert.deepEqual(seen(withCodes(["PACKING_HIGH"], { range_status: "crowded" })), ["caution", "Show mix", "show_mix", false, false]);
  assert.deepEqual(seen(withCodes([], { range_status: "crowded" })), ["caution", "Show mix", "show_mix", false, false]);
  assert.deepEqual(seen(withCodes([], LOW)), ["caution", "Pool more", "pool_more", false, false]);
  assert.deepEqual(seen(withCodes(["SMALL_CELL_RES"])), ["warn", "Retake", "retake", false, false]);
  assert.deepEqual(seen(withCodes(["SMALL_CELL_RES"], { viability_available: false })), ["warn", "Retake", "retake", true, false]);

  const saturated = resolveVerdict(withCodes([], SATURATED));
  assert.equal(saturated.title, "Cells not resolved");
  assert.equal(saturated.detail, "Cells not resolved: too dense, too small, or blurred. Count likely reads much lower. Dilute 10x and recount.");
  assert.equal(saturated.rangeStatus, "saturated");
  const low = resolveVerdict(withCodes([], LOW));
  assert.match(low.detail, /^12 cells, \+\/-75% \(95% CI 1\.24e5 to 4\.19e5 cells\/mL\)/);
  assert.equal(resolveVerdict(makeBrightfieldAnalysis()).title, "Good · 137 cells");
  assert.equal(resolveVerdict(null), null);
});

await test("withholding looks at all codes, not only at the one that wins", () => {
  const both = resolveVerdict(withCodes(["FOCUS_FAIL", "SCALE_ESTIMATED"]));
  assert.deepEqual([both.code, both.withholdViability], ["SCALE_ESTIMATED", true]);
  const dense = resolveVerdict(withCodes(["SCALE_AMBIGUOUS"], SATURATED));
  assert.deepEqual([dense.code, dense.withholdViability, dense.rangeStatus], ["SCALE_AMBIGUOUS", true, "saturated"]);
});

await test("no cells reads as none detected with an upper limit, unless they were not resolved", () => {
  const none = resolveVerdict(withCodes([], EMPTY));
  assert.deepEqual([none.code, none.severity, none.title], ["NONE_DETECTED", "pass", "None detected"]);
  assert.match(none.detail, /< 73,778 cells\/mL \(95% upper limit\)/);
  assert.doesNotMatch(none.detail, /LoD|detection limit|limit of detection/i);
  // A record without a saved limit: 3.6889 cells x 1000 x 2 / (1 mm2 x 0.2 mm)
  const { concentration_ci95_high, ...noLimit } = EMPTY;
  assert.match(resolveVerdict(withCodes([], { ...noLimit, concentration_ci95_high: undefined })).detail, /< 36,889 cells\/mL/);
  assert.equal(resolveVerdict(withCodes([], { ...EMPTY, range_status: "saturated" })).code, "CROWDING_SATURATED");
});

await test("a doubtful photo never reads as good, and a low count is never a failure", () => {
  for (const code of ["RULING_ARTIFACTS", "LARGE_AREA_IGNORED", "SMALL_CELL_RES", "INVERTED_PHASE", "GLARE_HIGH", "UNEVEN_LIGHTING"]) {
    const v = resolveVerdict(withCodes([code]));
    assert.deepEqual([v.code, v.severity], [code, "warn"]);
  }
  assert.equal(resolveVerdict(makeBrightfieldAnalysis({ quality: { qc_status: "warn", warnings: ["Something new."] } })).code, "QC_WARN");
  assert.equal(resolveVerdict(makeBrightfieldAnalysis({ quality: { qc_status: "fail" } })).code, "QC_FAIL");
  assert.equal(resolveVerdict(withCodes(["LOW_COUNT"], { range_status: "optimal" })).code, "OK"); // low density, but 137 cells
  assert.equal(resolveVerdict(withCodes([], { ...LOW, range_status: undefined })).severity, "caution");
});

await test("the measured range overrules crowding codes from before an edit", () => {
  const edited = withCodes(["CROWDING_SATURATED", "PACKING_HIGH"], { range_status: "optimal" });
  assert.equal(resolveVerdict(edited).code, "OK");
  assert.equal(viabilityOf(edited.summary, edited.quality), 80.29);
});

await test("warnings about the counted squares go away when an edit settles them", () => {
  const clipped = "Only 80% of the 1 mm square is in view; counted over the visible area.", glare = "High glare (9.0%).";
  const prose = makeBrightfieldAnalysis({ quality: { qc_status: "warn", warnings: [clipped, "High density (265.0/sq; consider diluting).", glare] }, summary: { ...LOW, range_status: undefined, warnings: [] } });
  assert.deepEqual(effectiveQuality(prose).warnings, [glare]);
  assert.deepEqual(effectiveQuality(prose).warning_codes, ["LOW_COUNT", "GLARE_HIGH"]);
  assert.equal(resolveVerdict(prose).code, "LOW_COUNT"); // no longer hidden behind the clipped grid
  const coded = withCodes(["CLIPPED_GRID", "UNEVEN_SQUARES", "GLARE_HIGH"], { warning_codes: [] });
  assert.deepEqual(effectiveQuality(coded).warning_codes, ["GLARE_HIGH"]);
  const still = withCodes(["CLIPPED_GRID"], { warning_codes: ["CLIPPED_GRID"], warnings: [clipped] });
  assert.equal(resolveVerdict(still).code, "CLIPPED_GRID");
});

await test("old records without codes are judged by their warning texts", () => {
  // The engine lists warnings about the counted squares in the summary too.
  const verdictOf = (warning, quality = {}) =>
    resolveVerdict(makeBrightfieldAnalysis({ quality: { qc_status: "warn", warnings: [warning], ...quality }, summary: { warnings: [warning] } })).code;
  assert.equal(verdictOf("Grid not found: the scale and the counted squares are guesses.", { qc_status: "fail" }), "SCALE_ESTIMATED");
  assert.equal(verdictOf("Grid lines not detected; scale is estimated - confirm scale or switch to Free FOV"), "SCALE_ESTIMATED");
  assert.equal(verdictOf("Ambiguous line spacing: too few grid lines are in view."), "SCALE_AMBIGUOUS");
  assert.equal(verdictOf("Soft focus (18).", { focus_score: 18 }), "FOCUS_SOFT");
  assert.equal(verdictOf("Soft focus (4).", { focus_score: 4, qc_status: "fail" }), "FOCUS_FAIL");
  assert.equal(verdictOf("Only 80% of the 1 mm square is in view; counted over the visible area."), "CLIPPED_GRID");
  assert.equal(verdictOf("High density (265.0/sq; consider diluting)."), "CROWDING_CAUTION");
  assert.equal(verdictOf("Uneven counts across squares; gently resuspend."), "UNEVEN_SQUARES");
  assert.equal(verdictOf("Uneven lighting (50%); corrected."), "UNEVEN_LIGHTING");
  assert.equal(verdictOf("12% of the counted cells lie on grid lines. Some may be parts of the lines; check them in the photo."), "RULING_ARTIFACTS");
  assert.equal(verdictOf("Ignored 2 dark areas far larger than a cell (dye precipitate, debris or a dense clump)."), "LARGE_AREA_IGNORED");
  assert.equal(verdictOf("Cells are only about 4.2 px wide. Many may be missed, and viability can be off either way."), "SMALL_CELL_RES");
  assert.equal(verdictOf("Many cells are dark with a bright halo, as in phase contrast or far out of focus."), "INVERTED_PHASE");
});

await test("setting the scale by hand settles scale codes and texts, and nothing else", () => {
  const settle = { user_adjusted: true, auto_detected: false, scale_estimated: false, scale_ambiguous: false };
  const judge = (quality, calibration = settle) =>
    effectiveQuality(makeBrightfieldAnalysis({ quality: { qc_status: "fail", ...quality }, calibration, summary: { warnings: quality.warnings?.slice(1) } }));
  for (const quality of [
    { warning_codes: ["SCALE_ESTIMATED", "LOW_COUNT"], warnings: ["Grid not found: guess.", "Reworded low count note."] },
    { warnings: ["Grid not found: guess.", "Low density (5.0/sq; ideal 25-150)."] },
  ]) {
    const q = judge(quality);
    assert.deepEqual([q.status, q.scaleEstimated, q.checkScale], ["pass", false, false]);
    assert.equal(q.warnings.length, 1);
  }
  assert.equal(judge({ warning_codes: ["SCALE_ESTIMATED", "GLARE_HIGH"] }).status, "warn");
  assert.equal(judge({ warnings: ["Grid not found: guess.", "A doubt nobody has seen before."] }).status, "warn");
  assert.equal(judge({ warning_codes: ["SCALE_ESTIMATED", "FOCUS_FAIL"] }).status, "fail");
  // Turning or moving a grid keeps the scale a guess, or ambiguous.
  assert.equal(judge({ warning_codes: ["SCALE_ESTIMATED"] }, { user_adjusted: true, scale_estimated: true }).status, "fail");
  assert.equal(judge({ qc_status: "warn", warning_codes: ["SCALE_AMBIGUOUS"] }, { user_adjusted: true, scale_ambiguous: true }).ambiguous, true);
});

await test("viabilityOf withholds what cannot be known, with or without a quality", () => {
  const s = makeBrightfieldAnalysis().summary;
  assert.equal(viabilityOf(s), 80.29);
  assert.equal(viabilityOf(s, { qc_status: "pass", focus_score: 60 }), 80.29);
  for (const change of [{ viability_available: false }, { viability_applicable: false }, { included_total: 0 }, { range_status: "saturated" }, { viability_percent: NaN }]) {
    assert.equal(viabilityOf({ ...s, ...change }), null, JSON.stringify(change));
  }
  assert.equal(viabilityOf(s, { warning_codes: ["FOCUS_FAIL"] }), null);
  assert.equal(viabilityOf(s, { qc_status: "fail", focus_score: 4 }), null);
  assert.equal(viabilityOf(s, { qc_status: "warn", focus_score: 18 }), 80.29);
  assert.equal(viabilityOf(null), null);
});

// ---------- Pool ----------

await test("poolBlocker can be overridden for saturated photos only", () => {
  const dense = record("Dense", SATURATED);
  assert.equal(poolBlocker(dense), SATURATED_POOL_BLOCKER);
  assert.equal(poolBlocker(dense, { allowSaturatedOverride: true }), "");
  assert.equal([record("A"), dense].find(poolBlocker), dense); // used as an array callback in app.js
  for (const range_status of ["low_severe", "low_caution", "crowded", "optimal", "none"]) assert.equal(poolBlocker(record("A", { range_status })), "");
  const guessed = { analysis: makeBrightfieldAnalysis({ summary: SATURATED, calibration: { scale_estimated: true } }) };
  assert.match(poolBlocker(guessed, { allowSaturatedOverride: true }), /Align scale/);
  assert.match(poolBlocker({ analysis: makeFluorescenceAnalysis() }, { allowSaturatedOverride: true }), /Fluorescence/);

  assert.equal(poolReplicateRecords([dense]), null);
  const without = poolReplicateRecords([record("A"), dense, record("B")]);
  assert.equal(without.summary.replicate_count, 2);
  assert.deepEqual(without.replicates.map((r) => r.record_index), [0, 2]);
  assert.ok(without.warnings.some((w) => w.includes("Dense")));
  const forced = poolReplicateRecords([record("A", { range_status: "optimal" }), dense], { allowSaturatedOverride: true });
  assert.equal(forced.summary.range_status, "saturated");
  assert.equal(forced.summary.unexplained_pct, 14.5);
  assert.equal(viabilityOf(forced.summary, forced.quality), null);
  assert.equal(resolveVerdict(forced).code, "CROWDING_SATURATED");
});

await test("duplicates never add to N, and replicates still line up with the input", () => {
  const photos = [record("P_01", LOW), record("P_02", LOW, { isDuplicate: true }), record("P_03", { ...LOW, concentration_per_ml: 300000 })];
  const pooled = poolReplicateRecords(photos);
  const clean = poolReplicateRecords([photos[0], photos[2]]);
  assert.deepEqual(pooled.exact, clean.exact);
  assert.deepEqual([pooled.summary.included_total, pooled.summary.replicate_count, pooled.summary.duplicates_excluded], [24, 2, 1]);
  assert.equal(pooled.summary.counted_area_mm2, 2);
  assert.deepEqual(pooled.replicates.map((r) => [r.name, r.is_duplicate]), [["P_01", false], ["P_02", true], ["P_03", false]]);
  assert.ok(pooled.warnings.some((w) => /^#2 repeats another photo/.test(w)));
  assert.match(replicateNotes(pooled.replicates), /^Pooled 2 photos: .*P_02 12 \(10L\/2D\) duplicate, not counted/);
  // Its original was removed, so the last one left counts.
  assert.equal(poolReplicateRecords([photos[1]]).summary.included_total, 12);
});

await test("a pool carries range, codes, packing and quality like a single photo", () => {
  const photo = (name, summary, quality = {}) => ({ name, analysis: makeBrightfieldAnalysis({ quality, summary: { chamber_depth_mm: 0.2, ...summary } }) });
  const { summary, quality } = poolReplicateRecords([
    photo("a", { range_status: "optimal", unexplained_pct: 1.5, packing_fraction: 0.1, counted_area_mm2: 3 }),
    photo("b", { range_status: "crowded", range_reason: "packed", unexplained_pct: 6, packing_fraction: 0.2 }, { qc_status: "warn", focus_score: 20, warning_codes: ["FOCUS_SOFT", "CROWDING_CAUTION"] }),
  ]);
  assert.deepEqual([summary.range_status, summary.range_reason, summary.unexplained_pct], ["crowded", "#2: packed", 6]);
  assertClose(summary.packing_fraction, 0.125, "packing");
  assert.deepEqual(quality.warning_codes, ["FOCUS_SOFT", "CROWDING_CAUTION"]);
  assert.deepEqual(summary.warning_codes, quality.warning_codes);
  assert.deepEqual([quality.qc_status, summary.qc_status, quality.focus_score], ["warn", "warn", 20]);
  assert.equal(resolveVerdict({ summary, quality }).code, "FOCUS_SOFT");

  // Pooling cures a low count.
  const three = [1, 2, 3].map((i) => record(`c${i}`, { ...LOW, included_live: 40, included_dead: 0, included_total: 40, range_status: "low_caution" }));
  assert.equal(poolReplicateRecords(three.slice(0, 2)).summary.range_status, "low_caution");
  assert.equal(poolReplicateRecords(three).summary.range_status, "optimal");
  assert.equal(poolReplicateRecords([record("x", LOW), record("y", LOW)]).quality.warning_codes.join(), "LOW_COUNT");
  // What was not measured or judged stays unknown.
  const old = poolReplicateRecords([record("o1"), { name: "o2", summary: record("o2").analysis.summary, calibration: { scale_estimated: false, scale_ambiguous: false, px_per_micron: null } }]);
  assert.deepEqual([old.summary.range_status, old.summary.unexplained_pct, old.quality.qc_status], [null, null, null]);
  const row = csvRow(buildSummaryCSV({ summary: old.summary, quality: old.quality, params: {} }));
  assert.deepEqual([row.qc_status, row.range_status, row.pooled_photos], ["", "", "2"]);
});

await test("a small pool keeps the density warning of a photo without a measured range", () => {
  const few = { included_live: 25, included_dead: 5, included_total: 30 };
  const dense = poolReplicateRecords([record("a", { ...few, density_status: "high" }), record("b", few)]);
  assert.deepEqual([dense.summary.included_total, dense.summary.range_status, dense.quality.warning_codes.join()], [60, null, "CROWDING_CAUTION"]);
  assert.equal(resolveVerdict(dense).code, "CROWDING_CAUTION");
  assert.match(buildShareSummaryText({ ...dense, params: {} }), /QC: CAUTION \(#1: crowded/);
  const coded = { name: "c", analysis: withCodes(["CROWDING_SATURATED"], few) };
  assert.equal(poolBlocker(coded), SATURATED_POOL_BLOCKER);
  const forced = poolReplicateRecords([record("a", few), coded], { allowSaturatedOverride: true });
  assert.deepEqual([forced.summary.range_status, resolveVerdict(forced).code], ["saturated", "CROWDING_SATURATED"]);
});

await test("a pool item that keeps the settled quality is pooled after a 2-tap fix", () => {
  const fixed = makeBrightfieldAnalysis({
    quality: { qc_status: "fail", warning_codes: ["SCALE_ESTIMATED"], warnings: ["Grid not found: guess."] },
    calibration: { user_adjusted: true, auto_detected: false, scale_estimated: false, scale_ambiguous: false },
  });
  const { status, warnings, warning_codes, ambiguous } = effectiveQuality(fixed);
  const item = {
    id: "x", name: "x", summary: fixed.summary, params: { custom_depth_mm: null },
    calibration: { scale_estimated: false, scale_ambiguous: ambiguous, px_per_micron: 0.4965 },
    quality: { ...fixed.quality, qc_status: status, warnings, warning_codes },
  };
  assert.equal(poolBlocker(item), "");
  const pooled = poolReplicateRecords([item, item]);
  assert.deepEqual([pooled.quality.qc_status, resolveVerdict(pooled).code], ["pass", "OK"]);
});

await test("a blurred photo in a pool withholds viability and names the photo", () => {
  const blurred = { name: "b", analysis: makeBrightfieldAnalysis({ quality: { qc_status: "fail", focus_score: 4, warning_codes: ["FOCUS_FAIL"] } }) };
  const pooled = poolReplicateRecords([record("a"), blurred]);
  assert.equal(viabilityOf(pooled.summary), null);
  const verdict = resolveVerdict(pooled);
  assert.deepEqual([verdict.code, verdict.withholdViability], ["FOCUS_FAIL", true]);
  assert.match(verdict.detail, /^#2: out of focus/);
});

// ---------- Share text, email, PDF ----------

await test("a saturated count opens every export with the warning and shows no viability", async () => {
  assert.equal(SATURATED_WARNING, "WARNING: CELLS NOT RESOLVED (too dense, too small, or blurred; count likely reads much lower). Dilute 10x and recount.");
  const analysis = makeBrightfieldAnalysis({ summary: SATURATED });
  const txt = buildShareSummaryText(analysis, { sampleName: "Dense" });
  assert.equal(txt.split("\n")[0], SATURATED_WARNING);
  assert.match(txt, /Sample: Dense\nConcentration: /);
  assert.match(txt, /QC: FAIL \(cells not resolved/);
  assert.doesNotMatch(txt, /viab|80\.3|110 live/i);

  const { body } = buildEmailExport(analysis, { sampleName: "Dense" });
  assert.equal(body.split("\n")[0], SATURATED_WARNING);
  assert.doesNotMatch(body, /80\.29/);

  const history = buildHistoryShareText([...Array.from({ length: 6 }, (_, i) => record(`Ok_${i}`)), record("Dense", SATURATED)]);
  assert.equal(history.split("\n")[0], SATURATED_WARNING);
  assert.equal(history.split("\n")[1], "Affects: Dense"); // also when it is past the preview
  assert.match(buildHistoryShareText([record("Dense", SATURATED)]), /- Dense: 1\.37e6\/mL, CELLS NOT RESOLVED/);

  const pdf = await pdfTextOf(analysis, { sampleName: "Dense" });
  const at = pdf.indexOf("WARNING: CELLS NOT RESOLVED");
  assert.ok(at > 0 && at < pdf.indexOf("Concentration:"));
  assert.doesNotMatch(pdf, /Viability|80\.3|Live: /);
  assert.match(pdf, /QC status: fail/);
  assert.doesNotMatch(await pdfTextOf(makeBrightfieldAnalysis()), /NOT RESOLVED/);
});

await test("pooled share text states range, viability interval, uncertainty and density", () => {
  const share = (pooled) => buildShareSummaryText({ summary: pooled.summary, quality: pooled.quality, params: {} }, { sampleName: "Pool" });
  const low = share(poolReplicateRecords([record("a", LOW), record("b", LOW), record("c", LOW, { isDuplicate: true })]));
  assert.match(low, /^Sample: Pool\nPooled: 2 photos, between-photo CV 0\.0%, 1 duplicate not counted/);
  assert.match(low, /Uncertainty: \+\/-40% \(95% CI /);
  assert.match(low, /Viability: 83\.3% \(95% CI 64\.\d% to 93\.\d%\)/);
  assert.match(low, /Range: low_severe/);
  assert.match(low, /QC: CAUTION/);
  const crowded = share(poolReplicateRecords([record("a", { range_status: "crowded" }), record("b", { range_status: "optimal" })]));
  assert.match(crowded, /Range: crowded/);
  assert.match(crowded, /QC: CAUTION \(#1: crowded/);
  const old = share(poolReplicateRecords([record("a", { density_status: "high" }), record("b")]));
  assert.match(old, /Range: not measured/);
  assert.match(old, /#1: crowded/);
  const mixed = share(poolReplicateRecords([record("a", { dilution_factor: 2 }), record("b", { dilution_factor: 4, chamber_depth_mm: 0.1 })]));
  assert.match(mixed, /\(mixed depths\) \| Dilution: mixed \|/);
});

await test("low counts carry their uncertainty in share text and PDF", async () => {
  const low = makeBrightfieldAnalysis({ summary: LOW });
  assert.match(buildShareSummaryText(low), /Uncertainty: \+\/-75% \(95% CI 1\.24e5 to 4\.19e5 cells\/mL\)/);
  assert.match(buildShareSummaryText(low), /QC: CAUTION \(low count, N = 12/);
  assert.match(await pdfTextOf(low), /Low count, N = 12: \+\/-75%/);
  assert.match(buildHistoryShareText([record("L", LOW)]), /- L: 2\.40e5\/mL \+\/-75%, 83\.3% viable/);
  assert.doesNotMatch(buildShareSummaryText(makeBrightfieldAnalysis()), /Uncertainty/);
  assert.match(buildShareSummaryText(makeBrightfieldAnalysis({ summary: EMPTY })), /None detected: < 73,778 cells\/mL/);
});

await test("nuclei are totals only, without viability or live and dead", async () => {
  const analysis = { ...makeBrightfieldAnalysis({ summary: { viability_applicable: false } }), cells: [{ id: 1, x: 1, y: 1, is_live: false, is_included: true }] };
  // The Python and Swift engines keep the flag in the params, and also report viability as unavailable.
  const inParams = makeBrightfieldAnalysis({ summary: { viability_available: false } });
  inParams.params.viability_applicable = false;
  assert.equal(resolveVerdict(inParams).title, "Good · 137 nuclei");
  assert.equal(poolReplicateRecords([{ analysis: inParams }]).summary.viability_applicable, false);
  for (const txt of [buildShareSummaryText(analysis), await pdfTextOf(analysis), buildShareSummaryText(inParams), await pdfTextOf(inParams)]) {
    assert.match(txt, /Total nuclei: 137/);
    assert.doesNotMatch(txt, /Viability|\blive\b|\bdead\b/i);
  }
  assert.match(buildHistoryShareText([{ name: "N", analysis }]), /- N: 1\.37e6\/mL, 137 nuclei/);
  const row = csvRow(buildSummaryCSV(analysis));
  assert.deepEqual([row.live_count, row.dead_count, row.viability_percent, row.total_count], ["", "", "", "137"]);
  assert.doesNotMatch(buildDetectionsCSV(analysis), /dead/);
});

await test("rings show live and dead only where viability is shown", () => {
  const ringsOf = (analysis) => {
    const colors = [];
    const ctx = new Proxy({}, { get: (o, k) => o[k] ?? (k === "stroke" ? () => colors.push(o.strokeStyle) : () => {}), set: (o, k, v) => ((o[k] = v), true) });
    globalThis.document = { createElement: () => ({ getContext: () => ctx }) };
    try {
      renderAnnotatedCanvas({}, { ...analysis, cells: [true, false].map((is_live) => ({ x: 1, y: 1, radius_px: 5, is_live, is_included: true })) });
    } finally {
      delete globalThis.document;
    }
    return colors;
  };
  const free = { grid_mode: "free_fov" };
  assert.deepEqual(ringsOf(makeBrightfieldAnalysis({ calibration: free })), ["#248a3d", "#d70015"]);
  for (const summary of [SATURATED, { viability_applicable: false }]) {
    assert.deepEqual(ringsOf(makeBrightfieldAnalysis({ calibration: free, summary })), ["#0071e3", "#0071e3"]);
  }
});

await test("a count without quality reads as not assessed, never as passed", () => {
  const { quality, ...analysis } = makeBrightfieldAnalysis();
  assert.match(buildShareSummaryText(analysis), /QC: not assessed/);
});

await test("resolveVerdict surfaces paired BF+FL crowding and saturation verdicts", () => {
  const clean = makeFluorescenceAnalysis({ scaleKnown: true });
  const ok = resolveVerdict(clean);
  assert.deepEqual([ok.code, ok.severity, ok.rangeStatus, ok.requireRecipeOverride], ["OK", "pass", null, false]);

  const unscaled = makeFluorescenceAnalysis({ scaleKnown: false });
  assert.equal(resolveVerdict(unscaled).requireRecipeOverride, true);

  const saturated = makeFluorescenceAnalysis({ scaleKnown: true });
  saturated.summary.range_status = "saturated";
  saturated.summary.warning_codes = ["CROWDING_SATURATED"];
  saturated.summary.fluorescence.range_status = "saturated";
  saturated.summary.fluorescence.warning_codes = ["CROWDING_SATURATED"];
  const satVerdict = resolveVerdict(saturated);
  assert.deepEqual(
    [satVerdict.code, satVerdict.severity, satVerdict.rangeStatus, satVerdict.withholdViability, satVerdict.requireRecipeOverride],
    ["CROWDING_SATURATED", "fail", "saturated", true, true]
  );
  assert.ok(satVerdict.warning_codes.includes("CROWDING_SATURATED"));

  const crowded = makeFluorescenceAnalysis({ scaleKnown: true });
  crowded.summary.fluorescence.range_status = "crowded";
  crowded.summary.fluorescence.warning_codes = ["CROWDING_CAUTION"];
  const crVerdict = resolveVerdict(crowded);
  assert.deepEqual(
    [crVerdict.code, crVerdict.severity, crVerdict.rangeStatus, crVerdict.requireRecipeOverride],
    ["CROWDING_CAUTION", "caution", "crowded", false]
  );
  assert.ok(crVerdict.warning_codes.includes("CROWDING_CAUTION"));
});

await test("buildDetectionsCSV blanks per-cell label whenever viability is withheld", () => {
  const sampleCells = [
    { id: 1, x: 10, y: 10, radius_px: 5, diameter_um: 10, area_px: 78, circularity: 0.9, solidity: 0.95, is_live: true, confidence: 0.9, square_index: 0, is_included: true, was_clump_split: false, is_manual: false, lab_b: -1 },
    { id: 2, x: 30, y: 30, radius_px: 5, diameter_um: 10, area_px: 78, circularity: 0.9, solidity: 0.95, is_live: false, confidence: 0.9, square_index: 0, is_included: true, was_clump_split: false, is_manual: false, lab_b: -12 },
  ];
  const normal = { ...makeBrightfieldAnalysis(), cells: sampleCells };
  const normalCsv = buildDetectionsCSV(normal);
  assert.match(normalCsv, /,live,/);
  assert.match(normalCsv, /,dead,/);

  const sat = { ...makeBrightfieldAnalysis({ summary: SATURATED }), cells: sampleCells };
  assert.doesNotMatch(buildDetectionsCSV(sat), /,(live|dead),/);

  const blurry = { ...makeBrightfieldAnalysis({ quality: { qc_status: "fail", focus_score: 4, warning_codes: ["FOCUS_FAIL"] } }), cells: sampleCells };
  assert.doesNotMatch(buildDetectionsCSV(blurry), /,(live|dead),/);
});

console.log(`\nExport tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

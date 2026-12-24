import assert from "node:assert/strict";
import {
  buildBulkHistoryCSV,
  buildEmailExport,
  buildHistoryShareText,
  buildMailtoURL,
  buildShareSummaryText,
  buildSummaryCSV,
  canShareFiles,
  formatConcPlain,
  openMailto,
  safeFilename,
  shareOrDownloadFile,
} from "../export.js";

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

console.log(`\nExport tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

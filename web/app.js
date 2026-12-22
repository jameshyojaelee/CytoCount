/**
 * CytoCount — 100% Client-Side Static PWA Controller
 * Runs CV in a Web Worker, stores History in IndexedDB, exports CSV/PNG/PDF offline.
 */

import {
  DEMO_PRESETS,
  defaultParams,
  summarizeCounts,
  computeSeedingPlan,
  analyzeRGBA,
  generateSyntheticSlide,
} from "./engine/cv-core.js";
import { saveSampleRecord, listSampleRecords, deleteSampleRecord } from "./db.js";
import {
  buildSummaryCSV,
  buildDetectionsCSV,
  buildPDFBlob,
  renderAnnotatedCanvas,
  triggerDownload,
} from "./export.js";

const state = {
  analysis: null,
  baseCanvas: null,       // Offscreen canvas holding the loaded upright RGB image
  thumbnailB64: null,
  imageB64: null,
  debugCanvases: {},
  lastSource: null,       // { kind: 'file', file } | { kind: 'demo', name }

  zoom: 1,
  panX: 0,
  panY: 0,
  isPanning: false,
  spaceHeld: false,
  panStart: { x: 0, y: 0 },

  tool: "toggle",
  lassoPoints: [],
  isLassoing: false,
  dragHandle: null,
  dragStartImg: null,
  dragOrigCal: null,
  hoverCellId: null,

  undoStack: [],
  redoStack: [],

  layers: {
    detections: true,
    grid: true,
    clumps: false,
    excluded: true,
    underlay: "original",
  },

  params: defaultParams(),
  cameraStream: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const canvas = $("#mainCanvas");
const ctx = canvas.getContext("2d");

// Web Worker with graceful main-thread fallback
let worker = null;
let workerJobId = 0;
const workerPending = new Map();

function initWorker() {
  try {
    worker = new Worker(new URL("./engine/worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const { id, ok, result, imageBuffer, width, height, error } = e.data;
      const job = workerPending.get(id);
      if (!job) return;
      workerPending.delete(id);
      if (ok) job.resolve({ result, imageBuffer, width, height });
      else job.reject(new Error(error || "Worker error"));
    };
    worker.onerror = () => {
      // Fall back cleanly if browser blocks module workers (e.g. file://)
      worker = null;
    };
  } catch {
    worker = null;
  }
}

function runWorkerJob(type, payload, transfer = []) {
  if (!worker) {
    return new Promise((resolve) => {
      setTimeout(() => {
        if (type === "demo") {
          const preset = DEMO_PRESETS.find((d) => d.name === payload.name) || DEMO_PRESETS[0];
          const slide = generateSyntheticSlide(preset);
          const mergedParams = { ...payload.params, grid_mode: preset.grid_mode };
          const result = analyzeRGBA(slide.rgba, slide.width, slide.height, mergedParams, true);
          result.demo_meta = slide.meta;
          resolve({ result, imageBuffer: slide.rgba.buffer, width: slide.width, height: slide.height });
        } else {
          const rgba = new Uint8ClampedArray(payload.buffer);
          const result = analyzeRGBA(rgba, payload.width, payload.height, payload.params, true);
          resolve({ result });
        }
      }, 20);
    });
  }
  return new Promise((resolve, reject) => {
    const id = ++workerJobId;
    workerPending.set(id, { resolve, reject });
    worker.postMessage({ id, type, payload }, transfer);
  });
}

/* ---------- Init & Service Worker ---------- */

function init() {
  initTheme();
  initWorker();
  populateDemoMenu();
  bindEvents();
  refreshHistoryCount();
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

function initTheme() {
  const saved = localStorage.getItem("cytocount-theme");
  applyTheme(saved === "light" ? "light" : "dark");
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("cytocount-theme", theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute("content", theme === "dark" ? "#1c1c1e" : "#ffffff");
  $$("[data-theme-set]").forEach((btn) => btn.classList.toggle("active", btn.dataset.themeSet === theme));
  draw();
}

function toast(msg) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  $("#toastStack").appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function populateDemoMenu() {
  const menu = $("#demoList");
  menu.innerHTML = "";
  DEMO_PRESETS.forEach((d) => {
    const btn = document.createElement("button");
    btn.className = "dropdown-item";
    btn.innerHTML = `<span>${d.title}</span><small>${d.grid_mode === "full_grid_3mm" ? "3×3 mm" : "1×1 mm"}</small>`;
    btn.addEventListener("click", () => {
      $$(".dropdown").forEach((x) => x.classList.remove("open"));
      loadDemo(d.name);
    });
    menu.appendChild(btn);
  });
}

/* ---------- Events ---------- */

function bindEvents() {
  $$("[data-theme-set]").forEach((b) => b.addEventListener("click", () => applyTheme(b.dataset.themeSet)));

  $$(".tab-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      $$(".tab-btn").forEach((b) => b.classList.remove("active"));
      $$(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`#tab-${btn.dataset.tab}`).classList.add("active");
      if (btn.dataset.tab === "seeding") updateSeeding();
    })
  );

  ["demoDropdown", "exportDropdown", "layerDropdown"].forEach((id) => {
    const el = $(`#${id}`);
    el.querySelector("button").addEventListener("click", (e) => {
      e.stopPropagation();
      const wasOpen = el.classList.contains("open");
      $$(".dropdown").forEach((d) => d.classList.remove("open"));
      if (!wasOpen) el.classList.add("open");
    });
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".dropdown")) $$(".dropdown").forEach((d) => d.classList.remove("open"));
  });

  const handlePickedFile = (e) => {
    const file = e.target.files?.[0];
    if (file) analyzeFile(file);
    e.target.value = "";
  };
  $("#fileInput").addEventListener("change", handlePickedFile);
  $("#nativeCameraInput").addEventListener("change", handlePickedFile);

  const dropZone = $("#dropZone");
  ["dragenter", "dragover"].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add("drag-over"); }));
  ["dragleave", "drop"].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove("drag-over"); }));
  dropZone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file && file.type.startsWith("image/")) analyzeFile(file);
  });

  $("#loadDefaultDemoBtn").addEventListener("click", () => loadDemo("standard_10x"));
  $("#loadClumpDemoBtn").addEventListener("click", () => loadDemo("clumped_doublets"));

  $$("[data-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));
  $("#undoBtn").addEventListener("click", undo);
  $("#redoBtn").addEventListener("click", redo);

  $("#zoomInBtn").addEventListener("click", () => zoomBy(1.25));
  $("#zoomOutBtn").addEventListener("click", () => zoomBy(0.8));
  $("#zoomFitBtn").addEventListener("click", fitImageToCanvas);

  $("#layerDetections").addEventListener("change", (e) => { state.layers.detections = e.target.checked; draw(); });
  $("#layerGrid").addEventListener("change", (e) => { state.layers.grid = e.target.checked; draw(); });
  $("#layerClumps").addEventListener("change", (e) => { state.layers.clumps = e.target.checked; draw(); });
  $("#layerExcluded").addEventListener("change", (e) => { state.layers.excluded = e.target.checked; draw(); });
  $$("input[name='underlay']").forEach((r) => r.addEventListener("change", (e) => { state.layers.underlay = e.target.value; draw(); }));

  $$("[data-dilution]").forEach((b) => b.addEventListener("click", () => setDilution(parseFloat(b.dataset.dilution))));
  $("#dilutionInput").addEventListener("change", (e) => { const v = parseFloat(e.target.value); if (v > 0) setDilution(v); });

  $$("[data-preset]").forEach((b) => b.addEventListener("click", () => applyPreset(b.dataset.preset)));
  $("#sensSlider").addEventListener("input", (e) => {
    state.params.sensitivity = parseFloat(e.target.value);
    $("#sensVal").textContent = state.params.sensitivity.toFixed(2);
  });
  $("#blueLabSlider").addEventListener("input", (e) => {
    state.params.blue_lab_b_threshold = parseFloat(e.target.value);
    $("#blueLabVal").textContent = state.params.blue_lab_b_threshold.toFixed(1);
  });
  $("#chamberSelect").addEventListener("change", (e) => { state.params.chamber_type = e.target.value; recomputeCounts(); });
  $("#gridModeSelect").addEventListener("change", (e) => { state.params.grid_mode = e.target.value; });
  $("#minDiamInput").addEventListener("change", (e) => (state.params.min_cell_diameter_um = parseFloat(e.target.value) || 6));
  $("#maxDiamInput").addEventListener("change", (e) => (state.params.max_cell_diameter_um = parseFloat(e.target.value) || 34));
  $("#splitClumpsToggle").addEventListener("change", (e) => (state.params.split_clumps = e.target.checked));
  $("#gridSuppressToggle").addEventListener("change", (e) => (state.params.enable_grid_suppression = e.target.checked));

  $("#reanalyzeBtn").addEventListener("click", () => {
    if (state.baseCanvas) analyzeCurrentCanvas();
  });

  $$("[data-plate]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const [wells, vol, target] = btn.dataset.plate.split(",").map(Number);
      $("#seedWellsInput").value = wells;
      $("#seedVolInput").value = vol;
      $("#seedTargetInput").value = target;
      updateSeeding();
    })
  );
  ["#seedTargetInput", "#seedWellsInput", "#seedVolInput", "#seedOverageInput", "#seedLiveOnly"].forEach((id) =>
    $(id).addEventListener("input", updateSeeding)
  );

  $("#saveSampleBtn").addEventListener("click", saveCurrentSample);
  $("#historyBtn").addEventListener("click", openHistory);
  $("#closeHistoryBtn").addEventListener("click", closeHistory);
  $("#historyBackdrop").addEventListener("click", closeHistory);
  $("#historySearchInput").addEventListener("input", (e) => loadHistory(e.target.value));

  $$("[data-export]").forEach((btn) =>
    btn.addEventListener("click", () => {
      $$(".dropdown").forEach((d) => d.classList.remove("open"));
      triggerExport(btn.dataset.export);
    })
  );

  $("#cameraBtn").addEventListener("click", openCamera);
  $("#closeCameraBtn").addEventListener("click", closeCamera);
  $("#cancelCameraBtn").addEventListener("click", closeCamera);
  $("#snapCameraBtn").addEventListener("click", snapCamera);

  canvas.addEventListener("wheel", onCanvasWheel, { passive: false });
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);

  window.addEventListener("keydown", (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.code === "Space") { state.spaceHeld = true; canvas.style.cursor = "grab"; e.preventDefault(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    }
    if (e.key === "1") setTool("toggle");
    if (e.key === "2") setTool("add_live");
    if (e.key === "3") setTool("add_dead");
    if (e.key === "4") setTool("lasso");
    if (e.key === "5") setTool("calibrate");
    if (e.key === "+" || e.key === "=") zoomBy(1.25);
    if (e.key === "-") zoomBy(0.8);
    if (e.key === "0") fitImageToCanvas();
  });
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") { state.spaceHeld = false; updateCursor(); }
  });
}

function setTool(tool) {
  state.tool = tool;
  $$("[data-tool]").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
  updateCursor();
  draw();
}

function updateCursor() {
  if (state.spaceHeld) canvas.style.cursor = "grab";
  else if (state.tool === "toggle") canvas.style.cursor = "pointer";
  else if (state.tool === "calibrate") canvas.style.cursor = "move";
  else canvas.style.cursor = "crosshair";
}

function setDilution(val) {
  state.params.dilution_factor = val;
  $("#dilutionInput").value = val;
  $$("[data-dilution]").forEach((b) => b.classList.toggle("active", parseFloat(b.dataset.dilution) === val));
  recomputeCounts();
}

function applyPreset(key) {
  $$("[data-preset]").forEach((b) => b.classList.toggle("active", b.dataset.preset === key));
  if (key === "standard_10x") Object.assign(state.params, { grid_mode: "single_square_1mm", min_cell_diameter_um: 6, max_cell_diameter_um: 34, sensitivity: 0.55 });
  else if (key === "full_3x3") Object.assign(state.params, { grid_mode: "full_grid_3mm", min_cell_diameter_um: 8, max_cell_diameter_um: 36, sensitivity: 0.55 });
  else if (key === "small_cells") Object.assign(state.params, { grid_mode: "single_square_1mm", min_cell_diameter_um: 4, max_cell_diameter_um: 18, sensitivity: 0.62 });
  else if (key === "large_cells") Object.assign(state.params, { grid_mode: "single_square_1mm", min_cell_diameter_um: 12, max_cell_diameter_um: 48, sensitivity: 0.50 });
  syncParamsUI();
}

function syncParamsUI() {
  $("#chamberSelect").value = state.params.chamber_type;
  $("#gridModeSelect").value = state.params.grid_mode;
  $("#minDiamInput").value = state.params.min_cell_diameter_um;
  $("#maxDiamInput").value = state.params.max_cell_diameter_um;
  $("#sensSlider").value = state.params.sensitivity;
  $("#sensVal").textContent = state.params.sensitivity.toFixed(2);
  $("#blueLabSlider").value = state.params.blue_lab_b_threshold;
  $("#blueLabVal").textContent = state.params.blue_lab_b_threshold.toFixed(1);
  $("#splitClumpsToggle").checked = state.params.split_clumps;
  $("#gridSuppressToggle").checked = state.params.enable_grid_suppression;
}

/* ---------- Client-Side Image Loading & Worker Analysis ---------- */

function canvasFromRGBA(rgba, w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  return c;
}

function grayLayerToCanvas(layer) {
  const { width: w, height: h, gray } = layer;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
  }
  return canvasFromRGBA(rgba, w, h);
}

function makeThumbnailB64(sourceCanvas, maxSide = 160) {
  const sc = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(sourceCanvas.width * sc));
  c.height = Math.max(1, Math.round(sourceCanvas.height * sc));
  c.getContext("2d").drawImage(sourceCanvas, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.78);
}

async function decodeFileToCanvas(file, maxSide = 1600) {
  // createImageBitmap respects EXIF orientation automatically in modern browsers!
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    const url = URL.createObjectURL(file);
    bmp = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); rej(e); };
      img.src = url;
    });
  }
  const sc = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * sc));
  const h = Math.max(1, Math.round(bmp.height * sc));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  c.getContext("2d").drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();
  return c;
}

async function loadDemo(name) {
  showAnalyzing(true);
  try {
    const { result, imageBuffer, width, height } = await runWorkerJob("demo", { name, params: state.params });
    const base = canvasFromRGBA(new Uint8ClampedArray(imageBuffer), width, height);
    $("#sampleNameInput").value = name;
    hydrateSession(result, base);
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
  } catch (err) {
    toast(`Error: ${err.message}`);
  } finally {
    showAnalyzing(false);
  }
}

async function analyzeFile(file) {
  showAnalyzing(true);
  try {
    const base = await decodeFileToCanvas(file, 1600);
    $("#sampleNameInput").value = file.name.replace(/\.[^.]+$/, "");
    await analyzeCanvas(base);
  } catch (err) {
    toast(`Could not open image: ${err.message}`);
    showAnalyzing(false);
  }
}

async function analyzeCurrentCanvas() {
  if (!state.baseCanvas) return;
  showAnalyzing(true);
  await analyzeCanvas(state.baseCanvas);
}

async function analyzeCanvas(base) {
  try {
    const imgData = base.getContext("2d").getImageData(0, 0, base.width, base.height);
    const buf = imgData.data.buffer;
    const { result } = await runWorkerJob(
      "analyze",
      { buffer: buf, width: base.width, height: base.height, params: state.params },
      [buf]
    );
    hydrateSession(result, base);
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
  } catch (err) {
    toast(`Count failed: ${err.message}`);
  } finally {
    showAnalyzing(false);
  }
}

function hydrateSession(result, baseCanvas) {
  state.analysis = result;
  state.params = { ...state.params, ...result.params };
  syncParamsUI();

  state.baseCanvas = baseCanvas;
  state.thumbnailB64 = makeThumbnailB64(baseCanvas, 160);
  state.imageB64 = baseCanvas.toDataURL("image/jpeg", 0.88);
  state.debugCanvases = {};
  for (const [k, layer] of Object.entries(result.debug_layers || {})) {
    state.debugCanvases[k] = grayLayerToCanvas(layer);
  }
  state.undoStack = [];
  state.redoStack = [];
  updateUndoButtons();

  $("#emptyStage").classList.add("hidden");
  $("#canvasViewport").classList.remove("hidden");
  $("#exportMenuBtn").disabled = false;
  $("#saveSampleBtn").disabled = false;
  $("#reanalyzeBtn").disabled = false;

  resizeCanvas();
  fitImageToCanvas();
  renderInspector();
  updateSeeding();
}

function recomputeCounts() {
  if (!state.analysis) return;
  state.analysis.summary = summarizeCounts(
    state.analysis.cells,
    state.analysis.calibration,
    state.params,
    state.analysis.image_width,
    state.analysis.image_height
  );
  state.analysis.params = { ...state.params };
  renderInspector();
  updateSeeding();
  draw();
}

function updateSeeding() {
  if (!state.analysis) return;
  const s = state.analysis.summary;
  const plan = computeSeedingPlan({
    concentration_per_ml: s.concentration_per_ml,
    target_cells_per_well: parseFloat($("#seedTargetInput").value) || 200000,
    num_wells: parseInt($("#seedWellsInput").value, 10) || 6,
    volume_per_well_ml: parseFloat($("#seedVolInput").value) || 2.0,
    overage_percent: parseFloat($("#seedOverageInput").value) || 10,
    use_live_only: $("#seedLiveOnly").checked,
    viability_percent: s.viability_percent,
  });
  $("#recipeCellVol").textContent = `${plan.cell_suspension_ml.toFixed(3)} mL`;
  $("#recipeMediaVol").textContent = `${plan.fresh_media_ml.toFixed(3)} mL`;
  $("#recipeTotalCells").textContent = formatSci(plan.total_cells_needed);
  $("#recipeTotalVol").textContent = `${plan.total_final_volume_ml.toFixed(2)} mL`;
  $("#recipeGuidance").textContent = plan.guidance;
}

/* ---------- Inspector Rendering ---------- */

function formatSci(val) {
  if (!val || val <= 0) return "0";
  const exp = Math.floor(Math.log10(val));
  const mant = val / Math.pow(10, exp);
  const sup = { "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹" };
  return `${mant.toFixed(2)} × 10${String(exp).split("").map((c) => sup[c] || c).join("")}`;
}

function renderInspector() {
  const a = state.analysis;
  if (!a) return;
  const s = a.summary;
  const q = a.quality;
  const cal = a.calibration;

  $("#concValue").textContent = formatSci(s.concentration_per_ml);
  $("#concCI").textContent = s.included_total > 0
    ? `95% CI ${formatSci(s.concentration_ci95_low)} – ${formatSci(s.concentration_ci95_high)}`
    : "95% CI —";

  const pct = Math.max(0, Math.min(100, s.viability_percent));
  const bar = $("#viabBarFill");
  if (bar) bar.style.width = `${pct.toFixed(1)}%`;
  $("#viabValue").textContent = `${pct.toFixed(1)}%`;

  $("#liveCount").textContent = s.included_live;
  $("#deadCount").textContent = s.included_dead;
  $("#meanPerSq").textContent = s.mean_per_large_square.toFixed(1);
  $("#poissonCV").textContent = s.included_total > 0 ? `${s.poisson_cv_percent.toFixed(1)}%` : "—";

  $("#scaleChip").textContent = `${cal.px_per_micron.toFixed(2)} px/µm`;
  $("#timingChip").textContent = a.timings_ms?.total ? `${Math.round(a.timings_ms.total)} ms` : "Saved";

  const gtChip = $("#demoGtChip");
  if (a.demo_meta) {
    gtChip.classList.remove("hidden");
    gtChip.textContent = `Ref ${a.demo_meta.gt_count} (${a.demo_meta.gt_live}L/${a.demo_meta.gt_dead}D)`;
  } else {
    gtChip.classList.add("hidden");
  }

  $("#dilutionInput").value = s.dilution_factor;
  $$("[data-dilution]").forEach((b) => b.classList.toggle("active", parseFloat(b.dataset.dilution) === s.dilution_factor));
  const chamberNames = {
    neubauer_improved: "Neubauer (0.1 mm)",
    burker: "Bürker (0.1 mm)",
    fuchs_rosenthal: "Fuchs-Rosenthal (0.2 mm)",
  };
  $("#chamberLabel").textContent = chamberNames[s.chamber_type] || s.chamber_type;

  const mat = $("#squareMatrix");
  mat.innerHTML = "";
  const is3x3 = cal.grid_mode === "full_grid_3mm";
  $("#gridModeBadge").textContent = is3x3 ? "3×3 mm" : cal.grid_mode === "free_fov" ? "Free FOV" : "1×1 mm";
  mat.className = `square-matrix ${is3x3 ? "grid-3" : "grid-1"}`;
  (s.per_square || []).forEach((sq) => {
    const cell = document.createElement("button");
    cell.className = `sq-cell ${sq.selected ? "selected" : ""} ${sq.is_outlier ? "outlier" : ""}`;
    cell.innerHTML = `<span class="sq-total mono">${sq.total}</span><span class="sq-sub mono">${sq.live}L · ${sq.dead}D</span>`;
    if (is3x3) cell.addEventListener("click", () => toggleSquare(sq.index));
    mat.appendChild(cell);
  });

  const qcBadge = $("#qcBadge");
  qcBadge.className = `status-text ${q.qc_status}`;
  qcBadge.textContent = q.qc_status === "pass" ? "Good" : q.qc_status === "warn" ? "Check" : "Blurry";
  const focusLabel = q.focus_score >= 80 ? "Sharp" : q.focus_score >= 25 ? "Fair" : "Soft";
  $("#qcFocus").textContent = `${focusLabel} (${q.focus_score.toFixed(0)})`;
  $("#qcGlare").textContent = `${(q.glare_ratio * 100).toFixed(1)}%`;
  $("#qcUniform").textContent = `${Math.round(q.illumination_uniformity * 100)}%`;
  $("#qcCal").textContent = cal.auto_detected ? "Auto" : "Manual";

  const wList = $("#warningsList");
  wList.innerHTML = "";
  const allWarnings = [...new Set([...(q.warnings || []), ...(s.warnings || [])])];
  allWarnings.forEach((w) => {
    const box = document.createElement("div");
    box.className = "warning-box";
    box.textContent = w;
    wList.appendChild(box);
  });
}

function toggleSquare(idx) {
  let sel = [...(state.params.selected_squares || [0, 2, 6, 8])];
  if (sel.includes(idx)) {
    if (sel.length > 1) sel = sel.filter((x) => x !== idx);
  } else {
    sel.push(idx);
    sel.sort((a, b) => a - b);
  }
  state.params.selected_squares = sel;
  recomputeCounts();
}

/* ---------- Canvas Rendering ---------- */

function resizeCanvas() {
  const rect = $("#canvasViewport").getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}

function fitImageToCanvas() {
  if (!state.baseCanvas) return;
  const rect = $("#canvasViewport").getBoundingClientRect();
  const pad = 42;
  const sx = (rect.width - pad * 2) / state.baseCanvas.width;
  const sy = (rect.height - pad * 2) / state.baseCanvas.height;
  state.zoom = Math.max(0.1, Math.min(sx, sy));
  state.panX = (rect.width - state.baseCanvas.width * state.zoom) * 0.5;
  state.panY = (rect.height - state.baseCanvas.height * state.zoom) * 0.5;
  $("#zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
  draw();
}

function zoomBy(factor, cx = null, cy = null) {
  const rect = $("#canvasViewport").getBoundingClientRect();
  const x = cx ?? rect.width * 0.5;
  const y = cy ?? rect.height * 0.5;
  const ix = (x - state.panX) / state.zoom;
  const iy = (y - state.panY) / state.zoom;
  state.zoom = Math.max(0.15, Math.min(10, state.zoom * factor));
  state.panX = x - ix * state.zoom;
  state.panY = y - iy * state.zoom;
  $("#zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
  draw();
}

function screenToImage(sx, sy) {
  return { x: (sx - state.panX) / state.zoom, y: (sy - state.panY) / state.zoom };
}

function getCssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function draw() {
  const rect = $("#canvasViewport").getBoundingClientRect();
  ctx.clearRect(0, 0, rect.width, rect.height);
  if (!state.baseCanvas || !state.analysis) return;

  const imgW = state.analysis.image_width;
  const imgH = state.analysis.image_height;
  const underlay = state.layers.underlay;
  const drawSrc = underlay === "original" ? state.baseCanvas : (state.debugCanvases[underlay] || state.baseCanvas);

  ctx.save();
  ctx.translate(state.panX, state.panY);
  ctx.scale(state.zoom, state.zoom);
  ctx.imageSmoothingEnabled = state.zoom < 3;
  ctx.drawImage(drawSrc, 0, 0, imgW, imgH);

  if (state.layers.grid) drawGridOverlay();
  if (state.layers.detections) drawDetections();

  if (state.isLassoing && state.lassoPoints.length > 1) {
    ctx.beginPath();
    ctx.moveTo(state.lassoPoints[0].x, state.lassoPoints[0].y);
    for (let i = 1; i < state.lassoPoints.length; i++) ctx.lineTo(state.lassoPoints[i].x, state.lassoPoints[i].y);
    ctx.closePath();
    ctx.fillStyle = "rgba(215, 0, 21, 0.14)";
    ctx.fill();
    ctx.lineWidth = 2 / state.zoom;
    ctx.setLineDash([6 / state.zoom, 4 / state.zoom]);
    ctx.strokeStyle = getCssVar("--dead");
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
}

function drawGridOverlay() {
  const cal = state.analysis.calibration;
  if (cal.grid_mode === "free_fov") return;
  const { origin_x: ox, origin_y: oy, grid_width_px: gw, grid_height_px: gh } = cal;
  const lw = 1.6 / state.zoom;
  const liveCol = getCssVar("--live");
  const deadCol = getCssVar("--dead");
  const accent = getCssVar("--accent");

  const divs = cal.grid_mode === "full_grid_3mm" ? 3 : 4;
  ctx.strokeStyle = "rgba(110, 110, 115, 0.45)";
  ctx.lineWidth = 1.0 / state.zoom;
  ctx.beginPath();
  for (let i = 1; i < divs; i++) {
    const x = ox + (gw * i) / divs;
    const y = oy + (gh * i) / divs;
    ctx.moveTo(x, oy); ctx.lineTo(x, oy + gh);
    ctx.moveTo(ox, y); ctx.lineTo(ox + gw, y);
  }
  ctx.stroke();

  ctx.lineWidth = lw;
  ctx.strokeStyle = liveCol;
  ctx.beginPath();
  ctx.moveTo(ox, oy + gh); ctx.lineTo(ox, oy); ctx.lineTo(ox + gw, oy);
  ctx.stroke();

  ctx.strokeStyle = deadCol;
  ctx.setLineDash([6 / state.zoom, 5 / state.zoom]);
  ctx.beginPath();
  ctx.moveTo(ox + gw, oy); ctx.lineTo(ox + gw, oy + gh); ctx.lineTo(ox, oy + gh);
  ctx.stroke();
  ctx.setLineDash([]);

  if (state.tool === "calibrate") {
    const hs = 9 / state.zoom;
    [[ox, oy], [ox + gw, oy], [ox + gw, oy + gh], [ox, oy + gh]].forEach(([hx, hy]) => {
      ctx.fillStyle = accent;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2 / state.zoom;
      ctx.beginPath();
      ctx.arc(hx, hy, hs, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
  }
}

function drawDetections() {
  const liveCol = getCssVar("--live");
  const deadCol = getCssVar("--dead");
  const warnCol = getCssVar("--warn");
  const baseLw = Math.max(1.4, 2.0 / state.zoom);

  for (const c of state.analysis.cells) {
    if (!c.is_included && !state.layers.excluded) continue;
    const isHover = c.id === state.hoverCellId;
    const r = Math.max(4.5, c.radius_px);
    const color = !c.is_included ? "#86868b" : c.is_live ? liveCol : deadCol;

    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.lineWidth = isHover ? baseLw * 1.9 : baseLw;
    ctx.strokeStyle = color;
    ctx.stroke();

    if (isHover) {
      ctx.fillStyle = c.is_live ? "rgba(36,138,61,0.18)" : "rgba(215,0,21,0.18)";
      ctx.fill();
    }

    ctx.beginPath();
    ctx.arc(c.x, c.y, Math.max(1.3, 1.8 / state.zoom), 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    if (state.layers.clumps && c.was_clump_split) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 3 / state.zoom, 0, Math.PI * 2);
      ctx.strokeStyle = warnCol;
      ctx.lineWidth = 1.3 / state.zoom;
      ctx.setLineDash([3 / state.zoom, 3 / state.zoom]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}

/* ---------- Editing & Undo/Redo ---------- */

function pushUndo() {
  if (!state.analysis) return;
  state.undoStack.push(JSON.parse(JSON.stringify(state.analysis.cells)));
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
  updateUndoButtons();
}

function undo() {
  if (!state.undoStack.length || !state.analysis) return;
  state.redoStack.push(JSON.parse(JSON.stringify(state.analysis.cells)));
  state.analysis.cells = state.undoStack.pop();
  updateUndoButtons();
  recomputeCounts();
}

function redo() {
  if (!state.redoStack.length || !state.analysis) return;
  state.undoStack.push(JSON.parse(JSON.stringify(state.analysis.cells)));
  state.analysis.cells = state.redoStack.pop();
  updateUndoButtons();
  recomputeCounts();
}

function updateUndoButtons() {
  $("#undoBtn").disabled = state.undoStack.length === 0;
  $("#redoBtn").disabled = state.redoStack.length === 0;
}

function findCellNear(ix, iy) {
  if (!state.analysis) return null;
  let best = null, bestD = Infinity;
  const minHit = Math.max(8, 12 / state.zoom);
  for (const c of state.analysis.cells) {
    const d = Math.hypot(c.x - ix, c.y - iy);
    if (d <= Math.max(minHit, c.radius_px * 1.25) && d < bestD) { bestD = d; best = c; }
  }
  return best;
}

function onCanvasWheel(e) {
  if (!state.baseCanvas) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  zoomBy(e.deltaY < 0 ? 1.14 : 0.88, e.clientX - rect.left, e.clientY - rect.top);
}

function onPointerDown(e) {
  if (!state.analysis) return;
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  const imgPt = screenToImage(sx, sy);

  if (e.button === 1 || state.spaceHeld) {
    state.isPanning = true;
    state.panStart = { x: sx - state.panX, y: sy - state.panY };
    canvas.style.cursor = "grabbing";
    return;
  }

  if (state.tool === "toggle") {
    const hit = findCellNear(imgPt.x, imgPt.y);
    if (hit) {
      pushUndo();
      hit.is_live = !hit.is_live;
      hit.is_manual = true;
      recomputeCounts();
    } else {
      state.isPanning = true;
      state.panStart = { x: sx - state.panX, y: sy - state.panY };
      canvas.style.cursor = "grabbing";
    }
  } else if (state.tool === "add_live" || state.tool === "add_dead") {
    pushUndo();
    const cal = state.analysis.calibration;
    const defaultR = Math.max(5.5, 7.0 * cal.px_per_micron);
    const maxId = state.analysis.cells.reduce((m, c) => Math.max(m, c.id), 0);
    state.analysis.cells.push({
      id: maxId + 1,
      x: Math.round(imgPt.x * 100) / 100,
      y: Math.round(imgPt.y * 100) / 100,
      radius_px: Math.round(defaultR * 10) / 10,
      diameter_um: Math.round(((2 * defaultR) / Math.max(cal.px_per_micron, 1e-4)) * 10) / 10,
      area_px: Math.round(Math.PI * defaultR * defaultR),
      circularity: 1, solidity: 1,
      is_live: state.tool === "add_live",
      confidence: 1,
      hue: 0, saturation: 0, value: 0, lab_l: 50, lab_a: 0, lab_b: 0, core_contrast: 0,
      was_clump_split: false, square_index: null, is_included: true, is_manual: true,
    });
    recomputeCounts();
  } else if (state.tool === "lasso") {
    state.isLassoing = true;
    state.lassoPoints = [imgPt];
  } else if (state.tool === "calibrate") {
    const cal = state.analysis.calibration;
    const hitR = 18 / state.zoom;
    const corners = {
      tl: [cal.origin_x, cal.origin_y],
      tr: [cal.origin_x + cal.grid_width_px, cal.origin_y],
      br: [cal.origin_x + cal.grid_width_px, cal.origin_y + cal.grid_height_px],
      bl: [cal.origin_x, cal.origin_y + cal.grid_height_px],
    };
    state.dragHandle = null;
    for (const [key, [hx, hy]] of Object.entries(corners)) {
      if (Math.hypot(imgPt.x - hx, imgPt.y - hy) <= hitR) { state.dragHandle = key; break; }
    }
    if (!state.dragHandle && imgPt.x >= cal.origin_x && imgPt.x <= cal.origin_x + cal.grid_width_px &&
        imgPt.y >= cal.origin_y && imgPt.y <= cal.origin_y + cal.grid_height_px) {
      state.dragHandle = "move";
    }
    if (state.dragHandle) {
      state.dragStartImg = imgPt;
      state.dragOrigCal = { ...cal };
    }
  }
}

function onPointerMove(e) {
  if (!state.analysis) return;
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  const imgPt = screenToImage(sx, sy);

  const cal = state.analysis.calibration;
  const umX = ((imgPt.x - cal.origin_x) / Math.max(cal.px_per_micron, 1e-4)).toFixed(0);
  const umY = ((imgPt.y - cal.origin_y) / Math.max(cal.px_per_micron, 1e-4)).toFixed(0);
  $("#cursorPill").textContent = `${Math.round(imgPt.x)}, ${Math.round(imgPt.y)} px · ${umX}, ${umY} µm`;

  if (state.isPanning) { state.panX = sx - state.panStart.x; state.panY = sy - state.panStart.y; draw(); return; }
  if (state.isLassoing) { state.lassoPoints.push(imgPt); draw(); return; }

  if (state.dragHandle && state.dragOrigCal) {
    const dx = imgPt.x - state.dragStartImg.x, dy = imgPt.y - state.dragStartImg.y;
    const o = state.dragOrigCal;
    if (state.dragHandle === "move") {
      cal.origin_x = o.origin_x + dx;
      cal.origin_y = o.origin_y + dy;
    } else {
      let x0 = o.origin_x, y0 = o.origin_y, x1 = o.origin_x + o.grid_width_px, y1 = o.origin_y + o.grid_height_px;
      if (state.dragHandle.includes("l")) x0 += dx;
      if (state.dragHandle.includes("r")) x1 += dx;
      if (state.dragHandle.includes("t")) y0 += dy;
      if (state.dragHandle.includes("b")) y1 += dy;
      const side = Math.max(60, Math.min(Math.abs(x1 - x0), Math.abs(y1 - y0)));
      cal.origin_x = Math.min(x0, x1);
      cal.origin_y = Math.min(y0, y1);
      cal.grid_width_px = side;
      cal.grid_height_px = side;
      const spanUm = cal.grid_mode === "full_grid_3mm" ? 3000 : 1000;
      cal.px_per_micron = Math.round((side / spanUm) * 100000) / 100000;
      cal.large_square_px = cal.px_per_micron * 1000;
      cal.auto_detected = false;
    }
    draw();
    return;
  }

  const hit = findCellNear(imgPt.x, imgPt.y);
  const tip = $("#cellTooltip");
  if (hit) {
    state.hoverCellId = hit.id;
    tip.classList.remove("hidden");
    tip.style.left = `${Math.min(rect.width - 180, sx + 14)}px`;
    tip.style.top = `${Math.max(10, sy - 42)}px`;
    tip.innerHTML = `<strong>#${hit.id} · ${hit.is_live ? "Live" : "Dead"}</strong><br/><span class="mono">Ø ${hit.diameter_um.toFixed(1)} µm · ${(hit.confidence * 100).toFixed(0)}%</span>`;
    draw();
  } else if (state.hoverCellId !== null) {
    state.hoverCellId = null;
    tip.classList.add("hidden");
    draw();
  }
}

function onPointerUp() {
  if (state.isPanning) { state.isPanning = false; updateCursor(); }
  if (state.dragHandle) { state.dragHandle = null; recomputeCounts(); }
  if (state.isLassoing) {
    state.isLassoing = false;
    const pts = state.lassoPoints;
    state.lassoPoints = [];
    if (pts.length <= 4) {
      const hit = findCellNear(pts[0].x, pts[0].y);
      if (hit) {
        pushUndo();
        state.analysis.cells = state.analysis.cells.filter((c) => c.id !== hit.id);
        recomputeCounts();
      }
    } else {
      const rem = state.analysis.cells.filter((c) => pointInPolygon(c.x, c.y, pts));
      if (rem.length) {
        pushUndo();
        const remSet = new Set(rem.map((c) => c.id));
        state.analysis.cells = state.analysis.cells.filter((c) => !remSet.has(c.id));
        toast(`Removed ${rem.length}`);
        recomputeCounts();
      }
    }
    draw();
  }
}

function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi) inside = !inside;
  }
  return inside;
}

/* ---------- IndexedDB History & Offline Exports ---------- */

async function saveCurrentSample() {
  if (!state.analysis) return;
  try {
    await saveSampleRecord({
      name: $("#sampleNameInput").value.trim() || "Untitled",
      project: $("#projectInput").value.trim(),
      operator: $("#operatorInput").value.trim(),
      notes: $("#notesInput").value.trim(),
      analysis: state.analysis,
      thumbnail_b64: state.thumbnailB64,
      image_b64: state.imageB64,
    });
    toast("Saved");
    refreshHistoryCount();
  } catch (err) {
    toast(`Save error: ${err.message}`);
  }
}

async function refreshHistoryCount() {
  try {
    const items = await listSampleRecords();
    $("#historyCount").textContent = items.length;
  } catch {}
}

function openHistory() {
  $("#historyBackdrop").classList.remove("hidden");
  $("#historyDrawer").classList.remove("hidden");
  loadHistory($("#historySearchInput").value);
}

function closeHistory() {
  $("#historyBackdrop").classList.add("hidden");
  $("#historyDrawer").classList.add("hidden");
}

async function loadHistory(query = "") {
  const items = await listSampleRecords(query);
  $("#historyCount").textContent = items.length;
  const list = $("#historyList");
  list.innerHTML = "";
  if (!items.length) {
    list.innerHTML = `<div class="muted" style="text-align:center;padding:28px;">No saved counts yet.</div>`;
    return;
  }
  items.forEach((item) => {
    const row = document.createElement("div");
    row.className = "history-item";
    const dt = new Date(item.created_at).toLocaleString();
    row.innerHTML = `
      ${item.thumbnail_b64 ? `<img class="history-thumb" src="${item.thumbnail_b64}" alt="" />` : `<div class="history-thumb"></div>`}
      <div class="history-meta">
        <div class="history-name">${escapeHtml(item.name)}</div>
        <div class="history-stats mono">${formatSci(item.concentration_per_ml)} /mL · ${item.viability_percent.toFixed(1)}%</div>
        <div class="history-stats">${dt}${item.project ? ` · ${escapeHtml(item.project)}` : ""}</div>
      </div>
      <button class="icon-btn" title="Delete">✕</button>
    `;
    row.querySelector(".icon-btn").addEventListener("click", async (e) => {
      e.stopPropagation();
      await deleteSampleRecord(item.id);
      loadHistory($("#historySearchInput").value);
    });
    row.addEventListener("click", async () => {
      $("#sampleNameInput").value = item.name;
      $("#projectInput").value = item.project || "";
      $("#operatorInput").value = item.operator || "";
      $("#notesInput").value = item.notes || "";
      if (item.image_b64) {
        const img = await new Promise((res, rej) => {
          const i = new Image();
          i.onload = () => res(i);
          i.onerror = rej;
          i.src = item.image_b64;
        });
        const c = document.createElement("canvas");
        c.width = item.analysis.image_width;
        c.height = item.analysis.image_height;
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        hydrateSession(item.analysis, c);
      } else {
        state.analysis = item.analysis;
        renderInspector();
        updateSeeding();
        draw();
      }
      closeHistory();
      toast(`Loaded ${item.name}`);
    });
    list.appendChild(row);
  });
}

async function triggerExport(kind) {
  if (!state.analysis) return;
  const sampleName = ($("#sampleNameInput").value.trim() || "sample").replace(/[^a-zA-Z0-9_-]/g, "_");
  const meta = {
    sampleName,
    project: $("#projectInput").value.trim(),
    operator: $("#operatorInput").value.trim(),
    notes: $("#notesInput").value.trim(),
  };
  if (kind === "summary") {
    const csv = buildSummaryCSV(state.analysis, meta);
    triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${sampleName}_summary.csv`);
  } else if (kind === "detections") {
    const csv = buildDetectionsCSV(state.analysis);
    triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${sampleName}_cells.csv`);
  } else if (kind === "png" && state.baseCanvas) {
    const ann = renderAnnotatedCanvas(state.baseCanvas, state.analysis);
    ann.toBlob((blob) => { if (blob) triggerDownload(blob, `${sampleName}_annotated.png`); }, "image/png");
  } else if (kind === "pdf") {
    const blob = await buildPDFBlob(state.baseCanvas, state.analysis, meta);
    triggerDownload(blob, `${sampleName}_report.pdf`);
  }
}

/* ---------- Camera Capture ---------- */

async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $("#nativeCameraInput").click();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    state.cameraStream = stream;
    $("#cameraVideo").srcObject = stream;
    $("#cameraModal").classList.remove("hidden");
  } catch {
    $("#nativeCameraInput").click();
  }
}

function closeCamera() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  $("#cameraModal").classList.add("hidden");
}

function snapCamera() {
  const video = $("#cameraVideo");
  const c = document.createElement("canvas");
  c.width = video.videoWidth || 1280;
  c.height = video.videoHeight || 960;
  c.getContext("2d").drawImage(video, 0, 0);
  closeCamera();
  $("#sampleNameInput").value = `Capture_${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
  showAnalyzing(true);
  analyzeCanvas(c);
}

function showAnalyzing(show) {
  $("#analyzingOverlay").classList.toggle("hidden", !show);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

init();

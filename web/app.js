/**
 * CytoCount client-side PWA controller
 * Runs CV in a Web Worker, stores History in IndexedDB, exports CSV/PNG/PDF offline.
 */

import {
  CELL_PROFILES,
  DEMO_PRESETS,
  analyzeInStages,
  buildDebugLayer,
  defaultParams,
  prepareStage1,
  summarizeCounts,
  imageToGrid,
  computeSeedingPlan,
  generateSyntheticSlide,
} from "./engine/cv-core.js";
import {
  ALL_FL_CHANNELS,
  AOPI_CHANNELS,
  FL_CHANNELS,
  FLUORESCENCE_TASKS,
  channelColorRGB,
  defaultFluorescenceParams,
  interpolationGain,
  makeCell,
  measureCells,
  planeFromRGBA,
  refreshFluorescence,
  runFluorescenceTask,
} from "./engine/fluorescence.js";
import {
  DIAMETER_GATE_PRESETS,
  applyDiameterGate,
  buildDiameterHistogram,
  diameterBounds,
  renderDiameterHistogramSVG,
} from "./ui/diameter-gate.js";
import { formatAopiCardHTML } from "./ui/aopi-mode.js";
import { isTIFF } from "./engine/tiff-decoder.js";
import {
  createAutoSnapMonitor,
  fuseFocusStackRGBA,
} from "./engine/focus-stack.js";
import {
  calibrateFromControl,
  buildSpilloverMatrix,
  applySpilloverCompensation,
  restoreRawIntensities,
} from "./engine/fl-compensation.js";
import {
  computeChamberWorkingRange,
  computeLowCountAdvice,
  computeResuspensionPlan,
  computeSingleCellLoading,
  computeGrowthAnalytics,
  renderGrowthSparklineSVG,
} from "./engine/lab-math.js";
// Namespace import: the fingerprint helpers are optional, and a missing named import would stop the app.
import * as benchAssist from "./engine/bench-assist.js";
import {
  computeGuidedProgress,
  formatSpokenSummary,
  createSpeechAnnouncer,
  estimateBackgroundIlluminant,
  calibrateMicroscopeProfile,
  loadMicroscopeProfiles,
  saveMicroscopeProfile,
  deleteMicroscopeProfile,
} from "./engine/bench-assist.js";
import {
  countSampleRecords,
  deleteSampleRecord,
  filterSampleRecords,
  getSampleRecord,
  listSampleRecords,
  newId,
  requestPersistentStorage,
  saveSampleRecord,
} from "./db.js";
import {
  CHAMBERS,
  SATURATED_POOL_BLOCKER,
  buildBulkHistoryCSV,
  buildEmailExport,
  buildHistoryShareText,
  buildShareSummaryText,
  buildSummaryCSV,
  buildDetectionsCSV,
  buildPDFBlob,
  chamberDepth,
  drawFluorescenceRings,
  drawSquares,
  effectiveQuality,
  isGrayscale,
  openMailto,
  poolBlocker,
  pooledName,
  poolReplicateRecords,
  renderAnnotatedCanvas,
  replicateNotes,
  resolveVerdict,
  shareOrDownloadFile,
  triggerDownload,
  viabilityOf,
  wilsonInterval95,
} from "./export.js";

const WORK_SIDE = 1600; // longest side of the photo as shown and saved. Cells, grid, and scale are in its pixels
const EYEPIECE_SIDE = 2400; // longest side of an eyepiece view cut from the original for small cells
const SMALL_CELL_UM = 9; // cells expected to be this small are counted in that sharper view

const COUNTESS_PX_PER_UM = 1.148; // at full image size
const COUNTESS_WIDTH = 2592;      // full image width in px
const COUNTESS_ASPECT = 2592 / 1944;

// Which squares are counted, kept per grid because the numbering differs.
const SQUARE_DEFAULTS = { full_grid_3mm: [0, 2, 6, 8], center_5x5_1mm: [0, 4, 12, 20, 24] };

/** Scale range the app accepts, in px/µm. */
const SCALE_MIN = 0.02, SCALE_MAX = 50;

/**
 * A scale set by hand belongs to one image size, so its source and the long side (px) of the canvas it was set
 * on are kept with it. Source: "two_tap", "grid_drag", "typed", "carried", or null. A carried scale was measured on
 * an earlier square of the pool, whose id is in manualScaleFrom.
 */
const NO_MANUAL_SCALE = { manual_px_per_micron: null, manualScaleSource: null, manualScaleRefDim: null, manualScaleFrom: null };

const newFluorescence = () => ({
  // Also set by some sources: isDemo, savedView, countess, gatesBefore (gates to restore after the demo).
  bf: null,             // { canvas, name, stem, width, height, origWidth, origHeight }
  channels: {},         // key -> { plane, white, name, stem, width, height, origWidth, origHeight }
  signals: {},          // key -> background-subtracted Float32Array from the last run
  tints: {},            // key -> false-color canvas
  visible: { BF: true, GFP: true, RFP: true, CFP: true, AO: true, PI: true },
  assayMode: "standard", // "standard" or "aopi"
  pxPerUm: null,        // at full image size; null = unknown
  scaleSource: "",
});

const state = {
  mode: "brightfield",
  fl: newFluorescence(),
  diamGate: { min: null, max: null }, // post-count non-destructive diameter gate in µm
  bfOpacity: 0.45,
  frameScale: null,       // Brightfield mode: known working px/µm of a Countess TIFF
  analysis: null,         // the open photo. What is shown and used as the result is activeResult()
  savedPool: null,        // a pooled History record that is open: { id, name, isPooled, summary, ... }. It has no photo
  recipeOverride: "",     // overrideKey() of the count whose doubtful volumes the user asked to see
  baseCanvas: null,       // Offscreen canvas holding the loaded upright RGB image
  thumbnailB64: null,
  imageB64: null,
  debugCanvases: {},      // layer name -> { canvas, box }, filled when a layer is first looked at
  photoId: null,          // identifies the open photo in the replicate pool and in the worker's cache
  photoFrom: "file",      // "file", "camera", or "phone": where another photo of the sample would come from
  saved: null,            // { id, created_at } once auto-saved, so later edits replace that record
  dirty: false,           // edited since it was auto-saved
  countess: null,         // settings to restore after leaving the Countess 3 preset
  recordStash: null,      // the session's own settings while a History record is open
  squares: { ...SQUARE_DEFAULTS },
  partialSquares: null,   // squares chosen on the open photo's cropped grid; null = all complete ones

  zoom: 1,
  panX: 0,
  panY: 0,
  autoFit: true,          // refit on resize until the user zooms or pans
  isPanning: false,
  activePointer: null,    // pointer that owns the current tap, pan, lasso, or grid drag
  pendingTap: null,       // { sx, sy, imgPt } of a press that acts when it lifts, unless it becomes a drag or pinch
  spaceHeld: false,
  panStart: { x: 0, y: 0 },

  tool: "toggle",
  lassoPoints: [],
  isLassoing: false,
  dragHandle: null,
  dragStartImg: null,
  dragOrigCal: null,
  dragSnapshot: null,     // undo step for the grid drag in progress
  hoverCellId: null,

  undoStack: [],
  redoStack: [],

  layers: {
    detections: true,
    grid: true,
    clumps: false,
    excluded: true,
    negative: true,
    underlay: "original",
  },

  params: { ...defaultParams(), ...NO_MANUAL_SCALE },
  manualGridOverride: null, // preserves user-adjusted grid box across Recount for the current photo
  twoTap: { p1: null, p2: null, hoverPt: null, spanUm: 250 },
  cameraStream: null,
  calibratingDeadCell: false,
  scopeProfiles: [],
  activeScopeProfileId: "",
  flControl: null,
  flSpillover: {},
  calcTab: "plating",
};

const activePointers = new Map(); // pointerId -> { sx, sy } for smooth 2-finger pinch-to-zoom
let pinchState = null;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/** "localStorage" or "sessionStorage", or a memory stand-in where the browser blocks it (sandboxed iframes). */
function safeStorage(kind) {
  try {
    const store = window[kind];
    store.getItem("cytocount-probe");
    return store;
  } catch {
    const kept = (safeStorage.memory ??= { localStorage: new Map(), sessionStorage: new Map() })[kind];
    return {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => { kept.set(key, String(value)); },
      removeItem: (key) => { kept.delete(key); },
    };
  }
}

/** Store a plain string. Full or blocked storage only costs the setting its memory. */
function storeText(kind, key, value) {
  try {
    safeStorage(kind).setItem(key, value);
  } catch {}
}

const canvas = $("#mainCanvas");
const ctx = canvas.getContext("2d");

/** Context of a canvas whose pixels are read back. Only the first getContext call of a canvas sets this. */
const readable2d = (c) => c.getContext("2d", { willReadFrequently: true });

// Web Worker with graceful main-thread fallback
let worker = null;
let workerJobId = 0;
let workerAnswered = false;
let workerRestarts = 0;
const workerPending = new Map();

function initWorker() {
  try {
    const w = new Worker(new URL("./engine/worker.js", import.meta.url), { type: "module" });
    worker = w;
    workerAnswered = false;
    w.onmessage = (e) => {
      workerAnswered = true;
      const { id, ok, data, result, imageBuffer, width, height, error } = e.data;
      const job = workerPending.get(id);
      if (!job) return;
      workerPending.delete(id);
      if (ok) job.resolve(data || { result, imageBuffer, width, height });
      else job.reject(new Error(error || "Worker error"));
    };
    w.onerror = w.onmessageerror = (e) => {
      e.preventDefault?.();
      if (worker === w) dropWorker();
    };
  } catch {
    worker = null;
  }
}

/** The worker crashed or never loaded (e.g. file://). Its jobs would wait forever, so end them all. */
function dropWorker() {
  const answered = workerAnswered;
  worker?.terminate();
  worker = null;
  const jobs = [...workerPending.values()];
  workerPending.clear();
  for (const job of jobs) job.reject(Object.assign(new Error("Analysis stopped unexpectedly"), { workerLost: true }));
  // One that worked before may work again. One that never answered is blocked by the browser.
  if (answered && workerRestarts < 2) {
    workerRestarts++;
    initWorker();
  }
}

/** The stages { imageId, s1, s2 } of the last photo counted on the main thread, as worker.js keeps them. */
let mainStages = null;

/** The same jobs on the main thread, with the same replies. Errors reject the promise, as they do with a worker. */
async function runOnMainThread(type, payload) {
  await new Promise((resolve) => setTimeout(resolve, 20)); // lets the "Counting…" overlay paint
  if (FLUORESCENCE_TASKS.has(type)) return runFluorescenceTask(type, payload).data;
  if (type === "fuse_focus_stack") return fuseFocusStackRGBA(payload.frames, payload.options);
  const { imageId = null, params } = payload;
  const count = (rgba, width, height, settings) => {
    if (imageId !== null) mainStages = null; // frees the last photo before the next one needs the memory
    const { result, s1, s2 } = analyzeInStages(rgba, width, height, settings);
    if (imageId !== null) mainStages = { imageId, s1, s2 };
    return result;
  };
  if (type === "recount" || type === "get_debug_layer") {
    if (imageId === null || mainStages?.imageId !== imageId) return { cacheMiss: true };
    if (type === "get_debug_layer") return { layer: buildDebugLayer(mainStages.s1, mainStages.s2, payload.layer) };
    const { width, height } = mainStages.s1;
    const again = analyzeInStages(null, width, height, params, false, mainStages);
    if (!again) return { cacheMiss: true };
    mainStages = { imageId, s1: again.s1, s2: again.s2 };
    return { result: again.result };
  }
  if (type === "demo") {
    const preset = DEMO_PRESETS.find((d) => d.name === payload.name) || DEMO_PRESETS[0];
    const slide = generateSyntheticSlide(preset);
    const result = count(slide.rgba, slide.width, slide.height, { ...params, grid_mode: preset.grid_mode });
    result.demo_meta = slide.meta;
    return { result, imageBuffer: slide.rgba.buffer, width: slide.width, height: slide.height };
  }
  if (type === "analyze") return { result: count(new Uint8ClampedArray(payload.buffer), payload.width, payload.height, params) };
  throw new Error(`Unknown task: ${type}`);
}

/**
 * Run one job. Transferred buffers are gone if the worker is lost, so a caller that transfers
 * passes `reload` to build the payload again for the main thread.
 */
async function runWorkerJob(type, payload, { transfer = [], reload = null } = {}) {
  if (!worker) return runOnMainThread(type, payload);
  try {
    return await new Promise((resolve, reject) => {
      const id = ++workerJobId;
      workerPending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, type, payload }, transfer);
      } catch (err) {
        workerPending.delete(id);
        reject(err);
      }
    });
  } catch (err) {
    if (!err?.workerLost || (transfer.length && !reload)) throw err;
    return runOnMainThread(type, reload ? await reload() : payload);
  }
}

/* ---------- Init & Service Worker ---------- */

function init() {
  initTheme();
  initWorker();
  populateDemoMenu();
  initVoice();
  renderCellTypes();
  initCellType();
  initChamber();
  initScopeProfiles();
  initFlControl();
  bindEvents();
  bindFluorescenceEvents();
  bindCalculatorEvents();
  renderChannelList();
  renderScale();
  renderGridAlignControls();
  renderBatch();
  showSession(); // a pool kept from before the page was reloaded is a result without an open photo
  refreshHistoryCount();
  requestPersistentStorage();
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);
  if ("serviceWorker" in navigator && !window.__OSI_HOST__) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

function initTheme() {
  const saved = safeStorage("localStorage").getItem("cytocount-theme");
  applyTheme(saved === "light" ? "light" : "dark");
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  storeText("localStorage", "cytocount-theme", theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute("content", theme === "dark" ? "#141416" : "#ffffff");
  $$("[data-theme-set]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeSet === theme);
    btn.setAttribute("aria-checked", String(btn.dataset.themeSet === theme));
  });
  redrawHistograms();
  if (!$("#historyDrawer").classList.contains("hidden")) renderHistoryGrowth(visibleHistory());
  draw();
}

/** Short message. With `action`, it carries a button and returns a function that removes the toast. */
function toast(msg, { ms = 2600, action = "", onAction = null } = {}) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  if (action) {
    el.append(" · ");
    const btn = document.createElement("button");
    btn.className = "link-btn";
    btn.textContent = action;
    btn.style.pointerEvents = "auto"; // the stack itself lets clicks through
    btn.addEventListener("click", () => { el.remove(); onAction?.(); });
    el.append(btn);
  }
  $("#toastStack").appendChild(el);
  setTimeout(() => el.remove(), ms);
  return () => el.remove();
}

/** "a.heic, b.pdf and 3 more" */
function nameList(names, max = 3) {
  const more = names.length - max;
  return more > 0 ? `${names.slice(0, max).join(", ")} and ${more} more` : names.join(", ");
}

function setDropdown(el, open) {
  el.classList.toggle("open", open);
  el.querySelector("button")?.setAttribute("aria-expanded", String(open));
}

const closeDropdowns = () => $$(".dropdown").forEach((d) => setDropdown(d, false));

const GRID_LABELS = { single_square_1mm: "1×1 mm", full_grid_3mm: "3×3 mm", center_5x5_1mm: "5×5 center", free_fov: "Free FOV" };

function populateDemoMenu() {
  const menu = $("#demoList");
  menu.innerHTML = "";
  DEMO_PRESETS.forEach((d) => {
    const btn = document.createElement("button");
    btn.className = "dropdown-item";
    btn.innerHTML = `<span>${d.title}</span><small>${GRID_LABELS[d.grid_mode] || ""}</small>`;
    btn.addEventListener("click", () => {
      closeDropdowns();
      loadDemo(d.name);
    });
    menu.appendChild(btn);
  });
  const fl = document.createElement("button");
  fl.className = "dropdown-item";
  fl.innerHTML = "<span>Fluorescence (GFP + RFP)</span><small>Brightfield + 2 channels</small>";
  fl.addEventListener("click", () => {
    closeDropdowns();
    loadFluorescenceDemo();
  });
  menu.appendChild(fl);
}

/* ---------- Events ---------- */

function bindEvents() {
  $$("[data-theme-set]").forEach((b) => b.addEventListener("click", () => applyTheme(b.dataset.themeSet)));

  $$(".tab-btn").forEach((btn) => btn.addEventListener("click", () => showTab(btn.dataset.tab)));

  ["demoDropdown", "exportDropdown", "layerDropdown", "scaleDropdown"].forEach((id) => {
    const el = $(`#${id}`);
    el.querySelector("button").addEventListener("click", (e) => {
      e.stopPropagation();
      const wasOpen = el.classList.contains("open");
      closeDropdowns();
      if (!wasOpen) setDropdown(el, true);
    });
  });
  // Closing the page ends the time to undo a delete.
  window.addEventListener("pagehide", () => pendingDeletes.forEach((commit) => commit()));
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".dropdown")) closeDropdowns();
  });

  const onPicked = (open) => (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length) open(files);
  };
  $("#fileInput").addEventListener("change", onPicked(openFiles));
  // These are labels, which the keyboard cannot press by itself.
  $$("[data-open-files]").forEach((el) => el.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.stopPropagation();
    $("#fileInput").click();
  }));
  // Phones name every photo "image.jpg", so these get a time stamp instead.
  $("#nativeCameraInput").addEventListener("change", onPicked((files) =>
    runPhotos(files.map((f) => async (params) => ({ ...(await readPhoto(f, params)), name: captureName() })), { from: "phone" })
  ));

  const dropZone = $("#dropZone");
  ["dragenter", "dragover"].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add("drag-over"); }));
  ["dragleave", "drop"].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove("drag-over"); }));
  dropZone.addEventListener("drop", (e) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) openFiles(files);
  });

  $("#loadDefaultDemoBtn").addEventListener("click", () => loadDemo("standard_10x"));
  $("#loadClumpDemoBtn").addEventListener("click", () => loadDemo("clumped_doublets"));

  $$("[data-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));
  ["#qcAlertCalBtn", "#verdictBtn"].forEach((id) => $(id).addEventListener("click", (e) => runVerdictAction(e.currentTarget.dataset.action)));
  $("#recipeScaleBtn").addEventListener("click", () => runVerdictAction("two_tap"));
  $("#recipeOverrideBtn").addEventListener("click", () => {
    const active = activeResult();
    if (!active) return;
    state.recipeOverride = overrideKey(active);
    updateSeeding();
  });
  $("#recipeJumpBtn").addEventListener("click", () => {
    showTab("seeding");
    $("#tab-seeding").scrollIntoView({ block: "start" });
  });
  $("#cellTypeChip").addEventListener("click", () => {
    showTab("params");
    const section = $("#cellTypeSection");
    section.scrollIntoView({ block: "center" });
    section.querySelector(".active")?.focus({ preventScroll: true });
  });
  const fromScaleMenu = (run) => () => { closeDropdowns(); run(); };
  $("#scaleMenuTapBtn").addEventListener("click", fromScaleMenu(startTwoTapScale));
  $("#scaleMenuAutoBtn").addEventListener("click", fromScaleMenu(resetScaleToAuto));
  $("#scaleMenuGridBtn").addEventListener("click", fromScaleMenu(() => {
    if (state.analysis?.calibration.grid_mode === "free_fov") {
      toast("Free FOV counts the whole photo, so there is no grid to align");
      return;
    }
    setTool("calibrate");
    toast("Drag the grid or its corners. Choose Toggle when it fits.", { ms: 4000 });
  }));
  $$("[data-span-um]").forEach((b) =>
    b.addEventListener("click", () => {
      state.twoTap.spanUm = parseFloat(b.dataset.spanUm) || 250;
      renderTwoTapBar();
      draw();
    })
  );
  $("#twoTapAutoBtn").addEventListener("click", resetScaleToAuto);
  $("#twoTapCancelBtn").addEventListener("click", () => setTool("toggle"));
  $("#scaleAutoBtn").addEventListener("click", resetScaleToAuto);

  let rotEditing = false;
  $("#gridRotSlider").addEventListener("change", () => { rotEditing = false; });
  $("#gridRotSlider").addEventListener("input", (e) => {
    if (!state.analysis || state.analysis.summary.fluorescence) return;
    if (!rotEditing) pushUndo();
    rotEditing = true;
    applyManualGridRotation(parseFloat(e.target.value) || 0);
  });
  $("#gridRotResetBtn").addEventListener("click", () => {
    if (!state.analysis || state.analysis.summary.fluorescence) return;
    if ((state.analysis.calibration.rotation_deg || 0) === 0) return;
    pushUndo();
    applyManualGridRotation(0);
  });
  $("#recountAlignedBtn").addEventListener("click", () => {
    if (state.mode === "brightfield" && state.baseCanvas) analyzeCurrentCanvas();
  });

  $("#undoBtn").addEventListener("click", undo);
  $("#redoBtn").addEventListener("click", redo);

  $("#zoomInBtn").addEventListener("click", () => zoomBy(1.25));
  $("#zoomOutBtn").addEventListener("click", () => zoomBy(0.8));
  $("#zoomFitBtn").addEventListener("click", fitImageToCanvas);

  $("#layerDetections").addEventListener("change", (e) => { state.layers.detections = e.target.checked; draw(); });
  $("#layerGrid").addEventListener("change", (e) => { state.layers.grid = e.target.checked; draw(); });
  $("#layerClumps").addEventListener("change", (e) => { state.layers.clumps = e.target.checked; draw(); });
  $("#layerExcluded").addEventListener("change", (e) => { state.layers.excluded = e.target.checked; draw(); });
  $$("input[name='underlay']").forEach((r) => r.addEventListener("change", (e) => {
    state.layers.underlay = e.target.value;
    draw();
    loadLayer();
  }));

  $$("[data-dilution]").forEach((b) => b.addEventListener("click", () => setDilution(parseFloat(b.dataset.dilution))));
  $("#dilutionInput").addEventListener("change", (e) => { const v = parseFloat(e.target.value); if (v > 0) setDilution(v); });

  $$("[data-fov]").forEach((b) => b.addEventListener("click", () => chooseFov(b.dataset.fov)));
  $$("[data-cell-profile]").forEach((b) => b.addEventListener("click", () => chooseCellType(b.dataset.cellProfile)));
  $("#sensSlider").addEventListener("input", (e) => {
    state.params.sensitivity = parseFloat(e.target.value);
    $("#sensVal").textContent = state.params.sensitivity.toFixed(2);
  });
  $("#blueLabSlider").addEventListener("input", (e) => {
    state.params.blue_lab_b_threshold = parseFloat(e.target.value);
    $("#blueLabVal").textContent = state.params.blue_lab_b_threshold.toFixed(1);
  });
  $("#chamberSelect").addEventListener("change", (e) => {
    if (refuseForSavedMean()) return;
    state.params.chamber_type = e.target.value;
    if (state.countess) {
      state.countess = null; // chosen by hand, so there is nothing to put back
      renderFov();
    }
    chamberPicked();
  });
  $("#depthInput").addEventListener("change", (e) => {
    if (refuseForSavedMean()) return;
    const v = parseFloat(e.target.value);
    state.params.custom_depth_mm = v > 0 ? v : null;
    if (!(v > 0)) e.target.value = "";
    chamberPicked();
  });
  $("#gridModeSelect").addEventListener("change", (e) => {
    if (e.target.value === "free_fov" && state.countess) return; // a Countess frame is a free field already
    chooseFov(e.target.value);
  });
  $("#minDiamInput").addEventListener("change", (e) => (state.params.min_cell_diameter_um = parseFloat(e.target.value) || 6));
  $("#maxDiamInput").addEventListener("change", (e) => (state.params.max_cell_diameter_um = parseFloat(e.target.value) || 34));
  $("#splitClumpsToggle").addEventListener("change", (e) => (state.params.split_clumps = e.target.checked));
  $("#gridSuppressToggle").addEventListener("change", (e) => (state.params.enable_grid_suppression = e.target.checked));
  $("#bokehFilterToggle").addEventListener("change", (e) => (state.params.enable_bokeh_filter = e.target.checked));

  $("#diamGateMin").addEventListener("input", (e) => {
    if (!state.analysis || state.mode !== "brightfield") return;
    const loBound = parseFloat(e.target.min);
    const val = parseFloat(e.target.value);
    const curMax = state.diamGate.max ?? parseFloat($("#diamGateMax").max);
    const clamped = Math.min(val, curMax - 1);
    state.diamGate.min = clamped <= loBound + 0.01 ? null : clamped;
    recomputeCounts();
  });
  $("#diamGateMax").addEventListener("input", (e) => {
    if (!state.analysis || state.mode !== "brightfield") return;
    const hiBound = parseFloat(e.target.max);
    const val = parseFloat(e.target.value);
    const curMin = state.diamGate.min ?? parseFloat($("#diamGateMin").min);
    const clamped = Math.max(val, curMin + 1);
    state.diamGate.max = clamped >= hiBound - 0.01 ? null : clamped;
    recomputeCounts();
  });
  $$("[data-diam-preset]").forEach((btn) =>
    btn.addEventListener("click", () => {
      if (!state.analysis || state.mode !== "brightfield") return;
      const preset = DIAMETER_GATE_PRESETS.find((p) => p.id === btn.dataset.diamPreset);
      if (!preset) return;
      state.diamGate = { min: preset.min, max: preset.max };
      recomputeCounts();
    })
  );

  $("#cellWhyPopover").addEventListener("click", onWhyClick);
  // In the capture phase, so a press that only closes the details never reaches the photo below.
  document.addEventListener("pointerdown", (e) => {
    if (!whyCell || $("#cellWhyPopover").contains(e.target)) return;
    hideWhy();
    if (e.target === canvas) e.stopPropagation();
  }, true);

  $("#reanalyzeBtn").addEventListener("click", () => {
    if (state.mode === "fluorescence") runFluorescence();
    else if (state.baseCanvas) analyzeCurrentCanvas();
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
  $("#copySummaryBtn").addEventListener("click", copySummaryRow);
  $("#shareSummaryBtn").addEventListener("click", () => triggerExport("share-csv"));
  $("#historyBtn").addEventListener("click", openHistory);
  $("#closeHistoryBtn").addEventListener("click", closeHistory);
  $("#historyBackdrop").addEventListener("click", closeHistory);
  bindHistoryEvents();
  bindBatchEvents();
  bindPoolEvents();
  bindScopeProfileEvents();

  $$("[data-export]").forEach((btn) =>
    btn.addEventListener("click", () => {
      closeDropdowns();
      triggerExport(btn.dataset.export);
    })
  );

  $("#cameraBtn").addEventListener("click", openCamera);
  $("#closeCameraBtn").addEventListener("click", dismissCamera);
  $("#cancelCameraBtn").addEventListener("click", dismissCamera);
  $("#snapCameraBtn").addEventListener("click", snapCamera);
  $("#zSweepBtn").addEventListener("click", runZSweep);
  $("#autoSnapToggle").addEventListener("change", (e) => {
    autoSnapEnabled = e.target.checked;
    if (autoSnapEnabled && !$("#cameraModal").classList.contains("hidden")) startAutoSnap();
    else stopAutoSnap();
  });
  $("#voiceReadoutToggle").addEventListener("change", (e) => setVoiceEnabled(e.target.checked));
  $("#cameraVoiceToggle").addEventListener("change", (e) => setVoiceEnabled(e.target.checked));
  $("#cameraVideo").addEventListener("loadedmetadata", () => {
    renderCameraControls();
    if (autoSnapEnabled && !$("#cameraModal").classList.contains("hidden")) startAutoSnap();
  });
  $("#guidedBtn").addEventListener("click", () => setGuided(!isGuided()));
  $("#guidedRestartBtn").addEventListener("click", clearPool);
  ["#fileInput", "#nativeCameraInput"].forEach((id) => $(id).addEventListener("cancel", () => { pool.retakeId = null; }));
  $("#keepOpenToggle").addEventListener("change", (e) => { batch.keepOpen = e.target.checked; storeBatch(); renderBatch(); });
  // The file picker only opens from inside a tap handler, so nothing may be awaited before it.
  $("#nextPhotoBtn").addEventListener("click", (e) => (e.currentTarget.dataset.from === "phone" ? $("#nativeCameraInput").click() : openCamera()));

  canvas.addEventListener("wheel", onCanvasWheel, { passive: false });
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("contextmenu", onCanvasMenu);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      handleEscape();
      return;
    }
    // A slider keeps the focus after a drag and has no undo of its own, so Undo still means the photo's.
    const isUndoKey = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z";
    const onSlider = document.activeElement?.type === "range";
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName) && !(isUndoKey && onSlider)) return;
    // Behind an open dialog, the shortcuts would change a photo nobody can see.
    if (isOpen("#cameraModal") || isOpen("#historyDrawer")) return;
    if (e.code === "Space" && spacePresses(document.activeElement)) return;
    if (e.code === "Space") { state.spaceHeld = true; canvas.style.cursor = "grab"; e.preventDefault(); }
    if (isUndoKey) {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    }
    if (e.key === "1") setTool("toggle");
    if (e.key === "2") setTool("add_live");
    if (e.key === "3") setTool("add_dead");
    if (e.key === "4") setTool("lasso");
    if (e.key === "5") setTool("calibrate");
    if (e.key === "6") setTool("two_tap_scale");
    if (e.key === "+" || e.key === "=") zoomBy(1.25);
    if (e.key === "-") zoomBy(0.8);
    if (e.key === "0") fitImageToCanvas();
  });
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space" && state.spaceHeld) { state.spaceHeld = false; updateCursor(); }
  });
}

const isOpen = (sel) => !$(sel).classList.contains("hidden");

function showTab(name) {
  $$(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === name);
    b.setAttribute("aria-selected", String(b.dataset.tab === name));
  });
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
  if (name === "seeding") updateSeeding();
}

/** Does Space belong to this control? A button clicked with the mouse keeps focus, but Space still pans. */
const spacePresses = (el) =>
  el?.tagName === "SUMMARY" || !!el?.matches?.("button:focus-visible, a:focus-visible, [role='button']:focus-visible");

/** Close the topmost thing that is open and put the focus back where it came from. */
function handleEscape() {
  if (isOpen("#cameraModal")) dismissCamera();
  else if (isOpen("#historyDrawer")) closeHistory();
  else if (whyCell) hideWhy();
  else if ($(".dropdown.open")) {
    const menu = $(".dropdown.open");
    closeDropdowns();
    menu.querySelector("button")?.focus();
  } else if (state.calibratingDeadCell) {
    setCalibratingDeadCell(false);
    toast("Calibration cancelled");
  } else if (state.tool === "two_tap_scale") {
    setTool("toggle");
  }
}

function setTool(tool) {
  if (state.mode === "fluorescence" && (tool === "add_dead" || tool === "calibrate" || tool === "two_tap_scale")) return;
  if (tool === "two_tap_scale" && refuseScaleChange()) return;
  if (tool === "add_dead" && isNuclei()) return; // nuclei are neither live nor dead
  hideWhy();
  state.pendingTap = null;
  if (tool !== state.tool) {
    state.twoTap.p1 = null;
    state.twoTap.p2 = null;
    state.twoTap.hoverPt = null;
  }
  state.tool = tool;
  $$("[data-tool]").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
  renderTwoTapBar();
  updateCursor();
  draw();
}

function updateCursor() {
  if (state.calibratingDeadCell || state.tool === "two_tap_scale") canvas.style.cursor = "crosshair";
  else if (state.spaceHeld) canvas.style.cursor = "grab";
  else if (state.tool === "toggle") canvas.style.cursor = "pointer";
  else if (state.tool === "calibrate") canvas.style.cursor = "move";
  else canvas.style.cursor = "crosshair";
}

function renderTwoTapBar() {
  const bar = $("#twoTapBar");
  if (!bar) return;
  const active = state.mode === "brightfield" && state.tool === "two_tap_scale" && !!state.analysis;
  bar.classList.toggle("hidden", !active);
  if (!active) return;
  const spanLabel = state.twoTap.spanUm === 1000 ? "1.0 mm" : "0.25 mm";
  $$("[data-span-um]").forEach((b) => {
    const isSel = parseFloat(b.dataset.spanUm) === state.twoTap.spanUm;
    b.classList.toggle("active", isSel);
    b.setAttribute("aria-checked", String(isSel));
  });
  const prompt = $("#twoTapPrompt");
  if (state.twoTap.p1 && state.twoTap.p2) {
    const dist = Math.hypot(state.twoTap.p2.x - state.twoTap.p1.x, state.twoTap.p2.y - state.twoTap.p1.y);
    const ppm = dist / state.twoTap.spanUm;
    prompt.textContent = `Scale set: ${ppm.toFixed(3)} px/µm (${Math.round(dist)} px)`;
  } else if (state.twoTap.p1) {
    prompt.textContent = `Tap adjacent grid line (${spanLabel})`;
  } else {
    prompt.textContent = `Tap first grid line (${spanLabel})`;
  }
  $("#twoTapAutoBtn").disabled = !state.baseCanvas;
}

/** Why the scale of the open photo cannot be set by hand, or "". */
function scaleLock() {
  if (state.mode !== "brightfield") return "";
  if (state.analysis?.calibration?.chamber_lock) return "Scale is set by the Countess 3 image";
  if (isCountess(state.params)) return "The Countess 3 chamber sets the scale. Choose another field of view first.";
  return "";
}

function refuseScaleChange() {
  const why = scaleLock();
  if (why) toast(why, { ms: 5000 });
  return !!why;
}

const longSide = (c) => (c ? Math.max(c.width, c.height) : null);

const isValidScale = (v) => v >= SCALE_MIN && v <= SCALE_MAX;

/** Use a scale measured in pixels of the open photo. It replaces a Countess frame scale and a dragged grid. */
function setManualScale(value, source) {
  Object.assign(state.params, { manual_px_per_micron: value, manualScaleSource: source, manualScaleRefDim: longSide(state.baseCanvas), manualScaleFrom: null });
  state.frameScale = null;
}

/**
 * The same settings with a scale set by hand converted to the size of this canvas. Files and Auto-snap are
 * counted at 1600 px, Snap at the camera's own size, and Z-Sweep at 1200 px.
 */
function paramsForCanvas(params, base) {
  const { manual_px_per_micron: scale, manualScaleRefDim: ref } = params;
  const side = longSide(base);
  if (!(scale > 0) || ref === side) return params;
  return { ...params, manual_px_per_micron: ref > 0 ? (scale * side) / ref : scale, manualScaleRefDim: side };
}

function startTwoTapScale() {
  if (state.mode !== "brightfield" || !state.analysis || refuseScaleChange()) return;
  if (state.calibratingDeadCell) setCalibratingDeadCell(false);
  setTool("two_tap_scale");
  const { top, bottom } = $("#canvasViewport").getBoundingClientRect();
  if (top < 0 || bottom > window.innerHeight) $("#canvasViewport").scrollIntoView({ behavior: "smooth", block: "center" });
}

function resetScaleToAuto() {
  if (state.mode === "fluorescence") {
    state.fl.pxPerUm = null;
    state.fl.scaleSource = "";
    renderScale();
    if (state.analysis) runFluorescence();
    return;
  }
  if (state.analysis?.calibration?.chamber_lock) {
    refuseScaleChange();
    return;
  }
  const undo = state.analysis && editSnapshot({ recount: true });
  Object.assign(state.params, NO_MANUAL_SCALE);
  state.frameScale = null;
  state.manualGridOverride = null;
  if (state.tool === "two_tap_scale") setTool("toggle");
  renderScale();
  renderGridAlignControls();
  toast("Scale reset to Auto");
  if (state.baseCanvas) analyzeCurrentCanvas({ undo });
}

function handleTwoTapPoint(imgPt) {
  if (!state.analysis || !state.baseCanvas) return;
  if (refuseScaleChange()) {
    setTool("toggle");
    return;
  }
  const { image_width: w, image_height: h } = state.analysis;
  if (imgPt.x < 0 || imgPt.y < 0 || imgPt.x > w || imgPt.y > h) {
    toast("Tap inside the slide image");
    return;
  }
  if (!state.twoTap.p1 || state.twoTap.p2) {
    state.twoTap.p1 = { x: imgPt.x, y: imgPt.y };
    state.twoTap.p2 = null;
    state.twoTap.hoverPt = null;
    renderTwoTapBar();
    draw();
    return;
  }
  const distPx = Math.hypot(imgPt.x - state.twoTap.p1.x, imgPt.y - state.twoTap.p1.y);
  if (distPx < 5) {
    toast("Tap a different grid line at least 5 px away");
    return;
  }
  const pxPerUm = Math.round((distPx / state.twoTap.spanUm) * 100000) / 100000;
  if (!isValidScale(pxPerUm)) {
    toast(`These taps give ${pxPerUm} px/µm, outside ${SCALE_MIN} to ${SCALE_MAX}. Tap lines ${state.twoTap.spanUm / 1000} mm apart.`, { ms: 5000 });
    return;
  }
  const undo = editSnapshot({ recount: true });
  state.twoTap.p2 = { x: imgPt.x, y: imgPt.y };
  state.twoTap.hoverPt = null;
  setManualScale(pxPerUm, "two_tap");
  state.manualGridOverride = null;
  renderTwoTapBar();
  renderScale();
  draw();
  toast(`Scale calibrated: ${pxPerUm.toFixed(3)} px/µm (${Math.round(distPx)} px)`);
  analyzeCurrentCanvas({ undo }).then(() => {
    if (state.tool === "two_tap_scale") setTool("toggle");
  });
}

function captureManualGridOverride(cal) {
  return {
    photoId: state.photoId,
    grid_mode: cal.grid_mode,
    origin_x: cal.origin_x,
    origin_y: cal.origin_y,
    grid_width_px: cal.grid_width_px,
    grid_height_px: cal.grid_height_px,
    px_per_micron: cal.px_per_micron,
    large_square_px: cal.large_square_px,
    rotation_deg: cal.rotation_deg || 0,
    rotation_cx: cal.rotation_cx,
    rotation_cy: cal.rotation_cy,
    is_partial_grid: !!cal.is_partial_grid,
    sub_grid_rows: cal.sub_grid_rows,
    sub_grid_cols: cal.sub_grid_cols,
    sub_square_area_mm2: cal.sub_square_area_mm2,
    sub_square_origin_x: cal.sub_square_origin_x,
    sub_square_origin_y: cal.sub_square_origin_y,
    sub_square_step_x: cal.sub_square_step_x,
    sub_square_step_y: cal.sub_square_step_y,
    scale_estimated: !!cal.scale_estimated,
  };
}

function applyManualGridRotation(deg) {
  const cal = state.analysis.calibration;
  const clamped = Math.max(-20, Math.min(20, Math.round(deg * 2) / 2));
  cal.rotation_deg = clamped;
  if (!Number.isFinite(cal.rotation_cx)) cal.rotation_cx = (state.analysis.image_width - 1) / 2;
  if (!Number.isFinite(cal.rotation_cy)) cal.rotation_cy = (state.analysis.image_height - 1) / 2;
  cal.user_adjusted = true;
  cal.auto_detected = false;
  state.manualGridOverride = captureManualGridOverride(cal);
  renderGridAlignControls();
  recomputeCounts();
}

function renderGridAlignControls() {
  const wrap = $("#gridAlignControls");
  if (!wrap) return;
  const a = state.analysis;
  const cal = a?.calibration;
  const show = state.mode === "brightfield" && Boolean(a && !a.summary.fluorescence && cal && cal.grid_mode !== "free_fov");
  wrap.classList.toggle("hidden", !show);
  if (!show) return;
  const deg = Number.isFinite(cal.rotation_deg) ? cal.rotation_deg : 0;
  const slider = $("#gridRotSlider");
  slider.value = String(Math.max(-20, Math.min(20, deg)));
  $("#gridRotVal").textContent = `${deg.toFixed(1)}°`;
  $("#gridRotResetBtn").disabled = Math.abs(deg) < 0.05;
  const hasManual = Boolean(state.manualGridOverride && state.manualGridOverride.photoId === state.photoId);
  const recountBtn = $("#recountAlignedBtn");
  recountBtn.classList.toggle("hidden", !hasManual);
  recountBtn.disabled = !hasManual || !state.baseCanvas;
}

/** Shown next to the concentration, so an unexpected dilution or chamber depth is seen at once. */
function renderDilutionBadge(val, depth) {
  const parts = [Number.isFinite(val) ? `${val}×` : "Mixed dilutions", depth > 0 && `${depth} mm`, depth === "mixed" && "mixed depths"];
  $("#dilutionHeroBadge").textContent = parts.filter(Boolean).join(" · ");
}

/** Chamber in use for the open photo. A Countess 3 image brings its own. */
const activeChamber = () => (state.analysis?.calibration?.chamber_lock ? COUNTESS_CHAMBER : state.params);

/** Dilution and chamber beside the result, also while no photo is open. */
function renderChamber() {
  const { chamber_type, custom_depth_mm } = activeChamber();
  const depth = chamberDepth(chamber_type, custom_depth_mm) ?? 0.1;
  renderDilutionBadge(state.params.dilution_factor, depth);
  $("#chamberLabel").textContent = state.mode === "fluorescence" ? `${depth} mm deep` : chamberLabel(chamber_type, custom_depth_mm);
}

function setDilution(val) {
  if (refuseForSavedMean()) return;
  state.params.dilution_factor = val;
  if (state.countess) delete state.countess.dilution_factor; // chosen by hand, so leaving the preset keeps it
  if (beforeDemo?.countess && ownsDemoSettings()) {
    beforeDemo.settings.dilution_factor = val;
    delete beforeDemo.countess.dilution_factor;
  }
  rememberChamber();
  renderChamber();
  $("#dilutionInput").value = val;
  $$("[data-dilution]").forEach((b) => b.classList.toggle("active", parseFloat(b.dataset.dilution) === val));
  recomputeSample();
}

/* ---------- Field of View & Cell Type ---------- */

const COUNTESS_FOV = { grid_mode: "free_fov", chamber_type: "countess_3", dilution_factor: 1, custom_depth_mm: null };

/** Choose what a photo shows: a grid mode, or "countess_3", which also sets the chamber. The cell type stays as it is. */
function chooseFov(key) {
  if (refuseForSavedMean()) return;
  const undo = settingsSnapshot();
  const had = !!state.countess, before = state.params.grid_mode;
  if (key === "countess_3") {
    if (!had) state.countess = chamberSettings();
    Object.assign(state.params, COUNTESS_FOV);
  } else {
    leaveCountess();
    state.params.grid_mode = key;
    // Counted as a grid from now on, not as a Countess frame. A Countess 3 file is never anything else.
    if (key !== "free_fov" && !state.analysis?.calibration?.chamber_lock) state.frameScale = null;
  }
  forgetDemoSettings();
  rememberChamber();
  syncParamsUI();
  if (had !== !!state.countess) recomputeSample(); // chamber and dilution changed
  if (before !== state.params.grid_mode || had !== !!state.countess) recountForSettings(undo);
}

function renderFov() {
  const active = state.countess ? "countess_3" : state.params.grid_mode;
  $$("[data-fov]").forEach((b) => {
    b.classList.toggle("active", b.dataset.fov === active);
    b.setAttribute("aria-pressed", String(b.dataset.fov === active));
  });
  $("#gridModeSelect").value = state.params.grid_mode;
}

const CELL_TYPE_KEY = "cytocount-cell-type";
const CELL_TYPE_NAMES = { cell_line: "Cell Line", pbmc_mixed: "PBMC", large_primary: "Large / Primary", small_yeast: "Small / Yeast", nuclei: "Nuclei" };
const cellTypeName = (key) => CELL_TYPE_NAMES[key] || CELL_PROFILES[key]?.label || "Mixed";

/** Engine settings for a cell type. They say nothing about the grid, so the field of view stays as it is. */
function cellTypeParams(key) {
  const { label, beta, ...settings } = CELL_PROFILES[key];
  return { cell_profile: key, ...settings };
}

/** The cell type part of some settings. Those from before cell types existed were for cell lines. */
const pickCellType = (params) => Object.fromEntries(Object.entries(cellTypeParams("cell_line")).map(([k, v]) => [k, params?.[k] ?? v]));

function renderCellTypes() {
  $("#cellTypeRow").innerHTML = Object.entries(CELL_PROFILES).map(([key, p]) => `
    <button class="option-btn" data-cell-profile="${key}" type="button" aria-pressed="false">
      ${cellTypeName(key)}${p.beta ? " (Beta)" : ""}<small>${p.min_cell_diameter_um}–${p.max_cell_diameter_um} µm</small>
    </button>`).join("");
}

function renderCellTypeChoice() {
  const key = state.savedPool?.params.cell_profile ?? state.params.cell_profile ?? "cell_line";
  $$("[data-cell-profile]").forEach((b) => {
    b.classList.toggle("active", b.dataset.cellProfile === key);
    b.setAttribute("aria-pressed", String(b.dataset.cellProfile === key));
  });
  $("#cellTypeChip").textContent = cellTypeName(key);
}

function initCellType() {
  const stored = safeStorage("localStorage").getItem(CELL_TYPE_KEY);
  if (Object.hasOwn(CELL_PROFILES, stored ?? "")) Object.assign(state.params, cellTypeParams(stored));
}

/** Kept for the next visit. The type of an open History record is not the user's choice. */
function rememberCellType() {
  if (!state.recordStash) storeText("localStorage", CELL_TYPE_KEY, state.params.cell_profile);
}

function chooseCellType(key) {
  if (refuseForSavedMean()) return;
  const undo = settingsSnapshot();
  Object.assign(state.params, cellTypeParams(key));
  rememberCellType();
  syncParamsUI();
  if (!undo) renderInspector(); // names what the next photo counts
  recountForSettings(undo);
}

/** The open photo's count and settings, to go back to. Null without a photo that can be counted again. */
const settingsSnapshot = () =>
  (state.mode === "brightfield" && state.baseCanvas && state.analysis ? editSnapshot({ recount: true, settings: true }) : null);

/** Count the open photo again after a new cell type or field of view. Undo brings back the count and its edits. */
function recountForSettings(undo) {
  if (undo) analyzeCurrentCanvas({ undo });
}

/** Is every stained object of this count a target, so that nothing is live or dead? */
const isNuclei = (r = state.analysis) => (r ? r.summary.viability_applicable === false : state.params.viability_applicable === false);

const chamberSettings = () => {
  const { chamber_type, dilution_factor, custom_depth_mm = null } = state.params;
  return { chamber_type, dilution_factor, custom_depth_mm };
};

/** Put back the chamber, depth, and dilution used before the Countess 3 preset, except a dilution set since. */
function leaveCountess() {
  if (!state.countess) return;
  Object.assign(state.params, state.countess);
  state.countess = null;
  renderFov();
}

/* ---------- Chamber, Depth & Dilution Between Visits ---------- */

const CHAMBER_KEY = "cytocount-chamber";

/** Keep the chamber, depth, and dilution of this mode for the next visit. Those of an open History record are not the user's. */
function rememberChamber() {
  if (state.recordStash) return;
  const own = { ...chamberSettings(), ...state.countess }; // with the Countess preset on, what comes back when it is left
  if (state.countess) own.countess_dilution = state.params.dilution_factor;
  writeStored("localStorage", CHAMBER_KEY, { ...readStored("localStorage", CHAMBER_KEY), [state.mode]: own });
}

function initChamber() {
  const stored = readStored("localStorage", CHAMBER_KEY);
  const isDilution = (v) => Number.isFinite(v) && v > 0;
  for (const [mode, params] of [["brightfield", state.params], ["fluorescence", parkedSessions.fluorescence.params]]) {
    const { chamber_type, custom_depth_mm: depth, dilution_factor } = stored[mode] || {};
    if (Object.hasOwn(CHAMBERS, chamber_type ?? "")) params.chamber_type = chamber_type;
    if (Number.isFinite(depth) && depth > 0) params.custom_depth_mm = depth;
    if (isDilution(dilution_factor)) params.dilution_factor = dilution_factor;
  }
  const inPreset = stored.brightfield?.countess_dilution;
  if (isDilution(inPreset)) {
    chooseFov("countess_3");
    if (inPreset !== state.params.dilution_factor) setDilution(inPreset);
  }
  syncParamsUI();
}

/** The chamber or its depth was chosen by hand. */
function chamberPicked() {
  // After a demo, the Countess preset used before it no longer comes back.
  if (beforeDemo?.countess && ownsDemoSettings()) Object.assign(beforeDemo, { settings: { grid_mode: defaultParams().grid_mode }, countess: null });
  rememberChamber();
  renderChamber();
  recomputeSample();
}

/* ---------- Settings a Demo Changes ---------- */

/**
 * The user's own settings from before a demo, for their next photo: { settings, countess, scale }. `settings` is
 * null once the user picks a grid or preset by hand.
 */
let beforeDemo = null;

function keepSettingsBeforeDemo() {
  const { grid_mode, manualScaleSource } = state.params;
  const kept = beforeDemo?.settings ? beforeDemo : {
    settings: { grid_mode, ...(state.countess && chamberSettings()) },
    countess: state.countess && { ...state.countess },
  };
  const scale = manualScaleSource === "typed" ? scaleSettings(state.params) : beforeDemo?.scale;
  beforeDemo = { ...kept, scale };
}

/** Choices made in Fluorescence or on an open History record say nothing about the next brightfield photo. */
const ownsDemoSettings = () => state.mode === "brightfield" && !state.recordStash;

function forgetDemoSettings() {
  if (beforeDemo && ownsDemoSettings()) Object.assign(beforeDemo, { settings: null, countess: null });
}

/**
 * Settings for a new photo. A scale from two taps or a dragged grid belongs to the photo it was measured on, and
 * the grid of a demo to the demo. A typed scale describes the microscope, so it stays.
 */
function nextPhotoParams(params) {
  const next = { ...params, ...beforeDemo?.settings };
  if (next.manualScaleSource !== "typed") Object.assign(next, NO_MANUAL_SCALE, beforeDemo?.scale);
  return next;
}

/** Make them the session's settings, once the new photo is really shown. */
function adoptNextPhotoParams(base) {
  state.params = paramsForCanvas(nextPhotoParams(state.params), base);
  if (beforeDemo?.countess) state.countess = beforeDemo.countess;
  beforeDemo = null;
  renderFov();
}

/**
 * Settings for a count on the given grid, with the squares chosen for that grid. A cropped grid is
 * different in every photo, so its squares are left to the engine (null) until some are picked.
 */
const countParams = ({ params, squares } = state) => ({
  ...params,
  selected_squares: squares[params.grid_mode] || null,
});

/** A Countess 3 image can only come from a Countess 3 chamber. */
const COUNTESS_CHAMBER = { chamber_type: "countess_3", custom_depth_mm: null };

/**
 * Settings for recounting the open photo: those its cells were found with, plus the ones that can
 * change without finding cells again. Other settings wait for the next count.
 */
function openPhotoParams() {
  const { calibration: cal, params: used, summary } = state.analysis;
  const { dilution_factor, chamber_type, custom_depth_mm = null } = state.params;
  const params = {
    ...used,
    dilution_factor,
    chamber_type,
    custom_depth_mm,
    selected_squares: cal.is_partial_grid ? state.partialSquares : state.squares[cal.grid_mode] || null,
  };
  if (cal.chamber_lock) Object.assign(params, COUNTESS_CHAMBER);
  return summary.fluorescence ? { ...params, ...gateParams(summary.fluorescence) } : params;
}

/** Were the dilution, chamber, or squares changed while this photo was being counted? */
function countSettingsMoved() {
  const { calibration: cal, params: used } = state.analysis;
  const live = openPhotoParams();
  const same = (key) => JSON.stringify(live[key] ?? null) === JSON.stringify(used[key] ?? null);
  return !["dilution_factor", "chamber_type", "custom_depth_mm"].every(same) ||
    (!cal.is_partial_grid && cal.grid_mode === used.grid_mode && !same("selected_squares"));
}

/* ---------- Session Settings vs. an Open History Record ---------- */

/**
 * A History record brings its own dilution, chamber, squares, gates, and notes. The session's are kept
 * aside while it is open, and come back for the next photo.
 */
function stashSession() {
  if (state.recordStash) return;
  state.recordStash = {
    params: JSON.parse(JSON.stringify(state.params)),
    squares: JSON.parse(JSON.stringify(state.squares)),
    countess: state.countess && { ...state.countess },
    flSpillover: { ...state.flSpillover },
    meta: recordMeta(),
    hadPhoto: !!state.analysis,
  };
}

function releaseRecord() {
  const stash = state.recordStash;
  if (!stash) return;
  const meta = nextPhotoMeta();
  const { params, squares, countess, flSpillover } = stash;
  // Say so when they differ, in case they were changed on purpose while the record was open.
  const back = [["dilution_factor", "dilution"], ["chamber_type", "chamber"], ["custom_depth_mm", "depth"], ["grid_mode", "grid"]]
    .filter(([key]) => (params[key] ?? null) !== (state.params[key] ?? null)).map(([, label]) => label);
  if (back.length) toast(`Back to your own ${back.join(", ")} (dilution ${params.dilution_factor}×), not the record's`, { ms: 5000 });
  Object.assign(state, { params, squares, countess, flSpillover, recordStash: null });
  fillMeta(meta);
  syncParamsUI();
}

/** Change a setting of the microscope, which outlives an open History record. */
function setScopeParams(patch) {
  Object.assign(state.params, patch);
  if (state.recordStash) Object.assign(state.recordStash.params, patch);
}

/** Do two counts of one photo share the same cropped grid, so its square numbers still apply? */
function sameLattice(a, b) {
  if (!a?.is_partial_grid || !b?.is_partial_grid) return false;
  if (a.sub_grid_rows !== b.sub_grid_rows || a.sub_grid_cols !== b.sub_grid_cols) return false;
  const tol = 0.1 * b.sub_square_step_x;
  return ["sub_square_origin_x", "sub_square_origin_y", "sub_square_step_x", "sub_square_step_y"].every((k) => Math.abs(a[k] - b[k]) <= tol);
}

function syncParamsUI() {
  const locked = !!state.analysis?.calibration?.chamber_lock;
  const { chamber_type, custom_depth_mm } = activeChamber();
  $("#chamberSelect").value = chamber_type;
  $("#depthInput").value = custom_depth_mm ?? "";
  ["#chamberSelect", "#depthInput"].forEach((id) => {
    $(id).disabled = locked;
    $(id).title = locked ? "Set by the Countess 3 image" : "";
  });
  renderChamber();
  $("#dilutionInput").value = state.params.dilution_factor;
  $$("[data-dilution]").forEach((b) => b.classList.toggle("active", parseFloat(b.dataset.dilution) === state.params.dilution_factor));
  renderFov();
  renderCellTypeChoice();
  $("#minDiamInput").value = state.params.min_cell_diameter_um;
  $("#maxDiamInput").value = state.params.max_cell_diameter_um;
  $("#sensSlider").value = state.params.sensitivity;
  $("#sensVal").textContent = state.params.sensitivity.toFixed(2);
  $("#blueLabSlider").value = state.params.blue_lab_b_threshold;
  $("#blueLabVal").textContent = state.params.blue_lab_b_threshold.toFixed(1);
  $("#splitClumpsToggle").checked = state.params.split_clumps;
  $("#gridSuppressToggle").checked = state.params.enable_grid_suppression;
  $("#bokehFilterToggle").checked = Boolean(state.params.enable_bokeh_filter);
}

/* ---------- Client-Side Image Loading & Worker Analysis ---------- */

function canvasFromRGBA(rgba, w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  readable2d(c).putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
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

function scaleCanvas(source, w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  readable2d(c).drawImage(source, 0, 0, w, h);
  return c;
}

/** Decoded TIFF, or null when the file is not a TIFF. Checks the bytes, not the name. */
async function decodeIfTIFF(file) {
  if (!isTIFF(await file.slice(0, 8).arrayBuffer())) return null;
  const read = async () => ({ buffer: await file.arrayBuffer(), maxSide: WORK_SIDE });
  const payload = await read();
  return runWorkerJob("decode_tiff", payload, { transfer: [payload.buffer], reload: read });
}

function tiffToCanvas(t) {
  const full = canvasFromRGBA(t.rgba, t.origWidth, t.origHeight);
  return t.width === t.origWidth ? full : scaleCanvas(full, t.width, t.height);
}

/** The photo at display size. With `countWith`, also cuts the sharper view that small cells need from the original. */
async function decodeFileToCanvas(file, { maxSide = WORK_SIDE, countWith = null } = {}) {
  const bmp = await decodeBitmap(file);
  const sc = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = scaleCanvas(bmp, Math.max(1, Math.round(bmp.width * sc)), Math.max(1, Math.round(bmp.height * sc)));
  c.origWidth = bmp.width;
  c.origHeight = bmp.height;
  c.source = file;
  const box = countWith && eyepieceBox(c, countWith);
  if (box) c.sharpView = cutEyepiece(bmp, c, box);
  bmp.close?.();
  return c;
}

async function decodeBitmap(file) {
  // createImageBitmap respects EXIF orientation automatically in modern browsers!
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    const url = URL.createObjectURL(file);
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); rej(e); };
      img.src = url;
    });
  }
}

/* ---------- Sharper View for Small Cells ---------- */

/** Where the round eyepiece view lies in a photo, in its pixels, or null. The engine looks for it on a small copy. */
function findEyepiece(base) {
  const sc = Math.min(1, 400 / longSide(base));
  const small = scaleCanvas(base, Math.max(16, Math.round(base.width * sc)), Math.max(16, Math.round(base.height * sc)));
  const { width, height } = small;
  const { data } = readable2d(small).getImageData(0, 0, width, height);
  small.width = small.height = 0;
  const circle = prepareStage1(data, width, height, {
    grid_mode: "free_fov", manual_px_per_micron: 1, enable_grid_suppression: false, auto_deskew: false,
  }).prep.fovCircle;
  if (!circle) return null;
  // A dark rim is left around the view, because the engine looks for its edge again.
  const reach = circle.r * 1.12, kx = base.width / width, ky = base.height / height;
  const within = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
  const x = within((circle.cx - reach) * kx, base.width), y = within((circle.cy - reach) * ky, base.height);
  return { x, y, w: within((circle.cx + reach) * kx, base.width) - x, h: within((circle.cy + reach) * ky, base.height) - y };
}

/** The view to cut from the original when these settings look for small cells and it is sharper there, or null. */
function eyepieceBox(base, { expected_diameter_um: expected }) {
  if (!(expected <= SMALL_CELL_UM) || !base.source || !(base.origWidth > base.width)) return null;
  if (base.eyepiece === undefined) base.eyepiece = findEyepiece(base);
  const box = base.eyepiece;
  if (!box) return null;
  const gain = Math.min(base.origWidth / base.width, EYEPIECE_SIDE / Math.max(box.w, box.h));
  return gain > 1.1 ? { ...box, width: Math.round(box.w * gain), height: Math.round(box.h * gain) } : null;
}

/** Pixels of the eyepiece view, drawn from the original while it is still open. */
function cutEyepiece(original, base, { x, y, w, h, width, height }) {
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const kx = original.width / base.width, ky = original.height / base.height;
  readable2d(c).drawImage(original, x * kx, y * ky, w * kx, h * ky, 0, 0, width, height);
  const { data } = readable2d(c).getImageData(0, 0, width, height);
  c.width = c.height = 0; // phones run out of canvas memory otherwise
  return { buffer: data.buffer, width, height };
}

/** Bring a count of the eyepiece view into the pixels of the photo. Sizes in µm and the count itself stay the same. */
function placeInPhoto(result, box, { width, height }, params) {
  const kx = box.w / box.width, ky = box.h / box.height, k = Math.sqrt(kx * ky);
  const round2 = (v) => Math.round(v * 100) / 100;
  for (const c of result.cells) {
    c.x = round2(box.x + c.x * kx);
    c.y = round2(box.y + c.y * ky);
    c.radius_px = round2(c.radius_px * k);
    c.area_px = round2(c.area_px * k * k);
    if (c.outer_radius_px > 0) c.outer_radius_px = round2(c.outer_radius_px * k);
  }
  const cal = result.calibration;
  const move = (keys, by, from = 0) => { for (const key of keys) if (Number.isFinite(cal[key])) cal[key] = from + cal[key] * by; };
  move(["px_per_micron", "large_square_px", "sub_spacing_px"], k);
  if (cal.grid_mode === "free_fov") Object.assign(cal, { origin_x: 0, origin_y: 0, grid_width_px: width, grid_height_px: height });
  else {
    move(["origin_x"], kx, box.x);
    move(["origin_y"], ky, box.y);
    move(["grid_width_px", "sub_square_step_x"], kx);
    move(["grid_height_px", "sub_square_step_y"], ky);
  }
  move(["rotation_cx"], kx, box.x);
  move(["rotation_cy"], ky, box.y);
  if (cal.is_partial_grid) {
    move(["sub_square_origin_x"], kx, box.x);
    move(["sub_square_origin_y"], ky, box.y);
  }
  cal.v_line_positions = (cal.v_line_positions || []).map((v) => round2(box.x + v * kx));
  cal.h_line_positions = (cal.h_line_positions || []).map((v) => round2(box.y + v * ky));
  if (cal.fov_circle) {
    const { cx, cy, r } = cal.fov_circle;
    cal.fov_circle = { cx: box.x + cx * kx, cy: box.y + cy * ky, r: r * k };
  }
  const share = (box.w * box.h) / (width * height);
  cal.fov_area_fraction = (cal.fov_area_fraction ?? 1) * share;
  if (result.quality.fov_coverage_ratio > 0) result.quality.fov_coverage_ratio *= share;
  result.params.manual_px_per_micron = params.manual_px_per_micron ?? null;
  result.params.max_processing_dim = params.max_processing_dim;
  Object.assign(result, { image_width: width, image_height: height, count_box: { x: box.x, y: box.y, w: box.w, h: box.h } });
  result.summary = summarizeCounts(result.cells, cal, result.params, width, height);
  return result;
}

async function loadDemo(name) {
  setMode("brightfield");
  const token = ++viewJob;
  showAnalyzing(true);
  try {
    const { grid_mode } = DEMO_PRESETS.find((d) => d.name === name) || DEMO_PRESETS[0];
    const { params, squares, countess } = state.recordStash || state;
    const settings = countParams({ params: { ...params, ...countess, grid_mode, ...NO_MANUAL_SCALE }, squares });
    const id = newId();
    const { result, imageBuffer, width, height } = await runWorkerJob("demo", { name, params: settings, imageId: id });
    if (state.mode !== "brightfield" || token !== viewJob) return; // moved on while counting
    releaseRecord();
    keepSettingsBeforeDemo();
    leaveCountess();
    Object.assign(state.params, { grid_mode, ...NO_MANUAL_SCALE });
    const base = canvasFromRGBA(new Uint8ClampedArray(imageBuffer), width, height);
    base.sentAs = id;
    showPhoto({ id, base, result, frameScale: null, name, saved: null, split: null });
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
    announceAnalysis(name, result);
  } catch (err) {
    toast(`Error: ${err.message}`);
  } finally {
    if (token === viewJob) showAnalyzing(false);
  }
}

/* ---------- Photos: Count, Then Save or Pool ---------- */

let viewJob = 0;       // a newer photo, sample, or record takes over the view
let photosRunning = false;
let photoJob = 0;      // the viewJob of the photos being counted
let recountDue = null; // { undo } of a recount that was asked for and has not reached the view yet
let photoWaiting = null; // { token, show } of a photo counted while Fluorescence was open

/** Photos on their way into the view always win over a recount of the one they replace. */
const photoComing = () => photosRunning && viewJob === photoJob;

/** Settings that decide which cells are found. The others are applied without counting again. */
const detectionKey = ({ dilution_factor, custom_depth_mm, selected_squares, manualScaleSource, manualScaleRefDim, manualScaleFrom, ...rest }) =>
  JSON.stringify(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1)));

const fileStem = (file) => file.name.replace(/\.[^.]+$/, "");
const captureName = () => `Capture_${new Date().toTimeString().slice(0, 8).replace(/:/g, "")}`;

async function readPhoto(file, countWith) {
  let tiff, base;
  try {
    tiff = await decodeIfTIFF(file);
    base = tiff ? tiffToCanvas(tiff) : await decodeFileToCanvas(file, { countWith });
  } catch (err) {
    throw new Error(`Could not open ${file.name}${openErrorHint(file, err)}`);
  }
  if (tiff) base.origWidth = tiff.origWidth;
  base.countess3 = !!tiff?.pxPerUm; // only Countess 3 files carry a scale
  return { base, name: fileStem(file), frameScale: tiff?.pxPerUm ? (tiff.pxPerUm * tiff.width) / tiff.origWidth : null };
}

const openErrorHint = (file, err) =>
  /\.hei[cf]$/i.test(file.name) ? " (this browser can't read HEIC; export it as JPEG)" : err?.message ? ` (${err.message})` : "";

const isCountess = (p) => p.chamber_type === "countess_3" && p.grid_mode === "free_fov";
const countSettings = (session = state) => ({ params: countParams(session), countess: isCountess(session.params) });

/**
 * Scale of a Countess image opened with the preset. The full 4:3 frame may have been exported at any
 * size, so its width stands for 2592 px. Any other shape is a crop at the original size.
 */
function countessScale(base, origWidth) {
  const isFullFrame = Math.abs(base.width / base.height / COUNTESS_ASPECT - 1) < 0.01;
  return (COUNTESS_PX_PER_UM * base.width) / (isFullFrame ? COUNTESS_WIDTH : origWidth);
}

/** The pixels to count: the photo as it is shown, or the sharper eyepiece view in `box`. */
async function pixelsToCount(base, box) {
  if (!box) {
    const { width, height } = base;
    return { buffer: readable2d(base).getImageData(0, 0, width, height).data.buffer, width, height };
  }
  const ready = base.sharpView;
  base.sharpView = null; // used once, because its buffer moves to the worker
  if (ready?.width === box.width && ready.height === box.height) return ready;
  const original = await decodeBitmap(base.source);
  try {
    return cutEyepiece(original, base, box);
  } finally {
    original.close?.();
  }
}

/**
 * Run the engine on one photo. The worker keeps the slow first stages of the last photo under its `id`, so the same
 * photo is counted again without sending its pixels, unless another photo took its place.
 */
async function countPixels(base, params, id) {
  const box = eyepieceBox(base, params);
  const imageId = id && box ? `${id}/eyepiece` : id;
  const scale = params.manual_px_per_micron;
  const settings = box
    ? {
        ...params,
        max_processing_dim: Math.max(params.max_processing_dim || 0, Math.max(box.width, box.height)),
        ...(scale > 0 ? { manual_px_per_micron: (scale * box.width) / box.w } : {}),
      }
    : params;
  let result = null;
  if (imageId && base.sentAs === imageId) ({ result = null } = await runWorkerJob("recount", { imageId, params: settings }));
  if (!result) {
    const read = async () => ({ ...(await pixelsToCount(base, box)), params: settings, imageId });
    const payload = await read();
    ({ result } = await runWorkerJob("analyze", payload, { transfer: [payload.buffer], reload: read }));
    base.sentAs = imageId;
  }
  return box ? placeInPhoto(result, box, base, params) : result;
}

/** Count one image. Does not touch the view. */
async function countCanvas(base, frameScale, { params: given, countess }, id = null) {
  const params = paramsForCanvas(given, base);
  const origWidth = base.origWidth || base.width;
  const scale = frameScale || (countess ? countessScale(base, origWidth) : null);
  const locked = !!(base.countess3 && frameScale);
  // A Countess frame has a known scale and no counting grid.
  const used = scale ? { ...params, grid_mode: "free_fov", manual_px_per_micron: scale, enable_grid_suppression: false } : { ...params };
  if (locked) Object.assign(used, COUNTESS_CHAMBER);
  const result = await countPixels(base, used, id);
  result.engine_params = used;
  if (scale) {
    const { grid_mode, manual_px_per_micron, enable_grid_suppression } = params;
    Object.assign(result.params, { grid_mode, manual_px_per_micron, enable_grid_suppression });
    result.calibration.known_scale = true;
  }
  if (locked) result.calibration.chamber_lock = COUNTESS_CHAMBER.chamber_type;
  result.orig_width = origWidth;
  return result;
}

/**
 * Count a photo for the pool. Where no grid is found, the scale measured by hand on an earlier square is used. A grid
 * that is found is the better source, so it is compared with that scale and then replaces it.
 */
async function countSquare(base, frameScale, settings, id) {
  const result = await countCanvas(base, frameScale, settings, id);
  const { carry } = pool;
  if (!carry || frameScale || settings.countess || settings.params.manual_px_per_micron > 0) return { result };
  const inThisPhoto = paramsForCanvas(carry, base);
  const { scaleEstimated, ambiguous } = effectiveQuality(result);
  if (scaleEstimated || ambiguous) {
    const scale = { ...inThisPhoto, manualScaleSource: "carried" };
    return { scale, result: await countCanvas(base, frameScale, { ...settings, params: { ...settings.params, ...scale } }, id) };
  }
  if (!result.calibration.auto_detected) return { result };
  pool.carry = null;
  const found = result.calibration.px_per_micron, off = inThisPhoto.manual_px_per_micron / found - 1;
  if (Math.abs(off) <= 0.05) return { result };
  return { result, note: `This photo's own grid gives ${found.toFixed(3)} px/µm, but ${squareLabel(carry.manualScaleFrom)} was set to ${inThisPhoto.manual_px_per_micron.toFixed(3)}. Check that scale.` };
}

/** Name without its trailing number, so "HEK_01", "HEK (2)", and "IMG_4411" group as one series. */
const seriesStem = (name) => name.replace(/[\s_\-.]*\(?\d+\)?$/, "").trim().toLowerCase();

/** A folder of different samples dropped by mistake would be averaged into one count. */
const looksUnrelated = (names) => names.length > 4 && new Set(names.map(seriesStem)).size > 4;

/**
 * Count photos one after another and show the last one. Each is saved to History, added to the
 * replicate pool, or just shown. Several at once are always kept, or all but the last would be lost.
 */
async function runPhotos(readers, { from = "file", keep = readers.length > 1, names = [] } = {}) {
  if (photosRunning) {
    toast(names.length ? `Still counting. Not opened: ${nameList(names)}` : "Still counting", { ms: names.length ? 5000 : 2600 });
    return;
  }
  photosRunning = true;
  const token = photoJob = ++viewJob;
  photoWaiting = null;
  const inView = () => state.mode === "brightfield" && token === viewJob;
  // Everything below is read once. Opening History or typing during a batch must not relabel the rest.
  const session = state.recordStash || state;
  const settings = countSettings({ params: nextPhotoParams(session.params), squares: session.squares });
  const hadPhoto = state.recordStash ? state.recordStash.hadPhoto : !!state.analysis;
  const meta = nextPhotoMeta();
  const unrelated = pool.on && looksUnrelated(names);
  const goal = pool.on && !unrelated ? "pool" : batch.on || keep ? "save" : "show";
  const n = readers.length;
  const problems = [];
  let last = null, kept = 0;
  try {
    renderCameraControls();
    for (let i = 0; i < n; i++) {
      if (inView()) showAnalyzing(true, n > 1 ? `Counting ${i + 1} of ${n}…` : undefined);
      let reserved = null, name = "";
      try {
        const photo = await readers[i](settings.params);
        name = photo.name;
        const { base, frameScale } = photo, id = newId();
        const { result, scale, note } = goal === "pool"
          ? await countSquare(base, frameScale, settings, id)
          : { result: await countCanvas(base, frameScale, settings, id) };
        settings.params.manualScaleRefDim ??= longSide(base); // typed before any photo was open
        if (note) toast(note, { ms: 7000 });
        const counted = {
          id, base, result, frameScale, name, saved: null, source: from, from: goal === "show" ? "file" : from,
          scale: scale || scaleSettings(paramsForCanvas(settings.params, base)),
        };
        last = counted; // from here on it is shown even if saving fails, so the count is never lost
        if (goal === "show") {
          counted.split = hadPhoto ? null : undefined;
          continue;
        }
        reserved = reserveName();
        if (reserved) counted.name = reserved.name;
        if (goal === "pool") {
          const blocker = poolBlocker({ analysis: result }, poolOptions());
          if (blocker) {
            releaseName(reserved);
            if (reserved) counted.name = name;
            problems.push(blocker);
            pool.waitingId = counted.id; // joins the pool as soon as its scale is set
            continue;
          }
          putInPool(counted);
        } else {
          Object.assign(counted, { notes: meta.notes, split: meta.split_ratio });
          counted.saved = await saveAnalysis({ ...counted, meta });
        }
        kept++;
      } catch (err) {
        releaseName(reserved);
        if (reserved && last) last.name = name;
        const text = err?.message || "Unknown error";
        problems.push(!name || text.includes(name) ? text : `${name}: ${text}`);
      }
    }
  } finally {
    photosRunning = false;
    if (inView()) showAnalyzing(false);
    renderCameraControls();
  }
  let moved = false, shown = false;
  const show = () => {
    const wanted = recountDue;
    releaseRecord();
    adoptNextPhotoParams(last.base);
    if (last.scale.manualScaleSource === "carried") Object.assign(state.params, last.scale);
    showPhoto(last);
    shown = true;
    // A typed scale or a color profile chosen while this photo was counted applies to it too.
    const isStale = !!wanted && detectionKey(countParams()) !== detectionKey({ ...settings.params, manual_px_per_micron: last.result.params.manual_px_per_micron });
    moved = kept > 0 && goal === "save" && (state.dirty || isStale);
    if (isStale) analyzeCurrentCanvas();
  };
  if (last && inView()) show();
  else if (last && token === viewJob) photoWaiting = { token, show };
  else if (!last && recountDue && inView()) analyzeCurrentCanvas(recountDue); // nothing replaced the open photo
  if (goal === "save" && kept) refreshHistoryCount();
  if (last && (shown || kept) && (goal !== "pool" || kept === 0)) announceAnalysis(last.name, last.result);
  if (last && goal === "show" && !shown) {
    toast(photoWaiting ? `Counted ${last.name}. Switch to Brightfield to see it.` : `Not shown: ${last.name}. Something else was opened while it was counted. Open it again.`, { ms: 6000 });
  } else report(photoMessage({ n, kept, last, goal, problems }), problems.length ? 6000 : undefined);
  const { manual_px_per_micron: typed, manualScaleRefDim: typedAt } = settings.params;
  if (last && typed > 0 && !settings.countess && !last.frameScale) {
    const here = paramsForCanvas(settings.params, last.base).manual_px_per_micron;
    toast(`Kept your typed scale: ${here.toFixed(3)} px/µm${longSide(last.base) === typedAt ? "" : ", adjusted to this photo's size"}. Check it if the zoom changed.`, { ms: 6000 });
  }
  if (moved) toast(`Settings changed while counting. ${n > 1 ? "Saved counts use" : "The saved count uses"} ${settings.params.dilution_factor}× and the earlier settings.`, { ms: 6000 });
  if (unrelated) toast("Not pooled: these names look like different samples. Select them in History to pool them.", { ms: 6000 });
}

function photoMessage({ n, kept, last, goal, problems }) {
  if (n > 1) {
    const done = goal === "pool" ? `Added ${kept}${kept < n ? ` of ${n}` : ""} photos to pool` : `Saved ${kept}${kept < n ? ` of ${n}` : ""} counts`;
    return problems.length ? `${done}. ${nameList(problems)}` : done;
  }
  if (problems.length) return problems[0].startsWith("Could not open") ? problems[0] : `${{ show: "Not counted", pool: "Not pooled" }[goal] || "Not saved"}: ${problems[0]}`;
  if (!last) return "Nothing to count";
  if (goal === "show") return `Counted in ${Math.round(last.result.timings_ms.total)} ms`;
  const s = last.result.summary;
  if (goal === "pool") {
    const item = pool.items.find((x) => x.id === last.id);
    if (item?.isDuplicate) return `${last.name} shows the same cells as ${squareLabel(item.duplicateOf)}, so it is not counted. Move to another square.`;
    const p = pooledResult();
    return `Added ${last.name} · ${s.included_total} cells${p ? ` · Mean of ${p.summary.replicate_count}: ${formatSci(p.summary.concentration_per_ml)}/mL` : ""}`;
  }
  const v = viabilityFor(last.result);
  return `Saved ${last.name} · ${formatSci(s.concentration_per_ml)}/mL${v === null ? "" : ` · ${v.toFixed(0)}% live`}`;
}

/** Messages go to the viewfinder while the camera is open. */
function report(msg, ms) {
  if (isOpen("#cameraModal")) setCameraStatus(msg);
  else toast(msg, { ms });
}

function showPhoto({ id, base, result, frameScale, name, saved, notes, split, from = "file", source = "file", adopt = false }) {
  keepSquareView();
  $("#sampleNameInput").value = name;
  if (notes !== undefined) $("#notesInput").value = notes;
  if (split !== undefined) fillSplit(split);
  state.frameScale = frameScale;
  state.photoId = id;
  state.photoFrom = source;
  state.savedPool = null;
  state.saved = saved;
  state.dirty = false;
  state.manualGridOverride = null;
  state.twoTap.p1 = null;
  state.twoTap.p2 = null;
  state.twoTap.hoverPt = null;
  recountDue = null; // it was for the photo this one replaces
  hydrateSession(result, base, { adopt });
  if (state.tool === "two_tap_scale" && scaleLock()) setTool("toggle");
  const next = $("#nextPhotoBtn");
  next.dataset.from = from;
  next.classList.toggle("hidden", from === "file");
}

/** Count the open photo again. `undo` is the snapshot from before a scale change, which then becomes an undo step. */
async function analyzeCurrentCanvas({ undo = null } = {}) {
  if (!state.baseCanvas) return;
  recountDue = { undo };
  if (photoComing()) {
    toast("Still counting the new photo");
    return;
  }
  const base = state.baseCanvas;
  const token = ++viewJob;
  const override = state.manualGridOverride && state.manualGridOverride.photoId === state.photoId
    ? { ...state.manualGridOverride }
    : null;
  showAnalyzing(true);
  try {
    const result = await countCanvas(base, state.frameScale, countSettings(), state.photoId);
    if (state.mode !== "brightfield" || token !== viewJob) return; // moved on while counting; setMode or runPhotos picks it up
    recountDue = null;
    if (override && override.grid_mode === result.calibration.grid_mode) {
      Object.assign(result.calibration, {
        origin_x: override.origin_x,
        origin_y: override.origin_y,
        grid_width_px: override.grid_width_px,
        grid_height_px: override.grid_height_px,
        px_per_micron: override.px_per_micron,
        large_square_px: override.large_square_px,
        rotation_deg: override.rotation_deg,
        rotation_cx: override.rotation_cx,
        rotation_cy: override.rotation_cy,
        is_partial_grid: override.is_partial_grid,
        sub_grid_rows: override.sub_grid_rows,
        sub_grid_cols: override.sub_grid_cols,
        sub_square_area_mm2: override.sub_square_area_mm2,
        sub_square_origin_x: override.sub_square_origin_x,
        sub_square_origin_y: override.sub_square_origin_y,
        sub_square_step_x: override.sub_square_step_x,
        sub_square_step_y: override.sub_square_step_y,
        scale_estimated: override.scale_estimated,
        user_adjusted: true,
        auto_detected: false,
      });
      result.summary = summarizeCounts(result.cells, result.calibration, result.params, result.image_width, result.image_height);
    } else if (override && override.grid_mode !== result.calibration.grid_mode) {
      state.manualGridOverride = null;
    }
    state.dirty = true;
    const picked = state.partialSquares;
    const keep = picked && sameLattice(state.analysis?.calibration, result.calibration);
    hydrateSession(result, base);
    if (keep) setSquares(picked);
    if (undo) pushUndo(undo);
    if (!joinWaitingPool()) announceActive();
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
  } catch (err) {
    if (token === viewJob) recountDue = null;
    toast(`Count failed: ${err.message}`);
  } finally {
    if (token === viewJob) showAnalyzing(false);
  }
}

/** Add the open photo to the pool once its scale has been set. Returns whether it was added. */
function joinWaitingPool() {
  if (!pool.on || pool.waitingId !== state.photoId || poolBlocker({ analysis: state.analysis }, poolOptions())) return false;
  return putInPool(openPhoto());
}

/**
 * Show a counted image. A new count keeps the session's settings, even ones changed while it ran.
 * A History record (`adopt`) brings its own; call stashSession() first.
 */
function hydrateSession(result, baseCanvas, { adopt = false } = {}) {
  state.analysis = result;
  const { calibration: cal, params } = result;
  if (adopt) {
    state.countess = null;
    // Records saved before the depth override existed used the chamber's own depth, and those before cell types a cell line.
    state.params = { ...state.params, custom_depth_mm: null, thresholds: {}, threshold_auto: {}, ...NO_MANUAL_SCALE, ...params, ...pickCellType(params) };
    state.params.manualScaleRefDim ??= longSide(baseCanvas);
    if (!cal.is_partial_grid && SQUARE_DEFAULTS[cal.grid_mode] && params.selected_squares) {
      state.squares = { ...state.squares, [cal.grid_mode]: [...params.selected_squares] };
    }
  }
  state.partialSquares = cal.is_partial_grid ? params.selected_squares || null : null;
  if (!adopt && countSettingsMoved()) {
    resummarize();
    if (state.saved) state.dirty = true;
  }
  syncParamsUI();

  // A recount shows the same pixels, so their copies are still good. Fluorescence draws a new canvas for every count.
  const isSamePhoto = state.baseCanvas === baseCanvas && !!state.imageB64;
  if (!isSamePhoto) {
    state.baseCanvas = baseCanvas;
    state.thumbnailB64 = makeThumbnailB64(baseCanvas, 160);
    state.imageB64 = baseCanvas.toDataURL("image/jpeg", 0.88);
  }
  if (isSamePhoto) dropStaleLayers();
  else {
    state.debugCanvases = {};
    state.diamGate = { min: null, max: null };
  }
  if (!adopt) syncOpenSquare({ recounted: true });
  hideWhy();
  state.undoStack = [];
  state.redoStack = [];
  activePointers.clear();
  pinchState = null;
  endDrag();
  updateUndoButtons();

  $("#emptyStage").classList.add("hidden");
  $("#canvasViewport").classList.remove("hidden");
  renderPooledStage();
  $("#reanalyzeBtn").disabled = false;
  renderSaveButton();
  renderScopeProfiles();
  renderTwoTapBar();

  resizeCanvas();
  if (!isSamePhoto) fitImageToCanvas();
  renderInspector({ syncFold: true });
  updateSeeding();
  loadLayer();
}

/* ---------- Photo Layers, Loaded When Looked At ---------- */

let layerJob = 0;
const LAYER_NAMES = { flat_luma: "flat-fielded photo", blue_map: "trypan blue", grid_mask: "grid mask", illumination: "background" };

/** Which part of the photo was counted. Layers cover the same part. */
const boxKey = (result) => JSON.stringify(result.count_box ?? null);

/** After another count of the same photo. The background and the flat-fielded photo do not depend on the grid. The others do. */
function dropStaleLayers() {
  const { illumination, flat_luma } = state.debugCanvases;
  state.debugCanvases = Object.fromEntries(Object.entries({ illumination, flat_luma }).filter(([, l]) => l?.boxKey === boxKey(state.analysis)));
}

/** Engine settings of the open count. A History record has only the ones that were saved. */
function engineParams(a) {
  if (a.engine_params) return a.engine_params;
  const params = { ...a.params };
  if (state.frameScale) Object.assign(params, { grid_mode: "free_fov", manual_px_per_micron: state.frameScale, enable_grid_suppression: false });
  return params;
}

/** Get the chosen layer from the engine, which keeps the working images of the last photo it counted. */
async function loadLayer() {
  const job = ++layerJob, layer = state.layers.underlay;
  const { analysis, baseCanvas: base, photoId } = state;
  const isNeeded = layer !== "original" && !!analysis && !!base && !analysis.summary.fluorescence && !state.debugCanvases[layer];
  $("#layerLoading").classList.toggle("hidden", !isNeeded);
  if (!isNeeded) return;
  $("#layerLoadingText").textContent = `Loading ${LAYER_NAMES[layer]}…`;
  const box = analysis.count_box ?? null;
  const imageId = box ? `${photoId}/eyepiece` : photoId;
  const ask = () => runWorkerJob("get_debug_layer", { imageId, layer });
  try {
    let reply = base.sentAs === imageId ? await ask() : { cacheMiss: true };
    if (reply.cacheMiss && job === layerJob) {
      // Another photo was counted since, or this one came from History. Counting it again brings its working images back.
      base.sentAs = null;
      await countPixels(base, engineParams(analysis), photoId);
      reply = await ask();
    }
    if (job !== layerJob || state.baseCanvas !== base) return;
    if (!reply.layer) throw new Error("this photo has none");
    state.debugCanvases[layer] = { canvas: grayLayerToCanvas(reply.layer), box, boxKey: boxKey(analysis) };
  } catch (err) {
    if (job !== layerJob) return;
    toast(`Could not show the ${LAYER_NAMES[layer]}: ${err?.message || "unknown error"}`);
    state.layers.underlay = "original";
    $("input[name='underlay'][value='original']").checked = true;
  }
  $("#layerLoading").classList.add("hidden");
  draw();
}

/* ---------- The Result in Use ---------- */

/** Viability that may be shown for a count, a pooled mean, or a History record, or null. */
const viabilityFor = (r) => (r.summary.fluorescence ? null : viabilityOf(r.summary, effectiveQuality(r)));

/**
 * The one result that is shown, exported, spoken, and used for volumes: a pooled mean, or the open photo.
 * The pool counts only while one of its squares is open, or no photo is. Any other photo, such as a sample, a History
 * record, or a capture that could not join the pool, is a count of its own.
 */
function activeResult() {
  if (state.mode === "brightfield") {
    if (state.savedPool) return state.savedPool;
    if (!state.recordStash && (!state.analysis || openSquareItem())) return pooledResult() || state.analysis;
  }
  return state.analysis;
}

/** Mean of the squares in the pool, in the shape of a single count, or null with fewer than two that can be used. */
function pooledResult() {
  const p = poolReplicateRecords(pool.items, poolOptions());
  if (!p || p.summary.replicate_count < 2) return null;
  const used = p.replicates.filter((r) => !r.is_duplicate).map((r) => pool.items[r.record_index]);
  return asPooledResult(p, used);
}

/** What a pooled mean shares with a single count. `records` are the photos in it. */
function asPooledResult({ summary, quality, replicates }, records) {
  const same = (pick) => (records.every((r) => pick(r) === pick(records[0])) ? pick(records[0]) : null);
  const paramsOf = (r) => r.params || r.analysis?.params || {};
  return {
    isPooled: true, summary, quality, replicates,
    // Every photo was judged with its own grid. `known_scale` keeps the pool from being judged as one hand-drawn grid.
    calibration: { px_per_micron: same((r) => (r.calibration || r.analysis?.calibration)?.px_per_micron ?? null), grid_mode: summary.grid_mode, scale_estimated: false, known_scale: true },
    params: {
      dilution_factor: summary.dilution_factor, chamber_type: summary.chamber_type, custom_depth_mm: summary.custom_depth_mm,
      cell_profile: same((r) => paramsOf(r).cell_profile ?? "cell_line") ?? "mixed", viability_applicable: summary.viability_applicable,
    },
    cells: [], image_width: 0, image_height: 0, timings_ms: {},
  };
}

/** Name of the active result, for exports and speech. */
function activeName(r = activeResult()) {
  if (state.savedPool) return state.savedPool.name;
  if (r?.isPooled) return pooledName(r.replicates.filter((x) => !x.is_duplicate));
  return $("#sampleNameInput").value.trim();
}

/** Count again from the cell list with the current dilution, chamber, squares, and gates. */
function resummarize() {
  const fluorescence = state.analysis.summary.fluorescence;
  const params = openPhotoParams();
  // Reset any prior diameter-gate flags before grid inclusion runs, then apply active diameter gate non-destructively.
  for (const c of state.analysis.cells) {
    delete c._base_included;
    c.gated_out = false;
  }
  state.analysis.summary = summarizeCounts(
    state.analysis.cells,
    state.analysis.calibration,
    params,
    state.analysis.image_width,
    state.analysis.image_height
  );
  if (!fluorescence && (state.diamGate.min !== null || state.diamGate.max !== null)) {
    const gate = applyDiameterGate(state.analysis.cells, state.diamGate.min, state.diamGate.max);
    const kept = state.analysis.cells.filter((c) => !c.gated_out);
    const gatedSummary = summarizeCounts(
      kept,
      state.analysis.calibration,
      params,
      state.analysis.image_width,
      state.analysis.image_height
    );
    gatedSummary.diameter_gate_min_um = state.diamGate.min;
    gatedSummary.diameter_gate_max_um = state.diamGate.max;
    gatedSummary.diameter_gated_out = gate.gatedOut;
    state.analysis.summary = gatedSummary;
  }
  if (fluorescence) {
    state.analysis.summary.fluorescence = fluorescence;
    fluorescence.spillover = params.spillover;
    refreshFluorescence(state.analysis.summary, state.analysis.cells, { histograms: true });
  }
  state.analysis.params = params;
}

function recomputeCounts() {
  if (!state.analysis) return;
  resummarize();
  syncOpenSquare(); // first, because the Save button is about the pool while its mean is shown
  markDirty();
  renderInspector();
  updateSeeding();
  draw();
}

const CALC_OUTPUTS = [
  "#recipeCellVol", "#recipeMediaVol", "#recipeTotalCells", "#recipeTotalVol", "#recipeVolRange",
  "#resuspVolOut", "#resuspVolUlOut", "#resuspVialsOut", "#resuspExactVialsOut", "#resuspTotalCells", "#resuspDirectOut",
  "#chromiumCellUl", "#chromiumWaterUl", "#chromiumStockConc", "#chromiumCellsToLoad", "#chromiumMultiplet", "#chromiumActionBadge",
];

/** No concentration, no volumes. Old ones must not outlive the count they came from. */
function clearCalculators(todo) {
  CALC_OUTPUTS.forEach((id) => ($(id).textContent = "--"));
  $("#chromiumActionBadge").className = "status-text";
  ["#recipeGuidance", "#resuspGuidance"].forEach((id) => ($(id).textContent = `${todo} to calculate volumes.`));
  $("#chromiumGuidance").textContent = `${todo} to calculate 10x loading volumes.`;
  ["#resuspWarnings", "#chromiumWarnings"].forEach((id) => ($(id).innerHTML = ""));
  $("#chromiumRecoveryRow").classList.add("hidden");
}

const LIVE_ONLY_BOXES = ["#seedLiveOnly", "#resuspLiveOnly", "#chromiumLiveOnly"];

/** Without a viability, "live only" is off and `why` says so. The choice returns with the next photo that has one. */
function renderLiveOnly(why) {
  for (const id of LIVE_ONLY_BOXES) {
    const box = $(id);
    if (!box) continue;
    const row = box.closest(".toggle-row") || box.parentElement;
    let note = row.querySelector(".live-only-note");
    if (why && !box.disabled) {
      box.dataset.wanted = String(box.checked);
      box.checked = false;
      box.disabled = true;
    } else if (!why && box.disabled) {
      box.checked = box.dataset.wanted !== "false";
      box.disabled = false;
    }
    if (why && !note) {
      note = document.createElement("span");
      note.className = "muted live-only-note";
      row.append(note);
    } else if (!why) note?.remove();
    if (why) note.textContent = why;
  }
}

/** Number in a field, or `fallback` when it is empty or below `min`. Zero is a valid entry. */
function fieldNumber(sel, fallback, min = 0) {
  const v = parseFloat($(sel)?.value);
  return Number.isFinite(v) && v >= min ? v : fallback;
}

const CHROMIUM_ACTIONS = { ready: "Ready", dilute: "Dilute", concentrate: "Concentrate", insufficient: "Too few cells" };

/** The problems that get the red banner. `line` is the verdict below it, which then only says what follows from them. */
const BANNERS = {
  SCALE_ESTIMATED: { actionType: "two_tap", title: "Grid not found", text: "The scale is a guess, and so is the concentration.", line: ["Estimate only", "Set the scale before using any volume."] },
  FOCUS_FAIL: { actionType: "retake", title: "Image blurry", text: "Too blurred to count, or to tell live from dead.", line: ["Do not use this count", "Viability hidden, volumes locked."] },
  CROWDING_SATURATED: { actionType: "show_mix", title: "Cells not resolved", text: "Too dense, too small, or blurred. The real count is likely much higher.", line: ["Do not use this count", "Viability hidden, volumes locked."] },
};

/** Problems that lock the volumes until the user asks for them anyway. A guessed scale is worse, and has its own rule. */
const NEEDS_CONSENT = ["SCALE_AMBIGUOUS", "FOCUS_FAIL", "CROWDING_SATURATED"];
const PROBLEM_NAMES = { SCALE_AMBIGUOUS: "Check scale", QC_FAIL: "Unverified count" };

/** What stands between a count and its volumes: { isGuess, problems } from every active code, not only the one shown. */
function recipeDoubts(r, verdict = resolveVerdict(r)) {
  const isFl = !!r.summary.fluorescence; // its scale is asked for separately, and the focus is that of brightfield
  const problems = (isFl ? ["CROWDING_SATURATED"] : NEEDS_CONSENT).filter((code) => verdict.warning_codes.includes(code));
  if (verdict.code === "QC_FAIL") problems.push("QC_FAIL");
  return { isGuess: !isFl && verdict.warning_codes.includes("SCALE_ESTIMATED"), problems };
}

/** "Use anyway" holds for this count and these problems. A new photo, another square, or another problem asks again. */
function overrideKey(r) {
  const id = state.savedPool?.id ?? (r.isPooled ? r.replicates.map((x) => pool.items[x.record_index].id).join() : state.photoId);
  return `${id}|${recipeDoubts(r).problems.join()}`;
}

/** The notice above the volumes. Returns "open", "locked", or "guess", when only labeled estimates may be shown. */
function renderRecipeGate(r, verdict) {
  const { isGuess, problems } = r ? recipeDoubts(r, verdict) : { isGuess: false, problems: [] };
  const isAccepted = problems.length > 0 && state.recipeOverride === overrideKey(r);
  const isLocked = problems.length > 0 && !isAccepted;
  const names = problems.map((code) => BANNERS[code]?.title ?? PROBLEM_NAMES[code]);
  if (isGuess) names.unshift(BANNERS.SCALE_ESTIMATED.title);
  $("#recipeGate").classList.toggle("hidden", !names.length);
  $("#recipeGate").classList.toggle("is-accepted", isAccepted && !isGuess);
  $("#recipeOverrideBtn").classList.toggle("hidden", !isLocked);
  $("#recipeScaleBtn").classList.toggle("hidden", !isGuess || !canSetScale());
  $("#recipeGateTitle").textContent = names.join(" · ");
  $("#recipeGateText").textContent = isLocked
    ? "Volumes are locked, because this count may be far off."
    : !isGuess
      ? "Volumes use this doubtful count."
      : "No volumes until the scale is set.";
  return isLocked ? "locked" : isGuess ? "guess" : "open";
}

/** Which count the volumes are for. */
function renderRecipeSource(r) {
  const el = $("#recipeSource");
  const hasConc = r && (!r.summary.fluorescence || r.summary.fluorescence.scale_known);
  el.classList.toggle("hidden", !hasConc);
  if (!hasConc) return;
  const from = r.isPooled ? `mean of ${r.summary.replicate_count} squares` : "this photo";
  el.textContent = `From ${from}: ${formatSci(r.summary.concentration_per_ml)} ${r.summary.viability_applicable === false ? "nuclei" : "cells"}/mL`;
}

/** Volume of suspension at both ends of the 95% interval of the count, as "0.121 to 0.172 mL". */
function volumeRange(volume, { concentration_per_ml: conc, concentration_ci95_low: low, concentration_ci95_high: high }) {
  if (!(volume > 0) || !(high >= conc) || !(conc > 0)) return "--";
  const least = ((volume * conc) / high).toFixed(3);
  return low > 0 ? `${least} to ${((volume * conc) / low).toFixed(3)} mL` : `${least} mL or more`;
}

/** Why "live only" cannot be used, or "". `gap` is the reason from noViability(). */
const whyNoLiveOnly = (gap) => (!gap || gap === "No cells" ? "" : gap === "Total nuclei" ? "Nuclei: using the total count" : `${gap}: using total cells`);

function updateSeeding() {
  const active = activeResult();
  renderRecipeSource(active);
  if (!active) {
    renderRecipeGate(null);
    clearCalculators("Open a slide");
    return;
  }
  const s = active.summary;
  if (s.fluorescence && !s.fluorescence.scale_known) {
    renderRecipeGate(null);
    clearCalculators("Set the image scale");
    return;
  }
  const verdict = resolveVerdict(active);
  const gap = s.fluorescence ? "" : noViability(s, effectiveQuality(active));
  const viability = verdict.withholdViability ? null : viabilityFor(active);
  const nuclei = s.viability_applicable === false;
  if (!s.fluorescence) renderLiveOnly(whyNoLiveOnly(gap));
  const gate = renderRecipeGate(active, verdict);
  if (gate !== "open") {
    clearCalculators(gate === "locked" ? "Choose Use anyway" : "Align the grid or set the scale");
    return; // volumes from a guessed scale or blocked count can be off many times over
  }
  const cellProfile = nuclei ? "nuclei" : active.params.cell_profile;
  const liveOnly = (sel) => viability !== null && $(sel).checked;
  updateChromium(active, { viability, gap, cellProfile, useLive: liveOnly("#chromiumLiveOnly"), isGuess: false });
  const plan = computeSeedingPlan({
    concentration_per_ml: s.concentration_per_ml,
    target_cells_per_well: parseFloat($("#seedTargetInput").value) || 200000,
    num_wells: parseInt($("#seedWellsInput").value, 10) || 6,
    volume_per_well_ml: parseFloat($("#seedVolInput").value) || 2.0,
    overage_percent: fieldNumber("#seedOverageInput", 10),
    use_live_only: liveOnly("#seedLiveOnly"),
    viability_percent: viability ?? 100, // unused without live-only
  });
  $("#recipeCellVol").textContent = `${plan.cell_suspension_ml.toFixed(3)} mL`;
  $("#recipeMediaVol").textContent = `${plan.fresh_media_ml.toFixed(3)} mL`;
  $("#recipeTotalCells").textContent = formatSci(plan.total_cells_needed);
  $("#recipeTotalVol").textContent = `${plan.total_final_volume_ml.toFixed(2)} mL`;
  $("#recipeVolRange").textContent = volumeRange(plan.cell_suspension_ml, s);
  $("#recipeGuidance").textContent = plan.guidance;

  // Resuspend & cryovials plan
  const pelletUl = fieldNumber("#resuspDeadVolInput", 0);
  const resusp = computeResuspensionPlan({
    concentration_per_ml: s.concentration_per_ml,
    current_volume_ml: fieldNumber("#resuspVolInput", 0),
    viability_percent: viability,
    use_live_only: liveOnly("#resuspLiveOnly"),
    target_concentration_per_ml: parseFloat($("#resuspTargetInput").value) || 1e6,
    vial_volume_ml: parseFloat($("#resuspVialInput").value) || 1.0,
    pellet_dead_volume_ul: pelletUl,
    cell_profile: cellProfile,
    viability_applicable: !nuclei,
  });
  const ul = (v) => `${Math.round(v).toLocaleString("en-US")} µL`;
  $("#resuspVolOut").textContent = `${resusp.resuspend_volume_ml.toFixed(3)} mL`;
  // The liquid left on the pellet is part of the final volume, so less buffer goes in.
  $("#resuspVolUlOut").textContent = pelletUl > 0 ? `Add ${ul(resusp.buffer_to_add_ul)}` : ul(resusp.resuspend_volume_ul);
  $("#resuspVialsOut").textContent = String(resusp.full_vials);
  $("#resuspExactVialsOut").textContent = `${resusp.vial_count_exact.toFixed(2)} exact`;
  $("#resuspTotalCells").textContent = formatSci(resusp.total_cells);
  $("#resuspDirectOut").textContent = resusp.can_dilute_directly
    ? (resusp.direct_add_media_ml > 1e-4 ? `+${resusp.direct_add_media_ml.toFixed(3)} mL media` : "At target")
    : "Spin down";
  $("#resuspGuidance").textContent = resusp.guidance;
  $("#resuspWarnings").innerHTML = resusp.warnings.map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("");
}

/** 10x Genomics Chromium loading. `isGuess` marks every volume as an estimate, because the scale is one. */
function updateChromium({ summary: s }, { viability, gap, cellProfile, useLive, isGuess }) {
  const nuclei = s.viability_applicable === false;
  const cr = computeSingleCellLoading({
    concentration_per_ml: s.concentration_per_ml,
    viability_percent: viability, // null when unknown, never 100
    use_live_only: useLive,
    cell_profile: cellProfile,
    viability_applicable: !nuclei,
    concentration_ci95_low: s.concentration_ci95_low,
    concentration_ci95_high: s.concentration_ci95_high,
    included_total: s.fluorescence ? s.fluorescence.total : s.included_total,
    target_recovery: parseInt($("#chromiumRecoveryInput").value, 10) || 10000,
    preset: $("#chromiumPresetSelect").value || "3p_v3.1",
    current_volume_ml: fieldNumber("#chromiumCurrentVolInput", 1.0),
    pellet_dead_volume_ul: fieldNumber("#chromiumDeadVolInput", 0),
  });
  const badge = $("#chromiumActionBadge");
  const action = cr.recommended_action;
  badge.textContent = isGuess ? "Estimate" : CHROMIUM_ACTIONS[action] || action;
  badge.className = `status-text ${isGuess ? "fail" : action === "ready" ? "pass" : action !== "insufficient" && cr.feasible ? "warn" : "fail"}`;
  const estimate = (text) => (isGuess ? `~${text} (est)` : text);
  // When the stock has to be adjusted first, the volumes are those of the adjusted stock, and the label says so.
  const cellUl = cr.cell_suspension_ul ?? cr.adjusted_cell_suspension_ul, diluentUl = cr.water_ul ?? cr.adjusted_diluent_ul;
  const loadable = cellUl > 0;
  $("#chromiumCellLabel").textContent = !cr.needs_adjustment ? (nuclei ? "Nuclei suspension" : "Cell suspension")
    : action === "dilute" ? `After diluting ${cr.recommended_dilution_factor}×` : `After concentrating ${cr.recommended_concentration_factor}×`;
  $("#chromiumCellUl").textContent = loadable ? estimate(`${cellUl.toFixed(1)} µL`) : "-- µL";
  $("#chromiumWaterUl").textContent = loadable ? estimate(`${diluentUl.toFixed(1)} µL`) : "-- µL";
  $("#chromiumDiluentLabel").textContent = cr.diluent === "PBS" ? "PBS" : "Water";
  $("#chromiumStockConc").textContent = estimate(`${Math.round(cr.cells_per_ul).toLocaleString("en-US")} /µL`);
  $("#chromiumCellsToLoad").textContent = estimate(cr.cells_to_load.toLocaleString("en-US"));
  $("#chromiumMultiplet").textContent = estimate(`${cr.estimated_multiplet_pct.toFixed(1)}%`);
  const hasRange = Number.isFinite(cr.recovery_ci95_low) && Number.isFinite(cr.recovery_ci95_high);
  $("#chromiumRecoveryRow").classList.toggle("hidden", !hasRange);
  // The range covers counting error only, which is the small part when the scale itself is a guess.
  if (hasRange) $("#chromiumRecoveryRange").textContent = isGuess ? "--" : `${cr.recovery_ci95_low.toLocaleString("en-US")} to ${cr.recovery_ci95_high.toLocaleString("en-US")}`;
  $("#chromiumGuidance").textContent = `${isGuess ? "Estimate only, from a guessed scale. " : ""}${cr.recommendation_text}`;
  // Every missing viability is put down to a grayscale photo there. The recovery range has a row of its own.
  const isShown = (w) => w !== cr.recovery_uncertainty_note && !(gap === "No cells" && /grayscale/i.test(w));
  const withReason = (w) => (gap ? w.replace("grayscale image", gap.toLowerCase()) : w);
  $("#chromiumWarnings").innerHTML = cr.warnings.filter(isShown).map((w) => `<div class="warning-box">${escapeHtml(pretty(withReason(w)))}</div>`).join("");
}

function bindCalculatorEvents() {
  $$("[data-calc-tab]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const target = btn.dataset.calcTab;
      state.calcTab = target;
      $$("[data-calc-tab]").forEach((b) => {
        const active = b.dataset.calcTab === target;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      $$(".calc-panel").forEach((p) => p.classList.toggle("active", p.id === `calc-${target}`));
      updateSeeding();
    })
  );
  $$("[data-resusp-target]").forEach((btn) =>
    btn.addEventListener("click", () => {
      $("#resuspTargetInput").value = btn.dataset.resuspTarget;
      updateSeeding();
    })
  );
  $$("[data-chromium-recovery]").forEach((btn) =>
    btn.addEventListener("click", () => {
      $("#chromiumRecoveryInput").value = btn.dataset.chromiumRecovery;
      $$("[data-chromium-recovery]").forEach((b) => b.classList.toggle("active", b === btn));
      updateSeeding();
    })
  );
  [
    "#resuspVolInput", "#resuspTargetInput", "#resuspVialInput", "#resuspDeadVolInput", "#resuspLiveOnly",
    "#chromiumPresetSelect", "#chromiumRecoveryInput", "#chromiumCurrentVolInput", "#chromiumDeadVolInput", "#chromiumLiveOnly",
  ].forEach((id) =>
    $(id)?.addEventListener("input", () => {
      if (id === "#chromiumRecoveryInput") {
        const val = $("#chromiumRecoveryInput").value;
        $$("[data-chromium-recovery]").forEach((b) => b.classList.toggle("active", b.dataset.chromiumRecovery === val));
      }
      updateSeeding();
    })
  );
}

/* ---------- Inspector Rendering ---------- */

function formatSci(val) {
  if (!val || val <= 0) return "0";
  const exp = Math.floor(Math.log10(val));
  const mant = val / Math.pow(10, exp);
  const sup = { "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹" };
  return `${mant.toFixed(2)} × 10${String(exp).split("").map((c) => sup[c] || c).join("")}`;
}

/** "1.42 ± 0.11 × 10⁶" */
function formatMeanSd({ concentration_per_ml: mean, between_photo_sd: sd }) {
  if (!(mean > 0) || sd === null) return formatSci(mean);
  const [mant, power] = formatSci(mean).split(" × ");
  return `${mant} ± ${(sd / 10 ** Math.floor(Math.log10(mean))).toFixed(2)} × ${power}`;
}

/** Show the active result and the open photo. */
function renderInspector({ syncFold = false } = {}) {
  const r = activeResult(), a = state.analysis;
  document.documentElement.toggleAttribute("data-nuclei", isNuclei(r));
  document.documentElement.toggleAttribute("data-saved-mean", !!state.savedPool);
  if (state.tool === "add_dead" && isNuclei(r)) setTool("toggle");
  renderPool();
  renderVerdict(r);
  if (state.mode === "fluorescence") {
    if (a) renderFluorescenceInspector();
    else clearHeadline();
    return;
  }
  if (r) renderHeadline(r);
  else clearHeadline();
  renderPhotoDetails(a);
  renderDiameterGate(a);
  renderImageCheck(r, a, { syncFold });
}

function renderDiameterGate(a) {
  const fold = $("#diamGateFold");
  if (!fold) return;
  if (!a || !a.cells?.length) {
    $("#diamGateSvg").innerHTML = "";
    $("#diamGateMeta").textContent = "All sizes";
    return;
  }
  const bounds = diameterBounds(a.cells);
  const hist = buildDiameterHistogram(a.cells, { rangeMin: bounds.rangeMin, rangeMax: bounds.rangeMax });
  const minSlider = $("#diamGateMin");
  const maxSlider = $("#diamGateMax");
  minSlider.min = String(bounds.rangeMin);
  minSlider.max = String(Math.max(bounds.rangeMin + 1, bounds.rangeMax - 1));
  maxSlider.min = String(Math.min(bounds.rangeMax - 1, bounds.rangeMin + 1));
  maxSlider.max = String(bounds.rangeMax);
  const effMin = state.diamGate.min ?? bounds.rangeMin;
  const effMax = state.diamGate.max ?? bounds.rangeMax;
  minSlider.value = String(effMin);
  maxSlider.value = String(effMax);
  $("#diamGateMinVal").textContent = `${effMin} µm`;
  $("#diamGateMaxVal").textContent = `${effMax} µm`;

  const active = state.diamGate.min !== null || state.diamGate.max !== null;
  const kept = a.summary.included_total;
  $("#diamGateMeta").textContent = active ? `${effMin}-${effMax} µm · ${kept}/${bounds.count}` : `All (${bounds.count})`;
  $("#diamGateSvg").innerHTML = renderDiameterHistogramSVG(hist, { minUm: state.diamGate.min, maxUm: state.diamGate.max });
  $$("[data-diam-preset]").forEach((btn) => {
    const preset = DIAMETER_GATE_PRESETS.find((p) => p.id === btn.dataset.diamPreset);
    btn.classList.toggle("active", Boolean(preset && preset.min === state.diamGate.min && preset.max === state.diamGate.max));
  });
}

function clearHeadline() {
  $("#concValue").classList.remove("is-estimated");
  $("#scaleChip").classList.remove("is-estimated");
  ["#concValue", "#flTotal", "#liveCount", "#deadCount", "#meanPerSq", "#poissonCV"].forEach((id) => ($(id).textContent = "--"));
  $("#concCI").textContent = "95% CI --";
  $("#concCaption").textContent = isNuclei(null) ? "Nuclei/mL" : "Cells/mL";
  $("#viabCaption").textContent = "Viability";
  $("#viabValue").textContent = "--%";
  $("#viabBar").style.visibility = "hidden";
  ["#viabNote", "#pooledPill"].forEach((id) => $(id).classList.add("hidden"));
  ["#flStrip", "#flCombos", "#flWarnings"].forEach((id) => ($(id).innerHTML = ""));
  renderChamber();
}

/** Why a brightfield count has no viability to show, or "". Takes the settled quality of the same count. */
function noViability(s, { warning_codes: codes }) {
  if (s.viability_applicable === false) return "Total nuclei";
  if (codes.includes("CROWDING_SATURATED")) return "Cells not resolved";
  if (codes.includes("FOCUS_FAIL")) return "Image blurry";
  if (s.included_total === 0) return "No cells";
  if (isGrayscale(s)) return codes.includes("SMALL_CELL_RES") ? "Cells too small" : "Grayscale";
  return viabilityOf(s) === null ? "Not recorded" : "";
}

/** "(62–96%)" for fewer than 100 stained cells, where chance alone moves the viability a lot. "" otherwise. */
function viabilityRange({ included_live: live, included_dead: dead }) {
  const n = live + dead;
  const interval = n > 0 && n < 100 ? wilsonInterval95(live, n) : null;
  return interval ? `(${Math.round(interval.low)}–${Math.round(interval.high)}%)` : "";
}

/** Counting error of a concentration in percent: the wider side of its 95% interval. Null when there is none. */
function countingError({ concentration_per_ml: conc, concentration_ci95_low: low, concentration_ci95_high: high }) {
  return conc > 0 && high > conc && Number.isFinite(low) ? Math.round((100 * Math.max(high - conc, conc - low)) / conc) : null;
}

/** Concentration, viability, and counts of the active result. */
function renderHeadline(r) {
  const { summary: s } = r;
  const eq = effectiveQuality(r), gap = noViability(s, eq);
  const nuclei = s.viability_applicable === false;
  renderDilutionBadge(s.dilution_factor, s.chamber_depth_mm ?? chamberDepth(s.chamber_type, r.params.custom_depth_mm) ?? 0.1);

  $("#concCaption").textContent = nuclei ? "Nuclei/mL" : "Cells/mL";
  $("#concValue").textContent = formatSci(s.concentration_per_ml);
  $("#concValue").classList.toggle("is-estimated", eq.scaleEstimated);
  // The interval covers counting error only, so it says nothing about a guessed scale.
  $("#concCI").textContent = eq.scaleEstimated ? "95% CI needs a scale" : Number.isFinite(s.concentration_ci95_high)
    ? `95% CI ${formatSci(s.concentration_ci95_low)} – ${formatSci(s.concentration_ci95_high)}`
    : "95% CI --";
  const pill = $("#pooledPill");
  pill.classList.toggle("hidden", !r.isPooled);
  if (r.isPooled) pill.textContent = `Mean of ${s.replicate_count} · CV ${percentOr(s.between_photo_cv_percent)}${s.duplicates_excluded ? ` · ${s.duplicates_excluded} repeat left out` : ""}`;

  const pct = gap ? null : Math.max(0, Math.min(100, s.viability_percent));
  $("#viabCaption").textContent = nuclei ? "Count" : "Viability";
  $("#viabValue").textContent = nuclei ? s.included_total.toLocaleString("en-US") : pct === null ? "N/A" : `${pct.toFixed(1)}%`;
  const range = pct === null ? "" : viabilityRange(s);
  if (range) $("#viabValue").insertAdjacentHTML("beforeend", ` <span class="viab-ci" title="95% interval">${range}</span>`);
  $("#viabNote").classList.toggle("hidden", !gap);
  $("#viabNote").textContent = gap;
  $("#viabBarFill").style.width = `${(pct ?? 0).toFixed(1)}%`;
  $("#viabBar").style.visibility = pct === null ? "hidden" : "";

  // A pool may hold photos without a color, whose cells are in the total only.
  const isSplit = !gap || gap === "No cells";
  $("#liveDot").classList.toggle("hidden", !isSplit);
  $("#liveLabel").textContent = isSplit ? "Live" : nuclei ? "Nuclei" : "Cells";
  $("#liveCount").textContent = isSplit ? s.included_live : s.included_total;
  $("#deadCount").textContent = isSplit ? s.included_dead : "--";
  $("#meanLabel").textContent = s.is_partial_grid ? "Per mm²" : "Per sq";
  $("#meanPerSq").textContent = s.mean_per_large_square.toFixed(1);
  $("#poissonCV").textContent = s.included_total > 0 ? `${s.poisson_cv_percent.toFixed(1)}%` : "--";

  if (Number.isFinite(s.dilution_factor)) {
    $("#dilutionInput").value = s.dilution_factor;
    $$("[data-dilution]").forEach((b) => b.classList.toggle("active", parseFloat(b.dataset.dilution) === s.dilution_factor));
  }
  $("#chamberLabel").textContent = s.chamber_type === "mixed" ? "Mixed chambers" : chamberLabel(s.chamber_type, r.params.custom_depth_mm);
}

/** Scale, squares, and alignment, which belong to the open photo even while a mean is shown. */
function renderPhotoDetails(a) {
  renderScale();
  renderGridAlignControls();
  $("#demoGtChip").classList.toggle("hidden", !a?.demo_meta);
  if (!a) return;
  const { summary: s, calibration: cal } = a, { scaleEstimated } = effectiveQuality(a);
  $("#scaleChip").textContent = `${cal.px_per_micron.toFixed(2)} px/µm${scaleEstimated ? " (est)" : ""}`;
  $("#scaleChip").classList.toggle("is-estimated", scaleEstimated);
  $("#timingChip").textContent = a.timings_ms?.total ? `${Math.round(a.timings_ms.total)} ms` : "Saved";
  if (a.demo_meta) $("#demoGtChip").textContent = `Ref ${a.demo_meta.gt_count} (${a.demo_meta.gt_live}L/${a.demo_meta.gt_dead}D)`;
  const gap = noViability(s, effectiveQuality(a));
  renderSquares(s, cal, !gap || gap === "No cells");
}

const QC_LABELS = { SCALE_ESTIMATED: "Grid not found", FOCUS_FAIL: "Blurry", SCALE_AMBIGUOUS: "Check scale" };

/** Focus, light, and warnings of the open photo, then the range this chamber can measure. */
function renderImageCheck(r, a, { syncFold }) {
  const shown = a ?? r; // a saved mean has no photo, but it keeps the warnings of those it came from
  const fold = $("#qcFold");
  const q = shown?.quality || {};
  $("#qcFoldTitle").textContent = a && r?.isPooled ? `Image check · ${squareLabel(state.photoId)}` : "Image check";
  const percent = (v, digits) => (Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : "--");
  const focusLabel = q.focus_score >= 80 ? "Sharp" : q.focus_score >= 25 ? "Fair" : "Soft";
  $("#qcFocus").textContent = Number.isFinite(q.focus_score) ? `${focusLabel} (${q.focus_score.toFixed(0)})` : "--";
  $("#qcGlare").textContent = percent(q.glare_ratio, 1);
  $("#qcUniform").textContent = percent(q.illumination_uniformity, 0);
  $("#qcCal").textContent = a ? calibrationSource(a) : "--";
  $("#qcMedianDiam").textContent = a ? formatMedianDiameterIQR(a.cells, isStained(a)) : "--";
  $("#qcMedianDiam").previousElementSibling.textContent = !a || isNuclei(a) ? "Median Ø" : isStained(a) && a.summary.included_live > 0 ? "Live Ø" : "Cell Ø";

  const eq = shown ? effectiveQuality(shown) : { status: "", warnings: [], warning_codes: [] };
  const badge = $("#qcBadge");
  const named = Object.keys(QC_LABELS).find((code) => eq.warning_codes.includes(code));
  badge.className = `status-text ${eq.status}`;
  badge.textContent = !shown ? "Ready" : eq.status === "pass" ? "Good" : QC_LABELS[named] ?? (eq.status === "fail" ? "Fail" : "Check");
  if (eq.status === "fail") fold.open = true;
  else if (syncFold && eq.status === "pass") fold.open = false;

  const warnings = shown ? enrichDensityWarnings(eq.warnings, shown.summary) : [];
  $("#warningCount").textContent = warnings.length ? `${warnings.length} warning${warnings.length === 1 ? "" : "s"}` : "";
  $("#warningsList").innerHTML = warnings.map((w) => `<div class="warning-box">${escapeHtml(pretty(w))}</div>`).join("");

  const advice = r && r.summary.included_total < 100 ? lowCountAdvice(r).options : [];
  $("#lowCountList").classList.toggle("hidden", !advice.length);
  $("#lowCountList").innerHTML = advice.map((o) => `<li>${escapeHtml(o.summary)}</li>`).join("");
  renderWorkingRange(r, a);
}

/** Can live and dead cells be told apart in this photo? */
const isStained = (a) => !noViability(a.summary, effectiveQuality(a));

const depthOfResult = (r) => r.summary.chamber_depth_mm ?? chamberDepth(r.summary.chamber_type, r.params.custom_depth_mm);

function lowCountAdvice(r) {
  const { included_total, squares_counted, counted_area_mm2, dilution_factor, concentration_per_ml, viability_applicable } = r.summary;
  return computeLowCountAdvice({
    included_total, squares_counted, counted_area_mm2, dilution_factor, concentration_per_ml,
    chamber_depth_mm: depthOfResult(r), cell_profile: viability_applicable === false ? "nuclei" : r.params.cell_profile,
  });
}

/** Concentrations of the undiluted sample that this counted area, depth, and dilution can measure. */
function renderWorkingRange(r, a) {
  const s = r?.summary, depth = r ? depthOfResult(r) : null;
  const diameters = (a?.cells || []).filter((c) => c.is_included && c.diameter_um > 0).map((c) => c.diameter_um).sort((x, y) => x - y);
  const range = r ? computeChamberWorkingRange({
    chamber_depth_mm: depth, counted_area_mm2: s.counted_area_mm2, dilution_factor: s.dilution_factor,
    ...(diameters.length && { median_diameter_um: diameters[diameters.length >> 1] }),
  }) : {};
  const text = (v) => (v > 0 ? `${formatSci(v)} /mL` : "--");
  $("#rangeN30").textContent = text(range.n30_cells_per_ml);
  $("#rangeN100").textContent = text(range.n100_cells_per_ml);
  $("#rangeUpper").textContent = text(range.upper_caution_cells_per_ml);
  $("#rangeBasis").textContent = range.n30_cells_per_ml > 0 ? `${s.counted_area_mm2.toFixed(2)} mm² · ${s.dilution_factor}× · ${depth} mm` : "";
}

/* ---------- The Verdict and Its One Action ---------- */

/** Engine texts are plain ASCII, because the exports use them too. */
const pretty = (text) => text.replace(/\+\/-/g, "±").replace(/ -> /g, " → ").replace(/>=/g, "≥").replace(/<=/g, "≤");

const canSetScale = () => state.mode === "brightfield" && !!state.analysis && !!state.baseCanvas && !scaleLock();

/** Squares of the pool that have a problem. Empty for a single photo and for a saved mean. */
const squaresWith = (r, code) => (!r.isPooled || state.savedPool ? []
  : r.replicates.filter((x) => !x.is_duplicate).map((x) => pool.items[x.record_index]).filter((item) => item.quality.warning_codes.includes(code)));

/** { type, label } of the button for a verdict, or null when nothing can be done here. */
function verdictAction(r, { code, actionType: type }) {
  const isLive = !state.savedPool && !state.recordStash;
  if (type === "two_tap") return canSetScale() || squaresWith(r, code).some((item) => item.base) ? { type, label: "2-Tap Scale" } : null;
  if (type === "show_mix") return { type, label: code === "CROWDING_SATURATED" ? "Dilute 10x" : "Show mix" };
  if (type === "pool_more") return isLive && state.mode === "brightfield" ? { type, label: "Pool more" } : null;
  if (type === "retake") return isLive && state.mode === "brightfield" ? { type, label: "Retake" } : null;
  return null;
}

/** [title, detail] of the verdict line. */
function verdictWords(r, verdict) {
  const { summary: s } = r, { code } = verdict;
  if (BANNERS[code]) return BANNERS[code].line;
  const error = countingError(s);
  if (code === "LOW_COUNT") {
    const { extra_individual_squares: more } = lowCountAdvice(r);
    const unit = s.grid_mode === "free_fov" ? "photo" : "square";
    return [`Low count · ${verdictUnits(s)}`, `${error ? `±${error}%. ` : ""}${more > 0 ? `Count ${more} more ${unit}${more === 1 ? "" : "s"} to reach 100.` : ""}`];
  }
  if (code === "OK") return [verdict.title, error && s.included_total < 100 ? `±${error}% counting error` : ""];
  return [verdict.title, pretty(verdict.detail)];
}

const verdictUnits = (s) => `${s.included_total} ${s.viability_applicable === false ? "nuclei" : "cells"}`;

/** One line below the concentration, and a red banner above it only when the number itself cannot be trusted. */
function renderVerdict(r) {
  const verdict = r && resolveVerdict(r);
  // Fluorescence has its own warnings. Only cells that touch or were not resolved change its counts.
  const isShown = !!verdict && (!r.summary.fluorescence || verdict.code.startsWith("CROWDING_"));
  // An unclear scale comes first in the verdict, but a blurred photo has to be taken again whatever its scale is.
  const alert = isShown ? [verdict.code, ...verdict.warning_codes].find((code) => BANNERS[code]) : null;
  const banner = alert ? BANNERS[alert] : null;
  const action = !isShown ? null : verdictAction(r, alert ? { code: alert, actionType: BANNERS[alert].actionType } : verdict);
  $("#qcAlertBanner").classList.toggle("hidden", !banner);
  $("#verdictLine").classList.toggle("hidden", !isShown);
  const showButton = (id, isHere) => {
    const btn = $(id);
    btn.classList.toggle("hidden", !isHere || !action);
    btn.dataset.action = action?.type ?? "";
    btn.textContent = action?.label ?? "";
  };
  showButton("#qcAlertCalBtn", !!banner);
  showButton("#verdictBtn", !banner);
  if (action?.type !== "show_mix") $("#verdictMix").classList.add("hidden");
  if (!isShown) return;
  if (banner) {
    const where = squaresWith(r, alert).map((item) => squareLabel(item.id));
    $("#qcAlertTitle").textContent = where.length ? `${banner.title}: ${where.join(", ")}` : banner.title;
    $("#qcAlertText").textContent = banner.text;
  }
  const [title, detail] = verdictWords(r, verdict);
  $("#verdictLine").dataset.severity = verdict.severity;
  $("#verdictTitle").textContent = title;
  $("#verdictDetail").textContent = detail && `· ${detail}`;
  $("#verdictLine").title = detail;
  $("#verdictMix").textContent = mixText(r.summary, alert ?? verdict.code);
  $("#verdictLine").dataset.code = alert ?? verdict.code;
}

/** How much more to dilute a crowded sample: 10× when cells were not resolved, else down to about 75 per square. */
const extraDilution = (s, isSaturated = false) => (isSaturated ? 10 : Math.max(2, Math.ceil((s.mean_per_large_square || 0) / 75)));

/** 10 µL in 10 × (N - 1) µL is exact at every N. */
function mixText(s, code) {
  const fold = extraDilution(s, code === "CROWDING_SATURATED");
  const total = Number.isFinite(s.dilution_factor) ? ` Then set the dilution to ${Number((s.dilution_factor * fold).toFixed(2))}×.` : "";
  return `Mix 10 µL sample + ${10 * (fold - 1)} µL buffer (${fold}×) and count again.${total}`;
}

function runVerdictAction(type) {
  const r = activeResult();
  if (!r) return;
  const [square] = squaresWith(r, type === "two_tap" && recipeDoubts(r).isGuess ? "SCALE_ESTIMATED" : $("#verdictLine").dataset.code);
  if (type === "two_tap") {
    if (square && square.id !== state.photoId && !openSquare(square)) return;
    startTwoTapScale();
  } else if (type === "show_mix") {
    $("#verdictMix").classList.toggle("hidden");
  } else if (type === "pool_more") {
    pool.on = true;
    if (pool.saved) pool.extend = true;
    if (!openSquareItem() && state.analysis && !putInPool(openPhoto())) return;
    storePool();
    renderInspector();
    takeNextPhoto();
  } else if (type === "retake") {
    const item = square || openSquareItem();
    pool.retakeId = item?.id ?? null;
    if (item) toast(`The next photo replaces ${squareLabel(item.id)}`, { ms: 5000 });
    takeNextPhoto();
  }
}

/** Ask for another photo the way the open one came. A picker opens only from inside a tap, so nothing may be awaited first. */
function takeNextPhoto() {
  if (state.photoFrom === "camera") openCamera();
  else $(state.photoFrom === "phone" ? "#nativeCameraInput" : "#fileInput").click();
}

/** Where the px/µm scale comes from. A scale the engine had to guess must not look like a choice. */
function calibrationSource({ calibration: cal, params }) {
  if (params.manualScaleSource === "carried" || state.params.manualScaleSource === "carried") return "Carried";
  if (cal.auto_detected) return "Auto";
  if (state.frameScale || cal.known_scale) return "Countess 3";
  return !cal.scale_estimated && (cal.user_adjusted || params.manual_px_per_micron) ? "Manual" : "Estimated";
}

function formatMedianDiameterIQR(cells, stained) {
  const pick = (liveOnly) =>
    (cells || [])
      .filter((c) => c.is_included !== false && (!liveOnly || c.is_live) && Number.isFinite(c.diameter_um) && c.diameter_um > 0)
      .map((c) => c.diameter_um)
      .sort((a, b) => a - b);
  let vals = stained ? pick(true) : pick(false);
  if (!vals.length) vals = pick(false);
  if (!vals.length) return "--";
  const qAt = (p) => {
    const pos = p * (vals.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(vals.length - 1, lo + 1);
    return vals[lo] + (pos - lo) * (vals[hi] - vals[lo]);
  };
  return `${qAt(0.5).toFixed(1)} µm (IQR ${qAt(0.25).toFixed(1)} to ${qAt(0.75).toFixed(1)})`;
}

/** Add a dilution recipe to the "High density" warning. */
function enrichDensityWarnings(warnings, summary) {
  if (summary?.density_status !== "high" || !(summary.mean_per_large_square > 0)) return warnings;
  const mean = summary.mean_per_large_square;
  const extra = extraDilution(summary);
  const unit = summary.is_partial_grid || summary.grid_mode === "free_fov" ? "mm²" : "sq";
  const total = Number.isFinite(summary.dilution_factor) ? ` Then set the total dilution to ${Number((summary.dilution_factor * extra).toFixed(2))}×.` : "";
  const hint = `Dilute ${extra}× more: 10 µL sample + ${10 * (extra - 1)} µL buffer, for about ${Math.round(mean / extra)}/${unit}.${total}`;
  const at = warnings.findIndex((w) => /^High density/i.test(w));
  if (at < 0) return [...warnings, `High density (${mean.toFixed(1)}/${unit}). ${hint}`];
  return warnings.map((w, i) => (i === at ? `${w} ${hint}` : w));
}

const CLIPPED_HINT = "Clipped by frame or eyepiece";

/** "1×1 mm · 1.00 mm²", or just the grid for counts saved before areas were recorded. */
function gridBadge(s, cal) {
  const area = s.counted_area_mm2 > 0 ? `${s.counted_area_mm2.toFixed(2)} mm²` : "";
  if (cal.is_partial_grid) return `Partial · ${s.squares_counted} sq${area ? ` (${area})` : ""}`;
  const grid = cal.grid_mode === "center_5x5_1mm" ? "5×5" : GRID_LABELS[cal.grid_mode] || cal.grid_mode;
  return area ? `${grid} · ${area}` : grid;
}

function renderSquares(s, cal, stained) {
  const partial = !!cal.is_partial_grid;
  const side = { full_grid_3mm: 3, center_5x5_1mm: 5 }[cal.grid_mode] || 1;
  const cols = partial ? cal.sub_grid_cols : side;
  const squares = s.per_square || [];
  $("#gridModeBadge").textContent = gridBadge(s, cal);

  const mat = $("#squareMatrix");
  mat.innerHTML = "";
  mat.className = `square-matrix ${partial ? "grid-partial" : `grid-${side}`} ${cols >= 5 ? "dense" : ""}`;
  mat.style.gridTemplateColumns = partial ? `repeat(${cols}, minmax(0, 1fr))` : "";
  squares.forEach((sq) => {
    const clipped = !!sq.is_clipped && (partial || side > 1);
    const cell = document.createElement("button");
    cell.className = `sq-cell ${clipped ? "clipped" : ""} ${sq.selected ? "selected" : ""} ${sq.is_outlier ? "outlier" : ""}`;
    const split = stained ? `${sq.live}L · ${sq.dead}D` : "";
    const sub = clipped ? "Clip" : cols < 5 ? split : "";
    cell.innerHTML = `<span class="sq-total mono">${sq.total}</span>${sub ? `<span class="sq-sub mono">${sub}</span>` : ""}`;
    if (clipped) {
      cell.title = CLIPPED_HINT;
      cell.setAttribute("aria-disabled", "true");
      cell.setAttribute("aria-label", `${sq.total} cells${sq.selected ? "" : ", not counted"}. ${CLIPPED_HINT}`);
    } else if (partial || side > 1) {
      if (cols >= 5) cell.title = split;
      cell.setAttribute("aria-pressed", String(!!sq.selected));
      cell.addEventListener("click", () => toggleSquare(sq.index));
    }
    mat.appendChild(cell);
  });
  $("#squareQuick").classList.toggle("hidden", partial || side !== 5);
  const picked = (state.squares[cal.grid_mode] || []).join();
  $$("[data-squares]").forEach((b) => b.classList.toggle("active", quickSquares(b).join() === picked));
}

function chamberLabel(type, customDepth) {
  const depth = chamberDepth(type, customDepth);
  return `${CHAMBERS[type]?.name || type}${depth ? ` (${depth} mm)` : ""}`;
}

const quickSquares = (btn) =>
  btn.dataset.squares === "all" ? Array.from({ length: 25 }, (_, i) => i) : btn.dataset.squares.split(",").map(Number);

const countedSquares = () => state.analysis.summary.per_square.filter((sq) => sq.selected).map((sq) => sq.index);

function setSquares(list) {
  const cal = state.analysis.calibration;
  if (cal.is_partial_grid) state.partialSquares = list;
  else state.squares[cal.grid_mode] = list;
  recomputeCounts();
}

function toggleSquare(idx) {
  const { calibration: cal, summary } = state.analysis;
  const counted = countedSquares();
  const next = counted.includes(idx) ? counted.filter((x) => x !== idx) : [...counted, idx];
  if (!next.length) return; // one square always stays
  // On a whole grid, chosen squares that are clipped in this photo stay chosen for the next one.
  const clipped = cal.is_partial_grid ? []
    : (state.squares[cal.grid_mode] || []).filter((i) => summary.per_square[i]?.is_clipped && !next.includes(i));
  const list = [...next, ...clipped].sort((a, b) => a - b);
  // The engine widens a default list with only one square in view, which would undo this click.
  const widened = next.length < 2 && list.join() === SQUARE_DEFAULTS[cal.grid_mode]?.join();
  setSquares(widened ? next : list);
}

/* ---------- Canvas Rendering ---------- */

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect(); // smaller than the viewport, so that the tools never cover the photo
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redrawHistograms();
  if (state.autoFit && state.baseCanvas && rect.width > 1) fitImageToCanvas();
  else draw();
}

function fitImageToCanvas() {
  if (!state.baseCanvas) return;
  state.autoFit = true;
  const rect = canvas.getBoundingClientRect();
  const pad = Math.min(8, rect.width * 0.02);
  const sx = (rect.width - pad * 2) / state.baseCanvas.width;
  const sy = (rect.height - pad * 2) / state.baseCanvas.height;
  state.zoom = Math.max(0.1, Math.min(sx, sy));
  state.panX = (rect.width - state.baseCanvas.width * state.zoom) * 0.5;
  state.panY = (rect.height - state.baseCanvas.height * state.zoom) * 0.5;
  $("#zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
  draw();
}

function zoomBy(factor, cx = null, cy = null) {
  state.autoFit = false;
  const rect = canvas.getBoundingClientRect();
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
  const rect = canvas.getBoundingClientRect();
  ctx.clearRect(0, 0, rect.width, rect.height);
  if (!state.baseCanvas || !state.analysis) return;

  const imgW = state.analysis.image_width;
  const imgH = state.analysis.image_height;
  const underlay = state.layers.underlay;
  const isFl = !!state.analysis.summary.fluorescence;
  const isPlain = isFl || underlay === "original";
  const layer = isPlain ? null : state.debugCanvases[underlay];

  ctx.save();
  ctx.translate(state.panX, state.panY);
  ctx.scale(state.zoom, state.zoom);
  ctx.imageSmoothingEnabled = state.zoom < 3;
  if (!isPlain) {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, imgW, imgH);
  }
  if (layer) {
    const { x, y, w, h } = layer.box ?? { x: 0, y: 0, w: imgW, h: imgH };
    ctx.drawImage(layer.canvas, x, y, w, h);
  } else {
    // Dimmed while its layer loads, so that the plain photo is never taken for the layer.
    ctx.globalAlpha = isPlain ? 1 : 0.35;
    ctx.drawImage(state.baseCanvas, 0, 0, imgW, imgH);
    ctx.globalAlpha = 1;
  }

  if (state.layers.grid) drawGridOverlay();
  if (state.layers.detections && isFl) {
    drawFluorescenceRings(ctx, state.analysis, {
      lineWidth: Math.max(1.2, 1.6 / state.zoom),
      showNegative: state.layers.negative,
      showExcluded: state.layers.excluded,
      hoverId: state.hoverCellId,
    });
  } else if (state.layers.detections) drawDetections();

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
  if (state.mode === "brightfield" && state.twoTap.p1) {
    drawTwoTapOverlay();
  }
  ctx.restore();
  placeWhy();
}

function drawCrosshair(pt, color) {
  const arm = 14 / state.zoom;
  const ring = 5 / state.zoom;
  ctx.save();
  ctx.lineWidth = 3.2 / state.zoom;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.65)";
  ctx.beginPath();
  ctx.moveTo(pt.x - arm, pt.y); ctx.lineTo(pt.x + arm, pt.y);
  ctx.moveTo(pt.x, pt.y - arm); ctx.lineTo(pt.x, pt.y + arm);
  ctx.stroke();

  ctx.lineWidth = 1.8 / state.zoom;
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(pt.x - arm, pt.y); ctx.lineTo(pt.x + arm, pt.y);
  ctx.moveTo(pt.x, pt.y - arm); ctx.lineTo(pt.x, pt.y + arm);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(pt.x, pt.y, ring, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawTwoTapOverlay() {
  const { p1, p2, hoverPt, spanUm } = state.twoTap;
  if (!p1) return;
  const accent = getCssVar("--accent") || "#0a84ff";
  const target = p2 || hoverPt;
  if (target) {
    const dist = Math.hypot(target.x - p1.x, target.y - p1.y);
    ctx.save();
    ctx.lineWidth = 3.5 / state.zoom;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
    if (!p2) ctx.setLineDash([6 / state.zoom, 5 / state.zoom]);
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(target.x, target.y);
    ctx.stroke();

    ctx.lineWidth = 2 / state.zoom;
    ctx.strokeStyle = accent;
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(target.x, target.y);
    ctx.stroke();
    ctx.setLineDash([]);

    if (dist >= 4) {
      const mx = (p1.x + target.x) * 0.5;
      const my = (p1.y + target.y) * 0.5;
      const ppm = dist / spanUm;
      const label = `${Math.round(dist)} px (${ppm.toFixed(3)} px/µm)`;
      const fontSize = Math.max(10, 12 / state.zoom);
      ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      const tw = ctx.measureText(label).width;
      const padX = 7 / state.zoom;
      const padY = 4 / state.zoom;
      const boxH = fontSize + padY * 2;
      const boxW = tw + padX * 2;
      ctx.fillStyle = "rgba(20, 20, 22, 0.86)";
      ctx.beginPath();
      ctx.roundRect(mx - boxW * 0.5, my - boxH - 8 / state.zoom, boxW, boxH, 6 / state.zoom);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, mx, my - boxH * 0.5 - 8 / state.zoom);
    }
    ctx.restore();
  }
  drawCrosshair(p1, accent);
  if (p2) drawCrosshair(p2, accent);
}

function drawGridOverlay() {
  const cal = state.analysis.calibration;
  if (cal.grid_mode === "free_fov") return;
  const { origin_x: ox, origin_y: oy, grid_width_px: gw, grid_height_px: gh } = cal;
  const accent = getCssVar("--accent");

  ctx.save();
  // Squares and rulings are laid out upright, so turn the canvas to the tilt of the grid.
  if (cal.rotation_deg && Number.isFinite(cal.rotation_cx) && Number.isFinite(cal.rotation_cy)) {
    ctx.translate(cal.rotation_cx, cal.rotation_cy);
    ctx.rotate((-cal.rotation_deg * Math.PI) / 180);
    ctx.translate(-cal.rotation_cx, -cal.rotation_cy);
  }
  drawSquares(ctx, state.analysis, {
    lineWidth: 1.4 / state.zoom, stroke: accent, included: getCssVar("--live"), excluded: getCssVar("--dead"),
  });
  if (!cal.is_partial_grid) drawGridLines(cal, { ox, oy, gw, gh });

  if (state.tool === "calibrate") {
    const hs = 11 / state.zoom;
    [[ox, oy], [ox + gw, oy], [ox + gw, oy + gh], [ox, oy + gh]].forEach(([hx, hy]) => {
      ctx.fillStyle = accent;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.2 / state.zoom;
      ctx.beginPath();
      ctx.arc(hx, hy, hs, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
  }
  ctx.restore();
}

/** Image position along the axes of the grid, which may be tilted in the photo. */
function gridPoint(pt, cal) {
  const [x, y] = imageToGrid(pt.x, pt.y, cal);
  return { x, y };
}

/** Rulings, with the counted edges in green and the excluded ones in red. */
function drawGridLines(cal, { ox, oy, gw, gh }) {
  ctx.save();
  if (!cal.rotation_deg) {
    ctx.beginPath();
    ctx.rect(0, 0, state.analysis.image_width, state.analysis.image_height);
    ctx.clip();
  }
  const divs = { full_grid_3mm: 3, center_5x5_1mm: 5 }[cal.grid_mode] || 4;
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

  ctx.lineWidth = 1.6 / state.zoom;
  ctx.strokeStyle = getCssVar("--live");
  ctx.beginPath();
  ctx.moveTo(ox, oy + gh); ctx.lineTo(ox, oy); ctx.lineTo(ox + gw, oy);
  ctx.stroke();

  ctx.strokeStyle = getCssVar("--dead");
  ctx.setLineDash([6 / state.zoom, 5 / state.zoom]);
  ctx.beginPath();
  ctx.moveTo(ox + gw, oy); ctx.lineTo(ox + gw, oy + gh); ctx.lineTo(ox, oy + gh);
  ctx.stroke();
  ctx.restore();
}

function drawDetections() {
  const liveCol = getCssVar("--live");
  const deadCol = getCssVar("--dead");
  const warnCol = getCssVar("--warn");
  const oneCol = canFlip() ? "" : getCssVar("--accent"); // nobody knows which cells are dead, so no color may say so
  const baseLw = Math.max(1.4, 2.0 / state.zoom);

  for (const c of state.analysis.cells) {
    if (!c.is_included && !state.layers.excluded) continue;
    const isHover = c.id === state.hoverCellId;
    const r = Math.max(4.5, c.radius_px);
    const color = !c.is_included ? "#86868b" : oneCol || (c.is_live ? liveCol : deadCol);

    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.lineWidth = isHover ? baseLw * 1.9 : baseLw;
    ctx.strokeStyle = color;
    ctx.stroke();

    if (isHover) {
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 1;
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

const scaleSettings = ({ manual_px_per_micron = null, manualScaleSource = null, manualScaleRefDim = null, manualScaleFrom = null }) =>
  ({ manual_px_per_micron, manualScaleSource, manualScaleRefDim, manualScaleFrom });

/**
 * Everything an edit can change: cells, the grid position, the scale set by hand, and the spillover settings.
 * With `recount`, also what a new count replaces. With `settings`, also the cell type and field of view.
 */
const editSnapshot = ({ recount = false, settings = false } = {}) => JSON.parse(JSON.stringify({
  cells: state.analysis.cells, calibration: state.analysis.calibration, spillover: state.flSpillover,
  scale: scaleSettings(state.params), frameScale: state.frameScale, manualGridOverride: state.manualGridOverride,
  ...(recount && {
    counted: {
      quality: state.analysis.quality, params: state.analysis.params,
      engine_params: state.analysis.engine_params ?? null, count_box: state.analysis.count_box ?? null,
    },
    partialSquares: state.partialSquares,
  }),
  ...(settings && { settings: { grid_mode: state.params.grid_mode, ...chamberSettings(), ...pickCellType(state.params) }, countess: state.countess }),
}));

function pushUndo(snapshot = null) {
  if (!state.analysis) return;
  state.undoStack.push(snapshot || editSnapshot());
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
  updateUndoButtons();
}

function undo() {
  stepHistory(state.undoStack, state.redoStack);
}

function redo() {
  stepHistory(state.redoStack, state.undoStack);
}

function stepHistory(from, to) {
  if (!from.length || !state.analysis || state.dragHandle) return;
  if (isOpen("#analyzingOverlay")) {
    toast("Still counting"); // the result would bring back what is undone here
    return;
  }
  const { cells, calibration, spillover, scale, frameScale, manualGridOverride, counted, partialSquares, settings, countess } = from.pop();
  to.push(editSnapshot({ recount: !!counted, settings: !!settings }));
  hideWhy();
  Object.assign(state.analysis, { cells, calibration, ...counted });
  Object.assign(state.params, scale, settings);
  Object.assign(state, { frameScale, manualGridOverride });
  if (settings) {
    state.countess = countess;
    rememberCellType();
    rememberChamber();
    syncParamsUI();
  }
  if (counted) {
    state.partialSquares = partialSquares;
    state.baseCanvas.sentAs = null; // the worker holds the working images of the count that was just undone
    dropStaleLayers();
    loadLayer();
  }
  const f = state.analysis.summary.fluorescence;
  if (f) {
    state.flSpillover = spillover;
    if (Object.keys(activeSpilloverCoeffs(f.channels)).length) compensateCells(cells, f.channels);
  }
  updateUndoButtons();
  if (settings) recomputeSample();
  else recomputeCounts();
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

/** Keep getting this pointer's moves when it leaves the image, so a drag always ends. */
function claimPointer(e) {
  state.activePointer = e.pointerId;
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {} // the pointer is already gone
}

function startPan(e, sx, sy) {
  claimPointer(e);
  state.isPanning = true;
  state.panStart = { x: sx - state.panX, y: sy - state.panY };
  canvas.style.cursor = "grabbing";
}

/** Forget the pan, lasso, or grid drag in progress. */
function endDrag() {
  cancelLongPress();
  if (state.activePointer !== null && canvas.hasPointerCapture?.(state.activePointer)) canvas.releasePointerCapture(state.activePointer);
  Object.assign(state, {
    activePointer: null, pendingTap: null, isPanning: false, isLassoing: false, lassoPoints: [],
    dragHandle: null, dragStartImg: null, dragOrigCal: null, dragSnapshot: null,
  });
  updateCursor();
}

/** A second finger, or the end of a pointer that is not the one dragging. */
const isOtherPointer = (e) => state.activePointer !== null && e.pointerId !== state.activePointer;

const TAP_SLOP_PX = 10; // a press that moves further is a drag

/** Does a press here edit something? It then waits until it lifts, because it may be the first finger of a pinch. */
function isTapTarget(imgPt) {
  const isFl = !!state.analysis.summary.fluorescence;
  if (state.tool === "add_live" || state.tool === "add_dead") return true;
  if (isFl) return false;
  return state.calibratingDeadCell || state.tool === "two_tap_scale" || (state.tool === "toggle" && !!findCellNear(imgPt.x, imgPt.y));
}

function commitTap(imgPt) {
  const isFl = !!state.analysis.summary.fluorescence;
  if (state.calibratingDeadCell && !isFl) handleDeadCellCalibrationTap(imgPt);
  else if (state.tool === "two_tap_scale" && !isFl) handleTwoTapPoint(imgPt);
  else if (state.tool === "toggle") {
    const hit = isFl ? null : findCellNear(imgPt.x, imgPt.y);
    if (!hit) return;
    if (canFlip()) flipCell(hit);
    else showWhy(hit); // live and dead mean nothing here, so a tap only says what was counted
  } else if (isFl && state.tool === "add_live") addFluorescenceCell(imgPt);
  else if (state.tool === "add_live" || state.tool === "add_dead") {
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
      was_clump_split: false, square_index: null, is_included: true, is_manual: true, is_added: true,
    });
    recomputeCounts();
  }
}

function onPointerDown(e) {
  if (!state.analysis || e.button === 2 || (e.ctrlKey && e.pointerType === "mouse")) return; // those open the cell's details
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  activePointers.set(e.pointerId, { sx, sy });

  // 2-finger pinch-to-zoom takes priority over any single-finger drag or tool
  if (activePointers.size === 2) {
    if (state.dragHandle && state.dragOrigCal && state.analysis) {
      state.analysis.calibration = state.dragOrigCal;
    }
    endDrag();
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    const [p1, p2] = Array.from(activePointers.values());
    pinchState = {
      lastDist: Math.max(1, Math.hypot(p2.sx - p1.sx, p2.sy - p1.sy)),
      lastMidX: (p1.sx + p2.sx) * 0.5,
      lastMidY: (p1.sy + p2.sy) * 0.5,
    };
    draw();
    return;
  }
  if (activePointers.size > 2 || pinchState || isOtherPointer(e)) return;

  const imgPt = screenToImage(sx, sy);

  if (e.button === 1 || state.spaceHeld) {
    startPan(e, sx, sy);
    return;
  }
  armLongPress(e, sx, sy, imgPt);

  if (isTapTarget(imgPt)) {
    claimPointer(e);
    state.pendingTap = { sx, sy, imgPt };
  } else if (state.tool === "toggle") {
    startPan(e, sx, sy);
  } else if (state.tool === "lasso") {
    claimPointer(e);
    state.isLassoing = true;
    state.lassoPoints = [imgPt];
  } else if (state.tool === "calibrate") {
    const cal = state.analysis.calibration;
    if (cal.grid_mode === "free_fov") {
      startPan(e, sx, sy);
      return;
    }
    const hitR = 26 / state.zoom;
    const at = gridPoint(imgPt, cal);
    const corners = {
      tl: [cal.origin_x, cal.origin_y],
      tr: [cal.origin_x + cal.grid_width_px, cal.origin_y],
      br: [cal.origin_x + cal.grid_width_px, cal.origin_y + cal.grid_height_px],
      bl: [cal.origin_x, cal.origin_y + cal.grid_height_px],
    };
    state.dragHandle = null;
    for (const [key, [hx, hy]] of Object.entries(corners)) {
      if (Math.hypot(at.x - hx, at.y - hy) <= hitR) { state.dragHandle = key; break; }
    }
    if (!state.dragHandle && at.x >= cal.origin_x && at.x <= cal.origin_x + cal.grid_width_px &&
        at.y >= cal.origin_y && at.y <= cal.origin_y + cal.grid_height_px) {
      state.dragHandle = "move";
    }
    if (state.dragHandle) {
      claimPointer(e);
      state.dragStartImg = at;
      state.dragOrigCal = { ...cal };
      state.dragSnapshot = editSnapshot(); // becomes an undo step if the grid really moves
    } else {
      startPan(e, sx, sy);
    }
  }
}

/** Resize a square grid about the corner opposite the dragged one, which stays where it is. */
function resizeWholeGrid(cal, o, handle, dx, dy) {
  const right = handle.includes("r"), bottom = handle.includes("b");
  const side = Math.max(60, Math.min(o.grid_width_px + (right ? dx : -dx), o.grid_height_px + (bottom ? dy : -dy)));
  cal.origin_x = right ? o.origin_x : o.origin_x + o.grid_width_px - side;
  cal.origin_y = bottom ? o.origin_y : o.origin_y + o.grid_height_px - side;
  cal.grid_width_px = side;
  cal.grid_height_px = side;
  const spanUm = cal.grid_mode === "full_grid_3mm" ? 3000 : 1000;
  cal.px_per_micron = Math.round((side / spanUm) * 100000) / 100000;
  cal.large_square_px = cal.px_per_micron * 1000;
}

/** Scale a cropped grid about the corner opposite the dragged one, keeping its shape. */
function resizePartialGrid(cal, o, handle, dx, dy) {
  const right = handle.includes("r"), bottom = handle.includes("b");
  const kx = 1 + (right ? dx : -dx) / o.grid_width_px, ky = 1 + (bottom ? dy : -dy) / o.grid_height_px;
  const k = Math.max(60 / Math.min(o.grid_width_px, o.grid_height_px), Math.min(kx, ky));
  const fixX = o.origin_x + (right ? 0 : o.grid_width_px), fixY = o.origin_y + (bottom ? 0 : o.grid_height_px);
  for (const key of ["origin_x", "sub_square_origin_x"]) cal[key] = fixX + (o[key] - fixX) * k;
  for (const key of ["origin_y", "sub_square_origin_y"]) cal[key] = fixY + (o[key] - fixY) * k;
  for (const key of ["grid_width_px", "grid_height_px", "sub_square_step_x", "sub_square_step_y", "large_square_px"]) cal[key] = o[key] * k;
  cal.px_per_micron = Math.round(o.px_per_micron * k * 100000) / 100000;
}

function onPointerMove(e) {
  if (!state.analysis) return;
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;

  if (activePointers.has(e.pointerId)) {
    activePointers.set(e.pointerId, { sx, sy });
  }
  if (pinchState && activePointers.size >= 2) {
    const [p1, p2] = Array.from(activePointers.values());
    const dist = Math.max(1, Math.hypot(p2.sx - p1.sx, p2.sy - p1.sy));
    const midX = (p1.sx + p2.sx) * 0.5;
    const midY = (p1.sy + p2.sy) * 0.5;
    const imgX = (pinchState.lastMidX - state.panX) / state.zoom;
    const imgY = (pinchState.lastMidY - state.panY) / state.zoom;
    state.zoom = Math.max(0.15, Math.min(10, state.zoom * (dist / pinchState.lastDist)));
    state.panX = midX - imgX * state.zoom;
    state.panY = midY - imgY * state.zoom;
    state.autoFit = false;
    $("#zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
    pinchState.lastDist = dist;
    pinchState.lastMidX = midX;
    pinchState.lastMidY = midY;
    draw();
    return;
  }
  if (isOtherPointer(e)) return;
  if (longPress && Math.hypot(sx - longPress.sx, sy - longPress.sy) > LONG_PRESS_SLOP_PX) cancelLongPress();

  if (state.pendingTap) {
    const { sx: x0, sy: y0 } = state.pendingTap;
    if (Math.hypot(sx - x0, sy - y0) < TAP_SLOP_PX) return;
    state.pendingTap = null;
    startPan(e, x0, y0);
  }

  const imgPt = screenToImage(sx, sy);

  const cal = state.analysis.calibration;
  const at = gridPoint(imgPt, cal);
  const umX = ((at.x - cal.origin_x) / Math.max(cal.px_per_micron, 1e-4)).toFixed(0);
  const umY = ((at.y - cal.origin_y) / Math.max(cal.px_per_micron, 1e-4)).toFixed(0);
  $("#cursorPill").textContent = `${Math.round(imgPt.x)}, ${Math.round(imgPt.y)} px · ${umX}, ${umY} µm`;

  if (state.isPanning) {
    const x = sx - state.panStart.x, y = sy - state.panStart.y;
    if (Math.hypot(x - state.panX, y - state.panY) >= 1) state.autoFit = false;
    state.panX = x;
    state.panY = y;
    draw();
    return;
  }

  if (state.tool === "two_tap_scale" && state.twoTap.p1 && !state.twoTap.p2) {
    state.twoTap.hoverPt = imgPt;
    draw();
    return;
  }
  if (state.isLassoing) { state.lassoPoints.push(imgPt); draw(); return; }

  if (state.dragHandle && state.dragOrigCal) {
    const dx = at.x - state.dragStartImg.x, dy = at.y - state.dragStartImg.y;
    const o = state.dragOrigCal;
    if (state.dragHandle === "move") {
      cal.origin_x = o.origin_x + dx;
      cal.origin_y = o.origin_y + dy;
      if (cal.is_partial_grid) {
        cal.sub_square_origin_x = o.sub_square_origin_x + dx;
        cal.sub_square_origin_y = o.sub_square_origin_y + dy;
      }
    } else if (cal.is_partial_grid) {
      resizePartialGrid(cal, o, state.dragHandle, dx, dy);
    } else resizeWholeGrid(cal, o, state.dragHandle, dx, dy);
    if (dx || dy) {
      // Moving a grid whose size was only a guess does not make the size any better known.
      if (state.dragHandle !== "move") Object.assign(cal, { scale_estimated: false, scale_ambiguous: false });
      cal.user_adjusted = o.user_adjusted || o.auto_detected || state.dragHandle !== "move";
      cal.auto_detected = false;
    }
    draw();
    return;
  }

  if (whyCell) return; // its details are open
  const hit = findCellNear(imgPt.x, imgPt.y);
  const tip = $("#cellTooltip");
  if (hit) {
    state.hoverCellId = hit.id;
    tip.classList.remove("hidden");
    tip.style.left = `${Math.min(rect.width - 180, sx + 14)}px`;
    tip.style.top = `${Math.max(10, sy - 42)}px`;
    const f = state.analysis.summary.fluorescence;
    if (f) {
      const on = f.channels.filter((k) => hit.pos?.[k]).map((k) => `${k}+`).join(" ") || "Unlabeled";
      tip.innerHTML = `<strong>#${hit.id} · ${on}</strong><br/><span class="mono">${f.channels.map((k) => `${k} ${(hit.fl?.[k] ?? 0).toFixed(1)}`).join(" · ")}</span>`;
    } else tip.innerHTML = `<strong>#${hit.id} · ${cellStatus(hit)}</strong><br/><span class="mono">Ø ${hit.diameter_um.toFixed(1)} µm · ${(hit.confidence * 100).toFixed(0)}%</span>`;
    draw();
  } else if (state.hoverCellId !== null) {
    state.hoverCellId = null;
    tip.classList.add("hidden");
    draw();
  }
}

/** The system took the pointer (a call, a palm, a page gesture), so put a half-done drag back. */
function onPointerCancel(e) {
  cancelLongPress();
  activePointers.delete(e.pointerId);
  if (pinchState && activePointers.size < 2) {
    pinchState = null;
    endDrag();
    return;
  }
  if (e.pointerId !== state.activePointer) return;
  if (state.dragHandle && state.analysis) state.analysis.calibration = state.dragOrigCal;
  endDrag();
  draw();
}

function onPointerUp(e) {
  cancelLongPress();
  activePointers.delete(e.pointerId);
  if (pinchState) {
    if (activePointers.size < 2) {
      pinchState = null;
      endDrag();
    }
    return;
  }
  if (state.activePointer === null || isOtherPointer(e)) return;
  const { pendingTap, isPanning, dragHandle, dragOrigCal, dragSnapshot, isLassoing, lassoPoints: pts } = state;
  endDrag();
  if (!state.analysis || isPanning) return;
  if (pendingTap) {
    const rect = canvas.getBoundingClientRect();
    if (Math.hypot(e.clientX - rect.left - pendingTap.sx, e.clientY - rect.top - pendingTap.sy) < TAP_SLOP_PX) commitTap(pendingTap.imgPt);
    return;
  }
  if (dragHandle) {
    const { calibration: cal, quality } = state.analysis;
    if (["origin_x", "origin_y", "grid_width_px"].every((k) => cal[k] === dragOrigCal[k])) {
      state.analysis.calibration = dragOrigCal; // a tap on the grid is not an edit
      return;
    }
    pushUndo(dragSnapshot);
    if (dragHandle !== "move" && cal.px_per_micron > 0) {
      setManualScale(cal.px_per_micron, "grid_drag");
    }
    state.manualGridOverride = captureManualGridOverride(cal);
    // The frame and a round eyepiece edge are measured again on every count. Any other edge is not.
    if (cal.square_coverages && (cal.fov_circle || !quality.eyepiece_vignette_detected)) cal.square_coverages = cal.square_coverages.map(() => 1);
    recomputeCounts();
    joinWaitingPool();
  }
  if (isLassoing) {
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

/* ---------- Why a Cell Was Counted ---------- */

const LONG_PRESS_MS = 450, LONG_PRESS_SLOP_PX = 8;
let longPress = null; // { timer, sx, sy } of a press on a cell that may become a long one
let whyCell = null;   // { id } of the cell whose details are open

/** Live and dead can only be told apart, and switched, where the photo gives a viability. */
function canFlip() {
  const { summary } = state.analysis;
  return !!summary.fluorescence || ["", "No cells"].includes(noViability(summary, effectiveQuality(state.analysis)));
}

function flipCell(cell) {
  pushUndo();
  cell.is_live = !cell.is_live;
  cell.is_manual = true;
  recomputeCounts();
}

function cellStatus(cell) {
  if (isNuclei()) return "Nucleus";
  return canFlip() ? (cell.is_live ? "Live" : "Dead") : "Cell";
}

/** Hold a cell to see why it was counted. The tap it would have been is dropped when the details open. */
function armLongPress(e, sx, sy, imgPt) {
  cancelLongPress();
  if (state.analysis.summary.fluorescence || state.calibratingDeadCell || !["toggle", "add_live", "add_dead", "lasso"].includes(state.tool)) return;
  const cell = findCellNear(imgPt.x, imgPt.y);
  if (!cell) return;
  const timer = setTimeout(() => {
    endDrag();
    draw();
    showWhy(cell);
  }, LONG_PRESS_MS);
  longPress = { timer, sx, sy };
}

function cancelLongPress() {
  if (!longPress) return;
  clearTimeout(longPress.timer);
  longPress = null;
}

/** Right click, or the long press of Android, which opens the details itself. */
function onCanvasMenu(e) {
  e.preventDefault();
  if (!state.analysis || state.analysis.summary.fluorescence) return;
  const rect = canvas.getBoundingClientRect();
  const { x, y } = screenToImage(e.clientX - rect.left, e.clientY - rect.top);
  const cell = findCellNear(x, y);
  if (!cell || whyCell?.id === cell.id) return;
  endDrag();
  showWhy(cell);
}

function showWhy(cell) {
  whyCell = { id: cell.id };
  state.hoverCellId = cell.id;
  $("#cellTooltip").classList.add("hidden");
  const { params, calibration: cal } = state.analysis;
  const num = (v, digits) => (cell.is_added || !Number.isFinite(v) ? "--" : v.toFixed(digits));
  const row = (label, value, note = "") => `<div class="kv-row"><span>${label}</span><span class="mono">${value}${note && ` <small>${note}</small>`}</span></div>`;
  const flips = canFlip(), cut = params.blue_lab_b_threshold;
  const how = cell.is_added ? "Added by hand" : cell.is_manual ? "Changed by hand" : `${Math.round(cell.confidence * 100)}% confident`;
  const el = $("#cellWhyPopover");
  el.innerHTML = `
    <div class="why-head"><strong>${flips ? `<span class="dot ${cell.is_live ? "live" : "dead"}"></span>` : ""}${cellStatus(cell)} #${cell.id}</strong><span class="muted">${how}</span></div>
    ${cell.is_included ? "" : `<p class="why-note">Not counted: outside the counted squares.</p>`}
    <div class="kv-list">
      ${row("Diameter", `${cell.diameter_um.toFixed(1)} µm`, cal.scale_estimated ? "est" : "")}
      ${row("Blue stain (b*)", num(cell.lab_b, 1), Number.isFinite(cut) ? `blue ≤ ${cut}` : "")}
      ${row("Core contrast", num(cell.core_contrast, 2))}
      ${row("Split from a clump", cell.was_clump_split ? "Yes" : "No")}
    </div>
    <div class="why-actions">
      ${flips ? `<button class="btn btn-secondary" data-why="flip" type="button">Flip to ${cell.is_live ? "dead" : "live"}</button>` : ""}
      <button class="btn btn-secondary" data-why="remove" type="button">Remove</button>
      <button class="btn btn-ghost" data-why="close" type="button">Close</button>
    </div>`;
  el.classList.remove("hidden");
  draw(); // also puts it next to the cell
  el.focus({ preventScroll: true });
}

const isPhoneLayout = window.matchMedia("(max-width: 900px)");

/** Keep the details beside their cell while the photo is moved or zoomed. On a phone they dock clear of it, below or above. */
function placeWhy() {
  if (!whyCell) return;
  const cell = state.analysis?.cells.find((c) => c.id === whyCell.id);
  if (!cell) {
    hideWhy();
    return;
  }
  const el = $("#cellWhyPopover"), rect = canvas.getBoundingClientRect();
  const x = rect.left + state.panX + cell.x * state.zoom, y = rect.top + state.panY + cell.y * state.zoom;
  const gap = cell.radius_px * state.zoom + 12;
  const { offsetWidth: w, offsetHeight: h } = el;
  if (isPhoneLayout.matches) {
    const below = window.innerHeight - $(".save-bar").offsetHeight - h - 8;
    el.style.left = `${(window.innerWidth - w) / 2}px`;
    el.style.top = `${y + gap <= below ? below : 8}px`;
    return;
  }
  const stage = $("#canvasViewport").getBoundingClientRect();
  const left = x + gap + w <= stage.right - 8 ? x + gap : x - gap - w;
  el.style.left = `${Math.max(stage.left + 8, Math.min(stage.right - w - 8, left))}px`;
  el.style.top = `${Math.max(stage.top + 8, Math.min(stage.bottom - h - 8, y - h / 2))}px`;
}

function hideWhy() {
  if (!whyCell) return;
  whyCell = null;
  state.hoverCellId = null;
  $("#cellWhyPopover").classList.add("hidden");
  draw();
}

function onWhyClick(e) {
  const action = e.target.closest("[data-why]")?.dataset.why;
  const cell = whyCell && state.analysis?.cells.find((c) => c.id === whyCell.id);
  if (!action) return;
  hideWhy();
  if (!cell || action === "close") return;
  if (action === "flip") flipCell(cell);
  else {
    pushUndo();
    state.analysis.cells = state.analysis.cells.filter((c) => c !== cell);
    recomputeCounts();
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
  if (activeResult()?.isPooled) return savePool();
  if (!state.analysis) return false;
  if (state.mode === "fluorescence" && state.baseCanvas) {
    // Save the composite as it looks now, with the current channels and opacity.
    state.thumbnailB64 = makeThumbnailB64(state.baseCanvas, 160);
    state.imageB64 = state.baseCanvas.toDataURL("image/jpeg", 0.88);
  }
  const { saved } = state;
  const meta = recordMeta();
  stampSplit(state.analysis, meta.split_ratio);
  try {
    const record = await saveSampleRecord({
      ...saved,
      ...meta,
      name: $("#sampleNameInput").value.trim() || "Untitled",
      analysis: state.analysis,
      thumbnail_b64: state.thumbnailB64,
      image_b64: state.imageB64,
    });
    if (saved && state.saved === saved) {
      state.dirty = false;
      renderSaveButton();
    }
    toast(saved ? "Updated" : "Saved");
    refreshHistoryCount();
    return record;
  } catch (err) {
    toast(`Save error: ${err.message}`);
    return false;
  }
}

const recordMeta = () => ({
  project: $("#projectInput").value.trim(),
  operator: $("#operatorInput").value.trim(),
  notes: $("#notesInput").value.trim(),
  split_ratio: fieldNumber("#splitRatioInput", null, 1),
});

/** Fields for new counts. While a History record is open, the form shows the record's, not the session's. */
const sessionMeta = () => (state.recordStash ? { ...state.recordStash.meta } : recordMeta());

/** The same for the next photo: notes and a split typed for the open photo stay with that photo. */
function nextPhotoMeta() {
  const hadPhoto = state.recordStash ? state.recordStash.hadPhoto : !!state.analysis;
  return hadPhoto ? { ...sessionMeta(), notes: "", split_ratio: null } : sessionMeta();
}

function fillSplit(value) {
  const el = $("#splitRatioInput");
  if (el) el.value = value > 0 ? value : "";
}

function fillMeta({ project, operator, notes, split_ratio }) {
  $("#projectInput").value = project || "";
  $("#operatorInput").value = operator || "";
  $("#notesInput").value = notes || "";
  fillSplit(split_ratio);
}

/** The split is stored on the summary too, which is where the growth curve looks for it. */
function stampSplit(analysis, split) {
  if (split > 0) analysis.summary.split_ratio = split;
  else delete analysis.summary.split_ratio;
}

/** Save a photo that is not necessarily the one in view. */
async function saveAnalysis({ name, base, result, meta }) {
  stampSplit(result, meta.split_ratio);
  const { id, created_at } = await saveSampleRecord({
    ...meta,
    name,
    analysis: result,
    thumbnail_b64: makeThumbnailB64(base, 160),
    image_b64: base.toDataURL("image/jpeg", 0.88),
  });
  return { id, created_at };
}

/** Auto-saved photos and saved pools are replaced on save; everything else is saved as a new record. */
function renderSaveButton() {
  const r = activeResult();
  const { saved, dirty } = state.savedPool ? { saved: true, dirty: false } : r?.isPooled ? pool : state;
  const btn = $("#saveSampleBtn");
  btn.textContent = saved ? (dirty ? "Update" : "Saved") : r?.isPooled ? "Save mean" : "Save";
  btn.disabled = !r || (!!saved && !dirty);
  ["#recipeJumpBtn", "#copySummaryBtn", "#shareSummaryBtn", "#exportMenuBtn"].forEach((id) => ($(id).disabled = !r));
}

/** What must be said along with a number that cannot be trusted, for one result: "est", "not resolved", "blurry", or "". */
function doubtOf(r) {
  const { warning_codes: codes } = resolveVerdict(r);
  if (codes.includes("CROWDING_SATURATED")) return "not resolved";
  if (r.summary.fluorescence) return "";
  return codes.includes("SCALE_ESTIMATED") ? "est" : codes.includes("FOCUS_FAIL") ? "blurry" : "";
}
const DOUBT_NOTES = { est: "estimated concentration: grid not found", "not resolved": "cells not resolved: the count reads low", blurry: "image blurry: do not rely on the count" };

async function copySummaryRow() {
  const r = activeResult();
  if (!r) return;
  const s = r.summary;
  const f = s.fluorescence;
  const viability = viabilityFor(r);
  const hasConc = !f || f.scale_known;
  const hasSplit = viability !== null || (!f && s.included_total === 0);
  const doubt = doubtOf(r), flag = doubt && ` (${doubt})`;
  const done = `Copied${r.isPooled ? ` the mean of ${s.replicate_count}` : " to clipboard"}${doubt && `. Note: ${DOUBT_NOTES[doubt]}`}`;
  // Spreadsheets run text that starts like a formula.
  const name = (activeName(r) || "Untitled").replace(/[\t\r\n]+/g, " ").replace(/^(?=[=+\-@])/, "'");
  const row = [
    name,
    hasConc ? `${Math.round(s.concentration_per_ml || 0)}${flag}` : "",
    viability === null ? "" : viability.toFixed(1),
    hasSplit ? s.included_live : "",
    hasSplit ? s.included_dead : "",
    f ? f.total : s.included_total,
    s.dilution_factor ?? "",
    hasConc && s.counted_area_mm2 > 0 ? s.counted_area_mm2.toFixed(4) : "",
  ].join("\t");
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(row);
    } else {
      throw new Error("no clipboard");
    }
    toast(done);
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = row;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast(done);
    } catch {
      toast("Copy is blocked in this browser");
    }
  }
}

function markDirty() {
  state.dirty = true;
  renderSaveButton();
}

async function refreshHistoryCount() {
  try {
    $("#historyCount").textContent = Math.max(0, (await countSampleRecords()) - pendingDeletes.size);
  } catch {}
}

/* ---------- Auto-Save Naming ---------- */

function readStored(kind, key) {
  try {
    return JSON.parse(safeStorage(kind).getItem(key)) || {};
  } catch {
    return {};
  }
}

const writeStored = (kind, key, value) => storeText(kind, key, JSON.stringify(value));

const BATCH_KEY = "cytocount-batch";
const batch = { on: false, prefix: "", next: 1, keepOpen: false, ...readStored("localStorage", BATCH_KEY) };
const storeBatch = () => writeStored("localStorage", BATCH_KEY, batch);

const padNumber = (n) => String(n).padStart(2, "0");

/** Next name in the series, e.g. "HEK_P4_03", or "" without a prefix. */
function autoName() {
  const stem = batch.prefix.trim().replace(/[\s_-]+$/, "");
  return stem ? `${stem}_${padNumber(batch.next)}` : "";
}

/** Take the next name before saving, so two saves that overlap can never share it. */
function reserveName() {
  const name = autoName();
  if (!name) return null;
  const number = batch.next;
  setNextNumber(number + 1);
  return { name, number };
}

/** Give a reserved number back after a failed save, unless a later photo already took the next one. */
function releaseName(reserved) {
  if (reserved && batch.next === reserved.number + 1) setNextNumber(reserved.number);
}

function setNextNumber(n) {
  batch.next = n >= 1 ? Math.floor(n) : 1;
  storeBatch();
  renderBatch();
}

function renderBatch() {
  $("#autoSaveToggle").checked = batch.on;
  $("#nextName").textContent = batch.on ? autoName() || "On" : "";
  if (document.activeElement !== $("#prefixInput")) $("#prefixInput").value = batch.prefix;
  $("#nextNumInput").value = padNumber(batch.next);
  const next = $("#sampleNameInput");
  // Before the first photo, the title shows the name it will get.
  if (batch.on && !state.analysis && !state.savedPool && autoName() && document.activeElement !== next) next.value = autoName();
  renderCameraControls();
}

/** "HEK_P4_03" is number 3 of "HEK_P4". Only _01 to _99 count: "HEK_293" and "A549_2026" are names. */
function splitCounter(name) {
  const m = name.match(/^(.+)_(\d{2})$/);
  return m && +m[2] ? { prefix: m[1], number: +m[2] } : { prefix: name, number: null };
}

function bindBatchEvents() {
  $("#autoSaveToggle").addEventListener("change", (e) => { batch.on = e.target.checked; storeBatch(); renderBatch(); });
  $("#prefixInput").addEventListener("input", (e) => { batch.prefix = e.target.value; storeBatch(); renderBatch(); });
  $("#nextNumInput").addEventListener("change", (e) => setNextNumber(parseInt(e.target.value, 10) || batch.next));
  $("#resetNumBtn").addEventListener("click", () => setNextNumber(1));
  $("#sampleNameInput").addEventListener("input", (e) => {
    const square = openSquareItem();
    if (square) {
      square.name = e.target.value.trim() || "Untitled";
      storePool();
    }
    if (!batch.on || state.analysis || state.savedPool) return;
    const { prefix, number } = splitCounter(e.target.value);
    batch.prefix = prefix;
    if (number) batch.next = number;
    storeBatch();
    renderBatch();
  });
  ["#sampleNameInput", "#projectInput", "#operatorInput", "#notesInput", "#splitRatioInput"].forEach((id) =>
    $(id)?.addEventListener("input", () => { if (state.saved) markDirty(); })
  );
  // A switch inside a summary must not also fold the section.
  $$(".fold-block summary .switch, .fold-block summary .switch-label").forEach((el) => el.addEventListener("click", (e) => e.stopPropagation()));
}

/* ---------- Replicate Pool ---------- */

// Kept for the browser session, because phones may reload the page after taking a photo.
const POOL_KEY = "cytocount-pool";
const MAX_POOL_PHOTOS = 16; // more full-size photos than this may not fit in the memory of a phone

/**
 * The squares of one sample. Each item keeps its photo and its cells, so it can be opened and edited again:
 * { id, name, base, analysis, scale, frameScale, isDuplicate, duplicateOf, view, fingerprint, thumbnail_b64 }, plus the
 * `summary`, `quality`, `calibration`, and `params` that pooling reads. After a page reload only those are left.
 */
const pool = {
  on: false, items: [],
  allowSaturated: false, // the user pooled a photo whose cells were not resolved
  saved: null,           // { id, created_at, notes } of the History record of this pool. The next photo then starts a new one
  dirty: false,          // changed since it was saved
  extend: false,         // the next photo joins the pool although it was saved
  carry: null,           // scale set by hand on one square, for squares where no grid is found
  waitingId: null,       // photo that joins the pool once its scale is set
  retakeId: null,        // square that the next photo replaces
  ...readStored("sessionStorage", POOL_KEY),
};
pool.items = pool.items.filter((item) => item.quality && item.params); // older versions kept less
state.pool = pool.items;

const poolOptions = () => ({ allowSaturatedOverride: pool.allowSaturated });

function storePool() {
  const items = pool.items.map(({ base, analysis, view, ...item }) => item);
  writeStored("sessionStorage", POOL_KEY, { ...pool, items, waitingId: null, retakeId: null });
}

/** The square that is open, or undefined. */
const openSquareItem = () => (state.recordStash || state.mode !== "brightfield" ? undefined : pool.items.find((x) => x.id === state.photoId));

let squareNumbers = new Map(); // id -> number, as in the warnings of the pool. Squares that cannot be used have none

function squareLabel(id) {
  return squareNumbers.has(id) ? `sq #${squareNumbers.get(id)}` : "an earlier square";
}

/** What pooling reads from a count. The quality is settled first, so a scale set by hand since is taken into account. */
function poolEntry(result) {
  const { per_square, ...summary } = result.summary;
  const { calibration: cal, params } = result;
  const eq = effectiveQuality(result);
  return {
    analysis: result,
    summary: { ...summary, warning_codes: summary.warning_codes?.filter((code) => !code.startsWith("SCALE_") || eq.warning_codes.includes(code)) },
    quality: { ...result.quality, qc_status: eq.status, warnings: eq.warnings, warning_codes: eq.warning_codes },
    calibration: { px_per_micron: cal.px_per_micron ?? null, scale_estimated: eq.scaleEstimated, scale_ambiguous: eq.ambiguous, known_scale: true },
    params: {
      custom_depth_mm: params.custom_depth_mm ?? null, cell_profile: params.cell_profile ?? "cell_line",
      viability_applicable: params.viability_applicable, min_focus_score: params.min_focus_score,
    },
  };
}

/**
 * Where the cells of a photo lie, for spotting the same square photographed twice. Different squares of one
 * chamber look alike as pictures, but never share their cell positions. Null when it cannot be computed.
 */
function fingerprintOf({ cells, calibration }) {
  try {
    return benchAssist.computeConstellationFingerprint?.(cells, calibration) ?? null;
  } catch {
    return null;
  }
}

function isRepeat(a, b) {
  try {
    return !!a && !!b && !!benchAssist.compareConstellations?.(a, b)?.isDuplicate;
  } catch {
    return false;
  }
}

/** Mark squares that show the same cells as an earlier one. They stay in the pool, but count for nothing. */
function flagDuplicates(items, options) {
  const originals = [];
  for (const item of items) {
    const first = originals.find((other) => isRepeat(other.fingerprint, item.fingerprint));
    item.isDuplicate = !!first;
    item.duplicateOf = first?.id ?? null;
    if (!first && !poolBlocker(item, options)) originals.push(item);
  }
  return items;
}

/** The open photo in the form that putInPool takes. */
const openPhoto = () => ({
  id: state.photoId, name: $("#sampleNameInput").value.trim() || "Untitled", base: state.baseCanvas, result: state.analysis,
  frameScale: state.frameScale, scale: scaleSettings(state.params), from: $("#nextPhotoBtn").dataset.from || "file", source: state.photoFrom,
});

/** Add a square, or replace the one being retaken. Returns whether it was added. */
function putInPool({ id, name, base, result, frameScale = null, scale, from = "file", source = "file" }) {
  const blocker = poolBlocker({ analysis: result }, poolOptions());
  if (blocker) {
    toast(blocker, { ms: 5000 });
    return false;
  }
  let at = pool.items.findIndex((x) => x.id === id);
  if (at < 0 && pool.retakeId) {
    at = pool.items.findIndex((x) => x.id === pool.retakeId);
    if (at >= 0) toast(`Replaced ${squareLabel(pool.retakeId)}`);
    if (pool.carry?.manualScaleFrom === pool.retakeId) pool.carry = null;
  }
  if (at < 0 && pool.saved && !pool.extend) startNextPool();
  const item = { id, name, base, frameScale, scale, from, source, fingerprint: fingerprintOf(result), thumbnail_b64: makeThumbnailB64(base, 160), ...poolEntry(result) };
  if (at >= 0) pool.items[at] = item;
  else pool.items.push(item);
  pool.items.slice(0, -MAX_POOL_PHOTOS).forEach((x) => { if (x.id !== state.photoId) x.base = null; });
  Object.assign(pool, { waitingId: null, retakeId: null });
  $("#poolCard").open = true;
  updateCarry();
  changePool();
  announcePool();
  return true;
}

/** The saved pool is done. Notes typed for it do not belong to the next sample. */
function startNextPool() {
  if (pool.dirty) savePool({ isQuiet: true });
  if (!state.recordStash && $("#notesInput").value.trim() === pool.saved.notes) {
    $("#notesInput").value = "";
    fillSplit(null);
  }
  emptyPool();
  toast("The last pool is saved. Started a new one.", { ms: 4000 });
}

function emptyPool() {
  Object.assign(pool, { items: [], allowSaturated: false, saved: null, dirty: false, extend: false, carry: null, waitingId: null, retakeId: null });
}

/** Squares were added, removed, or counted again. */
function changePool() {
  flagDuplicates(pool.items, poolOptions());
  state.pool = pool.items;
  if (pool.saved) pool.dirty = true;
  storePool();
  showResult();
}

/** Show the active result after something other than the open photo changed. */
function showResult() {
  renderInspector();
  renderSaveButton();
  updateSeeding();
  renderGuidedProgress();
}

function removeFromPool(id) {
  const at = pool.items.findIndex((x) => x.id === id);
  if (at < 0) return;
  const [item] = pool.items.splice(at, 1);
  if (pool.carry?.manualScaleFrom === id) pool.carry = null;
  if (!pool.items.length) emptyPool();
  changePool();
  toast(`Removed ${item.name} from the pool`, {
    ms: 5000, action: "Undo",
    onAction: () => {
      if (pool.items.some((x) => x.id === id)) return;
      pool.items.splice(at, 0, item);
      changePool();
    },
  });
}

function clearPool() {
  if (!pool.items.length) return;
  const before = { ...pool };
  emptyPool();
  changePool();
  toast("Pool cleared", {
    ms: 5000, action: "Undo",
    onAction: () => {
      if (pool.items.length) return;
      const { on, ...kept } = before;
      Object.assign(pool, kept);
      changePool();
    },
  });
}

/** What the open square loses when another photo takes its place, except its count, which the pool keeps up to date. */
function keepSquareView() {
  const item = pool.items.find((x) => x.id === state.photoId);
  if (!item || state.mode !== "brightfield") return;
  const { undoStack, redoStack, manualGridOverride, saved, dirty } = state;
  Object.assign(item, { view: { undoStack, redoStack, manualGridOverride, saved, dirty }, name: $("#sampleNameInput").value.trim() || item.name });
}

/** Open a square of the pool with its cells, scale, and undo steps. Returns whether it is open. */
function openSquare(item) {
  if (item === openSquareItem() && !state.savedPool) return true;
  if (photosRunning || isOpen("#analyzingOverlay")) {
    toast("Still counting");
    return false;
  }
  if (!item.base || !item.analysis) {
    toast(`The photo of ${squareLabel(item.id)} is no longer in memory. Its count is still in the mean.`, { ms: 5000 });
    return false;
  }
  const meta = state.recordStash?.meta;
  releaseRecord();
  if (meta) fillMeta(meta); // the notes typed for this pool
  ++viewJob;
  keepSquareView();
  const { view, analysis } = item;
  const { calibration: cal, params } = analysis;
  Object.assign(state.params, item.scale);
  if (!cal.is_partial_grid && SQUARE_DEFAULTS[cal.grid_mode] && params.selected_squares) state.squares[cal.grid_mode] = [...params.selected_squares];
  showPhoto({ ...item, result: analysis, saved: view?.saved ?? null });
  if (view) {
    Object.assign(state, { undoStack: view.undoStack, redoStack: view.redoStack, manualGridOverride: view.manualGridOverride, dirty: view.dirty });
    updateUndoButtons();
    renderGridAlignControls();
    renderSaveButton();
  }
  return true;
}

/** The open photo changed. If it is a square of the pool, the square and the mean change with it. */
function syncOpenSquare({ recounted = false } = {}) {
  updateCarry();
  const item = openSquareItem();
  if (!item) return;
  const before = countKey(item.summary);
  if (recounted && item.analysis !== state.analysis) item.fingerprint = fingerprintOf(state.analysis);
  Object.assign(item, poolEntry(state.analysis), { scale: scaleSettings(state.params), frameScale: state.frameScale });
  if (recounted) flagDuplicates(pool.items, poolOptions());
  if (pool.saved && countKey(item.summary) !== before) pool.dirty = true;
  storePool();
}

const countKey = (s) => [s.included_live, s.included_dead, s.included_total, s.concentration_per_ml, s.concentration_ci95_high].join();

/** A scale measured on a square of the pool is good for the next ones, as long as the zoom stays the same. */
function updateCarry() {
  if (state.mode !== "brightfield" || state.recordStash || !state.analysis) return;
  const scale = scaleSettings(state.params), { manualScaleSource: source } = scale;
  if (source === "two_tap" || source === "grid_drag") {
    if (pool.on || openSquareItem()) pool.carry = { ...scale, manualScaleFrom: state.photoId };
  } else if (source !== "carried" && pool.carry?.manualScaleFrom === state.photoId) pool.carry = null;
}

/** Dilution, chamber, and depth belong to the sample, so all squares of the pool change with them. */
function recomputeSample() {
  if (state.mode === "brightfield" && !state.recordStash) {
    for (const item of pool.items) if (item.id !== state.photoId) resummarizeSquare(item, chamberSettings());
    if (pool.saved) pool.dirty = true;
    storePool();
  }
  if (state.analysis) recomputeCounts();
  else showResult();
}

function resummarizeSquare(item, chamber) {
  const { analysis } = item;
  if (analysis) {
    analysis.params = { ...analysis.params, ...chamber, ...(analysis.calibration.chamber_lock && COUNTESS_CHAMBER) };
    analysis.summary = summarizeCounts(analysis.cells, analysis.calibration, analysis.params, analysis.image_width, analysis.image_height);
    Object.assign(item, poolEntry(analysis));
    return;
  }
  // The cells are gone after a page reload, but a concentration only scales with dilution and depth.
  const s = item.summary, depth = chamberDepth(chamber.chamber_type, chamber.custom_depth_mm) ?? 0.1;
  const k = (chamber.dilution_factor / s.dilution_factor) * ((s.chamber_depth_mm || 0.1) / depth);
  for (const key of ["concentration_per_ml", "concentration_ci95_low", "concentration_ci95_high"]) if (Number.isFinite(s[key])) s[key] *= k;
  Object.assign(s, chamber, { chamber_depth_mm: depth });
  item.params.custom_depth_mm = chamber.custom_depth_mm;
}

function renderPool() {
  $("#poolToggle").checked = $("#cameraPoolToggle").checked = pool.on;
  const { items } = pool, n = items.length;
  const p = poolReplicateRecords(items, poolOptions());
  const byItem = new Map((p?.replicates || []).map((r, i) => [r.record_index, { ...r, number: i + 1 }]));
  squareNumbers = new Map([...byItem].map(([index, { number }]) => [items[index].id, number]));
  const warnings = p?.warnings || [];
  $("#poolCount").textContent = n;
  $("#poolCount").classList.toggle("warn", !!warnings.length);
  $("#poolBody").classList.toggle("hidden", !n);
  $("#clearPoolBtn").classList.toggle("hidden", !n);
  const isUsable = p?.summary.replicate_count >= 2;
  $("#savePoolBtn").classList.toggle("hidden", !isUsable);
  $("#savePoolBtn").textContent = !pool.saved ? "Save pooled" : pool.dirty ? "Update pooled" : "Saved";
  $("#savePoolBtn").disabled = !!pool.saved && !pool.dirty;

  const s = state.savedPool ? null : state.analysis?.summary;
  const blocker = s ? poolBlocker({ analysis: state.analysis }, poolOptions()) : "";
  const isIn = !!openSquareItem();
  const add = $("#addPoolBtn");
  add.textContent = isIn ? "In pool" : "Add to pool";
  add.title = blocker;
  add.disabled = !s || !!s.fluorescence || !!blocker || isIn;
  $("#poolAnywayBtn").classList.toggle("hidden", blocker !== SATURATED_POOL_BLOCKER || isIn);

  const isActive = !state.savedPool && (isIn || !state.analysis) && !state.recordStash;
  $("#poolStrip").classList.toggle("hidden", !n);
  $("#poolStrip").classList.toggle("is-aside", !isActive);
  $("#poolStripLabel").textContent = isActive ? "Squares" : "Pool, not in this count";
  $("#poolChips").innerHTML = items.map((item, i) => poolChip(item, byItem.get(i))).join("");
  if (!p) return;
  $("#poolMean").textContent = `${formatSci(p.summary.concentration_per_ml)} /mL`;
  $("#poolCV").textContent = percentOr(p.summary.between_photo_cv_percent);
  $("#poolViab").textContent = percentOr(viabilityOf(p.summary, p.quality), "N/A");
  $("#poolWarnings").innerHTML = warnings.map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("");
}

/** A square of the pool: tap it to open its photo, or × to remove it. `rep` is missing when it cannot be used. */
function poolChip(item, rep) {
  const isCurrent = item === openSquareItem() && !state.savedPool;
  const why = !rep ? poolBlocker(item, poolOptions()) : rep.is_duplicate ? "Repeats another photo, not counted" : rep.is_outlier ? "Differs from the rest" : "";
  const label = rep ? `#${rep.number} · ${rep.total}${rep.is_duplicate ? " repeat" : ""}` : `! · ${item.summary.included_total}`;
  const name = escapeHtml(`${item.name}${why && `. ${why}`}`);
  return `<span class="pool-chip mono ${!rep || rep.is_outlier || rep.is_duplicate ? "outlier" : ""} ${isCurrent ? "is-open" : ""}">
    <button class="pool-chip-open" data-pool-open="${item.id}" type="button" title="${name}" aria-label="Open ${name}" aria-pressed="${isCurrent}">${label}</button>
    <button class="pool-chip-remove" data-pool-remove="${item.id}" type="button" aria-label="Remove ${name}">×</button>
  </span>`;
}

const percentOr = (v, none = "--") => (v === null || v === undefined ? none : `${v.toFixed(1)}%`);

const replicateChips = (reps) =>
  reps.map((r, i) => `<span class="pool-chip static mono ${r.is_outlier || r.is_duplicate ? "outlier" : ""}" title="${escapeHtml(r.name)}">#${i + 1} · ${r.total}${r.is_duplicate ? " repeat" : ""}</span>`).join("");

/** Save the mean of some photos as one record. `meta` with the id of an earlier save replaces that one. */
async function savePooled(records, meta, options) {
  const p = poolReplicateRecords(records, options);
  const used = p.replicates.filter((r) => !r.is_duplicate).map((r) => records[r.record_index]);
  const { summary, quality, replicates, calibration, params } = asPooledResult(p, used);
  const name = pooledName(used);
  stampSplit({ summary }, meta.split_ratio);
  const { id, created_at } = await saveSampleRecord({
    ...meta,
    name,
    notes: [meta.notes, replicateNotes(replicates)].filter(Boolean).join("\n"),
    is_pooled: true,
    replicates,
    thumbnail_b64: used[0].thumbnail_b64,
    analysis: { image_width: 0, image_height: 0, cells: [], calibration, quality, summary, params },
  });
  refreshHistoryCount();
  return { id, created_at, name };
}

let poolSaving = false;

/** Save the open pool, or replace its record. It stays open, so its volumes can still be read. */
async function savePool({ isQuiet = false } = {}) {
  if (poolSaving || (!isQuiet && !pooledResult())) return false;
  poolSaving = true;
  const { items, saved } = pool;
  const meta = sessionMeta();
  const notes = saved && isQuiet ? saved.notes : meta.notes;
  try {
    const { id, created_at, name } = await savePooled(items, { ...saved, ...meta, notes }, poolOptions());
    if (pool.items === items) {
      Object.assign(pool, { saved: { id, created_at, notes }, dirty: false, extend: false });
      storePool();
      showResult();
    }
    toast(saved ? `Updated ${name}` : `Saved ${name}`);
    return true;
  } catch (err) {
    toast(`Save error: ${err.message}`);
    return false;
  } finally {
    poolSaving = false;
  }
}

function setPooling(on) {
  pool.on = on;
  if (on) $("#poolCard").open = true;
  storePool();
  renderPool();
  renderCameraControls();
}

function bindPoolEvents() {
  ["#poolToggle", "#cameraPoolToggle"].forEach((id) => $(id).addEventListener("change", (e) => setPooling(e.target.checked)));
  $("#addPoolBtn").addEventListener("click", () => putInPool(openPhoto()));
  $("#poolAnywayBtn").addEventListener("click", () => {
    pool.allowSaturated = true;
    putInPool(openPhoto());
  });
  $("#poolChips").addEventListener("click", (e) => {
    const { poolOpen, poolRemove } = e.target.closest("button")?.dataset ?? {};
    if (poolRemove) removeFromPool(poolRemove);
    else if (poolOpen) openSquare(pool.items.find((x) => x.id === poolOpen));
  });
  $("#clearPoolBtn").addEventListener("click", clearPool);
  $("#savePoolBtn").addEventListener("click", () => savePool());
  $$("[data-squares]").forEach((b) => b.addEventListener("click", () => setSquares(quickSquares(b))));
}

/* ---------- Guided Count of Four Squares ---------- */

/** One switch for a whole count: photos are pooled, and the camera stays open between them. */
const isGuided = () => pool.on && batch.keepOpen;

function setGuided(on) {
  batch.keepOpen = on;
  storeBatch();
  setPooling(on);
  renderBatch();
}

/** How far the count is, in squares and cells. A saved pool is done, so the next count starts from nothing. */
function guidedProgress() {
  const items = pool.saved && !pool.extend ? [] : pool.items.filter((item) => !poolBlocker(item, poolOptions()));
  return computeGuidedProgress(items.map(({ summary: s, isDuplicate }) => ({
    isDuplicate, included_total: s.included_total,
    // Small squares are part of one 1 mm square. Only a full grid shows several of those.
    squares_counted: s.grid_mode === "full_grid_3mm" && !s.is_partial_grid ? s.squares_counted : 1,
  })));
}

function renderGuidedProgress() {
  const on = isGuided();
  const { prompt, isReady, duplicateEntries, uniqueSquares } = guidedProgress();
  const text = pool.saved && !pool.extend ? "Saved. The next photo starts a new pool." : `${pretty(prompt)}${duplicateEntries ? ` · ${duplicateEntries} repeat not counted` : ""}`;
  $("#guidedBtn").classList.toggle("active", on);
  $("#guidedBtn").setAttribute("aria-pressed", String(on));
  $("#guidedProgress").textContent = pool.on ? text : "Pools four squares into one count";
  $("#guidedProgress").classList.toggle("is-ready", pool.on && isReady);
  $("#guidedRestartBtn").classList.toggle("hidden", !pool.on || !uniqueSquares);
  $("#poolProgress").classList.toggle("hidden", !pool.on);
  $("#poolProgress").textContent = text;
}

/* ---------- History ---------- */

const history = { items: [], selected: new Set(), poolOpen: false, allowSaturated: false, poolToken: 0, fingerprints: new Map() };
const pendingDeletes = new Map(); // id -> commits the delete; still in the database until the Undo toast is gone
const UNDO_MS = 5000;
let historyTrigger = null;

function bindHistoryEvents() {
  $("#historySearchInput").addEventListener("input", renderHistory);
  $("#selectAllHistory").addEventListener("change", (e) => {
    for (const r of visibleHistory()) history.selected[e.target.checked ? "add" : "delete"](r.id);
    renderHistory();
  });
  $("#exportHistoryBtn").addEventListener("click", () => {
    const records = (selectedHistory().length ? selectedHistory() : visibleHistory()).slice().reverse();
    if (!records.length) return;
    // The byte order mark makes Excel read names such as "Ångström" correctly.
    const csv = "\uFEFF" + buildBulkHistoryCSV(records);
    triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `cytocount_history_${new Date().toISOString().slice(0, 10)}.csv`);
    toast(`Exported ${records.length} ${records.length === 1 ? "count" : "counts"}`);
  });
  $("#shareHistoryBtn").addEventListener("click", async () => {
    if (shareInFlight) return;
    const records = (selectedHistory().length ? selectedHistory() : visibleHistory()).slice().reverse();
    if (!records.length) return;
    const date = new Date().toISOString().slice(0, 10);
    const csv = "\uFEFF" + buildBulkHistoryCSV(records);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const text = buildHistoryShareText(records);
    const n = records.length;
    shareInFlight = true;
    try {
      const res = await shareOrDownloadFile(blob, `cytocount_history_${date}.csv`, {
        title: `CytoCount History (${n} ${n === 1 ? "count" : "counts"})`,
        text,
      });
      if (res.method === "share") toast(`Shared ${n} ${n === 1 ? "count" : "counts"}`);
      else if (res.method !== "cancelled") toast(`Native share unavailable here; downloaded ${n} ${n === 1 ? "count" : "counts"}`);
    } catch (err) {
      toast(`Share failed: ${err?.message || "unknown error"}`);
    } finally {
      shareInFlight = false;
    }
  });
  $("#poolSelectedBtn").addEventListener("click", () => {
    history.poolOpen = !history.poolOpen;
    renderHistoryPool();
  });
  $("#growthSeriesSelect").addEventListener("change", () => {
    history.growthPrefix = $("#growthSeriesSelect").value;
    renderHistoryGrowth(visibleHistory());
  });
}

const visibleHistory = () => filterSampleRecords(history.items, $("#historySearchInput").value);
const selectedHistory = () => history.items.filter((r) => history.selected.has(r.id));

function openHistory() {
  historyTrigger = document.activeElement;
  $("#historyBackdrop").classList.remove("hidden");
  $("#historyDrawer").classList.remove("hidden");
  $("#closeHistoryBtn").focus();
  history.selected.clear();
  history.poolOpen = false;
  loadHistory();
}

function closeHistory() {
  if (!isOpen("#historyDrawer")) return;
  $("#historyBackdrop").classList.add("hidden");
  $("#historyDrawer").classList.add("hidden");
  returnFocus(historyTrigger, "#historyBtn");
  historyTrigger = null;
}

/** Focus the control that opened a dialog, or its usual button when that one is gone. */
function returnFocus(trigger, fallback) {
  (trigger?.isConnected && trigger !== document.body ? trigger : $(fallback))?.focus();
}

/** Hide a record now and delete it when the Undo toast expires. */
function deleteWithUndo(item) {
  if (pendingDeletes.has(item.id)) return;
  // The open photo can be saved again, and must not update a record that is about to go.
  const linked = [state, ...Object.values(parkedSessions)].filter((s) => s?.saved?.id === item.id).map((s) => [s, s.saved, s.photoId]);
  for (const [s] of linked) s.saved = null;
  const poolSaved = pool.saved?.id === item.id ? pool.saved : null;
  if (poolSaved) pool.saved = null;
  renderSaveButton();
  renderPool();

  const commit = async () => {
    clearTimeout(timer);
    if (!pendingDeletes.has(item.id)) return;
    try {
      await deleteSampleRecord(item.id);
    } catch (err) {
      toast(`Could not delete ${item.name}: ${err?.message || "database error"}`);
    }
    pendingDeletes.delete(item.id);
    refreshHistoryCount();
    if (isOpen("#historyDrawer")) loadHistory();
  };
  const timer = setTimeout(commit, UNDO_MS);
  pendingDeletes.set(item.id, commit);
  history.selected.delete(item.id);
  history.items = history.items.filter((r) => r.id !== item.id);
  $("#historyCount").textContent = history.items.length;
  renderHistory();
  toast("Deleted", {
    ms: UNDO_MS,
    action: "Undo",
    onAction: () => {
      clearTimeout(timer);
      if (!pendingDeletes.delete(item.id)) return;
      for (const [s, saved, photoId] of linked) if (!s.saved && s.photoId === photoId) s.saved = saved;
      if (poolSaved && !pool.saved && pool.items.length) pool.saved = poolSaved;
      renderSaveButton();
      renderPool();
      loadHistory();
    },
  });
}

async function loadHistory() {
  try {
    history.items = (await listSampleRecords()).filter((r) => !pendingDeletes.has(r.id));
  } catch (err) {
    toast(`Could not read History: ${err.message}`);
    return;
  }
  history.fingerprints.clear(); // a record may have been updated since
  const ids = new Set(history.items.map((r) => r.id));
  for (const id of history.selected) if (!ids.has(id)) history.selected.delete(id);
  $("#historyCount").textContent = history.items.length;
  renderHistory();
}

function renderHistory() {
  const items = visibleHistory();
  const list = $("#historyList");
  list.innerHTML = "";
  if (!items.length) {
    list.innerHTML = `<div class="muted" style="text-align:center;padding:28px;">${history.items.length ? "No matches." : "No saved counts yet."}</div>`;
  }
  items.forEach((item) => list.appendChild(historyRow(item)));
  renderHistorySelection();
  renderHistoryGrowth(items);
}

function renderHistoryGrowth(items) {
  const analytics = computeGrowthAnalytics(items);
  const sel = $("#growthSeriesSelect");
  const seriesRow = $("#growthSeriesRow");
  const theme = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";

  if (!analytics.series.length) {
    $("#growthMeta").textContent = "No data";
    $("#growthMedianTd").textContent = "--";
    $("#growthMeanViab").textContent = "--";
    $("#growthSpan").textContent = "--";
    seriesRow.classList.add("hidden");
    $("#growthSvgWrap").innerHTML = renderGrowthSparklineSVG([], { width: 336, height: 120, theme });
    return;
  }

  let activeSeries = analytics.series.find((s) => s.prefix === history.growthPrefix)
    || analytics.series.find((s) => s.count >= 2)
    || analytics.series[0];
  history.growthPrefix = activeSeries.prefix;

  seriesRow.classList.toggle("hidden", analytics.series.length < 2);
  sel.innerHTML = analytics.series
    .map((s) => `<option value="${escapeHtml(s.prefix)}"${s.prefix === activeSeries.prefix ? " selected" : ""}>${escapeHtml(s.prefix)} (${s.count})</option>`)
    .join("");

  const td = activeSeries.median_td_hours;
  const viab = activeSeries.mean_viability_percent;
  const span = activeSeries.total_span_hours;
  const spanLabel = span >= 96 ? `${(span / 24).toFixed(1)} d` : `${span.toFixed(1)} h`;

  $("#growthMeta").textContent = td !== null ? `Td ${td.toFixed(1)} h` : `${activeSeries.count} pts`;
  $("#growthMedianTd").textContent = td !== null ? `${td.toFixed(1)} h`
    : activeSeries.count < 2 ? "Need 2+ timepoints" : activeSeries.needs_split_ratio ? "Enter split ratio" : "No net growth";
  $("#growthMedianTd").title = (activeSeries.notes || []).join(". ");
  $("#growthMeanViab").textContent = viab !== null ? `${viab.toFixed(1)}%` : "--";
  $("#growthSpan").textContent = `${activeSeries.count} pts · ${spanLabel}`;
  $("#growthSvgWrap").innerHTML = renderGrowthSparklineSVG(activeSeries, { width: 336, height: 136, theme });
}

function safeDataImageUrl(val) {
  return typeof val === "string" && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(val) ? val : "";
}

function historyRow(item) {
  const row = document.createElement("div");
  row.className = `history-item ${item.is_pooled ? "is-pooled" : ""}`;
  const dt = item.created_at ? new Date(item.created_at).toLocaleString() : "No date";
  const s = item.analysis.summary;
  const pooledLine = item.is_pooled ? `<div class="history-stats">Pooled ${s.replicate_count} photos · CV ${percentOr(s.between_photo_cv_percent)}</div>` : "";
  const safeThumb = safeDataImageUrl(item.thumbnail_b64);
  row.innerHTML = `
    <label class="history-check-hit"><input class="history-check" type="checkbox" ${history.selected.has(item.id) ? "checked" : ""} aria-label="Select ${escapeHtml(item.name)}" /></label>
    ${safeThumb ? `<img class="history-thumb" src="${escapeHtml(safeThumb)}" alt="" />` : `<div class="history-thumb"></div>`}
    <div class="history-meta">
      <div class="history-name">${escapeHtml(item.name)}</div>
      <div class="history-stats mono">${historyStats(item)}</div>
      ${pooledLine}
      <div class="history-stats">${dt}${item.project ? ` · ${escapeHtml(item.project)}` : ""}</div>
    </div>
    <button class="icon-btn" title="Delete" aria-label="Delete ${escapeHtml(item.name)}">✕</button>
  `;
  row.querySelector(".history-check-hit").addEventListener("click", (e) => e.stopPropagation());
  row.querySelector(".history-check").addEventListener("change", (e) => {
    history.selected[e.target.checked ? "add" : "delete"](item.id);
    renderHistorySelection();
  });
  row.querySelector(".icon-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    deleteWithUndo(item);
  });
  row.addEventListener("click", () => (item.is_pooled ? openPooledRecord : openHistoryRecord)(item.id));
  return row;
}

function renderHistorySelection() {
  const visible = visibleHistory();
  const n = history.selected.size;
  const on = visible.filter((r) => history.selected.has(r.id)).length;
  const all = $("#selectAllHistory");
  all.checked = on > 0 && on === visible.length;
  all.indeterminate = on > 0 && on < visible.length;
  all.disabled = !visible.length;
  $("#selectAllLabel").textContent = n ? `${n} selected` : "Select all";
  const noneToExport = !n && !visible.length;
  $("#exportHistoryBtn").disabled = noneToExport;
  const shareHistBtn = $("#shareHistoryBtn");
  if (shareHistBtn) shareHistBtn.disabled = noneToExport;
  $("#poolSelectedBtn").classList.toggle("hidden", n < 2);
  if (n < 2) history.poolOpen = false;
  renderHistoryPool();
}

/** The same cells saved twice would look like two perfect replicates. The list has no cells, so the records are read again. */
async function findHistoryRepeats(records) {
  const token = history.poolToken;
  const { fingerprints } = history;
  const missing = records.filter(({ id }) => !fingerprints.has(id));
  if (!missing.length) return;
  try {
    for (const { id } of missing) {
      const record = await getSampleRecord(id);
      if (token !== history.poolToken) return;
      fingerprints.set(id, record && fingerprintOf(record.analysis));
    }
  } catch (err) {
    toast(`Could not check for repeated photos: ${err?.message || "database error"}`);
    return;
  }
  renderHistoryPool();
}

function renderHistoryPool() {
  const box = $("#historyPool");
  history.poolToken++;
  box.classList.toggle("hidden", !history.poolOpen);
  if (!history.poolOpen) {
    history.allowSaturated = false;
    return;
  }
  const options = { allowSaturatedOverride: !!history.allowSaturated };
  // Oldest first, so #1 is the first photo.
  const records = flagDuplicates(selectedHistory().reverse().map((r) => ({ ...r, fingerprint: history.fingerprints.get(r.id) })), options);
  const blocked = records.find((r) => poolBlocker(r, options));
  if (blocked) {
    const reason = poolBlocker(blocked, options);
    box.innerHTML = `<div class="muted">${escapeHtml(blocked.name)}: ${escapeHtml(reason)}${reason.endsWith(".") ? "" : "."}</div>
      ${reason === SATURATED_POOL_BLOCKER ? `<div class="action-row"><button class="btn btn-secondary">Pool anyway</button></div>` : ""}`;
    box.querySelector("button")?.addEventListener("click", () => {
      history.allowSaturated = true;
      renderHistoryPool();
    });
    return;
  }
  const p = poolReplicateRecords(records, options);
  const { summary: s, warnings } = p;
  const name = pooledName(records.filter((r) => !r.isDuplicate));
  const viability = percentOr(viabilityOf(s, p.quality), "N/A");
  box.innerHTML = `
    <div class="pool-banner-name">${escapeHtml(name)}</div>
    <div class="kv-list">
      <div class="kv-row"><span>Mean ± SD</span><span class="mono">${formatMeanSd(s)} /mL</span></div>
      <div class="kv-row"><span>Between-photo CV</span><span class="mono">${percentOr(s.between_photo_cv_percent)}</span></div>
      <div class="kv-row"><span>Pooled viability</span><span class="mono">${viability}</span></div>
    </div>
    <div class="warnings-list">${warnings.map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("")}</div>
    <div class="action-row"><button class="btn btn-primary">Save pooled</button><button class="btn btn-secondary">Copy</button></div>`;
  findHistoryRepeats(records);
  const [save, copy] = box.querySelectorAll("button");
  save.addEventListener("click", async () => {
    save.disabled = true;
    const shared = (key) => (records.every((r) => r[key] === records[0][key]) ? records[0][key] : "");
    const splitOf = (r) => r.split_ratio ?? r.analysis.summary.split_ratio ?? null;
    const split_ratio = records.every((r) => splitOf(r) === splitOf(records[0])) ? splitOf(records[0]) : null;
    try {
      await savePooled(records, { project: shared("project"), operator: shared("operator"), notes: "", split_ratio }, options);
      toast(`Saved ${name}`);
      history.selected.clear();
      history.poolOpen = false;
      loadHistory();
    } catch (err) {
      save.disabled = false;
      toast(`Save error: ${err.message}`);
    }
  });
  copy.addEventListener("click", async () => {
    const doubt = doubtOf({ ...p, params: {} });
    const text = `${name}: ${formatMeanSd(s)} ${s.viability_applicable === false ? "nuclei" : "cells"}/mL${doubt && ` (${doubt})`} (mean ± SD, ${s.replicate_count} photos), CV ${percentOr(s.between_photo_cv_percent)}, viability ${viability}`;
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied");
    } catch {
      toast("Copy is blocked in this browser");
    }
  });
}

/** Open a saved mean. It has no photo, but its volumes, exports, and squares are those of the record. */
async function openPooledRecord(id) {
  const token = ++openRecordToken, startedView = viewJob;
  let item;
  try {
    item = await getSampleRecord(id);
  } catch (err) {
    toast(`Could not open this record: ${err?.message || "database error"}`, { ms: 5000 });
    return;
  }
  if (token !== openRecordToken || viewJob !== startedView) return;
  if (!item) {
    toast("This record is missing or incomplete");
    loadHistory();
    return;
  }
  setMode("brightfield");
  ++viewJob;
  showAnalyzing(false);
  keepSquareView();
  stashSession();
  const { summary, quality, calibration, params } = item.analysis;
  recountDue = null;
  Object.assign(state, {
    analysis: null, baseCanvas: null, thumbnailB64: null, imageB64: null, debugCanvases: {}, undoStack: [], redoStack: [],
    photoId: item.id, photoFrom: "file", saved: null, dirty: false, frameScale: null, manualGridOverride: null, partialSquares: null, countess: null,
  });
  // Records from before pools kept their quality have none, and count as not assessed.
  state.savedPool = {
    id: item.id, name: item.name, created_at: item.created_at, thumbnail_b64: item.thumbnail_b64, notes: item.notes,
    isPooled: true, summary, quality: quality || {}, replicates: item.replicates || [],
    calibration: calibration || { px_per_micron: null, grid_mode: summary.grid_mode, scale_estimated: false, known_scale: true },
    params: { cell_profile: "cell_line", ...params }, cells: [], image_width: 0, image_height: 0, timings_ms: {},
  };
  const own = (key) => (summary[key] === "mixed" || summary[key] === undefined ? state.params[key] : summary[key]);
  Object.assign(state.params, NO_MANUAL_SCALE, { dilution_factor: own("dilution_factor"), chamber_type: own("chamber_type"), custom_depth_mm: own("custom_depth_mm") });
  $("#sampleNameInput").value = item.name;
  fillMeta({ ...item, split_ratio: item.split_ratio ?? summary.split_ratio });
  hideWhy();
  endDrag();
  updateUndoButtons();
  syncParamsUI();
  showSession();
  closeHistory();
  toast(`Loaded ${item.name}`);
}

/** In place of a photo: which squares the saved mean came from. */
function renderPooledStage() {
  const p = state.savedPool;
  $("#pooledStage").classList.toggle("hidden", !p);
  if (!p) return;
  const date = p.created_at ? ` · ${new Date(p.created_at).toLocaleString()}` : "";
  const safeThumb = safeDataImageUrl(p.thumbnail_b64);
  $("#pooledStage").innerHTML = `
    <div class="empty-card pooled-card">
      ${safeThumb ? `<img class="pooled-thumb" src="${escapeHtml(safeThumb)}" alt="" />` : ""}
      <h1>${escapeHtml(p.name)}</h1>
      <p>Saved mean of ${p.summary.replicate_count} squares${date}</p>
      <div class="pool-chips">${replicateChips(p.replicates)}</div>
      ${p.notes ? `<p class="hint-text">${escapeHtml(p.notes)}</p>` : ""}
    </div>`;
}

/** A saved mean has no cells, so its settings are part of the record. Returns whether a change was refused. */
function refuseForSavedMean() {
  if (!state.savedPool) return false;
  toast("This saved mean keeps the settings it was counted with. Open a photo to change them.", { ms: 5000 });
  syncParamsUI();
  renderInspector();
  return true;
}

let openRecordToken = 0; // the last record clicked wins, whichever loads first

const loadImage = (src) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error("its image is unreadable"));
  img.src = src;
});

async function openHistoryRecord(id) {
  const token = ++openRecordToken;
  const startedView = viewJob, startedFl = flJob;
  // A newer record, photo, or sample has taken the view.
  const stale = () => token !== openRecordToken || viewJob !== startedView || flJob !== startedFl;
  let item, c;
  try {
    item = await getSampleRecord(id);
    if (stale()) return;
    if (!item) {
      toast("This record is missing or incomplete");
      loadHistory();
      return;
    }
    const { image_width, image_height, orig_width, calibration } = item.analysis;
    c = document.createElement("canvas");
    c.width = image_width;
    c.height = image_height;
    c.origWidth = orig_width || image_width;
    c.countess3 = !!calibration.chamber_lock;
    if (item.image_b64) {
      const img = await loadImage(item.image_b64);
      if (stale()) return;
      readable2d(c).drawImage(img, 0, 0, c.width, c.height);
    }
  } catch (err) {
    if (!stale()) toast(`Could not open ${item?.name || "this record"}: ${err?.message || "database error"}`, { ms: 5000 });
    return;
  }

  // Nothing in view changes before this point, so a failed load leaves the open photo and its fields alone.
  const saved = item.analysis;
  const isFl = !!saved.summary.fluorescence;
  setMode(isFl ? "fluorescence" : "brightfield");
  ++viewJob;
  showAnalyzing(false);
  if (isFl) {
    beginFluorescenceJob();
    flQueueId++; // files still waiting belong to the sample being left
    restoreGatesBeforeDemo();
  }
  stashSession();
  if (isFl) {
    state.fl = newFluorescence();
    state.fl.savedView = true;
    adoptSpillover(saved);
  }
  fillMeta({ ...item, split_ratio: item.split_ratio ?? saved.summary.split_ratio });
  // Brightfield counts at a known frame scale have a free field the user never chose in Settings.
  const known = !isFl && (saved.calibration.known_scale || (saved.calibration.grid_mode === "free_fov" && saved.params.grid_mode !== "free_fov"));
  const { params: own, countess } = state.recordStash;
  const { chamber_type, dilution_factor, custom_depth_mm = null } = { ...own, ...countess };
  showPhoto({ id: item.id, base: c, result: saved, frameScale: known ? saved.calibration.px_per_micron : null, name: item.name, saved: null, adopt: true });
  if (isFl) showSession();
  else {
    // Leaving the preset on a Countess record goes back to the session's own chamber.
    if (isCountess(state.params) && chamber_type !== "countess_3") state.countess = { chamber_type, dilution_factor, custom_depth_mm };
    renderFov();
  }
  closeHistory();
  toast(`Loaded ${item.name}`);
}

const fileName = (name) => name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+$/, "") || "sample";
let shareInFlight = false;

async function triggerExport(kind) {
  if (kind === "copy") {
    copySummaryRow();
    return;
  }
  const isShareKind = kind === "share-csv" || kind === "share-pdf";
  if (isShareKind && shareInFlight) return;
  const active = activeResult();
  // Cells and the marked photo exist for one photo at a time. Everything else is about the active result.
  const isOfPhoto = kind === "detections" || kind === "png";
  const result = isOfPhoto ? state.analysis : active;
  if (!result) {
    if (active) toast("This mean has no photo of its own. Open one of its squares first.", { ms: 5000 });
    return;
  }
  const isPooled = !!result.isPooled;
  const baseCanvas = isPooled ? null : state.baseCanvas;
  const sampleName = (isOfPhoto ? $("#sampleNameInput").value.trim() : activeName(result)) || "sample";
  const stem = fileName(sampleName);
  const saved = isPooled ? state.savedPool ?? pool.saved : state.saved;
  // The report keeps the name as typed. Only the file name is limited to safe characters.
  const meta = { ...recordMeta(), sampleName, created_at: saved?.created_at || result.created_at || null, spillover: result.params.spillover };
  if (isPooled && !state.savedPool) meta.notes = [meta.notes, replicateNotes(result.replicates)].filter(Boolean).join("\n");
  const doubt = doubtOf(result), note = doubt && ` (${DOUBT_NOTES[doubt]})`;
  if (isShareKind) shareInFlight = true;
  try {
    if (kind === "summary") {
      const csv = "\uFEFF" + buildSummaryCSV(result, meta);
      triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${stem}_summary.csv`);
    } else if (kind === "detections") {
      const csv = buildDetectionsCSV(result);
      triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${stem}_cells.csv`);
    } else if (kind === "png" && baseCanvas) {
      const ann = renderAnnotatedCanvas(baseCanvas, result);
      ann.toBlob((blob) => { if (blob) triggerDownload(blob, `${stem}_annotated.png`); }, "image/png");
    } else if (kind === "pdf") {
      const blob = await buildPDFBlob(baseCanvas, result, meta);
      triggerDownload(blob, `${stem}_report.pdf`);
    } else if (kind === "share-csv") {
      const csv = "\uFEFF" + buildSummaryCSV(result, meta);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const text = buildShareSummaryText(result, meta);
      const res = await shareOrDownloadFile(blob, `${stem}_summary.csv`, { title: `CytoCount: ${sampleName}`, text });
      if (res.method === "share") toast(`Shared CSV${note}`);
      else if (res.method !== "cancelled") toast(`Native share unavailable here; downloaded CSV${doubt && ` (${doubt})`}`);
    } else if (kind === "share-pdf") {
      const blob = await buildPDFBlob(baseCanvas, result, meta);
      const text = buildShareSummaryText(result, meta);
      const res = await shareOrDownloadFile(blob, `${stem}_report.pdf`, { title: `CytoCount Report: ${sampleName}`, text });
      if (res.method === "share") toast(`Shared PDF report${note}`);
      else if (res.method !== "cancelled") toast(`Native share unavailable here; downloaded PDF report${doubt && ` (${doubt})`}`);
    } else if (kind === "email") {
      const { url } = buildEmailExport(result, meta);
      openMailto(url);
      toast(`Opened email draft${note}`);
    }
  } catch (err) {
    toast(`Export failed: ${err?.message || "unknown error"}`);
  } finally {
    if (isShareKind) shareInFlight = false;
  }
}

/* ---------- Camera Capture, Auto-Snap & Z-Sweep ---------- */

let autoSnapEnabled = false;
let autoSnapTimer = null;
let autoSnapMonitor = null;
let autoSnapBurst = []; // full-size frames of the burst in progress, matched 1-to-1 with monitor ticks
let autoSnapExpectBurst = false; // true once stabilizing starts so burst frames come from the exact same capture
const frameCanvases = new Map(); // one per size, because resizing a canvas on every tick is slow
let cameraTrigger = null;
let cameraOpening = false; // a second tap would open a second stream, which nothing ever stops
let zSweepActive = false;
let zSweepAborted = false;

async function openCamera() {
  unlockVoice();
  if (cameraOpening || isOpen("#cameraModal")) return;
  cameraTrigger = document.activeElement;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $("#nativeCameraInput").click();
    return;
  }
  cameraOpening = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    state.cameraStream = stream;
    $("#cameraVideo").srcObject = stream;
    setCameraStatus("");
    $("#cameraModal").classList.remove("hidden");
    renderCameraControls();
    if (autoSnapEnabled) startAutoSnap();
  } catch (err) {
    closeCamera(); // stops a stream that opened but could not be shown
    const why = err?.name === "NotAllowedError" ? "Camera access is blocked" : err?.name === "NotFoundError" ? "No camera found" : "The camera could not be opened";
    toast(`${why}. You can use a photo instead`, { ms: 12000, action: "Choose a photo", onAction: () => $("#fileInput").click() });
    // The browser only opens a picker shortly after a tap, so after a slow answer the button above is the way.
    if (navigator.userActivation?.isActive !== false) $("#nativeCameraInput").click();
  } finally {
    cameraOpening = false;
  }
}

function closeCamera() {
  zSweepAborted = true;
  zSweepActive = false;
  stopAutoSnap();
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  $("#cameraVideo").srcObject = null;
  $("#cameraModal").classList.add("hidden");
}

/** Closed by the user, not by a capture that is about to show its photo. */
function dismissCamera() {
  pool.retakeId = null; // no photo was taken to replace the square
  closeCamera();
  returnFocus(cameraTrigger, "#cameraBtn");
  cameraTrigger = null;
}

function setCameraStatus(msg) {
  $("#cameraStatus").textContent = msg;
  $("#cameraStatus").classList.toggle("hidden", !msg);
}

function setCameraFocusHud({ visible, pill = "", score = "", progress = 0, tone = "" }) {
  const hud = $("#cameraFocusHud");
  hud.classList.toggle("hidden", !visible);
  if (!visible) return;
  const pillEl = $("#cameraFocusPill");
  const fillEl = $("#cameraFocusFill");
  pillEl.textContent = pill;
  pillEl.className = `camera-focus-pill${tone ? ` status-${tone}` : ""}`;
  $("#cameraFocusScore").textContent = score;
  fillEl.style.width = `${Math.max(0, Math.min(100, progress))}%`;
  fillEl.className = `camera-focus-fill${tone ? ` status-${tone}` : ""}`;
}

function startAutoSnap() {
  stopAutoSnap();
  autoSnapBurst = [];
  autoSnapExpectBurst = false;
  autoSnapMonitor = createAutoSnapMonitor({
    minSharpness: 18,
    maxMotion: 0.018,
    stableFramesRequired: 4,
    burstCount: 3,
    cooldownMs: 1800,
  });
  setCameraFocusHud({ visible: true, pill: "Hold steady", score: "", progress: 0 });
  autoSnapTimer = setInterval(() => {
    try {
      autoSnapTick();
    } catch (err) {
      autoSnapEnabled = false; // it would fail again on every tick
      stopAutoSnap();
      renderCameraControls();
      setCameraStatus(`Auto-snap stopped: ${err?.message || "the camera frame could not be read"}. Use Capture instead.`);
    }
  }, 120);
}

function stopAutoSnap() {
  if (autoSnapTimer) {
    clearInterval(autoSnapTimer);
    autoSnapTimer = null;
  }
  autoSnapBurst = [];
  autoSnapExpectBurst = false;
  if (autoSnapMonitor) {
    autoSnapMonitor.reset();
    autoSnapMonitor = null;
  }
  if (!zSweepActive) setCameraFocusHud({ visible: false });
}

function captureSourceFrame(source, srcW, srcH, maxSide = WORK_SIDE) {
  if (!srcW || !srcH) return null;
  const sc = Math.min(1, maxSide / Math.max(srcW, srcH));
  const w = Math.max(3, Math.round(srcW * sc));
  const h = Math.max(3, Math.round(srcH * sc));
  let frameCanvas = frameCanvases.get(maxSide);
  if (!frameCanvas) frameCanvases.set(maxSide, (frameCanvas = document.createElement("canvas")));
  if (frameCanvas.width !== w || frameCanvas.height !== h) {
    frameCanvas.width = w;
    frameCanvas.height = h;
  }
  const g = frameCanvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(source, 0, 0, w, h);
  const { data } = g.getImageData(0, 0, w, h);
  return { rgba: data, width: w, height: h };
}

function captureVideoFrame(video, maxSide = WORK_SIDE) {
  return captureSourceFrame(video, video.videoWidth, video.videoHeight, maxSide);
}

const MONITOR_SIDE = 320;

/** The current video frame at counting size, on a canvas of its own. */
function grabFrame(video) {
  const { videoWidth: vw, videoHeight: vh } = video;
  const sc = Math.min(1, WORK_SIDE / Math.max(vw, vh));
  return scaleCanvas(video, Math.max(1, Math.round(vw * sc)), Math.max(1, Math.round(vh * sc)));
}

function autoSnapTick() {
  if (!autoSnapEnabled || !autoSnapMonitor || photosRunning || zSweepActive) return;
  if ($("#cameraModal").classList.contains("hidden")) {
    stopAutoSnap();
    return;
  }
  const video = $("#cameraVideo");
  if (!video.videoWidth || !video.videoHeight) return;

  // Once stabilizing begins, capture full-size first and downsample from that exact frame so
  // the sharpest burst score always corresponds to the exact full-resolution canvas we keep.
  const fullCanvas = autoSnapExpectBurst ? grabFrame(video) : null;
  const frame = fullCanvas
    ? captureSourceFrame(fullCanvas, fullCanvas.width, fullCanvas.height, MONITOR_SIDE)
    : captureVideoFrame(video, MONITOR_SIDE);
  if (!frame) return;

  const res = autoSnapMonitor.pushFrame(frame.rgba, frame.width, frame.height, performance.now());
  autoSnapExpectBurst = res.status === "stabilizing" || res.status === "bursting";

  if (res.status === "bursting" || res.status === "ready") {
    autoSnapBurst.push({ canvas: fullCanvas || grabFrame(video), sharpness: res.sharpness });
  } else {
    autoSnapBurst = [];
  }
  const tone =
    res.status === "ready" ? "ready"
    : res.status === "stabilizing" || res.status === "bursting" ? "locking"
    : res.status === "blurry" || res.status === "moving" ? "warn"
    : "";
  const pct = res.progress > 0 ? Math.round(res.progress * 100) : Math.min(45, Math.round((res.sharpness / 36) * 45));
  setCameraFocusHud({
    visible: true,
    pill: res.hint,
    score: `Sharp ${Math.round(res.sharpness)}`,
    progress: pct,
    tone,
  });

  if (res.status === "ready") {
    const bestEntry = autoSnapBurst.length
      ? autoSnapBurst.reduce((a, b) => (b.sharpness > a.sharpness ? b : a))
      : null;
    const bestCanvas = bestEntry?.canvas ||
      (res.bestFrame ? canvasFromRGBA(res.bestFrame.rgba, res.bestFrame.width, res.bestFrame.height) : grabFrame(video));
    autoSnapBurst = [];
    autoSnapExpectBurst = false;
    if (batch.keepOpen) setCameraStatus("Captured sharpest frame");
    else closeCamera();
    runPhotos([async () => ({ base: bestCanvas, name: captureName(), frameScale: null })], { from: "camera", keep: batch.keepOpen });
  }
}

async function runZSweep() {
  unlockVoice();
  const video = $("#cameraVideo");
  if (photosRunning || zSweepActive || !video.videoWidth) return;
  const resumeAutoSnap = autoSnapEnabled;
  if (autoSnapTimer) {
    clearInterval(autoSnapTimer);
    autoSnapTimer = null;
  }
  zSweepActive = true;
  zSweepAborted = false;
  renderCameraControls();

  const totalFrames = 6;
  const intervalMs = 265;
  const frames = [];

  try {
    for (let i = 1; i <= totalFrames; i++) {
      if (zSweepAborted || $("#cameraModal").classList.contains("hidden")) return;
      const msg = `Focus sweep ${i}/${totalFrames}`;
      setCameraStatus(msg);
      setCameraFocusHud({ visible: true, pill: msg, score: "Turn fine focus", progress: Math.round((i / totalFrames) * 100), tone: "locking" });
      const cap = captureVideoFrame(video, 1200);
      if (!cap) throw new Error("the camera stopped");
      frames.push({ rgba: new Uint8ClampedArray(cap.rgba), width: cap.width, height: cap.height });
      if (i < totalFrames) await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (zSweepAborted || frames.length < 2) return;

    setCameraStatus("Fusing focus stack…");
    setCameraFocusHud({ visible: true, pill: "Fusing focus stack…", score: `${frames.length} planes`, progress: 100, tone: "ready" });
    const fused = await runWorkerJob("fuse_focus_stack", { frames });
    if (zSweepAborted) return;
    const fusedCanvas = canvasFromRGBA(fused.rgba, fused.width, fused.height);
    zSweepActive = false;
    const doubt = fused.warning || (fused.fallback_single_frame ? "Camera moved during Z-sweep; kept sharpest single frame" : "");
    const sweepMsg = doubt || `Focus sweep fused (${fused.frame_count} planes)`;
    if (doubt) toast(doubt, { ms: 7000 }); // stays when the status line moves on to the count
    if (batch.keepOpen) {
      setCameraStatus(sweepMsg);
    } else {
      closeCamera();
    }
    runPhotos([async () => ({ base: fusedCanvas, name: `ZSweep_${captureName().slice(8)}`, frameScale: null })], { from: "camera", keep: batch.keepOpen });
  } catch (err) {
    setCameraStatus(`Z-Sweep failed: ${err.message}`);
  } finally {
    zSweepActive = false;
    if (resumeAutoSnap && autoSnapEnabled && isOpen("#cameraModal")) startAutoSnap();
    else setCameraFocusHud({ visible: false });
    renderCameraControls();
  }
}

function renderCameraControls() {
  $("#keepOpenToggle").checked = batch.keepOpen;
  $("#autoSnapToggle").checked = autoSnapEnabled;
  $("#cameraVoiceToggle").checked = voice.on;
  $("#cancelCameraBtn").textContent = batch.keepOpen ? "Done" : "Cancel";
  const ready = !photosRunning && !zSweepActive && !!$("#cameraVideo").videoWidth;
  $("#snapCameraBtn").disabled = !ready;
  $("#zSweepBtn").disabled = !ready;
  const next = $("#cameraNext");
  next.textContent = `Next: ${autoName()}`;
  next.classList.toggle("hidden", !autoName() || !(batch.on || batch.keepOpen || pool.on));
  renderGuidedProgress();
}

function snapCamera() {
  unlockVoice();
  const video = $("#cameraVideo");
  const c = document.createElement("canvas");
  if (photosRunning || zSweepActive || !video.videoWidth) return;
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  readable2d(c).drawImage(video, 0, 0);
  if (batch.keepOpen) setCameraStatus("Counting…");
  else closeCamera();
  // With the camera left open, the next capture replaces this one, so it has to be kept.
  runPhotos([async () => ({ base: c, name: captureName(), frameScale: null })], { from: "camera", keep: batch.keepOpen });
}

/* ---------- Voice Readout & Microscope Profiles (Bench Assist) ---------- */

const VOICE_KEY = "cytocount-voice";
const SCOPE_PROFILE_KEY = "cytocount-active-scope-profile";
const voice = { on: false };
const announcer = createSpeechAnnouncer({ enabled: false });

function initVoice() {
  voice.on = safeStorage("localStorage").getItem(VOICE_KEY) === "1";
  announcer.setEnabled(voice.on);
  $("#voiceReadoutToggle").checked = voice.on;
  $("#cameraVoiceToggle").checked = voice.on;
}

function setVoiceEnabled(on) {
  voice.on = Boolean(on);
  storeText("localStorage", VOICE_KEY, voice.on ? "1" : "0");
  announcer.setEnabled(voice.on);
  unlockVoice({ silent: false }); // says "Voice on"
  $("#voiceReadoutToggle").checked = voice.on;
  $("#cameraVoiceToggle").checked = voice.on;
}

/** iOS only speaks after a first call made directly inside a tap, so every tap that leads to a readout makes one. */
function unlockVoice({ silent = true } = {}) {
  if (voice.on) announcer.unlock?.({ silent });
}

/** Read out one count. Every doubt is settled first, so a problem is spoken in place of a number that is wrong. */
function announceAnalysis(sampleName, r) {
  if (!voice.on || !r) return;
  const { summary: s, calibration } = r;
  const verdict = resolveVerdict(r);
  if (s.fluorescence && verdict.code !== "CROWDING_SATURATED") {
    announcer.speak(formatSpokenSummary({ sampleName, summary: s, calibration }));
    return;
  }
  const { fluorescence, ...summary } = s;
  const eq = effectiveQuality(r), warning_codes = fluorescence ? verdict.warning_codes : eq.warning_codes;
  announcer.speak(formatSpokenSummary({
    sampleName, calibration, warning_codes,
    summary: { ...summary, warning_codes, viability_available: !verdict.withholdViability && viabilityFor(r) !== null },
    quality: { ...r.quality, qc_status: eq.status, warnings: eq.warnings, warning_codes },
    range_status: verdict.rangeStatus,
    focus_score: r.quality?.focus_score,
    qc_status: eq.status,
  }));
}

const announceActive = () => announceAnalysis(activeName() || "Sample", activeResult());

/** Read out the mean after a square was added. */
function announcePool() {
  if (!voice.on) return;
  const r = pooledResult();
  if (!r) {
    const last = pool.items[pool.items.length - 1];
    if (last?.analysis) announceAnalysis(last.name, last.analysis);
    return;
  }
  const { problems } = recipeDoubts(r);
  if (problems.length) {
    announceAnalysis(pooledName(pool.items), r); // says what is wrong instead of the mean
    return;
  }
  const { summary: s } = r, viability = viabilityFor(r);
  announcer.speak(formatSpokenSummary({
    poolSummary: {
      count: s.replicate_count,
      mean_concentration_per_ml: s.concentration_per_ml,
      total_cells: s.included_total,
      viability_percent: viability,
      viability_available: viability !== null,
      range_status: s.range_status,
    },
    range_status: s.range_status,
  }));
}

function initScopeProfiles() {
  state.scopeProfiles = loadMicroscopeProfiles(safeStorage("localStorage"));
  state.activeScopeProfileId = safeStorage("localStorage").getItem(SCOPE_PROFILE_KEY) || "";
  const active = state.scopeProfiles.find((p) => p.id === state.activeScopeProfileId);
  if (active) {
    setScopeParams(profileParams(active));
    syncParamsUI();
  } else {
    state.activeScopeProfileId = "";
  }
  renderScopeProfiles();
}

/**
 * Trypan blue cutoffs of a saved profile, or the defaults without one. A profile may only relax them: one taken
 * from a dark dead cell would otherwise call the pale dead cells of later slides live.
 * cv-core.js already performs per-channel local flat-field white balance, so profiles apply
 * only blue_lab_b_threshold and blue_excess_threshold.
 */
function profileParams(profile) {
  const { blue_lab_b_threshold, blue_excess_threshold } = defaultParams();
  return {
    blue_lab_b_threshold: Number.isFinite(profile?.blue_lab_b_threshold) ? Math.max(profile.blue_lab_b_threshold, blue_lab_b_threshold) : blue_lab_b_threshold,
    blue_excess_threshold: Number.isFinite(profile?.blue_excess_threshold) ? Math.min(profile.blue_excess_threshold, blue_excess_threshold) : blue_excess_threshold,
  };
}

function renderScopeProfiles() {
  const sel = $("#scopeProfileSelect");
  if (!sel) return;
  sel.innerHTML = `<option value="">Default</option>` + state.scopeProfiles
    .map((p) => `<option value="${escapeHtml(p.id)}"${p.id === state.activeScopeProfileId ? " selected" : ""}>${escapeHtml(p.name)} (b* ${profileParams(p).blue_lab_b_threshold})</option>`)
    .join("");
  $("#deleteScopeProfileBtn").disabled = !state.activeScopeProfileId;
  const canCal = state.mode === "brightfield" && !!state.baseCanvas && !!state.analysis && !state.analysis.summary.fluorescence;
  const calBtn = $("#calibrateDeadCellBtn");
  calBtn.disabled = !canCal;
  calBtn.classList.toggle("active", state.calibratingDeadCell);
  calBtn.textContent = state.calibratingDeadCell ? "Tap a blue dead cell…" : "Calibrate from dead cell";
}

function setCalibratingDeadCell(on) {
  state.calibratingDeadCell = Boolean(on);
  updateCursor();
  renderScopeProfiles();
}

function bindScopeProfileEvents() {
  $("#scopeProfileSelect").addEventListener("change", (e) => {
    const id = e.target.value;
    state.activeScopeProfileId = id;
    storeText("localStorage", SCOPE_PROFILE_KEY, id);
    const prof = state.scopeProfiles.find((p) => p.id === id);
    setScopeParams(profileParams(prof));
    toast(prof ? `Applied ${prof.name}` : "Restored default color profile");
    syncParamsUI();
    renderScopeProfiles();
    if (state.mode === "brightfield" && state.baseCanvas) analyzeCurrentCanvas();
  });

  $("#deleteScopeProfileBtn").addEventListener("click", () => {
    if (!state.activeScopeProfileId) return;
    state.scopeProfiles = deleteMicroscopeProfile(state.activeScopeProfileId, safeStorage("localStorage"));
    state.activeScopeProfileId = "";
    storeText("localStorage", SCOPE_PROFILE_KEY, "");
    setScopeParams(profileParams(null));
    syncParamsUI();
    renderScopeProfiles();
    toast("Profile deleted");
    if (state.mode === "brightfield" && state.baseCanvas) analyzeCurrentCanvas();
  });

  $("#calibrateDeadCellBtn").addEventListener("click", () => {
    if (!state.baseCanvas || !state.analysis || state.analysis.summary.fluorescence) return;
    const next = !state.calibratingDeadCell;
    setCalibratingDeadCell(next);
    if (!next) return;
    toast("Tap a known blue dead cell");
    // On a phone the photo sits above the settings, out of sight.
    const { top, bottom } = $("#canvasViewport").getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) $("#canvasViewport").scrollIntoView({ behavior: "smooth", block: "center" });
  });
}

function handleDeadCellCalibrationTap(imgPt) {
  if (!state.baseCanvas || !state.analysis) {
    setCalibratingDeadCell(false);
    return;
  }
  const { width, height } = state.baseCanvas;
  if (imgPt.x < 0 || imgPt.y < 0 || imgPt.x >= width || imgPt.y >= height) {
    toast("Tap a cell inside the photo");
    return;
  }
  const { data } = readable2d(state.baseCanvas).getImageData(0, 0, width, height);
  const { calibration: cal, cells } = state.analysis;
  // A detected cell carries its measured color (lab_b, flatRGB); anything else is sampled from the photo.
  const tappedCell = findCellNear(imgPt.x, imgPt.y) || {
    x: imgPt.x,
    y: imgPt.y,
    radius_px: Math.max(5.5, 7 * (cal?.px_per_micron || 1)),
  };
  let profile;
  try {
    const illum = estimateBackgroundIlluminant(data, width, height);
    const sameLampCount = state.scopeProfiles.filter((p) => p.name.startsWith(illum.lampType)).length;
    profile = calibrateMicroscopeProfile({
      name: `${illum.lampType} ${sameLampCount + 1}`, rgba: data, width, height, tappedCell, cells,
    });
  } catch (err) {
    profile = { valid: false, warning: err?.message };
  }
  if (profile.valid === false) {
    // Stay in calibration, so the next tap can be a better cell.
    toast(profile.warning || "Not calibrated. Tap the center of a dark blue cell.", { ms: 5000 });
    return;
  }
  setCalibratingDeadCell(false);
  state.scopeProfiles = saveMicroscopeProfile(profile, safeStorage("localStorage"));
  state.activeScopeProfileId = profile.id;
  storeText("localStorage", SCOPE_PROFILE_KEY, profile.id);
  setScopeParams(profileParams(profile));
  syncParamsUI();
  renderScopeProfiles();
  toast(`Saved ${profile.name} (b* ${profileParams(profile).blue_lab_b_threshold})`);
  analyzeCurrentCanvas();
}

function showAnalyzing(show, text = "Counting…") {
  $("#analyzingText").textContent = text;
  $("#analyzingOverlay").classList.toggle("hidden", !show);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

/* ---------- Mode ---------- */

// Each mode keeps its own image, counts, settings, and undo history.
const SESSION_KEYS = [
  "analysis", "baseCanvas", "thumbnailB64", "imageB64", "debugCanvases", "undoStack", "redoStack", "params", "frameScale",
  "photoId", "saved", "dirty", "countess", "squares", "partialSquares", "recordStash", "manualGridOverride",
  "flSpillover", "savedPool", "photoFrom", "recipeOverride",
];
const parkedSessions = {
  fluorescence: {
    analysis: null, baseCanvas: null, thumbnailB64: null, imageB64: null, debugCanvases: {},
    undoStack: [], redoStack: [], params: defaultFluorescenceParams(), frameScale: null, sampleName: "Sample 1",
    photoId: null, saved: null, dirty: false, countess: null, squares: { ...SQUARE_DEFAULTS },
    partialSquares: null, recordStash: null, manualGridOverride: null, flSpillover: {},
    savedPool: null, photoFrom: "file", recipeOverride: "",
  },
};

function setMode(mode) {
  if (mode === state.mode) return;
  beginFluorescenceJob();
  showAnalyzing(false);
  endDrag();
  hideWhy();
  if (state.mode === "fluorescence") flQueueId++;
  const parked = { sampleName: $("#sampleNameInput").value, notes: $("#notesInput").value, split: $("#splitRatioInput")?.value };
  // Both modes share the project and initials, but not those of an open History record.
  const swapSharedFields = (values) => {
    const now = { project: $("#projectInput").value, operator: $("#operatorInput").value };
    $("#projectInput").value = values.project;
    $("#operatorInput").value = values.operator;
    return now;
  };
  if (state.recordStash) parked.recordFields = swapSharedFields(state.recordStash.meta);
  const hadPhoto = !!state.analysis;
  for (const k of SESSION_KEYS) parked[k] = state[k];
  parkedSessions[state.mode] = parked;
  const next = parkedSessions[mode];
  for (const k of SESSION_KEYS) state[k] = next[k];
  if (state.recordStash && next.recordFields) Object.assign(state.recordStash.meta, swapSharedFields(next.recordFields));
  $("#sampleNameInput").value = next.sampleName;
  if (next.analysis || hadPhoto) {
    $("#notesInput").value = next.analysis ? next.notes || "" : "";
    fillSplit(next.analysis ? next.split : null);
  }

  state.mode = mode;
  state.hoverCellId = null;
  if (state.calibratingDeadCell) setCalibratingDeadCell(false);
  $("#cellTooltip").classList.add("hidden");
  document.documentElement.setAttribute("data-mode", mode);
  $$("[data-mode-set]").forEach((b) => {
    b.classList.toggle("active", b.dataset.modeSet === mode);
    b.setAttribute("aria-checked", String(b.dataset.modeSet === mode));
  });
  if (state.tool === "add_dead" || state.tool === "calibrate" || state.tool === "two_tap_scale") setTool("toggle");
  activePointers.clear();
  pinchState = null;

  syncParamsUI();
  updateUndoButtons();
  showSession();
  // Leaving mid-count cancels it, so finish the job on return.
  if (mode === "fluorescence" && !state.fl.counted && Object.keys(state.fl.channels).length) runFluorescence();
  if (mode !== "brightfield") return;
  if (photoComing()) showAnalyzing(true);
  else if (photoWaiting?.token === viewJob) {
    const { show } = photoWaiting;
    photoWaiting = null;
    show();
  } else if (recountDue && state.baseCanvas) analyzeCurrentCanvas(recountDue);
}

/** Reflect whether the current mode has a counted image. A pool can be the result without one. */
function showSession() {
  const has = !!state.analysis;
  $("#emptyStage").classList.toggle("hidden", has || !!state.savedPool);
  $("#canvasViewport").classList.toggle("hidden", !has);
  renderPooledStage();
  renderSaveButton();
  $("#reanalyzeBtn").disabled = !has || (state.mode === "fluorescence" && !Object.keys(state.fl.channels).length);
  renderScopeProfiles();
  renderScale();
  renderTwoTapBar();
  renderGridAlignControls();
  if (state.mode === "fluorescence") {
    renderChannelList();
    $("#thresholdBlock").classList.toggle("hidden", !has);
    renderFlControlBar();
    renderSpilloverControls();
  }
  if (has) {
    resizeCanvas();
    fitImageToCanvas();
    loadLayer();
  } else renderBatch();
  renderInspector({ syncFold: true });
  updateSeeding();
}

/* ---------- Fluorescence: Opening Images ---------- */

// Channel word at the end of a file name. Longest first, so "EGFP" is not read as "GFP" after an "E".
const CHANNEL_WORDS = [
  ["bright[ _-]?field", "BF"], ["texas[ _-]?red", "RFP"], ["txred", "RFP"], ["composite", "Composite"], ["hoechst", "CFP"],
  ["mcherry", "RFP"], ["egfp", "GFP"], ["fitc", "GFP"], ["tritc", "RFP"], ["dapi", "CFP"],
  ["gfp", "GFP"], ["rfp", "RFP"], ["cfp", "CFP"], ["bf", "BF"],
].map(([word, slot]) => ({ slot, end: new RegExp(`^(?:(.*?)[ _.-]+)?${word}$`, "i") }));

/**
 * Channel and sample from a file name: "S1_mCh_2_EGFP_001.ome.tif" is the GFP image of "S1_mCh_2_001".
 * Only the last word names the channel, because sample names often contain "gfp" too. A trailing number stays
 * in the sample, so field 1 never mixes with field 2. `core` leaves it out. Copy marks such as " (1)" are dropped.
 */
function classifyFile(file) {
  const base = file.name.replace(/\.[^.]+$/, "").replace(/\.ome$/i, "");
  const name = base.replace(/(?:\s*\(\d+\)|[ _-]+copy(?:[ _-]?\d+)?)$/i, "");
  const numbered = name.match(/^(.*[^\d])[ _.-](\d{1,4})$/);
  const word = numbered ? numbered[1] : name;
  for (const { slot, end } of CHANNEL_WORDS) {
    const m = word.match(end);
    if (!m) continue;
    const core = (m[1] || "").replace(/[ _.-]+$/, "");
    const stem = [core, numbered?.[2]].filter(Boolean).join("_");
    // A bare "GFP_01.tif" names no sample, only a number, so its stem is empty. `key` compares files of one drop.
    return { file, slot, stem: core ? stem : "", core, tagged: true, key: stem.toLowerCase() };
  }
  return { file, slot: null, stem: base, core: base, tagged: false, key: base.toLowerCase() };
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const isChannel = (slot) => ALL_FL_CHANNELS.some((c) => c.key === slot);
const IMAGE_FILE = /\.(tiff?|png|jpe?g|jfif|webp|bmp|gif|avif|hei[cf])$/i;
const namesOf = (items) => items.map((i) => i.file.name);

function toastSkipped(why, names) {
  if (names.length) toast(`${why}: ${nameList(names)}`, { ms: 5000 });
}

/**
 * The files of a brightfield drop that are really one fluorescence sample: two or more channels of the same
 * name, one of them fluorescent. A single "HEK293_GFP.jpg" is an ordinary photo of a GFP cell line.
 */
function findChannelSets(items) {
  const sets = new Map();
  for (const i of items) {
    if (!i.slot || i.slot === "Composite") continue;
    sets.set(i.key, [...(sets.get(i.key) || []), i]);
  }
  return [...sets.values()].filter((set) => new Set(set.map((i) => i.slot)).size > 1 && set.some((i) => isChannel(i.slot)));
}

function openFiles(files) {
  const isImage = (f) => f.type.startsWith("image/") || IMAGE_FILE.test(f.name);
  toastSkipped("Skipped, not an image", files.filter((f) => !isImage(f)).map((f) => f.name));
  const items = files.filter(isImage).map(classifyFile);
  if (!items.length) return;
  if (state.mode === "fluorescence" || findChannelSets(items).length) openChannelFiles(items);
  else openPhotoFiles(items);
}

function openChannelFiles(items) {
  const usable = items.filter((i) => i.slot && i.slot !== "Composite");
  const composites = items.filter((i) => i.slot === "Composite");
  const unknown = items.filter((i) => !i.slot);
  if (!usable.length) {
    toastSkipped("Composites can't be measured. Open the channel images", namesOf(composites));
    toastSkipped("No channel in the name. Add these under Images", namesOf(unknown));
    return;
  }
  if (usable.some((i) => i.key !== usable[0].key)) {
    toastSkipped("Not opened, these are different samples. Open one sample at a time", namesOf(usable));
    return;
  }
  if (new Set(usable.map((i) => i.slot)).size !== usable.length) {
    toastSkipped("Not opened, a channel appears twice", namesOf(usable));
    return;
  }
  toastSkipped("Skipped, composites can't be measured", namesOf(composites));
  toastSkipped("Skipped, no channel in the name", namesOf(unknown));
  setMode("fluorescence");
  openChannels(usable);
}

function openPhotoFiles(items) {
  // A merged image next to its brightfield frame is the same sample, not another photo.
  const photos = items.filter((i) => i.slot !== "Composite");
  const queue = photos.length ? photos : items.slice(0, 1);
  toastSkipped("Skipped, merged image", namesOf(items.filter((i) => !queue.includes(i))));
  queue.sort((a, b) => a.file.name.localeCompare(b.file.name, undefined, { numeric: true }));
  runPhotos(queue.map(({ file }) => (params) => readPhoto(file, params)), { names: queue.map(({ file }) => fileStem(file)) });
}

let flQueue = Promise.resolve(); // channel files open one after another, so two quick drops both land
let flQueueId = 0;               // changes when a record, the demo, or another mode takes over

/** Load images into channel slots, then count. `explicit` is for an image added to a slot by hand. */
function openChannels(items, options) {
  const id = flQueueId;
  flQueue = flQueue.then(async () => {
    if (id !== flQueueId || state.mode !== "fluorescence") toastSkipped("Not opened, another sample took over", namesOf(items));
    else await loadChannels(items, options);
  }).catch((err) => {
    showAnalyzing(false);
    toast(`Could not open image: ${err?.message || "unknown error"}`);
  });
  return flQueue;
}

/** Do these images start a new sample, or join the one that is loaded? */
function startsNewSample(items, { explicit }) {
  const { fl } = state;
  const loaded = Object.entries({ BF: fl.bf, ...fl.channels }).filter(([, x]) => x);
  if (!loaded.length || fl.isDemo || fl.savedView) return true;
  if (items.some((i) => loaded.some(([slot]) => slot === i.slot))) return true; // replaces a channel
  const { stem, core, tagged } = items[0];
  // Added by hand to an empty slot: believe the user unless both names clearly belong to different samples.
  if (explicit) return tagged && !!core && loaded.some(([, x]) => x.tagged && x.core && !sameName(x.core, core));
  return !stem || loaded.some(([, x]) => !sameName(x.stem, stem));
}

async function loadChannels(items, { explicit = false } = {}) {
  const before = state.fl;
  const isNew = startsNewSample(items, { explicit });
  const next = newFluorescence();
  next.visible = { ...before.visible };
  if (!isNew) {
    const { bf, channels, pxPerUm, scaleSource, countess } = before;
    Object.assign(next, { bf, channels: { ...channels }, pxPerUm, scaleSource, countess });
  }
  // A scale typed by hand usually belongs to the microscope, so carry it over unless the file knows better.
  if (before.scaleSource === "Manual") Object.assign(next, { pxPerUm: before.pxPerUm, scaleSource: "Manual" });

  const token = beginFluorescenceJob();
  showAnalyzing(true);
  try {
    for (const { file, slot, stem, core, tagged } of items) {
      const image = await decodeChannelFile(file).catch((err) => {
        throw new Error(`Could not open ${file.name}${openErrorHint(file, err)}`);
      });
      Object.assign(image, { name: file.name, stem, core, tagged });
      if (image.pxPerUm) next.countess = true;
      if (image.pxPerUm && (isNew || next.scaleSource !== "Manual")) Object.assign(next, { pxPerUm: image.pxPerUm, scaleSource: "Countess 3" });
      if (slot === "BF") next.bf = image;
      else next.channels[slot] = image;
      next.visible[slot] = true;
    }
    if (token !== flJob) {
      toastSkipped("Not opened, another sample took over", namesOf(items));
      return;
    }
    alignChannels(next);
  } catch (err) {
    if (token === flJob) showAnalyzing(false);
    toast(err.message.startsWith("Could not open") ? err.message : `Could not open image: ${err.message}`, { ms: 5000 });
    return;
  }

  if (isNew) {
    if (state.recordStash) releaseRecord();
    else {
      restoreGatesBeforeDemo();
      if (state.analysis) {
        fillSplit(null);
        if (batch.on) $("#notesInput").value = ""; // they belong to the previous sample
      }
    }
    state.params.threshold_auto = {}; // chosen for the previous sample only
    const closed = !before.isDemo && !before.savedView && (before.bf || Object.keys(before.channels).length);
    state.fl = next;
    // Drop the previous counts and their record, so they can never be saved under the new name or the reverse.
    clearFluorescenceResult();
    $("#sampleNameInput").value = items[0].stem || fileStem(items[0].file);
    if (closed) toast("New sample started. The previous images were closed.", { ms: 4000 });
  } else state.fl = next;
  if ((await runFluorescence()) && batch.on) await autoSaveFluorescence();
}

/** Save a new sample under the next name. Channels added to it later update the same record. */
async function autoSaveFluorescence() {
  const isNew = !state.saved;
  const reserved = isNew ? reserveName() : null;
  if (reserved) $("#sampleNameInput").value = reserved.name;
  const analysis = state.analysis;
  const record = await saveCurrentSample();
  if (!record) releaseName(reserved);
  if (!record || !isNew || state.analysis !== analysis) return;
  state.saved = { id: record.id, created_at: record.created_at };
  state.dirty = false;
  renderSaveButton();
}

async function decodeChannelFile(file) {
  const t = await decodeIfTIFF(file);
  if (t) return { ...t, rgba: null, canvas: tiffToCanvas(t) };
  const canvas = await decodeFileToCanvas(file);
  const { data } = readable2d(canvas).getImageData(0, 0, canvas.width, canvas.height);
  return {
    canvas, plane: planeFromRGBA(data), white: 255, width: canvas.width, height: canvas.height,
    origWidth: canvas.origWidth, origHeight: canvas.origHeight, pxPerUm: null,
    noise_gain: interpolationGain(canvas.origWidth, canvas.width) * interpolationGain(canvas.origHeight, canvas.height),
  };
}

/** Channels are compared pixel by pixel, so every image must show the same field at the same size. */
function alignChannels(fl) {
  const images = [["Brightfield", fl.bf], ...Object.entries(fl.channels)].filter(([, x]) => x);
  const [refName, ref] = images[0];
  for (const [name, x] of images) {
    if (x.origWidth !== ref.origWidth || x.origHeight !== ref.origHeight) {
      throw new Error(`${name} is ${x.origWidth} × ${x.origHeight}, ${refName} is ${ref.origWidth} × ${ref.origHeight}`);
    }
  }
}

/* ---------- Fluorescence: Counting ---------- */

let flJob = 0; // newer jobs make older results stale
const beginFluorescenceJob = () => ++flJob;

async function runFluorescence() {
  const fl = state.fl;
  const keys = ALL_FL_CHANNELS.map((c) => c.key).filter((k) => fl.channels[k]);
  if (!keys.length) {
    clearFluorescenceResult();
    if (fl.bf) toast("Add a fluorescence channel to count");
    return;
  }
  const token = beginFluorescenceJob();
  fl.counted = false;
  const ref = fl.bf || fl.channels[keys[0]];
  const { width, height } = ref;
  showAnalyzing(true);
  try {
    const { manual_px_per_micron, ...params } = countParams();
    if (fl.countess) Object.assign(params, COUNTESS_CHAMBER);
    const white_levels = Object.fromEntries(keys.map((key) => [key, whiteLevel(fl.channels[key])]));
    const { result, signals } = await runWorkerJob("fluorescence", {
      bf: fl.bf ? { rgba: readable2d(fl.bf.canvas).getImageData(0, 0, width, height).data } : null,
      channels: keys.map((key) => {
        const { plane, white, noise_gain } = fl.channels[key];
        return { key, data: plane, white, noise_gain };
      }),
      width,
      height,
      params: {
        ...params,
        assay_mode: fl.assayMode || "standard",
        white_levels,
        thresholds: effectiveThresholds(),
        px_per_micron: fl.pxPerUm ? (fl.pxPerUm * width) / ref.origWidth : null,
      },
    });
    if (token !== flJob) return;
    markDirty();
    showFluorescence(result, signals);
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
    const mismatch = controlScaleWarning();
    if (mismatch) toast(mismatch, { ms: 7000 });
    announceAnalysis($("#sampleNameInput").value.trim() || "Fluorescence", state.analysis);
    return true;
  } catch (err) {
    if (token === flJob) {
      clearFluorescenceResult(); // old counts would no longer match the loaded images
      toast(`Count failed: ${err.message}`);
    }
  } finally {
    if (token === flJob) showAnalyzing(false);
  }
}

async function loadFluorescenceDemo() {
  setMode("fluorescence");
  const token = beginFluorescenceJob();
  flQueueId++;
  showAnalyzing(true);
  try {
    const params = countParams(state.recordStash || state);
    const { result, signals, images } = await runWorkerJob("fluorescence_demo", { params });
    if (token !== flJob) return;
    releaseRecord();
    const { width, height } = images;
    const size = { width, height, origWidth: width, origHeight: height, stem: "Sample" };
    const fl = newFluorescence();
    fl.bf = { ...size, canvas: canvasFromRGBA(images.bf, width, height), name: "Sample" };
    for (const c of images.channels) fl.channels[c.key] = { ...size, plane: c.data, white: c.white, name: "Sample" };
    fl.pxPerUm = images.pxPerUm;
    fl.scaleSource = "Sample";
    fl.isDemo = true;
    // The demo starts with automatic gates. Gates and spillover of the real samples wait until it is closed.
    const { thresholds = {}, threshold_auto = {} } = state.params;
    fl.gatesBefore = state.fl.gatesBefore || { thresholds, threshold_auto, spillover: state.flSpillover };
    state.fl = fl;
    Object.assign(state.params, { thresholds: {}, threshold_auto: {} });
    Object.assign(state, { photoId: newId(), saved: null, flSpillover: {} });
    fillSplit(null);
    $("#sampleNameInput").value = "fluorescence_sample";
    showFluorescence(result, signals);
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
    announceAnalysis("fluorescence_sample", state.analysis);
  } catch (err) {
    if (token === flJob) toast(`Error: ${err.message}`);
  } finally {
    if (token === flJob) showAnalyzing(false);
  }
}

async function loadAopiDemo() {
  setMode("fluorescence");
  const token = beginFluorescenceJob();
  flQueueId++;
  showAnalyzing(true);
  try {
    const params = countParams(state.recordStash || state);
    const { result, signals, images } = await runWorkerJob("aopi_demo", { params });
    if (token !== flJob) return;
    releaseRecord();
    const { width, height } = images;
    const size = { width, height, origWidth: width, origHeight: height, stem: "PBMC_AOPI" };
    const fl = newFluorescence();
    fl.assayMode = "aopi";
    fl.bf = { ...size, canvas: canvasFromRGBA(images.bf, width, height), name: "PBMC_AOPI_BF" };
    for (const c of images.channels) fl.channels[c.key] = { ...size, plane: c.data, white: c.white, name: `PBMC_${c.key}` };
    fl.pxPerUm = images.pxPerUm;
    fl.scaleSource = "Sample";
    fl.isDemo = true;
    const { thresholds = {}, threshold_auto = {} } = state.params;
    fl.gatesBefore = state.fl.gatesBefore || { thresholds, threshold_auto, spillover: state.flSpillover };
    state.fl = fl;
    Object.assign(state.params, { thresholds: {}, threshold_auto: {} });
    Object.assign(state, { photoId: newId(), saved: null, flSpillover: {} });
    fillSplit(null);
    $("#aopiModeToggle").checked = true;
    $("#sampleNameInput").value = "pbmc_aopi_sample";
    showFluorescence(result, signals);
    toast(`AO/PI counted in ${Math.round(result.timings_ms.total)} ms`);
    announceAnalysis("pbmc_aopi_sample", state.analysis);
  } catch (err) {
    if (token === flJob) toast(`Error: ${err.message}`);
  } finally {
    if (token === flJob) showAnalyzing(false);
  }
}

function showFluorescence(result, signals) {
  state.fl.counted = true;
  state.fl.signals = signals;
  state.fl.tints = {};
  for (const key of Object.keys(signals)) {
    state.fl.tints[key] = tintChannel(key, signals[key], result.image_width, result.image_height, result.summary.fluorescence.info[key]);
  }
  const f = result.summary.fluorescence;
  // Gates may have moved while this was counting.
  const gates = effectiveThresholds();
  for (const key of f.channels) f.thresholds[key] = Number.isFinite(gates[key]) ? gates[key] : f.info[key].auto_threshold;
  compensateCells(result.cells, f.channels);
  refreshFluorescence(result.summary, result.cells, { histograms: true });
  if (state.fl.countess) result.calibration.chamber_lock = COUNTESS_CHAMBER.chamber_type;
  hydrateSession(result, buildComposite(result.image_width, result.image_height));
  recordGates();
  showSession();
}

function clearFluorescenceResult() {
  beginFluorescenceJob();
  Object.assign(state, { analysis: null, baseCanvas: null, thumbnailB64: null, imageB64: null, undoStack: [], redoStack: [], saved: null, dirty: false });
  endDrag();
  updateUndoButtons();
  syncParamsUI();
  showAnalyzing(false);
  showSession();
}

/** False-color layer on black, ready to be added to the others. */
function tintChannel(key, signal, w, h, info) {
  const [r, g, b] = channelColorRGB(key);
  const lo = info.background_median + 2 * info.background_sigma;
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = Math.pow(i / 255, 0.75); // lifts dim cells; display only
    lut.set([r * v, g * v, b * v], i * 3);
  }
  const gain = 255 / Math.max(1e-6, info.display_max - lo);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, p = 0; i < signal.length; i++, p += 4) {
    const q = Math.max(0, Math.min(255, ((signal[i] - lo) * gain) | 0)) * 3;
    rgba[p] = lut[q]; rgba[p + 1] = lut[q + 1]; rgba[p + 2] = lut[q + 2]; rgba[p + 3] = 255;
  }
  return canvasFromRGBA(rgba, w, h);
}

function buildComposite(w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  g.fillStyle = "#000";
  g.fillRect(0, 0, w, h);
  const { bf, tints, visible } = state.fl;
  if (bf && visible.BF) {
    g.globalAlpha = state.bfOpacity;
    g.drawImage(bf.canvas, 0, 0, w, h);
    g.globalAlpha = 1;
  }
  g.globalCompositeOperation = "lighter";
  for (const [key, tint] of Object.entries(tints)) if (visible[key]) g.drawImage(tint, 0, 0);
  return c;
}

function refreshComposite() {
  if (!state.analysis || state.fl.savedView) return;
  state.baseCanvas = buildComposite(state.analysis.image_width, state.analysis.image_height);
  scheduleDraw();
}

let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}

function addFluorescenceCell(pt) {
  const a = state.analysis;
  if (!Object.keys(state.fl.signals).length) {
    toast("Open the original images to add cells");
    return;
  }
  if (pt.x < 0 || pt.y < 0 || pt.x >= a.image_width || pt.y >= a.image_height) return;
  pushUndo();
  const ppm = a.calibration.px_per_micron;
  const radii = a.cells.map((c) => c.radius_px).sort((x, y) => x - y);
  const id = a.cells.reduce((m, c) => Math.max(m, c.id), 0) + 1;
  const cell = makeCell(id, pt.x, pt.y, radii.length ? radii[radii.length >> 1] : 7 * ppm, ppm, 1, true);
  a.cells.push(cell);
  measureCells([cell], state.fl.signals, a.image_width, a.image_height, ppm, a.cells);
  compensateCells([cell], a.summary.fluorescence.channels);
  recomputeCounts();
}

/* ---------- Fluorescence: Inspector ---------- */

const pctText = (v) => `${v.toFixed(1)}%`;
const comboName = (f, c) => (f.channels.length === 2 ? "Double+" : c.label);

function renderFluorescenceInspector() {
  const a = state.analysis;
  const s = a.summary;
  const f = s.fluorescence;
  renderDilutionBadge(s.dilution_factor, s.chamber_depth_mm ?? chamberDepth(s.chamber_type, a.params.custom_depth_mm) ?? 0.1);
  const aopi = f.aopi;
  $("#concCaption").textContent = aopi?.enabled ? "Nucleated/mL" : "Cells/mL";
  ["#concValue", "#scaleChip"].forEach((id) => $(id).classList.remove("is-estimated"));
  $("#concValue").textContent = f.scale_known ? formatSci(s.concentration_per_ml) : "--";
  $("#concCI").textContent = f.scale_known && (aopi?.enabled ? aopi.total_nucleated : f.total)
    ? `95% CI ${formatSci(s.concentration_ci95_low)} – ${formatSci(s.concentration_ci95_high)}`
    : "95% CI --";
  $("#flTotalCaption").textContent = aopi?.enabled ? "Nucleated" : f.has_brightfield ? "Cells" : "Labeled cells";
  $("#flTotal").textContent = aopi?.enabled ? aopi.total_nucleated : f.total;

  $("#scaleChip").textContent = f.scale_known ? `${a.calibration.px_per_micron.toFixed(2)} px/µm` : "No scale";
  $("#timingChip").textContent = a.timings_ms?.total ? `${Math.round(a.timings_ms.total)} ms` : "Saved";
  const gt = $("#demoGtChip");
  gt.classList.toggle("hidden", !a.demo_meta);
  if (a.demo_meta) {
    gt.textContent = a.demo_meta.gt_nucleated !== undefined
      ? `Ref ${a.demo_meta.gt_nucleated} nuc (${a.demo_meta.gt_viability_percent.toFixed(0)}% viab, ${a.demo_meta.gt_rbc} RBCs)`
      : `Ref ${a.demo_meta.gt_count} (${a.demo_meta.gfp_percent.toFixed(0)}% G, ${a.demo_meta.rfp_percent.toFixed(0)}% R)`;
  }

  $("#dilutionInput").value = s.dilution_factor;
  $$("[data-dilution]").forEach((b) => b.classList.toggle("active", parseFloat(b.dataset.dilution) === s.dilution_factor));
  $("#chamberLabel").textContent = `${chamberDepth(s.chamber_type, a.params.custom_depth_mm) ?? 0.1} mm deep`;

  renderFlWarnings();
  renderFlControlBar();
  renderThresholds();
  renderSpilloverControls();
  updateGateReadout();
}

function renderFlWarnings() {
  const s = state.analysis.summary;
  $("#flWarnings").innerHTML = [controlScaleWarning(), ...s.fluorescence.warnings, ...(s.warnings || [])]
    .filter(Boolean).map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("");
}

/** Numbers that follow the thresholds. Runs on every slider step. */
function updateGateReadout() {
  const f = state.analysis.summary.fluorescence;
  // With fewer than 100 cells, chance alone moves a percentage by 10 points, so the range and the total are shown.
  const sub = (v) => {
    const total = v.total_cells ?? f.total;
    if (!(total > 0 && total < 100)) return v.positive;
    const low = v.percent_ci95_low ?? wilsonInterval95(v.positive, total)?.low, high = v.percent_ci95_high ?? wilsonInterval95(v.positive, total)?.high;
    return `${v.positive} of ${total}</span><span class="stat-sub mono" title="95% interval">${Math.round(low)}–${Math.round(high)}%`;
  };
  const stat = (dot, label, v) =>
    `<div class="stat-item"><span class="stat-label">${dot}${label}</span><span class="stat-num mono">${f.total ? pctText(v.percent) : "--"}</span><span class="stat-sub mono">${sub(v)}</span></div>`;
  let html = f.channels.map((k) => stat(`<span class="ch-dot ${k}"></span>`, `${k}+`, f.by_channel[k])).join("");
  if (f.channels.length === 2) html += stat("", "Double+", f.coexpression[0]);
  $("#flStrip").innerHTML = html;
  const rows = f.channels.length > 2 ? f.coexpression.map((c) => [comboName(f, c), c]) : [];
  if (f.has_brightfield) rows.push(["Unlabeled", f.negative]);
  $("#flCombos").innerHTML = rows
    .map(([label, v]) => `<div class="kv-row"><span>${label}</span><span class="mono">${pctText(v.percent)} (${v.positive})</span></div>`)
    .join("");
  const aopiHost = $("#aopiSummaryHost");
  if (aopiHost) {
    const aopi = f.aopi;
    aopiHost.classList.toggle("hidden", !aopi?.enabled);
    aopiHost.innerHTML = aopi?.enabled ? formatAopiCardHTML(aopi, formatSci) : "";
    if (aopi?.enabled) {
      const s = state.analysis.summary;
      $("#concValue").textContent = f.scale_known ? formatSci(s.concentration_per_ml) : "--";
      $("#flTotal").textContent = aopi.total_nucleated;
    }
  }
}

function renderThresholds() {
  const f = state.analysis.summary.fluorescence;
  const list = $("#thresholdList");
  list.innerHTML = "";
  for (const key of f.channels) {
    const hist = f.info[key].histogram;
    const item = document.createElement("div");
    item.className = "threshold-item";
    item.dataset.key = key;
    const chLabel = (ALL_FL_CHANNELS.find((c) => c.key === key) || { label: key }).label;
    item.innerHTML = `
      <div class="threshold-head">
        <span class="ch-dot ${key}"></span><span>${chLabel}</span>
        <span class="muted threshold-source"></span><span class="mono"></span><button class="link-btn" title="Use the automatic threshold">Auto</button>
      </div>
      <canvas class="histogram" role="img" aria-label="${key} intensity per cell"></canvas>
      <input type="range" min="${hist.min}" max="${hist.max}" step="${(hist.max - hist.min) / 500}" aria-label="${key} threshold" />`;
    list.appendChild(item);
    const slider = item.querySelector("input");
    slider.value = f.thresholds[key];
    slider.addEventListener("input", () => setThreshold(key, parseFloat(slider.value)));
    item.querySelector("button").addEventListener("click", () => {
      slider.value = f.info[key].auto_threshold;
      setThreshold(key, null);
    });
    const plot = item.querySelector("canvas");
    plot.addEventListener("pointermove", (e) => {
      const r = plot.getBoundingClientRect();
      const n = hist.counts.length;
      const i = Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left - 8) / (r.width - 16)) * n)));
      const w = (hist.max - hist.min) / n;
      plot.title = `${(hist.min + i * w).toFixed(1)}–${i === n - 1 ? "max" : (hist.min + (i + 1) * w).toFixed(1)}: ${hist.counts[i]} cells (bar height is square-root scaled)`;
    });
    drawThreshold(key);
  }
}

/** Regate from stored per-cell intensities. No image work, no worker. */
function setThreshold(key, value) {
  const { summary, cells } = state.analysis;
  const f = summary.fluorescence;
  f.thresholds[key] = value ?? f.info[key].auto_threshold;
  // Manual gates carry over to the next sample, so a control can set the gate for the others.
  // "Auto" is remembered too, or the next recount would go back to the control gate.
  const manual = { ...state.params.thresholds }, auto = { ...state.params.threshold_auto };
  if (value === null) {
    delete manual[key];
    auto[key] = true;
  } else {
    manual[key] = value;
    delete auto[key];
  }
  Object.assign(state.params, { thresholds: manual, threshold_auto: auto });
  refreshFluorescence(summary, cells);
  recordGates();
  renderFlWarnings();
  markDirty();
  updateGateReadout();
  updateSeeding();
  drawThreshold(key);
  scheduleDraw();
}

function redrawHistograms() {
  for (const key of state.analysis?.summary.fluorescence?.channels || []) drawThreshold(key);
}

function drawThreshold(key) {
  const f = state.analysis.summary.fluorescence;
  const item = $(`.threshold-item[data-key="${key}"]`);
  if (!item) return;
  const { min, max, counts } = f.info[key].histogram;
  const t = f.thresholds[key];
  const isAuto = t === f.info[key].auto_threshold;
  const isControl = usesControlGate(key);
  item.querySelector(".mono").textContent = t.toFixed(1);
  const auto = item.querySelector("button");
  auto.disabled = isAuto;
  item.querySelector(".threshold-source").textContent = isControl ? "Control" : isAuto ? "" : "Manual";

  const cv = item.querySelector("canvas");
  const w = cv.clientWidth || 298, h = cv.clientHeight || 46;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const pad = 8; // half a slider thumb, so the marker and the thumb line up
  const span = w - pad * 2;
  const bin = span / counts.length;
  const top = Math.max(1, ...counts);
  const tx = pad + ((Math.max(min, Math.min(max, t)) - min) / (max - min)) * span;
  g.fillStyle = getCssVar("--text-secondary");
  counts.forEach((n, i) => {
    if (!n) return;
    const bh = Math.max(1.5, Math.sqrt(n / top) * (h - 5)); // square root, so a big negative peak does not hide the rest
    const x = pad + i * bin;
    g.globalAlpha = x + bin / 2 >= tx ? 0.95 : 0.35;
    g.fillRect(x + 0.5, h - 1 - bh, Math.max(1, bin - 1), bh);
  });
  g.globalAlpha = 1;
  g.fillStyle = getCssVar("--border-strong");
  g.fillRect(pad, h - 1, span, 1);
  g.fillStyle = getCssVar("--text");
  g.fillRect(tx - 0.75, 0, 1.5, h);
}

/* ---------- Fluorescence: Images & Scale ---------- */

let pickedSlot = null;

function renderChannelList() {
  const { bf, channels, visible, savedView, assayMode } = state.fl;
  const list = $("#channelList");
  list.innerHTML = "";
  const isAopi = assayMode === "aopi" || Boolean(channels.AO || channels.PI);
  const chanDefs = isAopi ? AOPI_CHANNELS : FL_CHANNELS;
  const rows = [{ key: "BF", label: "Brightfield", image: bf }, ...chanDefs.map((c) => ({ key: c.key, label: c.label, image: channels[c.key] }))];
  for (const { key, label, image } of rows) {
    const row = document.createElement("div");
    row.className = "channel-row";
    row.innerHTML = `
      ${image ? `<input type="checkbox" ${visible[key] ? "checked" : ""} aria-label="Show ${label}" />` : ""}
      <span class="ch-dot ${key}"></span><span class="channel-label">${label}</span>
      <span class="channel-file" title="${escapeHtml(image?.name || "")}">${escapeHtml(image?.name || "")}</span>
      <button class="link-btn" aria-label="${image ? "Remove" : "Add"} ${label}">${image ? "✕" : "Add"}</button>`;
    row.querySelector("input")?.addEventListener("change", (e) => {
      visible[key] = e.target.checked;
      refreshComposite();
    });
    row.querySelector("button").addEventListener("click", () => {
      if (image) removeChannel(key);
      else { pickedSlot = key; $("#channelFileInput").click(); }
    });
    row.addEventListener("dragover", (e) => { e.preventDefault(); row.classList.add("drag-over"); });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      e.stopPropagation(); // the stage would open the same files again
      const [file, ...rest] = Array.from(e.dataTransfer?.files || []);
      toastSkipped("One image per channel. Skipped", rest.map((f) => f.name));
      if (file) openSlot(key, file);
    });
    list.appendChild(row);
  }
  $("#bfOpacityField").classList.toggle("hidden", !bf || !!savedView);
}

function openSlot(slot, file) {
  openChannels([{ ...classifyFile(file), slot }], { explicit: true });
}

function removeChannel(key) {
  if (key === "BF") state.fl.bf = null;
  else {
    delete state.fl.channels[key];
    delete state.fl.signals[key];
    delete state.fl.tints[key];
  }
  if (!state.fl.bf && !Object.keys(state.fl.channels).length) state.fl = newFluorescence();
  runFluorescence();
}

function renderScale() {
  const input = $("#scaleInput");
  const source = $("#scaleSource");
  const hint = $("#scaleHint");
  const autoBtn = $("#scaleAutoBtn");
  $("#scaleChip").disabled = state.mode === "fluorescence" || !!state.analysis?.calibration.chamber_lock;
  const isCarried = state.mode === "brightfield" && !!state.analysis && state.params.manualScaleSource === "carried";
  $("#scaleCarryPill").classList.toggle("hidden", !isCarried);
  if (isCarried) $("#scaleCarryPill").textContent = `Carried from ${squareLabel(state.params.manualScaleFrom)}`;
  if (state.mode === "fluorescence") {
    const { pxPerUm, scaleSource, savedView } = state.fl;
    const known = pxPerUm || state.analysis?.summary.fluorescence?.scale_known;
    input.value = pxPerUm ? +pxPerUm.toFixed(4) : "";
    input.placeholder = "--";
    input.disabled = !!savedView;
    source.textContent = scaleSource || (savedView ? "Saved" : known ? "From grid" : "Not set");
    hint.textContent = "Cell size limits and concentration need the image scale.";
    hint.classList.toggle("hidden", !!known);
    if (autoBtn) autoBtn.disabled = !!savedView || !(pxPerUm > 0);
    return;
  }
  // Brightfield mode: show manual override or current detected/estimated scale
  const a = state.analysis;
  const cal = a?.calibration;
  const lock = scaleLock();
  const manual = lock ? null : state.params.manual_px_per_micron; // a Countess frame does not use it
  const hasManual = Number.isFinite(manual) && manual > 0;
  if (document.activeElement !== input) {
    input.value = hasManual ? +manual.toFixed(4) : "";
  }
  input.placeholder = cal?.px_per_micron > 0 ? cal.px_per_micron.toFixed(3) : "--";
  input.disabled = false;
  source.textContent = a ? calibrationSource(a) : (hasManual ? "Manual" : "Auto");
  const estimated = Boolean(cal?.scale_estimated);
  // The scale is in pixels of the copy that is counted, which is smaller than most photos.
  const shrink = a?.orig_width > a?.image_width ? a.image_width / a.orig_width : 0;
  hint.textContent = lock ? `${lock.replace(/\.$/, "")}.` : [
    estimated ? "Grid not found. Enter px/µm, use 2-Tap Scale, or drag the grid." : "Type a known px/µm, use 2-Tap Scale, or leave blank for Auto.",
    shrink ? `Counted at ${a.image_width} px wide: multiply a full-size value by ${shrink.toFixed(3)}.` : "",
  ].filter(Boolean).join(" ");
  hint.classList.toggle("hidden", false);
  if (autoBtn) autoBtn.disabled = !hasManual && !state.manualGridOverride;
}

function historyStats(item) {
  if (item.is_corrupt) return "Incomplete record";
  const f = item.analysis.summary.fluorescence;
  const doubt = doubtOf(item.analysis);
  if (!f) return `${formatSci(item.concentration_per_ml)} /mL${doubt && ` (${doubt})`} · ${isNuclei(item.analysis) ? `${item.analysis.summary.included_total} nuclei` : percentOr(viabilityFor(item.analysis), "N/A")}`;
  const conc = f.scale_known ? `${formatSci(item.concentration_per_ml)} /mL` : `${f.total} cells`;
  return `${conc} · ${f.channels.map((k) => `${k}+ ${f.by_channel[k].percent.toFixed(0)}%`).join(" ")}`;
}

/* ---------- Fluorescence: WT Control Gate & Spillover Compensation ---------- */

const FL_CONTROL_KEY = "cytocount-fl-control";

function initFlControl() {
  const saved = readStored("sessionStorage", FL_CONTROL_KEY);
  if (saved && saved.thresholds && typeof saved.thresholds === "object") {
    state.flControl = saved;
  }
}

/** The locked control, if it applies to the loaded sample. A gate from the demo never applies to real images, or the reverse. */
const activeControl = () => (state.flControl && !!state.flControl.isDemo === !!state.fl.isDemo ? state.flControl : null);

/** Gates to count with: the control's, then those set by hand. A channel set to Auto has none. */
function effectiveThresholds() {
  const { thresholds, threshold_auto } = state.params;
  const gates = { ...activeControl()?.thresholds, ...thresholds };
  for (const [key, on] of Object.entries(threshold_auto || {})) if (on) delete gates[key];
  return gates;
}

function usesControlGate(key) {
  const gate = activeControl()?.thresholds?.[key];
  return gate !== undefined && Math.abs(state.analysis.summary.fluorescence.thresholds[key] - gate) < 1e-4;
}

/** Demo gates are for the demo. Bring back the ones used before it. */
function restoreGatesBeforeDemo() {
  const before = state.fl.gatesBefore;
  if (!before) return;
  const { thresholds, threshold_auto, spillover } = before;
  Object.assign(state.params, { thresholds, threshold_auto });
  state.flSpillover = spillover;
  delete state.fl.gatesBefore;
}

/** What gated the open sample, for its record. Gates equal to the automatic ones are left out. */
function gateParams(f) {
  const thresholds = {};
  for (const key of f.channels) if (f.thresholds[key] !== f.info[key].auto_threshold) thresholds[key] = f.thresholds[key];
  return { thresholds, threshold_auto: { ...state.params.threshold_auto }, spillover: activeSpilloverCoeffs(f.channels) };
}

/** Write the gates and spillover into the open analysis, where saving and exporting read them. */
function recordGates() {
  const { summary, params } = state.analysis;
  Object.assign(params, gateParams(summary.fluorescence));
  summary.fluorescence.spillover = params.spillover;
}

/** Brightest value the camera can give: 255, or 1023 to 65535 for 10 to 16-bit images. */
const whiteLevel = (image) => image?.white_level || image?.white || 255;

/** The control gate is in camera units, so it means nothing on an image with another intensity scale. */
function controlScaleWarning() {
  const control = activeControl();
  const levels = state.analysis?.params.white_levels;
  if (!control?.white_levels || !levels) return "";
  const differs = (a, b) => (a <= 255) !== (b <= 255) || Math.max(a, b) / Math.min(a, b) > 5;
  const off = Object.keys(levels).filter((k) => control.white_levels[k] && usesControlGate(k) && differs(control.white_levels[k], levels[k]));
  if (!off.length) return "";
  const scales = off.map((k) => `${k} ${levels[k]} vs ${control.white_levels[k]}`).join(", ");
  return `Intensity scale differs from the WT control (white level ${scales}). The control gate may not fit; use Auto or a matching control.`;
}

function renderFlControlBar() {
  const bar = $("#flControlBar");
  const setBtn = $("#setFlControlBtn");
  const hasFl = Boolean(state.analysis?.summary?.fluorescence);
  if (setBtn) setBtn.disabled = !hasFl;
  if (!bar) return;
  const control = activeControl();
  if (!control) {
    bar.classList.add("hidden");
    return;
  }
  const pct = ((control.quantile ?? 0.995) * 100).toFixed(1);
  $("#flControlBadge").textContent = `Control: ${control.control_name} (${pct}%)`;
  bar.classList.remove("hidden");
}

function setFlControlFromCurrent() {
  if (!state.analysis?.summary?.fluorescence) return;
  const f = state.analysis.summary.fluorescence;
  if (!state.analysis.cells.some((c) => c.is_included !== false)) {
    toast("No cells to set a control gate from", { ms: 4000 });
    return;
  }
  const noiseSigmas = {};
  for (const ch of f.channels) {
    if (f.info?.[ch]?.background_sigma !== undefined) noiseSigmas[ch] = f.info[ch].background_sigma;
  }
  const controlName = $("#sampleNameInput").value.trim() || "WT Control";
  const levels = state.analysis.params.white_levels || null;
  const white_level = levels ? Math.max(...Object.values(levels)) : null;
  const bit_depth = white_level ? Math.round(Math.log2(white_level + 1)) : null;
  const cal = calibrateFromControl(state.analysis.cells, f.channels, {
    quantile: 0.995,
    min_sigma_floor: 3.0,
    noise_sigmas: noiseSigmas,
    control_name: controlName,
    white_level,
    bit_depth,
  });
  if (cal.valid === false) {
    toast(cal.warnings?.[0] || "No control gate could be set", { ms: 5000 });
    return;
  }
  state.flControl = { ...cal, isDemo: Boolean(state.fl.isDemo), white_levels: levels, white_level, bit_depth };
  writeStored("sessionStorage", FL_CONTROL_KEY, state.flControl);

  // The control now gates these channels, in place of earlier manual or automatic choices.
  const gated = f.channels.filter((ch) => Number.isFinite(cal.thresholds[ch]));
  for (const ch of gated) f.thresholds[ch] = cal.thresholds[ch];
  dropGateChoices(gated);
  refreshFluorescence(state.analysis.summary, state.analysis.cells, { histograms: true });
  recordGates();
  markDirty();
  renderFlControlBar();
  renderFlWarnings();
  renderThresholds();
  updateGateReadout();
  scheduleDraw();
  toast(`Control gate locked (${controlName})`);
  if (cal.warnings?.length) toast(cal.warnings.join(" "), { ms: 7000 });
}

/** Forget earlier gate choices, all or for some channels. Those waiting behind an open History record too, or they would override a control set from it. */
function dropGateChoices(channels = null) {
  for (const params of [state.params, state.recordStash?.params]) {
    if (!params) continue;
    const keep = (gates) => Object.fromEntries(Object.entries(gates || {}).filter(([key]) => channels && !channels.includes(key)));
    Object.assign(params, { thresholds: keep(params.thresholds), threshold_auto: keep(params.threshold_auto) });
  }
}

function clearFlControl() {
  state.flControl = null;
  safeStorage("sessionStorage").removeItem(FL_CONTROL_KEY);
  dropGateChoices();
  if (state.analysis?.summary?.fluorescence) {
    const f = state.analysis.summary.fluorescence;
    for (const ch of f.channels) {
      f.thresholds[ch] = f.info[ch].auto_threshold;
    }
    refreshFluorescence(state.analysis.summary, state.analysis.cells, { histograms: true });
    recordGates();
    renderFlWarnings();
    markDirty();
    renderThresholds();
    updateGateReadout();
    scheduleDraw();
  }
  renderFlControlBar();
  toast("Control gate cleared");
}

const EMISSION_ORDER = ["CFP", "GFP", "RFP"]; // short to long wavelength

/**
 * Every source and target pair, the likely ones first. Light leaks toward longer wavelengths, most of
 * it into the next channel: CFP → GFP, GFP → RFP, CFP → RFP, then the same pairs reversed.
 */
function activeSpilloverPairs(channels) {
  const at = (key) => EMISSION_ORDER.indexOf(key);
  const rank = ([src, tgt]) => {
    const step = at(tgt) - at(src);
    return (step < 0 ? 100 : 0) + Math.abs(step) * 10 + Math.min(at(src), at(tgt));
  };
  return (channels || []).flatMap((src) => channels.filter((tgt) => tgt !== src).map((tgt) => [src, tgt])).sort((a, b) => rank(a) - rank(b));
}

/** Set each cell's intensities from its raw ones with the current spillover settings. */
function compensateCells(cells, channels) {
  const coeffs = activeSpilloverCoeffs(channels);
  if (!Object.keys(coeffs).length) restoreRawIntensities(cells, channels);
  else applySpilloverCompensation(cells, channels, buildSpilloverMatrix(channels, coeffs), { in_place: true });
}

/**
 * Take over the spillover settings of a saved record. Records from before they were saved keep their
 * intensities as they are, because the settings behind them are unknown.
 */
function adoptSpillover({ params, cells, summary }) {
  state.flSpillover = { ...params.spillover };
  const { channels } = summary.fluorescence;
  if (Object.keys(activeSpilloverCoeffs(channels)).length && cells.every((c) => c.fl_raw)) compensateCells(cells, channels);
}

function activeSpilloverCoeffs(channels) {
  const chSet = new Set(channels || []);
  const coeffs = {};
  for (const [key, val] of Object.entries(state.flSpillover || {})) {
    const [src, tgt] = key.split("->");
    if (chSet.has(src) && chSet.has(tgt) && Number.isFinite(val) && val > 0) {
      coeffs[key] = val;
    }
  }
  return coeffs;
}

function updateSpilloverMeta(channels) {
  const meta = $("#spilloverMeta");
  if (!meta) return;
  const active = Object.entries(activeSpilloverCoeffs(channels));
  if (!active.length) meta.textContent = "Off";
  else if (active.length === 1) meta.textContent = `${active[0][0].replace("->", " → ")} ${(active[0][1] * 100).toFixed(1)}%`;
  else meta.textContent = `${active.length} active`;
}

function renderSpilloverControls() {
  const fold = $("#spilloverFold");
  if (!fold) return;
  const f = state.analysis?.summary?.fluorescence;
  const show = state.mode === "fluorescence" && Boolean(f && f.channels.length >= 2);
  fold.classList.toggle("hidden", !show);
  if (!show) return;

  const container = $("#spilloverSliders");
  container.innerHTML = "";
  const pairs = activeSpilloverPairs(f.channels);
  for (const [src, tgt] of pairs) {
    const pairKey = `${src}->${tgt}`;
    const pct = Math.round(((state.flSpillover[pairKey] || 0) * 100) * 10) / 10;
    const row = document.createElement("div");
    row.className = "spillover-row";
    row.innerHTML = `
      <div class="slider-head">
        <span>${src} → ${tgt}</span>
        <span class="mono" data-spill-val="${pairKey}">${pct.toFixed(1)}%</span>
      </div>
      <input type="range" min="0" max="30" step="0.5" value="${pct}" data-spill-pair="${pairKey}" aria-label="${src} to ${tgt} spillover percent" />`;
    const slider = row.querySelector("input");
    const valSpan = row.querySelector("[data-spill-val]");
    let editing = false; // one undo step per drag, not per slider step
    slider.addEventListener("change", () => { editing = false; });
    slider.addEventListener("input", () => {
      if (!editing) pushUndo();
      editing = true;
      const p = parseFloat(slider.value) || 0;
      state.flSpillover = { ...state.flSpillover, [pairKey]: p / 100 };
      valSpan.textContent = `${p.toFixed(1)}%`;
      applyLiveSpillover();
    });
    container.appendChild(row);
  }
  updateSpilloverMeta(f.channels);
}

function applyLiveSpillover() {
  if (!state.analysis?.summary?.fluorescence) return;
  const f = state.analysis.summary.fluorescence;
  compensateCells(state.analysis.cells, f.channels);
  refreshFluorescence(state.analysis.summary, state.analysis.cells, { histograms: true });
  recordGates();
  markDirty();
  updateGateReadout();
  for (const key of f.channels) {
    const item = $(`.threshold-item[data-key="${key}"]`);
    if (item) {
      const hist = f.info[key].histogram;
      const slider = item.querySelector("input");
      slider.min = hist.min;
      slider.max = hist.max;
      slider.step = (hist.max - hist.min) / 500;
      slider.value = f.thresholds[key];
    }
    drawThreshold(key);
  }
  updateSpilloverMeta(f.channels);
  scheduleDraw();
}

function resetSpillover() {
  if (state.analysis && Object.values(state.flSpillover).some((v) => v > 0)) pushUndo();
  state.flSpillover = {};
  $$("[data-spill-pair]").forEach((s) => {
    s.value = "0";
    const span = $(`[data-spill-val="${s.dataset.spillPair}"]`);
    if (span) span.textContent = "0.0%";
  });
  applyLiveSpillover();
}

function bindFluorescenceEvents() {
  $$("[data-mode-set]").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.modeSet)));
  $("#loadFluorDemoBtn").addEventListener("click", loadFluorescenceDemo);
  $("#loadAopiDemoBtn").addEventListener("click", loadAopiDemo);
  $("#aopiModeToggle").addEventListener("change", (e) => {
    state.fl.assayMode = e.target.checked ? "aopi" : "standard";
    renderChannelList();
    if (state.analysis?.summary?.fluorescence) {
      state.analysis.summary.fluorescence.assay_mode = state.fl.assayMode;
      refreshFluorescence(state.analysis.summary, state.analysis.cells);
      renderFluorescenceInspector();
      updateSeeding();
      draw();
    }
  });
  $("#setFlControlBtn").addEventListener("click", setFlControlFromCurrent);
  $("#clearFlControlBtn").addEventListener("click", clearFlControl);
  $("#resetSpilloverBtn").addEventListener("click", resetSpillover);
  $("#channelFileInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file && pickedSlot) openSlot(pickedSlot, file);
  });
  $("#bfOpacitySlider").addEventListener("input", (e) => {
    state.bfOpacity = parseFloat(e.target.value);
    $("#bfOpacityVal").textContent = `${Math.round(state.bfOpacity * 100)}%`;
    refreshComposite();
  });
  $("#layerNegative").addEventListener("change", (e) => { state.layers.negative = e.target.checked; draw(); });
  $("#scaleInput").addEventListener("change", (e) => {
    const v = parseFloat(e.target.value);
    const isBlank = !e.target.value && !e.target.validity.badInput;
    const reject = () => {
      e.target.value = ""; // renderScale leaves a focused field alone
      const kept = state.mode === "fluorescence" ? state.fl.pxPerUm : scaleLock() ? null : state.params.manual_px_per_micron;
      if (kept > 0) e.target.value = +kept.toFixed(4);
      renderScale();
    };
    if (!isBlank && scaleLock()) {
      refuseScaleChange();
      reject();
      return;
    }
    if (!isBlank && !isValidScale(v)) {
      toast(`Scale not changed: enter ${SCALE_MIN} to ${SCALE_MAX} px/µm`, { ms: 5000 });
      reject();
      return;
    }
    if (state.mode === "fluorescence") {
      state.fl.pxPerUm = v > 0 ? v : null;
      state.fl.scaleSource = v > 0 ? "Manual" : "";
      renderScale();
      if (state.analysis) runFluorescence();
      return;
    }
    if (v > 0) {
      const undo = state.analysis && editSnapshot({ recount: true });
      setManualScale(v, "typed");
      state.manualGridOverride = null;
      renderScale();
      renderGridAlignControls();
      if (state.baseCanvas) analyzeCurrentCanvas({ undo });
    } else {
      resetScaleToAuto();
    }
  });
}

// Cookie-free Web Studio session ping (strictly browser-only on deployed OSI HTTPS origins)
try {
  const isTauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
  const host = window.location.hostname;
  const isDeployedWeb =
    window.location.protocol === "https:" &&
    (host === "jameshyojaelee.github.io" ||
      host === "openscienceinfra.com" ||
      host === "app.openscienceinfra.com");
  if (!isTauri && isDeployedWeb && !window.sessionStorage.getItem("osi:studio_open:cytocount")) {
    window.sessionStorage.setItem("osi:studio_open:cytocount", "1");
    void fetch("https://openscienceinfra.com/api/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "cytocount", event: "studio_open", surface: "web-studio", detail: "web" }),
      keepalive: true,
    }).catch(() => {});
  }
} catch {
  /* ignore storage/network errors */
}

init();

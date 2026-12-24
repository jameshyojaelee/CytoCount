/**
 * CytoCount client-side PWA controller
 * Runs CV in a Web Worker, stores History in IndexedDB, exports CSV/PNG/PDF offline.
 */

import {
  DEMO_PRESETS,
  defaultParams,
  summarizeCounts,
  imageToGrid,
  computeSeedingPlan,
  analyzeRGBA,
  generateSyntheticSlide,
} from "./engine/cv-core.js";
import {
  FL_CHANNELS,
  FLUORESCENCE_TASKS,
  defaultFluorescenceParams,
  interpolationGain,
  makeCell,
  measureCells,
  planeFromRGBA,
  refreshFluorescence,
  runFluorescenceTask,
} from "./engine/fluorescence.js";
import { isTIFF } from "./engine/tiff-decoder.js";
import {
  createAutoSnapMonitor,
  fuseFocusStack,
} from "./engine/focus-stack.js";
import {
  calibrateFromControl,
  buildSpilloverMatrix,
  applySpilloverCompensation,
  restoreRawIntensities,
} from "./engine/fl-compensation.js";
import {
  computeResuspensionPlan,
  computeSingleCellLoading,
  computeGrowthAnalytics,
  renderGrowthSparklineSVG,
} from "./engine/lab-math.js";
// Namespace import: the fingerprint helpers are optional, and a missing named import would stop the app.
import * as benchAssist from "./engine/bench-assist.js";
import {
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
  shareOrDownloadFile,
  triggerDownload,
  viabilityOf,
} from "./export.js";

const WORK_SIDE = 1600; // longest image side used for analysis and display

const COUNTESS_PX_PER_UM = 1.148; // at full image size
const COUNTESS_WIDTH = 2592;      // full image width in px
const COUNTESS_ASPECT = 2592 / 1944;

// Which squares are counted, kept per grid because the numbering differs.
const SQUARE_DEFAULTS = { full_grid_3mm: [0, 2, 6, 8], center_5x5_1mm: [0, 4, 12, 20, 24] };

/** Scale range the app accepts, in px/µm. */
const SCALE_MIN = 0.02, SCALE_MAX = 50;

/**
 * A scale set by hand belongs to one image size, so its source and the long side (px) of the canvas it was set
 * on are kept with it. Source: "two_tap", "grid_drag", "typed", or null.
 */
const NO_MANUAL_SCALE = { manual_px_per_micron: null, manualScaleSource: null, manualScaleRefDim: null };

const newFluorescence = () => ({
  // Also set by some sources: isDemo, savedView, countess, gatesBefore (gates to restore after the demo).
  bf: null,             // { canvas, name, stem, width, height, origWidth, origHeight }
  channels: {},         // key -> { plane, white, name, stem, width, height, origWidth, origHeight }
  signals: {},          // key -> background-subtracted Float32Array from the last run
  tints: {},            // key -> false-color canvas
  visible: { BF: true, GFP: true, RFP: true, CFP: true },
  pxPerUm: null,        // at full image size; null = unknown
  scaleSource: "",
});

const state = {
  mode: "brightfield",
  fl: newFluorescence(),
  bfOpacity: 0.45,
  frameScale: null,       // Brightfield mode: known working px/µm of a Countess TIFF
  analysis: null,
  baseCanvas: null,       // Offscreen canvas holding the loaded upright RGB image
  thumbnailB64: null,
  imageB64: null,
  debugCanvases: {},
  photoId: null,          // identifies the open photo in the replicate pool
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

/** The same jobs on the main thread. Errors reject the promise, as they do with a worker. */
async function runOnMainThread(type, payload) {
  await new Promise((resolve) => setTimeout(resolve, 20)); // lets the "Counting…" overlay paint
  if (FLUORESCENCE_TASKS.has(type)) return runFluorescenceTask(type, payload).data;
  if (type === "demo") {
    const preset = DEMO_PRESETS.find((d) => d.name === payload.name) || DEMO_PRESETS[0];
    const slide = generateSyntheticSlide(preset);
    const result = analyzeRGBA(slide.rgba, slide.width, slide.height, { ...payload.params, grid_mode: preset.grid_mode }, true);
    result.demo_meta = slide.meta;
    return { result, imageBuffer: slide.rgba.buffer, width: slide.width, height: slide.height };
  }
  return { result: analyzeRGBA(new Uint8ClampedArray(payload.buffer), payload.width, payload.height, payload.params, true) };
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
  renderPool();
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

  $$(".tab-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      $$(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", String(b === btn));
      });
      $$(".tab-panel").forEach((p) => p.classList.remove("active"));
      $(`#tab-${btn.dataset.tab}`).classList.add("active");
      if (btn.dataset.tab === "seeding") updateSeeding();
    })
  );

  ["demoDropdown", "exportDropdown", "layerDropdown"].forEach((id) => {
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
    runPhotos(files.map((f) => async () => ({ ...(await readPhoto(f)), name: captureName() })), { from: "phone" })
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
  $("#qcAlertCalBtn").addEventListener("click", startTwoTapScale);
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
  $("#chamberSelect").addEventListener("change", (e) => {
    state.params.chamber_type = e.target.value;
    if (state.countess) {
      state.countess = null; // chosen by hand, so there is nothing to put back
      $("[data-preset='countess_3']").classList.remove("active");
    }
    chamberPicked();
  });
  $("#depthInput").addEventListener("change", (e) => {
    const v = parseFloat(e.target.value);
    state.params.custom_depth_mm = v > 0 ? v : null;
    if (!(v > 0)) e.target.value = "";
    chamberPicked();
  });
  $("#gridModeSelect").addEventListener("change", (e) => {
    state.params.grid_mode = e.target.value;
    forgetDemoSettings();
    if (e.target.value === "free_fov") return;
    // Counted as a grid from now on, not as a Countess frame. A Countess 3 file is never anything else.
    if (!state.analysis?.calibration?.chamber_lock) state.frameScale = null;
    if (state.countess) {
      leaveCountess();
      rememberChamber();
      syncParamsUI();
      recomputeCounts();
    }
  });
  $("#minDiamInput").addEventListener("change", (e) => (state.params.min_cell_diameter_um = parseFloat(e.target.value) || 6));
  $("#maxDiamInput").addEventListener("change", (e) => (state.params.max_cell_diameter_um = parseFloat(e.target.value) || 34));
  $("#splitClumpsToggle").addEventListener("change", (e) => (state.params.split_clumps = e.target.checked));
  $("#gridSuppressToggle").addEventListener("change", (e) => (state.params.enable_grid_suppression = e.target.checked));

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
  $("#keepOpenToggle").addEventListener("change", (e) => { batch.keepOpen = e.target.checked; storeBatch(); renderBatch(); });
  // The file picker only opens from inside a tap handler, so nothing may be awaited before it.
  $("#nextPhotoBtn").addEventListener("click", (e) => (e.currentTarget.dataset.from === "phone" ? $("#nativeCameraInput").click() : openCamera()));

  canvas.addEventListener("wheel", onCanvasWheel, { passive: false });
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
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

/** Does Space belong to this control? A button clicked with the mouse keeps focus, but Space still pans. */
const spacePresses = (el) =>
  el?.tagName === "SUMMARY" || !!el?.matches?.("button:focus-visible, a:focus-visible, [role='button']:focus-visible");

/** Close the topmost thing that is open and put the focus back where it came from. */
function handleEscape() {
  if (isOpen("#cameraModal")) dismissCamera();
  else if (isOpen("#historyDrawer")) closeHistory();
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
  if (isCountess(state.params)) return "The Countess 3 chamber sets the scale. Choose another preset first.";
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
  Object.assign(state.params, { manual_px_per_micron: value, manualScaleSource: source, manualScaleRefDim: longSide(state.baseCanvas) });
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
  const badge = $("#dilutionHeroBadge");
  if (badge) badge.textContent = Number.isFinite(val) ? `${val}×${depth > 0 ? ` · ${depth} mm` : ""}` : "--";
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
  recomputeCounts();
}

const PRESETS = {
  standard_10x: { grid_mode: "single_square_1mm", min_cell_diameter_um: 6, max_cell_diameter_um: 34, sensitivity: 0.55 },
  full_3x3: { grid_mode: "full_grid_3mm", min_cell_diameter_um: 8, max_cell_diameter_um: 36, sensitivity: 0.55 },
  center_5x5: { grid_mode: "center_5x5_1mm", min_cell_diameter_um: 4, max_cell_diameter_um: 24, sensitivity: 0.55 },
  small_cells: { grid_mode: "single_square_1mm", min_cell_diameter_um: 4, max_cell_diameter_um: 18, sensitivity: 0.62 },
  large_cells: { grid_mode: "single_square_1mm", min_cell_diameter_um: 12, max_cell_diameter_um: 48, sensitivity: 0.50 },
  countess_3: {
    grid_mode: "free_fov", min_cell_diameter_um: 6, max_cell_diameter_um: 34, sensitivity: 0.55,
    chamber_type: "countess_3", dilution_factor: 1, custom_depth_mm: null,
  },
};

function applyPreset(key) {
  const had = !!state.countess;
  if (key !== "countess_3") leaveCountess();
  else if (!had) {
    state.countess = chamberSettings();
  }
  Object.assign(state.params, PRESETS[key]);
  forgetDemoSettings();
  rememberChamber();
  $$("[data-preset]").forEach((b) => b.classList.toggle("active", b.dataset.preset === key));
  syncParamsUI();
  if (had !== !!state.countess) recomputeCounts(); // chamber and dilution changed
}

const chamberSettings = () => {
  const { chamber_type, dilution_factor, custom_depth_mm = null } = state.params;
  return { chamber_type, dilution_factor, custom_depth_mm };
};

/** Put back the chamber, depth, and dilution used before the Countess 3 preset, except a dilution set since. */
function leaveCountess() {
  if (!state.countess) return;
  Object.assign(state.params, state.countess);
  state.countess = null;
  $("[data-preset='countess_3']").classList.remove("active");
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
    applyPreset("countess_3");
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
  recomputeCounts();
}

/* ---------- Settings a Demo Changes ---------- */

/**
 * The user's own settings from before a demo, for their next photo: { settings, countess, scale }. `settings` is
 * null once the user picks a grid or preset by hand.
 */
let beforeDemo = null;

function keepSettingsBeforeDemo() {
  const { grid_mode, manual_px_per_micron, manualScaleSource, manualScaleRefDim } = state.params;
  const kept = beforeDemo?.settings ? beforeDemo : {
    settings: { grid_mode, ...(state.countess && chamberSettings()) },
    countess: state.countess && { ...state.countess },
  };
  const scale = manualScaleSource === "typed" ? { manual_px_per_micron, manualScaleSource, manualScaleRefDim } : beforeDemo?.scale;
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
  $("[data-preset='countess_3']").classList.toggle("active", !!state.countess);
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
  $("[data-preset='countess_3']").classList.toggle("active", !!countess);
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

async function decodeFileToCanvas(file, maxSide = WORK_SIDE) {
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
  readable2d(c).drawImage(bmp, 0, 0, w, h);
  c.origWidth = bmp.width;
  c.origHeight = bmp.height;
  if (bmp.close) bmp.close();
  return c;
}

async function loadDemo(name) {
  setMode("brightfield");
  const token = ++viewJob;
  showAnalyzing(true);
  try {
    const { grid_mode } = DEMO_PRESETS.find((d) => d.name === name) || DEMO_PRESETS[0];
    const { params, squares, countess } = state.recordStash || state;
    const settings = countParams({ params: { ...params, ...countess, grid_mode, ...NO_MANUAL_SCALE }, squares });
    const { result, imageBuffer, width, height } = await runWorkerJob("demo", { name, params: settings });
    if (state.mode !== "brightfield" || token !== viewJob) return; // moved on while counting
    releaseRecord();
    keepSettingsBeforeDemo();
    leaveCountess();
    Object.assign(state.params, { grid_mode, ...NO_MANUAL_SCALE });
    const base = canvasFromRGBA(new Uint8ClampedArray(imageBuffer), width, height);
    showPhoto({ id: newId(), base, result, frameScale: null, name, saved: null, split: null });
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
    announceAnalysis(name, result.summary, result.calibration, result.quality);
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
const detectionKey = ({ dilution_factor, custom_depth_mm, selected_squares, manualScaleSource, manualScaleRefDim, ...rest }) =>
  JSON.stringify(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1)));

const fileStem = (file) => file.name.replace(/\.[^.]+$/, "");
const captureName = () => `Capture_${new Date().toTimeString().slice(0, 8).replace(/:/g, "")}`;

async function readPhoto(file) {
  let tiff, base;
  try {
    tiff = await decodeIfTIFF(file);
    base = tiff ? tiffToCanvas(tiff) : await decodeFileToCanvas(file);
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

/** Count one image. Does not touch the view. */
async function countCanvas(base, frameScale, { params: given, countess }) {
  const params = paramsForCanvas(given, base);
  const { width, height } = base;
  const origWidth = base.origWidth || width;
  const scale = frameScale || (countess ? countessScale(base, origWidth) : null);
  const locked = !!(base.countess3 && frameScale);
  // A Countess frame has a known scale and no counting grid.
  const used = scale ? { ...params, grid_mode: "free_fov", manual_px_per_micron: scale, enable_grid_suppression: false } : { ...params };
  if (locked) Object.assign(used, COUNTESS_CHAMBER);
  const read = () => ({ buffer: readable2d(base).getImageData(0, 0, width, height).data.buffer, width, height, params: used });
  const payload = read();
  const { result } = await runWorkerJob("analyze", payload, { transfer: [payload.buffer], reload: read });
  if (scale) {
    const { grid_mode, manual_px_per_micron, enable_grid_suppression } = params;
    Object.assign(result.params, { grid_mode, manual_px_per_micron, enable_grid_suppression });
    result.calibration.known_scale = true;
  }
  if (locked) result.calibration.chamber_lock = COUNTESS_CHAMBER.chamber_type;
  result.orig_width = origWidth;
  return result;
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
        const photo = await readers[i]();
        name = photo.name;
        const { base, frameScale } = photo;
        const result = await countCanvas(base, frameScale, settings);
        settings.params.manualScaleRefDim ??= longSide(base); // typed before any photo was open
        const counted = { id: newId(), base, result, frameScale, name, saved: null, from: goal === "show" ? "file" : from };
        last = counted; // from here on it is shown even if saving fails, so the count is never lost
        if (goal === "show") {
          counted.split = hadPhoto ? null : undefined;
          continue;
        }
        reserved = reserveName();
        if (reserved) counted.name = reserved.name;
        if (goal === "pool") {
          const blocker = poolBlocker({ analysis: result });
          if (blocker) {
            releaseName(reserved);
            if (reserved) counted.name = name;
            problems.push(blocker);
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
  if (last && (shown || kept) && (goal !== "pool" || kept === 0)) {
    announceAnalysis(last.name, last.result.summary, last.result.calibration, last.result.quality);
  }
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
  if (problems.length) return problems[0].startsWith("Could not open") ? problems[0] : `${goal === "show" ? "Not counted" : "Not saved"}: ${problems[0]}`;
  if (!last) return "Nothing to count";
  if (goal === "show") return `Counted in ${Math.round(last.result.timings_ms.total)} ms`;
  const s = last.result.summary;
  if (goal === "pool") {
    const p = poolReplicateRecords(pool.items);
    if (!p) return `Added ${last.name} · ${s.included_total} cells`;
    return `Added ${last.name} · ${s.included_total} cells · Mean of ${pool.items.length}: ${formatSci(p.summary.concentration_per_ml)}/mL`;
  }
  const v = viabilityOf(s);
  return `Saved ${last.name} · ${formatSci(s.concentration_per_ml)}/mL${v === null ? "" : ` · ${v.toFixed(0)}% live`}`;
}

/** Messages go to the viewfinder while the camera is open. */
function report(msg, ms) {
  if (isOpen("#cameraModal")) setCameraStatus(msg);
  else toast(msg, { ms });
}

function showPhoto({ id, base, result, frameScale, name, saved, notes, split, from = "file", adopt = false }) {
  $("#sampleNameInput").value = name;
  if (notes !== undefined) $("#notesInput").value = notes;
  if (split !== undefined) fillSplit(split);
  state.frameScale = frameScale;
  state.photoId = id;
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
    const result = await countCanvas(base, state.frameScale, countSettings());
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
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
    announceAnalysis(
      $("#sampleNameInput").value.trim() || "Sample",
      state.analysis.summary,
      state.analysis.calibration,
      state.analysis.quality
    );
  } catch (err) {
    if (token === viewJob) recountDue = null;
    toast(`Count failed: ${err.message}`);
  } finally {
    if (token === viewJob) showAnalyzing(false);
  }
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
    // Records saved before the depth override existed used the chamber's own depth.
    state.params = { ...state.params, custom_depth_mm: null, thresholds: {}, threshold_auto: {}, ...NO_MANUAL_SCALE, ...params };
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

  state.baseCanvas = baseCanvas;
  state.thumbnailB64 = makeThumbnailB64(baseCanvas, 160);
  state.imageB64 = baseCanvas.toDataURL("image/jpeg", 0.88);
  state.debugCanvases = {};
  for (const [k, layer] of Object.entries(result.debug_layers || {})) {
    state.debugCanvases[k] = grayLayerToCanvas(layer);
  }
  state.undoStack = [];
  state.redoStack = [];
  activePointers.clear();
  pinchState = null;
  endDrag();
  updateUndoButtons();

  $("#emptyStage").classList.add("hidden");
  $("#canvasViewport").classList.remove("hidden");
  $("#exportMenuBtn").disabled = false;
  $("#reanalyzeBtn").disabled = false;
  renderSaveButton();
  renderScopeProfiles();
  renderTwoTapBar();

  resizeCanvas();
  fitImageToCanvas();
  renderInspector({ syncFold: true });
  updateSeeding();
}

/** Count again from the cell list with the current dilution, chamber, squares, and gates. */
function resummarize() {
  const fluorescence = state.analysis.summary.fluorescence;
  const params = openPhotoParams();
  state.analysis.summary = summarizeCounts(
    state.analysis.cells,
    state.analysis.calibration,
    params,
    state.analysis.image_width,
    state.analysis.image_height
  );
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
  markDirty();
  renderInspector();
  updateSeeding();
  draw();
}

const CALC_OUTPUTS = [
  "#recipeCellVol", "#recipeMediaVol", "#recipeTotalCells", "#recipeTotalVol",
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
}

const LIVE_ONLY_BOXES = ["#seedLiveOnly", "#resuspLiveOnly", "#chromiumLiveOnly"];

/** A grayscale photo has no viability, so "live only" is off and says why. The choice returns with the next stained photo. */
function renderLiveOnly(grayscale) {
  for (const id of LIVE_ONLY_BOXES) {
    const box = $(id);
    if (!box) continue;
    const row = box.closest(".toggle-row") || box.parentElement;
    let note = row.querySelector(".live-only-note");
    if (grayscale && !box.disabled) {
      box.dataset.wanted = String(box.checked);
      box.checked = false;
      box.disabled = true;
    } else if (!grayscale && box.disabled) {
      box.checked = box.dataset.wanted !== "false";
      box.disabled = false;
    }
    if (grayscale && !note) {
      note = document.createElement("span");
      note.className = "muted live-only-note";
      note.textContent = "Grayscale: using total cells";
      row.append(note);
    } else if (!grayscale) note?.remove();
  }
}

/** Number in a field, or `fallback` when it is empty or below `min`. Zero is a valid entry. */
function fieldNumber(sel, fallback, min = 0) {
  const v = parseFloat($(sel)?.value);
  return Number.isFinite(v) && v >= min ? v : fallback;
}

const CHROMIUM_ACTIONS = { ready: "Ready", dilute: "Dilute", concentrate: "Concentrate", insufficient: "Too few cells" };

function updateSeeding() {
  if (!state.analysis) {
    clearCalculators("Open a slide");
    return;
  }
  const s = state.analysis.summary;
  if (s.fluorescence && !s.fluorescence.scale_known) {
    clearCalculators("Set the image scale");
    return;
  }
  const viability = s.fluorescence ? null : viabilityOf(s);
  if (!s.fluorescence) renderLiveOnly(isGrayscale(s));
  if (!s.fluorescence && state.analysis.calibration.scale_estimated === true) {
    clearCalculators("Align grid or run 2-Tap Scale first"); // volumes from a guessed scale can be off many times over
    return;
  }
  const liveOnly = (sel) => viability !== null && $(sel).checked;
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

  // 10x Genomics Chromium loading
  const cr = computeSingleCellLoading({
    concentration_per_ml: s.concentration_per_ml,
    viability_percent: viability, // null when unknown, never 100
    use_live_only: liveOnly("#chromiumLiveOnly"),
    target_recovery: parseInt($("#chromiumRecoveryInput").value, 10) || 10000,
    preset: $("#chromiumPresetSelect").value || "3p_v3.1",
    current_volume_ml: fieldNumber("#chromiumCurrentVolInput", 1.0),
    pellet_dead_volume_ul: fieldNumber("#chromiumDeadVolInput", 0),
  });
  const badge = $("#chromiumActionBadge");
  const action = cr.recommended_action;
  badge.textContent = CHROMIUM_ACTIONS[action] || action;
  badge.className = `status-text ${action === "ready" ? "pass" : action !== "insufficient" && cr.feasible ? "warn" : "fail"}`;
  // Volumes are for this stock as it is. When it has to be adjusted first, the text below has them.
  const loadable = cr.cell_suspension_ul > 0;
  $("#chromiumCellUl").textContent = loadable ? `${cr.cell_suspension_ul.toFixed(1)} µL` : "-- µL";
  $("#chromiumWaterUl").textContent = loadable ? `${cr.water_ul.toFixed(1)} µL` : "-- µL";
  const diluentLabel = $("#chromiumWaterUl").previousElementSibling;
  if (diluentLabel) diluentLabel.textContent = cr.diluent === "PBS" ? "PBS" : "Water";
  $("#chromiumStockConc").textContent = `${Math.round(cr.cells_per_ul).toLocaleString("en-US")} /µL`;
  $("#chromiumCellsToLoad").textContent = cr.cells_to_load.toLocaleString("en-US");
  $("#chromiumMultiplet").textContent = `${cr.estimated_multiplet_pct.toFixed(1)}%`;
  $("#chromiumGuidance").textContent = cr.recommendation_text;
  // With no cells there is no viability either, but not because the photo is grayscale.
  const isBlank = !s.fluorescence && s.included_total === 0;
  $("#chromiumWarnings").innerHTML = cr.warnings.filter((w) => !(isBlank && /grayscale/i.test(w))).map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("");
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

function renderInspector({ syncFold = false } = {}) {
  const a = state.analysis;
  if (!a) return;
  const s = a.summary;
  const q = a.quality || {};
  const cal = a.calibration;
  renderDilutionBadge(s.dilution_factor, s.chamber_depth_mm ?? chamberDepth(s.chamber_type, a.params.custom_depth_mm) ?? 0.1);
  if (s.fluorescence) {
    $("#qcAlertBanner")?.classList.add("hidden");
    $("#concValue").classList.remove("is-estimated");
    $("#scaleChip").classList.remove("is-estimated");
    renderFluorescenceInspector();
    return;
  }

  const { status: effectiveQc, scaleEstimated, checkScale, warnings } = effectiveQuality(a);
  const allWarnings = enrichDensityWarnings(warnings, s);

  $("#concValue").textContent = formatSci(s.concentration_per_ml);
  $("#concValue").classList.toggle("is-estimated", scaleEstimated);
  $("#concCI").textContent = Number.isFinite(s.concentration_ci95_high)
    ? `95% CI ${formatSci(s.concentration_ci95_low)} – ${formatSci(s.concentration_ci95_high)}`
    : "95% CI --";

  const alertBanner = $("#qcAlertBanner");
  const showAlert = scaleEstimated || effectiveQc === "fail";
  if (alertBanner) {
    alertBanner.classList.toggle("hidden", !showAlert);
    if (showAlert) {
      $("#qcAlertTitle").textContent = scaleEstimated ? "Grid not found" : "Unverified count";
      $("#qcAlertText").textContent = scaleEstimated
        ? "Grid not found. Tap 2-Tap Scale or drag grid to calibrate."
        : (allWarnings[0] || "Image quality failed QC. Verify focus and grid alignment.");
      const calBtn = $("#qcAlertCalBtn");
      calBtn.classList.toggle("hidden", !state.baseCanvas || !!scaleLock());
      calBtn.disabled = !state.baseCanvas;
    }
  }

  const viability = viabilityOf(s);
  const stained = !isGrayscale(s);
  const pct = Math.max(0, Math.min(100, viability ?? 0));
  $("#viabBarFill").style.width = `${pct.toFixed(1)}%`;
  $("#viabBar").style.visibility = viability !== null ? "" : "hidden";
  $("#viabValue").textContent = viability !== null ? `${pct.toFixed(1)}%` : "N/A";
  $("#viabNote").classList.toggle("hidden", viability !== null);
  $("#viabNote").textContent = s.included_total === 0 ? "No cells" : "Grayscale";

  $("#liveDot").classList.toggle("hidden", !stained);
  $("#liveLabel").textContent = stained ? "Live" : "Cells";
  $("#liveCount").textContent = stained ? s.included_live : s.included_total;
  $("#deadCount").textContent = stained ? s.included_dead : "--";
  $("#meanLabel").textContent = cal.is_partial_grid ? "Per mm²" : "Per sq";
  $("#meanPerSq").textContent = s.mean_per_large_square.toFixed(1);
  $("#poissonCV").textContent = s.included_total > 0 ? `${s.poisson_cv_percent.toFixed(1)}%` : "--";

  $("#scaleChip").textContent = scaleEstimated
    ? `${cal.px_per_micron.toFixed(2)} px/µm (est)`
    : `${cal.px_per_micron.toFixed(2)} px/µm`;
  $("#scaleChip").classList.toggle("is-estimated", scaleEstimated);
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
  $("#chamberLabel").textContent = chamberLabel(s.chamber_type, a.params.custom_depth_mm);

  renderScale();
  renderSquares(s, cal, stained);
  renderGridAlignControls();

  const qcBadge = $("#qcBadge");
  const qcFailLabel = scaleEstimated ? "Grid not found" : ((q.focus_score ?? 100) < 25 ? "Blurry" : "Fail");
  qcBadge.className = `status-text ${effectiveQc}`;
  qcBadge.textContent = effectiveQc === "pass"
    ? "Good"
    : effectiveQc === "warn"
      ? (checkScale ? "Check scale" : "Check")
      : qcFailLabel;

  const qcFold = $("#qcFold");
  if (effectiveQc === "fail") qcFold.open = true;
  else if (syncFold && effectiveQc === "pass") qcFold.open = false;

  const focusLabel = q.focus_score >= 80 ? "Sharp" : q.focus_score >= 25 ? "Fair" : "Soft";
  $("#qcFocus").textContent = `${focusLabel} (${(q.focus_score ?? 0).toFixed(0)})`;
  $("#qcGlare").textContent = `${((q.glare_ratio ?? 0) * 100).toFixed(1)}%`;
  $("#qcUniform").textContent = `${Math.round((q.illumination_uniformity ?? 0) * 100)}%`;
  $("#qcCal").textContent = calibrationSource(a);
  const diam = $("#qcMedianDiam");
  diam.textContent = formatMedianDiameterIQR(a.cells, stained);
  if (diam.previousElementSibling) diam.previousElementSibling.textContent = stained && s.included_live > 0 ? "Live Ø" : "Cell Ø";

  const wList = $("#warningsList");
  wList.innerHTML = "";
  $("#warningCount").textContent = allWarnings.length
    ? `${allWarnings.length} warning${allWarnings.length === 1 ? "" : "s"}` : "";
  allWarnings.forEach((w) => {
    const box = document.createElement("div");
    box.className = "warning-box";
    box.textContent = w;
    wList.appendChild(box);
  });
  renderPool();
}

/** Where the px/µm scale comes from. A scale the engine had to guess must not look like a choice. */
function calibrationSource({ calibration: cal, params }) {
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

/** Add a dilution recipe to the "High density" warning. 10 µL in 10 × (N - 1) µL is exact at every N. */
function enrichDensityWarnings(warnings, summary) {
  if (summary?.density_status !== "high" || !(summary.mean_per_large_square > 0)) return warnings;
  const mean = summary.mean_per_large_square;
  const extra = Math.max(2, Math.ceil(mean / 75));
  const unit = summary.is_partial_grid || summary.grid_mode === "free_fov" ? "mm²" : "sq";
  const total = Number((summary.dilution_factor * extra).toFixed(2));
  const hint = `Dilute ${extra}× more: 10 µL sample + ${10 * (extra - 1)} µL buffer, for about ${Math.round(mean / extra)}/${unit}. Then set the total dilution to ${total}×.`;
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
  const rect = $("#canvasViewport").getBoundingClientRect();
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
  state.autoFit = false;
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
  const isFl = !!state.analysis.summary.fluorescence;
  const drawSrc = isFl || underlay === "original" ? state.baseCanvas : (state.debugCanvases[underlay] || state.baseCanvas);

  ctx.save();
  ctx.translate(state.panX, state.panY);
  ctx.scale(state.zoom, state.zoom);
  ctx.imageSmoothingEnabled = state.zoom < 3;
  ctx.drawImage(drawSrc, 0, 0, imgW, imgH);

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

const scaleSettings = ({ manual_px_per_micron = null, manualScaleSource = null, manualScaleRefDim = null }) =>
  ({ manual_px_per_micron, manualScaleSource, manualScaleRefDim });

/**
 * Everything an edit can change: cells, the grid position, the scale set by hand, and the spillover settings.
 * With `recount`, also what a new count replaces.
 */
const editSnapshot = ({ recount = false } = {}) => JSON.parse(JSON.stringify({
  cells: state.analysis.cells, calibration: state.analysis.calibration, spillover: state.flSpillover,
  scale: scaleSettings(state.params), frameScale: state.frameScale, manualGridOverride: state.manualGridOverride,
  ...(recount && { counted: { quality: state.analysis.quality, params: state.analysis.params }, partialSquares: state.partialSquares }),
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
  const { cells, calibration, spillover, scale, frameScale, manualGridOverride, counted, partialSquares } = from.pop();
  to.push(editSnapshot({ recount: !!counted }));
  Object.assign(state.analysis, { cells, calibration, ...counted });
  Object.assign(state.params, scale);
  Object.assign(state, { frameScale, manualGridOverride });
  if (counted) state.partialSquares = partialSquares;
  const f = state.analysis.summary.fluorescence;
  if (f) {
    state.flSpillover = spillover;
    if (Object.keys(activeSpilloverCoeffs(f.channels)).length) compensateCells(cells, f.channels);
  }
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
    pushUndo();
    hit.is_live = !hit.is_live;
    hit.is_manual = true;
    recomputeCounts();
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
      was_clump_split: false, square_index: null, is_included: true, is_manual: true,
    });
    recomputeCounts();
  }
}

function onPointerDown(e) {
  if (!state.analysis) return;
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
    } else tip.innerHTML = `<strong>#${hit.id} · ${hit.is_live ? "Live" : "Dead"}</strong><br/><span class="mono">Ø ${hit.diameter_um.toFixed(1)} µm · ${(hit.confidence * 100).toFixed(0)}%</span>`;
    draw();
  } else if (state.hoverCellId !== null) {
    state.hoverCellId = null;
    tip.classList.add("hidden");
    draw();
  }
}

/** The system took the pointer (a call, a palm, a page gesture), so put a half-done drag back. */
function onPointerCancel(e) {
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

/** Auto-saved photos are replaced on save; everything else is saved as a new record. */
function renderSaveButton() {
  const btn = $("#saveSampleBtn");
  btn.textContent = !state.saved ? "Save" : state.dirty ? "Update" : "Saved";
  btn.disabled = !state.analysis || (!!state.saved && !state.dirty);
  const copyBtn = $("#copySummaryBtn");
  if (copyBtn) copyBtn.disabled = !state.analysis;
  const shareBtn = $("#shareSummaryBtn");
  if (shareBtn) shareBtn.disabled = !state.analysis;
}

async function copySummaryRow() {
  if (!state.analysis) return;
  const s = state.analysis.summary;
  const f = s.fluorescence;
  const viability = f ? null : viabilityOf(s);
  const hasConc = !f || f.scale_known;
  const hasSplit = viability !== null || (!f && s.included_total === 0);
  const est = !f && state.analysis.calibration?.scale_estimated === true ? " (est)" : "";
  // Spreadsheets run text that starts like a formula.
  const name = ($("#sampleNameInput").value.trim() || "Untitled").replace(/[\t\r\n]+/g, " ").replace(/^(?=[=+\-@])/, "'");
  const row = [
    name,
    hasConc ? `${Math.round(s.concentration_per_ml || 0)}${est}` : "",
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
    toast(est ? "Copied. The concentration is an estimate: grid not found" : "Copied to clipboard");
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
      toast(est ? "Copied. The concentration is an estimate: grid not found" : "Copied to clipboard");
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
  if (batch.on && !state.analysis && autoName() && document.activeElement !== next) next.value = autoName();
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
    if (!batch.on || state.analysis) return;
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
const pool = { on: false, items: [], ...readStored("sessionStorage", POOL_KEY) };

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

function findDuplicateWarnings(items) {
  const { compareConstellations } = benchAssist;
  if (typeof compareConstellations !== "function") return [];
  const isRepeat = (a, b) => {
    try {
      return !!a && !!b && !!compareConstellations(a, b)?.isDuplicate;
    } catch {
      return false;
    }
  };
  const warns = [];
  items.forEach((item, j) => {
    const i = items.findIndex((other, k) => k < j && isRepeat(other.fingerprint, item.fingerprint));
    if (i >= 0) warns.push(`Photo #${j + 1} shows the same cells as photo #${i + 1}. Remove one of them.`);
  });
  return warns;
}

function putInPool({ id, name, base, result }) {
  const blocker = poolBlocker({ analysis: result });
  if (blocker) {
    toast(blocker, { ms: 5000 });
    return false;
  }
  const { per_square, ...summary } = result.summary;
  const item = {
    id, name, summary,
    calibration: {
      scale_estimated: Boolean(result.calibration?.scale_estimated),
      scale_ambiguous: effectiveQuality(result).ambiguous,
      px_per_micron: result.calibration?.px_per_micron ?? null,
    },
    fingerprint: fingerprintOf(result),
    params: { custom_depth_mm: result.params.custom_depth_mm ?? null },
    thumbnail_b64: makeThumbnailB64(base, 160),
  };
  const at = pool.items.findIndex((x) => x.id === id);
  if (at >= 0) pool.items[at] = item;
  else {
    pool.items.push(item);
    $("#poolCard").open = true;
  }
  changePool();
  announcePool();
  return true;
}

let duplicateWarnings = null; // compared once per change of the pool, not on every edit of the open photo

function changePool() {
  duplicateWarnings = null;
  writeStored("sessionStorage", POOL_KEY, pool);
  renderPool();
}

const countKey = (s) => [s.included_live, s.included_dead, s.included_total, s.concentration_per_ml].join();

function renderPool() {
  $("#poolToggle").checked = pool.on;
  $("#cameraPoolToggle").checked = pool.on;
  const n = pool.items.length;
  const p = poolReplicateRecords(pool.items);
  duplicateWarnings ??= findDuplicateWarnings(pool.items);
  const allPoolWarnings = [...(p?.warnings || []), ...duplicateWarnings];
  $("#poolCount").textContent = n;
  $("#poolCount").classList.toggle("warn", !!allPoolWarnings.length);
  $("#poolBody").classList.toggle("hidden", !n);
  $("#savePoolBtn").classList.toggle("hidden", n < 2);
  $("#clearPoolBtn").classList.toggle("hidden", !n);

  const add = $("#addPoolBtn");
  const s = state.analysis?.summary;
  const currentBlocker = state.analysis ? poolBlocker({ analysis: state.analysis }) : "";
  const mine = pool.items.find((x) => x.id === state.photoId);
  const changed = mine && s && countKey(mine.summary) !== countKey(s);
  add.textContent = !mine ? "Add to pool" : changed ? "Update in pool" : "In pool";
  add.title = currentBlocker || "";
  add.disabled = !s || !!s.fluorescence || Boolean(currentBlocker) || (!!mine && !changed);
  if (!p) return;

  const chips = $("#poolChips");
  chips.innerHTML = replicateChips(p.replicates, true);
  chips.querySelectorAll("button").forEach((b, i) =>
    b.addEventListener("click", () => { pool.items.splice(i, 1); changePool(); })
  );
  $("#poolMean").textContent = `${formatSci(p.summary.concentration_per_ml)} /mL`;
  $("#poolCV").textContent = percentOr(p.summary.between_photo_cv_percent);
  $("#poolViab").textContent = percentOr(viabilityOf(p.summary), "N/A");
  $("#poolWarnings").innerHTML = allPoolWarnings.map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("");
}

const percentOr = (v, none = "--") => (v === null || v === undefined ? none : `${v.toFixed(1)}%`);

const replicateChips = (reps, removable = false) =>
  reps.map((r, i) =>
    `<span class="pool-chip mono ${r.is_outlier ? "outlier" : ""} ${removable ? "" : "static"}" title="${escapeHtml(r.name)}">#${i + 1} · ${r.total}${removable ? `<button aria-label="Remove #${i + 1}">×</button>` : ""}</span>`
  ).join("");

async function savePooled(records, meta) {
  const { summary, replicates } = poolReplicateRecords(records);
  const name = pooledName(records);
  stampSplit({ summary }, meta.split_ratio);
  await saveSampleRecord({
    ...meta,
    name,
    notes: [meta.notes, replicateNotes(replicates)].filter(Boolean).join("\n"),
    is_pooled: true,
    replicates,
    thumbnail_b64: records[0].thumbnail_b64,
    analysis: {
      image_width: 0, image_height: 0, cells: [], calibration: null, quality: null,
      summary, params: { custom_depth_mm: summary.custom_depth_mm },
    },
  });
  refreshHistoryCount();
  return name;
}

function bindPoolEvents() {
  ["#poolToggle", "#cameraPoolToggle"].forEach((id) =>
    $(id).addEventListener("change", (e) => {
      pool.on = e.target.checked;
      if (pool.on) $("#poolCard").open = true;
      changePool();
      renderCameraControls();
    })
  );
  $("#addPoolBtn").addEventListener("click", () =>
    putInPool({ id: state.photoId, name: $("#sampleNameInput").value.trim() || "Untitled", base: state.baseCanvas, result: state.analysis })
  );
  $("#clearPoolBtn").addEventListener("click", () => { pool.items = []; changePool(); });
  $("#savePoolBtn").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const items = [...pool.items];
      const name = await savePooled(items, sessionMeta());
      // Start empty for the next sample, but keep photos added while saving.
      pool.items = pool.items.filter((x) => !items.includes(x));
      changePool();
      // Saved with this pool, so the next count starts without them.
      if (state.recordStash) Object.assign(state.recordStash.meta, { notes: "", split_ratio: null });
      else if (!state.saved) {
        $("#notesInput").value = "";
        fillSplit(null);
      }
      toast(`Saved ${name}`);
    } catch (err) {
      toast(`Save error: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });
  $$("[data-squares]").forEach((b) => b.addEventListener("click", () => setSquares(quickSquares(b))));
}

/* ---------- History ---------- */

const history = { items: [], selected: new Set(), open: new Set(), poolOpen: false, poolToken: 0, fingerprints: new Map() };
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
  renderSaveButton();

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
      renderSaveButton();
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

function historyRow(item) {
  const row = document.createElement("div");
  row.className = `history-item ${item.is_pooled ? "is-pooled" : ""}`;
  const dt = item.created_at ? new Date(item.created_at).toLocaleString() : "No date";
  const s = item.analysis.summary;
  const pooledLine = item.is_pooled ? `<div class="history-stats">Pooled ${s.replicate_count} photos · CV ${percentOr(s.between_photo_cv_percent)}</div>` : "";
  row.innerHTML = `
    <label class="history-check-hit"><input class="history-check" type="checkbox" ${history.selected.has(item.id) ? "checked" : ""} aria-label="Select ${escapeHtml(item.name)}" /></label>
    ${item.thumbnail_b64 ? `<img class="history-thumb" src="${item.thumbnail_b64}" alt="" />` : `<div class="history-thumb"></div>`}
    <div class="history-meta">
      <div class="history-name">${escapeHtml(item.name)}</div>
      <div class="history-stats mono">${historyStats(item)}</div>
      ${pooledLine}
      <div class="history-stats">${dt}${item.project ? ` · ${escapeHtml(item.project)}` : ""}</div>
    </div>
    <button class="icon-btn" title="Delete" aria-label="Delete ${escapeHtml(item.name)}">✕</button>
    ${item.is_pooled && history.open.has(item.id) ? `<div class="history-detail"><div class="pool-chips">${replicateChips(item.replicates || [])}</div><p class="hint-text">${escapeHtml(item.notes)}</p></div>` : ""}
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
  row.addEventListener("click", () => {
    if (!item.is_pooled) {
      openHistoryRecord(item.id);
      return;
    }
    // A pooled record has no image of its own, so it opens in place.
    history.open[history.open.has(item.id) ? "delete" : "add"](item.id);
    row.replaceWith(historyRow(item));
  });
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
async function warnHistoryDuplicates(records, list) {
  const token = history.poolToken;
  const { fingerprints } = history;
  try {
    for (const { id } of records) {
      if (fingerprints.has(id)) continue;
      const record = await getSampleRecord(id);
      if (token !== history.poolToken) return;
      fingerprints.set(id, record && fingerprintOf(record.analysis));
    }
  } catch (err) {
    toast(`Could not check for repeated photos: ${err?.message || "database error"}`);
    return;
  }
  for (const w of findDuplicateWarnings(records.map(({ id }) => ({ fingerprint: fingerprints.get(id) })))) {
    list.insertAdjacentHTML("beforeend", `<div class="warning-box">${escapeHtml(w)}</div>`);
  }
}

function renderHistoryPool() {
  const box = $("#historyPool");
  history.poolToken++;
  box.classList.toggle("hidden", !history.poolOpen);
  if (!history.poolOpen) return;
  const records = selectedHistory().reverse(); // oldest first, so #1 is the first photo
  const blocked = records.find(poolBlocker);
  if (blocked) {
    const reason = poolBlocker(blocked);
    box.innerHTML = `<div class="muted">${escapeHtml(blocked.name)}: ${escapeHtml(reason)}${reason.endsWith(".") ? "" : "."}</div>`;
    return;
  }
  const { summary: s, replicates, warnings } = poolReplicateRecords(records);
  const name = pooledName(records);
  const viability = percentOr(viabilityOf(s), "N/A");
  box.innerHTML = `
    <div class="pool-banner-name">${escapeHtml(name)}</div>
    <div class="kv-list">
      <div class="kv-row"><span>Mean ± SD</span><span class="mono">${formatMeanSd(s)} /mL</span></div>
      <div class="kv-row"><span>Between-photo CV</span><span class="mono">${percentOr(s.between_photo_cv_percent)}</span></div>
      <div class="kv-row"><span>Pooled viability</span><span class="mono">${viability}</span></div>
    </div>
    <div class="warnings-list">${warnings.map((w) => `<div class="warning-box">${escapeHtml(w)}</div>`).join("")}</div>
    <div class="action-row"><button class="btn btn-primary">Save pooled</button><button class="btn btn-secondary">Copy</button></div>`;
  warnHistoryDuplicates(records, box.querySelector(".warnings-list"));
  const [save, copy] = box.querySelectorAll("button");
  save.addEventListener("click", async () => {
    save.disabled = true;
    const shared = (key) => (records.every((r) => r[key] === records[0][key]) ? records[0][key] : "");
    const splitOf = (r) => r.split_ratio ?? r.analysis.summary.split_ratio ?? null;
    const split_ratio = records.every((r) => splitOf(r) === splitOf(records[0])) ? splitOf(records[0]) : null;
    try {
      await savePooled(records, { project: shared("project"), operator: shared("operator"), notes: "", split_ratio });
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
    const text = `${name}: ${formatMeanSd(s)} cells/mL (mean ± SD, ${replicates.length} photos), CV ${percentOr(s.between_photo_cv_percent)}, viability ${viability}`;
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied");
    } catch {
      toast("Copy is blocked in this browser");
    }
  });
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
    $("[data-preset='countess_3']").classList.toggle("active", !!state.countess);
  }
  closeHistory();
  toast(`Loaded ${item.name}`);
}

const fileName = (name) => name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+$/, "") || "sample";
let shareInFlight = false;

async function triggerExport(kind) {
  if (!state.analysis) return;
  const isShareKind = kind === "share-csv" || kind === "share-pdf";
  if (isShareKind && shareInFlight) return;
  const { analysis, baseCanvas } = state;
  const sampleName = $("#sampleNameInput").value.trim() || "sample";
  const stem = fileName(sampleName);
  // The report keeps the name as typed. Only the file name is limited to safe characters.
  const meta = { ...recordMeta(), sampleName, created_at: state.saved?.created_at || analysis.created_at || null, spillover: analysis.params.spillover };
  const isEst = !analysis.summary?.fluorescence && analysis.calibration?.scale_estimated === true;
  if (isShareKind) shareInFlight = true;
  try {
    if (kind === "summary") {
      const csv = "\uFEFF" + buildSummaryCSV(analysis, meta);
      triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${stem}_summary.csv`);
    } else if (kind === "detections") {
      const csv = buildDetectionsCSV(analysis);
      triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${stem}_cells.csv`);
    } else if (kind === "png" && baseCanvas) {
      const ann = renderAnnotatedCanvas(baseCanvas, analysis);
      ann.toBlob((blob) => { if (blob) triggerDownload(blob, `${stem}_annotated.png`); }, "image/png");
    } else if (kind === "pdf") {
      const blob = await buildPDFBlob(baseCanvas, analysis, meta);
      triggerDownload(blob, `${stem}_report.pdf`);
    } else if (kind === "share-csv") {
      const csv = "\uFEFF" + buildSummaryCSV(analysis, meta);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const text = buildShareSummaryText(analysis, meta);
      const res = await shareOrDownloadFile(blob, `${stem}_summary.csv`, { title: `CytoCount: ${sampleName}`, text });
      if (res.method === "share") {
        toast(isEst ? "Shared CSV (estimated concentration: grid not found)" : "Shared CSV");
      } else if (res.method !== "cancelled") {
        toast(isEst ? "Native share unavailable here; downloaded CSV (est)" : "Native share unavailable here; downloaded CSV");
      }
    } else if (kind === "share-pdf") {
      const blob = await buildPDFBlob(baseCanvas, analysis, meta);
      const text = buildShareSummaryText(analysis, meta);
      const res = await shareOrDownloadFile(blob, `${stem}_report.pdf`, { title: `CytoCount Report: ${sampleName}`, text });
      if (res.method === "share") {
        toast(isEst ? "Shared PDF (estimated concentration: grid not found)" : "Shared PDF report");
      } else if (res.method !== "cancelled") {
        toast("Native share unavailable here; downloaded PDF report");
      }
    } else if (kind === "email") {
      const { url } = buildEmailExport(analysis, meta);
      openMailto(url);
      toast(isEst ? "Opened email draft (estimated concentration: grid not found)" : "Opened email draft");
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
  let frameW = 0;
  let frameH = 0;

  try {
    for (let i = 1; i <= totalFrames; i++) {
      if (zSweepAborted || $("#cameraModal").classList.contains("hidden")) return;
      const msg = `Focus sweep ${i}/${totalFrames}`;
      setCameraStatus(msg);
      setCameraFocusHud({ visible: true, pill: msg, score: "Turn fine focus", progress: Math.round((i / totalFrames) * 100), tone: "locking" });
      const cap = captureVideoFrame(video, 1200);
      if (!cap) throw new Error("the camera stopped");
      frameW = cap.width;
      frameH = cap.height;
      frames.push({ rgba: new Uint8ClampedArray(cap.rgba), width: frameW, height: frameH });
      if (i < totalFrames) await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (zSweepAborted || frames.length < 2) return;

    setCameraStatus("Fusing focus stack…");
    setCameraFocusHud({ visible: true, pill: "Fusing focus stack…", score: `${frames.length} planes`, progress: 100, tone: "ready" });
    await new Promise((r) => setTimeout(r, 20));
    if (zSweepAborted) return;

    const fused = fuseFocusStack(frames, frameW, frameH);
    const fusedCanvas = canvasFromRGBA(fused.rgba, fused.width, fused.height);
    zSweepActive = false;
    const sweepMsg = fused.warning || `Focus sweep fused (${fused.frame_count} planes)`;
    if (fused.warning) toast(fused.warning, { ms: 5000 });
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

function announceAnalysis(sampleName, summary, calibration = null, quality = null) {
  if (!voice.on || !summary) return;
  const isBf = !summary.fluorescence;
  announcer.speak(formatSpokenSummary({
    sampleName, calibration,
    summary: isBf && viabilityOf(summary) === null ? { ...summary, viability_available: false } : summary,
    quality: isBf && quality ? { ...quality, qc_status: effectiveQuality({ quality, calibration, summary }).status } : quality,
  }));
}

function announcePool() {
  if (!voice.on || !pool.items.length) return;
  const p = poolReplicateRecords(pool.items);
  if (!p) return;
  const viab = viabilityOf(p.summary);
  announcer.speak(formatSpokenSummary({
    sampleName: $("#sampleNameInput").value.trim(),
    poolSummary: {
      count: pool.items.length,
      mean_concentration_per_ml: p.summary.concentration_per_ml,
      viability_percent: viab,
      viability_available: viab !== null,
    },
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
  "flSpillover",
];
const parkedSessions = {
  fluorescence: {
    analysis: null, baseCanvas: null, thumbnailB64: null, imageB64: null, debugCanvases: {},
    undoStack: [], redoStack: [], params: defaultFluorescenceParams(), frameScale: null, sampleName: "Sample 1",
    photoId: null, saved: null, dirty: false, countess: null, squares: { ...SQUARE_DEFAULTS },
    partialSquares: null, recordStash: null, manualGridOverride: null, flSpillover: {},
  },
};

function setMode(mode) {
  if (mode === state.mode) return;
  beginFluorescenceJob();
  showAnalyzing(false);
  endDrag();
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

/** Reflect whether the current mode has a counted image. */
function showSession() {
  const has = !!state.analysis;
  $("#emptyStage").classList.toggle("hidden", has);
  $("#canvasViewport").classList.toggle("hidden", !has);
  $("#exportMenuBtn").disabled = !has;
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
    renderInspector({ syncFold: true });
    updateSeeding();
  } else {
    $("#qcAlertBanner")?.classList.add("hidden");
    $("#concValue").classList.remove("is-estimated");
    $("#scaleChip").classList.remove("is-estimated");
    ["#concValue", "#flTotal"].forEach((id) => ($(id).textContent = "--"));
    $("#concCI").textContent = "95% CI --";
    $("#flStrip").innerHTML = "";
    $("#flCombos").innerHTML = "";
    $("#flWarnings").innerHTML = "";
    updateSeeding();
    renderBatch();
    renderPool();
  }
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
const isChannel = (slot) => FL_CHANNELS.some((c) => c.key === slot);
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
  runPhotos(queue.map(({ file }) => () => readPhoto(file)), { names: queue.map(({ file }) => fileStem(file)) });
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
  const keys = FL_CHANNELS.map((c) => c.key).filter((k) => fl.channels[k]);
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
      params: { ...params, white_levels, thresholds: effectiveThresholds(), px_per_micron: fl.pxPerUm ? (fl.pxPerUm * width) / ref.origWidth : null },
    });
    if (token !== flJob) return;
    markDirty();
    showFluorescence(result, signals);
    toast(`Counted in ${Math.round(result.timings_ms.total)} ms`);
    const mismatch = controlScaleWarning();
    if (mismatch) toast(mismatch, { ms: 7000 });
    announceAnalysis(
      $("#sampleNameInput").value.trim() || "Fluorescence",
      state.analysis.summary,
      state.analysis.calibration,
      state.analysis.quality
    );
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
    announceAnalysis(
      "fluorescence_sample",
      state.analysis.summary,
      state.analysis.calibration,
      state.analysis.quality
    );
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
  const [r, g, b] = FL_CHANNELS.find((c) => c.key === key).color;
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
  $("#concValue").textContent = f.scale_known ? formatSci(s.concentration_per_ml) : "--";
  $("#concCI").textContent = f.scale_known && f.total
    ? `95% CI ${formatSci(s.concentration_ci95_low)} – ${formatSci(s.concentration_ci95_high)}`
    : "95% CI --";
  $("#flTotalCaption").textContent = f.has_brightfield ? "Cells" : "Labeled cells";
  $("#flTotal").textContent = f.total;

  $("#scaleChip").textContent = f.scale_known ? `${a.calibration.px_per_micron.toFixed(2)} px/µm` : "No scale";
  $("#timingChip").textContent = a.timings_ms?.total ? `${Math.round(a.timings_ms.total)} ms` : "Saved";
  const gt = $("#demoGtChip");
  gt.classList.toggle("hidden", !a.demo_meta);
  if (a.demo_meta) gt.textContent = `Ref ${a.demo_meta.gt_count} (${a.demo_meta.gfp_percent.toFixed(0)}% G, ${a.demo_meta.rfp_percent.toFixed(0)}% R)`;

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
  const stat = (dot, label, v) =>
    `<div class="stat-item"><span class="stat-label">${dot}${label}</span><span class="stat-num mono">${f.total ? pctText(v.percent) : "--"}</span><span class="stat-sub mono">${v.positive}</span></div>`;
  let html = f.channels.map((k) => stat(`<span class="ch-dot ${k}"></span>`, `${k}+`, f.by_channel[k])).join("");
  if (f.channels.length === 2) html += stat("", "Double+", f.coexpression[0]);
  $("#flStrip").innerHTML = html;
  const rows = f.channels.length > 2 ? f.coexpression.map((c) => [comboName(f, c), c]) : [];
  if (f.has_brightfield) rows.push(["Unlabeled", f.negative]);
  $("#flCombos").innerHTML = rows
    .map(([label, v]) => `<div class="kv-row"><span>${label}</span><span class="mono">${pctText(v.percent)} (${v.positive})</span></div>`)
    .join("");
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
    item.innerHTML = `
      <div class="threshold-head">
        <span class="ch-dot ${key}"></span><span>${FL_CHANNELS.find((c) => c.key === key).label}</span>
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
  const { bf, channels, visible, savedView } = state.fl;
  const list = $("#channelList");
  list.innerHTML = "";
  const rows = [{ key: "BF", label: "Brightfield", image: bf }, ...FL_CHANNELS.map((c) => ({ key: c.key, label: c.label, image: channels[c.key] }))];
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
  const est = item.analysis.calibration?.scale_estimated === true ? " (est)" : "";
  if (!f) return `${formatSci(item.concentration_per_ml)} /mL${est} · ${percentOr(viabilityOf(item.analysis.summary), "N/A")}`;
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

init();

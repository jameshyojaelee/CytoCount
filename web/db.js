/**
 * CytoCount: local IndexedDB History Store (100% client-side & offline).
 */

const DB_NAME = "CytoCountDB";
const DB_VERSION = 1;
const STORE_NAME = "samples";

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("created_at", "created_at", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// randomUUID needs a secure context, which a phone on the lab network over http does not have.
export const newId = () =>
  crypto.randomUUID ? crypto.randomUUID() : `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

/**
 * Ask the browser not to clear History when storage runs low. Resolves to true only when granted.
 * Browsers without the API (or that refuse it) resolve to false; History works either way.
 */
export async function requestPersistentStorage() {
  try {
    if (!navigator.storage?.persist) return false;
    return (await navigator.storage.persisted?.()) || (await navigator.storage.persist());
  } catch {
    return false;
  }
}

// ---------- Damaged records ----------

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v) => (v === null || v === undefined ? "" : String(v));

/** ISO time, or "" when the stored value is not a date. */
const isoDate = (v) => {
  const d = typeof v === "string" || typeof v === "number" || v instanceof Date ? new Date(v) : new Date(NaN);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
};

const summaryIsReadable = (s) =>
  isObject(s) && Number.isFinite(s.concentration_per_ml) &&
  (!s.fluorescence || (Array.isArray(s.fluorescence.channels) &&
    s.fluorescence.channels.every((k) => Number.isFinite(s.fluorescence.by_channel?.[k]?.percent))));

/**
 * A record that is safe to list and export. One without a readable summary keeps its name and date,
 * gets an empty summary, and is marked `is_corrupt`, so it stays visible and can be deleted.
 */
export function normalizeRecord(rec) {
  if (!isObject(rec) || rec.id === undefined || rec.id === null) return null;
  const analysis = isObject(rec.analysis) ? rec.analysis : {};
  const ok = summaryIsReadable(analysis.summary);
  const out = {
    ...rec,
    created_at: isoDate(rec.created_at),
    name: text(rec.name) || "Untitled",
    project: text(rec.project), operator: text(rec.operator), notes: text(rec.notes),
    replicates: Array.isArray(rec.replicates) ? rec.replicates.filter(isObject) : null,
    analysis: { ...analysis, params: isObject(analysis.params) ? analysis.params : {}, summary: ok ? analysis.summary : {} },
  };
  if (!ok) Object.assign(out, { is_corrupt: true, concentration_per_ml: null, viability_percent: null });
  return out;
}

/** Whether spillover compensation changed any cell. Compensated cells keep their raw values in `fl_raw`. */
export const isCompensated = ({ cells, summary }) =>
  Array.isArray(cells) && (summary?.fluorescence?.channels || []).some((k) => cells.some((c) => c?.fl_raw && c.fl_raw[k] !== c.fl?.[k]));

/** Whether a normalized record holds everything needed to show its photo again. */
const canOpen = (rec) =>
  !rec.is_corrupt && (rec.is_pooled || (Array.isArray(rec.analysis.cells) && rec.analysis.image_width > 0 &&
    rec.analysis.image_height > 0 && isObject(rec.analysis.calibration) && isObject(rec.analysis.quality)));

/** Saves a count. Pass `id` and `created_at` of an existing record to replace it. */
export async function saveSampleRecord({
  id, created_at, name, project, operator, notes, analysis, thumbnail_b64, image_b64, is_pooled = false, replicates = null,
}) {
  const db = await openDB();
  const s = analysis.summary;
  const record = {
    id: id || newId(),
    created_at: created_at || new Date().toISOString(),
    name: name || "Untitled",
    project: project || "",
    operator: operator || "",
    notes: notes || "",
    concentration_per_ml: s.concentration_per_ml,
    viability_percent: s.viability_percent,
    live_count: s.included_live,
    dead_count: s.included_dead,
    dilution_factor: s.dilution_factor,
    thumbnail_b64: thumbnail_b64 || null,
    image_b64: image_b64 || null,
    is_pooled,
    replicates,
    analysis: {
      image_width: analysis.image_width,
      image_height: analysis.image_height,
      orig_width: analysis.orig_width || null,
      cells: analysis.cells,
      calibration: analysis.calibration,
      quality: analysis.quality,
      summary: analysis.summary,
      params: analysis.params,
      timings_ms: analysis.timings_ms || {},
    },
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

/** Runs `visit` on every stored record. Walks the store, because the date index skips undated records. */
async function eachRecord(visit) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve();
      try {
        visit(cursor.value);
      } catch (err) {
        console.warn("Skipped an unreadable History record:", err);
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

/** All records, newest first, without the full images and cell lists (those stay on disk until opened). */
export async function listSampleRecords() {
  const items = [];
  await eachRecord((value) => {
    const rec = normalizeRecord(value);
    if (!rec) return;
    delete rec.image_b64;
    rec.analysis.is_compensated = isCompensated(rec.analysis); // exports need this after the cells are dropped
    rec.analysis.cells = null;
    items.push(rec);
  });
  return items.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
}

/**
 * All of History as a JSON string, for a backup file. Records are copied as stored, damaged ones too.
 * Full photos are left out unless asked for: a long History with photos can exceed browser memory.
 */
export async function exportDatabaseJSON({ includeThumbnails = true, includeImages = false } = {}) {
  const parts = [];
  await eachRecord((value) => {
    const rec = { ...value };
    if (!includeThumbnails) delete rec.thumbnail_b64;
    if (!includeImages) delete rec.image_b64;
    parts.push(JSON.stringify(rec, (_, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v)));
  });
  const head = JSON.stringify({
    app: "CytoCount", format_version: 1, database: DB_NAME, database_version: DB_VERSION,
    exported_at: new Date().toISOString(), record_count: parts.length,
    includes_thumbnails: includeThumbnails, includes_images: includeImages,
  });
  return `${head.slice(0, -1)},"records":[${parts.join(",\n")}]}`;
}

export function filterSampleRecords(items, query = "") {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((r) => [r.name, r.project, r.operator, r.notes].some((v) => text(v).toLowerCase().includes(q)));
}

/** One full record, or null when it is missing or too damaged to open. */
export async function getSampleRecord(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(id);
    req.onsuccess = () => {
      const rec = normalizeRecord(req.result);
      if (!rec || !canOpen(rec)) return resolve(null);
      // The view keeps only `analysis`, so exports from it can still state when the count was made.
      if (rec.created_at) rec.analysis.created_at = rec.created_at;
      resolve(rec);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function countSampleRecords() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteSampleRecord(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

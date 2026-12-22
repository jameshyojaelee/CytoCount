/**
 * CytoCount — Local IndexedDB History Store (100% client-side & offline).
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

/** All records, newest first, without the full images and cell lists (those stay on disk until opened). */
export async function listSampleRecords() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const items = [];
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).index("created_at").openCursor(null, "prev");
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve(items);
      const { image_b64, ...rec } = cursor.value;
      items.push({ ...rec, analysis: { ...rec.analysis, cells: null } });
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export function filterSampleRecords(items, query = "") {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((r) => [r.name, r.project, r.operator, r.notes].some((v) => (v || "").toLowerCase().includes(q)));
}

export async function getSampleRecord(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result || null);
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

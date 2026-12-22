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

export async function saveSampleRecord({ name, project, operator, notes, analysis, thumbnail_b64, image_b64 }) {
  const db = await openDB();
  const s = analysis.summary;
  const record = {
    id: crypto.randomUUID ? crypto.randomUUID() : `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    created_at: new Date().toISOString(),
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
    analysis: {
      image_width: analysis.image_width,
      image_height: analysis.image_height,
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
    tx.onerror = () => reject(tx.error);
  });
}

export async function listSampleRecords(query = "") {
  const db = await openDB();
  const q = query.trim().toLowerCase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      let items = req.result || [];
      items.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
      if (q) {
        items = items.filter((r) =>
          (r.name || "").toLowerCase().includes(q) ||
          (r.project || "").toLowerCase().includes(q) ||
          (r.operator || "").toLowerCase().includes(q) ||
          (r.notes || "").toLowerCase().includes(q)
        );
      }
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteSampleRecord(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

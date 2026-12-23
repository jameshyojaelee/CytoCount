/**
 * CytoCount Web Worker: runs CV analysis off the main UI thread.
 * Every job gets exactly one reply, { id, ok: true, ... } or { id, ok: false, error }.
 */
import { analyzeRGBA, generateSyntheticSlide, DEMO_PRESETS } from "./cv-core.js";
import { FLUORESCENCE_TASKS, runFluorescenceTask } from "./fluorescence.js";

/** Buffers to move instead of copy. Listing one twice would make postMessage throw. */
const debugBuffers = (res) =>
  Object.values(res.debug_layers || {}).map((layer) => layer?.gray?.buffer).filter(Boolean);
const unique = (buffers) => [...new Set(buffers)];

function runTask(type, payload) {
  if (type === "analyze") {
    const { buffer, width, height, params } = payload;
    if (!(width > 0 && height > 0) || buffer?.byteLength !== width * height * 4) {
      throw new Error("Image data does not match its size.");
    }
    const result = analyzeRGBA(new Uint8ClampedArray(buffer), width, height, params, true);
    return { reply: { result }, transfer: debugBuffers(result) };
  }
  if (type === "demo") {
    const preset = DEMO_PRESETS.find((d) => d.name === payload.name) || DEMO_PRESETS[0];
    const slide = generateSyntheticSlide(preset);
    const result = analyzeRGBA(slide.rgba, slide.width, slide.height, { ...payload.params, grid_mode: preset.grid_mode }, true);
    result.demo_meta = slide.meta;
    return {
      reply: { result, imageBuffer: slide.rgba.buffer, width: slide.width, height: slide.height },
      transfer: [slide.rgba.buffer, ...debugBuffers(result)],
    };
  }
  if (FLUORESCENCE_TASKS.has(type)) {
    const { data, transfer } = runFluorescenceTask(type, payload);
    return { reply: { data }, transfer };
  }
  throw new Error(`Unknown task: ${type}`);
}

self.onmessage = (e) => {
  const { id, type, payload } = e.data || {};
  try {
    const { reply, transfer } = runTask(type, payload || {});
    self.postMessage({ id, ok: true, ...reply }, unique(transfer));
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};

/**
 * CytoCount Web Worker: runs CV analysis off the main UI thread.
 * Every job gets exactly one reply, { id, ok: true, ... } or { id, ok: false, error }.
 *
 *   analyze          { buffer, width, height, params, imageId?, returnDebug? } -> { result }
 *   demo             { name, params, imageId?, returnDebug? } -> { result, imageBuffer, width, height }
 *   recount          { imageId, params, returnDebug? } -> { result } or { cacheMiss: true }
 *   get_debug_layer  { imageId, layer } -> { layer: { width, height, gray } | null } or { cacheMiss: true }
 *   fuse_focus_stack { frames: [{ rgba, width, height }], options? } -> { data } as fuseFocusStackRGBA returns it
 *
 * A photo counted with an `imageId` can be counted again with other settings without sending its pixels. Only the last
 * such photo is kept. After { cacheMiss: true }, send it with `analyze`: another photo took its place, or the new
 * settings need the photo at another size. Debug layers are large, so they come only when asked for.
 */
import { analyzeInStages, buildDebugLayer, generateSyntheticSlide, DEMO_PRESETS } from "./cv-core.js";
import { FLUORESCENCE_TASKS, runFluorescenceTask } from "./fluorescence.js";
import * as FocusStack from "./focus-stack.js";

/** The stages { imageId, s1, s2 } of the last photo that was counted with an `imageId`. */
let cached = null;

/** Buffers to move instead of copy. Listing one twice would make postMessage throw. */
const debugBuffers = (res) =>
  Object.values(res.debug_layers || {}).map((layer) => layer?.gray?.buffer).filter(Boolean);
const unique = (buffers) => [...new Set(buffers)];

/** Callers read either the reply itself or its `data`. */
const inBoth = (reply, transfer = []) => ({ reply: { ...reply, data: reply }, transfer });
const cacheMiss = () => inBoth({ cacheMiss: true });
const isCached = (imageId) => imageId != null && cached?.imageId === imageId;

function count(rgba, width, height, { params, imageId, returnDebug = false }) {
  if (imageId != null) cached = null; // frees the last photo before the next one needs the memory
  const { result, s1, s2 } = analyzeInStages(rgba, width, height, params, returnDebug);
  if (imageId != null) cached = { imageId, s1, s2 };
  return result;
}

function runTask(type, payload) {
  if (type === "analyze") {
    const { buffer, width, height } = payload;
    if (!(width > 0 && height > 0) || buffer?.byteLength !== width * height * 4) {
      throw new Error("Image data does not match its size.");
    }
    const result = count(new Uint8ClampedArray(buffer), width, height, payload);
    return { reply: { result }, transfer: debugBuffers(result) };
  }
  if (type === "recount") {
    if (!isCached(payload.imageId)) return cacheMiss();
    const { s1: { width, height } } = cached;
    const again = analyzeInStages(null, width, height, payload.params, payload.returnDebug ?? false, cached);
    if (!again) return cacheMiss();
    cached = { imageId: payload.imageId, s1: again.s1, s2: again.s2 };
    return { reply: { result: again.result }, transfer: debugBuffers(again.result) };
  }
  if (type === "get_debug_layer") {
    if (!isCached(payload.imageId)) return cacheMiss();
    const layer = buildDebugLayer(cached.s1, cached.s2, payload.layer);
    return inBoth({ layer }, layer ? [layer.gray.buffer] : []);
  }
  if (type === "demo") {
    const preset = DEMO_PRESETS.find((d) => d.name === payload.name) || DEMO_PRESETS[0];
    const slide = generateSyntheticSlide(preset);
    const result = count(slide.rgba, slide.width, slide.height, { ...payload, params: { ...payload.params, grid_mode: preset.grid_mode } });
    result.demo_meta = slide.meta;
    return {
      reply: { result, imageBuffer: slide.rgba.buffer, width: slide.width, height: slide.height },
      transfer: [slide.rgba.buffer, ...debugBuffers(result)],
    };
  }
  if (type === "fuse_focus_stack") {
    const { frames, options } = payload;
    const fused = FocusStack.fuseFocusStackRGBA
      ? FocusStack.fuseFocusStackRGBA(frames, options)
      : FocusStack.fuseFocusStack(frames, frames?.[0]?.width, frames?.[0]?.height, options);
    return { reply: { data: fused }, transfer: [fused.rgba.buffer] };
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

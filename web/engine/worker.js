/**
 * CytoCount Web Worker — Runs CV analysis off the main UI thread.
 */
import { analyzeRGBA, generateSyntheticSlide, DEMO_PRESETS } from "./cv-core.js";
import { FLUORESCENCE_TASKS, runFluorescenceTask } from "./fluorescence.js";

self.onmessage = (e) => {
  const { id, type, payload } = e.data;
  try {
    if (type === "analyze") {
      const rgba = new Uint8ClampedArray(payload.buffer);
      const res = analyzeRGBA(rgba, payload.width, payload.height, payload.params, true);
      // Transfer debug layer buffers zero-copy
      const transfer = [];
      for (const layer of Object.values(res.debug_layers || {})) {
        if (layer?.gray?.buffer) transfer.push(layer.gray.buffer);
      }
      self.postMessage({ id, ok: true, result: res }, transfer);
    } else if (type === "demo") {
      const preset = DEMO_PRESETS.find((d) => d.name === payload.name) || DEMO_PRESETS[0];
      const slide = generateSyntheticSlide(preset);
      const mergedParams = { ...payload.params, grid_mode: preset.grid_mode };
      const res = analyzeRGBA(slide.rgba, slide.width, slide.height, mergedParams, true);
      res.demo_meta = slide.meta;
      const transfer = [slide.rgba.buffer];
      for (const layer of Object.values(res.debug_layers || {})) {
        if (layer?.gray?.buffer) transfer.push(layer.gray.buffer);
      }
      self.postMessage(
        { id, ok: true, result: res, imageBuffer: slide.rgba.buffer, width: slide.width, height: slide.height },
        transfer
      );
    } else if (FLUORESCENCE_TASKS.has(type)) {
      const { data, transfer } = runFluorescenceTask(type, payload);
      self.postMessage({ id, ok: true, data }, transfer);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};

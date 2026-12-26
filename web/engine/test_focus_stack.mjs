/**
 * Verification suite for web/engine/focus-stack.js
 *
 * Run with:
 *   node --check web/engine/focus-stack.js && node web/engine/test_focus_stack.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  computeFrameSharpness,
  computeFrameMotion,
  createAutoSnapMonitor,
  pickSharpestFrame,
  fuseFocusStack,
  fuseFocusStackRGBA,
} from "./focus-stack.js";
import { analyzeRGBA, generateSyntheticSlide } from "./cv-core.js";

// ---------- Synthetic Microscopy Image Generators ----------

/** Deterministic PRNG (Mulberry32) so tests are 100% reproducible. */
function makeRng(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Draw a synthetic brightfield cell (dark refractive rim + bright/stained core). */
function drawCell(rgba, w, h, cx, cy, radius, dead = false) {
  const rOuter = Math.ceil(radius + 3);
  const y0 = Math.max(0, Math.floor(cy - rOuter));
  const y1 = Math.min(h - 1, Math.ceil(cy + rOuter));
  const x0 = Math.max(0, Math.floor(cx - rOuter));
  const x1 = Math.min(w - 1, Math.ceil(cx + rOuter));

  for (let y = y0; y <= y1; y++) {
    const dy = y - cy;
    const rowOff = y * w;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dist = Math.hypot(dx, dy);
      if (dist > radius + 2.5) continue;

      const p = (rowOff + x) << 2;
      let r = rgba[p];
      let g = rgba[p + 1];
      let b = rgba[p + 2];

      if (dist <= radius * 0.72) {
        if (dead) {
          // Trypan-blue stained dead cell interior
          r = 55;
          g = 78;
          b = 148;
        } else {
          // Bright refractive live cell center
          r = 238;
          g = 240;
          b = 242;
        }
      } else if (dist <= radius * 1.05) {
        // Crisp dark cell membrane rim
        r = dead ? 35 : 52;
        g = dead ? 48 : 56;
        b = dead ? 95 : 62;
      } else {
        // Bright phase halo outside rim
        const t = 1 - (dist - radius * 1.05) / (radius * 0.25 + 1.5);
        const boost = Math.max(0, t) * 28;
        r = Math.min(255, r + boost);
        g = Math.min(255, g + boost);
        b = Math.min(255, b + boost);
      }

      rgba[p] = Math.round(r);
      rgba[p + 1] = Math.round(g);
      rgba[p + 2] = Math.round(b);
      rgba[p + 3] = 255;
    }
  }
}

/** Fill uniform brightfield background (optional dark eyepiece vignette). */
function createBackground(w, h, bgLuma = 205, eyepieceVignette = false) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  const cx = (w - 1) * 0.5;
  const cy = (h - 1) * 0.5;
  const maxR = Math.min(w, h) * 0.43;

  for (let y = 0; y < h; y++) {
    const dy = y - cy;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const p = (rowOff + x) << 2;
      let v = bgLuma;
      if (eyepieceVignette) {
        const dist = Math.hypot(x - cx, dy);
        if (dist > maxR) {
          v = 4; // Pitch-dark microscope eyepiece rim
        }
      }
      rgba[p] = v;
      rgba[p + 1] = v;
      rgba[p + 2] = v;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

/** Separable Gaussian blur on RGBA for synthesizing optical defocus. */
function gaussianBlurRGBA(src, w, h, sigma) {
  if (sigma <= 0.1) return new Uint8ClampedArray(src);
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    const v = Math.exp(-(k * k) / (2 * sigma * sigma));
    kernel[k + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(w * h * 3);
  const dst = new Uint8ClampedArray(w * h * 4);

  // Horizontal
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
        const p = (row + sx) << 2;
        const wk = kernel[k + radius];
        r += src[p] * wk;
        g += src[p + 1] * wk;
        b += src[p + 2] * wk;
      }
      const o = (row + x) * 3;
      tmp[o] = r;
      tmp[o + 1] = g;
      tmp[o + 2] = b;
    }
  }

  // Vertical
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = y + k < 0 ? 0 : y + k >= h ? h - 1 : y + k;
        const o = (sy * w + x) * 3;
        const wk = kernel[k + radius];
        r += tmp[o] * wk;
        g += tmp[o + 1] * wk;
        b += tmp[o + 2] * wk;
      }
      const p = (row + x) << 2;
      dst[p] = Math.round(r);
      dst[p + 1] = Math.round(g);
      dst[p + 2] = Math.round(b);
      dst[p + 3] = 255;
    }
  }
  return dst;
}

/** Shift an RGBA image by (dx, dy) pixels to simulate camera shake / stage drift. */
function shiftRGBA(src, w, h, dx, dy) {
  const dst = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(h - 1, Math.max(0, y - dy));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(w - 1, Math.max(0, x - dx));
      const sp = (sy * w + sx) << 2;
      const dp = (y * w + x) << 2;
      dst[dp] = src[sp];
      dst[dp + 1] = src[sp + 1];
      dst[dp + 2] = src[sp + 2];
      dst[dp + 3] = 255;
    }
  }
  return dst;
}

/** Rotate an RGBA image about its center (bilinear, clamped edges). */
function rotateRGBA(src, w, h, degrees) {
  const out = new Uint8ClampedArray(src.length).fill(255);
  const c = Math.cos((degrees * Math.PI) / 180);
  const s = Math.sin((degrees * Math.PI) / 180);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - w / 2;
      const dy = y - h / 2;
      const u = Math.min(w - 1.001, Math.max(0, w / 2 + c * dx + s * dy));
      const v = Math.min(h - 1.001, Math.max(0, h / 2 - s * dx + c * dy));
      const fx = u % 1;
      const fy = v % 1;
      const p = (Math.floor(v) * w + Math.floor(u)) << 2;
      for (let k = 0; k < 3; k++) {
        out[((y * w + x) << 2) + k] =
          (src[p + k] * (1 - fx) + src[p + 4 + k] * fx) * (1 - fy) +
          (src[p + w * 4 + k] * (1 - fx) + src[p + w * 4 + 4 + k] * fx) * fy;
      }
    }
  }
  return out;
}

/** Extract a sub-rectangle from an RGBA buffer for regional sharpness evaluation. */
function cropRGBA(src, w, h, x0, y0, cw, ch) {
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcStart = ((y0 + y) * w + x0) << 2;
    out.set(src.subarray(srcStart, srcStart + (cw << 2)), (y * cw) << 2);
  }
  return out;
}

/** Composite two images by taking the pixels that deviate most from background luma. */
function compositeCellLayers(layerA, layerB, bgLuma = 205) {
  const out = new Uint8ClampedArray(layerA.length);
  for (let p = 0; p < layerA.length; p += 4) {
    const devA =
      Math.abs(layerA[p] - bgLuma) +
      Math.abs(layerA[p + 1] - bgLuma) +
      Math.abs(layerA[p + 2] - bgLuma);
    const devB =
      Math.abs(layerB[p] - bgLuma) +
      Math.abs(layerB[p + 1] - bgLuma) +
      Math.abs(layerB[p + 2] - bgLuma);
    const src = devA >= devB ? layerA : layerB;
    out[p] = src[p];
    out[p + 1] = src[p + 1];
    out[p + 2] = src[p + 2];
    out[p + 3] = 255;
  }
  return out;
}

function assertValidRGBA(rgba, expectedLen, label) {
  assert.ok(rgba instanceof Uint8ClampedArray, `${label}: expected Uint8ClampedArray`);
  assert.equal(rgba.length, expectedLen, `${label}: unexpected length`);
  for (let i = 0; i < rgba.length; i++) {
    const v = rgba[i];
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 255, `${label}: invalid byte ${v} at ${i}`);
  }
}

/** Scale exposure the way a camera does, clipping at 255. */
function exposeRGBA(src, gain) {
  const out = new Uint8ClampedArray(src);
  for (let p = 0; p < out.length; p += 4) {
    out[p] = src[p] * gain;
    out[p + 1] = src[p + 1] * gain;
    out[p + 2] = src[p + 2] * gain;
  }
  return out;
}

/** Add independent Gaussian sensor noise to every channel. */
function addNoiseRGBA(src, sigma, random) {
  const out = new Uint8ClampedArray(src);
  for (let p = 0; p < out.length; p++) {
    if ((p & 3) === 3) continue;
    out[p] = src[p] + sigma * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  }
  return out;
}

/** Best of several runs, so a busy machine does not fail a compute-cost check. */
function fastest(runs, measure) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) best = Math.min(best, measure());
  return best;
}

// ---------- Build Reusable Synthetic Field (800x600) ----------

const W = 800;
const H = 600;
const rng = makeRng(2026);

const sharpField = createBackground(W, H, 205);
for (let i = 0; i < 65; i++) {
  const cx = 80 + rng() * (W - 160);
  const cy = 60 + rng() * (H - 120);
  const r = 7 + rng() * 6;
  drawCell(sharpField, W, H, cx, cy, r, i % 4 === 0);
}

const mildBlurField = gaussianBlurRGBA(sharpField, W, H, 2.2);
const heavyBlurField = gaussianBlurRGBA(sharpField, W, H, 5.5);

// Warm up V8 JIT once before timed measurements
computeFrameSharpness(sharpField, W, H);

// ---------- Test 1: Sharpness Discrimination, Eyepiece Masking & Speed ----------

console.log("=== Test 1: computeFrameSharpness & Eyepiece Rim Exclusion ===");
const sharpRes = computeFrameSharpness(sharpField, W, H);
const blurRes = computeFrameSharpness(heavyBlurField, W, H);
const sharpRatio = sharpRes.sharpness / Math.max(1e-6, blurRes.sharpness);

console.log(
  `  sharp=${sharpRes.sharpness.toFixed(2)} (tenengrad=${sharpRes.tenengrad.toFixed(2)}, elapsed=${sharpRes.elapsed_ms.toFixed(2)} ms)`
);
console.log(
  `  blur =${blurRes.sharpness.toFixed(2)} (tenengrad=${blurRes.tenengrad.toFixed(2)}, elapsed=${blurRes.elapsed_ms.toFixed(2)} ms)`
);
console.log(`  sharp/blur ratio = ${sharpRatio.toFixed(2)}x`);

assert.ok(sharpRatio > 3.0, `Expected sharp/blur ratio > 3x, got ${sharpRatio.toFixed(2)}x`);
assert.ok(sharpRes.tenengrad > blurRes.tenengrad * 2.0, "Expected sharp tenengrad > 2x blurred");
const frameMs = fastest(25, () => computeFrameSharpness(sharpField, W, H).elapsed_ms);
assert.ok(frameMs < 10.0, `Expected < 10 ms/frame, got ${frameMs.toFixed(2)} ms`);
assert.ok(sharpRes.lumaThumb instanceof Float32Array, "lumaThumb must be Float32Array");
assert.equal(sharpRes.lumaThumb.length, 64 * 48, "lumaThumb should be 64x48");
assert.ok(sharpRes.meanLuma > 100 && sharpRes.meanLuma < 240, `Unexpected meanLuma ${sharpRes.meanLuma}`);

// Verify dark eyepiece rim does NOT trick blurry center into looking sharp
const eyepieceBlurry = createBackground(W, H, 205, true);
const eyepieceSharpRes = computeFrameSharpness(eyepieceBlurry, W, H);
console.log(`  blank dark-eyepiece rim sharpness = ${eyepieceSharpRes.sharpness.toFixed(3)} (should be ~0)`);
assert.ok(
  eyepieceSharpRes.sharpness < 2.0,
  `Dark eyepiece rim should be ignored, got sharpness=${eyepieceSharpRes.sharpness}`
);

// One threshold (18) must hold for any density, brightness, and noise level.
const IN_FOCUS = 18;
let lowestSharp = Infinity;
let highestBlurred = 0;
for (const [numLive, numDead] of [[4, 1], [44, 11], [120, 30]]) {
  const slide = generateSyntheticSlide({
    width: 840, height: 840, grid_mode: "single_square_1mm", numLive, numDead, vignette: true, seed: 9 + numLive,
  });
  const score = (rgba) => computeFrameSharpness(rgba, 840, 840).sharpness;
  const noisy = (rgba, sigma) => addNoiseRGBA(rgba, sigma, makeRng(numLive));
  const label = `${numLive + numDead} cells`;
  for (const [name, rgba] of [
    ["sharp", slide.rgba],
    ["sharp at 20% brightness", exposeRGBA(slide.rgba, 0.2)],
    ["sharp at 20% brightness with noise", noisy(exposeRGBA(slide.rgba, 0.2), 1)],
    ["sharp with noise", noisy(slide.rgba, 4)],
  ]) {
    const s = score(rgba);
    lowestSharp = Math.min(lowestSharp, s);
    assert.ok(s >= IN_FOCUS, `${label}, ${name}: expected >= 18, got ${s.toFixed(2)}`);
  }
  for (const sigma of [2, 2.6]) {
    const blurred = gaussianBlurRGBA(slide.rgba, 840, 840, sigma);
    for (const [name, rgba] of [
      ["blurred", blurred],
      ["bright blurred", exposeRGBA(blurred, 1.18)],
      ["bright blurred with noise", noisy(exposeRGBA(blurred, 1.18), 5)],
    ]) {
      const s = score(rgba);
      highestBlurred = Math.max(highestBlurred, s);
      assert.ok(s < IN_FOCUS, `${label}, ${name} (${sigma} px): expected < 18, got ${s.toFixed(2)}`);
    }
  }
}
for (const luma of [5, 40, 205]) {
  for (const sigma of [2, 6, 12]) {
    const noise = addNoiseRGBA(createBackground(400, 300, luma), sigma, makeRng(luma + sigma));
    const s = computeFrameSharpness(noise, 400, 300).sharpness;
    highestBlurred = Math.max(highestBlurred, s);
    assert.ok(s < IN_FOCUS, `noise sigma ${sigma} on luma ${luma}: expected < 18, got ${s.toFixed(2)}`);
  }
}
console.log(`  all sharp frames >= ${lowestSharp.toFixed(1)}, all blurred and noise frames <= ${highestBlurred.toFixed(1)} (cut 18)`);

// ---------- Test 2: computeFrameMotion & createAutoSnapMonitor ----------

console.log("\n=== Test 2: computeFrameMotion & createAutoSnapMonitor ===");
const shiftedField = shiftRGBA(sharpField, W, H, 28, -20);
const shiftedRes = computeFrameSharpness(shiftedField, W, H);
const zeroMotion = computeFrameMotion(sharpRes.lumaThumb, sharpRes.lumaThumb);
const shakeMotion = computeFrameMotion(sharpRes.lumaThumb, shiftedRes.lumaThumb);
console.log(`  zeroMotion=${zeroMotion.toFixed(5)}, shakeMotion=${shakeMotion.toFixed(5)}`);
assert.equal(zeroMotion, 0);
assert.ok(shakeMotion > 0.018, `Expected shakeMotion > 0.018, got ${shakeMotion}`);

const monitor = createAutoSnapMonitor({
  minSharpness: 18,
  maxMotion: 0.018,
  stableFramesRequired: 4,
  burstCount: 3,
  cooldownMs: 1500,
});

const seenHints = new Set();
const seenStatuses = [];
let t = 1000;

function stepMonitor(frame, dt = 66) {
  t += dt;
  const out = monitor.pushFrame(frame, W, H, t);
  seenHints.add(out.hint);
  seenStatuses.push(out.status);
  assert.ok(!out.hint.includes("\u2014"), `Em dash found in hint: "${out.hint}"`);
  assert.ok(out.progress >= 0 && out.progress <= 1, `Invalid progress ${out.progress}`);
  return out;
}

// 1) Blurry frames must be rejected
const rBlur1 = stepMonitor(heavyBlurField);
const rBlur2 = stepMonitor(heavyBlurField);
assert.equal(rBlur1.status, "blurry");
assert.equal(rBlur2.status, "blurry");
assert.equal(rBlur2.bestFrame, null);

// 2) Shaky frame transition must be rejected as "moving"
const rMove = stepMonitor(shiftedField);
assert.equal(rMove.status, "moving");
assert.equal(rMove.progress, 0);

// 3) Begin stabilizing on sharpField (2 frames), then shake -> resets to "moving"
const rMoveBack = stepMonitor(sharpField);
assert.equal(rMoveBack.status, "moving");
const rStabA = stepMonitor(sharpField);
const rStabB = stepMonitor(sharpField);
assert.equal(rStabA.status, "stabilizing");
assert.equal(rStabB.status, "stabilizing");
assert.ok(rStabB.progress > rStabA.progress);

const rShakeInterrupt = stepMonitor(shiftedField);
assert.equal(rShakeInterrupt.status, "moving");
assert.equal(rShakeInterrupt.progress, 0);

// 4) Steady sharp stabilization (4 frames) -> burst (3 frames with varying sharpness) -> ready
const rSettle = stepMonitor(sharpField); // transition back from shiftedField
assert.equal(rSettle.status, "moving");

for (let i = 0; i < 4; i++) {
  const rs = stepMonitor(sharpField);
  assert.equal(rs.status, "stabilizing", `Expected stabilizing at step ${i}, got ${rs.status}`);
  assert.equal(rs.bestFrame, null);
}

// Burst frames: slightly softened, sharpest (sharpField), slightly softened again
const burstSoft1 = gaussianBlurRGBA(sharpField, W, H, 0.9);
const burstPeak = sharpField;
const burstSoft2 = gaussianBlurRGBA(sharpField, W, H, 1.1);
const peakExpectedSharpness = computeFrameSharpness(burstPeak, W, H).sharpness;
const soft1Sharpness = computeFrameSharpness(burstSoft1, W, H).sharpness;
assert.ok(
  soft1Sharpness >= 18 && peakExpectedSharpness > soft1Sharpness,
  `Burst test setup invalid: soft1=${soft1Sharpness}, peak=${peakExpectedSharpness}`
);

const rb1 = stepMonitor(burstSoft1);
const rb2 = stepMonitor(burstPeak);
const rb3 = stepMonitor(burstSoft2);

assert.equal(rb1.status, "bursting");
assert.equal(rb2.status, "bursting");
assert.equal(rb3.status, "ready");
assert.equal(rb3.progress, 1);
assert.ok(rb3.bestFrame !== null, "Expected bestFrame on ready");
assert.equal(
  rb3.bestFrame.sharpness,
  peakExpectedSharpness,
  `Expected monitor to pick burst peak (${peakExpectedSharpness.toFixed(2)}), got ${rb3.bestFrame.sharpness.toFixed(2)}`
);

// 5) Cooldown prevents immediate re-trigger
const rCool = stepMonitor(sharpField, 200);
assert.equal(rCool.status, "seeking");
assert.equal(rCool.bestFrame, null);

// 6) After the cooldown a motionless scene stays disarmed; the next scene re-arms it
const rPostCool = stepMonitor(sharpField, 1600);
assert.equal(rPostCool.status, "seeking");
assert.equal(rPostCool.hint, "Move to next square");
assert.equal(stepMonitor(shiftedField).status, "seeking"); // one odd frame is not yet a new scene
assert.equal(stepMonitor(shiftedField).status, "stabilizing");

// 7) reset() restores pristine state
monitor.reset();
const rAfterReset = stepMonitor(sharpField);
assert.equal(rAfterReset.status, "seeking");

console.log(
  `  Auto-snap transitions verified; burst picked peak sharpness=${rb3.bestFrame.sharpness.toFixed(2)} over ${soft1Sharpness.toFixed(2)}; hints=[${[...seenHints].join(", ")}]`
);

// 8) 30 s with "Keep open": one capture per square, whatever the camera does in between
{
  const S = 680;
  const [CW, CH] = [640, 480];
  // Same grid position and only 5 cells: the hardest pair of squares to tell apart.
  const slides = [1, 2].map((seed) => generateSyntheticSlide({
    width: S, height: S, grid_mode: "single_square_1mm", numLive: 4, numDead: 1, seed,
  }).rgba);
  const frame = (slide, dx = 0, dy = 0) => cropRGBA(slide, S, S, 20 + dx, 100 + dy, CW, CH);
  const [first, second] = slides.map((slide) => frame(slide));
  const aligned = computeFrameMotion(
    computeFrameSharpness(first, CW, CH).lumaThumb, computeFrameSharpness(second, CW, CH).lumaThumb
  );
  assert.ok(aligned < 0.018, `Setup: frame motion alone (${aligned}) must not reveal the new square`);

  const random = makeRng(8);
  const tremor = (limit) => Math.round((random() * 2 - 1) * limit);
  // Each condition lasts 12 frames, long enough to capture if the monitor were armed.
  const conditions = (slide) => [
    () => frame(slide),
    () => frame(slide, tremor(1), tremor(1)),
    () => addNoiseRGBA(frame(slide), 4, random),
    () => frame(slide, tremor(3), tremor(3)),
    () => exposeRGBA(frame(slide), 0.8),
    () => frame(slide, tremor(5), tremor(5)),
    () => exposeRGBA(frame(slide, tremor(3), tremor(3)), 1.1),
    () => gaussianBlurRGBA(frame(slide), CW, CH, 1.2),
  ];
  const snap = createAutoSnapMonitor({ cooldownMs: 1800 });
  const run = (views, from) => {
    let captures = 0;
    for (let k = 0; k < 250; k++) {
      const view = views[Math.floor(k / 12) % views.length]();
      if (snap.pushFrame(view, CW, CH, from + k * 120).status === "ready") captures++;
    }
    return captures;
  };
  assert.equal(run(conditions(slides[0]), 0), 1, "A slide left in place must be captured exactly once in 30 s");
  assert.equal(run(conditions(slides[1]), 30000), 1, "The next square must be captured exactly once");

  // A move made entirely during the cooldown still counts.
  const quick = createAutoSnapMonitor({ cooldownMs: 1800 });
  let captures = 0;
  for (let k = 0; k < 40; k++) {
    if (quick.pushFrame(k < 10 ? first : second, CW, CH, k * 120).status === "ready") captures++;
  }
  assert.equal(captures, 2, "Moving during the cooldown must re-arm the monitor");
  console.log("  30 s in place with tremor, flicker, and noise: 1 capture; next square: 1 capture");
}

// 9) AE exposure flicker invariance & dark eyepiece rim masking in computeFrameMotion
{
  const vigSlide = generateSyntheticSlide({
    width: 640, height: 640, grid_mode: "single_square_1mm", numLive: 32, numDead: 8, vignette: true, seed: 314,
  }).rgba;
  const baseThumb = computeFrameSharpness(vigSlide, 640, 640).lumaThumb;
  const flickerUp = exposeRGBA(vigSlide, 1.08);
  const flickerDn = exposeRGBA(vigSlide, 0.92);
  const upThumb = computeFrameSharpness(flickerUp, 640, 640).lumaThumb;
  const dnThumb = computeFrameSharpness(flickerDn, 640, 640).lumaThumb;
  const motionUp = computeFrameMotion(baseThumb, upThumb);
  const motionDn = computeFrameMotion(baseThumb, dnThumb);
  const motionSwing = computeFrameMotion(dnThumb, upThumb);
  assert.ok(motionUp < 0.01, `Expected +8% AE flicker motion < 0.01, got ${motionUp.toFixed(5)}`);
  assert.ok(motionDn < 0.01, `Expected -8% AE flicker motion < 0.01, got ${motionDn.toFixed(5)}`);
  assert.ok(motionSwing < 0.012, `Expected +/-8% AE swing motion < 0.012, got ${motionSwing.toFixed(5)}`);

  // Simulate slight dark eyepiece rim shift (4 px) while cells remain stationary
  const rimJittered = new Uint8ClampedArray(vigSlide);
  const cx = 320 + 4;
  const cy = 320 - 3;
  const maxR = 640 * 0.44;
  for (let y = 0; y < 640; y++) {
    for (let x = 0; x < 640; x++) {
      if (Math.hypot(x - cx, y - cy) > maxR) {
        const p = (y * 640 + x) << 2;
        rimJittered[p] = 4;
        rimJittered[p + 1] = 4;
        rimJittered[p + 2] = 4;
      }
    }
  }
  const rimThumb = computeFrameSharpness(rimJittered, 640, 640).lumaThumb;
  const rimMotion = computeFrameMotion(baseThumb, rimThumb);
  assert.ok(rimMotion < 0.018, `Expected dark eyepiece rim jitter motion < 0.018, got ${rimMotion.toFixed(5)}`);

  // Verify Auto-Snap still reaches "ready" cleanly under alternating +/-8% AE flicker
  const aeMonitor = createAutoSnapMonitor({
    minSharpness: 18, maxMotion: 0.018, stableFramesRequired: 4, burstCount: 3, cooldownMs: 1500,
  });
  let readyUnderAe = false;
  const seq = [vigSlide, flickerUp, flickerDn, vigSlide, flickerUp, flickerDn, vigSlide, flickerUp, flickerDn];
  for (let i = 0; i < seq.length; i++) {
    const out = aeMonitor.pushFrame(seq[i], 640, 640, 5000 + i * 100);
    if (out.status === "ready") {
      readyUnderAe = true;
      break;
    }
  }
  assert.equal(readyUnderAe, true, "Auto-Snap must reach ready despite +/-8% AE exposure flicker");
  console.log(
    `  AE +/-8% flicker motion=${motionSwing.toFixed(5)}, rim jitter motion=${rimMotion.toFixed(5)}; Auto-Snap triggered cleanly`
  );
}

// ---------- Test 3: pickSharpestFrame ----------

console.log("\n=== Test 3: pickSharpestFrame ===");
const picked = pickSharpestFrame([
  { rgba: heavyBlurField, width: W, height: H },
  { rgba: mildBlurField, width: W, height: H },
  { rgba: sharpField, width: W, height: H },
  { rgba: burstSoft1, width: W, height: H },
]);
console.log(
  `  picked index=${picked.index}, sharpness=${picked.sharpness.toFixed(2)}, scores=[${picked.scores.map((s) => s.toFixed(1)).join(", ")}]`
);
assert.equal(picked.index, 2);
assert.equal(picked.frame.rgba, sharpField);

// ---------- Test 4: Multi-Z Synthetic Chamber Focus Fusion ----------

console.log("\n=== Test 4: Multi-Z Synthetic Chamber Focus Fusion (800x600) ===");
const chamberRng = makeRng(777);

// Top-Z population on left half (x: 70..350), Bottom-Z population on right half (x: 450..730)
const topLayerSharp = createBackground(W, H, 205);
const botLayerSharp = createBackground(W, H, 205);

for (let i = 0; i < 28; i++) {
  const cx = 70 + chamberRng() * 270;
  const cy = 65 + chamberRng() * (H - 130);
  const r = 7 + chamberRng() * 5;
  drawCell(topLayerSharp, W, H, cx, cy, r, i % 3 === 0);
}
for (let i = 0; i < 28; i++) {
  const cx = 460 + chamberRng() * 270;
  const cy = 65 + chamberRng() * (H - 130);
  const r = 7 + chamberRng() * 5;
  drawCell(botLayerSharp, W, H, cx, cy, r, i % 3 === 0);
}

const topBlurMid = gaussianBlurRGBA(topLayerSharp, W, H, 3.6);
const topBlurFar = gaussianBlurRGBA(topLayerSharp, W, H, 7.2);
const botBlurMid = gaussianBlurRGBA(botLayerSharp, W, H, 3.6);
const botBlurFar = gaussianBlurRGBA(botLayerSharp, W, H, 7.2);

// Z=0: top sharp, bottom out-of-focus
const z0 = compositeCellLayers(topLayerSharp, botBlurFar, 205);
// Z=1: mid-plane, both moderately blurred
const z1 = compositeCellLayers(topBlurMid, botBlurMid, 205);
// Z=2: top out-of-focus, bottom sharp
const z2 = compositeCellLayers(topBlurFar, botLayerSharp, 205);

const fused3 = fuseFocusStack([z0, z1, z2], W, H);
assertValidRGBA(fused3.rgba, W * H * 4, "fused3");

// Regional sharpness on left (top-Z) and right (bottom-Z) populations
const leftZ0 = computeFrameSharpness(cropRGBA(z0, W, H, 40, 40, 340, 520), 340, 520).sharpness;
const leftZ2 = computeFrameSharpness(cropRGBA(z2, W, H, 40, 40, 340, 520), 340, 520).sharpness;
const leftFused = computeFrameSharpness(cropRGBA(fused3.rgba, W, H, 40, 40, 340, 520), 340, 520).sharpness;

const rightZ0 = computeFrameSharpness(cropRGBA(z0, W, H, 420, 40, 340, 520), 340, 520).sharpness;
const rightZ2 = computeFrameSharpness(cropRGBA(z2, W, H, 420, 40, 340, 520), 340, 520).sharpness;
const rightFused = computeFrameSharpness(cropRGBA(fused3.rgba, W, H, 420, 40, 340, 520), 340, 520).sharpness;

console.log(
  `  3-frame Z-stack: inputs=[${fused3.input_sharpnesses.map((s) => s.toFixed(2)).join(", ")}], fused=${fused3.fused_sharpness.toFixed(2)}, gain=${fused3.sharpness_gain.toFixed(2)}x, elapsed=${fused3.elapsed_ms.toFixed(1)} ms`
);
console.log(
  `  frame_weights=[${fused3.frame_weights.map((w) => w.toFixed(3)).join(", ")}] (sum=${fused3.frame_weights.reduce((a, b) => a + b, 0).toFixed(6)})`
);
console.log(
  `  Top-Z region (left):   Z0=${leftZ0.toFixed(2)}, Z2=${leftZ2.toFixed(2)}, Fused=${leftFused.toFixed(2)} (${((leftFused / leftZ0) * 100).toFixed(1)}% of Z0 peak)`
);
console.log(
  `  Bot-Z region (right):  Z0=${rightZ0.toFixed(2)}, Z2=${rightZ2.toFixed(2)}, Fused=${rightFused.toFixed(2)} (${((rightFused / rightZ2) * 100).toFixed(1)}% of Z2 peak)`
);

assert.ok(
  fused3.fused_sharpness > fused3.best_single_sharpness,
  `Expected fused_sharpness (${fused3.fused_sharpness}) > best_single (${fused3.best_single_sharpness})`
);
assert.ok(fused3.sharpness_gain > 1.3, `Expected sharpness_gain > 1.3x, got ${fused3.sharpness_gain.toFixed(2)}x`);
assert.ok(
  leftFused > leftZ0 * 0.85 && leftFused > leftZ2 * 4.0,
  `Fused image did not preserve Top-Z sharp population: leftFused=${leftFused}, leftZ0=${leftZ0}, leftZ2=${leftZ2}`
);
assert.ok(
  rightFused > rightZ2 * 0.85 && rightFused > rightZ0 * 4.0,
  `Fused image did not preserve Bottom-Z sharp population: rightFused=${rightFused}, rightZ2=${rightZ2}, rightZ0=${rightZ0}`
);

const weightSum3 = fused3.frame_weights.reduce((a, b) => a + b, 0);
assert.ok(Math.abs(weightSum3 - 1.0) < 1e-6, `frame_weights must sum to 1, got ${weightSum3}`);
assert.ok(fused3.frame_weights[0] > 0.2 && fused3.frame_weights[2] > 0.2, "Both Z=0 and Z=2 should contribute");

// ---------- Test 5: 4-Frame 800x600 Runtime Budget & Edge Cases ----------

console.log("\n=== Test 5: 4-Frame 800x600 Runtime Budget & Numerical Safety ===");
const zMidA = compositeCellLayers(
  gaussianBlurRGBA(topLayerSharp, W, H, 2.0),
  gaussianBlurRGBA(botLayerSharp, W, H, 5.2),
  205
);
const zMidB = compositeCellLayers(
  gaussianBlurRGBA(topLayerSharp, W, H, 5.2),
  gaussianBlurRGBA(botLayerSharp, W, H, 2.0),
  205
);

const fused4 = fuseFocusStack([z0, zMidA, zMidB, z2], W, H);
assertValidRGBA(fused4.rgba, W * H * 4, "fused4");
const fuseMs = fastest(8, () => fuseFocusStack([z0, zMidA, zMidB, z2], W, H).elapsed_ms);
console.log(
  `  4-frame 800x600 fusion: elapsed=${fuseMs.toFixed(1)} ms (budget < 450 ms), gain=${fused4.sharpness_gain.toFixed(2)}x`
);
assert.ok(
  fuseMs < 450,
  `4-frame 800x600 fusion exceeded 450 ms budget: ${fuseMs.toFixed(1)} ms`
);

// Flat zero-contrast stack edge case (must produce zero NaN and equal weights)
const flatA = createBackground(64, 64, 128);
const flatB = createBackground(64, 64, 128);
const fusedFlat = fuseFocusStack([flatA, flatB], 64, 64);
assertValidRGBA(fusedFlat.rgba, 64 * 64 * 4, "fusedFlat");
assert.ok(Math.abs(fusedFlat.frame_weights[0] - 0.5) < 1e-6);
assert.ok(Math.abs(fusedFlat.frame_weights[1] - 0.5) < 1e-6);
assert.equal(fusedFlat.rgba[0], 128);

// 16-frame stack acceptance check (small size for fast verification)
const stack16 = Array.from({ length: 16 }, () => ({ rgba: flatA, width: 64, height: 64 }));
const fused16 = fuseFocusStack(stack16, 64, 64);
assert.equal(fused16.frame_count, 16);
assertValidRGBA(fused16.rgba, 64 * 64 * 4, "fused16");

// ---------- Test 6: Hand Shake & Exposure Flicker ----------

console.log("\n=== Test 6: Registration, Gain Matching & Single-Frame Fallback ===");
{
  const BIG = 880;
  const SIDE = 800;
  const makeSlide = (seed, vignette, numLive = 44, numDead = 11) => generateSyntheticSlide({
    width: BIG, height: BIG, grid_mode: "single_square_1mm", numLive, numDead, clumps: 4, vignette, seed,
  }).rgba;
  const view = (src, dx, dy) => cropRGBA(src, BIG, BIG, 40 + dx, 40 + dy, SIDE, SIDE);
  const count = (rgba) => {
    const { included_live, included_dead } = analyzeRGBA(rgba, SIDE, SIDE, {}, false).summary;
    return { live: included_live, dead: included_dead };
  };
  const jitterRng = makeRng(99);
  const blurs = [2.5, 0, 1.2, 2.8];

  for (const [seed, vignette] of [[202, false], [31, true]]) {
    const slide = makeSlide(seed, vignette);
    const planes = blurs.map((sigma) => gaussianBlurRGBA(slide, BIG, BIG, sigma));
    const single = count(view(slide, 0, 0));
    assert.ok(single.live + single.dead > 40, `Setup: expected a populated slide, got ${JSON.stringify(single)}`);

    const steady = [1, 1, 1, 1];
    const flickerA = [0.65, 1, 1.15, 0.8];
    const flickerB = [1.15, 0.65, 1, 1.1]; // the sharp plane itself is dimmed
    for (const [jitter, exposures] of [[0, [flickerA]], [4, [flickerB]], [8, [flickerA]], [15, [steady, flickerA, flickerB]]]) {
      for (const gains of exposures) {
        // The sharp plane (index 1) stays put, so counts can be compared one to one.
        const shifts = planes.map((_, k) => {
          if (k === 1 || !jitter) return [0, 0];
          const angle = jitterRng() * 2 * Math.PI;
          return [Math.round(jitter * Math.cos(angle)), Math.round(jitter * Math.sin(angle))];
        });
        const frames = planes.map((p, k) => exposeRGBA(view(p, ...shifts[k]), gains[k]));
        const fused = fuseFocusStack(frames, SIDE, SIDE);
        const label = `slide ${seed}, jitter ${jitter} px, gains ${gains}`;

        assert.equal(fused.fallback_single_frame, false, `${label}: should have been fused`);
        assert.equal(fused.frame_count, 4, `${label}: every plane should align`);
        assert.equal(fused.reference_index, 1, `${label}: the sharp plane is the reference`);
        fused.frame_shifts.forEach((s, k) => {
          // ref(x, y) matches frame(x + dx, y + dy), the opposite of the crop offset
          assert.ok(
            Math.abs(s.dx + shifts[k][0]) <= 1 && Math.abs(s.dy + shifts[k][1]) <= 1,
            `${label}: frame ${k} registered at ${s.dx},${s.dy}, true ${-shifts[k][0]},${-shifts[k][1]}`
          );
          assert.ok(Math.abs((s.gain * gains[k]) / gains[1] - 1) < 0.03, `${label}: frame ${k} gain ${s.gain}`);
        });
        assert.deepEqual(count(fused.rgba), single, `${label}: count differs from the sharp plane`);
      }
    }
    console.log(`  slide ${seed}: ${single.live} live / ${single.dead} dead at 0, 4, 8, and 15 px jitter with -35/+15% flicker`);
  }

  // Frames that cannot be aligned by a shift are never blended in.
  const slide = makeSlide(202, false);
  const base = view(slide, 0, 0);
  const soft = gaussianBlurRGBA(view(slide, 5, -3), SIDE, SIDE, 1.2);
  const rejected = {
    "30 px shift": [view(slide, 30, 4), "shift"],
    "another scene": [view(makeSlide(77, false), 3, 3), "mismatch"],
    "2 degree turn": [rotateRGBA(base, SIDE, SIDE, 2), null],
  };
  for (const [name, [bad, reason]] of Object.entries(rejected)) {
    const softened = gaussianBlurRGBA(bad, SIDE, SIDE, 0.8);
    const pair = fuseFocusStack([softened, base], SIDE, SIDE);
    assert.equal(pair.fallback_single_frame, true, `${name}: expected the single-frame fallback`);
    assert.equal(pair.warning, "Camera moved during Z-sweep; kept sharpest single frame");
    assert.equal(pair.frame_count, 1);
    assert.deepEqual(pair.frame_weights, [0, 1]);
    assert.equal(pair.best_single_index, 1);
    assert.ok(Buffer.from(pair.rgba.buffer).equals(Buffer.from(base.buffer)), `${name}: output must be the sharp frame`);

    const three = fuseFocusStack([softened, base, soft], SIDE, SIDE);
    assert.equal(three.fallback_single_frame, false);
    assert.equal(three.frame_count, 2, `${name}: only the bad frame is dropped`);
    assert.equal(three.frame_weights[0], 0);
    if (reason) assert.equal(three.frame_shifts[0].rejected, reason);
    assert.deepEqual(count(three.rgba), count(base), `${name}: count differs from the sharp plane`);
  }
  console.log("  30 px shift, another scene, and 2 degree turn are rejected; fewer than 2 frames falls back");

  // Partial-plane drop warning when fewer than half of the stack aligns (e.g. 2 of 5 planes)
  const badRot = gaussianBlurRGBA(rotateRGBA(base, SIDE, SIDE, 2), SIDE, SIDE, 0.8);
  const badShift = gaussianBlurRGBA(view(slide, 30, 4), SIDE, SIDE, 0.8);
  const badScene = gaussianBlurRGBA(view(makeSlide(77, false), 3, 3), SIDE, SIDE, 0.8);
  const partial5 = fuseFocusStack([badRot, base, soft, badShift, badScene], SIDE, SIDE);
  assert.equal(partial5.fallback_single_frame, false);
  assert.equal(partial5.frame_count, 2);
  assert.equal(
    partial5.warning,
    "Only 2 of 5 focus planes aligned; hold steady or use single shot."
  );
  assert.equal(partial5.warning.includes("\u2014"), false, "Warning must not contain an em dash");

  // Healthy majority alignment (3 of 5 planes) should not emit a warning
  const soft2 = gaussianBlurRGBA(view(slide, -4, 4), SIDE, SIDE, 1.4);
  const majority5 = fuseFocusStack([badRot, base, soft, soft2, badShift], SIDE, SIDE);
  assert.equal(majority5.fallback_single_frame, false);
  assert.equal(majority5.frame_count, 3);
  assert.equal(majority5.warning, null);
  console.log("  partial alignment (2 of 5) emits warning; majority alignment (3 of 5) stays clean");
}

// ---------- Test 7: Worker-Ready Zero-DOM fuseFocusStackRGBA ----------

console.log("\n=== Test 7: Worker-Ready Zero-DOM fuseFocusStackRGBA ===");
{
  const src = fs.readFileSync(new URL("./focus-stack.js", import.meta.url), "utf8");
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal(/\bdocument\b/.test(codeOnly), false, "focus-stack.js must not reference document");
  assert.equal(/\bHTMLCanvasElement\b|\bOffscreenCanvas\b|\bcreateElement\b|\bwindow\b/.test(codeOnly), false, "focus-stack.js must not reference Canvas/DOM APIs");
  assert.equal(src.includes("\u2014"), false, "focus-stack.js must not contain em dashes");

  const planeA = sharpField;
  const planeB = mildBlurField;
  const items = [
    { rgba: planeA, width: W, height: H },
    { rgba: planeB, width: W, height: H },
  ];
  const viaRGBA = fuseFocusStackRGBA(items, { power: 3 });
  const viaLegacy = fuseFocusStack([planeA, planeB], W, H, { power: 3 });

  assertValidRGBA(viaRGBA.rgba, W * H * 4, "fuseFocusStackRGBA output");
  assert.equal(viaRGBA.width, W);
  assert.equal(viaRGBA.height, H);
  assert.equal(viaRGBA.frame_count, viaLegacy.frame_count);
  assert.equal(viaRGBA.reference_index, viaLegacy.reference_index);
  assert.equal(viaRGBA.fallback_single_frame, viaLegacy.fallback_single_frame);
  assert.ok(
    Buffer.from(viaRGBA.rgba.buffer).equals(Buffer.from(viaLegacy.rgba.buffer)),
    "fuseFocusStackRGBA output pixels must match fuseFocusStack bit-for-bit"
  );

  // Single-frame worker call returns clean copy + metadata
  const singleRGBA = fuseFocusStackRGBA([{ rgba: planeA, width: W, height: H }]);
  assert.equal(singleRGBA.frame_count, 1);
  assert.equal(singleRGBA.width, W);
  assert.equal(singleRGBA.height, H);
  assert.ok(Buffer.from(singleRGBA.rgba.buffer).equals(Buffer.from(planeA.buffer)));

  // Rejects empty list or mismatched dimensions cleanly
  assert.throws(() => fuseFocusStackRGBA([]), /non-empty/);
  assert.throws(
    () =>
      fuseFocusStackRGBA([
        { rgba: planeA, width: W, height: H },
        { rgba: new Uint8ClampedArray(16 * 16 * 4), width: 16, height: 16 },
      ]),
    /do not match/
  );
  console.log(`  fuseFocusStackRGBA parity verified (${W}x${H}, zero DOM refs, ${viaRGBA.elapsed_ms.toFixed(1)} ms)`);
}

console.log("\nALL TESTS PASSED!");

/**
 * Verification suite for web/engine/focus-stack.js
 *
 * Run with:
 *   node --check web/engine/focus-stack.js && node web/engine/test_focus_stack.mjs
 */
import assert from "node:assert/strict";
import {
  computeFrameSharpness,
  computeFrameMotion,
  createAutoSnapMonitor,
  pickSharpestFrame,
  fuseFocusStack,
} from "./focus-stack.js";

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
assert.ok(sharpRes.elapsed_ms < 10.0, `Expected < 10 ms/frame, got ${sharpRes.elapsed_ms.toFixed(2)} ms`);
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

// 6) After cooldown expires, monitor re-arms cleanly
const rPostCool = stepMonitor(sharpField, 1600);
assert.equal(rPostCool.status, "stabilizing");

// 7) reset() restores pristine state
monitor.reset();
const rAfterReset = stepMonitor(sharpField);
assert.equal(rAfterReset.status, "seeking");

console.log(
  `  Auto-snap transitions verified; burst picked peak sharpness=${rb3.bestFrame.sharpness.toFixed(2)} over ${soft1Sharpness.toFixed(2)}; hints=[${[...seenHints].join(", ")}]`
);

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
console.log(
  `  4-frame 800x600 fusion: elapsed=${fused4.elapsed_ms.toFixed(1)} ms (budget < 450 ms), gain=${fused4.sharpness_gain.toFixed(2)}x`
);
assert.ok(
  fused4.elapsed_ms < 450,
  `4-frame 800x600 fusion exceeded 450 ms budget: ${fused4.elapsed_ms.toFixed(1)} ms`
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

console.log("\nALL TESTS PASSED!");

/**
 * Smart Cell Counter — Shake-Free Auto-Snap, Burst-Best Focus & Z-Stack Focus Fusion.
 *
 * Pure ES module with zero external dependencies. Works identically in browsers,
 * Web Workers, and Node.js.
 *
 * Exports:
 *  - computeFrameSharpness(rgba, width, height)
 *  - computeFrameMotion(thumbA, thumbB)
 *  - createAutoSnapMonitor(options)
 *  - pickSharpestFrame(frames)
 *  - fuseFocusStack(frames, width, height, options)
 */

const MAX_SHARPNESS_SIDE = 320;
const THUMB_W = 64;
const THUMB_H = 48;

function nowHighRes() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Downsample RGBA into a grayscale Float32Array (0..255) with max side <= MAX_SHARPNESS_SIDE.
 * Uses a fast 2x2 box tap when downscaling by >= 2x to suppress camera shot noise
 * without blurring real cell edges.
 */
function downsampleGrayscale(rgba, width, height) {
  const maxDim = Math.max(width, height);
  let dw = width;
  let dh = height;
  if (maxDim > MAX_SHARPNESS_SIDE) {
    const scale = MAX_SHARPNESS_SIDE / maxDim;
    dw = Math.max(3, Math.round(width * scale));
    dh = Math.max(3, Math.round(height * scale));
  }

  const gray = new Float32Array(dw * dh);
  const marginX = Math.floor(dw * 0.15);
  const marginY = Math.floor(dh * 0.15);
  const innerXEnd = dw - marginX;
  const innerYEnd = dh - marginY;

  let centerSum = 0;
  let centerCount = 0;

  if (dw === width && dh === height) {
    for (let y = 0; y < dh; y++) {
      const rowOff = y * dw;
      const inY = y >= marginY && y < innerYEnd;
      for (let x = 0; x < dw; x++) {
        const i = rowOff + x;
        const p = i << 2;
        const luma = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
        gray[i] = luma;
        if (inY && x >= marginX && x < innerXEnd) {
          centerSum += luma;
          centerCount++;
        }
      }
    }
    return { gray, dw, dh, centerMean: centerCount > 0 ? centerSum / centerCount : 0 };
  }

  const useBox2x2 = width / dw >= 1.75 && height / dh >= 1.75;
  const x0Off = new Int32Array(dw);
  const x1Off = new Int32Array(dw);
  for (let ox = 0; ox < dw; ox++) {
    const sx0 = Math.min(width - 1, Math.floor((ox * width) / dw));
    const sx1 = Math.min(width - 1, sx0 + 1);
    x0Off[ox] = sx0 << 2;
    x1Off[ox] = sx1 << 2;
  }

  const rowStride = width << 2;
  for (let oy = 0; oy < dh; oy++) {
    const sy0 = Math.min(height - 1, Math.floor((oy * height) / dh));
    const base0 = sy0 * rowStride;
    const outRow = oy * dw;
    const inY = oy >= marginY && oy < innerYEnd;

    if (useBox2x2) {
      const sy1 = Math.min(height - 1, sy0 + 1);
      const base1 = sy1 * rowStride;
      for (let ox = 0; ox < dw; ox++) {
        const p00 = base0 + x0Off[ox];
        const p01 = base0 + x1Off[ox];
        const p10 = base1 + x0Off[ox];
        const p11 = base1 + x1Off[ox];
        const r = (rgba[p00] + rgba[p01] + rgba[p10] + rgba[p11]) * 0.25;
        const g = (rgba[p00 + 1] + rgba[p01 + 1] + rgba[p10 + 1] + rgba[p11 + 1]) * 0.25;
        const b = (rgba[p00 + 2] + rgba[p01 + 2] + rgba[p10 + 2] + rgba[p11 + 2]) * 0.25;
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        gray[outRow + ox] = luma;
        if (inY && ox >= marginX && ox < innerXEnd) {
          centerSum += luma;
          centerCount++;
        }
      }
    } else {
      for (let ox = 0; ox < dw; ox++) {
        const p = base0 + x0Off[ox];
        const luma = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
        gray[outRow + ox] = luma;
        if (inY && ox >= marginX && ox < innerXEnd) {
          centerSum += luma;
          centerCount++;
        }
      }
    }
  }

  return { gray, dw, dh, centerMean: centerCount > 0 ? centerSum / centerCount : 0 };
}

/**
 * Build a normalized (0..1) 64x48 luma thumbnail from a grayscale buffer using box averaging.
 */
function buildLumaThumb(gray, dw, dh) {
  const thumb = new Float32Array(THUMB_W * THUMB_H);
  const inv255 = 1 / 255;

  for (let ty = 0; ty < THUMB_H; ty++) {
    const y0 = Math.floor((ty * dh) / THUMB_H);
    const y1 = Math.min(dh, Math.max(y0 + 1, Math.floor(((ty + 1) * dh) / THUMB_H)));
    const outRow = ty * THUMB_W;

    for (let tx = 0; tx < THUMB_W; tx++) {
      const x0 = Math.floor((tx * dw) / THUMB_W);
      const x1 = Math.min(dw, Math.max(x0 + 1, Math.floor(((tx + 1) * dw) / THUMB_W)));

      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const rowOff = y * dw;
        for (let x = x0; x < x1; x++) {
          sum += gray[rowOff + x];
          count++;
        }
      }
      thumb[outRow + tx] = count > 0 ? (sum / count) * inv255 : 0;
    }
  }

  return thumb;
}

/**
 * Compute fast focus sharpness and motion thumbnail for an RGBA frame.
 *
 * Uses downsampled (<= 320 px max side) 4-neighbor Laplacian variance and Sobel/Tenengrad
 * focus energy while ignoring dark outer 15% eyepiece rim pixels (and the rim boundary)
 * when the central field of view is bright.
 *
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {{ sharpness: number, tenengrad: number, lumaThumb: Float32Array, meanLuma: number, elapsed_ms: number }}
 */
export function computeFrameSharpness(rgba, width, height) {
  const t0 = nowHighRes();

  if (!rgba || width < 3 || height < 3 || rgba.length < width * height * 4) {
    return {
      sharpness: 0,
      tenengrad: 0,
      lumaThumb: new Float32Array(THUMB_W * THUMB_H),
      meanLuma: 0,
      elapsed_ms: nowHighRes() - t0,
    };
  }

  const { gray, dw, dh, centerMean } = downsampleGrayscale(rgba, width, height);
  const lumaThumb = buildLumaThumb(gray, dw, dh);

  // Dark eyepiece rim detection: active when the center FOV is illuminated (brightfield eyepiece).
  // Covers both the rectangular outer 15% border and the circular outer 15% eyepiece region
  // (using min(dw, dh) / 2 so 4:3 and 16:9 frames mask circular eyepiece rims accurately).
  const rimDarkThresh = centerMean >= 30 ? Math.min(35, centerMean * 0.35) : -1;
  const marginX = Math.floor(dw * 0.15);
  const marginY = Math.floor(dh * 0.15);
  const innerXEnd = dw - marginX;
  const innerYEnd = dh - marginY;
  const cx = (dw - 1) * 0.5;
  const cy = (dh - 1) * 0.5;
  const minHalf = Math.max(1, Math.min(dw, dh) * 0.5);
  const outerCircleR2 = (0.85 * minHalf) * (0.85 * minHalf);

  let skipMask = null;
  if (rimDarkThresh >= 0) {
    let hasDarkRim = false;
    const rawDark = new Uint8Array(dw * dh);
    for (let y = 0; y < dh; y++) {
      const rowOff = y * dw;
      const dy = y - cy;
      const dy2 = dy * dy;
      const inBorderY = y < marginY || y >= innerYEnd;
      for (let x = 0; x < dw; x++) {
        if (gray[rowOff + x] < rimDarkThresh) {
          const dx = x - cx;
          if (inBorderY || x < marginX || x >= innerXEnd || dx * dx + dy2 > outerCircleR2) {
            rawDark[rowOff + x] = 1;
            hasDarkRim = true;
          }
        }
      }
    }
    if (hasDarkRim) {
      // Dilate dark rim mask by 2 px so the high-contrast circular eyepiece step edge
      // (and any 2x2 downsample transition pixels) never inflate focus sharpness.
      skipMask = new Uint8Array(dw * dh);
      const dilateR = 2;
      for (let y = 0; y < dh; y++) {
        const rowOff = y * dw;
        for (let x = 0; x < dw; x++) {
          if (!rawDark[rowOff + x]) continue;
          const y0 = y - dilateR < 0 ? 0 : y - dilateR;
          const y1 = y + dilateR >= dh ? dh - 1 : y + dilateR;
          const x0 = x - dilateR < 0 ? 0 : x - dilateR;
          const x1 = x + dilateR >= dw ? dw - 1 : x + dilateR;
          for (let yy = y0; yy <= y1; yy++) {
            const rr = yy * dw;
            for (let xx = x0; xx <= x1; xx++) {
              skipMask[rr + xx] = 1;
            }
          }
        }
      }
    }
  }

  let sumLap = 0;
  let sumLapSq = 0;
  let sumTenengrad = 0;
  let sumLuma = 0;
  let count = 0;

  for (let y = 1; y < dh - 1; y++) {
    const rowOff = y * dw;
    const prevRow = rowOff - dw;
    const nextRow = rowOff + dw;

    for (let x = 1; x < dw - 1; x++) {
      const idx = rowOff + x;
      if (skipMask && skipMask[idx]) continue;

      const c = gray[idx];
      const tl = gray[prevRow + x - 1];
      const t = gray[prevRow + x];
      const tr = gray[prevRow + x + 1];
      const l = gray[idx - 1];
      const r = gray[idx + 1];
      const bl = gray[nextRow + x - 1];
      const b = gray[nextRow + x];
      const br = gray[nextRow + x + 1];

      const lap = t + b + l + r - 4 * c;
      sumLap += lap;
      sumLapSq += lap * lap;

      const gx = (tr - tl + 2 * (r - l) + br - bl) * 0.25;
      const gy = (bl - tl + 2 * (b - t) + br - tr) * 0.25;
      sumTenengrad += gx * gx + gy * gy;

      sumLuma += c;
      count++;
    }
  }

  let sharpness = 0;
  let tenengrad = 0;
  let meanLuma = centerMean;

  if (count > 0) {
    const invN = 1 / count;
    const meanLap = sumLap * invN;
    sharpness = Math.max(0, sumLapSq * invN - meanLap * meanLap);
    tenengrad = sumTenengrad * invN;
    meanLuma = sumLuma * invN;
  }

  return {
    sharpness,
    tenengrad,
    lumaThumb,
    meanLuma,
    elapsed_ms: nowHighRes() - t0,
  };
}

/**
 * Mean absolute pixel difference (0..1) between two normalized lumaThumb buffers.
 *
 * @param {Float32Array|ArrayLike<number>} thumbA
 * @param {Float32Array|ArrayLike<number>} thumbB
 * @returns {number}
 */
export function computeFrameMotion(thumbA, thumbB) {
  if (!thumbA || !thumbB) return 0;
  const n = Math.min(thumbA.length, thumbB.length);
  if (n === 0) return 0;

  let diffSum = 0;
  for (let i = 0; i < n; i++) {
    diffSum += Math.abs(thumbA[i] - thumbB[i]);
  }
  const mad = diffSum / n;
  return mad < 0 ? 0 : mad > 1 ? 1 : mad;
}

/**
 * Stateful real-time shake-free auto-snap monitor for live microscope eyepiece capture.
 *
 * @param {object} [options]
 * @param {number} [options.minSharpness=18]
 * @param {number} [options.maxMotion=0.018]
 * @param {number} [options.stableFramesRequired=4]
 * @param {number} [options.burstCount=3]
 * @param {number} [options.cooldownMs=1500]
 */
export function createAutoSnapMonitor(options = {}) {
  const minSharpness = Number.isFinite(options.minSharpness) ? options.minSharpness : 18;
  const maxMotion = Number.isFinite(options.maxMotion) ? options.maxMotion : 0.018;
  const stableFramesRequired = Math.max(
    1,
    Number.isFinite(options.stableFramesRequired) ? Math.floor(options.stableFramesRequired) : 4
  );
  const burstCount = Math.max(
    1,
    Number.isFinite(options.burstCount) ? Math.floor(options.burstCount) : 3
  );
  const cooldownMs = Math.max(
    0,
    Number.isFinite(options.cooldownMs) ? options.cooldownMs : 1500
  );

  const totalSteps = stableFramesRequired + burstCount;

  let prevThumb = null;
  let stableCount = 0;
  let inBurst = false;
  let burstFrames = [];
  let cooldownUntil = -Infinity;

  function reset() {
    prevThumb = null;
    stableCount = 0;
    inBurst = false;
    burstFrames = [];
    cooldownUntil = -Infinity;
  }

  function pushFrame(rgba, width, height, nowMs) {
    const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
    const { sharpness, lumaThumb } = computeFrameSharpness(rgba, width, height);

    if (prevThumb === null) {
      prevThumb = lumaThumb;
      if (sharpness < minSharpness) {
        return {
          status: "blurry",
          sharpness,
          motion: 0,
          progress: 0,
          bestFrame: null,
          hint: "Focus sharper",
        };
      }
      return {
        status: "seeking",
        sharpness,
        motion: 0,
        progress: 0,
        bestFrame: null,
        hint: "Hold steady",
      };
    }

    const motion = computeFrameMotion(prevThumb, lumaThumb);
    prevThumb = lumaThumb;

    if (now < cooldownUntil) {
      return {
        status: "seeking",
        sharpness,
        motion,
        progress: 0,
        bestFrame: null,
        hint: "Hold steady",
      };
    }

    if (motion > maxMotion) {
      stableCount = 0;
      inBurst = false;
      burstFrames = [];
      return {
        status: "moving",
        sharpness,
        motion,
        progress: 0,
        bestFrame: null,
        hint: "Hold steady",
      };
    }

    if (sharpness < minSharpness) {
      stableCount = 0;
      inBurst = false;
      burstFrames = [];
      return {
        status: "blurry",
        sharpness,
        motion,
        progress: 0,
        bestFrame: null,
        hint: "Focus sharper",
      };
    }

    if (!inBurst) {
      stableCount += 1;
      const progress = Math.min(1, stableCount / totalSteps);
      if (stableCount >= stableFramesRequired) {
        inBurst = true;
      }
      return {
        status: "stabilizing",
        sharpness,
        motion,
        progress,
        bestFrame: null,
        hint: "Locking focus",
      };
    }

    // Clone RGBA so callers reusing a single canvas buffer cannot corrupt stored burst frames.
    const rgbaCopy = new Uint8ClampedArray(rgba.length);
    rgbaCopy.set(rgba);
    burstFrames.push({ rgba: rgbaCopy, width, height, sharpness });

    if (burstFrames.length < burstCount) {
      const progress = Math.min(1, (stableFramesRequired + burstFrames.length) / totalSteps);
      return {
        status: "bursting",
        sharpness,
        motion,
        progress,
        bestFrame: null,
        hint: "Locking focus",
      };
    }

    let best = burstFrames[0];
    for (let i = 1; i < burstFrames.length; i++) {
      if (burstFrames[i].sharpness > best.sharpness) {
        best = burstFrames[i];
      }
    }

    stableCount = 0;
    inBurst = false;
    burstFrames = [];
    cooldownUntil = now + cooldownMs;

    return {
      status: "ready",
      sharpness,
      motion,
      progress: 1,
      bestFrame: best,
      hint: "Captured sharpest frame",
    };
  }

  return { pushFrame, reset };
}

/**
 * Score an array of frames and pick the sharpest one.
 *
 * @param {Array<{ rgba: Uint8ClampedArray|Uint8Array, width: number, height: number }>} frames
 * @returns {{ index: number, sharpness: number, scores: number[], frame: object|null }}
 */
export function pickSharpestFrame(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { index: -1, sharpness: 0, scores: [], frame: null };
  }

  const scores = new Array(frames.length);
  let bestIdx = 0;
  let bestSharpness = -Infinity;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const score =
      f && f.rgba && f.width && f.height
        ? computeFrameSharpness(f.rgba, f.width, f.height).sharpness
        : 0;
    scores[i] = score;
    if (score > bestSharpness) {
      bestSharpness = score;
      bestIdx = i;
    }
  }

  return {
    index: bestIdx,
    sharpness: bestSharpness,
    scores,
    frame: frames[bestIdx],
  };
}

// ---------- Z-Stack Focus Fusion helpers ----------

function buildGaussianKernel1D(sigma) {
  const s = Math.max(0.4, sigma);
  const radius = Math.max(1, Math.ceil(s * 2.5));
  const size = radius * 2 + 1;
  const kernel = new Float32Array(size);
  const invTwoSigmaSq = 1 / (2 * s * s);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) * invTwoSigmaSq);
    kernel[i + radius] = v;
    sum += v;
  }
  const invSum = 1 / sum;
  for (let i = 0; i < size; i++) kernel[i] *= invSum;
  return { kernel, radius };
}

function separableGaussianBlur(src, width, height, sigma) {
  const { kernel, radius } = buildGaussianKernel1D(sigma);
  const tmp = new Float32Array(width * height);
  const dst = new Float32Array(width * height);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      const xStart = x - radius;
      const xEnd = x + radius;
      if (xStart >= 0 && xEnd < width) {
        for (let k = -radius; k <= radius; k++) {
          acc += src[rowOff + x + k] * kernel[k + radius];
        }
      } else {
        for (let k = -radius; k <= radius; k++) {
          let sx = x + k;
          if (sx < 0) sx = 0;
          else if (sx >= width) sx = width - 1;
          acc += src[rowOff + sx] * kernel[k + radius];
        }
      }
      tmp[rowOff + x] = acc;
    }
  }

  // Vertical pass
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const yStart = y - radius;
    const yEnd = y + radius;
    if (yStart >= 0 && yEnd < height) {
      for (let x = 0; x < width; x++) {
        let acc = 0;
        for (let k = -radius; k <= radius; k++) {
          acc += tmp[(y + k) * width + x] * kernel[k + radius];
        }
        dst[rowOff + x] = acc;
      }
    } else {
      for (let x = 0; x < width; x++) {
        let acc = 0;
        for (let k = -radius; k <= radius; k++) {
          let sy = y + k;
          if (sy < 0) sy = 0;
          else if (sy >= height) sy = height - 1;
          acc += tmp[sy * width + x] * kernel[k + radius];
        }
        dst[rowOff + x] = acc;
      }
    }
  }

  return dst;
}

/**
 * Fast exact-equivalent Gaussian blur for large sigma (>= 4 px):
 * box-downsamples by factor `ds`, applies exact separable Gaussian at `sigma / ds`,
 * then bilinearly upsamples back to (width, height).
 */
function smoothEnergyMap(energy, width, height, sigma) {
  if (sigma < 4 || width < 64 || height < 64) {
    return separableGaussianBlur(energy, width, height, sigma);
  }

  const ds = Math.min(4, Math.max(2, Math.floor(sigma / 2.5)));
  const sw = Math.max(4, Math.ceil(width / ds));
  const sh = Math.max(4, Math.ceil(height / ds));
  const small = new Float32Array(sw * sh);

  // Box downsample
  for (let sy = 0; sy < sh; sy++) {
    const y0 = sy * ds;
    const y1 = Math.min(height, y0 + ds);
    const outRow = sy * sw;
    for (let sx = 0; sx < sw; sx++) {
      const x0 = sx * ds;
      const x1 = Math.min(width, x0 + ds);
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const rowOff = y * width;
        for (let x = x0; x < x1; x++) {
          sum += energy[rowOff + x];
          cnt++;
        }
      }
      small[outRow + sx] = cnt > 0 ? sum / cnt : 0;
    }
  }

  const blurredSmall = separableGaussianBlur(small, sw, sh, sigma / ds);

  // Bilinear upsample back to (width, height)
  const out = new Float32Array(width * height);
  const scaleX = sw / width;
  const scaleY = sh / height;

  const x0Arr = new Int32Array(width);
  const x1Arr = new Int32Array(width);
  const fxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const gx = (x + 0.5) * scaleX - 0.5;
    const clamped = gx < 0 ? 0 : gx > sw - 1 ? sw - 1 : gx;
    const ix0 = Math.floor(clamped);
    const ix1 = ix0 + 1 < sw ? ix0 + 1 : ix0;
    x0Arr[x] = ix0;
    x1Arr[x] = ix1;
    fxArr[x] = clamped - ix0;
  }

  for (let y = 0; y < height; y++) {
    const gy = (y + 0.5) * scaleY - 0.5;
    const clamped = gy < 0 ? 0 : gy > sh - 1 ? sh - 1 : gy;
    const iy0 = Math.floor(clamped);
    const iy1 = iy0 + 1 < sh ? iy0 + 1 : iy0;
    const fy = clamped - iy0;
    const invFy = 1 - fy;

    const r0 = iy0 * sw;
    const r1 = iy1 * sw;
    const outRow = y * width;

    for (let x = 0; x < width; x++) {
      const ix0 = x0Arr[x];
      const ix1 = x1Arr[x];
      const fx = fxArr[x];
      const top = blurredSmall[r0 + ix0] * (1 - fx) + blurredSmall[r0 + ix1] * fx;
      const bot = blurredSmall[r1 + ix0] * (1 - fx) + blurredSmall[r1 + ix1] * fx;
      out[outRow + x] = top * invFy + bot * fy;
    }
  }

  return out;
}

/**
 * Compute per-pixel local high-frequency focus energy (Laplacian^2 + Sobel gradient^2)
 * on luminance for a single RGBA frame.
 */
function computeLocalFocusEnergy(rgba, width, height, sobelWeight) {
  const n = width * height;
  const luma = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    luma[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }

  const energy = new Float32Array(n);
  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * width;
    const prevRow = rowOff - width;
    const nextRow = rowOff + width;
    for (let x = 1; x < width - 1; x++) {
      const i = rowOff + x;
      const c = luma[i];
      const tl = luma[prevRow + x - 1];
      const t = luma[prevRow + x];
      const tr = luma[prevRow + x + 1];
      const l = luma[i - 1];
      const r = luma[i + 1];
      const bl = luma[nextRow + x - 1];
      const b = luma[nextRow + x];
      const br = luma[nextRow + x + 1];

      const lap = t + b + l + r - 4 * c;
      const gx = (tr - tl + 2 * (r - l) + br - bl) * 0.25;
      const gy = (bl - tl + 2 * (b - t) + br - tr) * 0.25;
      energy[i] = lap * lap + sobelWeight * (gx * gx + gy * gy);
    }
  }

  // Copy 1-px border from nearest interior neighbor so edges have valid focus energy
  if (width >= 3 && height >= 3) {
    const lastRow = (height - 1) * width;
    const prevLastRow = lastRow - width;
    for (let x = 1; x < width - 1; x++) {
      energy[x] = energy[width + x];
      energy[lastRow + x] = energy[prevLastRow + x];
    }
    for (let y = 0; y < height; y++) {
      const r = y * width;
      energy[r] = energy[r + 1];
      energy[r + width - 1] = energy[r + width - 2];
    }
  }

  return energy;
}

function unwrapFrameRGBA(frame) {
  if (!frame) return null;
  if (frame instanceof Uint8ClampedArray || frame instanceof Uint8Array) return frame;
  if (frame.rgba && (frame.rgba instanceof Uint8ClampedArray || frame.rgba instanceof Uint8Array)) {
    return frame.rgba;
  }
  return null;
}

/**
 * All-in-Focus Z-Stack Fusion across 2 to 16 RGBA frames.
 *
 * Computes smoothed local high-frequency focus energy (Laplacian^2 + Sobel^2) per Z-plane,
 * derives overflow-safe power-weighted per-pixel blend weights w_k = (E_k + eps)^p / sum,
 * and synthesizes a crisp all-in-focus RGBA image.
 *
 * @param {Array<Uint8ClampedArray|Uint8Array|{ rgba: Uint8ClampedArray|Uint8Array, width?: number, height?: number }>} frames
 * @param {number} width
 * @param {number} height
 * @param {object} [options]
 * @param {number} [options.sigma]         Gaussian smoothing sigma in px (default ~6 px scaled by image size)
 * @param {number} [options.power=3]       Weight sharpness exponent p
 * @param {number} [options.eps=1.0]       Stability floor for flat background regions
 * @param {number} [options.sobelWeight=0.5] Relative weight of Sobel gradient energy vs Laplacian^2
 * @param {number} [options.maxFrames=16]  Maximum frames to fuse (evenly subsampled if exceeded)
 * @returns {{
 *   rgba: Uint8ClampedArray,
 *   width: number,
 *   height: number,
 *   frame_count: number,
 *   frame_weights: number[],
 *   input_sharpnesses: number[],
 *   best_single_index: number,
 *   best_single_sharpness: number,
 *   fused_sharpness: number,
 *   sharpness_gain: number,
 *   elapsed_ms: number
 * }}
 */
export function fuseFocusStack(frames, width, height, options = {}) {
  const t0 = nowHighRes();

  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("fuseFocusStack requires a non-empty array of RGBA frames.");
  }

  const w = width || frames[0]?.width || 0;
  const h = height || frames[0]?.height || 0;
  if (w < 3 || h < 3) {
    throw new Error(`fuseFocusStack requires valid dimensions (>= 3x3), got ${w}x${h}.`);
  }

  const maxFrames = Math.max(
    2,
    Math.min(16, Number.isFinite(options.maxFrames) ? Math.floor(options.maxFrames) : 16)
  );

  // Evenly subsample if more than maxFrames are provided
  let selectedFrames = frames;
  if (frames.length > maxFrames) {
    selectedFrames = new Array(maxFrames);
    for (let i = 0; i < maxFrames; i++) {
      const idx = Math.round((i * (frames.length - 1)) / (maxFrames - 1));
      selectedFrames[i] = frames[idx];
    }
  }

  const expectedLen = w * h * 4;
  const rgbas = new Array(selectedFrames.length);
  for (let k = 0; k < selectedFrames.length; k++) {
    const buf = unwrapFrameRGBA(selectedFrames[k]);
    if (!buf || buf.length < expectedLen) {
      throw new Error(`Frame ${k} does not contain a valid RGBA buffer for ${w}x${h}.`);
    }
    rgbas[k] = buf;
  }

  const K = rgbas.length;
  const N = w * h;

  // Score input frames for reporting and sharpness gain calculation
  const inputSharpnesses = new Array(K);
  let bestSingleIndex = 0;
  let bestSingleSharpness = -Infinity;
  for (let k = 0; k < K; k++) {
    const s = computeFrameSharpness(rgbas[k], w, h).sharpness;
    inputSharpnesses[k] = s;
    if (s > bestSingleSharpness) {
      bestSingleSharpness = s;
      bestSingleIndex = k;
    }
  }

  // Single-frame trivial fallback
  if (K === 1) {
    const out = new Uint8ClampedArray(expectedLen);
    out.set(rgbas[0].subarray(0, expectedLen));
    return {
      rgba: out,
      width: w,
      height: h,
      frame_count: 1,
      frame_weights: [1],
      input_sharpnesses: inputSharpnesses,
      best_single_index: 0,
      best_single_sharpness: bestSingleSharpness,
      fused_sharpness: bestSingleSharpness,
      sharpness_gain: 1,
      elapsed_ms: nowHighRes() - t0,
    };
  }

  const defaultSigma = Math.max(2, 6 * (Math.max(w, h) / 800));
  const sigma = Number.isFinite(options.sigma) && options.sigma > 0 ? options.sigma : defaultSigma;
  const power = Number.isFinite(options.power) && options.power > 0 ? options.power : 3;
  const eps = Number.isFinite(options.eps) && options.eps > 0 ? options.eps : 1.0;
  const sobelWeight =
    Number.isFinite(options.sobelWeight) && options.sobelWeight >= 0 ? options.sobelWeight : 0.5;

  // Step 1 & 2: Local high-frequency focus energy + separable Gaussian smoothing per frame
  const energyMaps = new Array(K);
  for (let k = 0; k < K; k++) {
    const rawEnergy = computeLocalFocusEnergy(rgbas[k], w, h, sobelWeight);
    energyMaps[k] = smoothEnergyMap(rawEnergy, w, h, sigma);
  }

  // Step 3: Overflow-safe power-weighted per-pixel fusion
  const outRgba = new Uint8ClampedArray(expectedLen);
  const weightSums = new Float64Array(K);
  const wBuf = new Float64Array(K);

  const isP2 = power === 2;
  const isP3 = power === 3;
  const isP4 = power === 4;

  for (let i = 0, p = 0; i < N; i++, p += 4) {
    let maxE = 0;
    for (let k = 0; k < K; k++) {
      const e = energyMaps[k][i] + eps;
      if (e > maxE) maxE = e;
    }
    const invMaxE = 1 / maxE;

    let sumW = 0;
    for (let k = 0; k < K; k++) {
      const r = (energyMaps[k][i] + eps) * invMaxE;
      let wk;
      if (isP3) {
        wk = r * r * r;
      } else if (isP2) {
        wk = r * r;
      } else if (isP4) {
        const r2 = r * r;
        wk = r2 * r2;
      } else {
        wk = Math.pow(r, power);
      }
      wBuf[k] = wk;
      sumW += wk;
    }

    const invSumW = 1 / sumW;
    let rAcc = 0;
    let gAcc = 0;
    let bAcc = 0;

    for (let k = 0; k < K; k++) {
      const wk = wBuf[k] * invSumW;
      weightSums[k] += wk;
      const src = rgbas[k];
      rAcc += src[p] * wk;
      gAcc += src[p + 1] * wk;
      bAcc += src[p + 2] * wk;
    }

    outRgba[p] = Math.round(rAcc);
    outRgba[p + 1] = Math.round(gAcc);
    outRgba[p + 2] = Math.round(bAcc);
    outRgba[p + 3] = 255;
  }

  const frameWeights = new Array(K);
  for (let k = 0; k < K; k++) {
    frameWeights[k] = weightSums[k] / N;
  }

  const fusedSharpness = computeFrameSharpness(outRgba, w, h).sharpness;
  const sharpnessGain = bestSingleSharpness > 1e-9 ? fusedSharpness / bestSingleSharpness : 1;

  return {
    rgba: outRgba,
    width: w,
    height: h,
    frame_count: K,
    frame_weights: frameWeights,
    input_sharpnesses: inputSharpnesses,
    best_single_index: bestSingleIndex,
    best_single_sharpness: bestSingleSharpness,
    fused_sharpness: fusedSharpness,
    sharpness_gain: sharpnessGain,
    elapsed_ms: nowHighRes() - t0,
  };
}

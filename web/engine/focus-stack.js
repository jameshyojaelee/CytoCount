/**
 * CytoCount: Shake-Free Auto-Snap, Burst-Best Focus & Z-Stack Focus Fusion.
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
 *  - fuseFocusStackRGBA(frames, options)
 */

const MAX_SHARPNESS_SIDE = 320;
const THUMB_W = 64;
const THUMB_H = 48;

// Sharpness is reported as if every frame had this mean luma, so one threshold fits any lamp setting.
const REF_LUMA = 205;
// Below this mean luma, normalization stops growing so near-black frames cannot amplify sensor noise.
const MIN_NORM_LUMA = 16;
// Variance attributed to noise is subtracted with this margin, so a blank noisy field scores 0.
const NOISE_MARGIN = 1.25;
// Fine-to-coarse detail ratio at the 320 px working size. It hardly depends on cell density or
// contrast: 0.17 to 0.43 on synthetic slides with 2 to 2.6 px blur (840 px frame), 0.64 to 1.6 in focus.
const ACUITY_BLURRED = 0.36;
const ACUITY_SHARP = 0.8;
// Blurred frames keep a small score so that they can still be ranked against each other.
const ACUITY_FLOOR = 0.05;

function nowHighRes() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Downsample RGBA into a grayscale Float32Array (0..255) with max side <= MAX_SHARPNESS_SIDE.
 * Each output pixel averages up to 3x3 evenly spread taps of its source block, which suppresses
 * shot noise and aliasing at a cost that does not grow with the camera resolution.
 */
function downsampleGrayscale(rgba, width, height) {
  const maxDim = Math.max(width, height);
  const scale = maxDim > MAX_SHARPNESS_SIDE ? MAX_SHARPNESS_SIDE / maxDim : 1;
  const dw = scale < 1 ? Math.max(3, Math.round(width * scale)) : width;
  const dh = scale < 1 ? Math.max(3, Math.round(height * scale)) : height;

  const tapsFor = (srcLen, dstLen) => {
    const f = srcLen / dstLen;
    const n = Math.min(3, Math.max(1, Math.ceil(f - 0.01)));
    const taps = new Int32Array(dstLen * n);
    for (let o = 0; o < dstLen; o++) {
      for (let t = 0; t < n; t++) {
        taps[o * n + t] = Math.min(srcLen - 1, Math.floor((o + (t + 0.5) / n) * f));
      }
    }
    return { taps, n };
  };
  const { taps: tx, n: nx } = tapsFor(width, dw);
  const { taps: ty, n: ny } = tapsFor(height, dh);

  const gray = new Float32Array(dw * dh);
  const inv = 1 / (nx * ny);
  for (let oy = 0; oy < dh; oy++) {
    const outRow = oy * dw;
    for (let j = 0; j < ny; j++) {
      const base = ty[oy * ny + j] * width;
      for (let ox = 0, k = 0; ox < dw; ox++) {
        let sum = 0;
        for (let i = 0; i < nx; i++, k++) {
          const p = (base + tx[k]) << 2;
          sum += 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
        }
        gray[outRow + ox] += sum * inv;
      }
    }
  }

  const marginX = Math.floor(dw * 0.15);
  const marginY = Math.floor(dh * 0.15);
  let centerSum = 0;
  let centerCount = 0;
  for (let y = marginY; y < dh - marginY; y++) {
    for (let x = marginX; x < dw - marginX; x++) {
      centerSum += gray[y * dw + x];
      centerCount++;
    }
  }
  return { gray, dw, dh, centerMean: centerCount > 0 ? centerSum / centerCount : 0 };
}

/** Separable [1 2 1]/4 smoothing with taps `step` pixels apart and clamped edges. */
function binomialSmooth(src, w, h, step) {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const l = x >= step ? x - step : 0;
      const r = x + step < w ? x + step : w - 1;
      tmp[row + x] = 0.25 * (src[row + l] + src[row + r]) + 0.5 * src[row + x];
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const up = (y >= step ? y - step : 0) * w;
    const dn = (y + step < h ? y + step : h - 1) * w;
    for (let x = 0; x < w; x++) {
      out[row + x] = 0.25 * (tmp[up + x] + tmp[dn + x]) + 0.5 * tmp[row + x];
    }
  }
  return out;
}

// Histogram of absolute detail values for a fast median: 1/128 level per bin, last bin open-ended.
const NOISE_BINS = 8192;
const NOISE_BIN_SCALE = 128;

/**
 * Noise variance of a zero-mean detail signal, from the median absolute value. Cells and grid lines
 * cover a minority of the field, so the median sees the background noise and not the structure.
 */
function noiseVarianceFromHistogram(hist, total) {
  let seen = 0;
  for (let i = 0; i < NOISE_BINS; i++) {
    seen += hist[i];
    if (seen * 2 > total) {
      const sigma = i === 0 ? 0 : (1.4826 * (i + 0.5)) / NOISE_BIN_SCALE;
      return sigma * sigma;
    }
  }
  return 0;
}

function noiseBin(v) {
  const b = (v < 0 ? -v : v) * NOISE_BIN_SCALE;
  return b < NOISE_BINS ? b | 0 : NOISE_BINS - 1;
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
 * `sharpness` is the 4-neighbor Laplacian variance of a <= 320 px grayscale copy, minus a robust noise
 * estimate, scaled to a common mean luma, and weighted by a fine-to-coarse detail ratio. The ratio is
 * what separates "few sharp cells" from "many blurred cells", which variance alone cannot do.
 * Dark eyepiece rim pixels (and the rim boundary) are ignored when the center is lit.
 * A score of 18 or more is in focus; blurred frames and featureless noise stay below it.
 *
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {{ sharpness: number, tenengrad: number, acuity: number, noise_sigma: number, lumaThumb: Float32Array, meanLuma: number, elapsed_ms: number }}
 */
export function computeFrameSharpness(rgba, width, height) {
  const t0 = nowHighRes();

  if (!rgba || width < 3 || height < 3 || rgba.length < width * height * 4) {
    return {
      sharpness: 0,
      tenengrad: 0,
      acuity: 0,
      noise_sigma: 0,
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
  // The threshold is relative to the center so that a dimmer lamp gives the same mask.
  const rimDarkThresh = centerMean >= 12 ? centerMean * 0.17 : -1;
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
      // Dilate the dark rim mask past the reach of the coarse detail filter, so the high-contrast
      // circular eyepiece step edge never inflates focus sharpness.
      skipMask = new Uint8Array(dw * dh);
      const dilateR = 4;
      for (let y = 0; y < dh; y++) {
        const rowOff = y * dw;
        for (let x = 0; x < dw; x++) {
          const at = rowOff + x;
          if (!rawDark[at]) continue;
          if (
            x > 0 && x < dw - 1 && y > 0 && y < dh - 1 &&
            rawDark[at - 1] && rawDark[at + 1] && rawDark[at - dw] && rawDark[at + dw]
          ) {
            skipMask[at] = 1; // Only the edge of the rim has to be dilated.
            continue;
          }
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

  const smooth1 = binomialSmooth(gray, dw, dh, 1);
  const smooth2 = binomialSmooth(smooth1, dw, dh, 2);

  let sumLapSq = 0;
  let sumFineSq = 0;
  let sumCoarseSq = 0;
  let sumTenengrad = 0;
  let sumLuma = 0;
  let count = 0;
  const histLap = new Uint32Array(NOISE_BINS);
  const histFine = new Uint32Array(NOISE_BINS);
  const histCoarse = new Uint32Array(NOISE_BINS);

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
      const fine = c - smooth1[idx];
      const coarse = smooth1[idx] - smooth2[idx];
      sumLapSq += lap * lap;
      sumFineSq += fine * fine;
      sumCoarseSq += coarse * coarse;
      histLap[noiseBin(lap)]++;
      histFine[noiseBin(fine)]++;
      histCoarse[noiseBin(coarse)]++;

      const gx = (tr - tl + 2 * (r - l) + br - bl) * 0.25;
      const gy = (bl - tl + 2 * (b - t) + br - tr) * 0.25;
      sumTenengrad += gx * gx + gy * gy;

      sumLuma += c;
      count++;
    }
  }

  let sharpness = 0;
  let tenengrad = 0;
  let acuity = 0;
  let noiseSigma = 0;
  let meanLuma = centerMean;

  if (count > 0) {
    const invN = 1 / count;
    meanLuma = sumLuma * invN;
    const norm = REF_LUMA / Math.max(MIN_NORM_LUMA, meanLuma);
    const signal = (sumSq, noiseVar) => Math.max(0, sumSq * invN - NOISE_MARGIN * noiseVar);

    const lapNoise = noiseVarianceFromHistogram(histLap, count);
    // A 4-neighbor Laplacian has 20x the variance of the per-pixel noise it is applied to.
    noiseSigma = Math.sqrt(lapNoise / 20);
    const lapVar = signal(sumLapSq, lapNoise) * norm * norm;
    const fine = signal(sumFineSq, noiseVarianceFromHistogram(histFine, count));
    const coarse = signal(sumCoarseSq, noiseVarianceFromHistogram(histCoarse, count));
    acuity = coarse > 1e-9 ? fine / coarse : 0;

    const ramp = Math.max(0, Math.min(1, (acuity - ACUITY_BLURRED) / (ACUITY_SHARP - ACUITY_BLURRED)));
    sharpness = lapVar * (ACUITY_FLOOR + (1 - ACUITY_FLOOR) * ramp * ramp * (3 - 2 * ramp));
    tenengrad = sumTenengrad * invN * norm * norm;
  }

  return {
    sharpness,
    tenengrad,
    acuity,
    noise_sigma: noiseSigma,
    lumaThumb,
    meanLuma,
    elapsed_ms: nowHighRes() - t0,
  };
}

/** Fast 256-bin quantile (0..1) for normalized luma thumbnails. */
function thumbQuantile(thumb, n, frac) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const v = thumb[i];
    const b = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255) | 0;
    hist[b]++;
  }
  const target = Math.floor(n * frac);
  let seen = 0;
  for (let b = 0; b < 256; b++) {
    seen += hist[b];
    if (seen > target) return (b + 0.5) / 255;
  }
  return 1;
}

/**
 * Mark dark eyepiece surround pixels (connected to the frame edge in either 64x48 thumbnail),
 * dilated by 1 thumbnail pixel so slight eyepiece rim shift never inflates frame motion.
 * Returns null when neither frame has a dark eyepiece surround.
 */
function buildThumbRimMask(thumbA, thumbB, litA, litB) {
  const threshA = litA * 0.45;
  const threshB = litB * 0.45;
  const isDark = (i) => thumbA[i] < threshA || thumbB[i] < threshB;

  const rim = new Uint8Array(THUMB_W * THUMB_H);
  const stack = [];
  const pushEdge = (i) => {
    if (!rim[i] && isDark(i)) {
      rim[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < THUMB_W; x++) {
    pushEdge(x);
    pushEdge((THUMB_H - 1) * THUMB_W + x);
  }
  for (let y = 1; y < THUMB_H - 1; y++) {
    pushEdge(y * THUMB_W);
    pushEdge(y * THUMB_W + THUMB_W - 1);
  }
  if (stack.length < 4) return null;

  while (stack.length) {
    const i = stack.pop();
    const x = i % THUMB_W;
    if (x > 0) pushEdge(i - 1);
    if (x < THUMB_W - 1) pushEdge(i + 1);
    if (i >= THUMB_W) pushEdge(i - THUMB_W);
    if (i < (THUMB_H - 1) * THUMB_W) pushEdge(i + THUMB_W);
  }

  // Dilate by 1 thumbnail pixel to absorb minor eyepiece rim shift
  const dilated = new Uint8Array(THUMB_W * THUMB_H);
  for (let y = 0; y < THUMB_H; y++) {
    const row = y * THUMB_W;
    for (let x = 0; x < THUMB_W; x++) {
      if (!rim[row + x]) continue;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < THUMB_H - 1 ? y + 1 : THUMB_H - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < THUMB_W - 1 ? x + 1 : THUMB_W - 1;
      for (let yy = y0; yy <= y1; yy++) {
        const rr = yy * THUMB_W;
        for (let xx = x0; xx <= x1; xx++) dilated[rr + xx] = 1;
      }
    }
  }
  return dilated;
}

/**
 * Mean absolute pixel difference (0..1) between two normalized lumaThumb buffers.
 * Masks out dark eyepiece surround pixels and mean-normalizes brightness over the
 * bright interior so minor smartphone AE exposure flicker and dark rim jitter do not
 * falsely block Auto-Snap.
 *
 * @param {Float32Array|ArrayLike<number>} thumbA
 * @param {Float32Array|ArrayLike<number>} thumbB
 * @returns {number}
 */
export function computeFrameMotion(thumbA, thumbB) {
  if (!thumbA || !thumbB) return 0;
  const n = Math.min(thumbA.length, thumbB.length);
  if (n === 0) return 0;

  const litA = thumbQuantile(thumbA, n, 0.75);
  const litB = thumbQuantile(thumbB, n, 0.75);

  // Near-black frames or abrupt light-off transitions fall back to raw MAD.
  if (litA < 0.02 || litB < 0.02) {
    let rawSum = 0;
    for (let i = 0; i < n; i++) rawSum += Math.abs(thumbA[i] - thumbB[i]);
    const mad = rawSum / n;
    return mad < 0 ? 0 : mad > 1 ? 1 : mad;
  }

  const rimMask = n === THUMB_W * THUMB_H ? buildThumbRimMask(thumbA, thumbB, litA, litB) : null;
  const minA = litA * 0.25;
  const minB = litB * 0.25;

  let sumA = 0;
  let sumB = 0;
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    if (rimMask ? rimMask[i] : (thumbA[i] < minA || thumbB[i] < minB)) continue;
    sumA += thumbA[i];
    sumB += thumbB[i];
    validCount++;
  }

  if (validCount < Math.max(4, Math.floor(n * 0.05))) {
    let rawSum = 0;
    for (let i = 0; i < n; i++) rawSum += Math.abs(thumbA[i] - thumbB[i]);
    const mad = rawSum / n;
    return mad < 0 ? 0 : mad > 1 ? 1 : mad;
  }

  const meanA = sumA / validCount;
  const meanB = sumB / validCount;
  const ratio = Math.max(meanA, meanB) / Math.max(1e-4, Math.min(meanA, meanB));
  // Normalize moderate AE exposure flicker; extreme jumps (>2.5x, e.g. pulling off eyepiece) stay unnormalized.
  const normalize = ratio <= 2.5 && meanA > 1e-4 && meanB > 1e-4;
  const refMean = 0.5 * (meanA + meanB);
  const scaleA = normalize ? refMean / meanA : 1;
  const scaleB = normalize ? refMean / meanB : 1;

  let diffSum = 0;
  for (let i = 0; i < n; i++) {
    if (rimMask ? rimMask[i] : (thumbA[i] < minA || thumbB[i] < minB)) continue;
    diffSum += Math.abs(thumbA[i] * scaleA - thumbB[i] * scaleB);
  }
  const mad = diffSum / validCount;
  return mad < 0 ? 0 : mad > 1 ? 1 : mad;
}

// Scene-change test against the captured frame, on 3x3 averages of thumbnail detail. The average
// cancels focus changes, which only spread light locally. On synthetic slides a motionless scene
// (noise, exposure flicker, mild focus hunting) differs in up to 10 places; another square with only
// 5 cells and a perfectly aligned grid differs in 60 or more. A few px of hand tremor also exceeds the
// limit, so a frame that fails this quick test is then registered to the captured one.
const SCENE_DETAIL_DELTA = 0.005;
const SCENE_CHANGED_PLACES = 30;
const SCENE_CHANGED_FRAMES = 2;
// Drift of up to 3% of the longer image side (24 px of 800) still counts as the same view.
const SAME_VIEW_SHIFT = 0.03;

/**
 * Relative local contrast of a luma thumbnail (value / local mean - 1). Exposure changes and uneven
 * light cancel out, and pixels near a dark eyepiece rim are marked NaN.
 */
function thumbDetail(thumb) {
  const lit = Float32Array.from(thumb).sort()[Math.floor(thumb.length * 0.6)];
  const rim = new Uint8Array(thumb.length);
  for (let y = 0; y < THUMB_H; y++) {
    for (let x = 0; x < THUMB_W; x++) {
      if (thumb[y * THUMB_W + x] >= lit * 0.5) continue;
      for (let yy = Math.max(0, y - 2); yy <= Math.min(THUMB_H - 1, y + 2); yy++) {
        for (let xx = Math.max(0, x - 2); xx <= Math.min(THUMB_W - 1, x + 2); xx++) {
          rim[yy * THUMB_W + xx] = 1;
        }
      }
    }
  }
  const detail = new Float32Array(thumb.length).fill(NaN);
  for (let y = 0; y < THUMB_H; y++) {
    for (let x = 0; x < THUMB_W; x++) {
      const i = y * THUMB_W + x;
      if (rim[i]) continue;
      let sum = 0;
      let n = 0;
      for (let yy = Math.max(0, y - 3); yy <= Math.min(THUMB_H - 1, y + 3); yy++) {
        for (let xx = Math.max(0, x - 3); xx <= Math.min(THUMB_W - 1, x + 3); xx++) {
          const j = yy * THUMB_W + xx;
          if (rim[j]) continue;
          sum += thumb[j];
          n++;
        }
      }
      detail[i] = thumb[i] / Math.max(sum / n, 0.01) - 1;
    }
  }
  return detail;
}

function detailChanged(detailA, detailB) {
  let changed = 0;
  for (let y = 1; y < THUMB_H - 1; y++) {
    for (let x = 1; x < THUMB_W - 1; x++) {
      let sum = 0;
      for (let row = y - 1; row <= y + 1; row++) {
        const i = row * THUMB_W + x;
        sum += detailA[i - 1] - detailB[i - 1] + detailA[i] - detailB[i] + detailA[i + 1] - detailB[i + 1];
      }
      // NaN (rim) compares false, so places touching the rim never count.
      if (Math.abs(sum) > SCENE_DETAIL_DELTA * 9) changed++;
    }
  }
  return changed >= SCENE_CHANGED_PLACES;
}

/** What the monitor remembers of a captured frame to recognize the same view later. */
function captureView(rgba, width, height, lumaThumb) {
  const { gray, dw, dh } = downsampleGrayscale(rgba, width, height);
  // Match radii are defined in px of an 800 px frame.
  const luma = { data: gray, w: dw, h: dh, f: 800 / Math.max(dw, dh) };
  const mask = eyepieceRimMask(luma, Math.ceil(16 / luma.f));
  const top = matchImage(luma, mask && { mask, w: dw, h: dh, f: luma.f });
  return { detail: thumbDetail(lumaThumb), top, cells: withoutGridLines(top) };
}

/** True when a frame shows other cells than the captured view, or the same ones moved a long way. */
function sceneChanged(captured, rgba, width, height, lumaThumb) {
  if (!detailChanged(captured.detail, thumbDetail(lumaThumb))) return false;
  const view = captureView(rgba, width, height, lumaThumb);
  if (view.top.w !== captured.top.w || view.top.h !== captured.top.h) return true;
  const limit = Math.round(SAME_VIEW_SHIFT * Math.max(view.top.w, view.top.h));
  // One step past the limit, so that a larger move is seen as such.
  const { dx, dy } = searchShift(captured.top, view.top, 0, 0, limit + 1, 2);
  if (Math.max(Math.abs(dx), Math.abs(dy)) > limit) return true;
  return residualOf(maskedNcc(captured.cells, view.cells, dx, dy)) > MAX_ALIGN_RESIDUAL;
}

/**
 * Stateful real-time shake-free auto-snap monitor for live microscope eyepiece capture.
 *
 * After it reports "ready" the monitor stays disarmed until the view differs from the captured frame,
 * so a slide left still with the camera open is captured once, even with hand tremor, flicker, or
 * noise. Movement during the cooldown counts.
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
  let captured = null; // view of the last captured frame, kept while disarmed
  let changedFrames = 0;

  function reset() {
    prevThumb = null;
    stableCount = 0;
    inBurst = false;
    burstFrames = [];
    cooldownUntil = -Infinity;
    captured = null;
    changedFrames = 0;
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

    if (captured) {
      changedFrames = sceneChanged(captured, rgba, width, height, lumaThumb) ? changedFrames + 1 : 0;
      if (changedFrames >= SCENE_CHANGED_FRAMES) captured = null;
    }

    if (now < cooldownUntil || captured) {
      return {
        status: "seeking",
        sharpness,
        motion,
        progress: 0,
        bestFrame: null,
        hint: captured ? "Move to next square" : "Hold steady",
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
    captured = captureView(rgba, width, height, lumaThumb);
    changedFrames = 0;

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
  let bestTenengrad = -Infinity;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const { sharpness, tenengrad } =
      f && f.rgba && f.width && f.height
        ? computeFrameSharpness(f.rgba, f.width, f.height)
        : { sharpness: 0, tenengrad: 0 };
    scores[i] = sharpness;
    // Edge energy breaks ties between frames that all score 0.
    if (sharpness > bestSharpness || (sharpness === bestSharpness && tenengrad > bestTenengrad)) {
      bestSharpness = sharpness;
      bestTenengrad = tenengrad;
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

// ---------- Frame registration ----------

const ALIGN_MAX_SIDE = 200;
const MAX_SHIFT_PX = 24;
// The search runs past the accepted range so that a larger shift is seen and rejected, not clamped.
const SEARCH_SHIFT_PX = 32;
// Residual of the cells after the best shift and gain, sqrt(1 - NCC^2) with straight grid lines
// removed: 0 is a perfect match, 1 is unrelated.
const MAX_ALIGN_RESIDUAL = 0.75;
// A tile whose own best shift is further than this from the frame shift would show its cells twice.
// Modestly widened to 2.8 px to tolerate minor focus breathing and sub-degree handheld wrist roll.
const MAX_TILE_DRIFT_PX = 2.8;

/** Luma averaged over f x f blocks (whole blocks only, so block k starts exactly at pixel k * f). */
function boxLuma(rgba, width, height, f) {
  const w = Math.floor(width / f);
  const h = Math.floor(height / f);
  const out = new Float32Array(w * h);
  const inv = 1 / (f * f);
  for (let y = 0; y < h * f; y++) {
    const outRow = ((y / f) | 0) * w;
    let p = y * width * 4;
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = 0; k < f; k++, p += 4) {
        sum += 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      }
      out[outRow + x] += sum * inv;
    }
  }
  return { data: out, w, h, f };
}

/** Mean over a (2r+1)^2 window of the pixels where `mask` is 0. */
function maskedBoxMean({ data, w, h }, mask, r) {
  const sums = new Float64Array((w + 1) * (h + 1));
  const counts = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    let rowCount = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask || !mask[i]) {
        rowSum += data[i];
        rowCount++;
      }
      const at = (y + 1) * (w + 1) + x + 1;
      sums[at] = sums[at - w - 1] + rowSum;
      counts[at] = counts[at - w - 1] + rowCount;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const a = Math.max(0, y - r) * (w + 1);
    const b = Math.min(h, y + r + 1) * (w + 1);
    for (let x = 0; x < w; x++) {
      const l = Math.max(0, x - r);
      const e = Math.min(w, x + r + 1);
      const n = counts[b + e] - counts[a + e] - counts[b + l] + counts[a + l];
      out[y * w + x] = n > 0 ? (sums[b + e] - sums[a + e] - sums[b + l] + sums[a + l]) / n : 0;
    }
  }
  return out;
}

/**
 * Dark eyepiece surround of a coarse luma image: the dark region connected to the image corners, grown
 * by `grow` pixels. Dark cells inside the field are not part of it. Returns null when there is none.
 */
function eyepieceRimMask({ data, w, h }, grow) {
  const lit = Float32Array.from(data).sort()[Math.floor(data.length * 0.7)];
  const thresh = lit * 0.7; // includes the soft edge, which would otherwise outweigh the cells
  const mask = new Uint8Array(w * h);
  const stack = [0, w - 1, (h - 1) * w, h * w - 1].filter((i) => data[i] < thresh);
  if (stack.length < 2) return null;
  for (const i of stack) mask[i] = 1;
  const visit = (i) => {
    if (!mask[i] && data[i] < thresh) {
      mask[i] = 1;
      stack.push(i);
    }
  };
  while (stack.length) {
    const i = stack.pop();
    const x = i % w;
    if (x > 0) visit(i - 1);
    if (x < w - 1) visit(i + 1);
    if (i >= w) visit(i - w);
    if (i < (h - 1) * w) visit(i + w);
  }
  const near = maskedBoxMean({ data: Float32Array.from(mask), w, h }, null, grow);
  for (let i = 0; i < mask.length; i++) mask[i] = near[i] > 1e-6 ? 1 : 0;
  return mask;
}

/**
 * Detail image for matching: smoothed luma minus the local mean, 0 inside the eyepiece rim.
 * Smoothing brings sharp and defocused planes closer together; the local mean removes uneven light.
 */
function matchImage(luma, rim) {
  const { w, h, f } = luma;
  let mask = null;
  if (rim) {
    mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const ry = Math.min(rim.h - 1, Math.floor(((y + 0.5) * f) / rim.f)) * rim.w;
      for (let x = 0; x < w; x++) {
        mask[y * w + x] = rim.mask[ry + Math.min(rim.w - 1, Math.floor(((x + 0.5) * f) / rim.f))];
      }
    }
  }
  const smooth = maskedBoxMean(luma, mask, Math.max(1, Math.round(3 / f)));
  const local = maskedBoxMean(luma, mask, Math.max(3, Math.round(30 / f)));
  for (let i = 0; i < smooth.length; i++) smooth[i] = mask && mask[i] ? 0 : smooth[i] - local[i];
  return { data: smooth, mask, w, h, f };
}

/**
 * The match image without straight rulings: the mean along the row and along the column is removed.
 * Neighboring squares share the same grid, so only what is left can tell them apart.
 */
function withoutGridLines({ data, mask, w, h, f }) {
  const r = 20;
  const out = Float32Array.from(data);
  const subtractRunningMean = (start, stride, len) => {
    let sum = 0;
    let n = 0;
    const add = (i, sign) => {
      const at = start + i * stride;
      if (mask && mask[at]) return;
      sum += sign * data[at];
      n += sign;
    };
    for (let i = 0; i < Math.min(r, len); i++) add(i, 1);
    for (let i = 0; i < len; i++) {
      if (i + r < len) add(i + r, 1);
      if (i - r - 1 >= 0) add(i - r - 1, -1);
      if (n > 0) out[start + i * stride] -= sum / n;
    }
  };
  for (let y = 0; y < h; y++) subtractRunningMean(y * w, 1, w);
  for (let x = 0; x < w; x++) subtractRunningMean(x, w, h);
  return { data: out, mask, w, h, f };
}

/** True when an image has no visible structure: all zero, or no heavier-tailed than plain noise. */
function isFeatureless({ data }) {
  let sumSq = 0;
  const abs = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    sumSq += data[i] * data[i];
    abs[i] = Math.abs(data[i]);
  }
  const rms = Math.sqrt(sumSq / data.length);
  return rms < 0.1 || rms < 1.15 * 1.4826 * abs.sort()[abs.length >> 1];
}

/** Build the match images of one frame: about 200 px, about 400 px, and the coarse grid-free one. */
function buildAlignmentPyramid(rgba, width, height) {
  const f0 = Math.max(1, Math.ceil(Math.max(width, height) / ALIGN_MAX_SIDE));
  const f1 = Math.max(1, Math.floor(f0 / 2));
  const coarse = boxLuma(rgba, width, height, f0);
  const mask = eyepieceRimMask(coarse, Math.max(1, Math.ceil(16 / f0)));
  const rim = mask && { mask, w: coarse.w, h: coarse.h, f: f0 };
  const top = matchImage(coarse, rim);
  return {
    top,
    mid: f1 === f0 ? top : matchImage(boxLuma(rgba, width, height, f1), rim),
    cells: withoutGridLines(top),
    featureless: isFeatureless(top),
    rim,
  };
}

/** Sums of products over the overlap of ref(x, y) and frame(x + dx, y + dy), inside one rectangle. */
function correlate(ref, frame, dx, dy, step, x0 = 0, y0 = 0, x1 = ref.w, y1 = ref.h) {
  const a = ref.data;
  const b = frame.data;
  const w = ref.w;
  const xs = Math.max(x0, -dx);
  const xe = Math.min(x1, w - dx);
  const ys = Math.max(y0, -dy);
  const ye = Math.min(y1, ref.h - dy);
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let y = ys; y < ye; y += step) {
    const row = y * w;
    const off = dy * w + dx;
    for (let i = row + xs; i < row + xe; i += step) {
      const u = a[i];
      const v = b[i + off];
      sab += u * v;
      saa += u * u;
      sbb += v * v;
    }
  }
  return { sab, saa, sbb, n: Math.max(0, ye - ys) * Math.max(0, xe - xs) };
}

function nccOf({ sab, saa, sbb }) {
  const d = Math.sqrt(saa * sbb);
  return d > 1e-9 ? sab / d : 0;
}

/** Best shift within `radius` of (cx, cy). Ties go to the shift nearest the starting point. */
function searchShift(ref, frame, cx, cy, radius, step, rect = []) {
  let best = { dx: cx, dy: cy, ncc: nccOf(correlate(ref, frame, cx, cy, step, ...rect)) };
  const start = best.ncc;
  for (let dy = cy - radius; dy <= cy + radius; dy++) {
    for (let dx = cx - radius; dx <= cx + radius; dx++) {
      const ncc = nccOf(correlate(ref, frame, dx, dy, step, ...rect));
      if (ncc > best.ncc + 1e-6) best = { dx, dy, ncc };
    }
  }
  return { ...best, start };
}

const residualOf = (ncc) => Math.sqrt(Math.max(0, 1 - ncc * ncc));

/** Best NCC within 1 px of a shift, over pixels that are outside the eyepiece rim in both frames. */
function maskedNcc(ref, frame, cx, cy) {
  const { w, h } = ref;
  let best = 0;
  for (let dy = cy - 1; dy <= cy + 1; dy++) {
    for (let dx = cx - 1; dx <= cx + 1; dx++) {
      const sums = { sab: 0, saa: 0, sbb: 0 };
      for (let y = Math.max(0, -dy); y < Math.min(h, h - dy); y++) {
        for (let x = Math.max(0, -dx); x < Math.min(w, w - dx); x++) {
          const i = y * w + x;
          const j = i + dy * w + dx;
          if ((ref.mask && ref.mask[i]) || (frame.mask && frame.mask[j])) continue;
          const u = ref.data[i];
          const v = frame.data[j];
          sums.sab += u * v;
          sums.saa += u * u;
          sums.sbb += v * v;
        }
      }
      best = Math.max(best, nccOf(sums));
    }
  }
  return best;
}

/**
 * Final 1 px refinement at full resolution: least squared difference of the green channel after gain
 * matching, on every third pixel outside the eyepiece rim.
 */
function refineShift(refRgba, rgba, w, h, cx, cy, radius, rim) {
  const xs = Math.max(0, -cx + radius);
  const xe = Math.min(w, w - cx - radius);
  const ys = Math.max(0, -cy + radius);
  const ye = Math.min(h, h - cy - radius);
  const at = [];
  let refSum = 0;
  let srcSum = 0;
  for (let y = ys; y < ye; y += 3) {
    const rimRow = rim ? Math.min(rim.h - 1, Math.floor(y / rim.f)) * rim.w : 0;
    for (let x = xs; x < xe; x += 3) {
      if (rim && rim.mask[rimRow + Math.min(rim.w - 1, Math.floor(x / rim.f))]) continue;
      const i = y * w + x;
      at.push(i);
      refSum += refRgba[(i << 2) + 1];
      srcSum += rgba[((i + cy * w + cx) << 2) + 1];
    }
  }
  const idx = Int32Array.from(at);
  const gain = srcSum > 0 ? refSum / srcSum : 1;
  const cost = (dx, dy) => {
    const off = dy * w + dx;
    let sum = 0;
    for (let k = 0; k < idx.length; k++) {
      const d = refRgba[(idx[k] << 2) + 1] - gain * rgba[((idx[k] + off) << 2) + 1];
      sum += d * d;
    }
    return sum;
  };
  let best = { dx: cx, dy: cy, sum: cost(cx, cy) };
  for (let dy = cy - radius; dy <= cy + radius; dy++) {
    for (let dx = cx - radius; dx <= cx + radius; dx++) {
      const sum = cost(dx, dy);
      if (sum < best.sum) best = { dx, dy, sum };
    }
  }
  return best;
}

/**
 * Register one frame to the reference. Returns the full-resolution shift, so that
 * ref(x, y) matches frame(x + dx, y + dy), and `reason` when the frame must not be fused.
 */
function registerFrame(refPyr, pyr, refRgba, rgba, w, h) {
  // Without any structure there is nothing to misalign.
  if (refPyr.featureless && pyr.featureless) return { dx: 0, dy: 0, residual: 0, drift: 0, reason: null };

  const f0 = pyr.top.f;
  const f1 = pyr.mid.f;
  let shift = searchShift(refPyr.top, pyr.top, 0, 0, Math.ceil(SEARCH_SHIFT_PX / f0), f0 > 1 ? 2 : 1);
  const residual = residualOf(maskedNcc(refPyr.cells, pyr.cells, shift.dx, shift.dy));
  const reject = (reason, drift = 0) => ({ dx: shift.dx * f0, dy: shift.dy * f0, residual, drift, reason });
  if (residual > MAX_ALIGN_RESIDUAL) return reject("mismatch");

  if (f1 !== f0) {
    const ratio = f0 / f1;
    shift = searchShift(
      refPyr.mid, pyr.mid, Math.round(shift.dx * ratio), Math.round(shift.dy * ratio), Math.ceil(ratio * 0.5) + 1, 2
    );
  }
  let dx = shift.dx * f1;
  let dy = shift.dy * f1;
  const drift = tileDrift(refPyr.mid, pyr.mid, shift.dx, shift.dy);
  if (f0 > 1) ({ dx, dy } = refineShift(refRgba, rgba, w, h, dx, dy, Math.ceil(f1 * 0.5) + 1, refPyr.rim));

  let reason = null;
  if (Math.max(Math.abs(dx), Math.abs(dy)) > MAX_SHIFT_PX) reason = "shift";
  else if (drift > MAX_TILE_DRIFT_PX) reason = "distortion";
  return { dx, dy, residual, drift, reason };
}

/**
 * Second-largest disagreement, in px, between the frame shift and the best shift of each tile.
 * A single shift cannot describe rotation or zoom, which would duplicate cells away from the center.
 */
function tileDrift(ref, frame, cx, cy) {
  const f = ref.f;
  const drifts = [];
  const total = correlate(ref, frame, cx, cy, 2);
  for (let ty = 0; ty < 3; ty++) {
    for (let tx = 0; tx < 4; tx++) {
      const rect = [
        Math.floor((tx * ref.w) / 4), Math.floor((ty * ref.h) / 3),
        Math.floor(((tx + 1) * ref.w) / 4), Math.floor(((ty + 1) * ref.h) / 3),
      ];
      const here = correlate(ref, frame, cx, cy, 2, ...rect);
      // Skip tiles with little structure in either frame: their best shift is random.
      if (here.saa < (0.2 * total.saa) / 12 || here.sbb < (0.2 * total.sbb) / 12) continue;
      const best = searchShift(ref, frame, cx, cy, Math.ceil(8 / f), 2, rect);
      if (best.ncc < 0.5 || best.ncc - best.start < 0.1) {
        drifts.push(0);
        continue;
      }
      drifts.push(f * Math.max(Math.abs(best.dx - cx), Math.abs(best.dy - cy)));
    }
  }
  drifts.sort((a, b) => b - a);
  return drifts[1] || 0;
}

/** Per-channel gain that matches the frame to the reference over their unclipped overlap. */
function matchGains(refRgba, rgba, w, h, dx, dy) {
  const ref = [0, 0, 0];
  const src = [0, 0, 0];
  for (let y = Math.max(0, -dy); y < Math.min(h, h - dy); y += 3) {
    for (let x = Math.max(0, -dx); x < Math.min(w, w - dx); x += 3) {
      const p = (y * w + x) << 2;
      const q = ((y + dy) * w + x + dx) << 2;
      let ok = true;
      for (let c = 0; c < 3 && ok; c++) {
        ok = refRgba[p + c] > 4 && refRgba[p + c] < 251 && rgba[q + c] > 4 && rgba[q + c] < 251;
      }
      if (!ok) continue;
      for (let c = 0; c < 3; c++) {
        ref[c] += refRgba[p + c];
        src[c] += rgba[q + c];
      }
    }
  }
  return ref.map((v, c) => (src[c] > 0 ? Math.max(0.33, Math.min(3, v / src[c])) : 1));
}

/** Fraction of pixels with a channel at the top of the 8-bit range. */
function clippedFraction(rgba, len) {
  let n = 0;
  let clipped = 0;
  for (let p = 0; p < len; p += 28) {
    n++;
    if (rgba[p] >= 254 || rgba[p + 1] >= 254 || rgba[p + 2] >= 254) clipped++;
  }
  return n ? clipped / n : 0;
}

/**
 * Focus energy of one output row of a shifted plane, in reference brightness. Pixels outside the
 * frame, inside its eyepiece rim, or clipped by a brighter exposure get no or almost no weight.
 */
function fillRowEnergy(out, plane, rgba, y, w, h, eps) {
  const { dx, dy, energy, energyScale, gains, rim } = plane;
  out.fill(0);
  const sy = y + dy;
  if (sy < 0 || sy >= h) return;
  const rimRow = rim ? Math.min(rim.h - 1, Math.floor(sy / rim.f)) * rim.w : 0;
  const brighter = Math.min(gains[0], gains[1], gains[2]) < 0.97;
  const xe = Math.min(w, w - dx);
  for (let x = Math.max(0, -dx); x < xe; x++) {
    const sx = x + dx;
    if (rim && rim.mask[rimRow + Math.min(rim.w - 1, Math.floor(sx / rim.f))]) continue;
    const i = sy * w + sx;
    let e = energy[i] * energyScale + eps;
    if (brighter) {
      const q = i << 2;
      if (rgba[q] >= 254 || rgba[q + 1] >= 254 || rgba[q + 2] >= 254) e *= 0.2;
    }
    out[x] = e;
  }
}

/**
 * All-in-Focus Z-Stack Fusion across 2 to 16 RGBA frames.
 *
 * Each frame is first shifted onto the sharpest frame and matched to its brightness. Frames that do not
 * line up (over 24 px of shift, rotation, another scene) are left out; with fewer than 2 usable frames
 * the sharpest single frame is returned unchanged with `fallback_single_frame: true` and a warning.
 *
 * Then computes smoothed local high-frequency focus energy (Laplacian^2 + Sobel^2) per Z-plane,
 * derives overflow-safe power-weighted per-pixel blend weights w_k = (E_k + eps)^p / sum,
 * and synthesizes a crisp all-in-focus RGBA image. Per-frame arrays keep the input order, and frames
 * that were left out have weight 0.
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
 *   frame_count: number,             Frames that were actually fused
 *   fallback_single_frame: boolean,
 *   warning: string|null,
 *   reference_index: number,
 *   frame_shifts: Array<{ dx: number, dy: number, residual: number, drift_px: number, gain: number, rejected: string|null }>,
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

  // Score input frames for reporting, sharpness gain calculation, and the fallback
  const picked = pickSharpestFrame(rgbas.map((rgba) => ({ rgba, width: w, height: h })));
  const inputSharpnesses = picked.scores;
  const bestSingleIndex = picked.index;
  const bestSingleSharpness = picked.sharpness;

  const singleFrameResult = (extra) => {
    const out = new Uint8ClampedArray(expectedLen);
    out.set(rgbas[bestSingleIndex].subarray(0, expectedLen));
    return {
      rgba: out,
      width: w,
      height: h,
      frame_count: 1,
      frame_weights: rgbas.map((_, k) => (k === bestSingleIndex ? 1 : 0)),
      input_sharpnesses: inputSharpnesses,
      best_single_index: bestSingleIndex,
      best_single_sharpness: bestSingleSharpness,
      fused_sharpness: bestSingleSharpness,
      sharpness_gain: 1,
      ...extra,
      elapsed_ms: nowHighRes() - t0,
    };
  };

  if (K === 1) {
    return singleFrameResult({
      fallback_single_frame: false,
      warning: null,
      reference_index: 0,
      frame_shifts: [{ dx: 0, dy: 0, residual: 0, drift_px: 0, gain: 1, rejected: null }],
    });
  }

  // Align and brightness-match to the sharpest frame, unless an equally usable frame clips less.
  const clipped = rgbas.map((rgba) => clippedFraction(rgba, expectedLen));
  const minClipped = Math.min(...clipped);
  let refIndex = bestSingleIndex;
  if (clipped[bestSingleIndex] > minClipped + 0.005) {
    let alt = -1;
    for (let k = 0; k < K; k++) {
      if (clipped[k] > minClipped + 0.005 || inputSharpnesses[k] < 0.5 * bestSingleSharpness) continue;
      if (alt < 0 || inputSharpnesses[k] > inputSharpnesses[alt]) alt = k;
    }
    if (alt >= 0) refIndex = alt;
  }

  const refPyr = buildAlignmentPyramid(rgbas[refIndex], w, h);
  const planes = [];
  const frameShifts = new Array(K);
  for (let k = 0; k < K; k++) {
    const isRef = k === refIndex;
    const pyr = isRef ? refPyr : buildAlignmentPyramid(rgbas[k], w, h);
    const reg = isRef ? { dx: 0, dy: 0, residual: 0, drift: 0, reason: null } : registerFrame(refPyr, pyr, rgbas[refIndex], rgbas[k], w, h);
    const gains = isRef || reg.reason ? [1, 1, 1] : matchGains(rgbas[refIndex], rgbas[k], w, h, reg.dx, reg.dy);
    frameShifts[k] = {
      dx: reg.dx,
      dy: reg.dy,
      residual: reg.residual,
      drift_px: reg.drift,
      gain: 0.299 * gains[0] + 0.587 * gains[1] + 0.114 * gains[2],
      rejected: reg.reason,
    };
    if (!reg.reason) planes.push({ k, dx: reg.dx, dy: reg.dy, gains, rim: isRef ? null : pyr.rim });
  }

  if (planes.length < 2) {
    return singleFrameResult({
      fallback_single_frame: true,
      warning: "Camera moved during Z-sweep; kept sharpest single frame",
      reference_index: bestSingleIndex,
      frame_shifts: frameShifts,
    });
  }

  const defaultSigma = Math.max(2, 6 * (Math.max(w, h) / 800));
  const sigma = Number.isFinite(options.sigma) && options.sigma > 0 ? options.sigma : defaultSigma;
  const power = Number.isFinite(options.power) && options.power > 0 ? options.power : 3;
  const eps = Number.isFinite(options.eps) && options.eps > 0 ? options.eps : 1.0;
  const sobelWeight =
    Number.isFinite(options.sobelWeight) && options.sobelWeight >= 0 ? options.sobelWeight : 0.5;

  // Step 1 & 2: Local high-frequency focus energy + separable Gaussian smoothing per frame
  const M = planes.length;
  for (const plane of planes) {
    const g = frameShifts[plane.k].gain;
    const rawEnergy = computeLocalFocusEnergy(rgbas[plane.k], w, h, sobelWeight);
    plane.energy = smoothEnergyMap(rawEnergy, w, h, sigma);
    plane.energyScale = g * g;
  }

  // Step 3: Overflow-safe power-weighted per-pixel fusion, one row at a time
  const outRgba = new Uint8ClampedArray(expectedLen);
  const weightSums = new Float64Array(K);
  const rowEnergy = planes.map(() => new Float32Array(w)); // 0 where a plane has no usable pixel
  const energies = new Float64Array(M);

  for (let y = 0; y < h; y++) {
    for (let m = 0; m < M; m++) {
      fillRowEnergy(rowEnergy[m], planes[m], rgbas[planes[m].k], y, w, h, eps);
    }

    for (let x = 0; x < w; x++) {
      let maxE = 0;
      for (let m = 0; m < M; m++) {
        const e = rowEnergy[m][x];
        energies[m] = e;
        if (e > maxE) maxE = e;
      }
      const invMaxE = 1 / maxE; // the reference covers every pixel, so maxE >= eps

      let sumW = 0;
      for (let m = 0; m < M; m++) {
        const r = energies[m] * invMaxE;
        const wk = power === 3 ? r * r * r : power === 2 ? r * r : Math.pow(r, power);
        energies[m] = wk;
        sumW += wk;
      }

      const invSumW = 1 / sumW;
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      for (let m = 0; m < M; m++) {
        if (energies[m] === 0) continue;
        const wk = energies[m] * invSumW;
        const { k, dx, dy, gains } = planes[m];
        weightSums[k] += wk;
        const q = ((y + dy) * w + x + dx) << 2;
        const src = rgbas[k];
        rAcc += src[q] * gains[0] * wk;
        gAcc += src[q + 1] * gains[1] * wk;
        bAcc += src[q + 2] * gains[2] * wk;
      }

      const p = (y * w + x) << 2;
      outRgba[p] = Math.round(rAcc);
      outRgba[p + 1] = Math.round(gAcc);
      outRgba[p + 2] = Math.round(bAcc);
      outRgba[p + 3] = 255;
    }
  }

  const frameWeights = new Array(K);
  for (let k = 0; k < K; k++) {
    frameWeights[k] = weightSums[k] / N;
  }

  const fusedSharpness = computeFrameSharpness(outRgba, w, h).sharpness;
  const sharpnessGain = bestSingleSharpness > 1e-9 ? fusedSharpness / bestSingleSharpness : 1;
  const partialWarning = M < Math.ceil(K / 2)
    ? `Only ${M} of ${K} focus planes aligned; hold steady or use single shot.`
    : null;

  return {
    rgba: outRgba,
    width: w,
    height: h,
    frame_count: M,
    fallback_single_frame: false,
    warning: partialWarning,
    reference_index: refIndex,
    frame_shifts: frameShifts,
    frame_weights: frameWeights,
    input_sharpnesses: inputSharpnesses,
    best_single_index: bestSingleIndex,
    best_single_sharpness: bestSingleSharpness,
    fused_sharpness: fusedSharpness,
    sharpness_gain: sharpnessGain,
    elapsed_ms: nowHighRes() - t0,
  };
}

/**
 * Pure zero-DOM worker-ready Z-stack focus fusion entry point.
 *
 * Accepts an array of `{ rgba: Uint8ClampedArray|Uint8Array, width: number, height: number }`
 * frame objects (zero DOM or browser canvas dependencies so `worker.js` can run Z-sweep
 * fusion off the main thread) and returns `{ rgba: Uint8ClampedArray, width, height, ...metadata }`.
 *
 * @param {Array<{ rgba: Uint8ClampedArray|Uint8Array, width: number, height: number }>} frames
 * @param {object} [options]
 */
export function fuseFocusStackRGBA(frames, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("fuseFocusStackRGBA requires a non-empty array of { rgba, width, height } frames.");
  }

  const first = frames[0];
  if (!first || typeof first !== "object") {
    throw new Error("fuseFocusStackRGBA expects { rgba, width, height } frame objects.");
  }

  const width = Number(first.width ?? options.width ?? 0);
  const height = Number(first.height ?? options.height ?? 0);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 3 || height < 3) {
    throw new Error(`fuseFocusStackRGBA requires integer dimensions >= 3x3, got ${width}x${height}.`);
  }

  const expectedLen = width * height * 4;
  for (let i = 0; i < frames.length; i++) {
    const item = frames[i];
    if (!item || typeof item !== "object") {
      throw new Error(`fuseFocusStackRGBA frame ${i} must be an object with { rgba, width, height }.`);
    }
    const fw = Number(item.width ?? width);
    const fh = Number(item.height ?? height);
    if (fw !== width || fh !== height) {
      throw new Error(
        `fuseFocusStackRGBA frame ${i} dimensions (${fw}x${fh}) do not match frame 0 (${width}x${height}).`
      );
    }
    const buf = item.rgba;
    if (!(buf instanceof Uint8ClampedArray || buf instanceof Uint8Array) || buf.length < expectedLen) {
      throw new Error(`fuseFocusStackRGBA frame ${i} has invalid RGBA buffer for ${width}x${height}.`);
    }
  }

  return fuseFocusStack(frames, width, height, options);
}

/**
 * CytoCount: zero-dependency TIFF decoder (browser, Web Worker, and Node.js).
 *
 * Supports II/MM byte order, 8/16-bit grayscale (PhotometricInterpretation 0/1) and RGB(A) (2),
 * single- and multi-strip, chunky or planar, with compression none (1), LZW (5) or PackBits (32773)
 * and the horizontal predictor (2). Countess 3 exports are 8-bit LZW + predictor 2.
 * One 2-D image per file: stacks and multi-channel files are rejected, never silently cut to plane 1.
 */

const TAG = {
  SUBFILE: 254, OLD_SUBFILE: 255, WIDTH: 256, HEIGHT: 257, BITS: 258, COMPRESSION: 259, PHOTOMETRIC: 262,
  DESCRIPTION: 270, STRIP_OFFSETS: 273, SPP: 277, ROWS_PER_STRIP: 278, STRIP_COUNTS: 279,
  PLANAR: 284, SOFTWARE: 305, PREDICTOR: 317, TILE_WIDTH: 322, EXTRA_SAMPLES: 338, SAMPLE_FORMAT: 339,
};
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
const COMPRESSION_NAMES = { 2: "CCITT", 3: "CCITT G3", 4: "CCITT G4", 6: "JPEG", 7: "JPEG", 8: "Deflate", 32946: "Deflate", 50000: "Zstandard" };
const MAX_PIXELS = 50e6;
const MAX_BYTES = 256 * 1024 * 1024; // everything decoding allocates: samples, unpacking buffer, and RGBA
// Most output bytes one packed byte can produce (LZW: a 12-bit code for a string of at most 4096 bytes).
const MAX_EXPANSION = { 1: 1, 5: 2731, 32773: 64 };
const WHITE_LEVELS = [1023, 4095, 16383, 65535]; // 10, 12, 14 and 16-bit cameras

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(input);
}

/**
 * True when the first bytes are a TIFF header. File names and MIME types are unreliable. BigTIFF counts
 * too, so that it reaches decodeTIFF and its error message instead of the browser's image decoder.
 */
export function isTIFF(input) {
  const b = toBytes(input);
  if (b.length < 8) return false;
  const version = b[0] === 0x49 && b[1] === 0x49 ? b[2] | (b[3] << 8) : b[0] === 0x4d && b[1] === 0x4d ? (b[2] << 8) | b[3] : 0;
  return version === 42 || version === 43;
}

function readIFD(view, le, start) {
  if (start + 2 > view.byteLength) throw new Error("TIFF directory is missing or truncated");
  const n = view.getUint16(start, le);
  if (start + 2 + n * 12 > view.byteLength) throw new Error("TIFF directory is truncated");
  const tags = new Map();
  for (let i = 0; i < n; i++) {
    const p = start + 2 + i * 12;
    const type = view.getUint16(p + 2, le);
    const count = view.getUint32(p + 4, le);
    const size = TYPE_SIZE[type];
    if (!size) continue;
    const at = size * count <= 4 ? p + 8 : view.getUint32(p + 8, le);
    tags.set(view.getUint16(p, le), { type, count, at, size });
  }
  const end = start + 2 + n * 12;
  return { tags, next: end + 4 <= view.byteLength ? view.getUint32(end, le) : 0 };
}

/** Tags of every full image in the file. Thumbnails, pyramid levels, and masks are not extra planes. */
function readPages(view, le) {
  const start = view.getUint32(4, le);
  const first = readIFD(view, le, start);
  const pages = [];
  const seen = new Set([start]);
  for (let ifd = first; ;) {
    const [subfile] = tagValues(view, le, ifd.tags.get(TAG.SUBFILE)) || [0];
    const [oldSubfile] = tagValues(view, le, ifd.tags.get(TAG.OLD_SUBFILE)) || [0];
    if (!(subfile & 5) && oldSubfile !== 2) pages.push(ifd.tags);
    // Some writers leave a stray value here, so an offset outside the file ends the list.
    if (ifd.next < 8 || ifd.next + 2 > view.byteLength || seen.has(ifd.next)) break;
    seen.add(ifd.next);
    ifd = readIFD(view, le, ifd.next);
  }
  return pages.length ? pages : [first.tags];
}

function tagValues(view, le, tag) {
  if (!tag) return null;
  const { type, count, at, size } = tag;
  if (at + size * count > view.byteLength) throw new Error("TIFF tag data is truncated");
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const p = at + i * size;
    if (type === 3) out[i] = view.getUint16(p, le);
    else if (type === 4) out[i] = view.getUint32(p, le);
    else out[i] = view.getUint8(p);
  }
  return out;
}

function tagText(bytes, tag, max) {
  if (!tag || tag.at + tag.count > bytes.length) return "";
  return String.fromCharCode(...bytes.subarray(tag.at, tag.at + Math.min(tag.count, max))).replace(/\0.*$/s, "");
}

/**
 * Display range and white level of 16-bit samples, ignoring a handful of hot or dead pixels.
 *
 * The range is the 0.1 to 99.9 percentile, widened toward the extremes by at most three times its own
 * width: a few cells in an empty field are under 0.1% of the pixels and must not be stretched away into
 * noise, while a hot pixel or bright debris must not flatten the cells.
 */
function levels16(samples) {
  const hist = new Uint32Array(65536);
  for (let i = 0; i < samples.length; i++) hist[samples[i]]++;
  const stray = Math.max(4, Math.floor(samples.length * 1e-5));
  const above = (n) => { let v = 65535; for (let k = hist[v]; k <= n && v > 0;) k += hist[--v]; return v; };
  const below = (n) => { let v = 0; for (let k = hist[v]; k <= n && v < 65535;) k += hist[++v]; return v; };
  const tail = samples.length * 0.001;
  let lo = below(tail), hi = above(tail);
  const room = 3 * (hi - lo);
  lo = Math.max(Math.min(lo, below(stray)), lo - room);
  hi = Math.min(Math.max(hi, above(stray)), hi + room);
  if (hi <= lo) { lo = below(0); hi = above(0); } // nearly constant image: plain min to max
  const top = above(stray);
  return { lo, hi, white: WHITE_LEVELS.find((v) => top <= v) };
}

function unpackBits(src, out) {
  let i = 0, o = 0;
  while (o < out.length && i < src.length) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) {
      const run = Math.min(n + 1, out.length - o, src.length - i);
      out.set(src.subarray(i, i + run), o);
      i += n + 1;
      o += run;
    } else if (n !== -128) {
      const run = Math.min(1 - n, out.length - o);
      out.fill(src[i++], o, o + run);
      o += run;
    }
  }
  return o;
}

// TIFF LZW: MSB-first codes, 256 = clear, 257 = end, code width grows one code early.
const lzwPrefix = new Uint16Array(4097);
const lzwSuffix = new Uint8Array(4097);
const lzwLength = new Uint16Array(4097);
for (let i = 0; i < 256; i++) { lzwSuffix[i] = i; lzwLength[i] = 1; }

function unpackLZW(src, out) {
  let bits = 0, nBits = 0, pos = 0, o = 0;
  let width = 9, next = 258, prev = -1;
  while (o < out.length) {
    while (nBits < width) {
      if (pos >= src.length) return o;
      bits = ((bits << 8) | src[pos++]) & 0xffffff;
      nBits += 8;
    }
    nBits -= width;
    const code = (bits >> nBits) & ((1 << width) - 1);
    if (code === 257) break;
    if (code === 256) { width = 9; next = 258; prev = -1; continue; }
    if (prev < 0) {
      if (code > 255) throw new Error("TIFF LZW data is corrupt");
      out[o++] = code;
      prev = code;
      continue;
    }
    if (code > next || next > 4096) throw new Error("TIFF LZW data is corrupt");

    // code === next is the KwKwK case: previous string plus its own first byte.
    const known = code < next;
    const len = known ? lzwLength[code] : lzwLength[prev] + 1;
    let c = known ? code : prev;
    let w = o + len - 1;
    const slot = known ? -1 : w--;
    while (w >= o) {
      if (w < out.length) out[w] = lzwSuffix[c];
      c = lzwPrefix[c];
      w--;
    }
    const first = out[o];
    if (slot >= 0 && slot < out.length) out[slot] = first;
    o += len;

    if (next < 4096) {
      lzwPrefix[next] = prev;
      lzwSuffix[next] = first;
      lzwLength[next] = lzwLength[prev] + 1;
      next++;
      if (next === 511) width = 10;
      else if (next === 1023) width = 11;
      else if (next === 2047) width = 12;
    }
    prev = code;
  }
  return Math.min(o, out.length);
}

/**
 * Decode a single-image TIFF.
 * @returns {{width:number, height:number, rgba:Uint8ClampedArray, samples:Uint8Array|Uint16Array,
 *            channels:number, bitDepth:number, whiteLevel:number, pageCount:number,
 *            displayMin:number, displayMax:number, software:string}}
 * `samples` holds the untouched pixel values (interleaved; WhiteIsZero already inverted) and is what
 * measurements should use. 16-bit `rgba` is stretched from `displayMin` to `displayMax`, a robust range.
 * `whiteLevel` is the value a saturated pixel has: 255, or the camera's 10/12/14/16-bit full scale.
 */
export function decodeTIFF(input) {
  const bytes = toBytes(input);
  if (!isTIFF(bytes)) throw new Error("Not a TIFF file");
  if (bytes[2] === 43 || bytes[3] === 43) throw new Error("BigTIFF files are not supported");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le = bytes[0] === 0x49;
  const pages = readPages(view, le);
  const tags = pages[0];
  const get = (id, fallback) => tagValues(view, le, tags.get(id)) || fallback;

  const [width] = get(TAG.WIDTH, [0]);
  const [height] = get(TAG.HEIGHT, [0]);
  if (!width || !height) throw new Error("TIFF has no image size");
  if (width * height > MAX_PIXELS) throw new Error(`TIFF is too large (${width} × ${height}; the limit is ${MAX_PIXELS / 1e6} megapixels)`);

  const bits = get(TAG.BITS, [1]);
  const [compression] = get(TAG.COMPRESSION, [1]);
  const [photometric] = get(TAG.PHOTOMETRIC, [1]);
  const [spp] = get(TAG.SPP, [1]);
  const [planar] = get(TAG.PLANAR, [1]);
  const [predictor] = get(TAG.PREDICTOR, [1]);
  const [sampleFormat] = get(TAG.SAMPLE_FORMAT, [1]);
  const bitDepth = bits[0];

  // ImageJ can keep a whole stack behind one directory and note its size in the description only.
  const description = tagText(bytes, tags.get(TAG.DESCRIPTION), 2048);
  const stack = description.startsWith("ImageJ=") ? Number(/^images=(\d+)/m.exec(description)?.[1] || 1) : 1;
  const extra = get(TAG.EXTRA_SAMPLES, []);
  const grayAlpha = spp === 2 && (extra[0] === 1 || extra[0] === 2);
  const samplePlanes = photometric < 2 && !grayAlpha ? spp : 1;
  const planeCount = Math.max(pages.length, stack, samplePlanes);
  if (planeCount > 1) throw new Error(`Multi-page TIFF (${planeCount} planes) is not supported yet; export single-channel 2D TIFFs`);

  if (tags.has(TAG.TILE_WIDTH)) throw new Error("Tiled TIFF is not supported");
  if ((bitDepth !== 8 && bitDepth !== 16) || bits.some((b) => b !== bitDepth)) throw new Error(`${bits.join("/")}-bit TIFF is not supported (use 8 or 16-bit)`);
  if (sampleFormat !== 1) throw new Error("Signed or floating-point TIFF is not supported");
  if (photometric > 2) throw new Error("Only grayscale and RGB TIFFs are supported");
  if (photometric === 2 && spp < 3) throw new Error("RGB TIFF has fewer than 3 channels");
  if (spp < 1 || spp > 4) throw new Error(`TIFF with ${spp} channels is not supported; export single-channel 2D TIFFs`);
  if (![1, 5, 32773].includes(compression)) throw new Error(`${COMPRESSION_NAMES[compression] || `Type ${compression}`} TIFF compression is not supported`);
  if (predictor !== 1 && predictor !== 2) throw new Error("TIFF predictor is not supported");

  const offsets = get(TAG.STRIP_OFFSETS, null);
  if (!offsets) throw new Error("TIFF has no image data");
  const rowsPerStrip = Math.min(height, get(TAG.ROWS_PER_STRIP, [height])[0] || height);
  const stripsPerPlane = Math.ceil(height / rowsPerStrip);
  const planes = planar === 2 ? spp : 1;
  const stripSpp = planar === 2 ? 1 : spp;
  if (offsets.length < stripsPerPlane * planes) throw new Error("TIFF is missing image strips");

  const bytesPer = bitDepth / 8;
  const rowSamples = width * stripSpp;
  const rowBytes = rowSamples * bytesPer;
  const counts = get(TAG.STRIP_COUNTS, null);
  if (!counts && compression !== 1) throw new Error("TIFF is missing strip sizes");

  const channels = photometric === 2 ? 3 : 1;
  const SampleArray = bitDepth === 16 ? Uint16Array : Uint8Array;

  // A damaged header can claim any size, so check it against the limits and the file before allocating.
  const scratchBytes = compression === 1 ? 0 : rowBytes * rowsPerStrip;
  const totalBytes = width * height * (channels * bytesPer + 4) + scratchBytes;
  if (totalBytes > MAX_BYTES) throw new Error(`TIFF is too large (${width} × ${height} needs ${Math.round(totalBytes / 2 ** 20)} MB; the limit is ${MAX_BYTES / 2 ** 20} MB)`);
  for (let k = 0; k < stripsPerPlane * planes; k++) {
    const need = Math.min(rowsPerStrip, height - (k % stripsPerPlane) * rowsPerStrip) * rowBytes;
    const len = counts ? counts[k] : need;
    if (!(offsets[k] + len <= bytes.length) || len * MAX_EXPANSION[compression] < need) throw new Error("TIFF is truncated");
  }

  const samples = new SampleArray(width * height * channels);
  const scratch = new Uint8Array(scratchBytes);
  const row = new SampleArray(rowSamples);

  for (let plane = 0; plane < planes; plane++) {
    if (planar === 2 && plane >= channels) break; // ignore alpha / extra planes
    for (let s = 0; s < stripsPerPlane; s++) {
      const k = plane * stripsPerPlane + s;
      const firstRow = s * rowsPerStrip;
      const nRows = Math.min(rowsPerStrip, height - firstRow);
      const need = nRows * rowBytes;
      const at = offsets[k];
      const len = counts ? counts[k] : need;
      const packed = bytes.subarray(at, at + len);

      let data = scratch.subarray(0, need);
      let got;
      if (compression === 5) got = unpackLZW(packed, data);
      else if (compression === 32773) got = unpackBits(packed, data);
      else { data = packed; got = packed.length; }
      if (got < need) throw new Error("TIFF is truncated");

      for (let r = 0; r < nRows; r++) {
        const base = r * rowBytes;
        if (bitDepth === 8) {
          for (let i = 0; i < rowSamples; i++) row[i] = data[base + i];
        } else if (le) {
          for (let i = 0, p = base; i < rowSamples; i++, p += 2) row[i] = data[p] | (data[p + 1] << 8);
        } else {
          for (let i = 0, p = base; i < rowSamples; i++, p += 2) row[i] = (data[p] << 8) | data[p + 1];
        }
        if (predictor === 2) {
          for (let i = stripSpp; i < rowSamples; i++) row[i] += row[i - stripSpp]; // wraps to the sample width
        }
        let d = (firstRow + r) * width * channels + (planar === 2 ? plane : 0);
        if (planar === 2) {
          for (let x = 0; x < width; x++, d += channels) samples[d] = row[x];
        } else {
          for (let x = 0, p = 0; x < width; x++, p += stripSpp, d += channels) {
            for (let c = 0; c < channels; c++) samples[d + c] = row[p + c];
          }
        }
      }
    }
  }

  const full = bitDepth === 16 ? 65535 : 255;
  if (photometric === 0) for (let i = 0; i < samples.length; i++) samples[i] = full - samples[i];

  // 12/14-bit cameras store small numbers in 16-bit files, so a plain >> 8 would look black.
  const { lo: displayMin, hi: displayMax, white: whiteLevel } = bitDepth === 16 ? levels16(samples) : { lo: 0, hi: 255, white: 255 };
  const gain = 255 / Math.max(1, displayMax - displayMin);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0, q = 0; i < width * height; i++, p += channels, q += 4) {
    rgba[q] = (samples[p] - displayMin) * gain;
    rgba[q + 1] = channels === 3 ? (samples[p + 1] - displayMin) * gain : rgba[q];
    rgba[q + 2] = channels === 3 ? (samples[p + 2] - displayMin) * gain : rgba[q];
    rgba[q + 3] = 255;
  }

  const software = tagText(bytes, tags.get(TAG.SOFTWARE), 128);
  return { width, height, rgba, samples, channels, bitDepth, whiteLevel, pageCount: 1, displayMin, displayMax, software };
}

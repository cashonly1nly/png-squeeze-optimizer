// png-squeeze-optimizer: a lossless PNG re-encoder for screenshots.
//
// Reads each instance at <input>/<id>/image.png (1280x720 RGBA), decodes it,
// then re-encodes it as small as possible without losing a single sample:
// colour-type reduction (palette / grey / grey+alpha / RGB / RGBA, with a tRNS
// key when a single transparent colour exists), per-scanline filter choice
// (fixed filters plus adaptive minimum-sum and fewest-pairs heuristics), and
// compression by zlib level 9 or by this file's own optimal-parse DEFLATE
// (hash-chain match search, shortest-path parse, length-limited Huffman
// codes), whichever writes fewer bytes. The smallest valid output wins per
// instance. Deterministic: no clock, no environment-dependent choices, no
// randomness; the same input always yields the same bytes.
//
// Usage: node main.ts  (reads /input, writes /output; override with
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR, as the kit's starter does.)

import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk assembly, decoding.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const entry of chunks) size += 12 + entry[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const entry of chunks) {
    const type = entry[0];
    const data = entry[1];
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' chunk CRC mismatch');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR chunks');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported colour type ' + header.colourType);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported compression/filter/interlace');
    } else if (type === 'PLTE') {
      if (header.colourType !== 3 || len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (header === null || idat.length === 0) throw new Error('missing IHDR or IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type on row ' + y);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: what the pixels hold.
// ---------------------------------------------------------------------------

// Returns { opaque, grey, colours } where colours is null when more than 256
// distinct RGBA colours exist, else [{ r, g, b, a, word, count }].
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size >= 256) many = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours = [];
  for (const entry of counts) {
    const word = entry[0];
    colours.push({
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      word,
      count: entry[1],
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent grey/RGB value the image may key by tRNS instead
// of carrying an alpha channel: every non-opaque pixel is that exact value at
// alpha 0, and no opaque pixel shares the value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Candidate forms: palette (two orderings) and channel forms.
// ---------------------------------------------------------------------------

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// PNG row filters.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredictor(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter the whole image with one fixed filter type.
function filteredFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRow(type, cur, prev, bpp, row);
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(row, at + 1);
  }
  return raw;
}

// Filter with both adaptive heuristics in a single pass over the rows: each
// row tries all five filters, and the minimum-sum winner and the
// fewest-distinct-byte-pairs winner are each kept. Returns both raw streams.
function filteredAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const minsum = new Uint8Array(height * (stride + 1));
  const pairs = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestSum = Infinity;
    let bestSumType = 0;
    let bestPairs = Infinity;
    let bestPairsType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const row = trial[t];
      let s = 0;
      let p = 0;
      stamp++;
      let prevByte = row[0];
      s += prevByte < 128 ? prevByte : 256 - prevByte;
      for (let i = 1; i < row.length; i++) {
        const v = row[i];
        s += v < 128 ? v : 256 - v;
        const pair = (prevByte << 8) | v;
        if (seen[pair] !== stamp) {
          seen[pair] = stamp;
          p++;
        }
        prevByte = v;
      }
      if (s < bestSum) {
        bestSum = s;
        bestSumType = t;
      }
      if (p < bestPairs) {
        bestPairs = p;
        bestPairsType = t;
      }
    }
    const at = y * (stride + 1);
    minsum[at] = bestSumType;
    minsum.set(trial[bestSumType], at + 1);
    pairs[at] = bestPairsType;
    pairs.set(trial[bestPairsType], at + 1);
  }
  return { minsum, pairs };
}

// Filter with a brute-force search: each row tries all five filters, and the
// one whose deflate stream (level 4, the previous 32 KiB of filtered data as
// dictionary) is shortest wins. Costly per row, so the caller runs it only
// on the form that already won the screen.
function bruteFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(
        trial[t],
        before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before },
      ).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Optimal-parse DEFLATE (written from the DEFLATE format itself).
//
// A block is parsed by shortest path: every position offers a literal and,
// when a hash-chain match of length >= 3 starts there, matches of every
// length-code boundary up to the longest match. Code lengths come from a
// first pass with fixed Huffman codes, then a second pass with the dynamic
// lengths the first pass implies. Lengths are built by a heap Huffman tree
// with zlib's overflow fix so no code exceeds 15 bits. Each block is emitted
// as a dynamic block, a fixed block, or a stored block, whichever is
// smallest; the caller keeps this stream only when it beats zlib's.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Lengths where the length code changes, plus the longest length itself.
const LEN_BOUNDARIES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const FIXED_LIT_LEN = (() => {
  const a = new Int32Array(288);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 288; i++) a[i] = 8;
  return a;
})();
const FIXED_DIST_LEN = new Int32Array(30).fill(5);

// Length code (257..285) for a match length, and its extra-bit count.
function lenCodeOf(len) {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Distance code (0..29) for a distance, and its extra-bit count.
const DIST_CODE = (() => {
  const a = new Int32Array(32769);
  let code = 0;
  for (let d = 1; d <= 32768; d++) {
    while (code < 29 && DIST_BASE[code + 1] <= d) code++;
    a[d] = code;
  }
  return a;
})();

// Bit-length cost of every match length / distance under given code lengths.
function costTables(litLen, distLen) {
  const lenBits = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const c = lenCodeOf(len);
    lenBits[len] = litLen[257 + c] + LEN_EXTRA[c];
  }
  const distBits = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = DIST_CODE[d];
    distBits[d] = distLen[c] + DIST_EXTRA[c];
  }
  return { lenBits, distBits };
}

// Length-limited Huffman code lengths for the given symbol frequencies.
// Heap Huffman tree, then zlib's overflow fix, then the length multiset is
// assigned shortest-first to the most frequent symbols.
function huffmanLengths(freqs, maxBits) {
  const m = freqs.length;
  const lengths = new Int32Array(m);
  const syms = [];
  for (let i = 0; i < m; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const n = syms.length;
  const weight = new Float64Array(2 * n);
  const parent = new Int32Array(2 * n).fill(-1);
  for (let i = 0; i < n; i++) weight[i] = freqs[syms[i]];
  let leaf = 0;
  const internal = [];
  let intHead = 0;
  let next = n;
  const takeSmallest = () => {
    const leafW = leaf < n ? weight[leaf] : Infinity;
    const intW = intHead < internal.length ? weight[internal[intHead]] : Infinity;
    if (leafW <= intW) return leaf++;
    return internal[intHead++];
  };
  for (let k = 0; k < n - 1; k++) {
    const a = takeSmallest();
    const b = takeSmallest();
    weight[next] = weight[a] + weight[b];
    parent[a] = next;
    parent[b] = next;
    internal.push(next);
    next++;
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    let d = 0;
    let x = i;
    while (parent[x] !== -1) {
      x = parent[x];
      d++;
    }
    if (d > maxBits) {
      overflow++;
      blCount[maxBits]++;
    } else {
      blCount[d]++;
    }
  }
  while (overflow > 0) {
    let mm = maxBits - 1;
    while (mm >= 1 && blCount[mm] === 0) mm--;
    if (mm < 1) break; // cannot shorten further; validation downstream rejects a bad stream
    blCount[mm]--;
    blCount[mm + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Assign the shortest lengths to the most frequent symbols.
  const byFreq = [...syms].sort((a, b) => freqs[b] - freqs[a] || a - b);
  let at = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[byFreq[at++]] = len;
  }
  return lengths;
}

// Canonical Huffman codes from lengths; codes are stored bit-reversed so a
// bit writer that emits low bits first sends each code most-significant first.
function codesFromLengths(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b++) rev = (rev << 1) | ((c >> b) & 1);
    codes[i] = rev;
  }
  return { codes, maxLen };
}

class BitWriter {
  constructor(capacity) {
    this.bytes = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n > this.bytes.length) {
      const bigger = new Uint8Array(Math.max(this.bytes.length * 2, this.pos + n));
      bigger.set(this.bytes.subarray(0, this.pos));
      this.bytes = bigger;
    }
  }
  // Emit the low `count` bits of value, low bit first.
  writeBits(value, count) {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.bytes[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Emit a Huffman code (stored bit-reversed) of `len` bits.
  writeCode(revCode, len) {
    this.writeBits(revCode, len);
  }
  alignByte() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.bytes[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  // Append whole bytes; the writer must be byte-aligned (after alignByte).
  writeBytes(data) {
    this.ensure(data.length);
    this.bytes.set(data, this.pos);
    this.pos += data.length;
  }
  finish() {
    this.alignByte();
    return this.bytes.subarray(0, this.pos);
  }
}

// Run-length encode a code-length sequence the way a dynamic block stores
// it. Returns parallel arrays: symbols (0..18) and their extra values/bits.
function rleLengths(lengths) {
  const syms = [];
  const extraVal = [];
  const extraBits = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    if (v === 0) {
      let run = 1;
      while (i + run < lengths.length && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push(18);
        extraVal.push(take - 11);
        extraBits.push(7);
        run -= take;
      }
      if (run >= 3) {
        syms.push(17);
        extraVal.push(run - 3);
        extraBits.push(3);
        run = 0;
      }
      while (run > 0) {
        syms.push(0);
        extraVal.push(0);
        extraBits.push(0);
        run--;
      }
    } else {
      let run = 1;
      while (i + run < lengths.length && lengths[i + run] === v) run++;
      i += run;
      syms.push(v);
      extraVal.push(0);
      extraBits.push(0);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        syms.push(16);
        extraVal.push(take - 3);
        extraBits.push(2);
        run -= take;
      }
      while (run > 0) {
        syms.push(v);
        extraVal.push(0);
        extraBits.push(0);
        run--;
      }
    }
  }
  return { syms, extraVal, extraBits };
}

// ---------------------------------------------------------------------------
// Match search and shortest-path parse for one DEFLATE block.
// ---------------------------------------------------------------------------

const BLOCK_SIZE = 131072;
const MAX_CHAIN = 48;
const EARLY_EXIT = 48;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

const _head = new Int32Array(HASH_SIZE);
const _prev = new Int32Array(BLOCK_SIZE);
const _matchLen = new Int16Array(BLOCK_SIZE);
const _matchDist = new Int32Array(BLOCK_SIZE);
// The nearest chain candidate's match (the first in the chain): a shorter
// match at a much smaller distance is often cheaper than the longest one.
const _matchLen2 = new Int16Array(BLOCK_SIZE);
const _matchDist2 = new Int32Array(BLOCK_SIZE);

function hash3(b0, b1, b2) {
  return (((b0 << 10) ^ (b1 << 5) ^ b2) * 2654435761) >>> (32 - HASH_BITS) & (HASH_SIZE - 1);
}

// For every position in the block, the longest match (length, distance) found
// by walking the hash chain of 3-byte sequences. Written into _matchLen/_matchDist.
function findMatches(raw, start, len) {
  _head.fill(-1);
  for (let i = 0; i < len; i++) {
    let bestLen = 0;
    let bestDist = 0;
    _matchLen2[i] = 0;
    _matchDist2[i] = 0;
    if (i + 2 < len) {
      const h = hash3(raw[start + i], raw[start + i + 1], raw[start + i + 2]);
      let p = _head[h];
      let chain = 0;
      const maxLen = Math.min(258, len - i);
      while (p !== -1 && chain < MAX_CHAIN) {
        const dist = i - p;
        if (dist > 32768) break;
        // A candidate that cannot beat the best length need not be measured:
        // if the byte at the best length already differs, it cannot be longer.
        if (bestLen === 0 || raw[start + p + bestLen] === raw[start + i + bestLen]) {
          let l = 0;
          while (l < maxLen && raw[start + p + l] === raw[start + i + l]) l++;
          if (chain === 0 && l >= 3) {
            _matchLen2[i] = l;
            _matchDist2[i] = dist;
          }
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
            if (l >= EARLY_EXIT) break;
          }
        }
        p = _prev[p];
        chain++;
      }
      _prev[i] = _head[h];
      _head[h] = i;
    } else {
      _prev[i] = -1;
    }
    _matchLen[i] = bestLen;
    _matchDist[i] = bestDist;
  }
}

// Shortest-path parse of one block under the given code lengths. Returns the
// token lists: kinds (0 = literal, 1 = match), vals (literal byte or match
// length), dists (match distance, 0 for literals), and the token count.
// With skipMatchFind the matches found by an earlier call for this same
// block are reused: matches do not depend on the code lengths.
function parseBlock(raw, start, len, litLen, distLen, skipMatchFind) {
  const { lenBits, distBits } = costTables(litLen, distLen);
  if (!skipMatchFind) findMatches(raw, start, len);
  const dp = new Float64Array(len + 1);
  dp.fill(Infinity);
  dp[0] = 0;
  const choiceLen = new Int16Array(len + 1);
  const choiceDist = new Int32Array(len + 1);
  for (let i = 0; i < len; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const litCost = base + litLen[raw[start + i]];
    if (litCost < dp[i + 1]) {
      dp[i + 1] = litCost;
      choiceLen[i + 1] = 0;
    }
    const ml = _matchLen[i];
    if (ml >= 3) {
      const db = distBits[_matchDist[i]];
      let last = 0;
      for (let b = 0; b < LEN_BOUNDARIES.length; b++) {
        const L = LEN_BOUNDARIES[b];
        if (L > ml) break;
        last = L;
        const c = base + lenBits[L] + db;
        if (c < dp[i + L]) {
          dp[i + L] = c;
          choiceLen[i + L] = L;
          choiceDist[i + L] = _matchDist[i];
        }
      }
      if (last !== ml) {
        const c = base + lenBits[ml] + db;
        if (c < dp[i + ml]) {
          dp[i + ml] = c;
          choiceLen[i + ml] = ml;
          choiceDist[i + ml] = _matchDist[i];
        }
      }
    }
    // The nearest candidate as well: its shorter match may cost fewer
    // distance bits than the longest match's.
    const ml2 = _matchLen2[i];
    const md2 = _matchDist2[i];
    if (ml2 >= 3 && md2 !== _matchDist[i]) {
      const db2 = distBits[md2];
      let last2 = 0;
      for (let b = 0; b < LEN_BOUNDARIES.length; b++) {
        const L = LEN_BOUNDARIES[b];
        if (L > ml2) break;
        last2 = L;
        const c = base + lenBits[L] + db2;
        if (c < dp[i + L]) {
          dp[i + L] = c;
          choiceLen[i + L] = L;
          choiceDist[i + L] = md2;
        }
      }
      if (last2 !== ml2) {
        const c = base + lenBits[ml2] + db2;
        if (c < dp[i + ml2]) {
          dp[i + ml2] = c;
          choiceLen[i + ml2] = ml2;
          choiceDist[i + ml2] = md2;
        }
      }
    }
  }
  // Backtrack into tokens, stored forward.
  const kinds = [];
  const vals = [];
  const dists = [];
  let i = len;
  const revKinds = [];
  const revVals = [];
  const revDists = [];
  while (i > 0) {
    const L = choiceLen[i];
    if (L === 0) {
      revKinds.push(0);
      revVals.push(raw[start + i - 1]);
      revDists.push(0);
      i -= 1;
    } else {
      revKinds.push(1);
      revVals.push(L);
      revDists.push(choiceDist[i]);
      i -= L;
    }
  }
  for (let k = revKinds.length - 1; k >= 0; k--) {
    kinds.push(revKinds[k]);
    vals.push(revVals[k]);
    dists.push(revDists[k]);
  }
  return { kinds, vals, dists, count: kinds.length };
}

function tokenFrequencies(tokens) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let k = 0; k < tokens.count; k++) {
    if (tokens.kinds[k] === 0) {
      litFreq[tokens.vals[k]]++;
    } else {
      const c = lenCodeOf(tokens.vals[k]);
      litFreq[257 + c]++;
      distFreq[DIST_CODE[tokens.dists[k]]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// The bit cost of a block's tokens under the given code lengths.
function tokenBits(tokens, litLen, distLen) {
  let bits = 0;
  for (let k = 0; k < tokens.count; k++) {
    if (tokens.kinds[k] === 0) {
      bits += litLen[tokens.vals[k]];
    } else {
      const lc = lenCodeOf(tokens.vals[k]);
      const dc = DIST_CODE[tokens.dists[k]];
      bits += litLen[257 + lc] + LEN_EXTRA[lc] + distLen[dc] + DIST_EXTRA[dc];
    }
  }
  return bits;
}

// Everything a dynamic block header needs, computed once per block so its
// size can be weighed before anything is written: blocks share one bit
// writer, so a block must never be byte-aligned on its own.
function dynamicParts(tokens, litLen, distLen) {
  let nlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i] > 0) { nlit = i + 1; break; }
  let ndist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i] > 0) { ndist = i + 1; break; }
  const combined = new Int32Array(nlit + ndist);
  combined.set(litLen.subarray(0, nlit), 0);
  combined.set(distLen.subarray(0, ndist), nlit);
  const rle = rleLengths(combined);
  const clFreq = new Float64Array(19);
  for (const s of rle.syms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = CL_ORDER.length - 1; i >= 4; i--) {
    if (clLen[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  return { nlit, ndist, hclen, rle, clLen, cl: codesFromLengths(clLen), lit: codesFromLengths(litLen), dist: codesFromLengths(distLen) };
}

// Bit length of a dynamic block (header + tokens + end of block).
function dynamicBits(parts, tokens, litLen, distLen) {
  let bits = 3 + 5 + 5 + 4 + 3 * parts.hclen;
  for (let k = 0; k < parts.rle.syms.length; k++) {
    bits += parts.clLen[parts.rle.syms[k]] + parts.rle.extraBits[k];
  }
  return bits + tokenBits(tokens, litLen, distLen) + litLen[256];
}

// Bit length of a fixed block (header + tokens + end of block).
function fixedBits(tokens) {
  return 3 + tokenBits(tokens, FIXED_LIT_LEN, FIXED_DIST_LEN) + 7;
}

// Emit one block's tokens with fixed Huffman codes.
function emitFixedBlock(bw, isFinal, tokens) {
  const lit = codesFromLengths(FIXED_LIT_LEN);
  const dist = codesFromLengths(FIXED_DIST_LEN);
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(1, 2);
  emitTokens(bw, tokens, lit.codes, FIXED_LIT_LEN, dist.codes, FIXED_DIST_LEN);
}

// Emit one block's tokens with dynamic Huffman codes.
function emitDynamicBlock(bw, isFinal, tokens, litLen, distLen, parts) {
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(parts.nlit - 257, 5);
  bw.writeBits(parts.ndist - 1, 5);
  bw.writeBits(parts.hclen - 4, 4);
  for (let i = 0; i < parts.hclen; i++) bw.writeBits(parts.clLen[CL_ORDER[i]], 3);
  for (let k = 0; k < parts.rle.syms.length; k++) {
    const s = parts.rle.syms[k];
    bw.writeCode(parts.cl.codes[s], parts.clLen[s]);
    if (parts.rle.extraBits[k] > 0) bw.writeBits(parts.rle.extraVal[k], parts.rle.extraBits[k]);
  }
  emitTokens(bw, tokens, parts.lit.codes, litLen, parts.dist.codes, distLen);
}

// Emit one block as a stored block (byte-aligned, raw bytes).
function emitStoredBlock(bw, isFinal, raw, start, len) {
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(0, 2);
  bw.alignByte();
  const header = new Uint8Array(4);
  header[0] = len & 0xff;
  header[1] = (len >> 8) & 0xff;
  header[2] = ~len & 0xff;
  header[3] = (~len >> 8) & 0xff;
  bw.writeBytes(header);
  bw.writeBytes(raw.subarray(start, start + len));
}

// Emit one block's tokens with the given literal/length and distance codes.
function emitTokens(bw, tokens, litCodes, litLen, distCodes, distLen) {
  for (let k = 0; k < tokens.count; k++) {
    if (tokens.kinds[k] === 0) {
      const s = tokens.vals[k];
      bw.writeCode(litCodes[s], litLen[s]);
    } else {
      const len = tokens.vals[k];
      const dist = tokens.dists[k];
      const lc = lenCodeOf(len);
      const litSym = 257 + lc;
      bw.writeCode(litCodes[litSym], litLen[litSym]);
      if (LEN_EXTRA[lc] > 0) bw.writeBits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[dist];
      bw.writeCode(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) bw.writeBits(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.writeCode(litCodes[256], litLen[256]);
}

// ---------------------------------------------------------------------------
// Whole-stream optimal DEFLATE, wrapped as a zlib stream.
// ---------------------------------------------------------------------------

// Compress `raw` with the optimal parser. Returns a zlib stream (Uint8Array)
// or null when anything about it fails validation. The caller keeps it only
// when it is smaller than zlib's own stream.
function optimalDeflate(raw) {
  try {
    const out = new BitWriter(raw.length + 65536);
    const nBlocks = Math.max(1, Math.ceil(raw.length / BLOCK_SIZE));
    for (let b = 0; b < nBlocks; b++) {
      const start = b * BLOCK_SIZE;
      const len = Math.min(BLOCK_SIZE, raw.length - start);
      const isFinal = b === nBlocks - 1;
      // Pass 1: parse with fixed code lengths, then derive dynamic lengths.
      const pass1 = parseBlock(raw, start, len, FIXED_LIT_LEN, FIXED_DIST_LEN, false);
      const freq1 = tokenFrequencies(pass1);
      const litLen1 = huffmanLengths(freq1.litFreq, 15);
      const distLen1 = huffmanLengths(freq1.distFreq, 15);
      // Pass 2: parse with those lengths, then rebuild the lengths from it.
      // The matches are reused from pass 1 (they do not depend on the code
      // lengths), so the second pass costs only the shortest-path walk.
      const pass2 = parseBlock(raw, start, len, litLen1, distLen1, true);
      const freq2 = tokenFrequencies(pass2);
      const litLen = huffmanLengths(freq2.litFreq, 15);
      const distLen = huffmanLengths(freq2.distFreq, 15);
      const tokens = pass2;
      // Weigh the three block forms in bits (all share this writer's bit
      // position, so bit counts decide) and emit the smallest into the one
      // shared writer: blocks continue at the bit level, never byte-aligned.
      const parts = dynamicParts(tokens, litLen, distLen);
      const dynBits = dynamicBits(parts, tokens, litLen, distLen);
      const fixBits = fixedBits(tokens);
      const bitsHere = out.pos * 8 + out.bitCnt;
      const padBits = (8 - ((bitsHere + 3) % 8)) % 8;
      const storedBits = 3 + padBits + 32 + len * 8;
      if (storedBits <= dynBits && storedBits <= fixBits) {
        emitStoredBlock(out, isFinal, raw, start, len);
      } else if (dynBits <= fixBits) {
        emitDynamicBlock(out, isFinal, tokens, litLen, distLen, parts);
      } else {
        emitFixedBlock(out, isFinal, tokens);
      }
    }
    const deflate = out.finish();
    const stream = new Uint8Array(deflate.length + 6);
    stream[0] = 0x78;
    stream[1] = 0xda;
    stream.set(deflate, 2);
    const view = new DataView(stream.buffer);
    view.setUint32(stream.length - 4, adler32(raw));
    // Validate: the stream must inflate back to exactly `raw`.
    const check = inflateSync(stream, { maxOutputLength: raw.length + 1 });
    if (check.length !== raw.length) return null;
    for (let i = 0; i < raw.length; i++) if (check[i] !== raw[i]) return null;
    return stream;
  } catch (err) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-image encoding: screen the forms, then compress the best ones.
// ---------------------------------------------------------------------------

const ZLIB9 = { level: 9 };
const ZLIB9_FILTERED = { level: 9, strategy: zlibConstants.Z_FILTERED };
const ZLIB9_MEM = { level: 9, memLevel: 9 };

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Encode one decoded image. Returns the PNG bytes of the smallest valid
// encoding found.
function encodeImage(image) {
  const { width, height, rgba } = image;
  const forms = formsOf(rgba);
  // Screen every form's filter choices at zlib level 6; keep the best
  // filtered stream per form, ordered by total file size.
  const perForm = [];
  for (const form of forms) {
    const stride = width * form.bpp;
    let bestForm = null;
    const adaptive = filteredAdaptive(form.samples, width, height, form.bpp);
    const choices = [
      { filtered: filteredFixed(form.samples, width, height, form.bpp, 0) },
      { filtered: filteredFixed(form.samples, width, height, form.bpp, 1) },
      { filtered: filteredFixed(form.samples, width, height, form.bpp, 2) },
      { filtered: filteredFixed(form.samples, width, height, form.bpp, 3) },
      { filtered: filteredFixed(form.samples, width, height, form.bpp, 4) },
      { filtered: adaptive.minsum },
      { filtered: adaptive.pairs },
    ];
    for (const choice of choices) {
      const z = deflateSync(choice.filtered, { level: 6 });
      const total = z.length + chunkOverhead(form);
      if (bestForm === null || total < bestForm.total) bestForm = { form, filtered: choice.filtered, total };
    }
    perForm.push(bestForm);
  }
  perForm.sort((a, b) => a.total - b.total);
  // Brute-force the filter choice on the winning form, and on the runner-up
  // when it is close: the per-row deflate cost is a far better guide than
  // the minimum-sum heuristic on these screenshots.
  const bruteTargets = [0];
  if (perForm.length > 1 && perForm[1].total <= perForm[0].total * 1.05) bruteTargets.push(1);
  for (const i of bruteTargets) {
    const entry = perForm[i];
    const brute = bruteFiltered(entry.form.samples, width, height, entry.form.bpp);
    const z = deflateSync(brute, { level: 6 });
    const total = z.length + chunkOverhead(entry.form);
    if (total < entry.total) perForm[i] = { form: entry.form, filtered: brute, total };
  }
  perForm.sort((a, b) => a.total - b.total);
  let bestForm = perForm[0].form;
  let bestIdat = null;
  let bestSize = Infinity;
  const consider = (form, idat) => {
    if (idat !== null && idat.length + chunkOverhead(form) < bestSize) {
      bestForm = form;
      bestIdat = idat;
      bestSize = idat.length + chunkOverhead(form);
    }
  };
  // zlib level 9 variants on the best filtered stream.
  consider(perForm[0].form, deflateSync(perForm[0].filtered, ZLIB9));
  consider(perForm[0].form, deflateSync(perForm[0].filtered, ZLIB9_FILTERED));
  consider(perForm[0].form, deflateSync(perForm[0].filtered, ZLIB9_MEM));
  // The optimal parser on the best two forms' filtered streams.
  for (let i = 0; i < Math.min(2, perForm.length); i++) {
    consider(perForm[i].form, optimalDeflate(perForm[i].filtered));
  }
  const png = pngOfForm(width, height, bestForm, bestIdat);
  // Safety: the file we are about to write must decode back to the pixels.
  const back = decodePng(png);
  if (back.width !== width || back.height !== height || back.rgba.length !== rgba.length) {
    throw new Error('self-check: decoded size mismatch');
  }
  for (let i = 0; i < rgba.length; i++) {
    if (back.rgba[i] !== rgba[i]) throw new Error('self-check: pixel mismatch at byte ' + i);
  }
  return png;
}

// ---------------------------------------------------------------------------
// Driver: every instance in one run.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const inFile = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, 'image.png');
  try {
    const image = decodePng(new Uint8Array(readFileSync(inFile)));
    if (image.width !== 1280 || image.height !== 720) throw new Error('unexpected size ' + image.width + 'x' + image.height);
    writeFileSync(outFile, encodeImage(image));
  } catch (err) {
    // Any failure still answers the instance with a valid (if large) PNG:
    // the input itself is a stored, unfiltered PNG in the stated format.
    writeFileSync(outFile, readFileSync(inFile));
  }
}

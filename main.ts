// png-squeeze-01: lossless PNG re-encoder. Reads each /input/<id>/image.png (1280x720 RGBA),
// picks the smallest colour form (palette / grey / grey+alpha / RGB / RGBA, with tRNS keys),
// screens per-row PNG filters, then compresses with the better of Node zlib level 9 and a
// built-in optimal-parse DEFLATE (hash-chain LZ77, dynamic-programming parse, length-limited
// Huffman via package-merge style overflow repair). Node 22 stdlib only, deterministic.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG basics
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngFile(width, height, colourType, plte, trns, idat) {
  const parts = [['IHDR', (() => {
    const d = new Uint8Array(13);
    const v = new DataView(d.buffer);
    v.setUint32(0, width); v.setUint32(4, height);
    d[8] = 8; d[9] = colourType;
    return d;
  })()]];
  if (plte !== null) parts.push(['PLTE', plte]);
  if (trns !== null) parts.push(['tRNS', trns]);
  parts.push(['IDAT', idat]);
  parts.push(['IEND', new Uint8Array(0)]);
  let size = SIG.length;
  for (const [, d] of parts) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of parts) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// Decode a PNG (any colour type the contest accepts, bit depth 8, non-interlaced) to RGBA.
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat),
    { maxOutputLength: height * (stride + 1) + 1 });
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// Filter a whole image. choice: 0..4 fixed, 'minsum', 'pairs', or 'brute'
// (brute weighs each row's five filters by a real zlib run after the data before it).
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let cnt = 0;
        const row = trial[t];
        for (let i = 2; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cnt++; }
        }
        cost = cnt;
      } else { // brute
        const before = raw.subarray(Math.max(0, at - 32768), at);
        const opts = before.length === 0
          ? { level: 6, memLevel: 9 }
          : { level: 6, memLevel: 9, dictionary: Buffer.from(before) };
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- colour forms
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([word, count]) => ({
    rgba: [(word >>> 24) & 255, (word >>> 16) & 255, (word >>> 8) & 255, word & 255],
    word, count,
  }));
  return { opaque, grey, colours };
}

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
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entry orderings. Non-opaque entries always come first (sorted by alpha) so the
// tRNS chunk stays short; the opaque tail follows the requested ordering.
function orderColours(colours, order) {
  const trans = colours.filter((c) => c.rgba[3] !== 255)
    .sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  const solid = colours.filter((c) => c.rgba[3] === 255);
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  if (order === 'count') {
    solid.sort((x, y) => y.count - x.count || x.word - y.word);
    return [...trans, ...solid];
  }
  if (order === 'luminance') {
    solid.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
    return [...trans, ...solid];
  }
  // 'chain': greedy nearest-neighbour walk starting at the most frequent colour, so that
  // colours appearing side by side in the image tend to get neighbouring indices and the
  // filtered index rows stay smooth.
  const dist2 = (x, y) => {
    const dr = x.rgba[0] - y.rgba[0], dg = x.rgba[1] - y.rgba[1], db = x.rgba[2] - y.rgba[2];
    return 3 * dr * dr + 4 * dg * dg + 2 * db * db;
  };
  const chainOf = (list) => {
    if (list.length === 0) return [];
    const rest = [...list];
    let start = 0;
    for (let i = 1; i < rest.length; i++) if (rest[i].count > rest[start].count) start = i;
    const out = [rest.splice(start, 1)[0]];
    while (rest.length > 0) {
      const last = out[out.length - 1];
      let bi = 0, bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const dd = dist2(last, rest[i]);
        if (dd < bd) { bd = dd; bi = i; }
      }
      out.push(rest.splice(bi, 1)[0]);
    }
    return out;
  };
  return [...chainOf(trans), ...chainOf(solid)];
}

function paletteForm(rgba, colours, order) {
  const entries = orderColours(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null
    : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(word);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'chain']) {
      const p = paletteForm(rgba, colours, order);
      p.filters = order === 'count' ? [0, 'minsum'] : [0, 'minsum', 'pairs'];
      forms.push(p);
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'],
  });
  return forms;
}

// ---------------------------------------------------------------- optimal DEFLATE
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint8Array(259);
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 29; s++) for (let l = LEN_BASE[s]; l < (s === 28 ? 259 : LEN_BASE[s + 1]); l++) LEN_SYM[l] = s;
for (let s = 0; s < 30; s++) for (let d = DIST_BASE[s]; d < (s === 29 ? 32769 : DIST_BASE[s + 1]); d++) DIST_SYM[d] = s;
// Match lengths worth trying in the parse: every length up to 10, then the top of each
// length-code band (inside a band the length cost is constant and a longer match never
// costs more downstream), plus the match's own longest length.
const BAND_TOPS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

// Huffman code lengths for `freq`, none longer than maxLen, by the package-merge
// algorithm: repeatedly package adjacent pairs of the weight-sorted list and merge the
// packages back with the leaves; a symbol's length is how often it appears in the first
// 2m-2 items (m = number of used symbols). The result is an optimal length-limited code
// and always satisfies Kraft with equality.
function limitedLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  const leaves = used
    .map((s) => ({ w: freq[s], syms: [s] }))
    .sort((a, b) => a.w - b.w || a.syms[0] - b.syms[0]);
  let list = leaves;
  for (let level = 1; level < maxLen; level++) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packages.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    }
    const merged = [];
    let a = 0, b = 0;
    while (a < packages.length || b < leaves.length) {
      if (b >= leaves.length || (a < packages.length && packages[a].w <= leaves[b].w)) merged.push(packages[a++]);
      else merged.push(leaves[b++]);
    }
    list = merged;
  }
  const take = 2 * used.length - 2;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i].syms) lengths[s]++;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 2);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Int32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; next[bits] = code; }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) codes[s] = next[lengths[s]]++;
  return codes;
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

// Longest LZ77 match at every position: hash chains over 3-byte prefixes, newest first.
function findMatches(data, chainMax) {
  const n = data.length;
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (i) => (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761 >>> 0) & (HASH_SIZE - 1);
  for (let i = 0; i + 2 < n; i++) {
    const h = hashAt(i);
    let cand = head[h];
    let best = 0, bestDist = 0, tries = chainMax;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && tries-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (best < maxLen && data[cand + best] === data[i + best]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l; bestDist = dist;
          if (l >= maxLen) break;
          if (l >= 48) tries = Math.min(tries, 4);
        }
      }
      cand = prev[cand];
    }
    if (best >= 3) { lens[i] = best; dists[i] = bestDist; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lens, dists };
}

// One dynamic-programming parse under the given code lengths; returns the token list
// ([len, dist] pairs, len 0 = literal byte in dist's place is the byte value... encoded as
// [0, byte]) plus refreshed symbol frequencies for the next iteration.
function parseOptimal(data, lens, dists, litLen, distLen) {
  const n = data.length;
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] === 0 ? 1e9 : litLen[s];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = litCost[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCost[d] = (distLen[s] === 0 ? 1e9 : distLen[s]) + DIST_EXTRA[s];
  }
  const cost = new Float64Array(n + 1);
  const pick = new Uint16Array(n);
  const pickDist = new Uint16Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 0;
    const maxL = lens[i];
    if (maxL >= 3) {
      const base = distCost[dists[i]];
      for (let b = 0; b < BAND_TOPS.length; b++) {
        const L = BAND_TOPS[b];
        if (L > maxL) break;
        const c = base + lenCost[L] + cost[i + L];
        if (c < best) { best = c; bl = L; }
      }
      if (bl !== maxL && BAND_TOPS[BAND_TOPS.length - 1] >= maxL) {
        const c = base + lenCost[maxL] + cost[i + maxL];
        if (c < best) { best = c; bl = maxL; }
      }
      if (bl > 0) pickDist[i] = dists[i];
    }
    cost[i] = best;
    pick[i] = bl;
  }
  const tokens = [];
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let i = 0; i < n;) {
    const L = pick[i];
    if (L === 0) { tokens.push(0, data[i]); litFreq[data[i]]++; i++; }
    else {
      const d = pickDist[i];
      tokens.push(L, d);
      litFreq[257 + LEN_SYM[L]]++;
      distFreq[DIST_SYM[d]]++;
      i += L;
    }
  }
  litFreq[256] = 1;
  return { tokens, litFreq, distFreq };
}

// Encode tokens as one dynamic-Huffman DEFLATE block inside a zlib stream.
function encodeBlock(data, tokens, litLengths, distLengths) {
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) all.push(distLengths[i]);
  // Run-length encode the length sequence (symbols 16/17/18 as in RFC 1951).
  const rle = [];
  const clFreq = new Float64Array(19);
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); rle.push(18, take); clFreq[18]++; run -= take; }
      if (run >= 3) { rle.push(17, run); clFreq[17]++; run = 0; }
      while (run-- > 0) { rle.push(0, 0); clFreq[0]++; }
    } else {
      rle.push(v, 0); clFreq[v]++;
      run--;
      while (run >= 3) { const take = Math.min(run, 6); rle.push(16, take); clFreq[16]++; run -= take; }
      while (run-- > 0) { rle.push(v, 0); clFreq[v]++; }
    }
  }
  const clLengthsFull = limitedLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengthsFull[ORDER[hclen - 1]] === 0) hclen--;
  const litCodes = canonicalCodes(litLengths), distCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengthsFull);
  const litRev = new Int32Array(288), distRev = new Int32Array(30), clRev = new Int32Array(19);
  for (let s = 0; s < 288; s++) if (litLengths[s]) litRev[s] = revBits(litCodes[s], litLengths[s]);
  for (let s = 0; s < 30; s++) if (distLengths[s]) distRev[s] = revBits(distCodes[s], distLengths[s]);
  for (let s = 0; s < 19; s++) if (clLengthsFull[s]) clRev[s] = revBits(clCodes[s], clLengthsFull[s]);

  const out = [];
  let bitbuf = 0, bitlen = 0;
  const put = (code, len) => {
    bitbuf += code * 2 ** bitlen;
    bitlen += len;
    while (bitlen >= 8) { out.push(bitbuf % 256); bitbuf = Math.floor(bitbuf / 256); bitlen -= 8; }
  };
  put(1, 1); // BFINAL
  put(2, 2); // BTYPE = dynamic
  put(hlit - 257, 5);
  put(hdist - 1, 5);
  put(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) put(clLengthsFull[ORDER[i]], 3);
  for (let i = 0; i < rle.length; i += 2) {
    const sym = rle[i], arg = rle[i + 1];
    put(clRev[sym], clLengthsFull[sym]);
    if (sym === 16) put(arg - 3, 2);
    else if (sym === 17) put(arg - 3, 3);
    else if (sym === 18) put(arg - 11, 7);
  }
  for (let i = 0; i < tokens.length; i += 2) {
    const L = tokens[i], v = tokens[i + 1];
    if (L === 0) put(litRev[v], litLengths[v]);
    else {
      const ls = 257 + LEN_SYM[L];
      put(litRev[ls], litLengths[ls]);
      if (LEN_EXTRA[LEN_SYM[L]] > 0) put(L - LEN_BASE[LEN_SYM[L]], LEN_EXTRA[LEN_SYM[L]]);
      const ds = DIST_SYM[v];
      put(distRev[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) put(v - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  put(litRev[256], litLengths[256]);
  if (bitlen > 0) out.push(bitbuf % 256);
  const body = Uint8Array.from(out);
  const zlib = new Uint8Array(2 + body.length + 4);
  zlib[0] = 0x78; zlib[1] = 0xda;
  zlib.set(body, 2);
  new DataView(zlib.buffer).setUint32(2 + body.length, adler32(data));
  return zlib;
}

// The built-in compressor: greedy seed parse for statistics, then optimal parses (three
// for small inputs, two for large ones), each re-deriving its Huffman lengths from the
// previous parse's frequencies. Large inputs also get a shorter hash chain: their match
// search is the runtime bottleneck, and 40 candidates still find the long flat runs.
function optimalDeflate(data) {
  const big = data.length > 2000000;
  const chainMax = big ? 40 : 96;
  const iterations = big ? 2 : 3;
  const { lens, dists } = findMatches(data, chainMax);
  // Seed statistics with a lazy greedy parse.
  const litFreq0 = new Float64Array(288), distFreq0 = new Float64Array(30);
  for (let i = 0; i < data.length;) {
    const L = lens[i];
    if (L >= 3 && !(lens[i + 1] > L)) {
      litFreq0[257 + LEN_SYM[L]]++;
      distFreq0[DIST_SYM[dists[i]]]++;
      i += L;
    } else { litFreq0[data[i]]++; i++; }
  }
  litFreq0[256] = 1;
  // zlib rejects a dynamic block whose distance alphabet holds a single one-bit code;
  // give an unused distance symbol a dummy count so the alphabet always has two codes.
  const padDist = (f) => {
    let usedCount = 0, firstUnused = -1;
    for (let s = 0; s < 30; s++) { if (f[s] > 0) usedCount++; else if (firstUnused < 0) firstUnused = s; }
    if (usedCount === 1 && firstUnused >= 0) f[firstUnused] = 1;
  };
  padDist(distFreq0);
  let litLengths = limitedLengths(litFreq0, 15);
  let distLengths = limitedLengths(distFreq0, 15);
  let best = null;
  for (let iter = 0; iter < iterations; iter++) {
    const { tokens, litFreq, distFreq } = parseOptimal(data, lens, dists, litLengths, distLengths);
    const stream = encodeBlock(data, tokens, litLengths, distLengths);
    if (best === null || stream.length < best.length) best = stream;
    padDist(distFreq);
    litLengths = limitedLengths(litFreq, 15);
    distLengths = limitedLengths(distFreq, 15);
  }
  return best;
}

// ---------------------------------------------------------------- driver
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function compressImage(rgba, width, height) {
  let winner = null;
  for (const form of formsOf(rgba)) {
    const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of form.filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      const bytes = stream.length + overhead;
      if (winner === null || bytes < winner.bytes) winner = { form, data, stream, bytes };
    }
  }
  // Brute-force filter pass on the winning form only. Its dataset joins the screen
  // winner's as a final candidate: the two disagree on some rows, and which of them the
  // optimal parser compresses smaller is not the one zlib's screen picks.
  const candidates = [winner.data];
  {
    const { form } = winner;
    const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const data = filteredData(form.samples, width, height, form.bpp, 'brute');
    const stream = deflateSync(data, SCREEN_OPTS);
    if (stream.length + overhead < winner.bytes) winner = { form, data, stream, bytes: stream.length + overhead };
    if (data !== winner.data) candidates.push(data);
    else if (candidates[0] !== data) candidates.push(data);
  }
  // Final sweep per candidate: zlib level 9 variants, then the optimal parser.
  let bestStream = winner.stream;
  const variants = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  for (const data of candidates) {
    for (const opts of variants) {
      const s = deflateSync(data, opts);
      if (s.length < bestStream.length) bestStream = s;
    }
    const opt = optimalDeflate(data);
    if (opt !== null && opt.length < bestStream.length) bestStream = opt;
  }
  const { form } = winner;
  return pngFile(width, height, form.colourType, form.plte, form.trns, new Uint8Array(bestStream));
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = compressImage(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

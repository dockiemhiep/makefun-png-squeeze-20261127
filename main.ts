// Lossless PNG re-encoder for make.fun png-squeeze-01:
// Colour-type & palette optimization + multi-heuristic / transition-refined hybrid-strip filter search
// + pure-JS Zopfli-style optimal-parsing DEFLATE (Node 22 built-ins only, 100% deterministic).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------- PNG Codec (IHDR, PLTE, tRNS, IDAT, IEND; bit depth 8) ----------------
const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = i + 5552 < bytes.length ? i + 5552 : bytes.length;
    for (; i < end; i++) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idats: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9]!;
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idats.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType]!;
  const stride = width * bpp;
  const raw = inflateSync(idats.length === 1 ? idats[0]! : Buffer.concat(idats));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i]! + (i >= bpp ? samples[o + i - bpp]! : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i]! + (y > 0 ? samples[p + i]! : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i]! + (((i >= bpp ? samples[o + i - bpp]! : 0) + (y > 0 ? samples[p + i]! : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp]! : 0;
        const b = y > 0 ? samples[p + i]! : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp]! : 0;
        samples[o + i] = raw[src + i]! + paeth(a, b, c);
      }
    }
  }
  if (colourType === 6) return { width, height, rgba: samples };
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1]! << 16) | (trns[3]! << 8) | trns[5]!;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      const r = samples[s]!, g = samples[s + 1]!, b = samples[s + 2]!;
      rgba[d] = r; rgba[d + 1] = g; rgba[d + 2] = b;
      rgba[d + 3] = ((r << 16) | (g << 8) | b) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1]!;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i]!;
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]!;
      rgba[d + 3] = samples[s + 1]!;
    }
  } else if (palette !== null) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i]!;
      rgba[d] = palette[e * 3]!;
      rgba[d + 1] = palette[e * 3 + 1]!;
      rgba[d + 2] = palette[e * 3 + 2]!;
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e]! : 255;
    }
  }
  return { width, height, rgba };
}

function writePng(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;

  const chunks: [string, Uint8Array][] = [['IHDR', ihdr]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);

  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ---------------- PNG Row Filtering ----------------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < bpp; i++) out[i] = cur[i]!;
    for (let i = bpp; i < n; i++) out[i] = cur[i]! - cur[i - bpp]!;
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let i = 0; i < n; i++) out[i] = cur[i]! - prev[i]!;
  } else if (type === 3) {
    if (prev === null) {
      for (let i = 0; i < bpp; i++) out[i] = cur[i]!;
      for (let i = bpp; i < n; i++) out[i] = cur[i]! - (cur[i - bpp]! >> 1);
    } else {
      for (let i = 0; i < bpp; i++) out[i] = cur[i]! - (prev[i]! >> 1);
      for (let i = bpp; i < n; i++) out[i] = cur[i]! - ((cur[i - bpp]! + prev[i]!) >> 1);
    }
  } else {
    if (prev === null) {
      for (let i = 0; i < bpp; i++) out[i] = cur[i]!;
      for (let i = bpp; i < n; i++) out[i] = cur[i]! - cur[i - bpp]!;
    } else {
      for (let i = 0; i < bpp; i++) out[i] = cur[i]! - prev[i]!;
      for (let i = bpp; i < n; i++) out[i] = cur[i]! - paeth(cur[i - bpp]!, prev[i]!, prev[i - bpp]!);
    }
  }
}

const LOG05_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const a = i < 128 ? i : 256 - i;
  LOG05_LUT[i] = Math.log2(a + 0.5);
}

function fixedFilter(samples: Uint8Array, width: number, height: number, bpp: number, t: number): Uint8Array {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    raw[at] = t;
    filterRow(t, cur, prev, bpp, raw.subarray(at + 1, at + rowLen));
  }
  return raw;
}

function adaptiveFilter(fixed: Uint8Array[], width: number, height: number, bpp: number, mode: 'log05' | 'pairs'): Uint8Array {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  const seen = mode === 'pairs' ? new Uint32Array(65536) : null;
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const at = y * rowLen;
    const off = at + 1;
    let bestT = 0;
    let bestC = Infinity;
    for (let t = 0; t < 5; t++) {
      const f = fixed[t]!;
      let c = 0;
      if (mode === 'log05') {
        for (let i = off, end = off + stride; i < end; i++) c += LOG05_LUT[f[i]!]!;
      } else if (seen !== null) {
        stamp++;
        let prev = f[off]!;
        for (let i = off + 1, end = off + stride; i < end; i++) {
          const cur = f[i]!;
          const p = (prev << 8) | cur;
          prev = cur;
          if (seen[p] !== stamp) {
            seen[p] = stamp;
            c++;
          }
        }
      }
      if (c < bestC) {
        bestC = c;
        bestT = t;
      }
    }
    raw[at] = bestT;
    raw.set(fixed[bestT]!.subarray(off, off + stride), off);
  }
  return raw;
}

function huffStripFilter(fixed: Uint8Array[], width: number, height: number, bpp: number, seedRaw: Uint8Array, stripH = 72, iters = 2): Uint8Array {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(seedRaw);
  const freq = new Float64Array(256);
  const cost = new Float32Array(256);
  for (let it = 0; it < iters; it++) {
    for (let y0 = 0; y0 < height; y0 += stripH) {
      const y1 = y0 + stripH < height ? y0 + stripH : height;
      freq.fill(0.5);
      let tot = 128;
      for (let y = y0; y < y1; y++) {
        const at = y * rowLen + 1;
        for (let i = 0; i < stride; i++) freq[raw[at + i]!]!++;
        tot += stride;
      }
      const lt = Math.log2(tot);
      for (let i = 0; i < 256; i++) cost[i] = lt - Math.log2(freq[i]!);
      for (let y = y0; y < y1; y++) {
        const at = y * rowLen;
        const off = at + 1;
        let bestT = 0;
        let bestC = Infinity;
        for (let t = 0; t < 5; t++) {
          const f = fixed[t]!;
          let c = 0;
          for (let i = off, end = off + stride; i < end; i++) c += cost[f[i]!]!;
          if (c < bestC) {
            bestC = c;
            bestT = t;
          }
        }
        raw[at] = bestT;
        raw.set(fixed[bestT]!.subarray(off, off + stride), off);
      }
    }
  }
  return raw;
}

// ---------------- DEFLATE Tables & Optimal Length-Limited Huffman ----------------
const LEN_BASE = new Uint16Array([3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]);
const LEN_EXTRA_BITS = new Uint8Array([0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0]);
const LEN_CODE = new Uint16Array(259);
const LEN_EXTRA = new Uint8Array(259);
const LEN_EXTRA_VAL = new Uint8Array(259);
for (let c = 0; c < 28; c++) {
  for (let l = LEN_BASE[c]!; l < LEN_BASE[c + 1]!; l++) {
    LEN_CODE[l] = 257 + c;
    LEN_EXTRA[l] = LEN_EXTRA_BITS[c]!;
    LEN_EXTRA_VAL[l] = l - LEN_BASE[c]!;
  }
}
LEN_CODE[258] = 285;

const DIST_BASE = new Uint16Array([1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577]);
const DIST_EXTRA = new Uint8Array([0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13]);
const DIST_CODE_SMALL = new Uint8Array(513);
const DIST_CODE_LARGE = new Uint8Array(257);
for (let c = 0; c < 30; c++) {
  const end = c === 29 ? 32769 : DIST_BASE[c + 1]!;
  for (let d = DIST_BASE[c]!; d < end; d++) {
    if (d <= 512) DIST_CODE_SMALL[d] = c;
    else DIST_CODE_LARGE[(d - 1) >>> 7] = c;
  }
}
function distCode(d: number): number {
  return d <= 512 ? DIST_CODE_SMALL[d]! : DIST_CODE_LARGE[(d - 1) >>> 7]!;
}

const CL_ORDER = new Uint8Array([16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]);
const FIXED_LIT_LENS = new Uint8Array(288);
for (let i = 0; i <= 143; i++) FIXED_LIT_LENS[i] = 8;
for (let i = 144; i <= 255; i++) FIXED_LIT_LENS[i] = 9;
for (let i = 256; i <= 279; i++) FIXED_LIT_LENS[i] = 7;
for (let i = 280; i <= 287; i++) FIXED_LIT_LENS[i] = 8;
const FIXED_DIST_LENS = new Uint8Array(30).fill(5);

const pmSyms = new Int32Array(288);
const pmW = new Float64Array(288);
const pmCurW = new Float64Array(600);
const pmPrevW = new Float64Array(600);
const pmLeafCnt = Array.from({ length: 16 }, () => new Uint16Array(600));

function buildCodeLengths(freqs: Int32Array, nSyms: number, maxBits: number, outLens: Uint8Array): void {
  outLens.fill(0, 0, nSyms);
  let m = 0;
  for (let i = 0; i < nSyms; i++) if (freqs[i]! > 0) pmSyms[m++] = i;
  if (m === 0) return;
  if (m === 1) { outLens[pmSyms[0]!] = 1; return; }
  if (m === 2) { outLens[pmSyms[0]!] = 1; outLens[pmSyms[1]!] = 1; return; }
  for (let i = 1; i < m; i++) {
    const s = pmSyms[i]!;
    const f = freqs[s]!;
    let j = i - 1;
    while (j >= 0 && (freqs[pmSyms[j]!]! > f || (freqs[pmSyms[j]!]! === f && pmSyms[j]! > s))) {
      pmSyms[j + 1] = pmSyms[j]!;
      j--;
    }
    pmSyms[j + 1] = s;
  }
  for (let i = 0; i < m; i++) pmW[i] = freqs[pmSyms[i]!]!;

  let prevLen = m;
  const lc0 = pmLeafCnt[0]!;
  lc0[0] = 0;
  for (let i = 0; i < m; i++) {
    pmPrevW[i] = pmW[i]!;
    lc0[i + 1] = i + 1;
  }
  for (let d = 1; d < maxBits; d++) {
    const nPkg = prevLen >>> 1;
    const lc = pmLeafCnt[d]!;
    let li = 0, pi = 0, out = 0, lcnt = 0;
    lc[0] = 0;
    while (li < m && pi < nPkg) {
      const pw = pmPrevW[pi * 2]! + pmPrevW[pi * 2 + 1]!;
      if (pmW[li]! <= pw) { pmCurW[out++] = pmW[li++]!; lcnt++; }
      else { pmCurW[out++] = pw; pi++; }
      lc[out] = lcnt;
    }
    while (li < m) { pmCurW[out++] = pmW[li++]!; lcnt++; lc[out] = lcnt; }
    while (pi < nPkg) { pmCurW[out++] = pmPrevW[pi * 2]! + pmPrevW[pi * 2 + 1]!; pi++; lc[out] = lcnt; }
    for (let i = 0; i < out; i++) pmPrevW[i] = pmCurW[i]!;
    prevLen = out;
  }
  let take = 2 * m - 2;
  for (let d = maxBits - 1; d >= 0; d--) {
    const numLeaves = pmLeafCnt[d]![take]!;
    for (let i = 0; i < numLeaves; i++) outLens[pmSyms[i]!]!++;
    take = (take - numLeaves) * 2;
    if (take === 0) break;
  }
}

function buildCanonicalCodes(lens: Uint8Array, nSyms: number, outCodes: Uint16Array): void {
  const blCount = new Uint16Array(16);
  for (let i = 0; i < nSyms; i++) if (lens[i]! > 0) blCount[lens[i]!]!++;
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]!) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < nSyms; i++) {
    const l = lens[i]!;
    if (l > 0) {
      let c = nextCode[l]!++, rev = 0;
      for (let b = 0; b < l; b++) { rev = (rev << 1) | (c & 1); c >>>= 1; }
      outCodes[i] = rev;
    } else outCodes[i] = 0;
  }
}

function optimizeCountsForRle(counts: Int32Array, len: number, outCounts: Int32Array): void {
  for (let i = 0; i < len; i++) outCounts[i] = counts[i]!;
  while (len > 0 && outCounts[len - 1] === 0) len--;
  if (len === 0) return;
  const good = new Uint8Array(len);
  let symbol = outCounts[0]!, stride = 0;
  for (let i = 0; i <= len; i++) {
    if (i === len || outCounts[i] !== symbol) {
      if ((symbol === 0 && stride >= 5) || (symbol !== 0 && stride >= 7)) {
        for (let k = i - stride; k < i; k++) good[k] = 1;
      }
      stride = 1;
      if (i < len) symbol = outCounts[i]!;
    } else stride++;
  }
  stride = 0;
  let limit = outCounts[0]!, sum = 0;
  for (let i = 0; i <= len; i++) {
    if (i === len || good[i] || (i > 0 && good[i - 1]) || Math.abs(outCounts[i]! - limit) >= 4) {
      if (stride >= 4 || (stride >= 3 && sum === 0)) {
        let count = Math.floor((sum + stride / 2) / stride);
        if (count < 1) count = 1;
        if (sum === 0) count = 0;
        for (let k = i - stride; k < i; k++) outCounts[k] = count;
      }
      stride = 0;
      sum = 0;
      if (i < len - 3) limit = Math.floor((outCounts[i]! + outCounts[i + 1]! + outCounts[i + 2]! + outCounts[i + 3]! + 2) / 4);
      else if (i < len) limit = outCounts[i]!;
      else limit = 0;
    }
    stride++;
    if (i < len) sum += outCounts[i]!;
  }
}

const rleBufSym = new Uint8Array(320);
const rleBufExt = new Uint8Array(320);
const clFreq = new Int32Array(19);
const clLens = new Uint8Array(19);
const allLensBuf = new Uint8Array(320);

function encodeTreeRle(litLens: Uint8Array, hlit: number, distLens: Uint8Array, hdist: number, use16: boolean, use17: boolean): { bits: number; out: number; hclen: number } {
  const n = hlit + hdist;
  for (let i = 0; i < hlit; i++) allLensBuf[i] = litLens[i]!;
  for (let i = 0; i < hdist; i++) allLensBuf[hlit + i] = distLens[i]!;
  let out = 0;
  clFreq.fill(0);
  let i = 0;
  while (i < n) {
    const v = allLensBuf[i]!;
    let run = 1;
    while (i + run < n && allLensBuf[i + run] === v) run++;
    if (v === 0) {
      if (run < 3 || (!use17 && run < 11)) {
        for (let k = 0; k < run; k++) { rleBufSym[out] = 0; rleBufExt[out++] = 0; clFreq[0]!++; }
      } else {
        let rem = run;
        while (rem > 0) {
          if (rem >= 11) {
            let take = rem > 138 ? 138 : rem;
            if (rem > 138 && rem < 149) take = rem - 11;
            rleBufSym[out] = 18; rleBufExt[out++] = take - 11; clFreq[18]!++; rem -= take;
          } else if (use17 && rem >= 3) {
            rleBufSym[out] = 17; rleBufExt[out++] = rem - 3; clFreq[17]!++; rem = 0;
          } else {
            rleBufSym[out] = 0; rleBufExt[out++] = 0; clFreq[0]!++; rem--;
          }
        }
      }
    } else {
      rleBufSym[out] = v; rleBufExt[out++] = 0; clFreq[v]!++;
      let rem = run - 1;
      while (rem > 0) {
        if (use16 && rem >= 3) {
          const take = rem === 8 ? 5 : rem > 6 ? 6 : rem;
          rleBufSym[out] = 16; rleBufExt[out++] = take - 3; clFreq[16]!++; rem -= take;
        } else {
          rleBufSym[out] = v; rleBufExt[out++] = 0; clFreq[v]!++; rem--;
        }
      }
    }
    i += run;
  }
  buildCodeLengths(clFreq, 19, 7, clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]!] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (let s = 0; s < 19; s++) {
    if (clFreq[s]! > 0) bits += clFreq[s]! * (clLens[s]! + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0));
  }
  return { bits, out, hclen };
}

function bestTreeHeaderBits(litLens: Uint8Array, distLens: Uint8Array): { bits: number; hlit: number; hdist: number; u16: boolean; u17: boolean } {
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  let bestBits = 1e9, bestU16 = true, bestU17 = true;
  for (let m = 0; m < 4; m++) {
    const u16 = (m & 1) !== 0, u17 = (m & 2) !== 0;
    const r = encodeTreeRle(litLens, hlit, distLens, hdist, u16, u17);
    if (r.bits < bestBits) { bestBits = r.bits; bestU16 = u16; bestU17 = u17; }
  }
  return { bits: bestBits, hlit, hdist, u16: bestU16, u17: bestU17 };
}

const tmpLitLens = new Uint8Array(286);
const tmpDistLens = new Uint8Array(30);
const tmpLitLens2 = new Uint8Array(286);
const tmpDistLens2 = new Uint8Array(30);
const optLitFreq = new Int32Array(286);
const optDistFreq = new Int32Array(30);

function calcBlockCostFromFreqs(litFreq: Int32Array, distFreq: Int32Array, extraBitsSum: number, rawByteLen: number): { bits: number; mode: number } {
  buildCodeLengths(litFreq, 286, 15, tmpLitLens);
  buildCodeLengths(distFreq, 30, 15, tmpDistLens);
  const h1 = bestTreeHeaderBits(tmpLitLens, tmpDistLens);
  let dynBits = 3 + h1.bits + extraBitsSum;
  for (let i = 0; i < 286; i++) if (litFreq[i]! > 0) dynBits += litFreq[i]! * tmpLitLens[i]!;
  for (let i = 0; i < 30; i++) if (distFreq[i]! > 0) dynBits += distFreq[i]! * tmpDistLens[i]!;

  optimizeCountsForRle(litFreq, 286, optLitFreq);
  optimizeCountsForRle(distFreq, 30, optDistFreq);
  buildCodeLengths(optLitFreq, 286, 15, tmpLitLens2);
  buildCodeLengths(optDistFreq, 30, 15, tmpDistLens2);
  let ok = true;
  for (let i = 0; i < 286; i++) if (litFreq[i]! > 0 && tmpLitLens2[i] === 0) { ok = false; break; }
  if (ok) for (let i = 0; i < 30; i++) if (distFreq[i]! > 0 && tmpDistLens2[i] === 0) { ok = false; break; }
  let useSmooth = false;
  if (ok) {
    const h2 = bestTreeHeaderBits(tmpLitLens2, tmpDistLens2);
    let dyn2 = 3 + h2.bits + extraBitsSum;
    for (let i = 0; i < 286; i++) if (litFreq[i]! > 0) dyn2 += litFreq[i]! * tmpLitLens2[i]!;
    for (let i = 0; i < 30; i++) if (distFreq[i]! > 0) dyn2 += distFreq[i]! * tmpDistLens2[i]!;
    if (dyn2 < dynBits) { dynBits = dyn2; useSmooth = true; }
  }

  let fixBits = 3 + extraBitsSum;
  for (let i = 0; i < 286; i++) if (litFreq[i]! > 0) fixBits += litFreq[i]! * FIXED_LIT_LENS[i]!;
  for (let i = 0; i < 30; i++) if (distFreq[i]! > 0) fixBits += distFreq[i]! * 5;

  const storedBits = 8 * (rawByteLen + 5 * Math.max(1, Math.ceil(rawByteLen / 65535)));
  const bestBits = Math.min(dynBits, fixBits, storedBits);
  const mode = bestBits === dynBits ? (useSmooth ? 3 : 2) : bestBits === fixBits ? 1 : 0;
  return { bits: bestBits, mode };
}

const FLOG2_LUT = new Float32Array(4096);
for (let i = 1; i < 4096; i++) FLOG2_LUT[i] = i * Math.log2(i);

function calcBlockCostFast(litFreq: Int32Array, distFreq: Int32Array, extraBitsSum: number, rawByteLen: number): number {
  let totL = 0, nzL = 0, sumL = 0;
  for (let i = 0; i < 286; i++) {
    const f = litFreq[i]!;
    if (f > 0) { totL += f; nzL++; sumL += f < 4096 ? FLOG2_LUT[f]! : f * Math.log2(f); }
  }
  let totD = 0, nzD = 0, sumD = 0;
  for (let i = 0; i < 30; i++) {
    const f = distFreq[i]!;
    if (f > 0) { totD += f; nzD++; sumD += f < 4096 ? FLOG2_LUT[f]! : f * Math.log2(f); }
  }
  const hL = totL > 0 ? totL * Math.log2(totL) - sumL : 0;
  const hD = totD > 0 ? totD * Math.log2(totD) - sumD : 0;
  const dynBits = 48 + 3.2 * (nzL + nzD) + hL + hD + extraBitsSum;
  const storedBits = 8 * (rawByteLen + 5 * Math.max(1, Math.ceil(rawByteLen / 65535)));
  return dynBits < storedBits ? dynBits : storedBits;
}

const rangeLF = new Int32Array(286);
const rangeDF = new Int32Array(30);
function calcTokenRangeBits(tokLL: Uint16Array, tokD: Uint16Array, start: number, end: number): number {
  rangeLF.fill(0);
  rangeDF.fill(0);
  let extra = 0, rawBytes = 0;
  for (let k = start; k < end; k++) {
    const d = tokD[k]!;
    if (d === 0) { rangeLF[tokLL[k]!]!++; rawBytes++; }
    else {
      const l = tokLL[k]!, dc = distCode(d);
      rangeLF[LEN_CODE[l]!]!++;
      rangeDF[dc]!++;
      extra += LEN_EXTRA[l]! + DIST_EXTRA[dc]!;
      rawBytes += l;
    }
  }
  rangeLF[256] = 1;
  return calcBlockCostFromFreqs(rangeLF, rangeDF, extra, rawBytes).bits;
}

const spTotLF = new Int32Array(286);
const spTotDF = new Int32Array(30);
const spBaseLF = new Int32Array(286);
const spBaseDF = new Int32Array(30);
const spCurLF = new Int32Array(286);
const spCurDF = new Int32Array(30);
const spRightLF = new Int32Array(286);
const spRightDF = new Int32Array(30);

function findBestSplit(tokLL: Uint16Array, tokD: Uint16Array, start: number, end: number): { pos: number; cost: number } {
  spTotLF.fill(0); spTotDF.fill(0);
  let totExtra = 0, totRaw = 0;
  for (let k = start; k < end; k++) {
    const d = tokD[k]!;
    if (d === 0) { spTotLF[tokLL[k]!]!++; totRaw++; }
    else {
      const l = tokLL[k]!, dc = distCode(d);
      spTotLF[LEN_CODE[l]!]!++;
      spTotDF[dc]!++;
      totExtra += LEN_EXTRA[l]! + DIST_EXTRA[dc]!;
      totRaw += l;
    }
  }

  spBaseLF.fill(0); spBaseDF.fill(0);
  let baseExtra = 0, baseRaw = 0;
  let l = start, r = end;
  const nPts = 9;
  const pts = new Int32Array(nPts);
  let bestPos = start, bestCost = Infinity;

  const evalSplit = (curExtra: number, curRaw: number): number => {
    for (let i = 0; i < 286; i++) spRightLF[i] = spTotLF[i]! - spCurLF[i]!;
    for (let i = 0; i < 30; i++) spRightDF[i] = spTotDF[i]! - spCurDF[i]!;
    spCurLF[256] = 1; spRightLF[256] = 1;
    const c = calcBlockCostFast(spCurLF, spCurDF, curExtra, curRaw) +
              calcBlockCostFast(spRightLF, spRightDF, totExtra - curExtra, totRaw - curRaw);
    spCurLF[256] = 0;
    return c;
  };

  while (r - l > 20) {
    spCurLF.set(spBaseLF); spCurDF.set(spBaseDF);
    let curExtra = baseExtra, curRaw = baseRaw;
    let scan = l;
    let bestIdx = 0, localBest = Infinity;
    for (let i = 0; i < nPts; i++) {
      const p = l + Math.floor(((i + 1) * (r - l)) / (nPts + 1));
      pts[i] = p;
      for (; scan < p; scan++) {
        const d = tokD[scan]!;
        if (d === 0) { spCurLF[tokLL[scan]!]!++; curRaw++; }
        else {
          const ln = tokLL[scan]!, dc = distCode(d);
          spCurLF[LEN_CODE[ln]!]!++; spCurDF[dc]!++;
          curExtra += LEN_EXTRA[ln]! + DIST_EXTRA[dc]!;
          curRaw += ln;
        }
      }
      const c = evalSplit(curExtra, curRaw);
      if (c < localBest) { localBest = c; bestIdx = i; }
    }
    if (localBest < bestCost) { bestCost = localBest; bestPos = pts[bestIdx]!; }
    const newL = bestIdx === 0 ? l : pts[bestIdx - 1]!;
    const newR = bestIdx === nPts - 1 ? r : pts[bestIdx + 1]!;
    if (newL === l && newR === r) break;
    for (let k = l; k < newL; k++) {
      const d = tokD[k]!;
      if (d === 0) { spBaseLF[tokLL[k]!]!++; baseRaw++; }
      else {
        const ln = tokLL[k]!, dc = distCode(d);
        spBaseLF[LEN_CODE[ln]!]!++; spBaseDF[dc]!++;
        baseExtra += LEN_EXTRA[ln]! + DIST_EXTRA[dc]!;
        baseRaw += ln;
      }
    }
    l = newL; r = newR;
  }


  if (bestPos > start && bestPos < end) {
    const exactCost = calcTokenRangeBits(tokLL, tokD, start, bestPos) + calcTokenRangeBits(tokLL, tokD, bestPos, end);
    return { pos: bestPos, cost: exactCost };
  }
  return { pos: bestPos, cost: Infinity };
}

function splitTokens(tokLL: Uint16Array, tokD: Uint16Array, nTok: number, maxBlocks: number): number[] {
  const splits = [0, nTok];
  const done = [false];
  while (splits.length - 1 < maxBlocks) {
    let bestSeg = -1, bestLen = 0;
    for (let i = 0; i < done.length; i++) {
      if (!done[i]) {
        const len = splits[i + 1]! - splits[i]!;
        if (len > bestLen) { bestLen = len; bestSeg = i; }
      }
    }
    if (bestSeg < 0 || bestLen < 120) break;
    const L = splits[bestSeg]!, R = splits[bestSeg + 1]!;
    const origCost = calcTokenRangeBits(tokLL, tokD, L, R);
    const { pos, cost } = findBestSplit(tokLL, tokD, L, R);
    if (cost < origCost && pos > L && pos < R) {
      splits.splice(bestSeg + 1, 0, pos);
      done.splice(bestSeg + 1, 0, false);
    } else done[bestSeg] = true;
  }
  return splits;
}

// ---------------- Dual Hash Chain & Lazy LZ77 ----------------
const W = 32768;
const WMASK = W - 1;
const HSIZE = 65536;
const HMASK = HSIZE - 1;
const gHead1 = new Int32Array(HSIZE);
const gPrev1 = new Int32Array(W);
const gHead2 = new Int32Array(HSIZE);
const gPrev2 = new Int32Array(W);
const gHead4 = new Int32Array(HSIZE);
const gPrev4 = new Int32Array(W);

function insertDualHash(raw: Uint8Array, same: Uint16Array, sameBpp: Uint16Array | null, bpp: number, p: number, end: number): void {
  if (p + 2 >= end) return;
  const s = same[p]!;
  if (s < 3) {
    if (sameBpp !== null && sameBpp[p]! >= 24 && p >= bpp && sameBpp[p - bpp]! >= 24) return;
    const b0 = raw[p]!, b1 = raw[p + 1]!, b2 = raw[p + 2]!;
    const h1 = Math.imul((b0 << 16) | (b1 << 8) | b2, 0x1e35a7bd) >>> 16;
    const pw = p & WMASK;
    gPrev1[pw] = gHead1[h1]!;
    gHead1[h1] = p;
    if (p + 3 < end) {
      const h4 = Math.imul((b0 << 24) | (b1 << 16) | (b2 << 8) | raw[p + 3]!, 0x9e3779b1) >>> 16;
      gPrev4[pw] = gHead4[h4]!;
      gHead4[h4] = p;
    }
  } else {
    if (p === 0 || raw[p - 1] !== raw[p]) {
      const h1 = Math.imul((raw[p]! << 16) | (raw[p + 1]! << 8) | raw[p + 2]!, 0x1e35a7bd) >>> 16;
      gPrev1[p & WMASK] = gHead1[h1]!;
      gHead1[h1] = p;
    }
    if (s < 258 && p + s < end) {
      const h2 = Math.imul((raw[p]! << 16) | (s << 8) | raw[p + s]!, 0x1e35a7bd) >>> 16;
      gPrev2[p & WMASK] = gHead2[h2]!;
      gHead2[h2] = p;
    }
  }
}

let scSameBuf = new Uint16Array(0);
let scSameBppBuf = new Uint16Array(0);
let scSameRowBuf = new Uint16Array(0);

function buildSame(raw: Uint8Array): Uint16Array {
  const N = raw.length;
  if (scSameBuf.length < N) scSameBuf = new Uint16Array(N);
  const same = scSameBuf;
  let r = 0;
  for (let i = N - 1; i >= 0; i--) {
    if (i + 1 < N && raw[i] === raw[i + 1]) { if (r < 65535) r++; }
    else r = 1;
    same[i] = r;
  }
  return same;
}

function buildSameStride(raw: Uint8Array, step: number, bufIdx: number): Uint16Array {
  const N = raw.length;
  let out: Uint16Array;
  if (bufIdx === 0) {
    if (scSameBppBuf.length < N) scSameBppBuf = new Uint16Array(N);
    out = scSameBppBuf;
  } else {
    if (scSameRowBuf.length < N) scSameRowBuf = new Uint16Array(N);
    out = scSameRowBuf;
  }
  out.fill(0, 0, step < N ? step : N);
  let r = 0;
  for (let i = N - 1; i >= step; i--) {
    if (raw[i] === raw[i - step]) { if (r < 65535) r++; }
    else r = 0;
    out[i] = r;
  }
  return out;
}

interface LazyResult { tokLL: Uint16Array; tokD: Uint16Array; tokPos: Int32Array; nTok: number }

function insertLazyHash(raw: Uint8Array, same: Uint16Array, p: number, end: number): void {
  if (p + 2 >= end) return;
  const s = same[p]!;
  if (s < 3 || p === 0 || raw[p - 1] !== raw[p]) {
    const h1 = Math.imul((raw[p]! << 16) | (raw[p + 1]! << 8) | raw[p + 2]!, 0x1e35a7bd) >>> 16;
    gPrev1[p & WMASK] = gHead1[h1]!;
    gHead1[h1] = p;
  }
  if (s >= 3 && s < 258 && p + s < end) {
    const h2 = Math.imul((raw[p]! << 16) | (s << 8) | raw[p + s]!, 0x1e35a7bd) >>> 16;
    gPrev2[p & WMASK] = gHead2[h2]!;
    gHead2[h2] = p;
  }
}

function lazyLZ77(raw: Uint8Array, same: Uint16Array, sameRow: Uint16Array | null, bpp: number, rowLen: number): LazyResult {
  const N = raw.length;
  gHead1.fill(-1); gPrev1.fill(-1);
  gHead2.fill(-1); gPrev2.fill(-1);

  let cap = Math.max(1024, N >>> 2);
  let tokLL = new Uint16Array(cap);
  let tokD = new Uint16Array(cap);
  let tokPos = new Int32Array(cap);
  let nTok = 0;

  const pushTok = (ll: number, d: number, pos: number): void => {
    if (nTok === cap) {
      cap *= 2;
      const a = new Uint16Array(cap); a.set(tokLL); tokLL = a;
      const b = new Uint16Array(cap); b.set(tokD); tokD = b;
      const c = new Int32Array(cap); c.set(tokPos); tokPos = c;
    }
    tokLL[nTok] = ll; tokD[nTok] = d; tokPos[nTok] = pos; nTok++;
  };

  let bestL = 0, bestD = 0;
  const findMatch = (pos: number): void => {
    bestL = 0; bestD = 0;
    const maxL = N - pos < 258 ? N - pos : 258;
    if (maxL < 3) return;
    const b0 = raw[pos]!, b1 = raw[pos + 1]!, b2 = raw[pos + 2]!;
    let bl = 2, bd = 0;
    const sp = same[pos]!;
    if (pos > 0 && raw[pos - 1] === b0 && sp >= 3) {
      bl = sp > maxL ? maxL : sp; bd = 1;
      if (bl === maxL) { bestL = bl; bestD = 1; return; }
    }
    if (bpp > 1 && pos >= bpp) {
      const p = pos - bpp;
      if (raw[p] === b0 && raw[p + 1] === b1 && raw[p + 2] === b2) {
        let l = 3; while (l < maxL && raw[p + l] === raw[pos + l]) l++;
        if (l > bl) { bl = l; bd = bpp; }
      }
    }
    let minPos = pos > W ? pos - W : 0;
    if (sameRow !== null && pos >= rowLen && sameRow[pos]! >= 3) {
      const l = sameRow[pos]! > maxL ? maxL : sameRow[pos]!;
      if (l > bl) { bl = l; bd = rowLen; }
      if (bl === maxL) minPos = Math.max(minPos, pos - rowLen + 1);
    }
    if (bl < maxL) {
      if (sp >= 3 && sp < maxL) {
        const h2 = Math.imul((b0 << 16) | (sp << 8) | raw[pos + sp]!, 0x1e35a7bd) >>> 16;
        let cur = gHead2[h2]!, steps = 12;
        while (cur >= minPos && steps-- > 0) {
          if (same[cur] === sp && raw[cur] === b0 && raw[cur + bl] === raw[pos + bl]) {
            let l = sp; while (l < maxL && raw[cur + l] === raw[pos + l]) l++;
            if (l > bl || (l === bl && pos - cur < bd)) { bl = l; bd = pos - cur; if (bl === maxL) break; }
          }
          const nx = gPrev2[cur & WMASK]!; if (nx >= cur) break; cur = nx;
        }
      }
      if (bl < maxL && (sp < 3 || bl < sp)) {
        const h1 = Math.imul((b0 << 16) | (b1 << 8) | b2, 0x1e35a7bd) >>> 16;
        let cur = gHead1[h1]!, steps = 12;
        while (cur >= minPos && steps-- > 0) {
          if (raw[cur + bl] === raw[pos + bl] && raw[cur] === b0 && raw[cur + 1] === b1 && raw[cur + 2] === b2) {
            let l = 3; while (l < maxL && raw[cur + l] === raw[pos + l]) l++;
            if (l > bl || (l === bl && pos - cur < bd)) { bl = l; bd = pos - cur; if (bl === maxL) break; }
          }
          const nx = gPrev1[cur & WMASK]!; if (nx >= cur) break; cur = nx;
        }
      }
    }
    if (bl >= 3) { bestL = bl; bestD = bd; }
  };

  let i = 0;
  while (i < N) {
    if (sameRow !== null && i >= rowLen && sameRow[i]! >= 258 && !(i > 0 && raw[i - 1] === raw[i] && same[i]! >= 258)) {
      pushTok(258, rowLen, i);
      if (sameRow[i]! < 516) for (let k = 0; k < 258; k++) insertLazyHash(raw, same, i + k, N);
      i += 258;
      continue;
    }
    if (i > 0 && raw[i - 1] === raw[i] && same[i]! >= 258) {
      pushTok(258, 1, i);
      if (same[i]! < 516) for (let k = 0; k < 258; k++) insertLazyHash(raw, same, i + k, N);
      i += 258;
      continue;
    }
    findMatch(i);
    const l1 = bestL, d1 = bestD;
    insertLazyHash(raw, same, i, N);
    if (l1 >= 3 && l1 < 128 && i + 1 < N) {
      findMatch(i + 1);
      if (bestL > l1 + 1) { pushTok(raw[i]!, 0, i); i++; continue; }
    }
    if (l1 >= 3) {
      pushTok(l1, d1, i);
      for (let k = 1; k < l1; k++) insertLazyHash(raw, same, i + k, N);
      i += l1;
    } else {
      pushTok(raw[i]!, 0, i);
      i++;
    }
  }
  return { tokLL: tokLL.subarray(0, nTok), tokD: tokD.subarray(0, nTok), tokPos: tokPos.subarray(0, nTok), nTok };
}

// ---------------- Local Decayed LZ77+Huffman Row Filter ----------------
function localLzFilter(fixed: Uint8Array[], width: number, height: number, bpp: number, decay = 0.90): Uint8Array {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  gHead1.fill(-1); gPrev1.fill(-1);
  const rowHead = new Int32Array(4096);
  const rowStamp = new Uint32Array(4096);
  let rStamp = 0;
  const litFreq = new Float32Array(286).fill(1);
  const distFreq = new Float32Array(30).fill(1);
  const litCost = new Float32Array(286).fill(8.0);
  const distCost = new Float32Array(30).fill(5.0);

  const evalRow = (startPos: number, len: number, limit: number, record: boolean): number => {
    rStamp++;
    let bits = 0, i = startPos, end = startPos + len;
    while (i < end) {
      let bestL = 2, bestD = 0;
      const maxL = end - i < 258 ? end - i : 258;
      if (maxL >= 3) {
        const b0 = raw[i]!, b1 = raw[i + 1]!, b2 = raw[i + 2]!;
        if (i > 0 && raw[i - 1] === b0 && raw[i] === b1 && raw[i + 1] === b2) {
          let l = 3; while (l < maxL && raw[i + l] === b0) l++;
          bestL = l; bestD = 1;
        }
        if (bestL < maxL && bpp > 1 && i >= bpp) {
          const p = i - bpp;
          if (raw[p] === b0 && raw[p + 1] === b1 && raw[p + 2] === b2) {
            let l = 3; while (l < maxL && raw[p + l] === raw[i + l]) l++;
            if (l > bestL) { bestL = l; bestD = bpp; }
          }
        }
        if (bestL < maxL && i >= rowLen) {
          const p = i - rowLen;
          if (raw[p] === b0 && raw[p + 1] === b1 && raw[p + 2] === b2) {
            let l = 3; while (l < maxL && raw[p + l] === raw[i + l]) l++;
            if (l > bestL) { bestL = l; bestD = rowLen; }
          }
        }
        if (bestL < 16) {
          const rh = ((b0 << 8) ^ (b1 << 4) ^ b2) & 4095;
          if (rowStamp[rh] === rStamp) {
            const p = rowHead[rh]!;
            if (p < i && raw[p] === b0 && raw[p + 1] === b1 && raw[p + 2] === b2) {
              let l = 3; while (l < maxL && raw[p + l] === raw[i + l]) l++;
              if (l > bestL) { bestL = l; bestD = i - p; }
            }
          }
          rowStamp[rh] = rStamp;
          rowHead[rh] = i;
        }
        if (bestL < 16) {
          const h = ((b0 << 10) ^ (b1 << 5) ^ b2) & HMASK;
          let cur = gHead1[h]!, steps = 6;
          const minPos = i > W ? i - W : 0;
          while (cur >= minPos && steps-- > 0) {
            if (cur < limit && raw[cur + bestL] === raw[i + bestL] && raw[cur] === b0 && raw[cur + 1] === b1 && raw[cur + 2] === b2) {
              let l = 3; while (l < maxL && raw[cur + l] === raw[i + l]) l++;
              if (l > bestL) { bestL = l; bestD = i - cur; if (bestL >= 24 || bestL === maxL) break; }
            }
            const nx = gPrev1[cur & WMASK]!; if (nx >= cur) break; cur = nx;
          }
        }
      }
      if (bestL >= 3) {
        const lc = LEN_CODE[bestL]!, dc = distCode(bestD);
        const mCost = litCost[lc]! + LEN_EXTRA[bestL]! + distCost[dc]! + DIST_EXTRA[dc]!;
        if (bestL <= 5) {
          let lCost = 0; for (let k = 0; k < bestL; k++) lCost += litCost[raw[i + k]!]!;
          if (lCost <= mCost) { bits += litCost[raw[i]!]!; if (record) litFreq[raw[i]!]!++; i++; continue; }
        }
        bits += mCost;
        if (record) { litFreq[lc]!++; distFreq[dc]!++; }
        i += bestL;
      } else {
        bits += litCost[raw[i]!]!;
        if (record) litFreq[raw[i]!]!++;
        i++;
      }
    }
    return bits;
  };

  for (let y = 0; y < height; y++) {
    const at = y * rowLen;
    let bestT = 0, bestC = Infinity;
    for (let t = 0; t < 5; t++) {
      raw.set(fixed[t]!.subarray(at, at + rowLen), at);
      const c = evalRow(at, rowLen, at, false);
      if (c < bestC) { bestC = c; bestT = t; }
    }
    raw.set(fixed[bestT]!.subarray(at, at + rowLen), at);
    for (let k = 0; k < 286; k++) litFreq[k] = litFreq[k]! * decay + 0.05;
    for (let k = 0; k < 30; k++) distFreq[k] = distFreq[k]! * decay + 0.05;
    evalRow(at, rowLen, at, true);
    let tl = 0, td = 0;
    for (let k = 0; k < 286; k++) tl += litFreq[k]!;
    for (let k = 0; k < 30; k++) td += distFreq[k]!;
    const ltl = Math.log2(tl), ltd = Math.log2(td);
    for (let k = 0; k < 286; k++) litCost[k] = Math.max(1.0, ltl - Math.log2(litFreq[k]!));
    for (let k = 0; k < 30; k++) distCost[k] = Math.max(1.0, ltd - Math.log2(distFreq[k]!));
    let run = 0;
    for (let p = at; p < at + rowLen - 2; p++) {
      if (p > at && raw[p] === raw[p - 1]) run++; else run = 0;
      if (run >= 6) continue;
      const h = ((raw[p]! << 10) ^ (raw[p + 1]! << 5) ^ raw[p + 2]!) & HMASK;
      gPrev1[p & WMASK] = gHead1[h]!;
      gHead1[h] = p;
    }
  }
  return raw;
}

// Hybrid Strip Combiner + Exact Transition-Row Refinement
function combineStrips(candRaws: Uint8Array[], height: number, rowLen: number, stripH: number, refineTransitions: boolean, stripLevel: number): Uint8Array | null {
  const nStrips = Math.ceil(height / stripH);
  const chosen = new Int32Array(nStrips);
  const raw = new Uint8Array(height * rowLen);

  const scoreSlice = (sub: Uint8Array, dict: Uint8Array | null, lvl: number): number => {
    return deflateSync(sub, dict !== null ? { level: lvl, memLevel: 8, dictionary: dict } : { level: lvl, memLevel: 8 }).length;
  };

  let transitions = 0;
  for (let s = 0; s < nStrips; s++) {
    const y0 = s * stripH;
    const y1 = y0 + stripH < height ? y0 + stripH : height;
    const at = y0 * rowLen, len = (y1 - y0) * rowLen;
    const dict = at > 0 ? raw.subarray(at > W ? at - W : 0, at) : null;
    let bestK = 0, bestSz = Infinity;
    for (let k = 0; k < candRaws.length; k++) {
      const sz = scoreSlice(candRaws[k]!.subarray(at, at + len), dict, stripLevel);
      if (sz < bestSz) { bestSz = sz; bestK = k; }
    }
    chosen[s] = bestK;
    if (s > 0 && bestK !== chosen[s - 1]) transitions++;
    raw.set(candRaws[bestK]!.subarray(at, at + len), at);
  }
  if (transitions === 0) return null;
  if (!refineTransitions || nStrips < 2) return raw;

  const tmp = new Uint8Array(stripH * 2 * rowLen);
  for (let s = 0; s < nStrips - 1; s++) {
    const kA = chosen[s]!, kB = chosen[s + 1]!;
    if (kA === kB) continue;
    const yStart = s * stripH;
    const yMid = (s + 1) * stripH;
    const yEnd = (s + 2) * stripH < height ? (s + 2) * stripH : height;
    const at = yStart * rowLen;
    const totRows = yEnd - yStart;
    const dict = at > 0 ? raw.subarray(at > W ? at - W : 0, at) : null;
    const sub = tmp.subarray(0, totRows * rowLen);
    const evalSplit = (splitY: number): number => {
      const nA = (splitY - yStart) * rowLen;
      if (nA > 0) sub.set(candRaws[kA]!.subarray(yStart * rowLen, splitY * rowLen), 0);
      if (yEnd > splitY) sub.set(candRaws[kB]!.subarray(splitY * rowLen, yEnd * rowLen), nA);
      return scoreSlice(sub, dict, 2);
    };
    let bestY = yMid;
    let bestSz = evalSplit(yMid);
    for (let y = yStart + 12; y <= yEnd - 12; y += 12) {
      if (y === yMid) continue;
      const sz = evalSplit(y);
      if (sz < bestSz) { bestSz = sz; bestY = y; }
    }
    const fLo = Math.max(yStart + 3, bestY - 9);
    const fHi = Math.min(yEnd - 3, bestY + 9);
    for (let y = fLo; y <= fHi; y += 3) {
      if (y === bestY) continue;
      const sz = evalSplit(y);
      if (sz < bestSz) { bestSz = sz; bestY = y; }
    }
    for (const dy of [-1, 1]) {
      const y = bestY + dy;
      if (y > yStart && y < yEnd) {
        const sz = evalSplit(y);
        if (sz < bestSz) { bestSz = sz; bestY = y; }
      }
    }
    if (bestY !== yMid) {
      const nA = (bestY - yStart) * rowLen;
      if (nA > 0) raw.set(candRaws[kA]!.subarray(yStart * rowLen, bestY * rowLen), at);
      if (yEnd > bestY) raw.set(candRaws[kB]!.subarray(bestY * rowLen, yEnd * rowLen), at + nA);
    }
  }
  return raw;
}

// ---------------- Pure-JS Zopfli Optimal DEFLATE ----------------
const EARLY_LEN_STOPS = new Uint16Array([6, 10, 18, 34, 66, 130]);
const COARSE_LEN_STOPS = new Uint16Array([8, 11, 15, 23, 35, 59, 99, 163]);

interface OptBlock { tokLL: Uint16Array; tokD: Uint16Array; nTok: number; bStart: number; bEnd: number; bits: number }

let scBlkCap = 0;
let scMOff = new Int32Array(0);
let scRun258 = new Uint16Array(0);
let scDpCost = new Float32Array(0);
let scDpLen = new Uint16Array(0);
let scDpDist = new Uint16Array(0);
let scTmpLL = new Uint16Array(0);
let scTmpD = new Uint16Array(0);

let scPoolCap = 65536;
let scPoolLen = new Uint16Array(scPoolCap);
let scPoolDist = new Uint16Array(scPoolCap);
let scPoolDc = new Uint8Array(scPoolCap);

function ensureBlkScratch(bLen: number): void {
  if (bLen + 1 <= scBlkCap) return;
  let nc = scBlkCap < 65536 ? 65536 : scBlkCap;
  while (nc < bLen + 1) nc *= 2;
  scBlkCap = nc;
  scMOff = new Int32Array(nc);
  scRun258 = new Uint16Array(nc);
  scDpCost = new Float32Array(nc);
  scDpLen = new Uint16Array(nc);
  scDpDist = new Uint16Array(nc);
  scTmpLL = new Uint16Array(nc);
  scTmpD = new Uint16Array(nc);
}

function growPool(need: number): void {
  let nc = scPoolCap;
  while (nc < need) nc *= 2;
  const a = new Uint16Array(nc); a.set(scPoolLen); scPoolLen = a;
  const b = new Uint16Array(nc); b.set(scPoolDist); scPoolDist = b;
  const c = new Uint8Array(nc); c.set(scPoolDc); scPoolDc = c;
  scPoolCap = nc;
}

const gDcBestL = new Uint16Array(30);
const gDcBestD = new Uint16Array(30);
const gStepL = new Uint16Array(32);
const gStepD = new Uint16Array(32);
const gStepDc = new Uint8Array(32);
const gLitCost = new Float32Array(286);
const gDistCost = new Float32Array(30);
const gLenTotCost = new Float32Array(259);
const gDistTotCost = new Float32Array(30);
const gLitFreq = new Int32Array(286);
const gDistFreq = new Int32Array(30);
const gBlendLit = new Float64Array(286);
const gBlendDist = new Float64Array(30);
const gBestLF = new Int32Array(286);
const gBestDF = new Int32Array(30);
const gHuffLitLens = new Uint8Array(286);
const gHuffDistLens = new Uint8Array(30);
const gRawHist = new Int32Array(256);

function optimizeBlock(
  raw: Uint8Array, same: Uint16Array, sameBpp: Uint16Array | null, sameRow: Uint16Array | null,
  bStart: number, bEnd: number, bpp: number, rowLen: number,
  iters: number, fullIters: number, maxChain: number,
  initLF: Int32Array | null, initDF: Int32Array | null, resetHash: boolean
): OptBlock {
  const bLen = bEnd - bStart;
  ensureBlkScratch(bLen);
  if (scPoolCap < bLen * 2 + 64) growPool(bLen * 2 + 64);

  if (resetHash) {
    gHead1.fill(-1); gPrev1.fill(-1);
    gHead2.fill(-1); gPrev2.fill(-1);
    gHead4.fill(-1); gPrev4.fill(-1);
    const warmStart = bStart > W ? bStart - W : 0;
    for (let p = warmStart; p < bStart; p++) insertDualHash(raw, same, sameBpp, bpp, p, raw.length);
  }

  const mOff = scMOff;
  let poolLen = scPoolLen;
  let poolDist = scPoolDist;
  let poolDc = scPoolDc;
  let poolCap = scPoolCap;
  let poolUsed = 0;

  const dcBestL = gDcBestL;
  const dcBestD = gDcBestD;
  const stepL = gStepL;
  const stepD = gStepD;
  const stepDc = gStepDc;
  const bppDc = distCode(bpp);
  const rowDc = rowLen <= W ? distCode(rowLen) : 30;
  const N = raw.length;
  let carryD = 0, carryDc = 0, carryRun = 0;

  for (let i = 0; i < bLen; i++) {
    mOff[i] = poolUsed;
    const pos = bStart + i;
    const maxL = bLen - i < 258 ? bLen - i : 258;
    if (maxL < 3) {
      carryD = 0;
      insertDualHash(raw, same, sameBpp, bpp, pos, N);
      continue;
    }

    const sp = same[pos]!;
    if (pos > 0 && raw[pos - 1] === raw[pos] && sp >= 258 && maxL === 258) {
      carryD = 0;
      if (poolUsed + 1 > poolCap) { growPool(poolUsed + 1); poolLen = scPoolLen; poolDist = scPoolDist; poolDc = scPoolDc; poolCap = scPoolCap; }
      poolLen[poolUsed] = 258; poolDist[poolUsed] = 1; poolDc[poolUsed] = 0; poolUsed++;
      if (sp < 516) insertDualHash(raw, same, sameBpp, bpp, pos, N);
      continue;
    }
    if (bpp > 1 && sameBpp !== null && sameBpp[pos]! >= 258 && maxL === 258) {
      carryD = 0;
      if (poolUsed + 1 > poolCap) { growPool(poolUsed + 1); poolLen = scPoolLen; poolDist = scPoolDist; poolDc = scPoolDc; poolCap = scPoolCap; }
      poolLen[poolUsed] = 258; poolDist[poolUsed] = bpp; poolDc[poolUsed] = bppDc; poolUsed++;
      if (sameBpp[pos]! < 516) insertDualHash(raw, same, sameBpp, bpp, pos, N);
      continue;
    }

    const sr = sameRow !== null && pos >= rowLen ? sameRow[pos]! : 0;
    if (carryD > 0 && maxL === 258 && raw[pos - carryD + 257] === raw[pos + 257]) {
      if (sr >= 258 && rowLen < carryD) { carryD = rowLen; carryDc = rowDc; carryRun = 0; }
      if (poolUsed + 1 > poolCap) { growPool(poolUsed + 1); poolLen = scPoolLen; poolDist = scPoolDist; poolDc = scPoolDc; poolCap = scPoolCap; }
      poolLen[poolUsed] = 258; poolDist[poolUsed] = carryD; poolDc[poolUsed] = carryDc; poolUsed++;
      carryRun++;
      insertDualHash(raw, same, sameBpp, bpp, pos, N);
      continue;
    }
    carryD = 0; carryRun = 0;

    const b0 = raw[pos]!, b1 = raw[pos + 1]!, b2 = raw[pos + 2]!;
    let minDc = 30, maxDc = -1, bestL = 2;

    if (pos > 0 && raw[pos - 1] === b0 && sp >= 3) {
      const l = sp > maxL ? maxL : sp;
      dcBestL[0] = l; dcBestD[0] = 1; minDc = 0; maxDc = 0;
      bestL = l;
    }
    if (bestL < maxL && bpp > 1 && pos >= bpp && sameBpp !== null && sameBpp[pos]! >= 3) {
      const l = sameBpp[pos]! > maxL ? maxL : sameBpp[pos]!;
      if (l > dcBestL[bppDc]!) {
        dcBestL[bppDc] = l; dcBestD[bppDc] = bpp;
        if (bppDc < minDc) minDc = bppDc;
        if (bppDc > maxDc) maxDc = bppDc;
      }
      if (l > bestL) bestL = l;
    }

    let minPos = pos > W ? pos - W : 0;
    let chainLimit = maxChain;
    if (sr >= 3) {
      const l = sr > maxL ? maxL : sr;
      if (l > dcBestL[rowDc]!) {
        dcBestL[rowDc] = l; dcBestD[rowDc] = rowLen;
        if (rowDc < minDc) minDc = rowDc;
        if (rowDc > maxDc) maxDc = rowDc;
      }
      if (l === maxL) {
        minPos = Math.max(minPos, pos - rowLen + 1);
        chainLimit = 8;
      }
    }

    if (bestL < maxL) {
      let chainBest = bestL;
      if (sp >= 3 && sp < maxL) {
        const h2 = Math.imul((b0 << 16) | (sp << 8) | raw[pos + sp]!, 0x1e35a7bd) >>> 16;
        let cur = gHead2[h2]!, steps = chainLimit;
        while (cur >= minPos && steps-- > 0) {
          if (same[cur] === sp && raw[cur] === b0 && raw[cur + chainBest] === raw[pos + chainBest]) {
            let l = sp; while (l < maxL && raw[cur + l] === raw[pos + l]) l++;
            if (l > chainBest) {
              const d = pos - cur; const dc = d <= 512 ? DIST_CODE_SMALL[d]! : DIST_CODE_LARGE[(d - 1) >>> 7]!;
              if (l > dcBestL[dc]!) { dcBestL[dc] = l; dcBestD[dc] = d; if (dc < minDc) minDc = dc; if (dc > maxDc) maxDc = dc; }
              chainBest = l; if (chainBest === maxL) break;
            }
          }
          const nx = gPrev2[cur & WMASK]!; if (nx >= cur) break; cur = nx;
        }
        if (chainBest < sp) {
          const h1 = Math.imul((b0 << 16) | (b1 << 8) | b2, 0x1e35a7bd) >>> 16;
          let cur1 = gHead1[h1]!, s1 = chainLimit < 16 ? chainLimit : 16;
          while (cur1 >= minPos && s1-- > 0) {
            if (raw[cur1 + chainBest] === raw[pos + chainBest] && raw[cur1] === b0 && raw[cur1 + 1] === b1 && raw[cur1 + 2] === b2) {
              let l = 3; while (l < maxL && raw[cur1 + l] === raw[pos + l]) l++;
              if (l > chainBest) {
                const d = pos - cur1; const dc = d <= 512 ? DIST_CODE_SMALL[d]! : DIST_CODE_LARGE[(d - 1) >>> 7]!;
                if (l > dcBestL[dc]!) { dcBestL[dc] = l; dcBestD[dc] = d; if (dc < minDc) minDc = dc; if (dc > maxDc) maxDc = dc; }
                chainBest = l; if (chainBest === maxL) break;
              }
            }
            const nx = gPrev1[cur1 & WMASK]!; if (nx >= cur1) break; cur1 = nx;
          }
        }
      } else if (sp < 3) {
        if (chainBest < 3) {
          const h1 = Math.imul((b0 << 16) | (b1 << 8) | b2, 0x1e35a7bd) >>> 16;
          let cur = gHead1[h1]!, s1 = chainLimit < 16 ? chainLimit : 16;
          while (cur >= minPos && s1-- > 0) {
            if (raw[cur] === b0 && raw[cur + 1] === b1 && raw[cur + 2] === b2) {
              let l = 3; while (l < maxL && raw[cur + l] === raw[pos + l]) l++;
              const d = pos - cur; const dc = d <= 512 ? DIST_CODE_SMALL[d]! : DIST_CODE_LARGE[(d - 1) >>> 7]!;
              if (l > dcBestL[dc]!) { dcBestL[dc] = l; dcBestD[dc] = d; if (dc < minDc) minDc = dc; if (dc > maxDc) maxDc = dc; }
              chainBest = l;
              break;
            }
            const nx = gPrev1[cur & WMASK]!; if (nx >= cur) break; cur = nx;
          }
        }
        if (chainBest < maxL && maxL >= 4) {
          const b3 = raw[pos + 3]!;
          const h4 = Math.imul((b0 << 24) | (b1 << 16) | (b2 << 8) | b3, 0x9e3779b1) >>> 16;
          let cur = gHead4[h4]!, steps = chainLimit;
          const rowCut = sr >= 3 ? pos - rowLen : -1;
          const srLim = sr > maxL ? maxL : sr;
          let endB = raw[pos + chainBest]!;
          let endB1 = raw[pos + chainBest - 1]!;
          while (cur >= minPos && steps-- > 0) {
            if (cur <= rowCut && srLim > chainBest) {
              chainBest = srLim;
              if (chainBest >= maxL) break;
              endB = raw[pos + chainBest]!;
              endB1 = raw[pos + chainBest - 1]!;
            }
            if (raw[cur + chainBest] === endB && raw[cur + chainBest - 1] === endB1 && raw[cur] === b0 && raw[cur + 1] === b1 && raw[cur + 2] === b2 && raw[cur + 3] === b3) {
              let l = 4;
              while (l + 3 < maxL && raw[cur + l] === raw[pos + l] && raw[cur + l + 1] === raw[pos + l + 1] && raw[cur + l + 2] === raw[pos + l + 2] && raw[cur + l + 3] === raw[pos + l + 3]) l += 4;
              while (l < maxL && raw[cur + l] === raw[pos + l]) l++;
              if (l > chainBest) {
                const d = pos - cur; const dc = d <= 512 ? DIST_CODE_SMALL[d]! : DIST_CODE_LARGE[(d - 1) >>> 7]!;
                if (l > dcBestL[dc]!) { dcBestL[dc] = l; dcBestD[dc] = d; if (dc < minDc) minDc = dc; if (dc > maxDc) maxDc = dc; }
                chainBest = l; if (chainBest === maxL) break;
                endB = raw[pos + chainBest]!;
                endB1 = raw[pos + chainBest - 1]!;
              }
            }
            const nx = gPrev4[cur & WMASK]!; if (nx >= cur) break; cur = nx;
          }
        }
      }
      bestL = chainBest;
    }

    if (sr < maxL && bestL < maxL && pos >= rowLen * 2 && rowLen * 2 <= W) {
      const p = pos - rowLen * 2;
      if (raw[p] === b0 && raw[p + 1] === b1 && raw[p + 2] === b2) {
        let l = 3; while (l < maxL && raw[p + l] === raw[pos + l]) l++;
        if (l >= 3) {
          const d = rowLen * 2; const dc = d <= 512 ? DIST_CODE_SMALL[d]! : DIST_CODE_LARGE[(d - 1) >>> 7]!;
          if (l > dcBestL[dc]!) { dcBestL[dc] = l; dcBestD[dc] = d; if (dc < minDc) minDc = dc; if (dc > maxDc) maxDc = dc; }
        }
      }
    }

    if (minDc <= maxDc) {
      let prevL = 2, nSteps = 0, prevExtra = -1;
      for (let dc = minDc; dc <= maxDc; dc++) {
        const l = dcBestL[dc]!;
        if (l > 0) {
          const isMagic = dc === bppDc || DIST_EXTRA[dc] === prevExtra || (dc === rowDc && prevExtra >= 0 && DIST_EXTRA[dc]! - prevExtra <= 3);
          if (l > prevL || (isMagic && l >= prevL)) {
            stepL[nSteps] = l; stepD[nSteps] = dcBestD[dc]!; stepDc[nSteps] = dc;
            nSteps++;
            if (l > prevL) { prevL = l; prevExtra = DIST_EXTRA[dc]!; }
          }
          dcBestL[dc] = 0;
        }
      }
      if (nSteps > 0) {
        if (stepL[nSteps - 1] === 258 && maxL === 258) {
          carryD = stepD[nSteps - 1]!;
          carryDc = stepDc[nSteps - 1]!;
          carryRun = 0;
        }
        if (poolUsed + nSteps > poolCap) { growPool(poolUsed + nSteps); poolLen = scPoolLen; poolDist = scPoolDist; poolDc = scPoolDc; poolCap = scPoolCap; }
        for (let k = 0; k < nSteps; k++) {
          poolLen[poolUsed] = stepL[k]!;
          poolDist[poolUsed] = stepD[k]!;
          poolDc[poolUsed] = stepDc[k]!;
          poolUsed++;
        }
      }
    }
    insertDualHash(raw, same, sameBpp, bpp, pos, N);
  }
  mOff[bLen] = poolUsed;

  const pLen = poolLen;
  const pDist = poolDist;
  const pDc = poolDc;
  const run258 = scRun258;
  run258.fill(0, 0, bLen);
  for (let i = bLen - 1; i >= 0; i--) {
    const ms = mOff[i]!, me = mOff[i + 1]!;
    if (me - ms === 1 && pLen[ms] === 258) {
      const d = pDist[ms]!;
      if (i + 1 < bLen && run258[i + 1]! > 0 && pDist[mOff[i + 1]!] === d) {
        const v = run258[i + 1]! + 1;
        run258[i] = v < 65535 ? v : 65535;
      } else {
        run258[i] = 1;
      }
    }
  }

  const dpCost = scDpCost;
  const dpLen = scDpLen;
  const dpDist = scDpDist;
  const litCost = gLitCost;
  const distCost = gDistCost;
  const lenTotCost = gLenTotCost;
  const distTotCost = gDistTotCost;
  const litFreq = gLitFreq;
  const distFreq = gDistFreq;
  const blendLit = gBlendLit;
  const blendDist = gBlendDist;
  const bestLF = gBestLF;
  const bestDF = gBestDF;
  const huffLitLens = gHuffLitLens;
  const huffDistLens = gHuffDistLens;

  if (bpp === 1 && initLF !== null && initDF !== null) {
    let tl0 = 0, td0 = 0;
    for (let k = 0; k < 286; k++) { blendLit[k] = initLF[k]!; tl0 += initLF[k]!; }
    for (let k = 0; k < 30; k++) { blendDist[k] = initDF[k]!; td0 += initDF[k]!; }
    const ltl0 = Math.log2(Math.max(1, tl0)), ltd0 = Math.log2(Math.max(1, td0));
    for (let k = 0; k < 286; k++) litCost[k] = blendLit[k]! > 0 ? Math.max(1.0, ltl0 - Math.log2(blendLit[k]!)) : Math.max(1.0, ltl0);
    for (let k = 0; k < 30; k++) distCost[k] = blendDist[k]! > 0 ? Math.max(1.0, ltd0 - Math.log2(blendDist[k]!)) : Math.max(1.0, ltd0);
  } else {
    gRawHist.fill(0);
    for (let i = 0; i < bLen; i++) gRawHist[raw[bStart + i]!]!++;
    let rawH = 0;
    for (let k = 0; k < 256; k++) {
      const c = gRawHist[k]!;
      if (c > 0) rawH -= (c / bLen) * Math.log2(c / bLen);
    }
    if (rawH < 6.2) {
      const lB = Math.log2(bLen + 256);
      for (let k = 0; k < 256; k++) litCost[k] = Math.max(1.0, lB - Math.log2(gRawHist[k]! + 0.5));
      for (let k = 256; k < 286; k++) litCost[k] = 8.0;
      for (let k = 0; k < 30; k++) distCost[k] = 5.0;
    } else {
      for (let k = 0; k < 286; k++) litCost[k] = FIXED_LIT_LENS[k]!;
      for (let k = 0; k < 30; k++) distCost[k] = 5.0;
    }
  }

  let bestBits = Infinity;
  let bestLL = new Uint16Array(0);
  let bestD = new Uint16Array(0);
  let bestN = 0;
  let lastBits = Infinity;
  const tmpLL = scTmpLL;
  const tmpD = scTmpD;

  let rzW = 1, rzZ = 2;

  for (let it = 0; it < iters; it++) {
    const fullSub = it >= iters - fullIters;
    const earlyIt = it < iters - 2;
    const denseLim = fullSub ? (bpp === 1 ? 48 : bpp === 2 ? 36 : 24) : (earlyIt ? 4 : 6);
    const coarseStops = earlyIt ? EARLY_LEN_STOPS : COARSE_LEN_STOPS;
    for (let l = 3; l <= 258; l++) lenTotCost[l] = litCost[LEN_CODE[l]!]! + LEN_EXTRA[l]!;
    for (let dc = 0; dc < 30; dc++) distTotCost[dc] = distCost[dc]! + DIST_EXTRA[dc]!;

    dpCost.fill(1e30, 0, bLen + 1);
    dpCost[0] = 0;
    let maxReached = 0;

    for (let i = 0; i < bLen; i++) {
      const c0 = dpCost[i]!;
      if (c0 >= 1e29) continue;

      const r258 = run258[i]!;
      if (r258 > 0) {
        const ms = mOff[i]!;
        const d = pDist[ms]!;
        const myDCost = distTotCost[pDc[ms]!]!;
        const dCost = c0 + myDCost;
        if (r258 >= 259) {
          const stepCost = lenTotCost[258]! + myDCost;
          if (i === maxReached && r258 >= 516 && i + 258 <= bLen) {
            let cur = i, curC = c0;
            while (cur + 258 <= bLen && run258[cur]! >= 516 && pDist[mOff[cur]!] === d) {
              curC += stepCost;
              const nxt = cur + 258;
              dpCost[nxt] = curC; dpLen[nxt] = 258; dpDist[nxt] = d;
              cur = nxt;
            }
            maxReached = cur;
            i = cur - 1;
            continue;
          }
          const nxt = i + 258;
          const mc = c0 + stepCost;
          if (mc < dpCost[nxt]!) {
            dpCost[nxt] = mc; dpLen[nxt] = 258; dpDist[nxt] = d;
          }
          if (nxt > maxReached) maxReached = nxt;
          continue;
        }
        // 1 <= r258 <= 258: only l >= r258 (and literal + l=258) can reach past run end
        const lc = c0 + litCost[raw[bStart + i]!]!;
        if (lc < dpCost[i + 1]!) {
          dpCost[i + 1] = lc; dpLen[i + 1] = 1; dpDist[i + 1] = 0;
        }
        if (!fullSub) {
          if (r258 >= 3 && r258 < 258) {
            const mcR = dCost + lenTotCost[r258]!;
            const nxtR = i + r258;
            if (mcR < dpCost[nxtR]!) { dpCost[nxtR] = mcR; dpLen[nxtR] = r258; dpDist[nxtR] = d; }
          }
        } else {
          const startL = r258 > 3 ? r258 : 3;
          const dEnd = denseLim < 258 ? denseLim : 258;
          for (let l = startL; l <= dEnd; l++) {
            const mc = dCost + lenTotCost[l]!;
            const nxt = i + l;
            if (mc < dpCost[nxt]!) { dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = d; }
          }
          const s1 = startL > dEnd + 1 ? startL : dEnd + 2;
          for (let l = s1; l < 68; l += 2) {
            const mc = dCost + lenTotCost[l]!;
            const nxt = i + l;
            if (mc < dpCost[nxt]!) { dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = d; }
          }
          const s2 = startL > 72 ? startL : 72;
          for (let l = s2; l < 132; l += 4) {
            const mc = dCost + lenTotCost[l]!;
            const nxt = i + l;
            if (mc < dpCost[nxt]!) { dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = d; }
          }
          const s3 = startL > 140 ? startL : 140;
          for (let l = s3; l < 258; l += 8) {
            const mc = dCost + lenTotCost[l]!;
            const nxt = i + l;
            if (mc < dpCost[nxt]!) { dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = d; }
          }
        }
        const mc258 = dCost + lenTotCost[258]!;
        const nxt258 = i + 258;
        if (mc258 < dpCost[nxt258]!) { dpCost[nxt258] = mc258; dpLen[nxt258] = 258; dpDist[nxt258] = d; }
        if (nxt258 > maxReached) maxReached = nxt258;
        continue;
      }

      const lc = c0 + litCost[raw[bStart + i]!]!;
      if (lc < dpCost[i + 1]!) {
        dpCost[i + 1] = lc; dpLen[i + 1] = 1; dpDist[i + 1] = 0;
        if (i + 1 > maxReached) maxReached = i + 1;
      }

      const mStart = mOff[i]!, mEnd = mOff[i + 1]!;
      let prevL = 2;
      let prevDCost = 1e30;
      for (let m = mStart; m < mEnd; m++) {
        const sLen = pLen[m]!, sDist = pDist[m]!;
        const myDCost = distTotCost[pDc[m]!]!;
        const startL = myDCost < prevDCost ? 3 : prevL + 1;
        const dCost = c0 + myDCost;
        if (sLen <= denseLim) {
          for (let l = startL; l <= sLen; l++) {
            const mc = dCost + lenTotCost[l]!;
            const nxt = i + l;
            if (mc < dpCost[nxt]!) {
              dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = sDist;
            }
          }
        } else {
          for (let l = startL; l <= denseLim; l++) {
            const mc = dCost + lenTotCost[l]!;
            const nxt = i + l;
            if (mc < dpCost[nxt]!) {
              dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = sDist;
            }
          }
          if (fullSub) {
            const s1 = startL > denseLim + 2 ? startL : denseLim + 2;
            const e1 = sLen < 68 ? sLen : 68;
            for (let l = s1; l < e1; l += 2) {
              const mc = dCost + lenTotCost[l]!;
              const nxt = i + l;
              if (mc < dpCost[nxt]!) {
                dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = sDist;
              }
            }
            const s2 = startL > 72 ? startL : 72;
            const e2 = sLen < 132 ? sLen : 132;
            for (let l = s2; l < e2; l += 4) {
              const mc = dCost + lenTotCost[l]!;
              const nxt = i + l;
              if (mc < dpCost[nxt]!) {
                dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = sDist;
              }
            }
            const s3 = startL > 140 ? startL : 140;
            for (let l = s3; l < sLen; l += 8) {
              const mc = dCost + lenTotCost[l]!;
              const nxt = i + l;
              if (mc < dpCost[nxt]!) {
                dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = sDist;
              }
            }
          } else {
            for (let si = 0; si < coarseStops.length; si++) {
              const l = coarseStops[si]!;
              if (l < startL) continue;
              if (l >= sLen) break;
              const mc = dCost + lenTotCost[l]!;
              const nxt = i + l;
              if (mc < dpCost[nxt]!) {
                dpCost[nxt] = mc; dpLen[nxt] = l; dpDist[nxt] = sDist;
              }
            }
          }
          const mc = dCost + lenTotCost[sLen]!;
          const nxt = i + sLen;
          if (mc < dpCost[nxt]!) {
            dpCost[nxt] = mc; dpLen[nxt] = sLen; dpDist[nxt] = sDist;
          }
        }
        if (i + sLen > maxReached) maxReached = i + sLen;
        if (sLen > prevL) prevL = sLen;
        if (myDCost < prevDCost) prevDCost = myDCost;
      }
    }

    let cnt = 0;
    for (let i = bLen; i > 0; ) {
      const l = dpLen[i]!, d = dpDist[i]!;
      if (d === 0) { tmpLL[cnt] = raw[bStart + i - 1]!; tmpD[cnt] = 0; i--; }
      else { tmpLL[cnt] = l; tmpD[cnt] = d; i -= l; }
      cnt++;
    }
    litFreq.fill(0); distFreq.fill(0);
    let extraSum = 0;
    for (let a = 0, b = cnt - 1; a < b; a++, b--) {
      const tl = tmpLL[a]!; tmpLL[a] = tmpLL[b]!; tmpLL[b] = tl;
      const td = tmpD[a]!; tmpD[a] = tmpD[b]!; tmpD[b] = td;
    }
    for (let k = 0; k < cnt; k++) {
      const d = tmpD[k]!;
      if (d === 0) litFreq[tmpLL[k]!]!++;
      else {
        const l = tmpLL[k]!, dc = distCode(d);
        litFreq[LEN_CODE[l]!]!++; distFreq[dc]!++;
        extraSum += LEN_EXTRA[l]! + DIST_EXTRA[dc]!;
      }
    }
    litFreq[256] = 1;

    const { bits } = calcBlockCostFromFreqs(litFreq, distFreq, extraSum, bLen);
    if (bits < bestBits) {
      bestBits = bits; bestN = cnt;
      bestLL = tmpLL.slice(0, cnt);
      bestD = tmpD.slice(0, cnt);
      bestLF.set(litFreq); bestDF.set(distFreq);
    }
    if (it === iters - 1) break;

    if (it === 0 || bits < lastBits * 0.999) {
      for (let k = 0; k < 286; k++) blendLit[k] = litFreq[k]!;
      for (let k = 0; k < 30; k++) blendDist[k] = distFreq[k]!;
    } else if (bits >= lastBits && it >= 2 && it < iters - fullIters) {
      for (let k = 0; k < 286; k++) blendLit[k] = bestLF[k]!;
      for (let k = 0; k < 30; k++) blendDist[k] = bestDF[k]!;
      for (let k = 0; k < 286; k++) {
        rzZ = (36969 * (rzZ & 65535) + (rzZ >>> 16)) >>> 0;
        rzW = (18000 * (rzW & 65535) + (rzW >>> 16)) >>> 0;
        const r1 = (((rzZ << 16) + rzW) >>> 0);
        if ((r1 >>> 4) % 3 === 0) {
          rzZ = (36969 * (rzZ & 65535) + (rzZ >>> 16)) >>> 0;
          rzW = (18000 * (rzW & 65535) + (rzW >>> 16)) >>> 0;
          blendLit[k] = blendLit[((((rzZ << 16) + rzW) >>> 0)) % 286]!;
        }
      }
      for (let k = 0; k < 30; k++) {
        rzZ = (36969 * (rzZ & 65535) + (rzZ >>> 16)) >>> 0;
        rzW = (18000 * (rzW & 65535) + (rzW >>> 16)) >>> 0;
        const r1 = (((rzZ << 16) + rzW) >>> 0);
        if ((r1 >>> 4) % 3 === 0) {
          rzZ = (36969 * (rzZ & 65535) + (rzZ >>> 16)) >>> 0;
          rzW = (18000 * (rzW & 65535) + (rzW >>> 16)) >>> 0;
          blendDist[k] = blendDist[((((rzZ << 16) + rzW) >>> 0)) % 30]!;
        }
      }
      blendLit[256] = 1;
    } else {
      for (let k = 0; k < 286; k++) blendLit[k] = 0.5 * blendLit[k]! + 0.5 * litFreq[k]!;
      for (let k = 0; k < 30; k++) blendDist[k] = 0.5 * blendDist[k]! + 0.5 * distFreq[k]!;
    }
    lastBits = bits;

    let totL = 0, totD = 0;
    for (let k = 0; k < 286; k++) totL += blendLit[k]!;
    for (let k = 0; k < 30; k++) totD += blendDist[k]!;
    const logTotL = Math.log2(Math.max(1, totL));
    const logTotD = Math.log2(Math.max(1, totD));

    if (it < iters - 2) {
      for (let k = 0; k < 286; k++) litCost[k] = blendLit[k]! > 0 ? Math.max(1.0, logTotL - Math.log2(blendLit[k]!)) : Math.max(1.0, logTotL);
      for (let k = 0; k < 30; k++) distCost[k] = blendDist[k]! > 0 ? Math.max(1.0, logTotD - Math.log2(blendDist[k]!)) : Math.max(1.0, logTotD);
    } else {
      buildCodeLengths(bestLF, 286, 15, huffLitLens);
      buildCodeLengths(bestDF, 30, 15, huffDistLens);
      const wH = 0.85;
      for (let k = 0; k < 286; k++) {
        const sh = bestLF[k]! > 0 ? Math.max(1.0, logTotL - Math.log2(bestLF[k]!)) : Math.max(1.0, logTotL);
        const hl = huffLitLens[k]! > 0 ? huffLitLens[k]! : Math.min(15, Math.ceil(Math.max(1.0, logTotL)));
        litCost[k] = wH * hl + (1 - wH) * sh;
      }
      for (let k = 0; k < 30; k++) {
        const sh = bestDF[k]! > 0 ? Math.max(1.0, logTotD - Math.log2(bestDF[k]!)) : Math.max(1.0, logTotD);
        const hl = huffDistLens[k]! > 0 ? huffDistLens[k]! : Math.min(15, Math.ceil(Math.max(1.0, logTotD)));
        distCost[k] = wH * hl + (1 - wH) * sh;
      }
    }
  }
  return { tokLL: bestLL, tokD: bestD, nTok: bestN, bStart, bEnd, bits: bestBits };
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(cap = 65536) { this.buf = new Uint8Array(cap); }
  ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nc = this.buf.length * 2;
    while (nc < this.pos + extra) nc *= 2;
    const nb = new Uint8Array(nc);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  writeBits(val: number, nBits: number): void {
    this.bitBuf |= (val << this.bitCnt);
    this.bitCnt += nBits;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.buf.length) this.ensure(1024);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      if (this.pos >= this.buf.length) this.ensure(16);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  writeByte(b: number): void {
    if (this.pos >= this.buf.length) this.ensure(1024);
    this.buf[this.pos++] = b;
  }
}

function writeBlock(bw: BitWriter, raw: Uint8Array, block: OptBlock, isFinal: boolean): void {
  const { tokLL, tokD, nTok, bStart, bEnd } = block;
  const rawLen = bEnd - bStart;
  const lf = new Int32Array(286), df = new Int32Array(30);
  let extraSum = 0;
  for (let k = 0; k < nTok; k++) {
    const d = tokD[k]!;
    if (d === 0) lf[tokLL[k]!]!++;
    else {
      const l = tokLL[k]!, dc = distCode(d);
      lf[LEN_CODE[l]!]!++; df[dc]!++;
      extraSum += LEN_EXTRA[l]! + DIST_EXTRA[dc]!;
    }
  }
  lf[256] = 1;
  const { mode } = calcBlockCostFromFreqs(lf, df, extraSum, rawLen);
  if (mode === 0) {
    let off = bStart, rem = rawLen;
    do {
      const take = rem > 65535 ? 65535 : rem; rem -= take;
      bw.writeBits(isFinal && rem === 0 ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.alignByte();
      bw.writeByte(take & 0xff); bw.writeByte((take >>> 8) & 0xff);
      bw.writeByte((~take) & 0xff); bw.writeByte((~take >>> 8) & 0xff);
      bw.ensure(take);
      bw.buf.set(raw.subarray(off, off + take), bw.pos);
      bw.pos += take; off += take;
    } while (rem > 0);
    return;
  }
  bw.writeBits(isFinal ? 1 : 0, 1);
  const litCodes = new Uint16Array(288), distCodes = new Uint16Array(30);
  let litLens: Uint8Array, distLens: Uint8Array;
  if (mode === 1) {
    bw.writeBits(1, 2);
    litLens = FIXED_LIT_LENS; distLens = FIXED_DIST_LENS;
    buildCanonicalCodes(litLens, 288, litCodes);
    buildCanonicalCodes(distLens, 30, distCodes);
  } else {
    bw.writeBits(2, 2);
    litLens = new Uint8Array(286); distLens = new Uint8Array(30);
    if (mode === 3) {
      optimizeCountsForRle(lf, 286, optLitFreq); optimizeCountsForRle(df, 30, optDistFreq);
      buildCodeLengths(optLitFreq, 286, 15, litLens); buildCodeLengths(optDistFreq, 30, 15, distLens);
    } else {
      buildCodeLengths(lf, 286, 15, litLens); buildCodeLengths(df, 30, 15, distLens);
    }
    const hdr = bestTreeHeaderBits(litLens, distLens);
    const rle = encodeTreeRle(litLens, hdr.hlit, distLens, hdr.hdist, hdr.u16, hdr.u17);
    const clCodes = new Uint16Array(19);
    buildCanonicalCodes(clLens, 19, clCodes);
    bw.writeBits(hdr.hlit - 257, 5);
    bw.writeBits(hdr.hdist - 1, 5);
    bw.writeBits(rle.hclen - 4, 4);
    for (let i = 0; i < rle.hclen; i++) bw.writeBits(clLens[CL_ORDER[i]!]!, 3);
    for (let i = 0; i < rle.out; i++) {
      const s = rleBufSym[i]!;
      bw.writeBits(clCodes[s]!, clLens[s]!);
      if (s === 16) bw.writeBits(rleBufExt[i]!, 2);
      else if (s === 17) bw.writeBits(rleBufExt[i]!, 3);
      else if (s === 18) bw.writeBits(rleBufExt[i]!, 7);
    }
    buildCanonicalCodes(litLens, 286, litCodes);
    buildCanonicalCodes(distLens, 30, distCodes);
  }
  for (let k = 0; k < nTok; k++) {
    const d = tokD[k]!;
    if (d === 0) {
      const s = tokLL[k]!;
      bw.writeBits(litCodes[s]!, litLens[s]!);
    } else {
      const l = tokLL[k]!, lc = LEN_CODE[l]!;
      bw.writeBits(litCodes[lc]!, litLens[lc]!);
      const leb = LEN_EXTRA[l]!;
      if (leb > 0) bw.writeBits(LEN_EXTRA_VAL[l]!, leb);
      const dc = distCode(d);
      bw.writeBits(distCodes[dc]!, distLens[dc]!);
      const deb = DIST_EXTRA[dc]!;
      if (deb > 0) bw.writeBits(d - DIST_BASE[dc]!, deb);
    }
  }
  bw.writeBits(litCodes[256]!, litLens[256]!);
}

function zopfliZlib(raw: Uint8Array, bpp: number, rowLen: number, iters: number, fullIters: number, maxChain: number, maxBlocks: number): Uint8Array {
  const N = raw.length;
  const same = buildSame(raw);
  const sameBpp = bpp > 1 ? buildSameStride(raw, bpp, 0) : null;
  const sameRow = rowLen <= W ? buildSameStride(raw, rowLen, 1) : null;

  const lazy = lazyLZ77(raw, same, sameRow, bpp, rowLen);
  const tokSplits = splitTokens(lazy.tokLL, lazy.tokD, lazy.nTok, maxBlocks);

  const blocks: OptBlock[] = [];
  const initLF = new Int32Array(286);
  const initDF = new Int32Array(30);
  for (let b = 0; b < tokSplits.length - 1; b++) {
    const tL = tokSplits[b]!, tR = tokSplits[b + 1]!;
    const bStart = b === 0 ? 0 : lazy.tokPos[tL]!;
    const bEnd = b === tokSplits.length - 2 ? N : lazy.tokPos[tR]!;
    if (bpp === 1) {
      initLF.fill(0); initDF.fill(0);
      for (let k = tL; k < tR; k++) {
        const d = lazy.tokD[k]!;
        if (d === 0) initLF[lazy.tokLL[k]!]!++;
        else { initLF[LEN_CODE[lazy.tokLL[k]!]!]!++; initDF[distCode(d)]!++; }
      }
      initLF[256] = 1;
      blocks.push(optimizeBlock(raw, same, sameBpp, sameRow, bStart, bEnd, bpp, rowLen, iters, fullIters, maxChain, initLF, initDF, b === 0));
    } else {
      blocks.push(optimizeBlock(raw, same, sameBpp, sameRow, bStart, bEnd, bpp, rowLen, iters, fullIters, maxChain, null, null, b === 0));
    }
  }

  // Global optimal re-split on the optimal token stream (slides boundaries cleanly without slow re-matching)
  let origBits = 0, totalTok = 0;
  for (const b of blocks) { origBits += b.bits; totalTok += b.nTok; }
  const allLL = new Uint16Array(totalTok);
  const allD = new Uint16Array(totalTok);
  let off = 0;
  for (const b of blocks) { allLL.set(b.tokLL, off); allD.set(b.tokD, off); off += b.nTok; }
  const newSplits = splitTokens(allLL, allD, totalTok, maxBlocks + 8);
  let resplitBits = 0;
  for (let s = 0; s < newSplits.length - 1; s++) {
    resplitBits += calcTokenRangeBits(allLL, allD, newSplits[s]!, newSplits[s + 1]!);
  }

  let finalBlocks: OptBlock[];
  if (resplitBits < origBits) {
    finalBlocks = [];
    let bytePos = 0;
    for (let s = 0; s < newSplits.length - 1; s++) {
      const a = newSplits[s]!, b = newSplits[s + 1]!;
      const bStart = bytePos;
      for (let k = a; k < b; k++) bytePos += allD[k] === 0 ? 1 : allLL[k]!;
      finalBlocks.push({ tokLL: allLL.subarray(a, b), tokD: allD.subarray(a, b), nTok: b - a, bStart, bEnd: bytePos, bits: 0 });
    }
  } else {
    finalBlocks = blocks;
  }

  // Merge adjacent blocks if cheaper
  let changed = true;
  while (changed && finalBlocks.length > 1) {
    changed = false;
    const next: OptBlock[] = [];
    for (let i = 0; i < finalBlocks.length; ) {
      if (i + 1 < finalBlocks.length) {
        const a = finalBlocks[i]!, b = finalBlocks[i + 1]!;
        const combN = a.nTok + b.nTok;
        const combLL = new Uint16Array(combN); combLL.set(a.tokLL, 0); combLL.set(b.tokLL, a.nTok);
        const combD = new Uint16Array(combN); combD.set(a.tokD, 0); combD.set(b.tokD, a.nTok);
        const cA = calcTokenRangeBits(a.tokLL, a.tokD, 0, a.nTok);
        const cB = calcTokenRangeBits(b.tokLL, b.tokD, 0, b.nTok);
        const cAB = calcTokenRangeBits(combLL, combD, 0, combN);
        if (cAB <= cA + cB) {
          next.push({ tokLL: combLL, tokD: combD, nTok: combN, bStart: a.bStart, bEnd: b.bEnd, bits: cAB });
          i += 2; changed = true; continue;
        }
      }
      next.push(finalBlocks[i++]!);
    }
    finalBlocks = next;
  }

  const bw = new BitWriter(Math.max(4096, N >>> 2));
  bw.writeByte(0x78);
  bw.writeByte(0xda);
  for (let b = 0; b < finalBlocks.length; b++) {
    writeBlock(bw, raw, finalBlocks[b]!, b === finalBlocks.length - 1);
  }
  bw.alignByte();
  const adl = adler32(raw);
  bw.writeByte((adl >>> 24) & 0xff);
  bw.writeByte((adl >>> 16) & 0xff);
  bw.writeByte((adl >>> 8) & 0xff);
  bw.writeByte(adl & 0xff);
  return bw.buf.subarray(0, bw.pos);
}

// ---------------- Colour-Type Analysis & Palette Forms ----------------
interface Colour { key: number; r: number; g: number; b: number; a: number; count: number }
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  chunkOverhead: number;
  mode: 'paletteFreq' | 'paletteLum' | 'channels';
}

function analyseImage(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true, many = false;
  const counts = new Map<number, number>();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d]!, g = rgba[d + 1]!, b = rgba[d + 2]!, a = rgba[d + 3]!;
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({ key, r: key >>> 24, g: (key >>> 16) & 255, b: (key >>> 8) & 255, a: key & 255, count });
    }
  }
  return { opaque, grey, colours };
}

function findTransparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3]!;
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d]! : (rgba[d]! << 16) | (rgba[d + 1]! << 8) | rgba[d + 2]!;
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d]! : (rgba[d]! << 16) | (rgba[d + 1]! << 8) | rgba[d + 2]!;
    if (v === key) return -1;
  }
  return key;
}

function buildPaletteForm(rgba: Uint8Array, entries: Colour[], mode: 'paletteFreq' | 'paletteLum'): Form {
  const idxMap = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  let transCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const c = entries[i]!;
    idxMap.set(c.key, i);
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a < 255) transCount = i + 1;
  }
  let trns: Uint8Array | null = null;
  if (transCount > 0) {
    trns = new Uint8Array(transCount);
    for (let i = 0; i < transCount; i++) trns[i] = entries[i]!.a;
  }
  const n = rgba.length >>> 2;
  const samples = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (((rgba[d]! << 24) | (rgba[d + 1]! << 16) | (rgba[d + 2]! << 8) | rgba[d + 3]!) >>> 0);
    samples[i] = idxMap.get(key)!;
  }
  const chunkOverhead = (12 + plte.length) + (trns !== null ? 12 + trns.length : 0);
  return { colourType: 3, bpp: 1, samples, plte, trns, chunkOverhead, mode };
}

function buildForms(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyseImage(rgba);
  const forms: Form[] = [];
  if (colours !== null && (!grey || colours.length <= 48)) {
    // Frequency-descending keeps the dominant background at index 0 (merging seamlessly with Filter-0's 0x00 row byte!)
    const byFreq = [...colours].sort((x, y) => {
      const tx = x.a < 255 ? 0 : 1, ty = y.a < 255 ? 0 : 1;
      if (tx !== ty) return tx - ty;
      if (tx === 0 && x.a !== y.a) return x.a - y.a;
      return y.count - x.count || x.key - y.key;
    });
    forms.push(buildPaletteForm(rgba, byFreq, 'paletteFreq'));
    if (!grey) {
      const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
      const byLum = [...colours].sort((x, y) => {
        const tx = x.a < 255 ? 0 : 1, ty = y.a < 255 ? 0 : 1;
        if (tx !== ty) return tx - ty;
        if (tx === 0 && x.a !== y.a) return x.a - y.a;
        return lum(x) - lum(y) || x.key - y.key;
      });
      forms.push(buildPaletteForm(rgba, byLum, 'paletteLum'));
      return forms;
    }
  }
  const tkey = opaque ? -1 : findTransparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || tkey >= 0 ? 0 : 4;
    if (tkey >= 0) trns = Uint8Array.of(0, tkey);
  } else {
    ct = opaque || tkey >= 0 ? 2 : 6;
    if (tkey >= 0) trns = Uint8Array.of(0, tkey >>> 16, 0, (tkey >>> 8) & 0xff, 0, tkey & 0xff);
  }
  const bpp = CHANNELS[ct]!;
  let samples: Uint8Array;
  if (ct === 6) {
    samples = rgba;
  } else {
    const n = rgba.length >>> 2;
    samples = new Uint8Array(n * bpp);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += bpp) {
      if (ct === 0) samples[s] = rgba[d]!;
      else if (ct === 4) { samples[s] = rgba[d]!; samples[s + 1] = rgba[d + 3]!; }
      else { samples[s] = rgba[d]!; samples[s + 1] = rgba[d + 1]!; samples[s + 2] = rgba[d + 2]!; }
    }
  }
  const chunkOverhead = trns !== null ? 12 + trns.length : 0;
  forms.push({ colourType: ct, bpp, samples, plte: null, trns, chunkOverhead, mode: 'channels' });
  return forms;
}

// ---------------- Per-Instance Compression Pipeline ----------------
interface Candidate {
  form: Form;
  raw: Uint8Array;
  screenBytes: number;
  z9Bytes: number;
  isFilter0: boolean;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = buildForms(rgba);
  const candidates: Candidate[] = [];

  let bestBytes = Infinity;
  let bestForm: Form | null = null;
  let bestIdat: Uint8Array | null = null;

  const tryIdat = (form: Form, idat: Uint8Array): void => {
    const tot = idat.length + form.chunkOverhead;
    if (tot < bestBytes) {
      bestBytes = tot;
      bestForm = form;
      bestIdat = new Uint8Array(idat.buffer, idat.byteOffset, idat.length);
    }
  };

  for (const form of forms) {
    const rowLen = width * form.bpp + 1;
    const add = (raw: Uint8Array, isFilter0 = false): Uint8Array => {
      const z3d = deflateSync(raw, { level: 2, memLevel: 8 });
      tryIdat(form, z3d);
      const sBytes = z3d.length + form.chunkOverhead;
      candidates.push({ form, raw, screenBytes: sBytes, z9Bytes: Infinity, isFilter0 });
      return raw;
    };

    if (form.mode === 'paletteFreq') {
      add(fixedFilter(form.samples, width, height, 1, 0), true);
      add(fixedFilter(form.samples, width, height, 1, 2));
      continue;
    }

    const r0 = add(fixedFilter(form.samples, width, height, form.bpp, 0), true);
    const r1 = fixedFilter(form.samples, width, height, form.bpp, 1);
    const r2 = add(fixedFilter(form.samples, width, height, form.bpp, 2));
    const r3 = fixedFilter(form.samples, width, height, form.bpp, 3);
    const r4 = add(fixedFilter(form.samples, width, height, form.bpp, 4));
    const fixed = [r0, r1, r2, r3, r4];
    const rlog = adaptiveFilter(fixed, width, height, form.bpp, 'log05');
    const rh72 = add(huffStripFilter(fixed, width, height, form.bpp, rlog, 72, 1));
    const rpr = add(adaptiveFilter(fixed, width, height, form.bpp, 'pairs'));
    const rlz = add(localLzFilter(fixed, width, height, form.bpp, 0.90));

    const pool = [r0, r2, r4, rh72, rpr, rlz];
    const baseSlice = candidates.slice(candidates.length - pool.length);
    const order = pool.map((_, k) => k).sort((a, b) => baseSlice[a]!.screenBytes - baseSlice[b]!.screenBytes || a - b);
    const picked = new Set<number>();
    for (let i = 0; i < order.length && picked.size < 3; i++) picked.add(order[i]!);
    picked.add(0);
    picked.add(1);
    const stripPool: Uint8Array[] = [];
    for (let k = 0; k < pool.length; k++) if (picked.has(k)) stripPool.push(pool[k]!);
    const minBase = baseSlice[order[0]!]!.screenBytes;
    const stripLevel = minBase < r0.length * 0.06 ? 4 : 3;
    const combined = minBase < r0.length * 0.14 ? combineStrips(stripPool, height, rowLen, 36, true, stripLevel) : null;
    if (combined !== null) add(combined);
  }

  // Re-rank top 3 candidates (+ Filter 0 if close) at zlib level 6
  candidates.sort((a, b) => a.screenBytes - b.screenBytes);
  const rerank: Candidate[] = [];
  const seen = new Set<Candidate>();
  const bestScreen = candidates[0]!.screenBytes;
  for (let i = 0; i < candidates.length && rerank.length < 3; i++) {
    const c = candidates[i]!;
    if (i > 0 && c.screenBytes > bestScreen * 1.04) break;
    rerank.push(c);
    seen.add(c);
  }
  for (const c of candidates) {
    if (c.isFilter0 && !seen.has(c) && c.screenBytes <= bestScreen * 1.12) {
      rerank.push(c);
      seen.add(c);
    }
  }

  for (const c of rerank) {
    const rLvl = c.form.bpp === 1 && c.screenBytes < c.raw.length * 0.06 ? 8 : (c.screenBytes > c.raw.length * 0.06 ? 5 : 6);
    const zrd = deflateSync(c.raw, { level: rLvl, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    tryIdat(c.form, zrd);
    c.z9Bytes = zrd.length + c.form.chunkOverhead;
  }

  // Pick #1 candidate; run pure-JS Zopfli optimal DEFLATE
  rerank.sort((a, b) => a.z9Bytes - b.z9Bytes || a.screenBytes - b.screenBytes);
  const winner = rerank[0]!;

  const bpp = winner.form.bpp;
  const iters = bpp === 1 ? 6 : bpp === 2 ? 5 : 4;
  const fullIters = 1;
  const maxChain = bpp === 1 ? 180 : bpp === 2 ? 150 : bpp === 3 ? 128 : 112;
  const zop = zopfliZlib(winner.raw, bpp, width * bpp + 1, iters, fullIters, maxChain, 22);
  tryIdat(winner.form, zop);

  return writePng(width, height, bestForm!.colourType, bestForm!.plte, bestForm!.trns, bestIdat!);
}

// ---------------- Entry Point ----------------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(INPUT_DIR).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
for (const id of ids) {
  const inputPath = join(INPUT_DIR, id, 'image.png');
  const bytes = new Uint8Array(readFileSync(inputPath));
  const { width, height, rgba } = decodePng(bytes);
  const outPng = encodeImage(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), outPng);
}

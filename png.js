// png.js — a lossless PNG re-encoder built for the make.fun "Squeeze
// screenshots into the smallest PNG" bounty.
//
// What it does, per image: decode to RGBA, then screen every lossless form
// the image can take (palette by count and by luminance, grey / grey+alpha,
// RGB / RGBA, and a tRNS key in place of an alpha channel where one value
// covers every transparent pixel), each under several filterings (every row
// one fixed filter, the minimum-sum heuristic, the fewest-distinct-pairs
// heuristic, and a brute-force per-row choice that weighs each filter by
// compressing the row against the 32 KiB before it). Every choice is weighed
// by zlib at level 6, the best two of each form are tried again at level 9,
// and the smaller stream wins, first on a tie; the winner's stream is also
// tried with the filtered strategy, and with a sync flush every 45, 90 or
// 180 rows under both strategies. The output is a
// bit-depth-8, non-interlaced PNG holding only IHDR, PLTE, tRNS, IDAT, IEND.
//
// Deterministic by construction: fixed search order, first-on-tie, no clock
// reads, no randomness, no environment input. Two runs write the same bytes.
//
// Written from scratch for this bounty (PNG filtering and CRC are the public
// specification's algorithms; the screen's shape follows the contest's own
// description of what a screenshot can hold). Only Node's built-in zlib is
// used; nothing else is read or imported.
import { deflateSync, inflateSync, createDeflate, constants as z } from 'node:zlib';

// ---------- CRC-32 (PNG, ISO 3309) ----------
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

// ---------- PNG assembly ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function assemble(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth 8, always: the contest reads nothing else
  d[9] = colourType;
  return d;
}

// ---------- PNG decoding (to RGBA, 8 bits a channel) ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Expand one row of packed samples (bit depth 1/2/4/8/16, one channel count)
// into bytes, one sample a byte (16-bit keeps its high byte).
function unpackRow(packed, width, depth, channels, out, outOff) {
  if (depth === 8) {
    out.set(packed.subarray(0, width * channels), outOff);
    return;
  }
  if (depth === 16) {
    for (let i = 0, o = outOff; i < width * channels; i++, o++) out[o] = packed[i * 2];
    return;
  }
  // 1, 2 or 4 bits, MSB first.
  let bit = 0;
  for (let i = 0; i < width * channels; i++) {
    const byte = packed[bit >> 3];
    const shift = 8 - depth - (bit & 7);
    out[outOff + i] = (byte >> shift) & ((1 << depth) - 1);
    bit += depth;
  }
}

// The image a PNG holds, as RGBA. Throws on anything it cannot read.
export function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('cut-off chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0), height: dv.getUint32(4),
        depth: data[8], colourType: data[9], interlace: data[12],
      };
      if (header.interlace !== 0) throw new Error('interlaced');
      if (!(header.colourType in CHANNELS)) throw new Error('bad colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('incomplete PNG');
  const { width, height, depth, colourType } = header;
  const channels = CHANNELS[colourType];
  const bpp = depth === 16 ? channels * 2 : depth < 8 ? 1 : channels;
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const expected = height * (rowBytes + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');

  // Unfilter in place, row by row.
  const packed = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (rowBytes + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (rowBytes + 1) + 1;
    const o = y * rowBytes;
    const p = o - rowBytes;
    if (ft === 0) {
      packed.set(raw.subarray(src, src + rowBytes), o);
    } else if (ft === 1) {
      for (let i = 0; i < rowBytes; i++) {
        packed[o + i] = raw[src + i] + (i >= bpp ? packed[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < rowBytes; i++) {
        packed[o + i] = raw[src + i] + (y > 0 ? packed[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < rowBytes; i++) {
        packed[o + i] =
          raw[src + i] +
          (((i >= bpp ? packed[o + i - bpp] : 0) + (y > 0 ? packed[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? packed[o + i - bpp] : 0;
        const b = y > 0 ? packed[p + i] : 0;
        const c = y > 0 && i >= bpp ? packed[p + i - bpp] : 0;
        packed[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand packed samples to one byte a sample, then to RGBA.
  const samples = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    unpackRow(
      packed.subarray(y * rowBytes, (y + 1) * rowBytes),
      width, depth, channels, samples, y * width * channels,
    );
  }
  // 16-bit samples kept their high byte; sub-8-bit palette/grey values are
  // indices/levels already, scaled up below only where the spec scales them.
  if (depth === 16) {
    // unpackRow already kept the high byte.
  } else if (depth < 8 && (colourType === 0 || colourType === 3)) {
    const max = (1 << depth) - 1;
    for (let i = 0; i < samples.length; i++) samples[i] = Math.round((samples[i] * 255) / max);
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
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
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
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index past the palette');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- PNG filtering ----------

// Filter one row: cur (stride samples) against prev (the row above, or null),
// bpp samples a pixel, into out (stride bytes). Subtraction wraps mod 256,
// as Uint8Array assignment does.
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
      out[i] =
        cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The minimum-sum heuristic's cost: the filtered bytes read as signed.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct neighbouring
// byte pairs a filtered row holds. `seen` is a Uint32Array(65536) shared by
// the caller; `stamp` is a fresh number per call.
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// How many filtered bytes a brute-force row weighs its trials against.
const BRUTE_CONTEXT = 32768;
// The zlib level brute force weighs a row's trials at.
const BRUTE_LEVEL = 4;

// The filtered form of `samples` (height rows of width x bpp samples), each
// row behind its filter byte. `choice` is a fixed filter 0-4 for every row,
// or 'minsum', 'pairs' or 'brute' for a per-row choice (the lower filter
// type on a tie). Writes into `raw` when given.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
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
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsCost(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Image analysis ----------

// What an RGBA image holds: whether every pixel is opaque, whether every
// pixel is grey, and its colours when at most 256 (each {rgba, word, count}).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, k + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, count]) => ({
        rgba: [(word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff],
        word,
        count,
      }));
  return { opaque, grey, colours };
}

// The one fully transparent value (grey level, or RGB triple) the image may
// key by tRNS instead of an alpha channel: every pixel is opaque or that
// exact value at alpha 0, and no opaque pixel uses that value. Null when
// there is none.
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

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

// A palette's entries in the order a trial writes them: the transparent
// ones first (so tRNS stays short), then by `order` ('count' or 'luminance').
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// The palette form: { plte, trns, indices }.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(word);
  }
  return { plte, trns, indices };
}

// ---------- Forms and the screen ----------

// The filter choices each form is screened with.
const FILTERS = {
  palette: [0, 'minsum', 'pairs', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

// The zlib settings choices are weighed by. Level 9 is the strongest
// single setting, but on already well-filtered data level 6 sometimes
// writes fewer bytes than level 9, so every choice is weighed at level 6
// first and the shortlist is tried at level 9 too; the smaller stream wins.
const WEIGH6 = Object.freeze({ level: 6, memLevel: 8, strategy: z.Z_DEFAULT_STRATEGY });
const WEIGH9 = Object.freeze({ level: 9, memLevel: 8, strategy: z.Z_DEFAULT_STRATEGY });

// The forms an image can take, each { colourType, bpp, samples, plte, trns,
// filters }. A palette holds a many-colour image in a third of the bytes of
// RGB or less, so where one applies to an image that is not grey, its RGB
// or RGBA form is not tried; a grey image is tried both ways.
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices,
        plte: p.plte, trns: p.trns, filters: FILTERS.palette,
      });
    }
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
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct),
    plte: null, trns, filters: FILTERS.channels,
  });
  return forms;
}

// The bytes a form's PLTE and tRNS chunks take in its file.
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) +
  (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered
// data, zlib's stream of it and its weight (that stream's bytes and its
// form's PLTE and tRNS chunks); the first on a tie. Every choice is weighed
// at level 6; the best two of each form are tried again at level 9, and the
// smaller stream of the two is kept. The winner's stream is then tried once
// more with the filtered strategy, which is made for filtered data, and
// kept when it is smaller.
export function screen(rgba, width, height) {
  const shortlist = [];
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    const tried = [];
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, WEIGH6);
      tried.push({
        form, choice, data,
        zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length),
        bytes: zlib.length + chunks,
      });
    }
    // Best two of this form (stable sort: the first on a tie stays first).
    tried.sort((a, b) => a.bytes - b.bytes);
    shortlist.push(tried[0], tried[1]);
  }
  let best = null;
  for (const cand of shortlist) {
    if (cand === undefined) continue;
    const zlib9 = deflateSync(cand.data, WEIGH9);
    const bytes9 = zlib9.length + chunkBytes(cand.form);
    if (bytes9 < cand.bytes) {
      cand.zlib = new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length);
      cand.bytes = bytes9;
    }
    if (best === null || cand.bytes < best.bytes) best = cand;
  }
  const alt = deflateSync(best.data, {
    level: 9, memLevel: 8, strategy: z.Z_FILTERED,
  });
  if (alt.length + chunkBytes(best.form) < best.bytes) {
    best = {
      ...best,
      zlib: new Uint8Array(alt.buffer, alt.byteOffset, alt.length),
      bytes: alt.length + chunkBytes(best.form),
    };
  }
  return best;
}

// The PNG of an image in `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemble(chunks);
}

// One zlib stream for filtered data, with a sync flush every `rows` rows.
// A flush resets the match search's block without resetting its 32 KiB
// window, so a stream split where the picture changes (a flat title bar, a
// busy photograph, a text block) often writes fewer bytes than one stream
// for the whole picture; the flush markers cost a few bytes each, so the
// caller tries a few spacings and keeps the smallest. The stream is built
// with the streaming compressor, which keeps the window across the flushes.
function splitStream(data, stride, height, rows, strategy) {
  return new Promise((resolve, reject) => {
    const def = createDeflate({ level: 9, memLevel: 8, strategy });
    const parts = [];
    def.on('data', (c) => parts.push(c));
    def.on('error', reject);
    def.on('end', () => resolve(Buffer.concat(parts)));
    const rowLen = stride + 1;
    for (let y = 0; y < height; y += rows) {
      const y1 = Math.min(height, y + rows);
      def.write(data.subarray(y * rowLen, y1 * rowLen));
      if (y1 < height) def.flush(z.Z_SYNC_FLUSH);
    }
    def.end();
  });
}

// Re-encode one PNG (as bytes) losslessly, as small as this screen can make
// it. Throws on input it cannot read. After the screen picks its winner, a
// few block-split spacings are tried on the winner's filtered data, each
// under the default and the filtered strategy, and the smallest stream of
// all is kept.
export async function optimizePng(bytes) {
  const { width, height, rgba } = decodePng(new Uint8Array(bytes));
  const best = screen(rgba, width, height);
  const stride = width * best.form.bpp;
  const chunks = chunkBytes(best.form);
  for (const rows of [45, 90, 180]) {
    for (const strategy of [z.Z_DEFAULT_STRATEGY, z.Z_FILTERED]) {
      const stream = await splitStream(best.data, stride, height, rows, strategy);
      if (stream.length + chunks < best.bytes) {
        best.zlib = stream;
        best.bytes = stream.length + chunks;
      }
    }
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

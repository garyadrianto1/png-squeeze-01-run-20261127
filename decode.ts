// PNG decoding for the png-squeeze entry (T1).
// Reads a stored PNG, inflates its IDAT with Node's built-in zlib,
// un-filters the rows and computes pixel statistics.
// Invalid input (bad signature, unknown chunk, more than one IDAT,
// wrong bit depth, interlaced) yields null: the caller falls back
// to a deterministic passthrough that re-emits the input unchanged.

import { inflateSync } from "node:zlib";
import { paethPredictor, readU32BE } from "./util.ts";
import type { ColourType, PixelBuffer, Stats } from "./types.ts";

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function bytesPerPixel(type: ColourType): number {
  if (type === 0 || type === 3) return 1;
  if (type === 4) return 2;
  if (type === 2) return 3;
  return 4;
}

interface ParsedPng {
  width: number;
  height: number;
  colourType: ColourType;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  idat: Uint8Array;
}

// Walk the chunk stream. Returns null on any structural problem:
// bad signature, unknown chunk type, a chunk overrunning the file,
// a first chunk that is not IHDR, more than one IDAT, PLTE/tRNS
// where they do not belong, wrong bit depth, or interlacing. Input
// chunk CRCs are not checked: the generator's inputs are valid, and
// a corrupt payload fails later at inflate or at the raw-length check.
function parseChunks(bytes: Uint8Array): ParsedPng | null {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  let offset = 8;
  let ihdr: {
    width: number;
    height: number;
    bitDepth: number;
    colourType: number;
    compression: number;
    filter: number;
    interlace: number;
  } | null = null;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  let idat: Uint8Array | null = null;
  let seenIend = false;
  let firstChunk = true;
  while (offset + 8 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    // IHDR must be the first chunk (PNG spec). A reordered stream is
    // not a conformant input, even if every chunk is known.
    if (firstChunk && type !== "IHDR") return null;
    firstChunk = false;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (ihdr !== null || length !== 13) return null;
      ihdr = {
        width: readU32BE(data, 0),
        height: readU32BE(data, 4),
        bitDepth: data[8],
        colourType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === "PLTE") {
      if (plte !== null || length === 0 || length % 3 !== 0 || length > 768) return null;
      plte = data.slice();
    } else if (type === "tRNS") {
      if (trns !== null) return null;
      trns = data.slice();
    } else if (type === "IDAT") {
      if (idat !== null) return null; // more than one IDAT: fall back
      idat = data.slice();
    } else if (type === "IEND") {
      seenIend = true;
      offset = dataEnd + 4;
      break;
    } else {
      return null; // unknown chunk type
    }
    offset = dataEnd + 4;
  }
  if (!seenIend || ihdr === null || idat === null) return null;
  if (offset !== bytes.length) return null; // trailing bytes after IEND
  if (ihdr.bitDepth !== 8) return null;
  if (
    ihdr.colourType !== 0 &&
    ihdr.colourType !== 2 &&
    ihdr.colourType !== 3 &&
    ihdr.colourType !== 4 &&
    ihdr.colourType !== 6
  ) {
    return null;
  }
  if (ihdr.compression !== 0 || ihdr.filter !== 0 || ihdr.interlace !== 0) return null;
  if (ihdr.width === 0 || ihdr.height === 0) return null;
  if (ihdr.colourType !== 3 && plte !== null) return null;
  if (ihdr.colourType === 3 && plte === null) return null;
  if (trns !== null) {
    if (ihdr.colourType === 3 && trns.length > plte!.length / 3) return null;
    if (ihdr.colourType === 0 && trns.length !== 2) return null;
    if (ihdr.colourType === 2 && trns.length !== 6) return null;
    if (ihdr.colourType === 4 || ihdr.colourType === 6) return null;
  }
  return {
    width: ihdr.width,
    height: ihdr.height,
    colourType: ihdr.colourType as ColourType,
    plte,
    trns,
    idat,
  };
}

// Undo one row's filter. `row` is the filtered row bytes (without the
// filter byte), `above` is the previous reconstructed row or null for
// the first row. Returns the reconstructed row, or null on an unknown
// filter byte. All arithmetic is integer, modulo 256.
function unfilterRow(
  filter: number,
  row: Uint8Array,
  above: Uint8Array | null,
  bpp: number,
): Uint8Array | null {
  if (filter < 0 || filter > 4) return null;
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = above !== null ? above[i] : 0;
    const upLeft = above !== null && i >= bpp ? above[i - bpp] : 0;
    let v = row[i];
    if (filter === 1) {
      v = (v + left) & 0xff;
    } else if (filter === 2) {
      v = (v + up) & 0xff;
    } else if (filter === 3) {
      v = (v + ((left + up) >> 1)) & 0xff;
    } else if (filter === 4) {
      v = (v + paethPredictor(left, up, upLeft)) & 0xff;
    }
    out[i] = v;
  }
  return out;
}

// One 32-bit key per RGBA tuple (exact in a JS number: < 2^32).
function rgbaKey(r: number, g: number, b: number, a: number): number {
  return r * 16777216 + g * 65536 + b * 256 + a;
}

// Pixel statistics over the decoded rows, in source order. For type 3
// the palette (PLTE + tRNS) expands indices to RGBA. Returns null when
// a type-3 index is out of range for the palette (a non-conformant
// input): an unchecked index would read undefined out of the palette
// and poison the statistics with NaN keys, so the caller treats the
// whole input as unusable instead.
function computeStats(
  rows: Uint8Array[],
  width: number,
  height: number,
  colourType: ColourType,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
): Stats | null {
  const opaque = new Set<number>();
  const all = new Set<number>();
  const grey = new Set<number>();
  let alphaZero = 0;
  let alphaPartial = 0;
  let isGrey = true;
  const record = (r: number, g: number, b: number, a: number): void => {
    const key = rgbaKey(r, g, b, a);
    all.add(key);
    if (a === 255) opaque.add(key);
    if (a === 0) alphaZero++;
    else if (a < 255) alphaPartial++;
    if (r === g && g === b) grey.add(r);
    else isGrey = false;
  };
  for (let y = 0; y < height; y++) {
    const row = rows[y];
    if (colourType === 6) {
      for (let x = 0; x < width; x++) {
        const o = x * 4;
        record(row[o], row[o + 1], row[o + 2], row[o + 3]);
      }
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        const o = x * 3;
        record(row[o], row[o + 1], row[o + 2], 255);
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const o = x * 2;
        record(row[o], row[o], row[o], row[o + 1]);
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        record(row[x], row[x], row[x], 255);
      }
    } else {
      // Type 3: expand indices through the palette.
      const entries = plte === null ? 0 : plte.length / 3;
      for (let x = 0; x < width; x++) {
        const idx = row[x];
        if (idx >= entries) return null;
        const o = idx * 3;
        const a = trns !== null && idx < trns.length ? trns[idx] : 255;
        record(plte![o], plte![o + 1], plte![o + 2], a);
      }
    }
  }
  return {
    C_full: opaque.size,
    C_all: all.size,
    C_grey: grey.size,
    alpha_zero_count: alphaZero,
    alpha_partial_count: alphaPartial,
    isGrey,
  };
}

// Decode a PNG file's bytes into a pixel buffer, or null when the
// input is structurally unusable (caller falls back to passthrough).
export function decodePng(bytes: Uint8Array): PixelBuffer | null {
  const parsed = parseChunks(bytes);
  if (parsed === null) return null;
  const bpp = bytesPerPixel(parsed.colourType);
  const rowBytes = parsed.width * bpp;
  let raw: Uint8Array;
  try {
    raw = inflateSync(parsed.idat);
  } catch {
    return null;
  }
  if (raw.length !== parsed.height * (1 + rowBytes)) return null;
  const rows: Uint8Array[] = [];
  let above: Uint8Array | null = null;
  for (let y = 0; y < parsed.height; y++) {
    const base = y * (1 + rowBytes);
    const filter = raw[base];
    if (filter > 4) return null;
    const filtered = raw.subarray(base + 1, base + 1 + rowBytes);
    const row = unfilterRow(filter, filtered, above, bpp);
    if (row === null) return null;
    rows.push(row);
    above = row;
  }
  const stats = computeStats(
    rows,
    parsed.width,
    parsed.height,
    parsed.colourType,
    parsed.plte,
    parsed.trns,
  );
  if (stats === null) return null;
  const buffer: PixelBuffer = {
    width: parsed.width,
    height: parsed.height,
    sourceType: parsed.colourType,
    rows,
    stats,
  };
  if (parsed.colourType === 3 && parsed.plte !== null) {
    buffer.palette = {
      rgb: parsed.plte,
      alpha: parsed.trns ?? undefined,
    };
  }
  return buffer;
}

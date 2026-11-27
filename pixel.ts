// Colour-type decision and re-encoding for the png-squeeze entry (T2).
// Decision procedure follows PLAN.md rulings R1–R3 (which correct the
// Solar spec's palette-alpha error: palette transparency always uses
// PLTE + tRNS, never "alpha embedded in PLTE").

import type { ColourType, PixelBuffer, Stats } from "./types.ts";

// One 32-bit key per RGBA tuple (exact in a JS number: < 2^32).
function rgbaKey(r: number, g: number, b: number, a: number): number {
  return r * 16777216 + g * 65536 + b * 256 + a;
}

// Expand one decoded row to RGBA quads (4 bytes per pixel). For type 3
// the palette expands indices; for other types the samples map directly.
export function expandRowToRgba(buffer: PixelBuffer, y: number): Uint8Array {
  const row = buffer.rows[y];
  const out = new Uint8Array(buffer.width * 4);
  const type = buffer.sourceType;
  if (type === 6) {
    out.set(row, 0);
    return out;
  }
  if (type === 2) {
    for (let x = 0; x < buffer.width; x++) {
      const s = x * 3;
      const d = x * 4;
      out[d] = row[s];
      out[d + 1] = row[s + 1];
      out[d + 2] = row[s + 2];
      out[d + 3] = 255;
    }
    return out;
  }
  if (type === 4) {
    for (let x = 0; x < buffer.width; x++) {
      const s = x * 2;
      const d = x * 4;
      out[d] = row[s];
      out[d + 1] = row[s];
      out[d + 2] = row[s];
      out[d + 3] = row[s + 1];
    }
    return out;
  }
  if (type === 0) {
    for (let x = 0; x < buffer.width; x++) {
      const d = x * 4;
      out[d] = row[x];
      out[d + 1] = row[x];
      out[d + 2] = row[x];
      out[d + 3] = 255;
    }
    return out;
  }
  // Type 3: palette indices. An index outside the palette is a
  // non-conformant buffer: fail loudly with a RangeError rather than
  // reading undefined out of the palette (which would silently write
  // black pixels). Buffers from decodePng are range-checked at decode
  // time, so this is unreachable in the entry pipeline.
  const palette = buffer.palette!;
  const entries = palette.rgb.length / 3;
  for (let x = 0; x < buffer.width; x++) {
    const idx = row[x];
    if (idx >= entries) {
      throw new RangeError(
        `palette index ${idx} out of range for ${entries} entries`,
      );
    }
    const s = idx * 3;
    const d = x * 4;
    out[d] = palette.rgb[s];
    out[d + 1] = palette.rgb[s + 1];
    out[d + 2] = palette.rgb[s + 2];
    out[d + 3] =
      palette.alpha !== undefined && idx < palette.alpha.length
        ? palette.alpha[idx]
        : 255;
  }
  return out;
}

// Colour-type decision (PLAN.md R1–R3, with the fix-01 ruling on F4),
// in order:
// 1. every pixel grey and opaque -> 0 (grey)
// 2. C_all <= 256 -> 3 (palette)
// 3. every pixel grey (any alpha) -> 4 (grey+alpha)
// 4. fully opaque -> 2 (RGB)
// 5. otherwise -> 6 (RGBA)
// The palette check sits ahead of the grey+alpha check on purpose: a
// grey image with transparency and at most 256 distinct colours is
// strictly smaller as a palette (1 byte/px + PLTE/tRNS) than as
// grey+alpha (2 bytes/px), and both formats are valid there.
export function decideColourType(stats: Stats): ColourType {
  if (
    stats.isGrey &&
    stats.alpha_zero_count === 0 &&
    stats.alpha_partial_count === 0
  ) {
    return 0;
  }
  if (stats.C_all <= 256) {
    return 3;
  }
  if (stats.isGrey) {
    return 4;
  }
  if (stats.alpha_zero_count === 0 && stats.alpha_partial_count === 0) {
    return 2;
  }
  return 6;
}

// Expand every row of a buffer to RGBA quads.
export function rgbaRows(buffer: PixelBuffer): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let y = 0; y < buffer.height; y++) {
    out.push(expandRowToRgba(buffer, y));
  }
  return out;
}

// Build a palette from the distinct RGBA tuples in the buffer, sorted
// by R then G then B then A (unsigned integers — a total order, so the
// result is deterministic). Returns the sorted tuples and the index
// each distinct tuple maps to.
function buildPalette(buffer: PixelBuffer): {
  tuples: number[][];
  indexOf: Map<number, number>;
} {
  const seen = new Set<number>();
  const tuples: number[][] = [];
  for (let y = 0; y < buffer.height; y++) {
    const rgba = expandRowToRgba(buffer, y);
    for (let x = 0; x < buffer.width; x++) {
      const d = x * 4;
      const key = rgbaKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]);
      if (!seen.has(key)) {
        seen.add(key);
        tuples.push([rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]]);
      }
    }
  }
  tuples.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] - b[0];
    if (a[1] !== b[1]) return a[1] - b[1];
    if (a[2] !== b[2]) return a[2] - b[2];
    return a[3] - b[3];
  });
  const indexOf = new Map<number, number>();
  for (let i = 0; i < tuples.length; i++) {
    indexOf.set(
      rgbaKey(tuples[i][0], tuples[i][1], tuples[i][2], tuples[i][3]),
      i,
    );
  }
  return { tuples, indexOf };
}

// Re-encode the buffer to the chosen colour type. For palette the
// returned palette carries rgb (3 bytes/entry) and alpha (1 byte/entry
// for tRNS) only when some entry is not opaque (R1: PLTE + tRNS).
export function reencode(
  buffer: PixelBuffer,
  type: ColourType,
): { rows: Uint8Array[]; palette?: { rgb: Uint8Array; alpha?: Uint8Array } } {
  const rows: Uint8Array[] = [];
  if (type === 3) {
    const { tuples, indexOf } = buildPalette(buffer);
    const rgb = new Uint8Array(tuples.length * 3);
    const alpha = new Uint8Array(tuples.length);
    let anyTransparent = false;
    for (let i = 0; i < tuples.length; i++) {
      rgb[i * 3] = tuples[i][0];
      rgb[i * 3 + 1] = tuples[i][1];
      rgb[i * 3 + 2] = tuples[i][2];
      alpha[i] = tuples[i][3];
      if (tuples[i][3] < 255) anyTransparent = true;
    }
    for (let y = 0; y < buffer.height; y++) {
      const rgba = expandRowToRgba(buffer, y);
      const row = new Uint8Array(buffer.width);
      for (let x = 0; x < buffer.width; x++) {
        const d = x * 4;
        row[x] = indexOf.get(
          rgbaKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]),
        )!;
      }
      rows.push(row);
    }
    const palette: { rgb: Uint8Array; alpha?: Uint8Array } = { rgb };
    if (anyTransparent) palette.alpha = alpha;
    return { rows, palette };
  }
  for (let y = 0; y < buffer.height; y++) {
    const rgba = expandRowToRgba(buffer, y);
    if (type === 0) {
      const row = new Uint8Array(buffer.width);
      for (let x = 0; x < buffer.width; x++) row[x] = rgba[x * 4];
      rows.push(row);
    } else if (type === 4) {
      const row = new Uint8Array(buffer.width * 2);
      for (let x = 0; x < buffer.width; x++) {
        row[x * 2] = rgba[x * 4];
        row[x * 2 + 1] = rgba[x * 4 + 3];
      }
      rows.push(row);
    } else if (type === 2) {
      const row = new Uint8Array(buffer.width * 3);
      for (let x = 0; x < buffer.width; x++) {
        row[x * 3] = rgba[x * 4];
        row[x * 3 + 1] = rgba[x * 4 + 1];
        row[x * 3 + 2] = rgba[x * 4 + 2];
      }
      rows.push(row);
    } else {
      rows.push(rgba);
    }
  }
  return { rows };
}

// Entrypoint for the png-squeeze entry (T5/T6).
// One run answers i001..i008 in fixed order: decode -> colour-type
// decision -> re-encode -> per-row adaptive filters -> custom
// optimal-parsing DEFLATE -> strict PNG write -> pixel-identity check
// (any failure falls back to a deterministic passthrough of the input,
// which still answers the instance). No clock reads, no env reads
// beyond the two input/output dirs, no network, no randomness,
// single-threaded, deterministic.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodePng } from "./decode.ts";
import { decideColourType, expandRowToRgba, reencode } from "./pixel.ts";
import { bytesPerPixel, selectFilterStrategy } from "./filter.ts";
import { deflateParamsFor, deflateZlib } from "./deflate.ts";
import { writeChunk } from "./util.ts";
import type { ColourType, PixelBuffer } from "./types.ts";

const IDS = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
// Scorer limit: each output file must be at most 4 MiB.
const MAX_OUTPUT_BYTES = 4194304;

function ihdrChunk(width: number, height: number, type: ColourType): Uint8Array {
  const data = new Uint8Array(13);
  data[0] = (width >>> 24) & 0xff;
  data[1] = (width >>> 16) & 0xff;
  data[2] = (width >>> 8) & 0xff;
  data[3] = width & 0xff;
  data[4] = (height >>> 24) & 0xff;
  data[5] = (height >>> 16) & 0xff;
  data[6] = (height >>> 8) & 0xff;
  data[7] = height & 0xff;
  data[8] = 8; // bit depth
  data[9] = type;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // interlace
  return writeChunk("IHDR", data);
}

// Assemble the output PNG: signature, IHDR, PLTE + tRNS for palette
// (tRNS only when some entry is non-opaque), one IDAT, IEND.
function assemblePng(
  width: number,
  height: number,
  type: ColourType,
  palette: { rgb: Uint8Array; alpha?: Uint8Array } | undefined,
  idat: Uint8Array,
): Uint8Array {
  const parts: Uint8Array[] = [PNG_SIGNATURE, ihdrChunk(width, height, type)];
  if (type === 3 && palette !== undefined) {
    parts.push(writeChunk("PLTE", palette.rgb));
    if (palette.alpha !== undefined) {
      parts.push(writeChunk("tRNS", palette.alpha));
    }
  }
  parts.push(writeChunk("IDAT", idat));
  parts.push(writeChunk("IEND", new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// True when two buffers decode to exactly the same RGBA pixels,
// including a fully transparent pixel's colour.
function pixelsIdentical(a: PixelBuffer, b: PixelBuffer): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  for (let y = 0; y < a.height; y++) {
    const ra = expandRowToRgba(a, y);
    const rb = expandRowToRgba(b, y);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] !== rb[i]) return false;
    }
  }
  return true;
}

// Compress one instance. Returns the output PNG bytes, or the input
// bytes unchanged (passthrough) when the input is unusable, the
// output would exceed the size limit, or the pixel-identity check
// fails. The passthrough is deterministic and always answers.
function compressInstance(input: Uint8Array): Uint8Array {
  const buf = decodePng(input);
  if (buf === null) return input;
  const type = decideColourType(buf.stats);
  const enc = reencode(buf, type);
  const bpp = bytesPerPixel(type);
  const { stream } = selectFilterStrategy(enc.rows, bpp);
  const params = deflateParamsFor(stream.length);
  const idat = deflateZlib(stream, params);
  const png = assemblePng(buf.width, buf.height, type, enc.palette, idat);
  if (png.length > MAX_OUTPUT_BYTES) return input;
  const back = decodePng(png);
  if (back === null || !pixelsIdentical(buf, back)) return input;
  return png;
}

for (const id of IDS) {
  const input = readFileSync(join(IN_DIR, id, "image.png"));
  // One instance must never kill the run: an unexpected failure in
  // the compressor for a single image falls back to passthrough for
  // that image only, so the other seven still score.
  let out: Uint8Array;
  try {
    out = compressInstance(input);
  } catch {
    out = input;
  }
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, "image.png"), out);
}

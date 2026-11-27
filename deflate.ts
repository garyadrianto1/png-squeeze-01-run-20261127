// Custom optimal-parsing DEFLATE for the png-squeeze entry (T4).
// Hash-chain LZ77 (table 65536, 3-byte hash, window 32768) + backward
// shortest-path DP with pinned fixed integer cost tables + dynamic
// Huffman (package-merge, length-limited to 15, canonical codes) +
// zlib wrapper. Deterministic, integer-only, single-threaded.
// The backward DP subsumes 1-step lazy matching: a literal at pos
// followed by the optimal parse at pos+1 is always in the candidate
// set, so the `lazy` flag gates the shorter-length branching that
// lazy matching would otherwise explore (lazy off = longest match +
// literal only, which is exactly the safe-mode shape).

import { adler32, writeU32BE } from "./util.ts";
import type { DeflateParams } from "./types.ts";
import { SAFE_MODE, USE_SAFE_MODE, WORK_BANDS } from "./types.ts";

// ---- Pinned DP cost tables (brief-02) ----
// Literal: 9 bits. Match: length-code bits + distance-code bits.
function lengthCostBits(len: number): number {
  if (len <= 10) return 8;
  if (len <= 18) return 9;
  if (len <= 34) return 10;
  if (len <= 66) return 11;
  if (len <= 130) return 12;
  return 13;
}

function distanceCostBits(dist: number): number {
  if (dist <= 4) return 5;
  if (dist <= 8) return 6;
  if (dist <= 16) return 7;
  if (dist <= 32) return 8;
  if (dist <= 64) return 9;
  if (dist <= 128) return 10;
  if (dist <= 256) return 11;
  if (dist <= 512) return 12;
  if (dist <= 1024) return 13;
  if (dist <= 2048) return 14;
  if (dist <= 4096) return 15;
  if (dist <= 8192) return 16;
  if (dist <= 16384) return 17;
  return 18;
}

// ---- DEFLATE format tables (RFC 1951) ----
// Length codes 257..285: base length + extra bits.
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51,
  59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4,
  4, 5, 5, 5, 5, 0,
];
// Distance codes 0..29: base distance + extra bits.
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385,
  513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10,
  10, 11, 11, 12, 12, 13, 13,
];

// Map a match length to its length symbol (257..285) + extra value/bits.
function lengthSymbol(len: number): { sym: number; extra: number; bits: number } {
  let i = 0;
  while (i < 28 && LEN_BASE[i + 1] <= len) i++;
  return { sym: 257 + i, extra: len - LEN_BASE[i], bits: LEN_EXTRA[i] };
}

// Map a match distance to its distance symbol (0..29) + extra value/bits.
function distanceSymbol(dist: number): { sym: number; extra: number; bits: number } {
  let i = 0;
  while (i < 29 && DIST_BASE[i + 1] <= dist) i++;
  return { sym: i, extra: dist - DIST_BASE[i], bits: DIST_EXTRA[i] };
}

// 3-byte hash into a 65536-entry table.
function hash3(data: Uint8Array, pos: number): number {
  return ((data[pos] * 257 + data[pos + 1]) * 257 + data[pos + 2]) & 0xffff;
}

// Work-band selection by measured filtered-stream byte length.
// Safe mode overrides the bands with its single fixed parameter set.
export function deflateParamsFor(streamBytes: number): DeflateParams {
  if (USE_SAFE_MODE) return SAFE_MODE;
  for (let i = 0; i < WORK_BANDS.length; i++) {
    if (streamBytes <= WORK_BANDS[i].maxBytes) return WORK_BANDS[i].params;
  }
  return WORK_BANDS[WORK_BANDS.length - 1].params;
}

// Forward pass: the two matches that matter at every position.
// The chain walk visits candidates most-recent-first, i.e. in
// increasing distance order, so the FIRST candidate with a match of
// length >= 3 is the closest-distance match (cheapest distance code),
// and the LONGEST match is the best length seen anywhere in the
// chain. Both are recorded: a shorter match at a closer distance is
// often cheaper than the longest match at a far distance, and the DP
// can only choose what was recorded. The closest match is recorded
// the moment it is seen, so the 64-byte early exit below can never
// discard it — the exit only truncates the search for still-longer
// matches past 64 bytes (which buy almost nothing).
function findMatches(
  data: Uint8Array,
  chain: number,
): {
  bestLen: Uint16Array;
  bestDist: Uint16Array;
  closeLen: Uint16Array;
  closeDist: Uint16Array;
} {
  const n = data.length;
  const head = new Int32Array(65536);
  head.fill(-1);
  const prev = new Int32Array(n);
  prev.fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const closeLen = new Uint16Array(n);
  const closeDist = new Uint16Array(n);
  for (let pos = 0; pos < n; pos++) {
    if (pos + 3 <= n) {
      const h = hash3(data, pos);
      const cap = n - pos < 258 ? n - pos : 258;
      let cand = head[h];
      let bl = 0;
      let bd = 0;
      let links = 0;
      while (cand >= 0 && links < chain) {
        const dist = pos - cand;
        if (dist > 32768) break;
        let len = 0;
        while (len < cap && data[cand + len] === data[pos + len]) len++;
        if (len >= 3) {
          // First length>=3 candidate in the walk is the closest
          // match: record it before anything can break the walk.
          if (closeLen[pos] === 0) {
            closeLen[pos] = len;
            closeDist[pos] = dist;
          }
          if (len > bl) {
            bl = len;
            bd = dist;
            if (len >= 64 || len === cap) break;
          }
        }
        cand = prev[cand];
        links++;
      }
      bestLen[pos] = bl;
      bestDist[pos] = bd;
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  return { bestLen, bestDist, closeLen, closeDist };
}

// Refined DP cost model: exact Huffman costs from a previous parse.
// `lit[b]` = cost of literal byte b; `lenSym[l]` = cost of the length
// symbol + extra bits for match length l; `distSym[d]` = cost of the
// distance symbol + extra bits for distance d. A symbol absent from
// the previous parse is costed at 15 (the maximum code length) so
// the DP cannot exploit a zero cost for a code that does not exist.
export interface DpCosts {
  lit: Int32Array; // 256 entries, by byte value
  lenSym: Int32Array; // 259 entries, by match length (3..258 used)
  distSym: Int32Array; // 32769 entries, by distance (1..32768 used)
}

// Backward shortest-path DP over the stream. At each position the
// candidates are: a literal, and, for EACH recorded match (longest,
// then closest — the second is skipped when it is the same (length,
// distance) as the first), the match lengths longest, longest-1, ...
// down to longest-lengths+1 (clamped to >= 3). A shorter match at a
// closer distance can beat the longest match at a far distance,
// which the single-match DP could never see. Costs come from the
// pinned fixed tables by default; when `costs` is given (a refined
// second pass) they come from the previous parse's actual Huffman
// code lengths. Tie-break: prefer a match over a literal on equal
// cost, and prefer the first match encountered (longest, then
// longest length) among equal-cost matches. `lengths` is the number
// of match lengths considered per match (1 = longest + literal
// only); when `lazy` is false only the longest length per match is
// considered.
function parseOptimal(
  data: Uint8Array,
  bestLen: Uint16Array,
  bestDist: Uint16Array,
  closeLen: Uint16Array,
  closeDist: Uint16Array,
  params: DeflateParams,
  costs?: DpCosts,
): { choiceLen: Uint16Array; choiceDist: Uint16Array } {
  const n = data.length;
  const cost = new Int32Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  cost[n] = 0;
  const branch = params.lazy ? params.lengths : 1;
  for (let pos = n - 1; pos >= 0; pos--) {
    let bestCost = cost[pos + 1] + (costs ? costs.lit[data[pos]] : 9);
    let bestL = 0;
    let bestD = 0;
    // Matches in fixed order: longest first, then closest.
    for (let m = 0; m < 2; m++) {
      const longest = m === 0 ? bestLen[pos] : closeLen[pos];
      const dist = m === 0 ? bestDist[pos] : closeDist[pos];
      if (longest < 3) continue;
      if (m === 1 && longest === bestLen[pos] && dist === bestDist[pos]) {
        continue; // same (length, distance) as the longest match
      }
      const shortest = longest - branch + 1 < 3 ? 3 : longest - branch + 1;
      for (let l = longest; l >= shortest; l--) {
        const c =
          (costs
            ? costs.lenSym[l] + costs.distSym[dist]
            : lengthCostBits(l) + distanceCostBits(dist)) + cost[pos + l];
        if (c < bestCost || (c === bestCost && bestL === 0)) {
          bestCost = c;
          bestL = l;
          bestD = dist;
        }
      }
    }
    cost[pos] = bestCost;
    choiceLen[pos] = bestL;
    choiceDist[pos] = bestD;
  }
  return { choiceLen, choiceDist };
}

// ---- Huffman construction: package-merge (Moffat-Turpin) ----
// Length-limited optimal prefix codes, deterministic. Ties are broken
// by a fixed key (weight, then creation sequence), so the result is
// identical across runs. `freqs` holds the frequency per symbol;
// returns the code length per symbol (0 = unused), each <= maxLen.
// A single used symbol gets length 1 (the caller adds a dummy second
// code of length 1 where the format needs a complete code).

interface PkgItem {
  w: number;
  seq: number;
  m: number[];
}

// Exported for testing (the entry only uses deflateZlib).
export function packageMergeLengths(freqs: number[], maxLen: number): number[] {
  const lengths = new Array<number>(freqs.length).fill(0);
  const symbols: number[] = [];
  for (let s = 0; s < freqs.length; s++) {
    if (freqs[s] > 0) symbols.push(s);
  }
  const n = symbols.length;
  if (n === 0) return lengths;
  if (n === 1) {
    lengths[symbols[0]] = 1;
    return lengths;
  }
  // Singleton items, sorted by (weight, symbol).
  const singletons: PkgItem[] = symbols.map((s) => ({
    w: freqs[s],
    seq: s,
    m: [s],
  }));
  singletons.sort((a, b) => a.w - b.w || a.seq - b.seq);
  let seqCounter = 1000000;
  const byKey = (a: PkgItem, b: PkgItem): number =>
    a.w - b.w || a.seq - b.seq;
  // Merge two sorted lists into one sorted list (stable by key).
  const mergeSorted = (a: PkgItem[], b: PkgItem[]): PkgItem[] => {
    const out: PkgItem[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (byKey(a[i], b[j]) <= 0) out.push(a[i++]);
      else out.push(b[j++]);
    }
    while (i < a.length) out.push(a[i++]);
    while (j < b.length) out.push(b[j++]);
    return out;
  };
  let list: PkgItem[] = singletons;
  for (let level = 1; level < maxLen; level++) {
    const packaged: PkgItem[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({
        w: list[i].w + list[i + 1].w,
        seq: seqCounter++,
        m: list[i].m.concat(list[i + 1].m),
      });
    }
    if (list.length % 2 === 1) packaged.push(list[list.length - 1]);
    list = mergeSorted(packaged, singletons);
  }
  // The 2n-2 least-weight items decide the lengths: a symbol's code
  // length is the number of selected items containing it.
  const take = 2 * n - 2 < list.length ? 2 * n - 2 : list.length;
  for (let i = 0; i < take; i++) {
    const members = list[i].m;
    for (let k = 0; k < members.length; k++) lengths[members[k]]++;
  }
  return lengths;
}

// Canonical Huffman codes from code lengths (RFC 1951 section 3.2.2).
// Returns the code value per symbol (0 for unused symbols).
// Exported for testing (the entry only uses deflateZlib).
export function canonicalCodes(lengths: number[]): number[] {
  const maxLen = Math.max(...lengths);
  const blCount = new Array<number>(maxLen + 1).fill(0);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  const nextCode = new Array<number>(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Array<number>(lengths.length).fill(0);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len > 0) {
      codes[i] = nextCode[len];
      nextCode[len]++;
    }
  }
  return codes;
}

// ---- Bit writer (DEFLATE bit order) ----
// writeBits: LSB-first (block header fields, extra bits).
// writeCode: Huffman code, MSB-first.
class BitWriter {
  private bytes: number[] = [];
  private cur = 0;
  private used = 0;

  writeBits(value: number, count: number): void {
    for (let i = 0; i < count; i++) {
      if ((value >> i) & 1) this.cur |= 1 << this.used;
      this.used++;
      if (this.used === 8) {
        this.bytes.push(this.cur);
        this.cur = 0;
        this.used = 0;
      }
    }
  }

  writeCode(code: number, len: number): void {
    for (let i = len - 1; i >= 0; i--) {
      if ((code >> i) & 1) this.cur |= 1 << this.used;
      this.used++;
      if (this.used === 8) {
        this.bytes.push(this.cur);
        this.cur = 0;
        this.used = 0;
      }
    }
  }

  finish(): Uint8Array {
    if (this.used > 0) this.bytes.push(this.cur);
    return new Uint8Array(this.bytes);
  }
}

// Code-length alphabet transmission order (RFC 1951).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Run-length encode the lit/len + distance code-length sequence into
// the code-length symbols that will actually be emitted (literal
// length values plus repeat codes 16/17/18). The frequencies for the
// code-length Huffman code must be counted over THESE symbols —
// counting the raw length values instead would give the repeat codes
// zero frequency and length 0, so emitting them would write no bits
// at all and the stream would come out misaligned.
interface ClOp {
  sym: number;
  extra: number;
  bits: number;
}

function rleCodeLengthSequence(seq: number[]): ClOp[] {
  const ops: ClOp[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 0;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      let left = run;
      while (left >= 11) {
        const take = left > 138 ? 138 : left;
        ops.push({ sym: 18, extra: take - 11, bits: 7 });
        left -= take;
      }
      if (left >= 3) {
        ops.push({ sym: 17, extra: left - 3, bits: 3 });
        left = 0;
      }
      while (left > 0) {
        ops.push({ sym: 0, extra: 0, bits: 0 });
        left--;
      }
      i += run;
    } else {
      ops.push({ sym: v, extra: 0, bits: 0 });
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      let left = run - 1;
      while (left >= 3) {
        const take = left > 6 ? 6 : left;
        ops.push({ sym: 16, extra: take - 3, bits: 2 });
        left -= take;
      }
      while (left > 0) {
        ops.push({ sym: v, extra: 0, bits: 0 });
        left--;
      }
      i += run;
    }
  }
  return ops;
}

// Full analysis of one stream: optimal parse, symbol frequencies,
// Huffman code lengths + canonical codes for all three alphabets, and
// the code-length RLE ops. Shared by deflateZlib (emission) and
// deflateBitCost (exact size prediction without emitting bits).
interface DeflateAnalysis {
  n: number;
  choiceLen: Uint16Array;
  choiceDist: Uint16Array;
  litFreq: number[];
  distFreq: number[];
  litLens: number[];
  distLens: number[];
  litCodes: number[];
  distCodes: number[];
  hlit: number;
  hdist: number;
  hclen: number;
  clLensFull: number[];
  clCodesFull: number[];
  clOps: ClOp[];
}

// Build the refined DP cost model from a previous parse's actual
// Huffman code lengths: literal cost per byte, length-symbol cost
// (+ extra bits) per match length, distance-symbol cost (+ extra
// bits) per distance. Symbols the previous parse never used get
// cost 15 (the maximum code length) so the DP cannot exploit a
// zero cost for a code that does not exist.
function refinedCosts(litLens: number[], distLens: number[]): DpCosts {
  const lit = new Int32Array(256);
  for (let b = 0; b < 256; b++) lit[b] = litLens[b] > 0 ? litLens[b] : 15;
  const lenSym = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const ls = lengthSymbol(l);
    lenSym[l] = (litLens[ls.sym] > 0 ? litLens[ls.sym] : 15) + ls.bits;
  }
  const distSym = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const ds = distanceSymbol(d);
    distSym[d] = (distLens[ds.sym] > 0 ? distLens[ds.sym] : 15) + ds.bits;
  }
  return { lit, lenSym, distSym };
}

// Full analysis of one stream from an already-computed match set:
// optimal parse (pinned tables, or the refined costs when given),
// symbol frequencies, Huffman code lengths + canonical codes for
// all three alphabets, and the code-length RLE ops.
function analyzeFromMatches(
  data: Uint8Array,
  params: DeflateParams,
  bestLen: Uint16Array,
  bestDist: Uint16Array,
  closeLen: Uint16Array,
  closeDist: Uint16Array,
  costs?: DpCosts,
): DeflateAnalysis {
  const n = data.length;
  const { choiceLen, choiceDist } = parseOptimal(
    data,
    bestLen,
    bestDist,
    closeLen,
    closeDist,
    params,
    costs,
  );

  // Symbol frequencies from the parse.
  const litFreq = new Array<number>(286).fill(0);
  const distFreq = new Array<number>(30).fill(0);
  let pos = 0;
  while (pos < n) {
    const l = choiceLen[pos];
    if (l === 0) {
      litFreq[data[pos]]++;
      pos++;
    } else {
      const ls = lengthSymbol(l);
      const ds = distanceSymbol(choiceDist[pos]);
      litFreq[ls.sym]++;
      distFreq[ds.sym]++;
      pos += l;
    }
  }
  litFreq[256]++; // end of block

  // Code lengths (package-merge, max 15). A lone symbol gets a dummy
  // partner of length 1 so the code is complete (Kraft sum 1).
  const litLens = packageMergeLengths(litFreq, 15);
  if (litFreq.filter((f) => f > 0).length === 1) {
    for (let s = 0; s < litLens.length; s++) {
      if (litFreq[s] === 0) {
        litLens[s] = 1;
        break;
      }
    }
  }
  let distLens = packageMergeLengths(distFreq, 15);
  const distUsed = distFreq.filter((f) => f > 0).length;
  if (distUsed === 0) {
    distLens = new Array<number>(30).fill(0);
    distLens[0] = 1;
  } else if (distUsed === 1) {
    for (let s = 0; s < distLens.length; s++) {
      if (distFreq[s] === 0) {
        distLens[s] = 1;
        break;
      }
    }
  }
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);

  // Trim trailing zero lengths for HLIT / HDIST.
  let hlit = 257;
  for (let s = 285; s >= 257; s--) {
    if (litLens[s] > 0) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 29; s >= 0; s--) {
    if (distLens[s] > 0) {
      hdist = s + 1;
      break;
    }
  }

  // Code-length alphabet: frequencies of the code-length symbols
  // that will actually be emitted (from the RLE of the sequence),
  // NOT of the raw length values. A lone used symbol gets a dummy
  // partner of length 1 so the code is complete.
  const seq: number[] = [];
  for (let s = 0; s < hlit; s++) seq.push(litLens[s]);
  for (let s = 0; s < hdist; s++) seq.push(distLens[s]);
  const clOps = rleCodeLengthSequence(seq);
  const clFreq = new Array<number>(19).fill(0);
  for (const op of clOps) clFreq[op.sym]++;
  const clLensFull = packageMergeLengths(clFreq, 7);
  if (clFreq.filter((f) => f > 0).length === 1) {
    for (let s = 0; s < clLensFull.length; s++) {
      if (clFreq[s] === 0) {
        clLensFull[s] = 1;
        break;
      }
    }
  }
  const clCodesFull = canonicalCodes(clLensFull);
  // HCLEN: transmit CL_ORDER entries, trailing zeros trimmed, min 4.
  let hclen = 19;
  while (hclen > 4 && clLensFull[CL_ORDER[hclen - 1]] === 0) hclen--;

  return {
    n,
    choiceLen,
    choiceDist,
    litFreq,
    distFreq,
    litLens,
    distLens,
    litCodes,
    distCodes,
    hlit,
    hdist,
    hclen,
    clLensFull,
    clCodesFull,
    clOps,
  };
}

// Full analysis of one stream: match finding runs once (matches do
// not depend on the cost model), then TWO parses — pass 1 with the
// pinned cost tables, pass 2 with the refined costs from pass 1's
// actual Huffman code lengths (the fixed tables cannot see that a
// common literal costs 3 bits while a rare one costs 14). The parse
// with the smaller exact bit cost wins, so refinement can never
// regress the output.
// `refine` is false for ranking (deflateBitCost): the ranking only
// needs relative sizes, and pass 2 costs a full second parse for
// ranking calls — measured in fix round 4 (brief-fix-04) at ~0.7 s
// for zero ranking change. The final compression (deflateZlib)
// keeps refine true: pass 2 is load-bearing for i003, which falls
// below its baseline without it (665.7 vs 670.3).
function analyzeParse(data: Uint8Array, params: DeflateParams, refine = true): DeflateAnalysis {
  const { bestLen, bestDist, closeLen, closeDist } = findMatches(data, params.chain);
  const pass1 = analyzeFromMatches(data, params, bestLen, bestDist, closeLen, closeDist);
  if (!refine) return pass1;
  const costs = refinedCosts(pass1.litLens, pass1.distLens);
  const pass2 = analyzeFromMatches(data, params, bestLen, bestDist, closeLen, closeDist, costs);
  return analysisBitCost(pass2, data) <= analysisBitCost(pass1, data) ? pass2 : pass1;
}

// Exact size (in bytes) of the zlib stream an analysis would emit:
// header bits + code-length table + data symbols + end of block,
// rounded up to bytes, plus the zlib header (2) and adler32 (4).
function analysisBitCost(a: DeflateAnalysis, data: Uint8Array): number {
  let bits = 1 + 2 + 5 + 5 + 4 + 3 * a.hclen;
  for (const op of a.clOps) bits += a.clLensFull[op.sym] + op.bits;
  let pos = 0;
  while (pos < a.n) {
    const l = a.choiceLen[pos];
    if (l === 0) {
      bits += a.litLens[data[pos]];
      pos++;
    } else {
      const ls = lengthSymbol(l);
      const ds = distanceSymbol(a.choiceDist[pos]);
      bits += a.litLens[ls.sym] + ls.bits;
      bits += a.distLens[ds.sym] + ds.bits;
      pos += l;
    }
  }
  bits += a.litLens[256]; // end of block
  return Math.ceil(bits / 8) + 6; // + zlib header (2) + adler32 (4)
}

// Exact size (in bytes) that deflateZlib would emit for `data` with
// `params`, computed without writing any bits. Used to rank candidate
// filtered streams (filter strategies) by true compressed size: it
// models long matches and the real Huffman costs, which the row-cost
// estimator (flat 9-bit literals, 32-byte match cap) cannot see.
export function deflateBitCost(data: Uint8Array, params: DeflateParams): number {
  return analysisBitCost(analyzeParse(data, params, false), data);
}

// Compress `data` into one zlib stream (header + single dynamic-Huffman
// DEFLATE block + adler32). Returns the full zlib byte stream.
export function deflateZlib(data: Uint8Array, params: DeflateParams): Uint8Array {
  const a = analyzeParse(data, params);
  const n = a.n;
  const { choiceLen, choiceDist } = a;
  const { litLens, distLens, litCodes, distCodes } = a;
  const { hlit, hdist, hclen, clLensFull, clCodesFull, clOps } = a;

  const w = new BitWriter();
  w.writeBits(1, 1); // BFINAL
  w.writeBits(2, 2); // BTYPE = 10 (dynamic Huffman)
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) {
    w.writeBits(clLensFull[CL_ORDER[i]], 3);
  }
  for (const op of clOps) {
    w.writeCode(clCodesFull[op.sym], clLensFull[op.sym]);
    if (op.bits > 0) w.writeBits(op.extra, op.bits);
  }

  // The data symbols.
  let pos = 0;
  while (pos < n) {
    const l = choiceLen[pos];
    if (l === 0) {
      const sym = data[pos];
      w.writeCode(litCodes[sym], litLens[sym]);
      pos++;
    } else {
      const ls = lengthSymbol(l);
      const ds = distanceSymbol(choiceDist[pos]);
      w.writeCode(litCodes[ls.sym], litLens[ls.sym]);
      if (ls.bits > 0) w.writeBits(ls.extra, ls.bits);
      w.writeCode(distCodes[ds.sym], distLens[ds.sym]);
      if (ds.bits > 0) w.writeBits(ds.extra, ds.bits);
      pos += l;
    }
  }
  w.writeCode(litCodes[256], litLens[256]); // end of block

  const deflateBytes = w.finish();
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c; // zlib header: CM=8, CINFO=7, FLEVEL=2, check bits
  out.set(deflateBytes, 2);
  out.set(writeU32BE(adler32(data)), 2 + deflateBytes.length);
  return out;
}

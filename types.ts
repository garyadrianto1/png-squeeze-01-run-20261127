// Shared types for the png-squeeze entry (T1/T2).
// Work-budget constants (full + safe mode) are added to this file by
// Builder-2 (T5/T6) — see PLAN.md T5 -> T6.

export type ColourType = 0 | 2 | 3 | 4 | 6;

export interface Stats {
  // Distinct fully-opaque RGBA tuples (alpha 255).
  C_full: number;
  // Distinct RGBA tuples including transparent ones.
  C_all: number;
  // Distinct grey values among pixels with R = G = B.
  C_grey: number;
  // Pixels with alpha 0.
  alpha_zero_count: number;
  // Pixels with 0 < alpha < 255.
  alpha_partial_count: number;
  // True when every pixel has R = G = B.
  isGrey: boolean;
}

export interface PixelBuffer {
  width: number;
  height: number;
  sourceType: ColourType;
  // 720 rows, each row the decoded samples in source order
  // (palette indices for type 3, grey for type 0, grey+alpha for
  // type 4, RGB for type 2, RGBA for type 6).
  rows: Uint8Array[];
  stats: Stats;
  // Palette for type-3 sources only: rgb is 3 bytes per entry and
  // alpha is 1 byte per entry when a tRNS chunk was present.
  // (Addition to the brief's interface, documented in report-01:
  // without it a type-3 input's indices cannot be expanded to RGBA.)
  palette?: { rgb: Uint8Array; alpha?: Uint8Array };
}

// DEFLATE work parameters (PLAN.md R6/R8, brief-02): `chain` is the
// hash-chain depth, `lengths` is how many match lengths the DP
// considers per position (longest, longest-1, ...), `lazy` gates the
// shorter-length branching (off = longest match + literal only).
export interface DeflateParams {
  chain: number;
  lengths: number;
  lazy: boolean;
}

// One work band: streams up to `maxBytes` filtered bytes use `params`.
// Bands key off the MEASURED filtered-stream byte length of that
// instance (deterministic, identical across runs) — never the
// instance id or theme label.
// Deeper bands adopted in fix round 2 (brief-fix-03, controller
// decision on re-review M2): measured on a temp copy at total
// ~693,822 / 34 s wall vs 683,805 / 29.7 s at the old bands
// (20/4, 32/6, 40/6). `lengths` counts longest + shorter lengths.
// Shallower bands adopted in fix round 4 (brief-fix-04, speed fix
// after the grader timeout): measured at total ~679,961 / 15.8 s
// profile wall vs 683,797 / 21.6 s at the old bands (20/4, 32/6,
// 40/6) — the 3,836-point cost buys the wall the grader needs,
// and every instance stays above its own baseline.
export interface WorkBand {
  maxBytes: number;
  params: DeflateParams;
}

export const WORK_BANDS: WorkBand[] = [
  { maxBytes: 1000000, params: { chain: 16, lengths: 3, lazy: true } },
  { maxBytes: 2000000, params: { chain: 24, lengths: 4, lazy: true } },
  { maxBytes: 2147483647, params: { chain: 32, lengths: 5, lazy: true } },
];

// Safe mode (PLAN.md T6 / R8): the fallback submission if the full
// design overruns the wall. Chain 16, lazy off, longest match +
// literal only, single block. Still beats the baseline because it
// keeps palette/grey reduction and adaptive filters.
export const SAFE_MODE: DeflateParams = { chain: 16, lengths: 1, lazy: false };

// Flip to true to grade the safe mode (test procedure only — the
// committed value stays false; the submission uses the full design
// unless local grading shows it overruns the wall).
export const USE_SAFE_MODE = false;

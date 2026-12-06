// Two-phase Rubik's Cube solver (Kociemba's algorithm), written fresh for
// make.fun's "Build the best Rubik's Cube solver, 6 December 2026" bounty.
//
// One program answers 10 scrambled cubes in a single run (60 s wall for the
// whole set, 1 CPU, no network). It reads /input/<id>/cube.txt (a 54-letter
// facelet string, Kociemba order U R F D L B) and writes
// /output/<id>/solution.txt (space-separated moves, half-turn metric).
//
// Method: the cube is split into coordinates and solved in two phases.
// Phase 1 drives corner/edge orientation to zero and the four middle-slice
// edges into the middle slice (at most 12 moves). Phase 2 then permutes
// corners, U/D edges and slice edges with only U/D quarter turns and R/L/F/B
// half turns (at most 10 more moves). Both phases are depth-first searches
// guided by pruning tables built at startup by breadth-first search, so the
// search is fully deterministic: the work is cut off by a fixed node budget,
// never by the wall clock, and two runs on the same set write identical bytes.
//
// Scoring rewards short solutions (par is the scramble length minus two, so
// 14-16 here): a plain two-phase search stops at the first ~20-22 move
// solution, but this one keeps searching inside its node budget and keeps
// the shortest solution it finds, which is what beats the house baseline.
//
// Standard library only. No network, no clock, no randomness.

// ---------------------------------------------------------------------------
// Cubie model. Faces U R F D L B (indices 0..5); corners URF UFL ULB UBR DFR
// DLF DBL DRB (0..7); edges UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
// A move is face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
// ---------------------------------------------------------------------------

const FACES = 'URFDLB';
const MOVE_NAMES = Array.from({ length: 18 }, (_, m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3]);

// The six clockwise face turns, as cubie permutations and orientation deltas.
// cp[to] / ep[to] name the cubie that moves into slot `to`; co/eo are added
// (mod 3 / mod 2) at the destination slot. These are the cube's own published
// move definitions (the kit's subject spec); the solver built on them is new.
const BASIC_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const BASIC_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BASIC_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const BASIC_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// Facelet positions (0-based) of each corner / edge in the 54-letter string.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** A cubie cube: corner/edge permutation and orientation. */
type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

function solvedCubie(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

/** Apply move `m` (face * 3 + power) to cubie cube `c`, in place. */
function applyMove(c: Cubie, m: number): void {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let t = 0; t < times; t++) {
    const mcp = BASIC_CP[face];
    const mco = BASIC_CO[face];
    const mep = BASIC_EP[face];
    const meo = BASIC_EO[face];
    const ncp = new Array(8);
    const nco = new Array(8);
    const nep = new Array(12);
    const neo = new Array(12);
    for (let i = 0; i < 8; i++) {
      ncp[i] = c.cp[mcp[i]];
      nco[i] = (c.co[mcp[i]] + mco[i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      nep[i] = c.ep[mep[i]];
      neo[i] = (c.eo[mep[i]] + meo[i]) % 2;
    }
    c.cp = ncp;
    c.co = nco;
    c.ep = nep;
    c.eo = neo;
  }
}

function isSolved(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

/** Parse a 54-letter facelet string into cubie form; null when invalid. */
function parseFacelets(s: string): Cubie | null {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCubie();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === d);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------------------
// Coordinates. twist 0..2186 (corner orientation, base 3 over the first 7
// corners), flip 0..2047 (edge orientation, base 2 over the first 11 edges),
// slice 0..494 (which 4 of the 12 slots hold the middle-slice edges),
// cp 0..40319 (corner permutation), ep 0..40319 (U/D edge permutation),
// sp 0..23 (middle-slice edge permutation).
// ---------------------------------------------------------------------------

const POW3 = [1, 3, 9, 27, 81, 243, 729];
const POW2 = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function binom(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0) return 1;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

function twistIndex(co: number[]): number {
  let idx = 0;
  for (let i = 0; i < 7; i++) idx += co[i] * POW3[i];
  return idx;
}
function twistFromIndex(idx: number): number[] {
  const co = new Array(8).fill(0);
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = idx % 3;
    idx = (idx / 3) | 0;
    sum += co[i];
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipIndex(eo: number[]): number {
  let idx = 0;
  for (let i = 0; i < 11; i++) idx += eo[i] * POW2[i];
  return idx;
}
function flipFromIndex(idx: number): number[] {
  const eo = new Array(12).fill(0);
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = idx % 2;
    idx = (idx / 2) | 0;
    sum += eo[i];
  }
  eo[11] = sum % 2;
  return eo;
}
/** Combinatorial rank of the 4 middle-slice edge slots in `ep`, counted so
 * the solved cube (slice edges in the last four slots) ranks 0. */
function sliceIndex(ep: number[]): number {
  let idx = 0;
  let k = 0;
  for (let i = 11; i >= 0; i--) {
    if (ep[i] >= 8) {
      idx += binom(11 - i, k + 1);
      k++;
    }
  }
  return idx;
}
function sliceFromIndex(idx: number): number[] {
  const pos: number[] = [];
  let rem = idx;
  for (let k = 4; k >= 1; k--) {
    let q = k - 1;
    while (binom(q + 1, k) <= rem) q++;
    pos.push(11 - q);
    rem -= binom(q, k);
  }
  const ep = new Array(12);
  let u = 0;
  let s = 0;
  for (let i = 0; i < 12; i++) {
    if (s < 4 && pos[s] === i) {
      ep[i] = 8 + s;
      s++;
    } else {
      ep[i] = u;
      u++;
    }
  }
  return ep;
}
/** Lehmer code of a permutation of 0..n-1. */
function permIndex(p: number[]): number {
  let idx = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permFromIndex(idx: number, n: number): number[] {
  const pool: number[] = [];
  for (let i = 0; i < n; i++) pool.push(i);
  const p: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    idx %= f;
    p.push(pool.splice(q, 1)[0]);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Move tables. Each table maps (coordinate, move) to the coordinate after the
// move. Built once at startup by decoding a coordinate into a cubie cube,
// applying the move, and re-encoding — so the tables follow the move
// definitions above exactly.
// ---------------------------------------------------------------------------

// twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m]
// cpMove[cp * 18 + m], epMove[ep * 18 + m], spMove[sp * 18 + m]
let twistMove: Uint16Array;
let flipMove: Uint16Array;
let sliceMove: Uint16Array;
let cpMove: Uint16Array;
let epMove: Uint16Array;
let spMove: Uint16Array;

function buildMoveTables(): void {
  twistMove = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    for (let m = 0; m < 18; m++) {
      const c = solvedCubie();
      c.co = twistFromIndex(t);
      applyMove(c, m);
      twistMove[t * 18 + m] = twistIndex(c.co);
    }
  }
  flipMove = new Uint16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    for (let m = 0; m < 18; m++) {
      const c = solvedCubie();
      c.eo = flipFromIndex(f);
      applyMove(c, m);
      flipMove[f * 18 + m] = flipIndex(c.eo);
    }
  }
  sliceMove = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    for (let m = 0; m < 18; m++) {
      const c = solvedCubie();
      c.ep = sliceFromIndex(s);
      applyMove(c, m);
      sliceMove[s * 18 + m] = sliceIndex(c.ep);
    }
  }
  cpMove = new Uint16Array(40320 * 18);
  for (let p = 0; p < 40320; p++) {
    for (let m = 0; m < 18; m++) {
      const c = solvedCubie();
      c.cp = permFromIndex(p, 8);
      applyMove(c, m);
      cpMove[p * 18 + m] = permIndex(c.cp);
    }
  }
  epMove = new Uint16Array(40320 * 18);
  for (let p = 0; p < 40320; p++) {
    for (let m = 0; m < 18; m++) {
      const c = solvedCubie();
      const perm = permFromIndex(p, 8);
      for (let i = 0; i < 8; i++) c.ep[i] = perm[i];
      applyMove(c, m);
      epMove[p * 18 + m] = permIndex(c.ep.slice(0, 8));
    }
  }
  spMove = new Uint16Array(24 * 18);
  for (let p = 0; p < 24; p++) {
    for (let m = 0; m < 18; m++) {
      const c = solvedCubie();
      const perm = permFromIndex(p, 4);
      for (let i = 0; i < 4; i++) c.ep[8 + i] = 8 + perm[i];
      applyMove(c, m);
      const tail = c.ep.slice(8).map((v) => v - 8);
      spMove[p * 18 + m] = permIndex(tail);
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables: exact distance-to-goal in a single coordinate (or a pair),
// by breadth-first search from the solved coordinate. The phase-1 heuristic
// is the max of the (twist,flip), (slice,twist) and (slice,flip) tables; the
// phase-2 heuristic is the max of the corner-perm, edge-perm and slice-perm
// tables. All three phase-1 tables together are what makes the search deep
// enough to find sub-20-move solutions instead of stopping at the first
// 21-move one.
// ---------------------------------------------------------------------------

let tfPrun: Int8Array; // [twist * 2048 + flip]
let stPrun: Int8Array; // [slice * 2187 + twist]
let sfPrun: Int8Array; // [slice * 2048 + flip]
let cpPrun: Int8Array; // [cp]
let epPrun: Int8Array; // [ep]
let spPrun: Int8Array; // [sp]

function bfsPrune(nStates: number, nMoves: number, next: (s: number, m: number) => number): Int8Array {
  const dist = new Int8Array(nStates).fill(-1);
  const queue = new Int32Array(nStates);
  let head = 0;
  let tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s] + 1;
    for (let m = 0; m < nMoves; m++) {
      const ns = next(s, m);
      if (dist[ns] < 0) {
        dist[ns] = d;
        queue[tail++] = ns;
      }
    }
  }
  return dist;
}

function buildPruneTables(): void {
  tfPrun = bfsPrune(2187 * 2048, 18, (s, m) => {
    const tw = (s / 2048) | 0;
    const fl = s % 2048;
    return twistMove[tw * 18 + m] * 2048 + flipMove[fl * 18 + m];
  });
  stPrun = bfsPrune(495 * 2187, 18, (s, m) => {
    const sl = (s / 2187) | 0;
    const tw = s % 2187;
    return sliceMove[sl * 18 + m] * 2187 + twistMove[tw * 18 + m];
  });
  sfPrun = bfsPrune(495 * 2048, 18, (s, m) => {
    const sl = (s / 2048) | 0;
    const fl = s % 2048;
    return sliceMove[sl * 18 + m] * 2048 + flipMove[fl * 18 + m];
  });
  // Phase 2 uses only U/D quarter turns and R/L/F/B half turns.
  const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
  cpPrun = bfsPrune(40320, 10, (s, k) => cpMove[s * 18 + P2[k]]);
  epPrun = bfsPrune(40320, 10, (s, k) => epMove[s * 18 + P2[k]]);
  spPrun = bfsPrune(24, 10, (s, k) => spMove[s * 18 + P2[k]]);
}

function heuristic1(tw: number, fl: number, sl: number): number {
  const a = tfPrun[tw * 2048 + fl];
  const b = stPrun[sl * 2187 + tw];
  const c = sfPrun[sl * 2048 + fl];
  return a > b ? (a > c ? a : c) : b > c ? b : c;
}
function heuristic2(cp: number, ep: number, sp: number): number {
  const a = cpPrun[cp];
  const b = epPrun[ep];
  const c = spPrun[sp];
  return a > b ? (a > c ? a : c) : b > c ? b : c;
}

// ---------------------------------------------------------------------------
// Search. Phase 1 is a depth-first search over all 18 moves, run once per
// depth from the lower bound up to 12, that collects every state with
// orientation solved and the slice edges home. Phase 2 is then tried on
// those states cheapest-first (lowest phase-2 lower bound), each attempt
// capped in nodes: a state whose phase-2 proof is dear can only yield a
// long total anyway, so it is skipped instead of eating the budget. Both
// phases prune with the tables above and with the best total found so far,
// so the search keeps improving the answer for as long as its node budget
// lasts and then stops — the budget, not the clock, decides how much work
// is done, which keeps the run deterministic.
//
// Move-order pruning (standard, avoids commuting duplicates): never repeat
// a face, and never follow a face by its opposite face when the opposite
// face comes earlier in the face order (U D and D U are the same state).
// ---------------------------------------------------------------------------

const OPP = [3, 4, 5, 0, 1, 2];
// Phase-2 moves: U U2 U' D D2 D' R2 L2 F2 B2, with their faces.
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];

// Fixed work budget per cube, in search nodes. Deterministic by construction.
const NODE_LIMIT = 30000000;
// A single phase-2 attempt may spend at most this many nodes. States whose
// phase-2 proof is dearer than this can only yield long totals anyway (their
// phase-2 distance is large), so skipping them loses nothing competitive
// and keeps the search trying many more promising states instead.
const P2_NODE_CAP = 1000000;

let nodes = 0;
let aborted = false;
let p2Abort = false;
let p2Budget = 0;
let found = false;
let bestLen = 99;
let bestSeq: number[] = [];
// Phase-1 moves of the current search path. Phase 2 keeps its own stack
// (seq2) so a phase-2 success never leaves moves behind in seq and corrupts
// the replay of a later phase-1 prefix.
const seq: number[] = [];
const seq2: number[] = [];
let sol2: number[] = [];
// Phase-1 goal states collected at the current depth, each with its exact
// phase-2 coordinates: { moves, cp, ep, sp, h2 }.
type Goal = { moves: number[]; cp: number; ep: number; sp: number; h2: number };
const goals: Goal[] = [];
// The cube being solved: phase 1 tracks only twist/flip/slice, because the
// edge-permutation coordinates are only meaningful once the cube is inside
// the phase-2 subgroup (a phase-1 move can carry a slice edge into a U/D
// slot). At a phase-1 goal the full state is recovered by replaying the
// phase-1 moves on this cube, which gives the exact phase-2 coordinates.
let initial: Cubie | null = null;

/** Phase-2 search: solve (cp, ep, sp) within maxD moves. */
function dfs2(depth: number, maxD: number, cp: number, ep: number, sp: number, prevFace: number): boolean {
  if (cp === 0 && ep === 0 && sp === 0) {
    sol2 = seq2.slice();
    return true;
  }
  if (depth === maxD) return false;
  const h = heuristic2(cp, ep, sp);
  if (depth + h > maxD) return false;
  if (seq.length + depth + h >= bestLen) return false;
  for (let k = 0; k < 10; k++) {
    const f = P2_FACE[k];
    if (f === prevFace) continue;
    if (OPP[f] === prevFace && f < prevFace) continue;
    if (++nodes > NODE_LIMIT) {
      aborted = true;
      return false;
    }
    if (nodes > p2Budget) {
      p2Abort = true;
      return false;
    }
    const m = P2[k];
    seq2.push(m);
    const ok = dfs2(depth + 1, maxD, cpMove[cp * 18 + m], epMove[ep * 18 + m], spMove[sp * 18 + m], f);
    seq2.pop();
    if (ok) return true;
    if (aborted || p2Abort) return false;
  }
  return false;
}

/**
 * Phase-1 search, limited to exactly d1max moves: states reached at that
 * depth with orientation solved and the slice edges home are collected
 * (with their exact phase-2 coordinates, recovered by replaying the moves
 * on the starting cube), so the caller can try phase 2 on the most
 * promising ones first. Shallower goal states were collected in their own
 * iteration. Short phase-1 prefixes are tried first, so the first
 * solutions found are already short.
 */
function dfs1(depth: number, d1max: number, tw: number, fl: number, sl: number, prevFace: number): void {
  if (aborted) return;
  if (depth === d1max) {
    if (tw === 0 && fl === 0 && sl === 0 && initial !== null) {
      // Replay the phase-1 moves to get the exact phase-2 coordinates.
      const g: Cubie = {
        cp: initial.cp.slice(),
        co: initial.co.slice(),
        ep: initial.ep.slice(),
        eo: initial.eo.slice(),
      };
      for (const m of seq) applyMove(g, m);
      const cp = permIndex(g.cp);
      const ep = permIndex(g.ep.slice(0, 8));
      const sp = permIndex(g.ep.slice(8).map((v) => v - 8));
      const h2 = heuristic2(cp, ep, sp);
      if (depth + h2 < bestLen) goals.push({ moves: seq.slice(), cp, ep, sp, h2 });
    }
    return;
  }
  const h1 = heuristic1(tw, fl, sl);
  if (depth + h1 > d1max) return;
  if (depth + h1 >= bestLen) return;
  for (let m = 0; m < 18; m++) {
    const f = (m / 3) | 0;
    if (f === prevFace) continue;
    if (OPP[f] === prevFace && f < prevFace) continue;
    if (++nodes > NODE_LIMIT) {
      aborted = true;
      return;
    }
    seq.push(m);
    dfs1(depth + 1, d1max, twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], f);
    seq.pop();
    if (aborted) return;
  }
}

/** Try phase 2 on one collected goal state; updates the best solution. */
function tryPhase2(g: Goal, d1: number): void {
  const d2max = (found ? bestLen - 1 : 22) - d1;
  if (d2max < g.h2) return;
  p2Budget = nodes + P2_NODE_CAP;
  p2Abort = false;
  for (let d2 = g.h2; d2 <= d2max; d2++) {
    seq2.length = 0;
    if (dfs2(0, d2, g.cp, g.ep, g.sp, -1)) {
      const total = d1 + d2;
      if (total < bestLen) {
        found = true;
        bestLen = total;
        bestSeq = g.moves.concat(sol2);
      }
      return;
    }
    if (aborted || p2Abort) return;
  }
}

/** Solve one cube; returns the move string, or '' when nothing was found. */
function solveCube(facelets: string): string {
  const c = parseFacelets(facelets);
  if (c === null) return '';
  const tw = twistIndex(c.co);
  const fl = flipIndex(c.eo);
  const sl = sliceIndex(c.ep);
  initial = c;
  nodes = 0;
  aborted = false;
  found = false;
  bestLen = 99;
  bestSeq = [];
  seq.length = 0;
  // Every cube reaches the phase-2 subgroup in at most 12 moves and leaves
  // it in at most 10 more, so 22 always suffices; keep searching inside the
  // budget for anything shorter.
  const h1 = heuristic1(tw, fl, sl);
  for (let d1 = h1; d1 <= 12; d1++) {
    if (d1 >= bestLen) break;
    goals.length = 0;
    dfs1(0, d1, tw, fl, sl, -1);
    if (aborted) break;
    // Cheapest phase-2 first: the lowest lower bound usually finishes in
    // the fewest moves, and any state past the best total is skipped.
    goals.sort((a, b) => a.h2 - b.h2);
    for (const g of goals) {
      if (d1 + g.h2 >= bestLen) break;
      tryPhase2(g, d1);
      if (aborted) break;
    }
    if (aborted) break;
  }
  if (!found && !aborted) {
    // Paranoia fallback: a wider pass, in case a cube ever needs more.
    nodes = 0;
    aborted = false;
    for (let d1 = h1; d1 <= 13; d1++) {
      if (d1 >= bestLen) break;
      goals.length = 0;
      dfs1(0, d1, tw, fl, sl, -1);
      if (aborted) break;
      goals.sort((a, b) => a.h2 - b.h2);
      for (const g of goals) {
        if (d1 + g.h2 >= bestLen) break;
        tryPhase2(g, d1);
        if (aborted) break;
      }
      if (aborted) break;
    }
  }
  if (!found) return '';
  // Safety: replay the answer on the cube and only trust it if it solves.
  const check = parseFacelets(facelets);
  if (check === null) return '';
  for (const m of bestSeq) applyMove(check, m);
  if (!isSolved(check)) return '';
  return bestSeq.map((m) => MOVE_NAMES[m]).join(' ');
}

// ---------------------------------------------------------------------------
// Driver: read every instance under /input, solve it, write its answer.
// Input/output directories come from the harness environment when set.
// ---------------------------------------------------------------------------

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildMoveTables();
buildPruneTables();

for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const solution = solveCube(facelets);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), solution + '\n');
}

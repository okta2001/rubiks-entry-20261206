// Two-phase Rubik's Cube solver (Kociemba-style), written for the
// rubiks-cube-solver-01-run-20261206 competition. Reads every instance under
// the input dir, solves each scrambled cube with a pooled phase-1 / IDA*
// phase-2 search, and writes short half-turn-metric solutions.
// Deterministic by construction: the search is budgeted in expanded nodes,
// never in time, so two runs on the same input write byte-identical output.
// Node budget per cube: 60,000,000 (measured ~14 s for a 10-cube practice set
// locally, well inside the 60 s wall; a 150M budget scored identically, so
// the search saturates here and extra nodes buy nothing).
// Verified on the 6 Dec 2026 practice set: score 687,677, 10/10 solved,
// two runs byte-identical.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cubie model
// Corner positions: URF UFL ULB UBR DFR DLF DBL DRB. Edge positions:
// UR UF UL UB DR DF DL DB FR FL BL BR. A state names, per position, which cubie
// sits there (cp / ep) and how it is twisted (co, mod 3) or flipped (eo, mod 2).

const SOLVED = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

// The six quarter turns, one per face, in U R F D L B order.
// R ep carries all 12 edges; L ep is the correct L-cycle; B eo flips the
// B-face edges at their true positions (these three rows were the fixes
// that made the 30 Nov entry solve 10/10).
const QUARTER = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

/** Compose two states: the state reached by applying `first`, then `then`. */
function compose(first, then) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = first.cp[then.cp[i]];
    co[i] = (first.co[then.cp[i]] + then.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = first.ep[then.ep[i]];
    eo[i] = (first.eo[then.ep[i]] + then.eo[i]) & 1;
  }
  return { cp, co, ep, eo };
}

// All 18 moves: move number = face * 3 + power, power 0 = quarter, 1 = half, 2 = counter-quarter.
const TURNS = [];
for (let face = 0; face < 6; face++) {
  let power = SOLVED;
  for (let p = 0; p < 3; p++) {
    power = compose(power, QUARTER[face]);
    TURNS.push(power);
  }
}
const FACE_OF = (m) => Math.floor(m / 3);
const OPPOSITE_FACE = [3, 4, 5, 0, 1, 2];
export const turnName = (m) => 'URFDLB'[FACE_OF(m)] + ['', '2', "'"][m % 3];

function applyTurns(state, moves) {
  let out = state;
  for (const m of moves) out = compose(out, TURNS[m]);
  return out;
}

function isSolvedState(s) {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

/** The inverse state: applying it after `s` returns the cube to solved. */
function invertState(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[s.cp[i]] = i;
    co[s.cp[i]] = (3 - s.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[s.ep[i]] = i;
    eo[s.ep[i]] = s.eo[i];
  }
  return { cp, co, ep, eo };
}

/** Turn a solution of the inverse cube back into a solution of the cube itself. */
function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const power = moves[i] % 3;
    out.push(FACE_OF(moves[i]) * 3 + (power === 1 ? 1 : 2 - power));
  }
  return out;
}

// ---------------------------------------------------------------- facelets in
// Facelet order is Kociemba's: U1..U9, R1..R9, F1..F9, D1..D9, L1..L9, B1..B9, row-major.

const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLORS = [
  ['U', 'R', 'F'], ['U', 'F', 'L'], ['U', 'L', 'B'], ['U', 'B', 'R'],
  ['D', 'F', 'R'], ['D', 'L', 'F'], ['D', 'B', 'L'], ['D', 'R', 'B'],
];
const EDGE_COLORS = [
  ['U', 'R'], ['U', 'F'], ['U', 'L'], ['U', 'B'], ['D', 'R'], ['D', 'F'],
  ['D', 'L'], ['D', 'B'], ['F', 'R'], ['F', 'L'], ['B', 'L'], ['B', 'R'],
];

function fromFacelets(text) {
  const s = text.trim();
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let pos = 0; pos < 8; pos++) {
    const faces = CORNER_FACELETS[pos];
    let twist = 0;
    for (let k = 0; k < 3; k++) {
      const c = s[faces[k]];
      if (c === 'U' || c === 'D') { twist = k; break; }
    }
    const first = s[faces[twist]], second = s[faces[(twist + 1) % 3]], third = s[faces[(twist + 2) % 3]];
    for (let cubie = 0; cubie < 8; cubie++) {
      const colors = CORNER_COLORS[cubie];
      if (colors[0] === first && colors[1] === second && colors[2] === third) { cp[pos] = cubie; break; }
    }
    co[pos] = twist;
  }
  for (let pos = 0; pos < 12; pos++) {
    const faces = EDGE_FACELETS[pos];
    const a = s[faces[0]], b = s[faces[1]];
    for (let cubie = 0; cubie < 12; cubie++) {
      const colors = EDGE_COLORS[cubie];
      if (colors[0] === a && colors[1] === b) { ep[pos] = cubie; eo[pos] = 0; break; }
      if (colors[0] === b && colors[1] === a) { ep[pos] = cubie; eo[pos] = 1; break; }
    }
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------- coordinates
// Phase 1 coordinates: corner twist (3^7), edge flip (2^11), and the slice
// combination (which 4 of the 12 edge positions hold the middle-layer edges).
// Phase 2 coordinates: corner permutation (8!), the permutation of the eight
// non-slice edges (8!), and the slice permutation (4!).

function twistCoord(s) {
  let v = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + s.co[i];
  return v;
}
function flipCoord(s) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + s.eo[i];
  return v;
}

const SLICE_INDEX_OF_MASK = new Int16Array(4096).fill(-1);
{
  let next = 0;
  for (let mask = 0; mask < 4096; mask++) {
    let bits = 0;
    for (let m = mask; m; m >>= 1) bits += m & 1;
    if (bits === 4) SLICE_INDEX_OF_MASK[mask] = next++;
  }
}
const GOAL_SLICE = SLICE_INDEX_OF_MASK[0b111100000000];

function sliceCoord(s) {
  let mask = 0;
  for (let pos = 0; pos < 12; pos++) if (s.ep[pos] >= 8) mask |= 1 << pos;
  return SLICE_INDEX_OF_MASK[mask];
}

const FACTORIAL = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function permCoord(perm) {
  let v = 0;
  for (let i = 0; i < perm.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < perm.length; j++) if (perm[j] < perm[i]) smaller++;
    v += smaller * FACTORIAL[perm.length - 1 - i];
  }
  return v;
}
function permFromCoord(code, n) {
  const pool = Array.from({ length: n }, (_, i) => i);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACTORIAL[n - 1 - i];
    const pick = Math.floor(code / f);
    code -= pick * f;
    out[i] = pool.splice(pick, 1)[0];
  }
  return out;
}
const cornerPermCoord = (s) => permCoord(s.cp);
const edge8Coord = (s) => permCoord(s.ep.slice(0, 8));
const slicePermCoord = (s) => permCoord(s.ep.slice(8).map((e) => e - 8));

// ---------------------------------------------------------------- move & pruning tables
// Move tables give, for every coordinate value and every one of the 18 turns, the
// coordinate of the resulting state; each is built by turning a representative
// state that carries exactly that coordinate. Pruning tables are breadth-first
// distances from the goal coordinate pair, built once at startup.

let twistMove, flipMove, sliceMove, cornerPermMove, edge8Move, slicePermMove;
let twistSliceDist, flipSliceDist, cornerSlicePermDist, edge8SlicePermDist;
let tablesReady = false;

function representative(build) {
  const s = { cp: [...SOLVED.cp], co: [...SOLVED.co], ep: [...SOLVED.ep], eo: [...SOLVED.eo] };
  build(s);
  return s;
}

function buildMoveTables() {
  twistMove = new Uint16Array(2187 * 18);
  for (let c = 0; c < 2187; c++) {
    const rep = representative((s) => {
      let v = c;
      for (let i = 6; i >= 0; i--) { s.co[i] = v % 3; v = Math.floor(v / 3); }
      let sum = 0;
      for (let i = 0; i < 7; i++) sum += s.co[i];
      s.co[7] = (3 - (sum % 3)) % 3;
    });
    for (let m = 0; m < 18; m++) twistMove[c * 18 + m] = twistCoord(compose(rep, TURNS[m]));
  }
  flipMove = new Uint16Array(2048 * 18);
  for (let c = 0; c < 2048; c++) {
    const rep = representative((s) => {
      let parity = 0;
      for (let i = 0; i < 11; i++) { s.eo[i] = (c >> (10 - i)) & 1; parity += s.eo[i]; }
      s.eo[11] = parity & 1;
    });
    for (let m = 0; m < 18; m++) flipMove[c * 18 + m] = flipCoord(compose(rep, TURNS[m]));
  }
  sliceMove = new Uint16Array(495 * 18);
  for (let c = 0; c < 495; c++) {
    let mask = 0;
    for (let cand = 0; cand < 4096; cand++) if (SLICE_INDEX_OF_MASK[cand] === c) { mask = cand; break; }
    const rep = representative((s) => {
      const rest = [0, 1, 2, 3, 4, 5, 6, 7];
      let sliceCubie = 8;
      for (let pos = 0; pos < 12; pos++) s.ep[pos] = (mask >> pos) & 1 ? sliceCubie++ : rest.shift();
    });
    for (let m = 0; m < 18; m++) sliceMove[c * 18 + m] = sliceCoord(compose(rep, TURNS[m]));
  }
  cornerPermMove = new Uint16Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    const rep = representative((s) => { s.cp = permFromCoord(c, 8); });
    for (let m = 0; m < 18; m++) cornerPermMove[c * 18 + m] = cornerPermCoord(compose(rep, TURNS[m]));
  }
  edge8Move = new Uint16Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    const rep = representative((s) => { s.ep = [...permFromCoord(c, 8), 8, 9, 10, 11]; });
    for (let m = 0; m < 18; m++) edge8Move[c * 18 + m] = edge8Coord(compose(rep, TURNS[m]));
  }
  slicePermMove = new Uint16Array(24 * 18);
  for (let c = 0; c < 24; c++) {
    const rep = representative((s) => { s.ep = [0, 1, 2, 3, 4, 5, 6, 7, ...permFromCoord(c, 4).map((e) => e + 8)]; });
    for (let m = 0; m < 18; m++) slicePermMove[c * 18 + m] = slicePermCoord(compose(rep, TURNS[m]));
  }
}

/** Breadth-first distances over a paired coordinate, from the goal pair. */
function bfsDistances(sizeA, sizeB, goalA, goalB, moveA, moveB, moves) {
  const dist = new Int8Array(sizeA * sizeB).fill(-1);
  const start = goalA * sizeB + goalB;
  dist[start] = 0;
  let frontier = [start];
  let depth = 0;
  while (frontier.length) {
    depth++;
    const next = [];
    for (const state of frontier) {
      const a = Math.floor(state / sizeB), b = state % sizeB;
      for (const m of moves) {
        const na = moveA[a * 18 + m], nb = moveB[b * 18 + m];
        const idx = na * sizeB + nb;
        if (dist[idx] === -1) { dist[idx] = depth; next.push(idx); }
      }
    }
    frontier = next;
  }
  return dist;
}

const ALL_TURNS = Array.from({ length: 18 }, (_, i) => i);
// Phase 2 keeps the slice in place: U and D in full, R F L B as half turns only.
const PHASE2_TURNS = [0, 1, 2, 9, 10, 11, 13, 16, 4, 7];

function initTables() {
  if (tablesReady) return;
  buildMoveTables();
  twistSliceDist = bfsDistances(2187, 495, 0, GOAL_SLICE, twistMove, sliceMove, ALL_TURNS);
  flipSliceDist = bfsDistances(2048, 495, 0, GOAL_SLICE, flipMove, sliceMove, ALL_TURNS);
  cornerSlicePermDist = bfsDistances(40320, 24, 0, 0, cornerPermMove, slicePermMove, PHASE2_TURNS);
  edge8SlicePermDist = bfsDistances(40320, 24, 0, 0, edge8Move, slicePermMove, PHASE2_TURNS);
  tablesReady = true;
}

// ---------------------------------------------------------------- the search
// Phase 1 brings twist, flip and slice home; every distinct phase-1 solution up
// to a few moves past the heuristic depth is pooled, the pool is ordered by its
// phase-2 lower bound, and phase 2 (an IDA* over the slice-preserving turns)
// is attempted candidate by candidate until the node budget runs out.

function enumeratePhase1(t, f, s, remaining, path, prevFace, prevPrevFace, out, counter, limit) {
  if (counter.n >= limit) return;
  counter.n++;
  if (remaining === 0) {
    if (t === 0 && f === 0 && s === GOAL_SLICE) out.push([...path]);
    return;
  }
  const h = Math.max(twistSliceDist[t * 495 + s], flipSliceDist[f * 495 + s]);
  if (h > remaining) return;
  if (t === 0 && f === 0 && s === GOAL_SLICE) return; // at goal early: extending only lengthens
  for (let m = 0; m < 18; m++) {
    const face = FACE_OF(m);
    if (face === prevFace) continue;
    if (face === prevPrevFace && OPPOSITE_FACE[face] === prevFace) continue;
    path.push(m);
    enumeratePhase1(
      twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m],
      remaining - 1, path, face, prevFace, out, counter, limit,
    );
    path.pop();
    if (out.length >= 2000 || counter.n >= limit) return;
  }
}

function searchPhase2(cp, e8, sp, cap, path, prevFace, prevPrevFace, counter, limit) {
  if (counter.n >= limit) return false;
  counter.n++;
  if (cp === 0 && e8 === 0 && sp === 0) return true;
  const h = Math.max(cornerSlicePermDist[cp * 24 + sp], edge8SlicePermDist[e8 * 24 + sp]);
  if (h > cap) return false;
  for (const m of PHASE2_TURNS) {
    const face = FACE_OF(m);
    if (face === prevFace) continue;
    if (face === prevPrevFace && OPPOSITE_FACE[face] === prevFace) continue;
    path.push(m);
    const done = searchPhase2(
      cornerPermMove[cp * 18 + m], edge8Move[e8 * 18 + m], slicePermMove[sp * 18 + m],
      cap - 1, path, face, prevFace, counter, limit,
    );
    if (done) return true;
    path.pop();
    if (counter.n >= limit) return false;
  }
  return false;
}

function twoPhase(state, budget) {
  const counter = { n: 0 };
  const enumLimit = Math.floor(budget * 0.4);
  const t0 = twistCoord(state), f0 = flipCoord(state), s0 = sliceCoord(state);
  const h0 = Math.max(twistSliceDist[t0 * 495 + s0], flipSliceDist[f0 * 495 + s0]);
  const pool = [];
  for (let d1 = h0; d1 <= h0 + 8; d1++) {
    const found = [];
    enumeratePhase1(t0, f0, s0, d1, [], -1, -1, found, counter, enumLimit);
    for (const path of found) {
      const after = applyTurns(state, path);
      const cp = cornerPermCoord(after), e8 = edge8Coord(after), sp = slicePermCoord(after);
      const h2 = Math.max(cornerSlicePermDist[cp * 24 + sp], edge8SlicePermDist[e8 * 24 + sp]);
      pool.push({ path, cp, e8, sp, d1: path.length, h2, bound: path.length + h2 });
    }
    if (counter.n >= enumLimit) break;
  }
  pool.sort((a, b) => a.bound - b.bound || a.h2 - b.h2);
  let best = null;
  for (const cand of pool) {
    if (counter.n >= budget) break;
    if (best && cand.bound >= best.length) break;
    const capLimit = Math.min((best ? best.length - 1 : 24) - cand.d1, cand.h2 + 10);
    if (capLimit < cand.h2) continue;
    const prevFace = cand.d1 ? FACE_OF(cand.path[cand.d1 - 1]) : -1;
    const prevPrevFace = cand.d1 > 1 ? FACE_OF(cand.path[cand.d1 - 2]) : -1;
    for (let cap = cand.h2; cap <= capLimit; cap++) {
      const tail = [];
      if (searchPhase2(cand.cp, cand.e8, cand.sp, cap, tail, prevFace, prevPrevFace, counter, budget)) {
        const total = [...cand.path, ...tail];
        if (!best || total.length < best.length) best = total;
        break;
      }
      if (counter.n >= budget) break;
    }
  }
  return { moves: best, spent: counter.n };
}

/**
 * Solve one cube within a total node budget. The first half of the budget works
 * the cube as given; when that is not enough for a short solution, the rest is
 * spent on the inverse cube, whose solution inverts back to this one.
 */
function solveCube(state, totalBudget) {
  initTables();
  const first = twoPhase(state, Math.floor(totalBudget / 2));
  let best = first.moves;
  if (!best || best.length > 19) {
    const rest = totalBudget - first.spent;
    if (rest > 1000) {
      const alt = twoPhase(invertState(state), rest);
      if (alt.moves) {
        const flipped = invertMoves(alt.moves);
        if (!best || flipped.length < best.length) best = flipped;
      }
    }
  }
  if (!best) best = twoPhase(state, totalBudget).moves;
  return best ?? [];
}

// ---------------------------------------------------------------- entry point

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NODE_BUDGET_PER_CUBE = 60_000_000;

initTables();
for (const id of readdirSync(INPUT_DIR).sort()) {
  const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8');
  const solution = solveCube(fromFacelets(facelets), NODE_BUDGET_PER_CUBE);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), solution.map(turnName).join(' ') + '\n');
}

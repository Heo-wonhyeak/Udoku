import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { difficulty, solve } from './logic.mjs';
import {
  canonical, connected, dataFile, enumerate, levelCount, originalCount, serialize, solutionKey, verify
} from './verify.mjs';

// Seeded 32-bit generator so a new run produces the same pack.
let seed = 0x75d04b7;
function random() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 2 ** 32;
}
const pick = n => Math.floor(random() * n);

function permutation(n) {
  const p = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = pick(i + 1);
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
}

// Plant one cell of each color, then grow only across a shared edge.
function grow(n, challenge) {
  let solution;
  do {
    solution = permutation(n);
  } while (solution.some((col, i) => i && Math.abs(col - solution[i - 1]) === 1));
  const colors = permutation(n);
  const field = new Int8Array(n * n).fill(-1);
  const sizes = new Uint8Array(n);
  const edges = Array.from({ length: n }, () => []);
  function paint(i, color) {
    field[i] = color;
    sizes[color]++;
    const frontier = edges[color];
    if (i % n && field[i - 1] === -1) frontier.push(i - 1);
    if (i % n < n - 1 && field[i + 1] === -1) frontier.push(i + 1);
    if (field[i - n] === -1) frontier.push(i - n);
    if (field[i + n] === -1) frontier.push(i + n);
  }
  solution.forEach((col, r) => paint(r * n + col, colors[r]));
  const small = n - (challenge ? 3 + pick(2) : 2 + pick(3));
  const range = challenge && random() < 0.5 ? 1 : 2;
  const limits = permutation(n).map(i => i < small ? 2 + pick(range) : n * 3);
  if (random() < (challenge ? 0.12 : 0.35)) limits[pick(n)] = 1;
  let left = n * n - n;
  while (left) {
    let available = colors.filter(c => sizes[c] < limits[c] && edges[c].length);
    if (!available.length) available = colors.filter(c => edges[c].length);
    const c = available[pick(available.length)];
    const frontier = edges[c];
    const j = pick(frontier.length);
    const pos = frontier[j];
    frontier[j] = frontier[frontier.length - 1];
    frontier.pop();
    if (field[pos] !== -1) continue;
    paint(pos, c);
    left--;
  }
  if (sizes.filter(size => size === 1).length > 1 || Math.max(...sizes) > 3 * n) return;
  const regions = solution.map((_, r) => [...field.slice(r * n, r * n + n)]);
  return { n, regions, solution };
}

// Smooth out the large filler regions. Keep a move only if the donor stays
// connected and the new board is still solvable by deductions alone.
function balance({ n, regions, solution }, result, challenge) {
  const sizes = new Uint8Array(n);
  for (const c of regions.flat()) sizes[c]++;
  const attempts = n * (challenge ? 10 + pick(30) : 3 + pick(12));
  for (let t = 0; t < attempts; t++) {
    const r = pick(n), c = pick(n);
    if (solution[r] === c) continue;
    const direction = pick(4);
    const dr = [-1, 1, 0, 0][direction], dc = [0, 0, -1, 1][direction];
    const from = regions[r][c], to = regions[r + dr]?.[c + dc];
    if (to === undefined || sizes[from] <= sizes[to] + 1) continue;
    regions[r][c] = to;
    const next = connected(regions, from) && solve(regions);
    if (!next || (challenge && difficulty(next.steps) < difficulty(result.steps))) {
      regions[r][c] = from;
      continue;
    }
    sizes[from]--;
    sizes[to]++;
    result = next;
  }
  return result;
}

function pool(n, count, challenge = false) {
  const boards = [];
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const level = grow(n, challenge);
    // Reject ambiguous boards before building a full deduction trace.
    if (!level || enumerate(level.regions).length !== 1) continue;
    const initial = solve(level.regions);
    if (!initial) continue;
    const { steps } = balance(level, initial, challenge);
    const key = canonical(level.regions);
    if (seen.has(key)) continue;
    seen.add(key);
    boards.push({
      level, score: difficulty(steps), opening: !!steps[0].placed,
      advanced: steps.some(s => s.rule === 'common' || s.group.length > 1)
    });
  }
  return boards;
}

// Size, number of levels, candidate budget, starting and ending score.
const courses = [
  [5, 15, 600, 10, 18],
  [6, 45, 3400, 15, 27],
  [7, 60, 9000, 23, 34],
  [8, 75, 30000, 31, 45],
  [9, 75, 105000, 42, 56],
  [10, 30, 320000, 52, 74]
];

function composeOriginal() {
  const levels = [];
  for (const [n, count, budget, start, end] of courses) {
    const candidates = pool(n, budget);
    console.log(n + '×' + n + ' 후보 ' + candidates.length + '판 중 ' + count + '판 선택');
    if (candidates.length < count) throw new Error('후보 부족');
    const prior = new Set();
    const slots = [];
    for (let i = 0; i < count; i++) {
      const id = levels.length + i + 1;
      const relief = id % 12 === 11;
      const ramp = start + (end - start) * i / (count - 1);
      const target = id <= 5 ? 10 : id === originalCount ? 100 :
        relief ? Math.max(2 * n, Math.min(4 * n, ramp - n * 1.6)) : ramp + pick(7) - 3;
      function cost(b) {
        const repeated = prior.has(b.level.solution.join(','));
        return Math.abs(b.score - target) + (repeated ? 6 : 0) +
          (relief && !b.opening ? 8 : 0) + (id <= 12 && b.advanced ? 20 : 0);
      }
      candidates.sort((a, b) => cost(a) - cost(b));
      const board = candidates.shift();
      prior.add(board.level.solution.join(','));
      slots.push({ target, relief, board });
    }
    // Preserve the introductory order. On large boards high scores are
    // scarce, so match ranks to the curve, leaving the easier slots fixed.
    if (n >= 9) {
      const regular = slots.filter(s => !s.relief).sort((a, b) => a.target - b.target);
      const ranked = regular.map(s => s.board).sort((a, b) => a.score - b.score);
      regular.forEach((s, i) => { s.board = ranked[i]; });
    }
    levels.push(...slots.map(s => s.board.level));
  }
  return levels;
}

// Ten mixed boards, one breather and a 10×10 challenge per full cycle.
// As the pack progresses, 10×10 takes the place of some smaller boards.
function extend(levels) {
  seed = 0x1201000;
  const slots = [];
  for (let first = originalCount + 1; first <= levelCount; first += 12) {
    const progress = (first - originalCount - 1) / (levelCount - originalCount);
    const tens = 1 + Math.floor(5 * progress);
    const nines = 4 + pick(2);
    const sizes = permutation(10).map(i => i < tens ? 10 : i < tens + nines ? 9 : 8);
    sizes.push(first % 36 === 1 ? 7 : 8, 10);
    for (const [i, size] of sizes.entries()) {
      const id = first + i;
      if (id > levelCount) break;
      const relief = i === 10;
      const n = id === levelCount ? 10 : size;
      const target = id === levelCount ? 110 : relief ? 3 * n + pick(6) :
        45 + 20 * progress + 4 * (n - 9) + (i === 11 ? 10 : pick(15) - 7);
      slots.push({ n, relief, target });
    }
  }

  const used = new Set(levels.map(solutionKey));
  for (const [n, budget] of [[7, 8000], [8, 85000], [9, 350000], [10, 550000]]) {
    const candidates = pool(n, budget, n >= 8);
    for (const board of candidates) board.key = solutionKey(board.level);
    const group = slots.filter(s => s.n === n);
    console.log(n + '×' + n + ' 추가 후보 ' + candidates.length + '판 중 ' + group.length + '판 선택');
    // Reserve scarce high scores first. A relief board starts with a forced move.
    for (const slot of group.sort((a, b) => b.target - a.target)) {
      let best;
      for (const board of candidates) {
        if (used.has(board.key) || (slot.relief && !board.opening)) continue;
        if (!best || Math.abs(board.score - slot.target) < Math.abs(best.score - slot.target)) best = board;
      }
      if (!best) throw new Error(n + '×' + n + ' 추가 후보 부족');
      used.add(best.key);
      slot.level = best.level;
    }
  }
  levels.push(...slots.map(s => s.level));
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--check')) {
  throw new Error('node puzzles/generate.mjs [--check]');
}
const levels = composeOriginal();
extend(levels);
verify(levels);
const source = serialize(levels);
if (args.length) {
  if (readFileSync(dataFile, 'utf8') !== source) throw new Error('기존 levels.js와 다릅니다.');
  console.log(levels.length + '판 검증 및 levels.js 재생성 일치');
} else {
  const temp = new URL('./levels-' + process.pid + '.tmp', import.meta.url);
  writeFileSync(temp, source, { flag: 'wx' });
  renameSync(temp, dataFile);
  console.log(levels.length + '판 검증 후 levels.js 저장 완료');
}

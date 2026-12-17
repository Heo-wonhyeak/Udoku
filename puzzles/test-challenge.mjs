import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import challenge from '../challenge.js';
import { solve } from './logic.mjs';
import { canonical, connected, enumerate, solutionKey } from './verify.mjs';

const source = readFileSync(new URL('../challenge.js', import.meta.url), 'utf8');
const sizes = [13, 14, 15];
const samples = 48;

// A standalone classic script, without the game's globals, DOM or imports.
function classic(random) {
  const window = {};
  runInNewContext(source, { window, Math: Object.assign(Object.create(Math), { random }) });
  assert.deepEqual(Object.keys(window.UdokuChallenge), ['generate']);
  return window.UdokuChallenge.generate;
}

function check(level, n, where) {
  const { regions, solution } = level;
  assert.deepEqual(Object.keys(level).sort(), ['n', 'regions', 'solution'], where);
  assert.equal(level.n, n, where);
  assert(Array.isArray(regions) && regions.length === n, where);
  for (const row of [...regions, solution]) {
    assert(Array.isArray(row) && row.length === n, where);
    for (const v of row) assert(Number.isInteger(v) && v >= 0 && v < n, where);
  }
  const counts = new Uint8Array(n);
  for (const color of regions.flat()) counts[color]++;
  assert(Math.min(...counts) >= 2 && Math.max(...counts) <= n * 3, where);
  for (let k = 0; k < n; k++) assert(connected(regions, k), where + ' 분리된 색 ' + k);
  assert.equal(new Set(solution).size, n, where);
  assert.equal(new Set(solution.map((c, r) => regions[r][c])).size, n, where);
  assert(solution.every((c, r) => !r || Math.abs(c - solution[r - 1]) > 1), where);

  // Both checks see the grid alone. The row enumerator stops at a second
  // answer, while the game's logic must finish without any trial placements.
  const answers = enumerate(regions);
  assert.deepEqual(answers, [solution], where + ' 유일해 또는 정답 불일치');
  const result = solve(regions);
  assert.deepEqual(result?.columns, answers[0], where + ' 논리 풀이 실패');
}

for (const bad of [12, 16, 13.5, '14', null, NaN]) {
  assert.throws(() => challenge.generate(bad), RangeError);
}

// Force rejection of every permutation. Repeated draws must terminate,
// remain valid and avoid the prior placement even across size changes.
let calls = 0;
const stuck = classic(() => {
  assert(++calls <= 1500, '고정 난수에서 시도 상한 초과');
  return 0;
});
const backups = new Set(), backupPlacements = new Set();
for (const n of [...sizes, ...sizes]) {
  calls = 0;
  const board = structuredClone(stuck(n));
  check(board, n, n + '×' + n + ' 예비판');
  backups.add(canonical(board.regions));
  backupPlacements.add(solutionKey(board));
}
assert.equal(backups.size, sizes.length * 2, '예비판 대칭 중복');
assert.equal(backupPlacements.size, sizes.length * 2, '예비판 정답 위치 대칭 중복');

for (const n of sizes) {
  check(challenge.generate(n), n, n + '×' + n + ' Node');
  // Same xorshift32 as generate.mjs. A failure is replayable by size and index.
  let seed = 0x150000 + n;
  const generate = classic(() => {
    assert(++calls <= 30000, '생성 시도 상한 초과');
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  });
  const boards = new Set(), placements = new Set(), occupied = new Set();
  const times = [];
  let last;
  for (let i = 1; i <= samples; i++) {
    const where = n + '×' + n + ' #' + i;
    calls = 0;
    const start = performance.now();
    const level = generate(n);
    times.push(performance.now() - start);
    const board = structuredClone(level);
    check(board, n, where);
    const key = canonical(board.regions);
    assert(!backups.has(key), where + ' 예비판 진입');
    assert.notDeepEqual(board.solution, last, where + ' 연속 반복');
    last = board.solution;
    boards.add(key);
    placements.add(solutionKey(board));
    board.solution.forEach((c, r) => occupied.add(r * n + c));
  }
  assert.equal(boards.size, samples, '회전·반사·색 치환 중복');
  assert.equal(placements.size, samples, '정답 위치 대칭 중복');
  assert(occupied.size > n * n * 0.85, '정답 위치 편중');
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(samples * 0.95) - 1];
  assert(p95 < 50, '생성 p95 50ms 초과');
  console.log(n + '×' + n + ' ' + samples + '판 | 구역 ' + boards.size + '종 | 정답 ' +
    placements.size + '종 | 정답이 나온 칸 ' + occupied.size + '/' + n * n +
    ' | 생성 p95 ' + p95.toFixed(2) + 'ms, 최대 ' + times.at(-1).toFixed(2) + 'ms');
}
console.log('Node·고전 스크립트·예비판 총 ' + sizes.length * (samples + 3) +
  '판 통과 (연결성, 크기, 유일해, 무추측 풀이, 정답 일치)');

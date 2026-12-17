import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { difficulty, explain, solve } from './logic.mjs';

export const dataFile = new URL('../levels.js', import.meta.url);
export const legacyFile = new URL('../legacy.js', import.meta.url);
export const originalCount = 300;
export const preservedCount = 349;
export const levelCount = 1000;
// b2fc6a3: serialize the two slices separately with their respective globals.
const preservedHash = '04d5ab1707fef8cbd4440d8bcb7f44be09ab08f22bde1ce5e42feb7fc5cb151d';
const legacyHash = '906da93aaa55d4845f530287ef956445cd16437375c9047802435196f2625785';

export function serialize(levels, name = 'UDOKU_LEVELS') {
  return 'window.' + name + ' = [\n' + levels.map(l => JSON.stringify(l)).join(',\n') + '\n];\n';
}

export function readLevels() {
  const source = readFileSync(dataFile, 'utf8');
  const match = /^window\.UDOKU_LEVELS = (\[[\s\S]*\]);\s*$/.exec(source);
  assert(match, 'window.UDOKU_LEVELS 단일 대입문이 필요합니다.');
  return JSON.parse(match[1]);
}

export function balanced(sizes) {
  return sizes.filter(size => size === 1).length <= 1 && Math.max(...sizes) <= 3 * sizes.length;
}

export function connected(regions, color) {
  const n = regions.length;
  const cells = new Set();
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (regions[r][c] === color) cells.add(r * n + c);
    }
  }
  if (!cells.size) return false;
  const queue = [cells.values().next().value];
  cells.delete(queue[0]);
  for (const i of queue) {
    if (i % n && cells.delete(i - 1)) queue.push(i - 1);
    if (i % n < n - 1 && cells.delete(i + 1)) queue.push(i + 1);
    if (cells.delete(i - n)) queue.push(i - n);
    if (cells.delete(i + n)) queue.push(i + n);
  }
  return !cells.size;
}

// Label by first occurrence on each of the eight orientations. Separate
// labels so that [1, 10] and [11, 0] cannot both encode as "110".
export function canonical(regions) {
  const keys = [];
  let grid = regions;
  for (let turn = 0; turn < 4; turn++) {
    for (const rows of [grid, [...grid].reverse()]) {
      const ids = new Map();
      const key = [];
      for (const color of rows.flat()) {
        if (!ids.has(color)) ids.set(color, ids.size);
        key.push(ids.get(color));
      }
      keys.push(key.join(','));
    }
    grid = grid[0].map((_, c) => grid.map(row => row[c]).reverse());
  }
  return keys.sort()[0];
}

// Also compare the rabbit positions alone, independent of region boundaries.
export function solutionKey({ n, solution }) {
  return canonical(solution.map(col => Array.from({ length: n }, (_, c) => Number(c === col))));
}

// Independent enumeration by row. No candidate lists, deductions or answer
// from the generator. A second solution is enough to reject a level.
export function enumerate(regions) {
  const n = regions.length;
  const path = [];
  const answers = [];
  function visit(r, columns, colors) {
    if (r === n) {
      answers.push([...path]);
      return;
    }
    for (let c = 0; c < n && answers.length < 2; c++) {
      const column = 1 << c;
      const color = 1 << regions[r][c];
      if ((columns & column) || (colors & color)) continue;
      if (r && Math.abs(path[r - 1] - c) === 1) continue;
      path[r] = c;
      visit(r + 1, columns | column, colors | color);
    }
  }
  visit(0, 0, 0);
  return answers;
}

function checkLevel(level, seen) {
  assert.deepEqual(Object.keys(level).sort(), ['n', 'regions', 'solution']);
  const { n, regions, solution } = level;
  assert(Number.isInteger(n) && n >= 5 && n <= 12, '잘못된 크기');
  const vector = a => Array.isArray(a) && a.length === n &&
    a.every(v => Number.isInteger(v) && v >= 0 && v < n);
  assert(Array.isArray(regions) && regions.length === n && regions.every(vector), '잘못된 구역 행렬');
  assert(vector(solution), '잘못된 정답 형식');
  for (let color = 0; color < n; color++) {
    assert(connected(regions, color), '색 ' + color + ' 누락 또는 분리');
  }
  if (n >= 11) {
    const sizes = new Uint8Array(n);
    for (const color of regions.flat()) sizes[color]++;
    assert(balanced(sizes), '한 칸 구역이 둘 이상이거나 지나치게 큰 구역');
  }
  const key = canonical(regions);
  assert(!seen.has(key), '회전·반사·색 치환 중복');
  seen.add(key);

  const answers = enumerate(regions);
  assert.equal(answers.length, 1, '유일해 아님');
  const result = solve(regions);
  assert(result, '논리 풀이 중단');
  assert.deepEqual(result.columns, answers[0], '논리 풀이와 전수 탐색 불일치');
  assert.deepEqual(solution, answers[0], '저장한 정답 불일치');
  return { n, score: difficulty(result.steps), steps: result.steps };
}

export function verify(levels, legacySource = readFileSync(legacyFile)) {
  assert(Array.isArray(levels) && levels.length === levelCount, '총 ' + levelCount + '판이 필요합니다.');
  const preserved = serialize(levels.slice(0, preservedCount));
  assert.equal(createHash('sha256').update(preserved).digest('hex'), preservedHash, '기존 1~349판 변경');
  assert.equal(createHash('sha256').update(legacySource).digest('hex'), legacyHash, '구판 350~1000 변경');
  const seen = new Set();
  const solutions = new Set();
  return levels.map((level, i) => {
    try {
      if (i >= preservedCount) assert.equal(level.n, i + 1 < 400 ? 11 : 12, '구간별 크기 불일치');
      const result = checkLevel(level, seen);
      const key = solutionKey(level);
      if (i >= originalCount) assert(!solutions.has(key), '기존 정답 위치의 회전·반사 중복');
      solutions.add(key);
      return result;
    } catch (error) {
      throw new Error((i + 1) + '판 검증 실패 (' + error.message + ')', { cause: error });
    }
  });
}

function stats(results) {
  const counts = [5, 6, 7, 8, 9, 10, 11, 12].map(n => n + '×' + n + ' ' + results.filter(x => x.n === n).length + '판');
  console.log(counts.join(' / '));
  const mean = ns => (ns.reduce((a, b) => a + b, 0) / ns.length).toFixed(1);
  for (let i = 0; i < results.length; i += 30) {
    const block = results.slice(i, i + 30);
    const scores = block.map(x => x.score);
    const advanced = block.filter(x => x.steps.some(s => s.group.length > 1)).length;
    const opening = block.filter(x => x.steps[0].placed).length;
    console.log([ (i + 1) + '–' + (i + block.length) + '판',
      '평균 ' + mean(scores) + '점 (' + Math.min(...scores) + '–' + Math.max(...scores) + ')',
      '평균 소거 ' + mean(block.map(x => x.steps.length - x.n)) + '회',
      '첫 수 확정 ' + opening + '판', '묶음 사용 ' + advanced + '판' ].join(' | '));
  }
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  const args = process.argv.slice(2);
  const id = Number(args[1]);
  assert(!args.length || (args.length === 2 && args[0] === '--explain' &&
    Number.isInteger(id) && id >= 1 && id <= levelCount), 'node puzzles/verify.mjs [--explain 1..' + levelCount + ']');
  const levels = readLevels();
  const results = verify(levels);
  console.log(results.length + '/' + levelCount + ' 통과 (1~349판 및 구판 651개 SHA-256, 구간별 크기, 형식, 연결성, 대칭·색 중복, 새 판 정답 배치 중복, 유일해, 무추측 풀이, 정답 일치)');
  if (!args.length) stats(results);
  else {
    const { steps, score } = results[id - 1];
    console.log(id + '판 ' + score + '점 | 좌표 (행,열)은 1부터, 색 번호는 0부터');
    console.log(levels[id - 1].regions.map(row => row.join(' ')).join('\n'));
    steps.forEach((s, i) => console.log((i + 1) + '. ' + explain(s)));
  }
}

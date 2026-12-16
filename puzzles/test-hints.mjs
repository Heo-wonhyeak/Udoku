import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import hints from '../hints.js';
import { solve } from './logic.mjs';
import { levelCount, readLevels } from './verify.mjs';

const { next } = hints;
const levels = readLevels();
assert.equal(levels.length, levelCount);
assert.equal(hints.solve, solve);

// Like a classic script opened locally: no module loader, DOM, or answer data.
const window = {};
runInNewContext(readFileSync(new URL('../hints.js', import.meta.url), 'utf8'), { window });
assert.deepEqual(Object.keys(window.UdokuHints), ['next']);
const browserNext = window.UdokuHints.next;

let states = 0;
for (const [id, { n, regions, solution }] of levels.entries()) {
  regions.forEach(Object.freeze);
  Object.freeze(regions);
  const answers = solution.map((col, row) => row * n + col);
  // Reproducible, independent of the solver's placement order.
  const bytes = createHash('sha256').update(String(id)).digest();
  const rows = [...solution.keys()].sort((a, b) => bytes[a] - bytes[b]);
  const misses = rows.slice(0, 3).map(r => r * n + (solution[r] + 1) % n);
  const marks = Array(n * n).fill('.');
  const first = solve(regions).steps.find(s => s.placed).placed;
  for (let k = 0; k < n; k++) {
    if (k > 0 && k <= id % 3) marks[misses[k - 1]] = '!';
    const state = marks.join('');
    const where = (id + 1) + '판 ' + k + '마리 ' + state;
    const hint = next(regions, state);
    assert(hint && answers.includes(hint.index), where);
    assert.equal(state[hint.index], '.', where);
    assert.equal(hint.color, regions[Math.floor(hint.index / n)][hint.index % n], where);
    assert.match(hint.message, /[가-힣]/, where);
    assert.doesNotMatch(hint.message, /위쪽/, where);
    assert.doesNotMatch(hint.message, /\(\d+,\s*\d+\)|\d+행\s*\d+열|\d+열\s*\d+행/, where);
    if (k === 0) assert.equal(hint.index, first.row * n + first.col, where);
    // Even if every unconfirmed square is crossed out, both hints must agree.
    assert.deepEqual(next(regions, state.replaceAll('.', 'x')), hint, where);
    marks[answers[rows[k]]] = 'o';
    states++;
  }
  assert.equal(next(regions, marks.join('')), null, '완료 ' + (id + 1));
  marks.fill('.');
  for (const i of misses) marks[i] = '!';
  assert.equal(next(regions, marks.join('')), null, '푸딩 소진 ' + (id + 1));
}

// Stage 85: two hits out of order leave mint forced by row 4. A gray x
// on the answer is not evidence. Finding it changes the next target.
const mint = levels[84].regions;
const partial = Array(49).fill('.');
partial[13] = partial[14] = 'o';
partial[23] = 'x';
const clue = next(mint, partial.join(''));
assert.equal(clue.color, 6);
assert.equal(clue.index, 23);
assert.match(clue.message, /4행/);
assert.deepEqual({ ...browserNext(mint, partial.join('')) }, clue);
partial[23] = 'o';
assert.notEqual(next(mint, partial.join('')).color, 6);

// A confirmed miss, unlike a pencil mark, can create a new single.
const board = levels[5].regions;
const blank = '.'.repeat(25);
assert.equal(next(board, '.'.repeat(21) + 'x...').index, 15);
const miss = next(board, '.'.repeat(21) + '!...');
assert.equal(miss.index, 22);
assert.match(miss.message, /빨간 ×/);
assert.match(next(board, blank).message, /색 1의 토끼.*5행.*그 행/);
assert.match(next(levels[12].regions, blank).message, /색 2의 후보.*모두 막는/);

// Locks can reserve colors, rows, or columns. Use the UI color numbers and
// distinguish a single target from pairs and triples, including after hits.
for (const [stage, pattern] of [
  [10, /색 2만.*그 색을/],
  [296, /색 4·9만.*그 두 색을/],
  [914, /색 1·2·6만.*그 세 색을/],
  [186, /7·8행.*그 두 행에서/],
  [876, /2·3·4행.*그 세 행에서/],
  [1000, /색 2·6의 토끼.*6·7열.*그 두 열에서/]
]) {
  const { regions, n } = levels[stage - 1];
  assert.match(next(regions, '.'.repeat(n * n)).message, pattern, stage + '판');
}
const cross = Array(100).fill('.');
cross[39] = cross[41] = '!';
cross[57] = cross[64] = cross[78] = 'o';
assert.match(next(levels[935].regions, cross.join('')).message, /1·4·6열.*그 세 열을/);

const stuck = board.map((row, r) => row.map(() => r));
assert.equal(solve(stuck), null);
for (const grid of [null, [], stuck, Array(5), [[], ...board.slice(1)],
  ...[-1, 5, 0.5, null, '1'].map(c => [[c, ...board[0].slice(1)], ...board.slice(1)])]) {
  assert.equal(next(grid, blank), null);
}
for (const marks of [null, [...blank], '', blank + '.', '?' + blank.slice(1),
  '.'.repeat(15) + '!' + '.'.repeat(9), '.'.repeat(21) + 'o...']) {
  assert.equal(next(board, marks), null);
}
console.log(levels.length + '판, 진행 상태 ' + states + '개와 회색 × 변형, 완료·푸딩 소진 통과');
console.log('85판 민트, 오답 소거, 행·열·충돌 단서, 비정상 입력, 일반 스크립트와 Node 일치 통과');

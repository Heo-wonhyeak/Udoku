import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import challenge from '../challenge.js';
import hints from '../hints.js';
import { solve } from './logic.mjs';
import { enumerate, legacyFile, levelCount, preservedCount, readLevels } from './verify.mjs';

const { next, explain, colorNames } = hints;
const levels = readLevels();
assert.equal(levels.length, levelCount);
assert.equal(hints.solve, solve);

// Reconstruct the old stage numbers for the fixed 1.4 hint examples.
const data = {};
runInNewContext(readFileSync(legacyFile, 'utf8'), { window: data });
const legacy = structuredClone(data.UDOKU_LEGACY);
assert.equal(legacy.length, levelCount - preservedCount);
const original = levels.slice(0, preservedCount).concat(legacy);

// Like a classic script opened locally: no module loader, DOM, or answer data.
const window = {};
runInNewContext(readFileSync(new URL('../hints.js', import.meta.url), 'utf8'), { window });
assert.deepEqual(Object.keys(window.UdokuHints).sort(), ['colorNames', 'explain', 'next']);
assert(Object.isFrozen(window.UdokuHints.colorNames));
assert.deepEqual([...window.UdokuHints.colorNames], colorNames);
const legacyColors = Math.max(...legacy.map(level => level.n));
assert.equal(legacyColors, 10);
assert.deepEqual(colorNames.slice(0, legacyColors),
  ['분홍', '노랑', '연두', '하늘', '보라', '주황', '민트', '진분홍', '라임', '남보라']);
assert.deepEqual(colorNames.slice(legacyColors), ['회색', '청록', '살구', '자주', '올리브']);
assert.equal(new Set(colorNames).size, 15);
const browserNext = window.UdokuHints.next;

const durations = [];
let longest = 0;
function checkExplanation(regions, answers, state, where) {
  const n = regions.length;
  const start = performance.now();
  const explanation = explain(regions, state);
  durations.push(performance.now() - start);
  assert(explanation && Array.isArray(explanation.steps), where);
  const { steps } = explanation;
  assert(steps.length >= 2, where);
  const crossed = answers.filter(i => state[i] === 'x');
  const index = i => Number.isInteger(i) && i >= 0 && i < n * n;
  const row = i => Math.floor(i / n);
  const col = i => i % n;
  const color = i => regions[row(i)][col(i)];
  const independentSingle = steps.some(s => s.text.startsWith('다른 구역의 마지막 후보'));
  for (const { text, focus, reason, blocked, assume } of steps) {
    assert.match(text, /[가-힣]/, where);
    assert.doesNotMatch(text, /undefined|null|NaN|정답|[\r\n]/, where);
    assert.doesNotMatch(text, /(?<!같은 )색 \d+/, where);
    longest = Math.max(longest, text.length);
    assert(text.length <= 62, where + ' ' + text);
    for (const list of [focus, reason, blocked]) {
      assert(Array.isArray(list) && list.every(index) && new Set(list).size === list.length, where);
    }
    assert(focus.length + reason.length + blocked.length > 0 || assume !== null, where);
    if (focus.length === 1) assert(!answers.includes(focus[0]), where);
    for (const i of reason) assert('o!x'.includes(state[i]) && !crossed.includes(i), where);
    if (assume !== null) {
      assert(index(assume) && state[assume] === '.' && !answers.includes(assume), where);
    } else if (independentSingle && blocked.length) {
      // Existing notes plus the new hatching must not isolate a real answer.
      for (const unit of [row, col, color]) {
        for (const i of answers) {
          if (state[i] !== '.' || !blocked.some(j => unit(i) === unit(j))) continue;
          assert([...state].some((m, j) => m === '.' && j !== i && unit(i) === unit(j) && !blocked.includes(j)),
            where + ' 한 칸 노출 ' + i);
        }
      }
    }
    // A mistaken × can leave one hypothetical rabbit in focus without an
    // assume marker. Check its conflicts by the same grid distances.
    const candidate = assume ?? (focus.length === 1 ? focus[0] : null);
    for (const i of blocked) {
      assert.equal(state[i], '.', where);
      if (assume === null || blocked.length === 1) assert(!answers.includes(i), where);
      if (candidate !== null) {
        assert(i !== candidate && (row(i) === row(candidate) || col(i) === col(candidate) ||
          color(i) === color(candidate) || (Math.abs(row(i) - row(candidate)) === 1 &&
            Math.abs(col(i) - col(candidate)) === 1)), where);
      }
    }
  }
  const last = steps.at(-1);
  assert.equal(last.assume, null, where);
  if (crossed.length) {
    assert(steps.every(s => s.assume === null && !s.text.includes('표시해요')), where);
    assert(steps.some(s => s.text.includes('없어요')), where);
    assert.match(last.text, /회색 ×.*다시/, where);
    const reviewed = last.focus.filter(j => state[j] === 'x').length;
    assert(crossed.some(i => [row, col, color].some(unit => {
      const area = [...Array(state.length).keys()].filter(j => unit(j) === unit(i));
      return area.length > 1 && area.length === last.focus.length && area.every(j => last.focus.includes(j)) &&
        [row, col, color].every(other => [...state].filter((m, j) => m === 'x' && other(j) === other(i)).length <= reviewed);
    })), where);
    if (steps[1].text.startsWith('×를')) {
      // The first conditional deduction (or the exhausted unit's remaining
      // alternatives) must involve the note, even after unrelated setup moves.
      assert(steps[1].focus.some(j => crossed.some(i => [row, col, color].some(unit => unit(i) === unit(j)))), where);
    }
  } else if ([...state].some((mark, i) => mark === '.' && !answers.includes(i))) {
    const assumed = steps.find(s => s.assume !== null);
    assert(assumed && steps.every(s => s.assume === null || s.assume === assumed.assume), where);
    assert.deepEqual(last.blocked, [assumed.assume], where);
    const i = assumed.assume;
    const address = (row(i) + 1) + '행 ' + (col(i) + 1) + '열';
    assert(assumed.text.startsWith(address + ' ' + colorNames[color(i)] + ' '), where);
    assert(last.text.includes(address), where);
    assert.match(last.text, /×/, where);
  } else {
    assert(steps.every(s => s.assume === null && !s.blocked.length), where);
    assert.match(steps[0].text, /더 지울 칸은 없어요/, where);
  }
  return steps;
}

function checkBoard({ n, regions, solution }, id, edition) {
  const stage = edition + ' ' + (id + 1) + '판';
  regions.forEach(Object.freeze);
  Object.freeze(regions);
  const answers = solution.map((col, row) => row * n + col);
  // Reproducible, independent of the solver's placement order.
  const bytes = createHash('sha256').update(String(id)).digest();
  const rows = [...solution.keys()].sort((a, b) => bytes[a] - bytes[b]);
  const misses = rows.slice(0, 3).map(r => r * n + (solution[r] + 1) % n);
  const marks = Array(n * n).fill('.');
  const solved = solve(regions);
  assert.deepEqual(enumerate(regions), [solution], stage + ' 유일해');
  assert.deepEqual(solved?.columns, solution, stage);
  assert(solution.every((c, r) => !r || Math.abs(c - solution[r - 1]) > 1), stage + ' 인접 행 거리');
  const first = solved.steps.find(s => s.placed).placed;
  for (let k = 0; k < n; k++) {
    if (k > 0 && k <= id % 3) marks[misses[k - 1]] = '!';
    const state = marks.join('');
    const where = stage + ' ' + k + '마리 ' + state;
    const hint = next(regions, state);
    assert(hint && answers.includes(hint.index), where);
    assert.equal(state[hint.index], '.', where);
    assert.equal(hint.color, regions[Math.floor(hint.index / n)][hint.index % n], where);
    assert.match(hint.message, /[가-힣]/, where);
    assert(hint.message.length <= 62, where + ' ' + hint.message);
    assert.doesNotMatch(hint.message, /위쪽|undefined|null|NaN/, where);
    assert.doesNotMatch(hint.message, /\(\d+,\s*\d+\)|\d+행\s*\d+열|\d+열\s*\d+행/, where);
    if (k === 0) assert.equal(hint.index, first.row * n + first.col, where);
    // Even if every unconfirmed square is crossed out, both hints must agree.
    assert.deepEqual(next(regions, state.replaceAll('.', 'x')), hint, where);
    checkExplanation(regions, answers, state, where);
    const notes = marks.map((m, i) => m === '.' && !answers.includes(i) && bytes[i % bytes.length] % 2 ? 'x' : m);
    checkExplanation(regions, answers, notes.join(''), where + ' 정상 ×');
    notes[answers[rows[k]]] = 'x';
    const wrong = notes.join('');
    assert.deepEqual(next(regions, wrong), hint, where + ' 잘못된 ×');
    checkExplanation(regions, answers, wrong, where + ' 잘못된 ×');
    if (k === 0) {
      checkExplanation(regions, answers, 'x'.repeat(n * n), where + ' 모두 ×');
      checkExplanation(regions, answers, marks.map((_, i) => answers.includes(i) ? '.' : 'x').join(''), where + ' 소거 완료');
    }
    marks[answers[rows[k]]] = 'o';
  }
  assert.equal(next(regions, marks.join('')), null, stage + ' 완료');
  assert.equal(explain(regions, marks.join('')), null, stage + ' 완료');
  marks.fill('.');
  for (const i of misses) marks[i] = '!';
  assert.equal(next(regions, marks.join('')), null, stage + ' 푸딩 소진');
  assert.equal(explain(regions, marks.join('')), null, stage + ' 푸딩 소진');
}

for (const [edition, boards, offset] of [['일반', levels, 0], ['구판', legacy, preservedCount]]) {
  let states = 0;
  for (const [i, level] of boards.entries()) {
    const id = i + offset;
    if (boards === levels && id >= preservedCount) assert.equal(level.n, id + 1 < 400 ? 11 : 12);
    checkBoard(level, id, edition);
    states += level.n;
  }
  console.log(edition + ' ' + boards.length + '판, 진행 상태 ' + states + '개와 회색 × 변형, 완료·푸딩 소진 통과');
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
const review = explain(mint, partial.join('')).steps;
assert.deepEqual(review[0].focus, [21, 22, 23, 24, 25, 26, 27]);
assert(review.some(s => s.reason.includes(13) && s.reason.includes(14)));
assert.match(review.at(-1).text, /4행.*회색 ×.*다시/);
const moreNotes = [...partial];
moreNotes[15] = 'x';
const wider = explain(mint, moreNotes.join('')).steps;
assert.match(wider.at(-2).text, /4행.*없어요/);
assert.match(wider.at(-1).text, /민트 구역.*다시/);
assert.deepEqual(wider.at(-1).focus.filter(i => moreNotes[i] === 'x'), [15, 23]);
partial[23] = 'o';
assert.notEqual(next(mint, partial.join('')).color, 6);

// The pencil mark has a witness. A different assumption would leave the
// green region without a rabbit even if we ignored that note altogether.
const pink = Array(49).fill('.');
pink[3] = pink[13] = pink[14] = 'o';
pink[38] = 'x';
const example = explain(mint, pink.join(''));
assert.deepEqual(JSON.parse(JSON.stringify(window.UdokuHints.explain(mint, pink.join('')))), example);
const [guess, effect, witness, contradiction, conclusion] = example.steps;
assert.equal(guess.assume, 32);
assert.deepEqual(guess.focus, [32]);
assert.match(guess.text, /5행 5열 분홍.*가정/);
assert.deepEqual(effect.blocked, [39, 46]);
assert.match(effect.text, /같은 열.*6행 5열.*7행 5열/);
assert.deepEqual(witness.reason, [38, 3]);
assert.match(witness.text, /6행 4열.*×.*1행 4열.*같은 열/);
assert.match(contradiction.text, /연두.*놓을 곳이 없/);
assert(example.steps.slice(0, -1).every(s => s.assume === 32));
assert.equal(conclusion.assume, null);
assert.deepEqual(conclusion.blocked, [32]);
assert.match(conclusion.text, /5행 5열.*×/);
const flipped = mint.map(row => [...row].reverse().map(c => (c + 2) % 7));
const flippedMarks = mint.flatMap((_, r) => pink.slice(r * 7, r * 7 + 7).reverse()).join('');
const reflected = explain(flipped, flippedMarks).steps;
assert.equal(reflected[0].assume, 30);
assert.match(reflected[0].text, /5행 3열 연두/);
assert.deepEqual(reflected[1].blocked, [37, 44]);
assert.match(reflected.at(-2).text, /보라/);
pink[32] = 'x';
const alternative = explain(mint, pink.join('')).steps;
assert.equal(alternative[0].assume, 40);
assert.match(alternative[1].text, /6행 5열.*같은 행.*7행 5열.*대각선/);
assert.match(explain(original[999].regions, '.'.repeat(100)).steps[1].text, /같은 행 1칸.*대각선 이웃 1칸.*같은 열 1칸/);

// A confirmed miss, unlike a pencil mark, can create a new single.
const board = levels[5].regions;
const blank = '.'.repeat(25);
assert.equal(next(board, '.'.repeat(21) + 'x...').index, 15);
const miss = next(board, '.'.repeat(21) + '!...');
assert.equal(miss.index, 22);
assert.match(miss.message, /빨간 ×/);
assert.match(next(board, blank).message, /색 1의 토끼.*5행.*그 행/);
assert.match(next(levels[12].regions, blank).message, /색 2의 후보.*모두 막는/);

// Prefer a visible contradiction, including a later mistaken note. Otherwise
// show the first change due to that note, not the board's usual first step.
const red = explain(board, '.'.repeat(21) + '!x..').steps;
assert.match(red[1].text, /빨간 ×/);
assert.deepEqual(red[1].reason, [21]);
assert.deepEqual(red.at(-1).focus, [21, 22]);
assert.match(explain(board, '.x...'.repeat(5)).steps.at(-1).text, /2열/);
assert.match(explain(board, '....x' + '.'.repeat(16) + 'xx..').steps.at(-1).text, /분홍 구역/);
const chain = explain(board, '....x' + '.'.repeat(20)).steps;
// Every move before the empty unit still works without the note. Restoring
// the note would give purple an alternative to these four blocked squares.
assert.match(chain[1].text, /×.*보라 구역.*4칸/);
assert.deepEqual(chain[1].focus, [3, 8, 9, 14]);
assert.deepEqual(chain[1].blocked, []);
assert.match(chain[2].text, /다른 구역의 마지막 후보.*모두 충돌/);
for (const s of chain) {
  assert.doesNotMatch(s.text, /연두|같은 행|같은 열|같은 색|대각선/);
  assert(![...s.focus, ...s.blocked, ...s.reason].some(i => board.flat()[i] === 2));
}
assert.deepEqual(chain[2].blocked, chain[1].focus);
assert.match(chain.at(-2).text, /보라 구역.*없어요/);
assert.match(chain.at(-1).text, /1행.*다시/);
const crowded = explain(levels[1].regions, 'xx.xx..xx.....x.xx...xx..').steps;
assert.match(crowded[2].text, /다른 구역의 마지막 후보/);
assert(crowded.every(s => !s.blocked.length));
assert.deepEqual(crowded[1].focus, crowded.at(-2).focus);
const single = explain(board, '....o.x'.padEnd(25, '.')).steps;
assert.match(single[1].text, /×.*노랑 구역.*이 칸만/);
assert.deepEqual(single[1].focus, [5]);
assert.deepEqual(single[2].focus, [5]);
assert.deepEqual(single[2].blocked, [7, 10, 11, 20]);
const restricted = explain(levels[9].regions, '....x'.padEnd(25, '.')).steps;
assert.match(restricted[1].text, /×.*연두 구역.*4열/);
assert.deepEqual(restricted[2].blocked, [13, 23]);
const common = explain(levels[12].regions, '..x'.padEnd(25, '.')).steps;
assert.deepEqual(common[1].focus, [7, 12]);
assert.deepEqual(common[2].blocked, [11]);
const hidden = explain(levels[24].regions, '.....ox'.padEnd(36, '.')).steps;
assert.deepEqual(hidden[2].blocked, []);
assert.deepEqual(hidden[2].focus, [12, 13, 14, 15, 16, 17]);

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
  const { regions, n } = original[stage - 1];
  assert.match(next(regions, '.'.repeat(n * n)).message, pattern, stage + '판');
}
const cross = Array(100).fill('.');
cross[39] = cross[41] = '!';
cross[57] = cross[64] = cross[78] = 'o';
assert.match(next(original[935].regions, cross.join('')).message, /1·4·6열.*그 세 열을/);

// Two-digit coordinates and the new names must also work in a classic script.
assert.match(browserNext(levels[349].regions, '.'.repeat(121)).message, /11열에만/);
assert.match(browserNext(levels[401].regions, '.'.repeat(144)).message, /10·11·12행에는 색 2·8·10만/);
assert.match(browserNext(levels[403].regions, '.'.repeat(144)).message, /색 9·12의 토끼는 11·12행/);
for (const [stage, position] of [[497, /10행 11열 청록/], [920, /11행 10열 회색/]]) {
  const { regions } = levels[stage - 1];
  const steps = window.UdokuHints.explain(regions, '.'.repeat(144)).steps;
  assert.match(steps[0].text, position);
  assert.deepEqual(structuredClone(steps), explain(regions, '.'.repeat(144)).steps);
}

// New stage 1000. Crossing the bottom right leaves (11,12) as a false
// single. Its diagonals are one step away, never across the row boundary.
const lastBoard = levels[999].regions;
const corner = '.'.repeat(143) + 'x';
const cornerSteps = explain(lastBoard, corner).steps;
assert.deepEqual(cornerSteps[1].focus, [131]);
assert.deepEqual(cornerSteps[2].blocked.filter(i => i % 12 !== 11 && Math.floor(i / 12) !== 10), [118, 142]);
assert.match(cornerSteps.at(-1).text, /12행.*회색 ×.*다시/);
// A real rabbit in (11,10) is two columns away. The crossed corner is legal.
const nearCorner = '.'.repeat(129) + 'o' + '.'.repeat(13) + 'x';
assert.equal(browserNext(lastBoard, nearCorner).index, 143);
const revisit = explain(lastBoard, nearCorner).steps;
assert.deepEqual(revisit[1].reason, [129]);
assert.deepEqual(revisit.at(-1).focus, [131, 143]);

for (const [stage, size] of [[77, 2], [149, 3]]) {
  const { n, regions, solution } = levels[stage - 1];
  const marks = Array(n * n).fill('.');
  const index = p => p.row * n + p.col;
  for (const step of solve(regions).steps) {
    if (step.group.length === size) break;
    if (step.placed) marks[index(step.placed)] = 'o';
    for (const p of step.removed) marks[index(p)] = 'x';
  }
  const steps = checkExplanation(regions, solution.map((c, r) => r * n + c), marks.join(''), stage + '판 묶음');
  assert.match(steps.at(-2).text, new RegExp(size + '마리.*부족'));
}

const stuck = board.map((row, r) => row.map(() => r));
assert.equal(solve(stuck), null);
for (const grid of [null, [], stuck, Array(5), [[], ...board.slice(1)],
  ...[-1, 5, 0.5, null, '1'].map(c => [[c, ...board[0].slice(1)], ...board.slice(1)])]) {
  assert.equal(next(grid, blank), null);
  assert.equal(explain(grid, blank), null);
}
for (const marks of [null, [...blank], '', blank + '.', '?' + blank.slice(1),
  '.'.repeat(15) + '!' + '.'.repeat(9), '.'.repeat(21) + 'o...']) {
  assert.equal(next(board, marks), null);
  assert.equal(explain(board, marks), null);
}
for (const n of [13, 14, 15]) {
  const { regions } = challenge.generate(n);
  assert.equal(next(regions, '.'.repeat(n * n)), null);
  assert.equal(explain(regions, '.'.repeat(n * n)), null);
}
console.log('85판 민트·분홍, 구판 고정 예시, 신판 1000판 모서리 ×와 거리, 두 자리 좌표·15색, 챌린지 힌트 차단 통과');
console.log('반사·색 교체, 오답, 행·열·색 모순, 연쇄·묶음, 비정상 입력, 일반 스크립트와 Node 일치 통과');
durations.sort((a, b) => a - b);
console.log('설명 ' + durations.length + '회, 최장 ' + longest + '자, Node p95 ' +
  durations[Math.floor(durations.length * 0.95)].toFixed(3) + 'ms, 최대 ' + durations.at(-1).toFixed(3) + 'ms');

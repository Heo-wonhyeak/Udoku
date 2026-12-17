// Shared by the classic file:// script and the Node puzzle tools.
(() => {
  'use strict';

  // Each live cell belongs to one unit of each kind.
  const kinds = ['color', 'row', 'col'];

  function conflicts(a, b) {
    return a.row === b.row || a.col === b.col || a.color === b.color ||
      (Math.abs(a.row - b.row) === 1 && Math.abs(a.col - b.col) === 1);
  }

  function* groups(units, k) {
    for (let i = 0; i < units.length; i++) {
      if (k === 1) yield [units[i]];
      else for (let j = i + 1; j < units.length; j++) {
        if (k === 2) yield [units[i], units[j]];
        else for (let l = j + 1; l < units.length; l++) yield [units[i], units[j], units[l]];
      }
    }
  }

  // k disjoint source units need k different target units. If they can use
  // only k, no outsider can occupy a candidate in those targets.
  function locked(units, k) {
    for (const from of kinds) {
      if (units[from].length <= k) continue;
      for (const to of kinds) {
        if (from === to || (k === 1 && from !== 'color' && to !== 'color')) continue;
        const sources = units[from].filter(u => k === 1 ?
          u.cells.every(p => p[to] === u.cells[0][to]) : new Set(u.cells.map(p => p[to])).size <= k);
        if (sources.length < k) continue;
        for (const group of groups(sources, k)) {
          const targets = new Set(group.flatMap(u => u.cells.map(p => p[to])));
          if (targets.size !== k) continue;
          const removed = [];
          for (const u of units[to]) {
            if (!targets.has(u.id)) continue;
            for (const p of u.cells) {
              if (!group.some(s => p[from] === s.id)) removed.push(p);
            }
          }
          if (removed.length) return { rule: 'lock', group, to, targets: [...targets], removed };
        }
      }
    }
  }

  // An outsider that conflicts with every possible occupant is impossible.
  function common(u, live) {
    return live.filter(p => p[u.kind] !== u.id && u.cells.every(q => conflicts(p, q)));
  }

  function nextStep(units, live) {
    const all = kinds.flatMap(kind => units[kind]);
    const single = all.find(u => u.cells.length === 1);
    if (single) {
      const placed = single.cells[0];
      const removed = live.filter(p => p !== placed && conflicts(p, placed));
      return { rule: 'single', group: [single], placed, removed };
    }
    const line = locked(units, 1);
    if (line) return line;

    for (const u of all) {
      const removed = common(u, live);
      if (removed.length) return { rule: 'common', group: [u], removed };
    }
    return locked(units, 2) || locked(units, 3);
  }

  function boardCells(regions) {
    return regions.flatMap((row, r) => row.map((color, col) => ({ row: r, col, color })));
  }

  function solve(regions) {
    return deduce(regions.length, boardCells(regions));
  }

  function unitsOf(n, live) {
    const units = {};
    for (const kind of kinds) {
      const byId = Array.from({ length: n }, (_, id) => ({ kind, id, cells: [] }));
      for (const p of live) byId[p[kind]].cells.push(p);
      units[kind] = byId.filter(u => u.cells.length);
    }
    return units;
  }

  function deduce(n, live, found = [], onEmpty) {
    const steps = [];
    const columns = [];
    for (const p of found) columns[p.row] = p.col;
    let count = found.length;
    while (count < n) {
      const units = unitsOf(n, live);
      for (const kind of kinds) {
        if (units[kind].length === n - count) continue;
        if (onEmpty) {
          const used = new Set(units[kind].map(u => u.id));
          for (const p of found) used.add(p[kind]);
          for (const s of steps) if (s.placed) used.add(s.placed[kind]);
          let id = 0;
          while (used.has(id)) id++;
          onEmpty({ kind, id }, steps);
        }
        return null;
      }
      const step = nextStep(units, live);
      if (!step) return null; // Stuck. No trial placement or search fallback.
      steps.push(step);
      if (step.placed) {
        columns[step.placed.row] = step.placed.col;
        count++;
      }
      const discard = new Set(step.removed);
      live = live.filter(p => p !== step.placed && !discard.has(p));
    }
    return { columns, steps };
  }

  // Match the UI's one-based color numbers in either screen orientation.
  // The caller names and highlights the target color. Never print a cell address.
  const lineName = kind => kind === 'row' ? '행' : '열';
  function label(kind, ids) {
    const numbers = ids.map(id => id + 1).sort((a, b) => a - b).join('·');
    if (kind === 'color') return '색 ' + numbers;
    return numbers + lineName(kind);
  }

  function clue(unit, step, cells, marks, n) {
    const focus = unit.kind === 'color' ? '이 색' : label(unit.kind, [unit.id]);
    if (!step) {
      const area = cells.filter(p => p[unit.kind] === unit.id);
      if (area.length === 1) return '색마다 토끼가 꼭 한 마리씩 있어요. 이 색은 처음부터 한 칸뿐이에요.';
      const misses = area.filter(p => marks[p.row * n + p.col] === '!').length;
      if (misses === area.length - 1) return focus + '에서 빨간 ×를 빼면 한 칸만 남아요.';
      const start = focus + (misses ? '에서 빨간 ×는 빼세요. ' : '을 살펴보세요. ');
      const overlap = { color: '줄', row: '색이나 열', col: '색이나 행' };
      return start + '찾은 토끼와 ' + overlap[unit.kind] + '이 겹치거나 대각선으로 붙으면 안 돼요.';
    }

    // The solver always takes a single first, so the last elimination is what
    // reduced this particular unit to one candidate.
    const from = step.group[0].kind;
    const source = label(from, step.group.map(u => u.id));
    if (step.rule === 'common') {
      const where = from === 'color' || unit.kind === 'color' ? focus + '에서 ' : '';
      return where + source + '의 후보 ' + step.group[0].cells.length + '칸을 모두 막는 자리를 빼 보세요.';
    }
    const target = label(step.to, step.targets);
    const count = { 2: '두 ', 3: '세 ' }[step.targets.length] || '';
    const reserved = '그 ' + count + (step.to === 'color' ? '색' : lineName(step.to));
    if (from === 'color') {
      const need = step.group.length === 1 ? '에만' : '에 한 마리씩';
      return source + '의 토끼는 ' + target + need + ' 들어가요. ' + reserved + '에서 다른 색을 빼 보세요.';
    }
    const reason = step.to === 'color' ? source + '에는 ' + target + '만 들어가요.' :
      source + '의 후보는 ' + target + '에만 있어요.';
    return reason + ' 다른 ' + lineName(from) + '에선 ' + reserved + '을 빼 보세요.';
  }

  function position(regions, marks) {
    if (!Array.isArray(regions)) return null;
    const n = regions.length;
    if (n < 5 || n > 12 || typeof marks !== 'string' || marks.length !== n * n ||
        /[^.xo!]/.test(marks) || (marks.match(/!/g) || []).length >= 3) return null;
    for (const row of regions) {
      if (!Array.isArray(row) || row.length !== n) return null;
      for (const color of row) {
        if (!Number.isInteger(color) || color < 0 || color >= n) return null;
      }
    }

    // Check the board independently so bad marks cannot make a stuck puzzle
    // look solvable. No level data, saved state or guesses enter this script.
    const cells = boardCells(regions);
    const found = [];
    let live = cells;
    let result = deduce(n, cells);
    if (!result) return null;
    if (/[o!]/.test(marks)) {
      for (const [i, p] of cells.entries()) {
        const correct = result.columns[p.row] === p.col;
        if ((marks[i] === 'o' && !correct) || (marks[i] === '!' && correct)) return null;
        if (marks[i] === 'o') found.push(p);
      }
      if (found.length === n) return null;
      // Gray x marks are pencil notes, even on the eventual answer.
      live = cells.filter((p, i) => marks[i] !== '!' && !found.some(q => conflicts(p, q)));
      result = deduce(n, live, found);
      if (!result) return null;
    }

    return { n, cells, found, live, result };
  }

  function next(regions, marks) {
    const state = position(regions, marks);
    if (!state) return null;
    const { n, cells, result } = state;
    const first = result.steps.findIndex(step => step.placed);
    const { placed, group } = result.steps[first];
    const message = clue(group[0], result.steps[first - 1], cells, marks, n);
    return { color: placed.color, index: placed.row * n + placed.col, message };
  }

  // Shared with the collection and accessible cell names in game.js.
  const colorNames = Object.freeze([
    '분홍', '노랑', '연두', '하늘', '보라', '주황', '민트', '진분홍', '라임', '남보라',
    '회색', '청록', '살구', '자주', '올리브'
  ]);
  const address = p => (p.row + 1) + '행 ' + (p.col + 1) + '열';
  const areaNames = (kind, ids) => kind === 'color' ?
    ids.map(id => colorNames[id]).join('·') + ' 구역' : label(kind, ids);
  const areaName = u => areaNames(u.kind, [u.id]);

  function relation(a, b) {
    if (a.row === b.row) return '같은 행';
    if (a.col === b.col) return '같은 열';
    if (a.color === b.color) return '같은 색';
    return '대각선 이웃';
  }

  function impact(p, blocked, namePair = true) {
    const counts = new Map();
    for (const q of blocked) {
      const why = relation(p, q);
      counts.set(why, (counts.get(why) || 0) + 1);
    }
    if (namePair && blocked.length === 2) {
      const [a, b] = blocked;
      if (counts.size === 1) return relation(p, a) + '이라 ' + address(a) + '과 ' + address(b) + '이 막혀요.';
      return address(a) + '은 ' + relation(p, a) + ', ' + address(b) + '은 ' + relation(p, b) + '이라 막혀요.';
    }
    return [...counts].map(([why, count]) => why + ' ' + count + '칸').join(', ') + '이 막혀요.';
  }

  // Restore just the crossed rabbit. Up to the first changed deduction the
  // two candidate sets differ only by that cell, so no second solve is needed.
  function dependsOnNote(step, wrong) {
    if (!step.group.some(u => u.id === wrong[u.kind])) return false;
    if (step.placed) return true; // Two candidates instead of one.
    if (step.rule === 'lock') return !step.targets.includes(wrong[step.to]);
    return step.removed.some(p => !conflicts(p, wrong));
  }

  function firstEffect(trace, wrong, dead, area, visible, show) {
    const changed = trace.find(s => dependsOnNote(s, wrong));
    const step = changed || trace.at(-1);
    const { group, placed, removed } = step;
    const u = group[0];
    let blocked = removed.filter(visible);
    if (!changed) {
      // The empty unit itself is the first difference. Show the last
      // alternatives in it and the deduction that excludes them together.
      blocked = blocked.filter(p => p[dead.kind] === dead.id);
      if (placed) {
        // Hide the real single and its conflict pattern. Even the last
        // alternatives can isolate another answer alongside existing notes.
        const isolates = blocked.some(p => kinds.some(kind => p[kind] !== wrong[kind] &&
          area({ kind, id: p[kind] }).filter(visible).every(q => blocked.includes(q))));
        const focus = isolates ? area(dead) : blocked;
        show('×를 피해 풀면 ' + areaName(dead) + '에는 후보 ' + blocked.length + '칸만 남아요.', { focus });
        const which = blocked.length === 1 ? '이 후보가' : '이 후보들이 모두';
        show('다른 구역의 마지막 후보와 ' + which + ' 충돌해요.', isolates ? { focus } : { blocked });
        return;
      }
      show('×를 피하고 후보를 좁히면 ' + areaName(dead) + '에는 이 ' + blocked.length + '칸만 남아요.',
        { focus: blocked });
    }
    if (placed) {
      // This hypothetical single shares a unit with the crossed rabbit and
      // therefore cannot be a real answer. Keep it visible during the effect.
      const focus = [placed];
      show('×를 피하면 ' + areaName(u) + '에 이 칸만 남아요.', { focus });
      const other = u.kind === 'row' ? 'col' : 'row';
      const effect = blocked.length ? '이 칸과 ' + impact(placed, blocked, false) :
        '이 자리에 놓으면 ' + areaNames(other, [placed[other]]) + '까지 차지해요.';
      show(effect, { focus, blocked });
    } else if (step.rule === 'common') {
      if (changed) blocked = blocked.filter(p => !conflicts(p, wrong));
      const start = changed ? '×를 피하면 ' : '이때 ';
      show(start + areaName(u) + '에는 이 ' + u.cells.length + '칸이 남아요.', { focus: u.cells });
      if (blocked.length) {
        show('이 후보들을 모두 막는 자리도 사라져요.', { focus: u.cells, blocked });
      } else {
        // If the lost candidate is a real answer, show only its full line.
        const lost = removed.find(p => !conflicts(p, wrong));
        const kind = u.kind === 'row' ? 'col' : 'row';
        const line = { kind, id: lost[kind] };
        show(areaName(line) + '에서도 이 후보들을 모두 막는 자리가 사라져요.', { focus: area(line) });
      }
    } else {
      const focus = group.flatMap(g => g.cells);
      const source = areaNames(u.kind, group.map(g => g.id));
      const target = areaNames(step.to, step.targets);
      show((changed ? '×를 피하면 ' : '') + source + '의 후보는 ' + target + '에만 있어요.', { focus });
      const affected = blocked.length ? focus : step.targets.flatMap(id => area({ kind: step.to, id }));
      show('그러면 ' + target + '에서 ' + source + ' 밖의 칸은 막혀요.', { focus: affected, blocked });
    }
  }

  function explain(regions, marks) {
    const state = position(regions, marks);
    if (!state) return null;
    const { n, cells, found, live, result } = state;
    const index = p => p.row * n + p.col;
    const mark = p => marks[index(p)];
    const correct = p => result.columns[p.row] === p.col;
    const area = u => cells.filter(p => p[u.kind] === u.id);
    const hit = p => found.find(q => conflicts(p, q));
    const steps = [];
    function show(text, { focus = [], blocked = [], reason = [], assume = null } = {}) {
      steps.push({ text, focus: focus.map(index), blocked: blocked.map(index),
        reason: reason.map(index), assume: assume ? index(assume) : null });
    }

    // Prefer a contradiction visible right now, even if a different row
    // also contains a mistaken note. Never point to a crossed answer alone.
    const wrong = live.find(p => mark(p) === 'x' && correct(p));
    if (wrong) {
      const units = unitsOf(n, live);
      const empty = [...units.row, ...units.col, ...units.color].find(u => u.cells.every(p => mark(p) === 'x'));
      const single = empty && area(empty).length === 1;
      const target = empty ? empty.cells.find(correct) : wrong;
      // Review several notes together when possible. In a tie prefer the
      // immediate contradiction, then a whole row. Never focus a lone color.
      const noteCount = u => area(u).filter(p => mark(p) === 'x').length;
      let unit = empty && !single ? empty : { kind: 'row', id: target.row };
      for (const kind of kinds) {
        const candidate = { kind, id: target[kind] };
        if (noteCount(candidate) > noteCount(unit)) unit = candidate;
      }
      const focus = area(unit);
      const name = areaName(unit);
      show(name + '의 회색 ×를 그대로 둔다고 가정해 봐요.', { focus });
      if (single) {
        show('그러면 한 색 구역 전체에 놓을 곳이 없어요.', { focus });
      } else if (empty) {
        const region = area(empty);
        const outside = region.filter(p => mark(p) !== 'x');
        const reason = [...new Set(outside.map(p => mark(p) === '!' ? p : hit(p)))];
        if (outside.length) {
          const why = reason.some(q => mark(q) === '!') ? '빨간 ×' : '';
          const byHit = reason.some(q => mark(q) === 'o') ? '찾은 우사기와 겹치거나 붙은 칸' : '';
          show([why, byHit].filter(Boolean).join('와 ') + '도 제외해야 해요.', { focus: region, reason });
        }
        show('그러면 ' + areaName(empty) + '에 우사기를 놓을 곳이 없어요.', { focus: region, reason });
      } else {
        // Keep independently checked exclusions and assume only this unit's
        // bad note. A stalled trace alone is not evidence of an empty unit.
        const remaining = live.filter(p => mark(p) !== 'x' || (p !== wrong && correct(p)));
        deduce(n, remaining, found, (dead, trace) => {
          firstEffect(trace, wrong, dead, area, p => mark(p) === '.' && !correct(p), show);
          const region = area(dead);
          const where = region.length > 1 ? areaName(dead) : '한 색 구역';
          show('이렇게 후보를 줄이면 ' + where + '에 놓을 곳이 없어요.',
            { focus: region.length > 1 ? region : focus });
        });
        if (steps.length === 1) {
          show(name + '의 빈칸 중 어디에 놓아도 판을 완성할 수 없어요.', { focus });
        }
      }
      show(name + '에는 꼭 한 마리가 필요해요. 회색 ×의 근거를 다시 살펴보세요.', { focus });
      return { steps };
    }

    // All remaining pencil notes have now been independently proved safe.
    // Prefer a short common-conflict proof with a note the player can check.
    const open = live.filter(p => mark(p) === '.');
    const units = unitsOf(n, open);
    const choices = [];
    for (const u of kinds.flatMap(kind => units[kind])) {
      const [p] = common(u, open);
      if (!p) continue;
      const excluded = area(u).filter(q => !u.cells.includes(q));
      const note = excluded.find(q => mark(q) === 'x' && hit(q));
      choices.push({ u, p, excluded, note });
    }
    choices.sort((a, b) => Number(a.u.cells.length === 1) - Number(b.u.cells.length === 1) ||
      Number(!!b.note) - Number(!!a.note) || a.excluded.length - b.excluded.length ||
      a.u.cells.length - b.u.cells.length);

    function suppose(p) {
      show(address(p) + ' ' + colorNames[p.color] + ' 칸에 우사기가 있다고 가정해 봐요.',
        { focus: [p], assume: p });
    }
    function exclude(p) {
      show('따라서 ' + address(p) + '에 ×를 표시해요.', { blocked: [p] });
      return { steps };
    }

    if (choices.length) {
      const { u, p, excluded, note } = choices[0];
      const name = excluded.length + u.cells.length === 1 ? '한 칸짜리 색 구역' : areaName(u);
      suppose(p);
      // A lone surviving cell would pinpoint the next rabbit. Show the
      // assumption and its effect on the unit without pointing at that cell.
      const blocked = u.cells.length === 1 ? [] : u.cells;
      const effect = blocked.length ? impact(p, blocked) :
        name + '의 마지막 후보가 ' + relation(p, u.cells[0]) + '이라 막혀요.';
      show(effect, { blocked, assume: p });
      if (note) {
        const q = hit(note);
        show(address(note) + '의 ×는 ' + address(q) + ' 우사기와 ' + relation(note, q) + '이라 맞아요.',
          { reason: [note, q], blocked, assume: p });
      }
      const reason = new Set();
      for (const q of excluded) {
        if (mark(q) !== '.') reason.add(q);
        const by = hit(q);
        if (mark(q) !== '!' && by) reason.add(by);
      }
      const rest = excluded.filter(q => q !== note);
      if (rest.length) {
        const why = [];
        if (rest.some(q => mark(q) === '!')) why.push('빨간 ×');
        if (rest.some(q => mark(q) === 'x' && !hit(q))) why.push('검산한 회색 ×');
        if (rest.some(q => mark(q) !== '!' && hit(q))) why.push('찾은 우사기와 겹치거나 붙은 칸');
        show(why.join(', ') + '도 이미 막혀 있어요.',
          { focus: rest.filter(q => mark(q) === '.'), blocked, reason: [...reason], assume: p });
      }
      show('그러면 ' + name + '에 우사기를 놓을 곳이 없어요.',
        { blocked, reason: [...reason], assume: p });
      return exclude(p);
    }

    // A pair or triple can reserve several lines even if no single unit
    // loses all its positions. The outsider uses one of those lines.
    const lock = locked(units, 2) || locked(units, 3);
    if (lock) {
      const { group, to, targets, removed: [p] } = lock;
      const source = areaNames(group[0].kind, group.map(u => u.id));
      const target = areaNames(to, targets);
      const focus = group.flatMap(u => u.cells);
      show(source + '의 후보는 ' + target + '에만 있어요.', { focus });
      suppose(p);
      const blocked = focus.filter(q => q[to] === p[to]);
      show('이제 ' + areaNames(to, [p[to]]) + ' 자리가 막혀요.', { blocked, assume: p });
      show(source + '에 ' + group.length + '마리가 필요한데 자리가 부족해요.', { focus, assume: p });
      return exclude(p);
    }

    const p = cells.find(q => mark(q) === '.' && hit(q));
    if (p) {
      const q = hit(p);
      suppose(p);
      show(address(q) + ' 우사기와 ' + relation(p, q) + '이라 함께 놓을 수 없어요.',
        { reason: [q], assume: p });
      return exclude(p);
    }

    // Only the uncollected rabbits remain. Highlight a whole row, never the
    // last empty cell or an already crossed-out position as a new move.
    const row = units.row[0];
    const focus = area(row);
    show(areaName(row) + '의 ×를 확인했어요. 더 지울 칸은 없어요.', { focus });
    show('이 행에 우사기 한 마리가 들어갈 빈칸을 찾아보세요.', { focus });
    return { steps };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { solve, next, explain, colorNames };
  if (typeof window !== 'undefined') window.UdokuHints = { next, explain, colorNames };
})();

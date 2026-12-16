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

    // A cell conflicting with *every* remaining position of a unit is impossible.
    // A position inside that unit is compatible with itself.
    for (const u of all) {
      const removed = live.filter(p => p[u.kind] !== u.id && u.cells.every(q => conflicts(p, q)));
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

  function deduce(n, live, found = []) {
    const steps = [];
    const columns = [];
    for (const p of found) columns[p.row] = p.col;
    let count = found.length;
    while (count < n) {
      const units = {};
      for (const kind of kinds) {
        const byId = Array.from({ length: n }, (_, id) => ({ kind, id, cells: [] }));
        for (const p of live) byId[p[kind]].cells.push(p);
        units[kind] = byId.filter(u => u.cells.length);
        if (units[kind].length !== n - count) return null;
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

  function next(regions, marks) {
    if (!Array.isArray(regions)) return null;
    const n = regions.length;
    if (n < 5 || n > 10 || typeof marks !== 'string' || marks.length !== n * n ||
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
    let result = deduce(n, cells);
    if (!result) return null;
    if (/[o!]/.test(marks)) {
      const found = [];
      for (const [i, p] of cells.entries()) {
        const correct = result.columns[p.row] === p.col;
        if ((marks[i] === 'o' && !correct) || (marks[i] === '!' && correct)) return null;
        if (marks[i] === 'o') found.push(p);
      }
      if (found.length === n) return null;
      // Gray x marks are pencil notes, even on the eventual answer.
      const live = cells.filter((p, i) => marks[i] !== '!' && !found.some(q => conflicts(p, q)));
      result = deduce(n, live, found);
      if (!result) return null;
    }

    const first = result.steps.findIndex(step => step.placed);
    const { placed, group } = result.steps[first];
    const message = clue(group[0], result.steps[first - 1], cells, marks, n);
    return { color: placed.color, index: placed.row * n + placed.col, message };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { solve, next };
  if (typeof window !== 'undefined') window.UdokuHints = { next };
})();

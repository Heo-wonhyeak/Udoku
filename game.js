(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const board = $('board');
  const collection = $('collection');
  const colorLabels = Array.from({ length: 15 }, (_, i) => {
    const name = window.UdokuHints?.colorNames?.[i];
    return '색 ' + (i + 1) + (name ? ' ' + name : '');
  });
  const dialog = document.querySelector('dialog');
  const levels = window.UDOKU_LEVELS;
  const legacyLevels = window.UDOKU_LEGACY;
  const legacyStart = 350;
  const challengeSizes = [13, 14, 15];
  const maxTries = 2147483647;
  const saveKey = 'udoku.v1';
  const pageSize = 30;
  const tapWindow = 370;
  const maxLives = $('puddings').childElementCount;
  const medalNames = ['완료', '별', '왕관'];
  const prices = [1, 2];
  const description = { '.': '빈칸', x: '표시', o: '우사기', '!': '오답' };
  const clueLabels = { focus: '주목할 칸', blocked: '막힌 칸', reason: '풀이 근거', assume: '우사기 가정' };

  // Check the supplied answer only. Distinct answer colors cover all n regions.
  function validPuzzle(level, n) {
    if (level?.n !== n || !Array.isArray(level.regions) || level.regions.length !== n) return false;
    const { regions, solution } = level;
    for (const row of [...regions, solution]) {
      if (!Array.isArray(row) || row.length !== n) return false;
      for (const index of row) {
        if (!Number.isInteger(index) || index < 0 || index >= n) return false;
      }
    }
    return new Set(solution).size === n && new Set(solution.map((c, r) => regions[r][c])).size === n &&
      solution.every((c, r) => !r || Math.abs(c - solution[r - 1]) > 1);
  }

  // Both editions must be available before sync or restore can interpret a layout.
  function levelsReady() {
    if (!Array.isArray(levels) || levels.length !== 1000 ||
        !Array.isArray(legacyLevels) || legacyLevels.length !== levels.length - legacyStart + 1) return false;
    for (let id = 1; id <= levels.length; id++) {
      const level = levels[id - 1];
      const original = id < legacyStart ? level : legacyLevels[id - legacyStart];
      if (!Number.isInteger(original?.n) || original.n < 5 || original.n > 10 || !validPuzzle(original, original.n)) return false;
      if (id >= legacyStart && !validPuzzle(level, id < 400 ? 11 : 12)) return false;
    }
    return true;
  }

  if (!levelsReady()) {
    document.querySelector('main').innerHTML =
      '<h2>퍼즐을 모두 불러오지 못했어요.</h2><p>기존 기록은 그대로예요. 페이지를 다시 불러와 주세요.</p>';
    return;
  }

  // Keep a separate attempt for each puzzle. Replaying never removes its completion stamp.
  const games = new Map();
  // Only cells belong to the current attempt. Drafts and the read-only
  // explanation are discarded whenever play() installs another board.
  const drafts = new Map();
  let practicing = false;
  let explanation = null;
  let stage, puzzle, cells, buttons, found, lives, page;
  let snapshot, savedStage, baseMarks, records, rewards, receipt;
  let layoutMismatch = false;
  // stage and games always refer to regular play. Only stats cross the save boundary.
  let stats, run, timerFrame;
  let clueTimer;
  let gesture = null;
  let lastTap = null;
  let highlight = null;

  function signature(level) {
    return JSON.stringify([level.regions, level.solution]);
  }

  function levelFor(id, record) {
    const level = levels[id - 1];
    if (!level || !record || record.layout === signature(level)) return level;
    const legacy = id >= legacyStart && legacyLevels[id - legacyStart];
    if (legacy && record.layout === signature(legacy)) return legacy;
  }

  function isAnswer(level, index) {
    return level.solution[Math.floor(index / level.n)] === index % level.n;
  }

  function validMarks(level, marks, { cleared = false, unfinished = false }) {
    if (typeof marks !== 'string' || marks.length !== level.n ** 2 || /[^.xo!]/.test(marks)) return false;
    let hits = 0, misses = 0;
    for (const [i, mark] of [...marks].entries()) {
      if (mark === 'o') {
        if (!isAnswer(level, i)) return false;
        hits++;
      } else if (mark === '!') {
        if (isAnswer(level, i)) return false;
        misses++;
      }
    }
    if (unfinished) return hits < level.n && misses < maxLives;
    return misses <= maxLives && !(hits === level.n && (misses === maxLives || !cleared));
  }

  function validRecord(id, record) {
    const level = levelFor(id, record);
    return level && typeof record?.cleared === 'boolean' &&
      validMarks(level, record.marks, { cleared: record.cleared });
  }

  // Defaults are views only. A legacy save stays byte-compatible until a reward changes.
  function wallet() {
    return rewards ?? { candy: 5, progress: 0, streak: 0, stages: {} };
  }

  function rewardFor(id = stage) {
    return rewards?.stages[id] ?? { used: 0, assisted: false, medal: 0 };
  }

  function normalizeRewards(value, games) {
    const within = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
    if (!value || Object.keys(value).length !== 4 || !within(value.candy, 10) ||
        !within(value.progress, 4) || !within(value.streak, 2) ||
        !value.stages || typeof value.stages !== 'object' || Array.isArray(value.stages)) return null;
    const stages = {};
    for (const [id, entry] of Object.entries(value.stages)) {
      if (!Object.hasOwn(games, id) || !entry) return null;
      const hasClue = Object.hasOwn(entry, 'clue');
      if (Object.keys(entry).length !== (hasClue ? 4 : 3) ||
          !within(entry.used, 2) || typeof entry.assisted !== 'boolean' || (entry.assisted && !entry.used) ||
          !within(entry.medal, 2) || (entry.medal && !games[id].cleared)) return null;
      const { used, assisted, medal } = entry;
      stages[id] = { used, assisted, medal };
      if (hasClue) {
        if (!used || !validMarks(levelFor(id, games[id]), entry.clue, { unfinished: true })) return null;
        stages[id].clue = entry.clue;
      }
    }
    return { candy: value.candy, progress: value.progress, streak: value.streak, stages };
  }

  function normalizeChallenge(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) return null;
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!challengeSizes.some(n => String(n) === key) || !entry || Object.keys(entry).length !== 2) return null;
      const { tries, bestMs } = entry;
      if (!Number.isInteger(tries) || tries < 1 || tries > maxTries ||
          (bestMs !== null && (!Number.isSafeInteger(bestMs) || bestMs < 1))) return null;
      result[key] = { tries, bestMs };
    }
    return result;
  }

  // External saves are all-or-nothing. Use a fixed field order for sync comparisons
  // and never include connection metadata in a backup.
  function validatedProgress(data) {
    if (!Number.isInteger(data?.stage) || !levels[data.stage - 1] ||
        Object.keys(data).length !== 2 + Number(Object.hasOwn(data, 'rewards')) + Number(Object.hasOwn(data, 'challenge')) ||
        !data.games || typeof data.games !== 'object' ||
        Array.isArray(data.games)) return null;
    const games = {};
    for (const [key, record] of Object.entries(data.games)) {
      const id = Number(key);
      if (!Number.isInteger(id) || String(id) !== key || !validRecord(id, record) ||
          Object.keys(record).length !== 3) return null;
      const { layout, marks, cleared } = record;
      games[key] = { layout, marks, cleared };
    }
    const result = { stage: data.stage, games };
    if (Object.hasOwn(data, 'rewards')) {
      result.rewards = normalizeRewards(data.rewards, games);
      if (!result.rewards) return null;
    }
    if (Object.hasOwn(data, 'challenge')) {
      result.challenge = normalizeChallenge(data.challenge);
      if (!result.challenge) return null;
    }
    return result;
  }

  function normalize(data) {
    const result = validatedProgress(data);
    return result && JSON.stringify(result);
  }

  function progress(rewardState = rewards) {
    return { stage, games: Object.fromEntries(games), ...(rewardState && { rewards: rewardState }), ...(stats && { challenge: stats }) };
  }

  function restore() {
    try {
      if (!$('storage').hidden && snapshot !== undefined) return stage || 1;
      const raw = localStorage.getItem(saveKey);
      if (raw === snapshot) return savedStage;
      let data = JSON.parse(raw);
      if (data && (Object.hasOwn(data, 'rewards') || Object.hasOwn(data, 'challenge'))) {
        data = validatedProgress(data);
        if (!data) throw new Error('Invalid progress');
      }
      rewards = data?.rewards;
      stats = data?.challenge;
      snapshot = raw;
      savedStage = 1;
      games.clear();
      if (!data) return 1;
      for (const [key, record] of Object.entries(data.games || {})) {
        const id = Number(key);
        if (rewards || stats || (Number.isInteger(id) && validRecord(id, record))) games.set(id, record);
        else if (!layoutMismatch && Number.isInteger(id) && id >= legacyStart && levels[id - 1] && !levelFor(id, record)) {
          // Even a complete but mismatched edition must not erase an older save on the next edit.
          layoutMismatch = true;
          storageFailed();
          $('storage').textContent = '퍼즐과 기록이 맞지 않아 저장과 백업을 멈췄어요. 페이지를 다시 불러와 주세요.';
        }
      }
      if (Number.isInteger(data.stage) && levels[data.stage - 1]) savedStage = data.stage;
      return savedStage;
    } catch {
      if (snapshot === undefined) {
        games.clear();
        rewards = stats = undefined;
        savedStage = 1;
        snapshot = null;
      }
      storageFailed();
      return stage || 1;
    }
  }

  // A second tab may have changed this very board. Keep its confirmed cells
  // and finished attempts intact, and apply only this gesture's edits.
  function mergeMarks(remote) {
    const { hits, misses } = counts([...remote]);
    const ended = hits === puzzle.n || misses === maxLives;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] === remote[i]) continue;
      if (ended || cells[i] === baseMarks[i] || remote[i] === 'o' || remote[i] === '!') {
        cells[i] = remote[i];
        drafts.delete(i);
        paintCell(i);
      }
    }
  }

  function storageFailed() {
    $('storage').hidden = false;
    records?.storageFailed();
  }

  function reload() {
    snapshot = undefined;
    play(restore(), false, { fromStorage: true });
  }

  function withRecordLock(apply, failed) {
    if (navigator.locks) navigator.locks.request('udoku.nas.v1', apply).catch(failed);
    else apply();
  }

  // A purchase and its board are one local write. Never retry an old write
  // against another tab's snapshot or a different player.
  function persist(data = progress()) {
    if (records && !records.current()) return false;
    if (!$('storage').hidden) return false;
    const previous = snapshot;
    const raw = JSON.stringify(data);
    try {
      if (localStorage.getItem(saveKey) !== previous) {
        reload();
        return false;
      }
      if (raw === previous) return true;
      if ((records && !records.current()) || !$('storage').hidden) return false;
      localStorage.setItem(saveKey, raw);
      if (records && !records.current()) return false;
      if (localStorage.getItem(saveKey) !== raw) {
        reload();
        return false;
      }
      snapshot = raw;
      savedStage = data.stage;
    } catch {
      storageFailed();
      return false;
    }
    // The sync callback can install another player's board synchronously.
    const attempt = cells;
    records?.changed(previous, raw);
    return attempt === cells;
  }

  function award(latest, reset, hitIndex) {
    const entry = rewardFor();
    if (reset && entry.assisted) entry.assisted = false;
    const first = !latest?.cleared;
    if (first && rewards?.streak && maxLives - lives > counts([...(latest?.marks ?? '')]).misses) {
      rewards.streak = 0;
    }
    // Opening a completed board, or merging somebody else's win, earns nothing.
    if (found !== puzzle.n || hitIndex < 0 || latest?.marks[hitIndex] === 'o') return;
    const earned = entry.assisted ? 0 : lives === maxLives ? 2 : 1;
    const upgraded = earned > entry.medal;
    if (upgraded) {
      rewards ??= wallet();
      entry.medal = earned;
      rewards.stages[stage] = entry;
    }
    let gain = 0;
    if (first) {
      rewards ??= wallet();
      rewards.progress = (rewards.progress + 1) % 5;
      rewards.streak = lives === maxLives ? (rewards.streak + 1) % 3 : 0;
      const bonus = Number(!rewards.progress) + Number(lives === maxLives && !rewards.streak);
      gain = Math.min(10 - rewards.candy, bonus);
      rewards.candy += gain;
    }
    receipt = { first, gain, upgraded };
  }

  function save(reset = false, hitIndex = -1, inputTime) {
    if (records && !records.current()) return;
    if (run) {
      if (run.elapsed != null) return;
      updateStatus();
      if (finished()) finishChallenge(inputTime, hitIndex);
      else if (hitIndex >= 0) celebrate(buttons[hitIndex].dataset.color);
      return;
    }
    restore();
    const latest = games.get(stage);
    // A different layout cannot share coordinates, a paid clue or a completion stamp.
    if (levelFor(stage, latest) !== puzzle) return play(stage, false, { fromStorage: true });
    if (!reset && latest && latest.marks !== baseMarks) mergeMarks(latest.marks);
    updateStatus();
    award(latest, reset, hitIndex);
    baseMarks = cells.join('');
    games.set(stage, {
      layout: signature(puzzle),
      marks: baseMarks,
      cleared: found === puzzle.n || latest?.cleared === true
    });
    if (!persist() && $('storage').hidden) return;
    updateCandy();
    if (hitIndex >= 0 && cells[hitIndex] === 'o') celebrate(buttons[hitIndex].dataset.color);
    else if (finished()) showResult();
  }

  function counts(marks) {
    return {
      hits: marks.filter(value => value === 'o').length,
      misses: marks.filter(value => value === '!').length
    };
  }

  function updateStatus() {
    const { hits, misses } = counts(cells);
    found = hits;
    lives = maxLives - misses;
    renderStatus(cells, found, lives);
    updatePractice();
  }

  function renderStatus(marks, hits, remaining) {
    $('found').textContent = hits;
    $('puddings').setAttribute('aria-label', '남은 푸딩 ' + remaining + '개');
    [...$('puddings').children].forEach((img, i) => img.classList.toggle('lost', i >= remaining));
    const ended = remaining === 0 || hits === puzzle.n;
    $('hint').hidden = ended || !$('clue').hidden;
    $('result').hidden = !ended;
    $('result').textContent = remaining === 0 ? (run ? '푸딩 소진 · 결과 보기' : '푸딩 소진 · 재도전') : '성공! 결과 보기';
    board.setAttribute('aria-disabled', String(ended || !!explanation));
    const collected = new Set();
    marks.forEach((mark, i) => {
      if (mark === 'o') collected.add(buttons[i].dataset.color);
    });
    for (const bunny of collection.children) {
      const color = bunny.dataset.color;
      const done = collected.has(color);
      if (bunny.disabled === done && bunny.hasAttribute('aria-label')) continue;
      bunny.disabled = done;
      bunny.setAttribute('aria-label', colorLabels[color] +
        (done ? ', 찾음' : ', 미발견, 길게 눌러 같은 색 강조'));
      if (done) bunny.removeAttribute('aria-pressed');
      else bunny.setAttribute('aria-pressed', 'false');
    }
  }

  // Only a confirmed local double tap celebrates. Let the last face appear before the modal.
  async function celebrate(color) {
    const bunny = collection.children[color];
    const last = finished();
    bunny.classList.add('celebrate');
    await Promise.allSettled(bunny.getAnimations().map(animation => animation.finished));
    if (last && bunny.isConnected && !dialog.open && bunny.classList.contains('celebrate')) showResult();
    bunny.classList.remove('celebrate');
  }

  function paintCell(index, reveal = false) {
    const button = buttons[index];
    const mark = explanation ? explanation.marks[index] : cells[index];
    const row = Math.floor(index / puzzle.n), col = index % puzzle.n;
    button.dataset.mark = mark;
    const draft = drafts.get(index);
    if (draft) button.dataset.draft = draft;
    else delete button.dataset.draft;
    let note = '';
    if (explanation) {
      const step = explanation.steps[explanation.index];
      for (const [role, label] of Object.entries(clueLabels)) {
        const show = role === 'assume' ? step.assume === index : step[role].includes(index);
        button.classList.toggle('clue-' + role, show);
        if (show) note += ', ' + label;
      }
    } else if (draft) note = draft === 'o' ? ', 연습 우사기' : ', 연습 ×';
    button.setAttribute('aria-label',
      (row + 1) + '행 ' + (col + 1) + '열, ' + colorLabels[button.dataset.color] + ', ' + description[mark] + note);
    if (mark !== 'o' && button.firstChild) button.replaceChildren();
    if (mark === 'o' && !button.firstChild) {
      const image = new Image();
      image.src = 'assets/usagi.png';
      image.alt = '';
      image.draggable = false;
      if (reveal) image.className = 'reveal';
      button.append(image);
    }
  }

  // One SVG overlay keeps each edge a single stroke, even at fractional cell sizes.
  function gridLines() {
    const { n, regions } = puzzle;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 ' + n + ' ' + n);
    svg.setAttribute('aria-hidden', 'true');
    const paths = ['', ''];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const color = regions[y][x];
        const start = 'M' + x + ' ' + y;
        if (x) paths[Number(regions[y][x - 1] !== color)] += start + 'v1';
        if (y) paths[Number(regions[y - 1][x] !== color)] += start + 'h1';
      }
    }
    for (const d of paths) {
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('d', d);
      path.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.append(path);
    }
    return svg;
  }

  function setColor(button, color) {
    button.dataset.color = color;
    button.style.setProperty('--tile', 'var(--color-' + color + ', hsl(' + color * 137.5 + ' 64% 83%))');
  }

  function play(id, reset = false, { fromStorage = false, nextRun = null, onFinished = showResult } = {}) {
    if (!fromStorage && records && !records.current()) return;
    clearClue();
    receipt = null;
    const previous = cells;
    cancelGesture(!fromStorage);
    if (previous !== cells) return;
    practicing = false;
    drafts.clear();
    $('replayClue').hidden = true;
    $('replayClue').onclick = null;
    if (fromStorage) {
      for (const id of ['balance', 'remaining', 'clears', 'perfect', 'offer']) $(id).textContent = '';
    }
    if (dialog.open && (!fromStorage || $('records').hidden)) dialog.close();
    if (!fromStorage && !nextRun) restore();
    cancelAnimationFrame(timerFrame);
    run = nextRun;
    $('picker').disabled = $('retry').disabled = $('result').disabled = false;
    stage = id;
    puzzle = run ? run.puzzle : levelFor(id, games.get(id));
    const { n } = puzzle;
    baseMarks = (run ? null : games.get(id)?.marks) ?? '.'.repeat(n * n);
    cells = reset ? Array(n * n).fill('.') : [...baseMarks];
    document.querySelector('main').classList.toggle('challenging', !!run);
    $('challengeHud').hidden = !run;
    $('challengeStats').replaceChildren();
    $('challengeTime').textContent = '00:00.00';
    $('challengeTries').textContent = $('challengeBest').textContent = '';
    $('stage').textContent = run ? n + '×' + n : id + '단계';
    $('picker').setAttribute('aria-label', (run ? '챌린지 메뉴' : '단계 선택') + ', 현재 ' + $('stage').textContent);
    $('total').textContent = n;
    $('goal').textContent = n + '×' + n + ' 판에는 총 ' + n + '마리예요.';
    $('feedback').textContent = '';
    collection.replaceChildren();
    for (let color = 0; color < n; color++) {
      const bunny = $('colorBunny').content.firstElementChild.cloneNode(true);
      setColor(bunny, color);
      collection.append(bunny);
    }
    board.style.setProperty('--n', n);
    board.replaceChildren();
    buttons = [];
    puzzle.regions.flat().forEach((color, i) => {
      const button = document.createElement('button');
      button.tabIndex = i === 0 ? 0 : -1;
      setColor(button, color);
      buttons.push(button);
      paintCell(i);
      board.append(button);
    });
    board.append(gridLines());
    window.UdokuZoom?.reset();
    if (run) {
      updateStatus();
      updateChallengeHud();
      run.started = performance.now();
      tick();
    } else if (fromStorage) {
      updateStatus();
      updateCandy();
      if (finished() && !dialog.open) onFinished();
    } else save(reset);
  }

  function finished() {
    return !lives || found === puzzle.n;
  }

  function updatePractice() {
    $('practice').setAttribute('aria-pressed', String(practicing));
    $('clearPractice').hidden = !practicing && !drafts.size;
    board.classList.toggle('practicing', practicing);
    board.setAttribute('aria-label', practicing ? '퍼즐 판, 연습 모드' : '퍼즐 판');
  }

  $('practice').onclick = $('clearPractice').onclick = event => {
    cancelGesture();
    if (dialog.open || finished() || !$('clue').hidden || (records && !records.current())) return;
    if (event.currentTarget === $('practice')) {
      practicing = !practicing;
      $('feedback').textContent = practicing ? '연습 모드예요. 정답을 확인하지 않아요.' : '이제 정식 판에 표시해요.';
    } else {
      for (const index of drafts.keys()) {
        drafts.delete(index);
        paintCell(index);
      }
      if (!practicing) $('practice').focus({ preventScroll: true });
      $('feedback').textContent = '연습 표시만 지웠어요.';
    }
    updatePractice();
  };

  // An official stroke over a draft always starts by writing a real ×,
  // even when the draft itself was placed over an older gray ×.
  function cross(index) {
    const marked = practicing ? drafts.get(index) === 'x' : !drafts.has(index) && cells[index] === 'x';
    return marked ? '.' : 'x';
  }

  function putMark(index, mark) {
    if (practicing) {
      if ((drafts.get(index) ?? '.') === mark) return;
      if (mark === '.') drafts.delete(index);
      else drafts.set(index, mark);
    } else {
      if (!drafts.has(index) && cells[index] === mark) return;
      drafts.delete(index);
      cells[index] = mark;
    }
    paintCell(index, mark === 'o' && !practicing);
  }

  function tap(index, type, time, quick = true) {
    const inputTime = performance.now();
    if (explanation || (records && !records.current())) return;
    clearClue();
    const previous = lastTap;
    lastTap = null;
    if (finished() || dialog.open || cells[index] === '!' || cells[index] === 'o') return;
    if (quick && previous?.index === index && previous.type === type && time - previous.time <= tapWindow) {
      // The first tap already drew a cross. Toggle against the pre-tap draft.
      if (practicing) return putMark(index, previous.draft === 'o' ? '.' : 'o');
      const hit = isAnswer(puzzle, index);
      putMark(index, hit ? 'o' : '!');
      const attempt = cells;
      save(false, hit ? index : -1, inputTime);
      if (attempt === cells && cells[index] === (hit ? 'o' : '!')) {
        $('feedback').textContent = hit ? '우사기를 찾았어요!' : '틀렸어요. 남은 푸딩 ' + lives + '개.';
      }
    } else {
      if (quick) lastTap = { index, time, type, draft: drafts.get(index) };
      putMark(index, cross(index));
      if (!practicing) save();
    }
  }

  function point(event, bounds) {
    return {
      x: (event.clientX - bounds.left) * puzzle.n / bounds.width,
      y: (event.clientY - bounds.top) * puzzle.n / bounds.height
    };
  }

  function indexAt({ x, y }) {
    const n = puzzle.n;
    return x >= 0 && y >= 0 && x < n && y < n ? Math.floor(y) * n + Math.floor(x) : -1;
  }

  function brush(index) {
    clearClue();
    if (index < 0 || cells[index] === '!' || cells[index] === 'o') return;
    // The first editable cell sets the mode for the whole stroke, including revisits.
    gesture.mode ??= cross(index);
    putMark(index, gesture.mode);
  }

  // Split at every grid crossing. Sampling each open interval skips cells that the
  // line only touches at a corner, and handles leaving and re-entering the board.
  function trace(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const cuts = [0, 1];
    for (let k = 0; k <= puzzle.n; k++) {
      const tx = (k - a.x) / dx, ty = (k - a.y) / dy;
      if (tx > 0 && tx < 1) cuts.push(tx);
      if (ty > 0 && ty < 1) cuts.push(ty);
    }
    cuts.sort((u, v) => u - v);
    for (let i = 1; i < cuts.length; i++) {
      if (cuts[i] - cuts[i - 1] < 1e-9) continue;
      const t = (cuts[i] + cuts[i - 1]) / 2;
      brush(indexAt({ x: a.x + dx * t, y: a.y + dy * t }));
    }
    brush(indexAt(b));
  }

  function move(event) {
    if (event.pointerId !== gesture?.id) return;
    const next = point(event, gesture.bounds);
    const distance = Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y);
    if (!gesture.drag) {
      // Small touch/pen wobble can cross an edge. Keep the original point
      // until a drag begins, so the first traced segment starts at press.
      const mouseCrossed = event.pointerType === 'mouse' && indexAt(next) !== gesture.start;
      if (!mouseCrossed && distance <= gesture.slop) return;
      gesture.drag = true;
      lastTap = null;
      brush(gesture.start);
    }
    trace(gesture.position, next);
    gesture.position = next;
  }

  function cancelGesture(commit = true) {
    lastTap = null;
    clearHighlight();
    if (!gesture) return;
    const { id, drag, practice } = gesture;
    gesture = null;
    if (board.hasPointerCapture(id)) board.releasePointerCapture(id);
    if (drag && commit && !practice) save();
  }

  function focusColor(color) {
    for (const cell of buttons) cell.classList.toggle('dim', color != null && cell.dataset.color !== color);
  }

  function highlightColor(bunny, input) {
    clearClue();
    lastTap = null;
    bunny.focus({ preventScroll: true });
    highlight = { bunny, ...input };
    bunny.setAttribute('aria-pressed', 'true');
    focusColor(bunny.dataset.color);
  }

  function clearHighlight() {
    if (!highlight) return;
    const { bunny, pointerId } = highlight;
    highlight = null;
    bunny.setAttribute('aria-pressed', 'false');
    if (pointerId != null && bunny.hasPointerCapture(pointerId)) bunny.releasePointerCapture(pointerId);
    focusColor(null);
  }

  collection.addEventListener('contextmenu', event => event.preventDefault());
  collection.addEventListener('focusout', clearHighlight);
  collection.addEventListener('keydown', event => {
    if (explanation || (event.key !== ' ' && event.key !== 'Enter')) return;
    event.preventDefault();
    if (!event.repeat && !highlight && !gesture && !event.target.disabled) {
      highlightColor(event.target, { key: event.key });
    }
  });
  collection.addEventListener('keyup', event => {
    if (event.key === highlight?.key) clearHighlight();
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    document.addEventListener(name, event => {
      if (event.pointerId === highlight?.pointerId) clearHighlight();
    });
  }
  document.addEventListener('visibilitychange', clearHighlight);

  document.addEventListener('pointerdown', event => {
    if (explanation) return;
    if (highlight) {
      event.preventDefault();
      return;
    }
    const bunny = event.target.closest('#collection button');
    if (bunny && !bunny.disabled && !gesture && event.button === 0 && event.isPrimary && !dialog.open) {
      event.preventDefault();
      bunny.setPointerCapture(event.pointerId);
      highlightColor(bunny, { pointerId: event.pointerId });
      return;
    }
    if (gesture || !board.contains(event.target) || event.button !== 0 || !event.isPrimary) {
      cancelGesture();
      return;
    }
    if (finished() || dialog.open || (records && !records.current())) return;
    const bounds = board.getBoundingClientRect();
    const position = point(event, bounds);
    const start = indexAt(position);
    if (start < 0) return;
    event.preventDefault();
    board.setPointerCapture(event.pointerId);
    gesture = {
      id: event.pointerId, bounds, position, start, time: event.timeStamp, drag: false, practice: practicing,
      x: event.clientX, y: event.clientY, slop: event.pointerType === 'mouse' ? 5 : 10
    };
  });

  board.addEventListener('pointermove', event => {
    if (!gesture) return;
    for (const sample of event.getCoalescedEvents?.() || []) move(sample);
    move(event);
  });
  board.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    move(event);
    const { start, drag, time, practice } = gesture;
    gesture = null;
    if (!drag) tap(start, event.pointerType, event.timeStamp, event.timeStamp - time <= tapWindow);
    else if (!practice) save();
  });
  for (const name of ['pointercancel', 'lostpointercapture']) {
    board.addEventListener(name, event => {
      if (gesture?.id === event.pointerId) cancelGesture();
    });
  }
  board.addEventListener('contextmenu', event => event.preventDefault());
  window.addEventListener('blur', cancelGesture);
  window.addEventListener('pagehide', cancelGesture);
  window.addEventListener('resize', cancelGesture);

  board.addEventListener('keydown', event => {
    if (explanation) return;
    const index = buttons.indexOf(event.target);
    const n = puzzle.n;
    const moves = { ArrowUp: -n, ArrowDown: n, ArrowLeft: -1, ArrowRight: 1 };
    if (event.key in moves) {
      event.preventDefault();
      lastTap = null;
      const next = index + moves[event.key];
      if (!buttons[next] || (Math.abs(moves[event.key]) === 1 && Math.floor(next / n) !== Math.floor(index / n))) return;
      buttons[index].tabIndex = -1;
      buttons[next].tabIndex = 0;
      buttons[next].focus();
    } else if (event.repeat) event.preventDefault();
  });
  board.addEventListener('click', event => {
    // Real pointers are processed on release. Native keyboard/assistive clicks have detail 0.
    const index = buttons.indexOf(event.target);
    if (event.detail === 0 && index >= 0 && !gesture && !highlight) tap(index, 'keyboard', event.timeStamp);
  });

  function openPanel(title, content, actions = [], image = '') {
    clearClue();
    cancelGesture();
    // Opening a panel manually supersedes a pending end-of-round dialog.
    for (const bunny of collection.querySelectorAll('.celebrate')) bunny.classList.remove('celebrate');
    $('heading').textContent = title;
    for (const id of ['rules', 'levels', 'challengePanel', 'treats', 'message', 'records', 'players']) $(id).hidden = content !== id;
    $('illustration').hidden = !image;
    if (image) $('illustration').src = 'assets/' + image;
    $('actions').replaceChildren();
    for (const [i, [label, handler]] of actions.entries()) {
      const button = document.createElement('button');
      if (i === 0) button.className = 'primary';
      button.textContent = label;
      button.onclick = handler;
      $('actions').append(button);
    }
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    $('close').focus({ preventScroll: true });
  }

  function updateCandy() {
    const { candy } = wallet();
    $('candyCount').textContent = candy;
    $('candy').setAttribute('aria-label', '힌트 · 사탕 ' + candy + '개');
  }

  function clearClue() {
    if ($('clue').hidden) return;
    clearTimeout(clueTimer);
    $('clue').hidden = true;
    $('clue').replaceChildren();
    $('hint').hidden = finished();
    $('feedback').textContent = '';
    board.querySelector('.ears')?.remove();
    if (!explanation) return;
    explanation = null;
    document.querySelector('main').classList.remove('explaining');
    document.querySelector('nav').hidden = false;
    $('clueNav').hidden = true;
    $('clueStep').textContent = '';
    collection.inert = false;
    buttons.forEach((button, i) => {
      button.disabled = false;
      button.classList.remove('clue-focus', 'clue-blocked', 'clue-reason', 'clue-assume');
      paintCell(i);
    });
    updateStatus();
  }

  function showStep(index) {
    if (!explanation || !explanation.steps[index] || (records && !records.current())) return;
    const { steps } = explanation;
    explanation.index = index;
    $('clue').textContent = steps[index].text;
    $('clueStep').textContent = (index + 1) + ' / ' + steps.length;
    $('cluePrev').disabled = index === 0;
    $('clueNext').disabled = index === steps.length - 1;
    buttons.forEach((button, i) => paintCell(i));
    if ($('clueNext').disabled) $('clueDone').focus({ preventScroll: true });
    else if (!index) $('clueNext').focus({ preventScroll: true });
  }

  function showExplanation(steps, marks) {
    // Project the purchased position onto the UI without swapping out cells,
    // the current attempt's counters, or the version used for persistence.
    explanation = { steps, marks, index: 0 };
    document.querySelector('main').classList.add('explaining');
    document.querySelector('nav').hidden = true;
    $('clueNav').hidden = false;
    $('clue').hidden = false;
    collection.inert = true;
    for (const button of buttons) button.disabled = true;
    board.setAttribute('aria-label', '첫 힌트 구매 당시의 판, 풀이 중 입력 잠김');
    const view = [...marks];
    const { hits, misses } = counts(view);
    renderStatus(view, hits, maxLives - misses);
    showStep(0);
  }

  $('cluePrev').onclick = () => { if (explanation) showStep(explanation.index - 1); };
  $('clueNext').onclick = () => { if (explanation) showStep(explanation.index + 1); };
  $('clueDone').onclick = () => {
    if (!explanation || (records && !records.current())) return;
    clearClue();
    $('candy').focus({ preventScroll: true });
  };

  function showEars(index) {
    const wasPracticing = practicing;
    practicing = false;
    updatePractice();
    $('hint').hidden = true;
    $('clue').hidden = false;
    const ears = document.createElement('span');
    ears.className = 'ears';
    ears.setAttribute('aria-hidden', 'true');
    buttons[index].append(ears);
    $('clue').textContent = (wasPracticing ? '연습 모드를 껐어요. ' : '') + '귀가 보이는 칸을 두 번 눌러 보세요!';
    $('feedback').textContent = buttons[index].getAttribute('aria-label') + '에 귀가 보여요.';
    clueTimer = setTimeout(clearClue, 3800);
  }

  // Validate the entire presentation before charging, including later steps.
  function validatedSteps(marks) {
    const { steps } = window.UdokuHints?.explain(puzzle.regions, marks) ?? {};
    if (!Array.isArray(steps) || !steps.length) return null;
    const valid = i => Number.isInteger(i) && i >= 0 && i < marks.length;
    for (const step of steps) {
      if (typeof step?.text !== 'string' || !step.text.trim() || step.text.length > 62 ||
          (step.assume !== null && (!valid(step.assume) || !'.x'.includes(marks[step.assume])))) return null;
      for (const group of [step.focus, step.blocked, step.reason]) {
        if (!Array.isArray(group)) return null;
        for (const i of group) if (!valid(i)) return null;
      }
    }
    return steps;
  }

  function earIndex(marks) {
    const { index, color, message } = window.UdokuHints?.next(puzzle.regions, marks) ?? {};
    if (!Number.isInteger(index) || !buttons[index] || !isAnswer(puzzle, index) || marks[index] === 'o' ||
        !Number.isInteger(color) || Number(buttons[index].dataset.color) !== color ||
        typeof message !== 'string' || !message.trim()) return null;
    return index;
  }

  function sameBoard(before) {
    if (run) return false;
    if (records && !records.current()) return false;
    if (!$('storage').hidden) return true;
    try {
      if (before === snapshot && localStorage.getItem(saveKey) === before && levelFor(stage, games.get(stage)) === puzzle &&
          (games.get(stage)?.marks ?? '.'.repeat(cells.length)) === baseMarks) return true;
    } catch {
      storageFailed();
      return false;
    }
    reload();
    if (!dialog.open) {
      $('message').textContent = '최신 기록을 불러왔어요. 판을 확인하고 다시 시도해 주세요.';
      openPanel('기록이 바뀌었어요', 'message');
    }
    return false;
  }

  function showCandy(notice = '') {
    if (!sameBoard(snapshot)) return;
    const before = snapshot;
    const { candy, progress, streak } = wallet();
    const { used, assisted, clue } = rewardFor();
    const price = prices[used];
    const replay = $('replayClue');
    // Older purchases have no original board. Never substitute today's marks.
    replay.hidden = !clue || !$('storage').hidden;
    replay.disabled = false;
    $('balance').textContent = '사탕 ' + candy + '개';
    $('remaining').textContent = '이 단계에 ' + (2 - used) + '회 남음';
    $('clears').textContent = progress + ' / 5';
    $('perfect').textContent = streak + ' / 3';
    if (!$('storage').hidden) notice = '기록을 저장할 수 없어 힌트를 쓸 수 없어요. 사탕은 그대로예요.';
    else if (finished()) notice ||= '이번 도전이 끝났어요. 다른 단계에서도 사탕을 쓸 수 있어요.';
    else if (!price) notice ||= '이 단계의 힌트를 모두 썼어요. 재도전해도 횟수는 돌아오지 않아요.';
    else if (candy < price) notice ||= '힌트에 사탕 ' + price + '개가 필요해요. 새 단계를 깨고 ' + (price - candy) + '개 더 모아 볼까요?';
    const offer = used ? (practicing ? '연습 모드가 꺼지고 ' : '') + '우사기 귀가 잠깐 보여요.\n직접 두 번 눌러 찾아 주세요.' :
      '지금 정식 판에서 한 수를 차근차근 설명해요.\n연습 표시는 풀이에 쓰지 않아요.';
    $('offer').textContent = notice || offer;
    if (!replay.hidden) {
      $('offer').textContent += '\n다시 보기에서는 첫 힌트를 샀을 때의 판이 보여요.';
      if (!assisted && !finished()) $('offer').textContent += '\n다시 보면 이번 도전에서는 별과 왕관을 받을 수 없어요.';
    }
    replay.setAttribute('aria-describedby', 'offer');

    function choose(event) {
      const button = event.currentTarget;
      const replaying = button === replay;
      if (button.disabled || button.hidden) return;
      replay.disabled = true;
      const buy = $('actions').querySelector('.primary');
      if (buy) buy.disabled = true;
      // Unlike the payment button, the replay button is reused across panels.
      const active = () => dialog.open && !$('treats').hidden && button.isConnected && button.onclick === choose;
      const confirm = () => {
        if (!active() || !sameBoard(before)) return;
        if (document.hidden || !$('storage').hidden || (!replaying && finished()) || rewardFor().used !== used ||
            wallet().candy !== candy || cells.join('') !== baseMarks) return showCandy();
        useClue(replaying);
      };
      // Share the profile-switch lock when available. LAN HTTP also checks
      // ownership, the visible marks and the exact pre-confirmation snapshot.
      withRecordLock(confirm, () => {
        if (active()) showCandy('기록을 확인하지 못했어요. 다시 시도해 주세요.');
      });
    }
    replay.onclick = replay.hidden ? null : choose;
    const actions = notice ? [] : [['사탕 ' + price + '개 쓰기', choose], ['취소', () => dialog.close()]];
    openPanel(notice ? '사탕과 힌트' : (used ? '두 번째 힌트' : '첫 번째 힌트'), 'treats', actions);
  }

  function useClue(replaying) {
    const previous = rewardFor();
    const marks = replaying ? previous.clue : baseMarks;
    const ears = !replaying && previous.used === 1;
    let steps, index;
    try {
      if (ears) index = earIndex(marks);
      else if (marks) steps = validatedSteps(marks);
    } catch { /* A missing or failed solver must never cost candy. */ }
    if (ears ? index == null : !steps) {
      return showCandy('지금은 단서를 찾지 못했어요. 사탕은 그대로예요.');
    }
    // A replay is read-only except for recording help on an unassisted retry.
    if (!replaying || (!previous.assisted && !finished())) {
      const entry = { ...previous, assisted: true };
      if (!replaying) {
        if (!previous.used) entry.clue = marks;
        entry.used++;
      }
      const current = wallet();
      const price = replaying ? 0 : prices[previous.used];
      const data = progress({ ...current, candy: current.candy - price, stages: { ...current.stages, [stage]: entry } });
      data.games[stage] ??= { layout: signature(puzzle), marks: baseMarks, cleared: false };
      if (!persist(data)) {
        if (dialog.open && !$('storage').hidden) showCandy();
        return;
      }
      games.set(stage, data.games[stage]);
      rewards = data.rewards;
      updateCandy();
    }
    dialog.close();
    window.UdokuZoom?.reset();
    if (ears) showEars(index);
    else showExplanation(steps, marks);
  }

  function medalIcon(medal) {
    const symbol = medal === 2 ? 'crown' : 'star';
    return document.querySelector('#rules use[href="#' + symbol + '"]').parentNode.cloneNode(true);
  }

  function renderPage() {
    const first = page * pageSize + 1;
    const end = Math.min(first + pageSize - 1, levels.length);
    $('choices').replaceChildren();
    for (let id = first; id <= end; id++) {
      const button = document.createElement('button');
      const cleared = games.get(id)?.cleared;
      const started = games.get(id)?.marks.match(/[^.]/);
      const { medal } = rewardFor(id);
      button.textContent = id;
      if (medal) button.append(medalIcon(medal));
      button.classList.toggle('cleared', !!cleared);
      button.setAttribute('aria-label', id + '단계' + (cleared ? ' 완료' : started ? ' 진행 중' : '') +
        (medal ? ' · ' + medalNames[medal] : ''));
      if (id === stage) button.setAttribute('aria-current', 'step');
      else if (!cleared && started) button.classList.add('started');
      button.onclick = () => play(id);
      $('choices').append(button);
    }
    $('prev').disabled = first === 1;
    $('next').disabled = end === levels.length;
    $('range').textContent = first + ' – ' + end;
  }

  function showLevels() {
    if (records && !records.current()) return;
    restore();
    updateCandy();
    page = Math.floor((stage - 1) / pageSize);
    const total = [...games.values()].filter(record => record.cleared).length;
    $('progress').textContent = levels.length + '단계 중 ' + total + '단계 완료';
    renderPage();
    openPanel('단계 선택', 'levels');
  }

  function clockText(ms) {
    if (ms == null) return '—';
    const two = value => String(value).padStart(2, '0');
    return two(Math.floor(ms / 60000)) + ':' + two(Math.floor(ms / 1000) % 60) + '.' + two(Math.floor(ms / 10) % 100);
  }

  function tick() {
    // Elapsed time is independent of animation frames, menu visibility and background throttling.
    $('challengeTime').textContent = clockText(performance.now() - run.started);
    timerFrame = requestAnimationFrame(tick);
  }

  function updateChallengeHud() {
    $('challengeTries').textContent = run.tries + '회째';
    $('challengeBest').textContent = '최고 ' + clockText(stats[puzzle.n].bestMs);
  }

  function refreshChallenge() {
    if (records && !records.current()) return false;
    restore();
    if (run) {
      // A replacement cannot inherit a running board, even if an older tab
      // removed its attempt without updating the connection metadata.
      const latest = stats?.[puzzle.n];
      if (!latest || latest.tries < run.tries) {
        reload();
        return false;
      }
      updateChallengeHud();
    }
    return true;
  }

  function renderChallengeStats() {
    $('challengeStats').replaceChildren();
    for (const n of challengeSizes) {
      const row = document.createElement('div');
      const size = document.createElement('b'), tries = document.createElement('span'), best = document.createElement('strong');
      size.textContent = n + '×' + n;
      tries.textContent = '시도 ' + (stats?.[n]?.tries ?? 0) + '회';
      best.textContent = '최고 ' + clockText(stats?.[n]?.bestMs);
      row.append(size, tries, best);
      $('challengeStats').append(row);
    }
  }

  // Read the latest counters inside the same lock used for purchases and player
  // changes. A stats-only edit must not move another tab's regular stage.
  function saveStats(n, entry) {
    const data = progress();
    data.stage = savedStage;
    data.challenge = { ...stats, [n]: entry };
    if (!persist(data)) return false;
    stats = data.challenge;
    return true;
  }

  function startChallenge(event, same = false) {
    const button = event.currentTarget, attempt = cells;
    const active = () => attempt === cells && button.isConnected && dialog.open === (button !== $('retry'));
    if (button.disabled || !active() || (records && !records.current())) return;
    button.disabled = true;
    const fail = message => {
      button.disabled = false;
      if (!active()) return;
      $('message').textContent = message;
      openPanel('도전을 시작하지 못했어요', 'message');
    };
    const n = same ? puzzle.n : challengeSizes[Math.floor(Math.random() * challengeSizes.length)];
    let next;
    try {
      next = same ? puzzle : window.UdokuChallenge.generate(n);
      if (!validPuzzle(next, n)) throw new Error();
    } catch {
      return fail('판을 만들지 못했어요. 잠시 후 다시 시도해 주세요.');
    }
    const unavailable = () => fail('시도 횟수를 저장할 수 없어요. 기록을 확인하고 다시 시도해 주세요.');
    withRecordLock(() => {
      button.disabled = false;
      if (!active() || document.hidden || !refreshChallenge()) return;
      const { tries = 0, bestMs = null } = stats?.[n] ?? {};
      if (tries === maxTries) return fail('이 크기의 시도 횟수가 저장 한도에 도달했어요.');
      if (!saveStats(n, { tries: tries + 1, bestMs })) return unavailable();
      play(stage, false, { nextRun: { puzzle: next, tries: tries + 1 } });
    }, unavailable);
  }

  function finishChallenge(inputTime, hitIndex) {
    const round = run, n = puzzle.n;
    cancelAnimationFrame(timerFrame);
    round.elapsed = Math.max(1, Math.floor(inputTime - round.started));
    $('challengeTime').textContent = clockText(round.elapsed);
    if (!lives) {
      if (refreshChallenge()) showResult();
      return;
    }

    // Freeze on the final input, before lock contention, storage or celebration.
    $('picker').disabled = $('retry').disabled = $('result').disabled = true;
    const complete = (saved, improved = false) => {
      if (run !== round) return;
      $('picker').disabled = $('retry').disabled = $('result').disabled = false;
      round.unsaved = !saved;
      round.improved = improved;
      updateChallengeHud();
      if (!dialog.open) celebrate(buttons[hitIndex].dataset.color);
    };
    withRecordLock(() => {
      if (run !== round || !refreshChallenge()) return;
      const latest = stats[n];
      if (latest.bestMs != null && latest.bestMs <= round.elapsed) return complete(true);
      const saved = saveStats(n, { tries: latest.tries, bestMs: round.elapsed });
      complete(saved, saved);
    }, () => complete(false));
  }

  function returnToLevels() {
    if (!run || (records && !records.current())) return;
    restore();
    play(stage, false, { fromStorage: true, onFinished: showLevels });
  }

  function challengeChoice(label, action) {
    return [label, event => {
      if (!event.currentTarget.isConnected || (event.currentTarget !== $('retry') && !dialog.open)) return;
      if (!run || finished()) return action(event);
      $('message').textContent = '지금 판은 이어서 풀 수 없어요. 시도 횟수와 기존 최고 기록은 남아요.' +
        (action === returnToLevels ? '' : '\n다시 시작하면 시도 횟수가 1회 늘어요.');
      openPanel('지금 도전을 그만둘까요?', 'message', [[label, action], ['취소', () => dialog.close()]]);
    }];
  }

  const sameChallenge = challengeChoice('같은 판 재도전', event => startChallenge(event, true));
  const newChallenge = challengeChoice('새 판', startChallenge);
  const leaveChallenge = challengeChoice('일반 복귀', returnToLevels);

  function showChallengeMenu() {
    if (!refreshChallenge()) return;
    renderChallengeStats();
    const actions = run ? [newChallenge, leaveChallenge] : [['랜덤 도전', startChallenge]];
    actions.push(['취소', () => dialog.close()]);
    openPanel('챌린지', 'challengePanel', actions);
  }

  function showChallengeResult() {
    const best = stats[puzzle.n].bestMs;
    $('message').textContent = puzzle.n + '×' + puzzle.n + ' · ' + run.tries + '회째\n' +
      '이번 기록 ' + clockText(run.elapsed) + ' · 최고 ' + clockText(best) +
      (run.improved ? '\n신기록이에요!' : '') + (run.unsaved ? '\n최고 기록을 저장하지 못했어요.' : '');
    openPanel(lives ? '챌린지 성공!' : '푸딩을 모두 썼어요', 'message',
      [sameChallenge, newChallenge, leaveChallenge], lives ? 'usagi.png' : 'pudding.svg');
  }

  function showResult() {
    if (run) return showChallengeResult();
    const final = stage === levels.length;
    const { candy, progress, streak } = wallet();
    const balance = '보유 사탕 ' + candy + '개' + (candy === 10 ? ' (가득 찼어요!)' : '');
    if (lives === 0) {
      $('message').textContent = '푸딩을 모두 썼어요. 다시 찾아볼까요?\n' + balance;
      openPanel('아쉬워요!', 'message', [['재도전', retry], ['단계 선택', showLevels]], 'pudding.svg');
    } else {
      const best = rewardFor().medal;
      const message = $('message');
      message.textContent = '우사기 ' + found + '마리를 모두 찾았어요!';
      if (best) {
        const badge = document.createElement('strong');
        badge.className = 'medal';
        badge.append(medalIcon(best), receipt?.upgraded ? medalNames[best] + '을 받았어요!' : '최고 훈장 · ' + medalNames[best]);
        message.append(badge);
      } else message.append('\n');
      if (receipt && !receipt.first) message.append('다시 풀 때는 사탕을 받지 않아요.\n');
      const amount = document.createElement('strong');
      amount.className = 'amount';
      amount.append($('candy').querySelector('svg').cloneNode(true),
        (receipt?.gain ? '사탕 +' + receipt.gain + '개 · ' : '') + balance);
      message.append(amount, '새 단계 ' + progress + '/5 · 푸딩 3개 연속 ' + streak + '/3');
      openPanel(final ? '마지막 단계 성공!' : stage + '단계 성공!', 'message',
        final ? [['단계 선택', showLevels], ['다시 풀기', retry]] :
          [['다음 단계', () => play(stage + 1)], ['단계 선택', showLevels]], 'usagi.png');
    }
  }

  function retry() {
    if (sameBoard(snapshot)) play(stage, true);
  }

  $('picker').onclick = () => run ? showChallengeMenu() : showLevels();
  $('challengeOpen').onclick = showChallengeMenu;
  $('candy').onclick = () => showCandy();
  $('prev').onclick = () => { page--; renderPage(); };
  $('next').onclick = () => { page++; renderPage(); };
  $('close').onclick = () => dialog.close();
  $('result').onclick = () => run || lives ? showResult() : retry();
  $('help').onclick = () => openPanel('게임 방법', 'rules', [['알겠어요', () => dialog.close()]]);
  $('retry').onclick = event => {
    if (run) return sameChallenge[1](event);
    if (finished() || cells.every(mark => mark === '.')) return retry();
    $('message').textContent = '지금 단계의 표시와 정답을 지우고 푸딩 3개로 다시 시작해요. 쓴 힌트 횟수와 최고 훈장은 그대로예요.';
    openPanel('다시 도전할까요?', 'message', [['재도전', retry], ['취소', () => dialog.close()]]);
  };

  // Opening a board (including after a NAS download) is not an edit.
  records = window.createRecordMenu?.({
    $, dialog, openPanel, saveKey, normalize, description,
    // The in-memory fallback is incomplete when an edition could not be matched.
    progress: () => layoutMismatch ? null : progress(),
    drawing: () => !!gesture, reload
  });
  window.addEventListener('storage', event => {
    if (event.key !== saveKey && event.key !== null) return;
    const menu = dialog.open && !$('challengePanel').hidden;
    if ((run || menu) && refreshChallenge() && menu) renderChallengeStats();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && run) returnToLevels();
  });
  play(restore(), false, { fromStorage: true });
})();

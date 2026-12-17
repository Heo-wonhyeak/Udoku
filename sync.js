'use strict';

// The game still owns udoku.v1. Keep credentials and the last acknowledged
// snapshot separate: an interrupted upload cannot turn a local edit into a GET.
window.createRecordMenu = function ({ $, dialog, openPanel, saveKey, normalize, progress, description, drawing, reload }) {
  const web = /^https?:$/.test(location.protocol);
  const metaKey = 'udoku.nas.v1';
  const validKey = key => typeof key === 'string' && /^[0-9a-f]{32}$/.test(key);
  const validRevision = n => Number.isSafeInteger(n) && n > 0;
  const dimensions = n => n + '×' + n;
  const blank = JSON.stringify({ stage: 1, games: {} });
  const icons = ['bunny', 'pudding', 'berry', 'clover', 'star', 'cloud'];
  const iconNames = ['토끼', '푸딩', '딸기', '클로버', '별', '구름'];
  let meta = { generation: 0 }, stored = null;
  let conflict, issue, timer, request;
  let listRequest, selection;
  let unavailable = false;

  function nickname(value) {
    if (typeof value !== 'string' || /[\p{Cc}\p{Cs}]/u.test(value)) return '';
    const name = value.trim().normalize('NFC');
    return [...name].length <= 16 ? name : '';
  }

  // Only the two public fields may travel from an API response into storage.
  function playerInfo(value) {
    const name = nickname(value?.name), avatar = value?.avatar;
    if (!name || name !== value.name || !Number.isInteger(avatar) || !icons[avatar]) throw 400;
    return { name, avatar };
  }

  function badge(index) {
    const span = document.createElement('span');
    span.className = 'avatar';
    span.setAttribute('aria-hidden', 'true');
    span.style.setProperty('--badge', 'var(--color-' + [1, 5, 0, 2, 4, 3][index] + ')');
    if (icons[index] === 'pudding') {
      const image = new Image();
      image.alt = '';
      image.src = 'assets/pudding.svg';
      span.append(image);
    } else {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      const use = document.createElementNS(ns, 'use');
      use.setAttribute('href', '#' + icons[index]);
      svg.append(use);
      span.append(svg);
    }
    return span;
  }

  function identify(container, player) {
    const name = document.createElement('bdi');
    name.textContent = player.name;
    container.replaceChildren(badge(player.avatar), name);
  }

  function challengeResult(entry) {
    if (!entry) return '기록 없음';
    const { tries, bestMs } = entry;
    // Preserve all three decimal places even for very large safe integers.
    const ms = String(bestMs).padStart(4, '0');
    const best = bestMs === null ? '없음' : ms.slice(0, -3) + '.' + ms.slice(-3) + '초';
    return '시도 ' + tries + '회 · 최고 ' + best;
  }

  function summary(raw) {
    const { stage, games, rewards, challenge } = JSON.parse(raw);
    const entries = Object.values(games);
    const cleared = entries.filter(record => record.cleared).length;
    const started = entries.filter(record => !record.cleared && /[^.]/.test(record.marks)).length;
    let result = stage + '단계 · 완료 ' + cleared + '개 · 진행 중 ' + started + '개';
    if (rewards) {
      const medals = Object.values(rewards.stages);
      const clues = medals.filter(s => s.clue).length;
      result += ' · 사탕 ' + rewards.candy + '개 · 별 ' + medals.filter(s => s.medal === 1).length +
        '개 · 왕관 ' + medals.filter(s => s.medal === 2).length + '개' +
        (clues ? ' · 첫 풀이 ' + clues + '개' : '');
    }
    for (const [size, entry] of Object.entries(challenge ?? {})) {
      result += '\n챌린지 ' + dimensions(size) + ' · ' + challengeResult(entry);
    }
    return result;
  }

  function comparison(raw, remote) {
    const result = ['NAS · ' + summary(remote)];
    const { games: mine, rewards: ours, challenge: localRuns } = JSON.parse(raw);
    const { games: other, rewards: theirs, challenge: remoteRuns } = JSON.parse(remote);
    // A hint can change the save without changing a single square. Show
    // counters and the first affected stage even when the board also differs.
    const compare = (label, a, b) => {
      if (a !== b) result.push(label + ' · 이 기기 ' + a + ' / NAS ' + b);
    };
    const compareMarks = (label, a, b) => {
      // The same stage can have different editions. Cells then have no correspondence.
      if (a && b && a.length !== b.length) {
        compare(label + ' 판 크기', dimensions(Math.sqrt(a.length)), dimensions(Math.sqrt(b.length)));
        return true;
      }
      const size = (a || b).length, n = Math.sqrt(size);
      for (let i = 0; i < size; i++) {
        const here = a?.[i] ?? '.', there = b?.[i] ?? '.';
        if (here === there) continue;
        result.push(label + ' ' + (Math.floor(i / n) + 1) + '행 ' + (i % n + 1) + '열',
          '이 기기 ' + description[here] + ' / NAS ' + description[there]);
        return true;
      }
      return false;
    };
    compare('사탕', (ours?.candy ?? 5) + '개', (theirs?.candy ?? 5) + '개');
    compare('첫 완료', (ours?.progress ?? 0) + '/5', (theirs?.progress ?? 0) + '/5');
    compare('푸딩 3개 연속 완료', (ours?.streak ?? 0) + '/3', (theirs?.streak ?? 0) + '/3');
    const medals = ['없음', '별', '왕관'];
    const ids = new Set([...Object.keys(ours?.stages ?? {}), ...Object.keys(theirs?.stages ?? {})]);
    for (const id of ids) {
      const a = ours?.stages[id], b = theirs?.stages[id], label = id + '단계 ';
      const before = result.length;
      compare(label + '힌트', (a?.used ?? 0) + '회', (b?.used ?? 0) + '회');
      compare(label + '이번 도전', a?.assisted ? '힌트 사용' : '미사용', b?.assisted ? '힌트 사용' : '미사용');
      compare(label + '최고 훈장', medals[a?.medal ?? 0], medals[b?.medal ?? 0]);
      if (result.length !== before) break;
    }
    // The first purchase can differ even after both devices retry to a blank board.
    for (const id of ids) {
      const a = ours?.stages[id]?.clue, b = theirs?.stages[id]?.clue;
      if (a === b) continue;
      const label = id + '단계 첫 풀이';
      if (a && b) compareMarks(label + ' 차이 ·', a, b);
      else compare(label, a ? '있음' : '없음', b ? '있음' : '없음');
      break;
    }
    if (result.length === 1 && JSON.stringify(ours) !== JSON.stringify(theirs)) {
      result.push('보상 기록 형식이 달라요. 표시되는 보상은 같아요.');
    }
    for (const size of [13, 14, 15]) {
      compare('챌린지 ' + dimensions(size), challengeResult(localRuns?.[size]), challengeResult(remoteRuns?.[size]));
    }
    for (const id of new Set([...Object.keys(mine), ...Object.keys(other)])) {
      const a = mine[id], b = other[id];
      if (!!a?.cleared !== !!b?.cleared) {
        result.push(id + '단계 · ' + (a?.cleared ? '이 기기' : 'NAS') + '에서만 완료');
        break;
      }
      if (compareMarks('첫 차이 · ' + id + '단계', a?.marks, b?.marks)) break;
    }
    return result.join('\n');
  }

  function replacement(previous, next) {
    const { rewards: before, challenge: oldRuns } = JSON.parse(previous);
    const { rewards: after, challenge: newRuns } = JSON.parse(next);
    const dropsRewards = !!before && !after;
    // Match the server guard for paid hints, including 1.3 purchases without a snapshot.
    const changesClue = Object.entries(before?.stages ?? {}).some(([id, entry]) =>
      entry.used && entry.clue !== after?.stages[id]?.clue);
    const losesChallenge = Object.entries(oldRuns ?? {}).some(([size, { tries, bestMs }]) => {
      const entry = newRuns?.[size];
      return !entry || entry.tries < tries || (bestMs !== null && (entry.bestMs === null || entry.bestMs > bestMs));
    });
    const warning = (dropsRewards ? '\n사탕은 5개로 돌아가고 힌트 사용 기록과 훈장이 사라져요.' : '') +
      (changesClue ? '\n첫 풀이가 달라요. 선택한 기록에 있는 풀이만 다시 볼 수 있어요.' : '') +
      (losesChallenge ? '\n챌린지 시도 횟수가 줄거나 더 좋은 최고 기록이 사라져요.' : '');
    return { replaceRewards: dropsRewards || changesClue || losesChallenge, warning };
  }

  function local() {
    if (unavailable) return normalize(progress());
    try {
      const raw = localStorage.getItem(saveKey);
      if (raw === null) return meta.key ? null : normalize(progress());
      return normalize(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  function pending(raw) {
    return !!meta.key && (meta.sending || raw !== meta.base);
  }

  // The board and connection are separate localStorage keys. A generation
  // number alone cannot prove which tab wrote a board in a simultaneous switch.
  function owned(raw) {
    return !!raw && (raw === meta.base || raw === meta.draft);
  }

  function sameVersion(a, b) {
    return a.key === b.key && a.generation === b.generation &&
      a.revision === b.revision && a.base === b.base && a.sending === b.sending;
  }

  function render() {
    const connected = !!meta.key;
    const opened = dialog.open && !$('records').hidden;
    const choosing = dialog.open && !$('players').hidden;
    const raw = opened || connected || choosing ? local() : null;
    const waiting = pending(raw);
    const busy = !!request;
    $('close').disabled = !!(choosing && selection?.submitting && !selection.target);
    let label = '이 기기';
    let info = web ? '닉네임은 게임 상단에서 등록하세요. 여기서는 코드만 사용하는 개인 기록을 만들거나 이어갈 수 있어요.' :
      '기록을 내보낸 뒤 NAS 주소로 게임을 열어 가져오세요.';
    if (unavailable) {
      label = '저장 불가';
      info = '이 창의 기록을 백업하세요. 브라우저 저장을 허용한 뒤 다시 열어 주세요.';
    } else if ((connected || opened || choosing) && !raw) {
      label = '기록 확인';
      info = '이 기기 기록을 확인할 수 없어 동기화를 멈췄어요.';
    } else if (conflict) {
      label = '충돌 해결';
      info = owned(raw) ? '두 기록이 달라요. NAS 전송을 멈췄어요. 백업 후 사용할 기록을 선택하세요.' :
        '이 기기의 판이 현재 플레이어의 기록인지 확인할 수 없어 전송을 멈췄어요. 먼저 백업한 뒤 두 기록을 비교하세요.';
    } else if (busy) {
      label = waiting ? '저장 중' : '확인 중';
      info = waiting ? '이 기기에 저장했어요. NAS에 보내는 중이에요.' : 'NAS와 연결 중이에요.';
    } else if (issue) {
      label = waiting ? '전송 대기' : '확인 필요';
      info = issue + (waiting ? ' 이 기기에 보관 중이에요.' : '');
    } else if (connected) {
      label = waiting ? '전송 대기' : 'NAS 저장됨';
      info = waiting ? '이 기기에 저장했어요. NAS에 전송한 뒤 로그아웃할 수 있어요.' :
        meta.player ? '다른 기기에서 내 닉네임과 PIN으로 이어갈 수 있어요.' :
          '개인 기록이 NAS에 저장됐어요. 연결 코드를 보관하거나 플레이어 이름을 붙여 주세요.';
    }
    $('saveState').textContent = label;
    $('recordsButton').classList.toggle('alert', !!(unavailable || conflict || issue || (connected && !raw)));
    if (web) {
      const label = meta.player?.name || (connected ? '코드 연결 중' : '플레이어 선택');
      const avatar = meta.player?.avatar ?? 0;
      const button = $('playerButton');
      if (button.dataset.icon !== String(avatar)) {
        button.querySelector('.avatar').replaceWith(badge(avatar));
        button.dataset.icon = avatar;
      }
      $('playerName').textContent = label;
      button.setAttribute('aria-label', connected ? '플레이어 선택 · ' + label : label);
      if (choosing) renderPlayers(raw, info);
    }
    if (!opened) return;
    $('summary').textContent = raw ? summary(raw) : '';
    $('saveInfo').textContent = info;
    $('versions').hidden = !conflict;
    $('comparison').textContent = conflict && raw ? comparison(raw, conflict.raw) : '';
    $('pairing').hidden = !web || connected || unavailable;
    $('paired').hidden = !connected;
    $('syncNow').textContent = conflict ? 'NAS 다시 확인' : issue || waiting ? '동기화 재시도' : '지금 동기화';
    $('importSave').disabled = busy || connected || unavailable;
    $('exportSave').disabled = !raw;
    $('backupHint').textContent = connected ?
      '백업에는 연결 코드가 없어요. 가져오려면 연결을 먼저 해제하세요.' :
      'JSON 파일에 게임 기록만 담아요. 연결 코드는 포함하지 않아요.';
    for (const id of ['createProfile', 'newPlayer', 'connect', 'syncNow', 'takeRemote', 'keepLocal', 'disconnect', 'logout']) {
      $(id).disabled = busy || unavailable || !raw;
    }
    $('logout').disabled ||= waiting || !!conflict;
  }

  function storageFailed() {
    unavailable = true;
    $('storage').hidden = false;
    clearTimeout(timer);
    request?.abort();
    render();
  }

  function hideCodes() {
    $('playerPin').value = '';
    $('codeEntry').hidden = $('codeView').hidden = true;
    $('inputCode').value = $('outputCode').value = $('copyHint').textContent = '';
    $('enterCode').setAttribute('aria-expanded', 'false');
    $('showCode').setAttribute('aria-expanded', 'false');
    $('showCode').textContent = '연결 코드 보기';
  }

  function resetPlayers() {
    listRequest?.abort();
    listRequest = selection = null;
    $('nickname').value = $('playerPin').value = $('playerNotice').textContent = '';
    $('playerHint').textContent = $('originInfo').textContent = '';
    $('playerList').replaceChildren();
    $('selectedPlayer').replaceChildren();
  }

  function clearSession() {
    request?.abort();
    request = conflict = issue = null;
    clearTimeout(timer);
    hideCodes();
    resetPlayers();
    $('summary').textContent = $('comparison').textContent = $('message').textContent = '';
    $('notice').textContent = '';
    $('actions').replaceChildren();
    $('choices').replaceChildren();
    $('heading').textContent = $('progress').textContent = $('range').textContent = '';
    if (dialog.open) dialog.close();
  }

  // Serialize two tabs confirming a switch at once, without holding a lock
  // across network requests. Plain LAN HTTP still uses the storage checks.
  function withSessionLock(apply) {
    if (web && navigator.locks) return navigator.locks.request(metaKey, apply);
    return apply();
  }

  // A replacement, profile change or logout invalidates even a suspended tab's
  // old board. Ordinary edits within one generation still use game.js mergeMarks.
  function current(initial = false) {
    try {
      let value = localStorage.getItem(metaKey);
      if (stored === value) return true;
      const next = value ? JSON.parse(value) : { generation: 0 };
      if (!Number.isSafeInteger(next.generation) || (next.key !== undefined &&
          (!web || !validKey(next.key) || !validRevision(next.revision) ||
           !next.base || normalize(JSON.parse(next.base)) !== next.base))) throw new Error();
      if (next.player !== undefined) {
        if (!next.key) throw new Error();
        next.player = playerInfo(next.player);
      }
      // Complete an interrupted player switch before interpreting any board
      // as a local edit. Only the new owner's validated snapshot may be used.
      if (next.installing === true) {
        if (!next.key) throw new Error();
        if (localStorage.getItem(metaKey) !== value) return current(initial);
        localStorage.setItem(saveKey, next.base);
        delete next.installing;
        value = JSON.stringify(next);
        localStorage.setItem(metaKey, value);
      }
      const switched = meta.generation !== next.generation || meta.key !== next.key;
      if (!sameVersion(meta, next)) issue = conflict = null;
      stored = value;
      meta = next;
      if (!initial && switched) {
        clearSession();
        reload();
        render();
        return false;
      }
    } catch {
      if (!unavailable) storageFailed();
    }
    return true;
  }

  // On owner changes, publish a recoverable handoff before touching udoku.v1.
  // A crash between the two keys must never cause a PUT to the previous owner.
  function store(next, raw) {
    if (unavailable) return false;
    let old, handoff;
    try {
      if (localStorage.getItem(metaKey) !== stored) {
        current();
        return false;
      }
      if (raw !== undefined) {
        old = localStorage.getItem(saveKey);
        if (next.key && next.key !== meta.key && old !== raw) {
          if (raw !== next.base) return false;
          handoff = JSON.stringify({ ...next, installing: true });
          localStorage.setItem(metaKey, handoff);
          if (localStorage.getItem(metaKey) !== handoff) {
            current();
            return false;
          }
        }
        if (raw === null) localStorage.removeItem(saveKey);
        else localStorage.setItem(saveKey, raw);
      }
      const value = JSON.stringify(next);
      localStorage.setItem(metaKey, value);
      meta = next;
      stored = value;
      return true;
    } catch {
      try {
        if (old !== undefined && localStorage.getItem(saveKey) !== old) {
          if (old === null) localStorage.removeItem(saveKey);
          else localStorage.setItem(saveKey, old);
        }
        if (handoff && localStorage.getItem(metaKey) === handoff) {
          if (stored === null) localStorage.removeItem(metaKey);
          else localStorage.setItem(metaKey, stored);
        }
      } catch { /* Storage is no longer accessible. */ }
      storageFailed();
      return false;
    }
  }

  function replace(raw, profile = {}) {
    if (!store({ generation: meta.generation + 1, ...profile }, raw)) return;
    clearSession();
    reload();
    render();
  }

  function menu() {
    if (!current()) return;
    resetPlayers();
    hideCodes();
    $('notice').textContent = '';
    openPanel('게임 기록', 'records');
    render();
  }

  function confirmChange(title, message, action, accept, cancel = menu) {
    const before = local(), session = meta, previousConflict = conflict;
    hideCodes();
    resetPlayers();
    $('message').textContent = message;
    openPanel(title, 'message', [[action, event => {
      const button = event.currentTarget;
      return withSessionLock(() => {
        if (!dialog.open || !button.isConnected || !current()) return;
        if (meta !== session || before !== local() || request || unavailable || previousConflict !== conflict) {
          menu();
          $('notice').textContent = '기록이 바뀌었어요. 다시 확인해 주세요.';
          return;
        }
        accept();
      });
    }], ['취소', cancel]]);
  }

  $('recordsButton').hidden = false;
  $('recordsButton').onclick = menu;
  dialog.addEventListener('cancel', event => {
    if ($('close').disabled) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      hideCodes();
      resetPlayers();
      $('actions').replaceChildren();
    }
  });
  $('exportSave').onclick = () => {
    if (!current()) return;
    const raw = local();
    if (!raw) return render();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
    link.download = 'udoku-' + Date.now() + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  };
  $('importSave').onclick = () => $('backupFile').click();
  $('backupFile').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    $('notice').textContent = '';
    if (!file || !current() || meta.key) return;
    const session = meta;
    let raw;
    try {
      if (file.size <= 1024 * 1024) raw = normalize(JSON.parse(await file.text()));
    } catch { /* Invalid or unreadable backup. */ }
    if (!current() || session !== meta || !dialog.open || $('records').hidden) return;
    if (!raw) {
      $('notice').textContent = '올바른 우도쿠 백업 JSON 파일인지 확인하세요. 기록은 그대로예요.';
      return;
    }
    const existing = local();
    confirmChange('백업을 가져올까요?', (existing ? '현재 · ' + summary(existing) + '\n' : '') + '백업 · ' + summary(raw) +
      '\n이 브라우저의 모든 단계와 챌린지 기록을 덮어써요.' + (existing ? replacement(existing, raw).warning : ''),
    '덮어쓰기', () => replace(raw));
  };

  function schedule(delay = 450) {
    clearTimeout(timer);
    if (meta.key && !unavailable && !conflict) timer = setTimeout(() => synchronize(), delay);
  }

  function changed(previous, raw) {
    if (!meta.key || unavailable) return;
    // Only extend a board this connection acknowledges. An unverified board
    // must stay unverified even when the user makes another mark on it.
    if (owned(previous) && local() === raw) {
      store({ ...meta, draft: raw });
    }
    if (!request && !conflict) schedule();
    render();
  }

  async function api(path, controller, { method = 'GET', key, body, expected = 200, replaceRewards } = {}) {
    const headers = {};
    if (key) headers.Authorization = 'Bearer ' + key;
    if (body) headers['Content-Type'] = 'application/json';
    if (replaceRewards) headers['X-Udoku-Replace-Rewards'] = '1';
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch('/api/' + path, {
        method, headers, mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: controller.signal, body: body ? JSON.stringify(body) : undefined
      });
      if (res.status !== expected && !(method === 'PUT' && res.status === 409)) throw res.status;
      return { status: res.status, data: await res.json() };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function contact({ method, key, raw, revision, identity, replaceRewards }, receive) {
    if (request || unavailable || !web) return;
    const session = meta;
    const form = identity && selection;
    if (form) form.submitting = true;
    const controller = new AbortController();
    request = controller;
    clearTimeout(timer);
    if (!identity) issue = null;
    $('notice').textContent = '';
    render();
    const create = method === 'POST' && !!raw;
    const login = identity && identity.avatar === undefined;
    const path = login ? 'players/login' : identity ? 'players' : create ? 'profiles' : 'progress';
    try {
      const { data, status } = await api(path, controller, {
        method, key, replaceRewards, expected: create ? 201 : 200,
        body: raw ? { ...identity, revision, progress: JSON.parse(raw) } : identity
      });
      await withSessionLock(() => {
        if (!current() || unavailable || controller.signal.aborted) return;
        if (identity && (selection !== form || !dialog.open)) return;
        // A gesture during a PUT changes only the draft. Its acknowledgement
        // still establishes the new base for the same connection and version.
        if (session !== meta && !(method === 'PUT' && sameVersion(session, meta))) {
          if (identity) playerError('다른 탭에서 기록이 바뀌었어요. 목록에서 다시 선택하세요.');
          return;
        }
        const player = identity || data.player !== undefined ? playerInfo(data.player) :
          key === meta.key ? meta.player : undefined;
        if (identity && (player.name !== identity.name ||
            player.avatar !== (login ? form.target.avatar : identity.avatar))) throw 400;
        if (identity && key) {
          receive({ player });
          return;
        }
        const base = normalize(data.progress);
        if (!validRevision(data.revision) || !base ||
            (!key && !validKey(data.key)) || (create && data.revision !== 1) ||
            (method === 'PUT' && status === 200 && data.revision !== revision + 1) ||
            (raw && status !== 409 && raw !== base)) throw 400;
        receive({ key: key || data.key, revision: data.revision, base, player }, status);
      });
    } catch (status) {
      if (!current() || unavailable || session !== meta) return;
      if (identity) {
        if (selection !== form || !dialog.open) return;
        if (status === 401 && login) playerError('PIN이 맞지 않아요. 닉네임과 PIN을 확인하세요.');
        else if (status === 401) playerError('연결 코드를 확인하고 다시 연결해 주세요.');
        else if (status === 409 && key) await checkRegistration(session, form, controller);
        else if (status === 409) playerError('이미 등록된 닉네임이에요. 내 이름이면 목록에서 PIN으로 이어가세요. 다른 사람의 이름이면 새 별명을 써 주세요.');
        else if (status === 429) playerError('요청이 많아요. 잠시 후 다시 시도하세요.');
        else if (status === 400) playerError('닉네임과 PIN, 게임 버전을 확인해 주세요.');
        else playerError('NAS 응답을 확인하지 못했어요. 다시 시도하기 전에 목록을 확인하세요.');
        return;
      }
      if (status === 401) issue = '연결 코드가 맞지 않아요. 코드와 NAS 주소를 확인하세요.';
      else if (status === 429) issue = '요청이 많아요. 잠시 후 다시 시도하세요.';
      else if (status === 400) issue = '기록 형식이나 게임 버전을 확인하세요.';
      else issue = 'NAS에 연결하지 못했어요. 우도쿠 NAS 서버 주소와 네트워크를 확인하세요.';
      if (status !== 401 && status !== 400) schedule(status === 429 ? 60000 : 10000);
    } finally {
      if (form) form.submitting = false;
      if (request === controller) {
        request = null;
        if (!issue && !conflict && meta.key && !unavailable) {
          const latest = local();
          if (latest && pending(latest)) schedule();
        }
        render();
      }
    }
  }

  // A lost PUT response is ambiguous, even if the user undoes the edit.
  // Keep sending=true until a matching acknowledgement or an explicit choice.
  function synchronize(useRevision, replaceRewards = false) {
    if (!current() || !meta.key || unavailable || request) return;
    const session = meta;
    const raw = local();
    if (!raw) return render();
    // Focus and visibility events must not interrupt an open PIN editor.
    if (selection && !useRevision && !pending(raw)) return;
    // Unverified differences (including legacy offline saves) only trigger
    // a read. The user must compare and explicitly choose before any upload.
    const write = !!useRevision || (pending(raw) && owned(raw) && !conflict);
    if (!current() || session !== meta) return;
    if (write && !meta.sending && !store({ ...meta, sending: true })) return;
    contact({ method: write ? 'PUT' : 'GET', key: meta.key, raw: write ? raw : null,
      revision: useRevision || meta.revision, replaceRewards }, (profile, status) => {
        const latest = local();
        if (!latest) return;
        // Adding a name elsewhere changes neither progress nor revision.
        if (profile.player && !meta.player && !store({ ...meta, player: profile.player })) return;
        const changedOnServer = profile.revision !== meta.revision || profile.base !== meta.base;
        if (!write && !changedOnServer && !conflict && owned(latest)) return;
        if (status === 409 || (!write && (conflict || pending(latest) || profile.revision <= meta.revision))) {
          if (latest !== profile.base) {
            conflict = { raw: profile.base, revision: profile.revision };
            return;
          }
        } else if (!write && latest !== profile.base) {
          if (drawing()) return schedule();
          replace(profile.base, profile);
          return;
        }
        // A newer local gesture made during the PUT remains dirty against base.
        const draft = latest !== profile.base && owned(latest) ? latest : undefined;
        if (store({ generation: meta.generation, ...profile, draft })) conflict = null;
      });
  }

  $('syncNow').onclick = () => synchronize();
  $('takeRemote').onclick = () => {
    if (!current() || !conflict) return;
    const { raw, revision } = conflict;
    const mine = local();
    if (!mine) return render();
    const { warning } = replacement(mine, raw);
    confirmChange('NAS 기록을 쓸까요?', summary(raw) + '\n이 기기의 미전송 기록은 사라져요.' + warning,
      'NAS 기록 사용', () => replace(raw, { key: meta.key, revision, base: raw, player: meta.player }));
  };
  $('keepLocal').onclick = () => {
    if (!current() || !conflict) return;
    const { revision, raw } = conflict;
    const mine = local();
    if (!mine) return render();
    const { warning, replaceRewards } = replacement(raw, mine);
    confirmChange('NAS를 덮어쓸까요?', summary(mine) +
      '\n다른 기기에서 저장한 기록을 이 기기 기록으로 교체해요.' + warning,
      'NAS 덮어쓰기', () => {
        menu();
        conflict = null;
        synchronize(revision, replaceRewards);
      });
  };

  function create(fresh) {
    if (!current() || meta.key) return;
    const before = local();
    if (!before) return render();
    contact({ method: 'POST', raw: fresh ? blank : before }, profile => {
      const latest = local();
      if (!latest || (fresh && before !== latest)) {
        issue = '기록이 바뀌어 새 기록으로 전환하지 않았어요.';
        return;
      }
      if (fresh) replace(blank, profile);
      else if (!store({ generation: meta.generation + 1, ...profile }, latest)) return;
      menu();
    });
  }
  $('createProfile').onclick = () => create(false);
  $('newPlayer').onclick = () => {
    confirmChange('새 개인 기록 만들기', '기존 기록을 복사하지 않고 빈 1단계로 시작해요. ' +
      '이 브라우저의 기존 기록은 지워지니 먼저 백업하세요.', '빈 1단계로 시작', () => {
        menu();
        create(true);
      });
  };

  $('enterCode').onclick = () => {
    const open = $('codeEntry').hidden;
    hideCodes();
    if (!open) return;
    $('codeEntry').hidden = false;
    $('enterCode').setAttribute('aria-expanded', 'true');
    $('inputCode').focus();
  };
  $('connect').onclick = () => {
    if (!current() || meta.key) return;
    const key = $('inputCode').value.trim().toLowerCase();
    if (!validKey(key)) {
      $('notice').textContent = '32자리 연결 코드를 확인하세요.';
      return;
    }
    $('inputCode').value = '';
    contact({ method: 'GET', key }, profile => {
      if (!dialog.open || $('records').hidden) return;
      confirmChange('내 기록 이어하기', 'NAS · ' + summary(profile.base) +
        '\n이 브라우저의 모든 단계와 챌린지 기록을 NAS 기록으로 교체해요. 필요한 기록은 먼저 백업하세요.',
      'NAS 기록으로 교체', () => replace(profile.base, profile));
    });
  };
  $('showCode').onclick = () => {
    if (!current() || !meta.key) return;
    if (!$('codeView').hidden) return hideCodes();
    $('codeView').hidden = false;
    $('showCode').setAttribute('aria-expanded', 'true');
    $('showCode').textContent = '연결 코드 숨기기';
    $('outputCode').value = meta.key;
    $('copyHint').textContent = '복사가 안 되면 코드를 길게 눌러 전체 선택 후 복사하세요.';
  };
  $('copyCode').onclick = async () => {
    if (!current() || !meta.key || $('codeView').hidden) return;
    const session = meta;
    try {
      await navigator.clipboard.writeText(meta.key);
      if (session === meta) $('copyHint').textContent = '복사했어요. 공용 기기에서는 클립보드도 비워 주세요.';
    } catch {
      if (session !== meta) return;
      $('outputCode').focus();
      $('outputCode').select();
      $('copyHint').textContent = '선택된 코드를 직접 복사하세요.';
    }
  };
  $('disconnect').onclick = () => {
    if (!current() || !meta.key) return;
    confirmChange('연결만 해제할까요?', '공용 기기에서는 로그아웃을 사용하세요. ' +
      '미전송 기록을 포함해 이 브라우저에 진행이 남아요. 다시 연결하려면 코드를 보관하세요.',
    '기록 유지 후 해제', () => replace(local()));
  };
  $('logout').onclick = event => {
    if (!current() || !meta.key || pending(local()) || conflict) return;
    const resumeHint = meta.player ? '기록은 NAS에 저장됐어요. 닉네임과 PIN으로 다시 이어갈 수 있어요.' :
      '내 연결 코드를 따로 보관했나요? 기록은 NAS에 남아요.';
    confirmChange('공용 기기 로그아웃', resumeHint +
      '\n이 브라우저의 코드와 기록은 지워져요. 복사했다면 클립보드도 비워 주세요.',
    meta.player ? '로그아웃' : '코드 보관 후 로그아웃', () => replace(null),
    event.currentTarget === $('playerLogout') ? players : menu);
  };

  function canSwitch(raw) {
    return raw && !unavailable && !pending(raw) && !conflict;
  }

  function renderPlayers(raw, info) {
    const blocked = !canSwitch(raw) || !!request;
    const attach = meta.key && !meta.player;
    $('playerHint').textContent = blocked ? info :
      attach ? '연결 코드로 플레이 중이에요. 이 기록에 이름을 붙이면 PIN으로도 이어갈 수 있어요.' :
      meta.player ? '지금은 ' + meta.player.name + '님의 기록이에요.\n다른 닉네임을 누르면 전환할 수 있어요.' :
        '내 닉네임을 골라 PIN으로 이어가세요.';
    $('registerPlayer').textContent = attach ? '이 기록에 이름 붙이기' : '새 플레이어 등록';
    $('registerPlayer').disabled = blocked;
    $('playerLogout').hidden = !meta.key;
    $('playerLogout').disabled = blocked;
    for (const card of $('playerList').children) {
      const active = card.querySelector('bdi').textContent === meta.player?.name;
      if (active) card.setAttribute('aria-current', 'true');
      else card.removeAttribute('aria-current');
      card.disabled = blocked || active;
    }
    if (!selection) return;
    const changed = selection.session !== meta || selection.before !== raw;
    $('submitPlayer').textContent = selection.submitting ? '확인 중…' :
      selection.target ? '기록 확인' : selection.attach ? '이름 붙이기' : '등록하고 시작';
    $('submitPlayer').disabled = blocked || changed;
    $('backToPlayers').disabled = !!selection.submitting;
    for (const input of $('identity').querySelectorAll('input, #avatars button')) {
      input.disabled = !!selection.submitting || changed || !canSwitch(raw);
    }
    if (changed || !canSwitch(raw)) {
      $('playerPin').value = '';
      $('playerNotice').textContent = '기록이 바뀌었어요. 목록에서 다시 확인하세요.';
    }
  }

  async function players() {
    if (!current() || !web) return;
    hideCodes();
    resetPlayers();
    $('directory').hidden = false;
    $('identity').hidden = true;
    $('listInfo').textContent = '목록을 불러오는 중이에요.';
    openPanel('플레이어 선택', 'players');
    render();
    const controller = new AbortController();
    listRequest = controller;
    try {
      const { data } = await api('players', controller);
      if (listRequest !== controller || !current()) return;
      const entries = data.players.map(playerInfo);
      $('listInfo').textContent = entries.length ? '' : '첫 플레이어를 등록해 보세요!';
      for (const player of entries) {
        const card = document.createElement('button');
        identify(card, player);
        card.onclick = () => editPlayer(player);
        $('playerList').append(card);
      }
      render();
    } catch (status) {
      if (listRequest === controller) $('listInfo').textContent = status === 429 ?
        '요청이 많아요. 잠시 후 다시 열어 주세요.' : '목록을 불러오지 못했어요. 우도쿠 NAS 주소와 연결을 확인하세요.';
    }
  }

  function selectIcon(index) {
    for (const [i, item] of [...$('avatars').children].entries()) {
      item.setAttribute('aria-pressed', String(i === index));
    }
    selection.avatar = index;
  }

  function describeOrigin() {
    const { before, attach } = selection;
    const discard = !meta.key && before !== blank && $('useBlank').checked;
    $('discard').hidden = !discard;
    $('discardLocal').checked = false;
    $('originInfo').textContent = attach ? '현재 NAS 기록과 연결 코드를 그대로 사용해요.' :
      meta.key ? '빈 1단계로 시작해요. 지금 플레이어의 기록은 NAS에 남아요.' :
        before === blank ? '빈 1단계로 시작해요.' : '이 기기 · ' + summary(before);
  }

  function editPlayer(target) {
    if (!current() || request) return;
    const before = local();
    if (!canSwitch(before) || (target && target.name === meta.player?.name)) return;
    resetPlayers();
    const attach = !target && meta.key && !meta.player;
    selection = { target, before, session: meta, attach };
    $('directory').hidden = true;
    $('identity').hidden = false;
    $('registration').hidden = !!target;
    $('selectedPlayer').hidden = !target;
    if (target) identify($('selectedPlayer'), target);
    else {
      selectIcon(0);
      $('origin').hidden = !!meta.key || before === blank;
      $('useBlank').checked = true;
      describeOrigin();
    }
    $('pinLabel').textContent = target ? '내 PIN 입력' : '내 PIN 정하기';
    openPanel(target ? '플레이어 확인' : attach ? '이름 붙이기' : '플레이어 등록', 'players');
    render();
    if (target) $('playerPin').focus();
  }

  function playerError(message) {
    $('playerNotice').textContent = message;
    $('playerNotice').scrollIntoView({ block: 'nearest' });
  }

  // An authenticated 409 means either the nickname or the record was taken.
  // Check the same connection without uploading or replacing any progress.
  async function checkRegistration(session, form, controller) {
    let player;
    try {
      const { data } = await api('progress', controller, { key: session.key });
      if (!validRevision(data.revision) || !normalize(data.progress)) throw 400;
      if (data.player !== undefined) player = playerInfo(data.player);
    } catch {
      if (current() && session === meta && selection === form && dialog.open) {
        playerError('닉네임이나 기록이 이미 등록됐어요. 연결이 돌아오면 기록에서 동기화한 뒤 확인하세요.');
      }
      return;
    }
    await withSessionLock(() => {
      if (!current() || session !== meta || selection !== form || !dialog.open || unavailable) return;
      if (!player) return playerError('이미 등록된 닉네임이에요. 이 기록에 쓸 다른 이름을 골라 주세요.');
      if (store({ ...meta, player })) {
        players();
        playerError('이 기록에는 이미 이름이 붙어 있어요. 현재 닉네임을 확인하세요.');
      }
    });
  }

  function submitPlayer() {
    if (!current() || !selection || request) return;
    const { target, before, session, attach, avatar } = selection;
    if (!canSwitch(before) || before !== local() || session !== meta) return render();
    const pin = $('playerPin').value;
    $('playerPin').value = $('playerNotice').textContent = '';
    const name = target?.name || nickname($('nickname').value);
    if (!name) return playerError('닉네임을 1~16자로 입력하세요. 제어 문자는 쓸 수 없어요.');
    if (!/^[0-9]{6}$/.test(pin)) return playerError('PIN은 숫자 6자리로 입력하세요.');
    if (!target && !$('discard').hidden && !$('discardLocal').checked) {
      return playerError('빈 1단계로 시작하려면 이 기기 기록 삭제에 동의해 주세요.');
    }
    // Never copy one connected player's progress into a different profile.
    const raw = target || attach ? null : !meta.key && $('useLocal').checked ? before : blank;
    const identity = target ? { name, pin } : { name, avatar, pin };
    contact({ method: 'POST', key: attach ? meta.key : undefined, raw, identity }, profile => {
      if (before !== local() || !canSwitch(before) || drawing()) {
        playerError('기록이 바뀌어 전환하지 않았어요. 목록에서 다시 확인하세요.');
        return;
      }
      if (attach) {
        if (store({ ...meta, player: profile.player })) {
          issue = null;
          dialog.close();
        }
      } else if (!target) {
        replace(profile.base, profile);
      } else {
        const warning = !meta.key ? '이 기기의 모든 단계와 챌린지 기록이 교체돼요. 필요한 기록은 먼저 백업하세요.' :
          meta.player ? '지금 플레이어의 기록은 NAS에 남아요.' :
            '지금 기록은 NAS에 남아요. 다시 이어갈 수 있도록 현재 연결 코드를 먼저 보관하세요.';
        confirmChange('이어서 할까요?', name + ' · ' + summary(profile.base) + '\n' + warning,
          '플레이어 전환', () => replace(profile.base, profile), players);
      }
    });
  }

  if (web) {
    // Avoid presenting a reusable password field to password managers.
    // Fall back to native masking if this engine or stylesheet lacks it.
    const pin = $('playerPin');
    if (getComputedStyle(pin).getPropertyValue('-webkit-text-security') !== 'disc') pin.type = 'password';
    for (const type of ['copy', 'cut', 'dragstart']) pin.addEventListener(type, event => event.preventDefault());
    $('playerButton').hidden = false;
    $('playerButton').onclick = $('backToPlayers').onclick = players;
    $('playerRecords').onclick = menu;
    $('playerLogout').onclick = $('logout').onclick;
    $('registerPlayer').onclick = () => editPlayer();
    $('useLocal').onchange = $('useBlank').onchange = describeOrigin;
    $('submitPlayer').onclick = submitPlayer;
    $('identity').oninput = () => { $('playerNotice').textContent = ''; };
    $('playerPin').onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) $('submitPlayer').click();
    };
    for (const [index, name] of iconNames.entries()) {
      const button = document.createElement('button');
      button.setAttribute('aria-label', name);
      button.append(badge(index));
      button.onclick = () => selectIcon(index);
      $('avatars').append(button);
    }
  }

  function resume() {
    if (current() && meta.key && !conflict) schedule(0);
  }
  window.addEventListener('storage', event => {
    if (event.key === null || event.key === metaKey || event.key === saveKey) {
      current();
      render();
    }
  });
  window.addEventListener('online', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', event => { if (event.persisted) resume(); });
  window.addEventListener('pagehide', hideCodes);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hideCodes();
    else resume();
  });
  current(true);
  // Never treat a missing local copy as a new empty game for a linked profile.
  if (meta.key && !unavailable) {
    try {
      if (localStorage.getItem(saveKey) === null) {
        const draft = meta.draft && normalize(JSON.parse(meta.draft)) === meta.draft ? meta.draft : null;
        store({ ...meta, sending: !!meta.sending && !!draft }, draft || meta.base);
      }
    } catch {
      storageFailed();
    }
  }
  render();
  if (meta.key) queueMicrotask(() => synchronize());
  return { current, changed, storageFailed };
};

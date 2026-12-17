'use strict';

// Run against a real, short-lived server. Credentials stay in memory and the
// isolated browser profile. Never print request bodies, errors or field values.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, randomInt } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { fits, capture, boardMarks, file } = require('./browser.cjs');
const root = path.resolve(__dirname, '..');
const click = (page, id) => page.locator('#' + id).click();
const tile = (page, index) => page.locator('#board button').nth(index);
const text = (page, id) => page.locator('#' + id).innerText();
const saved = page => page.evaluate(() => localStorage.getItem('udoku.v1'));
const state = (page, label) => page.waitForFunction(label =>
  document.getElementById('saveState').textContent === label, label);
const synced = page => state(page, 'NAS 저장됨');
async function confirm(page) {
  // The click may queue behind a different tab's session change.
  const button = await page.waitForSelector('#actions button.primary');
  await button.click();
  await page.waitForFunction(button => !button.isConnected || !document.querySelector('dialog').open ||
    !document.getElementById('storage').hidden, button);
  await button.dispose();
}
const close = page => click(page, 'close');
const menu = page => click(page, 'recordsButton');
const upload = (page, raw) => page.locator('#backupFile').setInputFiles({
  name: 'udoku.json', mimeType: 'application/json', buffer: Buffer.from(raw)
});
let checkpoint = 'server';
let failures = 0;

function watch(page) {
  page.setDefaultTimeout(6500);
  page.on('pageerror', () => failures++);
  page.on('console', message => { if (/[0-9a-f]{32}/.test(message.text())) failures++; });
  page.on('request', req => { if (/[0-9a-f]{32}/.test(req.url())) failures++; });
}

async function download(page) {
  const pending = page.waitForEvent('download');
  await click(page, 'exportSave');
  const item = await pending;
  const stream = await item.createReadStream();
  const chunks = [];
  for await (const part of stream) chunks.push(part);
  await item.delete();
  const raw = Buffer.concat(chunks).toString();
  assert.ok(!/[0-9a-f]{32}/.test(raw));
  return raw;
}

// Compare the actual purchased walkthrough across browsers, without regenerating
// the expected answer from the solver or from the device's current board.
async function readExplanation(page, marks) {
  const steps = [];
  await page.locator('main.explaining #clueNav').waitFor();
  while (true) {
    assert.equal(await boardMarks(page), marks);
    const line = await text(page, 'clue');
    assert.ok(line.trim());
    steps.push(line);
    if (await page.locator('#clueNext').isDisabled()) break;
    const count = await text(page, 'clueStep');
    await click(page, 'clueNext');
    assert.notEqual(await text(page, 'clueStep'), count);
  }
  await click(page, 'clueDone');
  assert.ok(await page.locator('#clueNav').isHidden());
  return steps;
}

async function preview(page, key) {
  await click(page, 'enterCode');
  await page.locator('#inputCode').fill(key);
  await click(page, 'connect');
}

async function code(page) {
  await click(page, 'showCode');
  const key = await page.locator('#outputCode').inputValue();
  assert.ok(/^[a-f0-9]{32}$/.test(key));
  await click(page, 'showCode');
  return key;
}

async function checkMenu(page) {
  assert.ok(await page.evaluate(() => {
    const dialog = document.querySelector('dialog');
    return dialog.scrollWidth <= dialog.clientWidth &&
      dialog.getBoundingClientRect().bottom <= innerHeight &&
      [...document.querySelectorAll('#records button, #players button, nav button')].every(button =>
        !button.offsetWidth || button.scrollWidth <= button.clientWidth + 1);
  }));
}

// Run in the page against the bundled boards. A v1 save has one record per
// visited stage, with completed boards followed by the current attempt.
function progressThrough({ stage, legacy = [] }) {
  const games = {};
  for (let id = 1; id <= stage; id++) {
    const { n, regions, solution } = legacy.includes(id) ?
      window.UDOKU_LEGACY[id - 350] : window.UDOKU_LEVELS[id - 1];
    const marks = Array(n * n).fill('.');
    const cleared = id < stage;
    if (cleared) solution.forEach((col, row) => { marks[row * n + col] = 'o'; });
    else {
      marks[solution[0]] = 'o';
      marks[(solution[0] + 1) % n] = '!';
      marks[n] = 'x';
    }
    games[id] = { layout: JSON.stringify([regions, solution]), marks: marks.join(''), cleared };
  }
  return JSON.stringify({ stage, games });
}

async function run(browser, url) {
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2
  });
  const mac = await desktop.newPage();
  const mobile = await phone.newPage();
  watch(mac);
  watch(mobile);
  let writes = 0;
  desktop.on('request', req => { if (req.method() === 'PUT') writes++; });
  checkpoint = 'legacy file';
  await mac.goto(file);
  assert.equal(await saved(mac), null);
  const legacy = await mac.evaluate(progressThrough, { stage: 104 });
  await mac.evaluate(raw => localStorage.setItem('udoku.v1', raw), legacy);
  const original = JSON.parse(legacy);
  await mac.reload();
  assert.ok(await saved(mac) === legacy);
  assert.equal(await text(mac, 'stage'), '104단계');
  assert.equal(await text(mac, 'candyCount'), '5');
  assert.equal(await boardMarks(mac), original.games[104].marks);
  assert.equal(await text(mac, 'found'), '1');
  assert.equal(await mac.locator('#puddings img.lost').count(), 1);
  await menu(mac);
  assert.equal(await text(mac, 'summary'), '104단계 · 완료 103개 · 진행 중 1개');
  assert.ok(await mac.locator('#pairing').isHidden());
  const backup = await download(mac);
  assert.ok(backup === legacy);
  await mac.goto(url);
  assert.equal(await saved(mac), null);
  await menu(mac);
  checkpoint = 'backup validation';
  for (const invalid of ['{', '{"stage":1001,"games":{}}', legacy.replace('"104":', '"1001":'),
    legacy.replace('true', '0'), legacy.replace('!', 'o'), legacy.replace('layout', 'unknown'),
    legacy.padEnd(1024 * 1024 + 1)]) {
    await upload(mac, invalid);
    await mac.locator('#notice').waitFor();
    assert.match(await text(mac, 'notice'), /JSON/);
    assert.equal(await saved(mac), null);
  }
  await upload(mac, backup);
  await mac.locator('#message').waitFor();
  assert.match(await text(mac, 'message'), /104단계 · 완료 103개 · 진행 중 1개/);
  await mac.locator('#actions button:last-child').click();
  assert.equal(await saved(mac), null);
  await upload(mac, backup);
  await confirm(mac);
  assert.ok(await saved(mac) === legacy);
  await menu(mac);
  await checkMenu(mac);
  await capture(mac, '03_현재기록과개인저장.png');
  checkpoint = 'create';
  await click(mac, 'createProfile');
  await synced(mac);
  const first = await code(mac);
  assert.ok(await download(mac) === legacy);
  await close(mac);
  await mac.reload();
  await synced(mac);
  assert.equal(writes, 0);
  assert.ok(await saved(mac) === legacy);
  await mac.evaluate(() => localStorage.removeItem('udoku.v1'));
  await mac.reload();
  await synced(mac);
  assert.equal(writes, 0);
  assert.ok(await saved(mac) === legacy);
  console.log('file v1 stage 104 / cleared + marks + lives / JSON validation, cancel, import / create & reload without PUT OK');

  checkpoint = 'phone';
  await mobile.goto(url);
  await mobile.setViewportSize({ width: 320, height: 480 });
  await fits(mobile);
  await menu(mobile);
  await checkMenu(mobile);
  await preview(mobile, randomBytes(16).toString('hex'));
  await state(mobile, '확인 필요');
  assert.equal(await saved(mobile), null);
  await mobile.locator('#inputCode').fill(first);
  await click(mobile, 'connect');
  await mobile.locator('#actions .primary').waitFor();
  assert.match(await text(mobile, 'message'), /104단계/);
  await confirm(mobile);
  await synced(mobile);
  assert.ok(await saved(mobile) === legacy);
  await mobile.evaluate(() => Promise.all([...document.images].map(img => img.decode())));
  await fits(mobile);
  await menu(mobile);
  await checkMenu(mobile);
  await capture(mobile, '04_작은화면_연결후.png');
  await mobile.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await click(mobile, 'showCode');
  await click(mobile, 'copyCode');
  assert.ok(await mobile.locator('#outputCode').evaluate(el => el.selectionEnd - el.selectionStart === 32));
  await close(mobile);
  await mobile.setViewportSize({ width: 390, height: 844 });
  await tile(mobile, 15).tap();
  await synced(mobile);
  await capture(mobile, '05_휴대폰_이어하기.png');
  await mac.reload();
  await synced(mac);
  assert.ok(await saved(mac) === await saved(mobile));
  assert.equal((await boardMarks(mac))[15], 'x');
  assert.ok(!Object.hasOwn(JSON.parse(await saved(mac)), 'rewards'));
  console.log('401 / phone 320x480 + 390x844 / manual copy / Mac to phone to Mac OK');

  checkpoint = 'offline';
  await phone.setOffline(true);
  const failed = mobile.waitForEvent('requestfailed', req => req.method() === 'PUT');
  await tile(mobile, 16).tap();
  await failed;
  await state(mobile, '전송 대기');
  const offline = await saved(mobile);
  assert.equal(JSON.parse(offline).games[104].marks[16], 'x');
  await phone.route('**/api/progress', route => route.abort());
  await phone.setOffline(false);
  await mobile.reload();
  await state(mobile, '전송 대기');
  assert.ok(await saved(mobile) === offline);
  await menu(mobile);
  assert.ok(await mobile.locator('#logout').isDisabled());
  await phone.unroute('**/api/progress');
  await mobile.evaluate(() => dispatchEvent(new Event('online')));
  await synced(mobile);
  await close(mobile);
  await mac.reload();
  await synced(mac);
  assert.ok(await saved(mac) === offline);
  console.log('offline local save / API unreachable through reload / logout blocked / online retry OK');

  checkpoint = 'conflict';
  await tile(mac, 17).click();
  await synced(mac);
  await tile(mobile, 18).tap();
  await state(mobile, '충돌 해결');
  const mine = await saved(mobile);
  await mobile.reload();
  await state(mobile, '충돌 해결');
  assert.ok(await saved(mobile) === mine);
  await menu(mobile);
  await checkMenu(mobile);
  assert.match(await text(mobile, 'comparison'), /첫 차이/);
  await capture(mobile, '06_두기기_기록선택.png');
  await click(mobile, 'keepLocal');
  await tile(mac, 19).click();
  await synced(mac);
  await confirm(mobile);
  await state(mobile, '충돌 해결');
  assert.ok(await saved(mobile) === mine);
  await click(mobile, 'takeRemote');
  await confirm(mobile);
  assert.ok(await saved(mobile) === await saved(mac));
  await tile(mac, 20).click();
  await synced(mac);
  await tile(mobile, 21).tap();
  await state(mobile, '충돌 해결');
  await menu(mobile);
  await click(mobile, 'keepLocal');
  await confirm(mobile);
  await synced(mobile);
  await close(mobile);
  await mac.reload();
  await synced(mac);
  const playerA = await saved(mobile);
  assert.ok(await saved(mac) === playerA);
  console.log('409 retained after reload / repeated conflict after newer write / both explicit choices OK');

  checkpoint = 'delayed PUT';
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let arrived;
  const committed = new Promise(resolve => { arrived = resolve; });
  await mac.route('**/api/progress', async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch();
    arrived();
    await held;
    await route.fulfill({ response });
  });
  await tile(mac, 22).click();
  await Promise.race([committed, mac.waitForTimeout(5000).then(() => { throw new Error(); })]);
  await tile(mac, 23).click();
  release();
  await synced(mac);
  await mac.unroute('**/api/progress');
  await mobile.reload();
  await synced(mobile);
  assert.equal((await boardMarks(mobile)).slice(22, 24), 'xx');
  console.log('edit during in-flight PUT kept and uploaded OK');

  checkpoint = 'new player';
  await menu(mac);
  await click(mac, 'disconnect');
  await confirm(mac);
  const updatedA = await saved(mac);
  assert.ok(updatedA === await saved(mobile));
  await menu(mac);
  await click(mac, 'newPlayer');
  await confirm(mac);
  await synced(mac);
  assert.deepEqual(JSON.parse(await saved(mac)), { stage: 1, games: {} });
  const second = await code(mac);
  assert.ok(second !== first);
  await close(mac);
  await tile(mac, 0).click();
  await synced(mac);
  const playerB = await saved(mac);
  await mobile.reload();
  await synced(mobile);
  assert.ok(await saved(mobile) === updatedA);

  checkpoint = 'logout';
  const sibling = await desktop.newPage();
  watch(sibling);
  await sibling.goto(url);
  await synced(sibling);
  await menu(sibling);
  await click(sibling, 'showCode');
  await menu(mac);
  await click(mac, 'logout');
  await confirm(mac);
  await state(sibling, '이 기기');
  for (const page of [mac, sibling]) {
    assert.equal(await saved(page), null);
    assert.ok(await page.evaluate(() => !JSON.parse(localStorage.getItem('udoku.nas.v1')).key &&
      !document.getElementById('outputCode').value && !document.querySelector('dialog').open));
    assert.equal(await boardMarks(page), '.'.repeat(25));
    await page.reload();
    assert.equal(await saved(page), null);
  }
  const count = writes;
  await tile(sibling, 1).click();
  await menu(mac);
  await preview(mac, first);
  await confirm(mac);
  assert.ok(await saved(mac) === updatedA);
  await sibling.waitForFunction(() => document.querySelector('#stage').textContent === '104단계');
  assert.equal(writes, count);
  await menu(mac);
  await click(mac, 'logout');
  await confirm(mac);
  await menu(mac);
  await preview(mac, second);
  await confirm(mac);
  await mac.reload();
  await synced(mac);
  assert.ok(await saved(mac) === playerB);
  assert.ok(await saved(mobile) === updatedA);
  assert.equal(writes, count);
  assert.equal(failures, 0);
  console.log('A/B independent profiles / blank start / private detach / public logout across tabs / reload & switch OK');
}

async function runPlayers(browser, other, url) {
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const phone = await other.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2
  });
  const mac = await desktop.newPage(), mobile = await phone.newPage();
  const a = '구름산책', b = '딸기우유', c = '네잎클로버';
  const pins = [0, 1, 2].map(i => String(i) + String(randomInt(100000)).padStart(5, '0'));
  const directory = page => click(page, 'playerButton');
  const card = (page, name) => page.locator('#playerList button').filter({ hasText: name });
  const revision = page => page.evaluate(() => JSON.parse(localStorage.getItem('udoku.nas.v1')).revision);
  const openRegistration = async (page, name, index) => {
    await directory(page);
    await click(page, 'registerPlayer');
    assert.equal(await page.locator('#avatars button').count(), 6);
    assert.ok(await page.locator('#playerPin').evaluate(input =>
      input.type === 'text' && input.autocomplete === 'off' && input.inputMode === 'numeric' &&
      getComputedStyle(input).getPropertyValue('-webkit-text-security') === 'disc' &&
      ['copy', 'cut', 'dragstart'].every(type => !input.dispatchEvent(new Event(type, { cancelable: true })))));
    await page.locator('#avatars button').nth(index).click();
    await page.locator('#nickname').fill(name);
  };
  const submit = async (page, pin) => {
    await page.locator('#playerPin').fill(pin);
    await click(page, 'submitPlayer');
    assert.ok(!await page.locator('#playerPin').inputValue());
  };
  const active = async (page, name, index) => {
    await page.waitForFunction(name => document.getElementById('playerName').textContent === name, name);
    await synced(page);
    assert.equal(await page.locator('#playerButton').getAttribute('data-icon'), String(index));
    assert.ok(await page.evaluate(values => {
      const stored = JSON.stringify([localStorage, sessionStorage]).replace(/[0-9a-f]{32}/g, '');
      return values.every(value => !stored.includes(value)) &&
        !Object.hasOwn(JSON.parse(localStorage.getItem('udoku.nas.v1')), 'pin') &&
        !document.getElementById('playerPin').value && !document.querySelector('dialog').open;
    }, pins));
  };
  const login = async (page, name, pin) => {
    await directory(page);
    await card(page, name).click();
    await submit(page, pin);
    await page.locator('#actions .primary').waitFor();
    assert.ok((await text(page, 'message')).includes(name));
  };
  const logout = async page => {
    await directory(page);
    await click(page, 'playerLogout');
    await confirm(page);
    await state(page, '이 기기');
    assert.equal(await saved(page), null);
  };
  const startChallenge = async page => {
    await click(page, 'picker');
    await click(page, 'challengeOpen');
    await confirm(page);
    await page.locator('#challengeHud').waitFor();
  };
  let writes = 0;
  for (const context of [desktop, phone]) {
    context.on('request', req => {
      if (req.method() === 'PUT') writes++;
      if (pins.some(pin => req.url().includes(pin))) failures++;
    });
  }
  for (const page of [mac, mobile]) {
    watch(page);
    page.on('console', msg => { if (pins.some(pin => msg.text().includes(pin))) failures++; });
    await page.goto(url);
  }

  checkpoint = 'attach to code';
  await tile(mac, 2).click();
  await menu(mac);
  await click(mac, 'createProfile');
  await synced(mac);
  const legacy = await code(mac), original = await saved(mac), rev = await revision(mac);
  const backup = await download(mac);
  await close(mac);
  await menu(mobile);
  await preview(mobile, legacy);
  await confirm(mobile);
  await synced(mobile);
  await openRegistration(mac, ' ' + a.normalize('NFD') + ' ', 5);
  assert.ok(await mac.locator('#origin').isHidden());
  checkpoint = 'PIN editor and in-flight attachment';
  const input = mac.locator('#playerPin');
  await input.fill(pins[0].slice(0, 2));
  let reads = 0;
  const countReads = req => {
    if (req.method() === 'GET' && req.url().endsWith('/api/progress')) reads++;
  };
  mac.on('request', countReads);
  await mac.evaluate(() => dispatchEvent(new Event('focus')));
  await mac.waitForTimeout(80);
  mac.off('request', countReads);
  assert.equal(reads, 0);
  assert.ok(await input.evaluate(el => el === document.activeElement && el.value.length === 2 && !el.disabled));
  let unblock;
  const delay = new Promise(resolve => { unblock = resolve; });
  await mac.route('**/api/players', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await delay;
    await route.fulfill({ response });
  });
  await submit(mac, pins[0]);
  assert.ok(await mac.locator('#close').isDisabled());
  await mac.keyboard.press('Escape');
  assert.ok(await mac.locator('dialog[open] #identity').isVisible());
  unblock();
  await active(mac, a, 5);
  await mac.unroute('**/api/players');
  await menu(mac);
  assert.ok(await code(mac) === legacy);
  assert.ok(await download(mac) === backup);
  await close(mac);
  await mobile.reload();
  await active(mobile, a, 5);
  assert.equal(await revision(mobile), rev);
  assert.ok(await saved(mobile) === original);
  assert.equal(writes, 0);
  await directory(mobile);
  await click(mobile, 'playerLogout');
  assert.match(await text(mobile, 'message'), /닉네임과 PIN/);
  await mobile.locator('#actions button:last-child').click();
  await card(mobile, a).waitFor();
  await close(mobile);
  await logout(mobile);
  console.log('Masked numeric input, focus return, registration close/Escape guard, named logout and cancel OK');
  console.log('Code profile named / same code, revision, progress, backup / second browser sees name on GET OK');

  checkpoint = 'mobile import and register';
  await menu(mobile);
  await upload(mobile, backup);
  await confirm(mobile);
  await tile(mobile, 4).tap();
  const imported = await saved(mobile);
  assert.ok(imported !== original);
  await openRegistration(mobile, a, 3);
  await submit(mobile, pins[2]);
  assert.match(await text(mobile, 'playerNotice'), /삭제/);
  await click(mobile, 'useLocal');
  await submit(mobile, pins[2]);
  await mobile.getByText(/이미 등록된 닉네임/).waitFor();
  assert.ok(await saved(mobile) === imported);
  await mobile.locator('#nickname').fill(c);
  await submit(mobile, pins[2].slice(1));
  assert.match(await text(mobile, 'playerNotice'), /6자리/);
  await mobile.locator('#nickname').fill('가'.repeat(17));
  await submit(mobile, pins[2]);
  assert.match(await text(mobile, 'playerNotice'), /16자/);
  await mobile.locator('#nickname').fill(c);
  await mobile.locator('#nickname').blur();
  assert.ok(!await text(mobile, 'playerNotice'));
  await checkMenu(mobile);
  await capture(mobile, '07_가져온기록_플레이어등록.png');
  await submit(mobile, pins[2]);
  await active(mobile, c, 3);
  assert.ok(await saved(mobile) === imported);
  await mobile.reload();
  await active(mobile, c, 3);
  assert.ok(await saved(mobile) === imported);

  checkpoint = 'desktop blank and mobile switch';
  await openRegistration(mac, b, 2);
  assert.ok(await mac.locator('#origin').isHidden());
  await submit(mac, pins[1]);
  await active(mac, b, 2);
  assert.deepEqual(JSON.parse(await saved(mac)), { stage: 1, games: {} });
  assert.equal(writes, 0);
  await tile(mac, 6).click();
  await synced(mac);
  const second = await saved(mac);
  await fits(mac);
  await capture(mac, '08_데스크톱_현재플레이어.png');
  await directory(mobile);
  await card(mobile, b).waitFor();
  assert.equal(await mobile.locator('#playerList button').count(), 3);
  assert.ok(await card(mobile, c).isDisabled());
  await checkMenu(mobile);
  await capture(mobile, '09_모바일_플레이어선택.png');
  await mobile.setViewportSize({ width: 320, height: 480 });
  await checkMenu(mobile);
  await card(mobile, b).tap();
  await submit(mobile, pins[0]);
  await mobile.getByText(/PIN이 맞지/).waitFor();
  assert.ok(await saved(mobile) === imported);
  await submit(mobile, pins[1]);
  await confirm(mobile);
  await active(mobile, b, 2);
  await fits(mobile);
  assert.ok(await saved(mobile) === second);
  await mobile.setViewportSize({ width: 390, height: 844 });
  await tile(mobile, 7).tap();
  await synced(mobile);
  const updated = await saved(mobile);
  await mac.reload();
  await active(mac, b, 2);
  assert.ok(await saved(mac) === updated);
  await capture(mobile, '10_모바일_이어하기.png');
  console.log('Mobile import, duplicate, input validation / desktop blank / wrong PIN / independent saves and resume OK');

  checkpoint = 'named pending and conflict';
  await tile(mac, 8).click();
  await synced(mac);
  await mobile.route('**/api/progress', route => route.abort());
  await tile(mobile, 9).tap();
  await state(mobile, '전송 대기');
  await directory(mobile);
  assert.ok(await card(mobile, a).isDisabled());
  assert.ok(await mobile.locator('#registerPlayer').isDisabled());
  assert.ok(await mobile.locator('#playerLogout').isDisabled());
  await mobile.unroute('**/api/progress');
  await click(mobile, 'playerRecords');
  await click(mobile, 'syncNow');
  await state(mobile, '충돌 해결');
  await close(mobile);
  await directory(mobile);
  assert.ok(await card(mobile, a).isDisabled());
  await click(mobile, 'playerRecords');
  await click(mobile, 'takeRemote');
  await confirm(mobile);
  await active(mobile, b, 2);
  assert.ok(await saved(mobile) === await saved(mac));

  checkpoint = 'stale confirmation';
  const sibling = await desktop.newPage();
  watch(sibling);
  await sibling.goto(url);
  await active(sibling, b, 2);
  await login(mac, a, pins[0]);
  await tile(sibling, 10).click();
  await confirm(mac);
  await mac.getByText(/기록이 바뀌었어요/).first().waitFor();
  await close(mac);
  await synced(sibling);
  await active(mac, b, 2);
  assert.equal(JSON.parse(await saved(mac)).games[1].marks[10], 'x');
  const finalB = await saved(mac);
  const count = writes;

  checkpoint = 'stale login after logout';
  let release, arrived;
  const held = new Promise(resolve => { release = resolve; });
  const committed = new Promise(resolve => { arrived = resolve; });
  await mac.route('**/api/players/login', async route => {
    const response = await route.fetch();
    arrived();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  await directory(mac);
  await card(mac, a).click();
  await submit(mac, pins[0]);
  await Promise.race([committed, mac.waitForTimeout(5000).then(() => { throw new Error(); })]);
  await logout(sibling);
  await state(mac, '이 기기');
  release();
  await mac.unrouteAll({ behavior: 'wait' });
  assert.ok(await mac.locator('dialog').isHidden());
  assert.equal(await saved(mac), null);
  await login(mac, c, pins[2]);
  await confirm(mac);
  await active(mac, c, 3);
  await active(sibling, c, 3);
  assert.ok(await saved(mac) === imported);
  await login(mac, b, pins[1]);
  await confirm(mac);
  await active(mac, b, 2);
  assert.ok(await saved(mac) === finalB);
  await logout(mac);
  await menu(mac);
  await preview(mac, legacy);
  await confirm(mac);
  await active(mac, a, 5);
  assert.ok(await saved(mac) === original);
  assert.equal(writes, count);
  console.log('Named conflict, pending switch blocked, sibling edit, delayed login vs logout, original code, no stray PUT OK');

  checkpoint = 'interrupted owner switch';
  await sibling.close();
  await login(mac, b, pins[1]);
  // Capture the exact storage boundary in this isolated page only. First
  // simulate quota failure on the final write, then reopen at the boundary.
  await mac.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'udoku.nas.v1') {
        if (JSON.parse(value).installing) window.handoff = value;
        else if (window.handoff) {
          Storage.prototype.setItem = write;
          throw new DOMException('Full', 'QuotaExceededError');
        }
      }
      return write.call(this, key, value);
    };
  });
  await confirm(mac);
  await mac.locator('#storage').waitFor();
  assert.ok(await saved(mac) === original);
  assert.ok(await mac.evaluate(name => {
    const current = JSON.parse(localStorage.getItem('udoku.nas.v1'));
    return !!window.handoff && !current.installing && current.player.name === name;
  }, a));
  await mac.evaluate(() => localStorage.setItem('udoku.nas.v1', window.handoff));
  await mac.reload();
  await active(mac, b, 2);
  assert.ok(await saved(mac) === finalB);
  assert.equal(writes, count);
  console.log('Synthetic quota rollback and interrupted owner switch recovery without PUT OK');
  checkpoint = 'concurrent confirmations';
  const peer = await desktop.newPage();
  watch(peer);
  await peer.goto(url);
  await active(peer, b, 2);
  await login(mac, a, pins[0]);
  await login(peer, c, pins[2]);
  await Promise.all([mac, peer].map(page => page.evaluate(() =>
    document.querySelector('#actions button.primary')?.click())));
  await mac.waitForFunction(name => document.getElementById('playerName').textContent !== name, b);
  const winner = await text(mac, 'playerName');
  assert.ok(winner === a || winner === c);
  for (const page of [mac, peer]) {
    await active(page, winner, winner === a ? 5 : 3);
    assert.ok(await saved(page) === (winner === a ? original : imported));
  }
  assert.equal(writes, count);
  assert.equal(failures, 0);
  console.log('Concurrent player confirmations converge on one owner and matching board OK');

  checkpoint = 'without Web Locks';
  // Loopback is a secure context. Exercise the plain HTTP branch deliberately.
  await desktop.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  for (const page of [mac, peer]) {
    await page.reload();
    await active(page, winner, winner === a ? 5 : 3);
    assert.ok(await page.evaluate(() => !navigator.locks));
  }
  const alternate = winner === a ? c : a;
  await login(mac, b, pins[1]);
  await login(peer, alternate, pins[alternate === a ? 0 : 2]);
  await Promise.all([mac, peer].map(page => page.evaluate(() =>
    document.querySelector('#actions button.primary')?.click())));
  await mac.waitForFunction(name => document.getElementById('playerName').textContent !== name, winner);
  await peer.close();
  await mac.reload();
  const owner = await text(mac, 'playerName');
  assert.ok(owner === b || owner === alternate);
  const expected = owner === b ? finalB : owner === a ? original : imported;
  const otherBoard = owner === a ? imported : original;
  // Model the worst storage ordering directly, independent of timing: one
  // tab's final connection and another tab's board, with no handoff marker.
  await mac.evaluate(raw => localStorage.setItem('udoku.v1', raw), otherBoard);
  await mac.reload();
  await state(mac, '충돌 해결');
  assert.ok(await saved(mac) === otherBoard);
  await tile(mac, 11).click();
  await mac.reload();
  await state(mac, '충돌 해결');
  assert.equal(writes, count);
  await menu(mac);
  assert.match(await text(mac, 'saveInfo'), /현재 플레이어/);
  await click(mac, 'takeRemote');
  await confirm(mac);
  assert.ok(await saved(mac) === expected);
  assert.equal(writes, count);
  console.log('No Web Locks: concurrent switches, injected owner/board mismatch and later edit require explicit choice, no PUT OK');

  checkpoint = 'attach 409 distinction';
  await logout(mac);
  await logout(mobile);
  await menu(mobile);
  await click(mobile, 'createProfile');
  await synced(mobile);
  const shared = await code(mobile);
  await close(mobile);
  await menu(mac);
  await preview(mac, shared);
  await confirm(mac);
  await synced(mac);
  await openRegistration(mac, '별사탕', 4);
  await openRegistration(mobile, a, 1);
  await submit(mobile, pins[1]);
  await mobile.getByText(/이 기록에 쓸 다른 이름/).waitFor();
  await mobile.locator('#nickname').fill('푸딩산책');
  await submit(mobile, pins[1]);
  await active(mobile, '푸딩산책', 1);
  await submit(mac, pins[0]);
  await mac.getByText(/이미 이름이 붙어/).waitFor();
  await close(mac);
  await active(mac, '푸딩산책', 1);
  assert.equal(await revision(mac), 1);
  assert.equal(writes, count);
  assert.equal(failures, 0);
  console.log('Authenticated duplicate vs already named on other device: separate guidance, same revision and no PUT OK');

  checkpoint = '1000-board v1 import and named registration';
  await logout(mac);
  await logout(mobile);
  // Keep the original 10×10 last board for the offline purchases below.
  // The rest of the profile includes both editions of the expanded stages.
  const full = await mac.evaluate(progressThrough, { stage: 1000, legacy: [350, 399, 1000] });
  const mixed = JSON.parse(full).games;
  assert.deepEqual([350, 351, 399, 400, 999, 1000].map(id => mixed[id].marks.length), [64, 121, 64, 144, 144, 100]);
  assert.ok(Buffer.byteLength(full) <= 1024 * 1024);
  await menu(mac);
  await upload(mac, full);
  await confirm(mac);
  assert.ok(await saved(mac) === full);
  assert.equal(await text(mac, 'stage'), '1000단계');
  assert.equal(await boardMarks(mac), JSON.parse(full).games[1000].marks);
  const name = '천번째';
  await openRegistration(mac, name, 2);
  await click(mac, 'useLocal');
  await submit(mac, pins[0]);
  await active(mac, name, 2);
  await menu(mac);
  assert.equal(await text(mac, 'summary'), '1000단계 · 완료 999개 · 진행 중 1개');
  const originalCode = await code(mac);
  const exported = await download(mac);
  assert.ok(exported === full);
  await close(mac);

  checkpoint = '1000-board login, save and conflict';
  await login(mobile, name, pins[0]);
  await confirm(mobile);
  await active(mobile, name, 2);
  assert.ok(await saved(mobile) === full);
  await menu(mobile);
  assert.ok(await code(mobile) !== originalCode);
  await close(mobile);
  const put = mobile.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/api/progress'));
  await tile(mobile, 99).tap();
  const response = await put;
  assert.equal(response.status(), 200);
  const putBytes = response.request().postDataBuffer().length;
  const responseBytes = (await response.body()).length;
  const latest = JSON.parse(full);
  latest.games[1000].marks = latest.games[1000].marks.slice(0, 99) + 'x';
  const updatedFull = JSON.stringify(latest);
  assert.ok(JSON.stringify(response.request().postDataJSON().progress) === updatedFull);
  assert.ok(JSON.stringify((await response.json()).progress) === updatedFull);
  await active(mobile, name, 2);
  await tile(mac, 98).click();
  await state(mac, '충돌 해결');
  await menu(mac);
  assert.match(await text(mac, 'comparison'), /첫 차이 · 1000단계/);
  await click(mac, 'takeRemote');
  await confirm(mac);
  await active(mac, name, 2);
  assert.ok(await saved(mac) === updatedFull);
  await logout(mac);
  await menu(mac);
  await preview(mac, originalCode);
  await confirm(mac);
  await active(mac, name, 2);
  assert.ok(await saved(mac) === updatedFull);

  checkpoint = '301 and 1000-board backup restore';
  await logout(mobile);
  for (const raw of [await mobile.evaluate(progressThrough, { stage: 301 }), exported]) {
    await menu(mobile);
    await upload(mobile, raw);
    await confirm(mobile);
    await mobile.reload();
    assert.ok(await saved(mobile) === raw);
    assert.equal(await text(mobile, 'stage'), JSON.parse(raw).stage + '단계');
  }
  assert.equal(failures, 0);
  console.log('301 + 1000 v1 backups, login, original code and conflict OK. Bytes: backup', Buffer.byteLength(exported),
    'PUT', putBytes, 'response', responseBytes);

  checkpoint = 'first purchase on a legacy profile while offline';
  await login(mobile, name, pins[0]);
  await confirm(mobile);
  await active(mobile, name, 2);
  assert.equal(await text(mobile, 'candyCount'), '5');
  assert.ok(await saved(mobile) === updatedFull);
  const beforePurchase = await revision(mac);
  const clue = latest.games[1000].marks;
  const beforePractice = writes;
  await click(mobile, 'practice');
  await tile(mobile, 98).tap();
  await click(mobile, 'practice');
  assert.equal(await tile(mobile, 98).getAttribute('data-draft'), 'x');
  assert.equal(await boardMarks(mobile), clue);
  await menu(mobile);
  assert.ok(await download(mobile) === updatedFull);
  await close(mobile);
  assert.equal(writes, beforePractice);
  await phone.setOffline(true);
  const failed = mobile.waitForEvent('requestfailed', req => req.method() === 'PUT');
  await click(mobile, 'candy');
  await confirm(mobile);
  await failed;
  const firstHint = JSON.stringify({ ...latest, rewards: { candy: 4, progress: 0, streak: 0,
    stages: { 1000: { used: 1, assisted: true, medal: 0, clue } } } });
  const purchased = await readExplanation(mobile, clue);
  assert.equal(await tile(mobile, 98).getAttribute('data-draft'), 'x');
  assert.ok(await saved(mobile) === firstHint);
  assert.equal(await text(mobile, 'candyCount'), '4');
  // Recover a missing local board from the pending upload, never the practice layer.
  await phone.route('**/api/progress', route => route.abort());
  await phone.setOffline(false);
  await mobile.evaluate(() => localStorage.removeItem('udoku.v1'));
  await mobile.reload();
  await state(mobile, '전송 대기');
  assert.ok(await saved(mobile) === firstHint);
  assert.equal(await mobile.locator('#board [data-draft]').count(), 0);
  await phone.unroute('**/api/progress');
  await mobile.evaluate(() => dispatchEvent(new Event('online')));
  await active(mobile, name, 2);
  assert.equal(await revision(mobile), beforePurchase + 1);
  await mac.reload();
  await active(mac, name, 2);
  assert.ok(await saved(mac) === firstHint);
  assert.equal(await text(mac, 'candyCount'), '4');

  checkpoint = 'second device replays the first purchase over newer marks';
  assert.equal(await mac.locator('#board [data-draft]').count(), 0);
  await tile(mac, 98).click();
  await synced(mac);
  const edited = await saved(mac);
  const beforeReplay = writes;
  const replayRev = await revision(mac);
  await click(mac, 'practice');
  await tile(mac, 99).dblclick();
  await click(mac, 'practice');
  assert.equal(await tile(mac, 99).getAttribute('data-draft'), 'o');
  assert.equal(await tile(mac, 99).getAttribute('data-mark'), 'x');
  await click(mac, 'candy');
  await click(mac, 'replayClue');
  assert.deepEqual(await readExplanation(mac, clue), purchased);
  assert.equal(await boardMarks(mac), JSON.parse(edited).games[1000].marks);
  assert.equal(await tile(mac, 99).getAttribute('data-draft'), 'o');
  await menu(mac);
  assert.ok(await download(mac) === edited);
  await close(mac);
  assert.ok(await saved(mac) === edited);
  assert.equal(await revision(mac), replayRev);
  assert.equal(writes, beforeReplay);
  console.log('Offline first purchase / draft recovery / identical second-device replay / practice excluded from backup and sync OK');

  checkpoint = 'reward-only 409 and explicit choice';
  // Return to the same marks at a newer revision while the phone is stale.
  await tile(mac, 98).click();
  await synced(mac);
  assert.ok(await saved(mac) === firstHint);
  const collision = mobile.waitForResponse(r => r.request().method() === 'PUT' && r.status() === 409);
  await click(mobile, 'candy');
  await confirm(mobile);
  await collision;
  await state(mobile, '충돌 해결');
  const secondHint = JSON.stringify({ ...latest, rewards: { candy: 2, progress: 0, streak: 0,
    stages: { 1000: { used: 2, assisted: true, medal: 0, clue } } } });
  assert.ok(await saved(mobile) === secondHint);
  await menu(mobile);
  await checkMenu(mobile);
  assert.match(await text(mobile, 'comparison'), /사탕 · 이 기기 2개 \/ NAS 4개/);
  assert.match(await text(mobile, 'comparison'), /1000단계 힌트 · 이 기기 2회 \/ NAS 1회/);
  await capture(mobile, '11_NAS_사탕과힌트비교.png');
  await click(mobile, 'keepLocal');
  await confirm(mobile);
  await synced(mobile);
  const rewardBackup = await download(mobile);
  assert.ok(rewardBackup === secondHint);
  await close(mobile);
  await mac.reload();
  await active(mac, name, 2);
  assert.ok(await saved(mac) === secondHint);
  console.log('Legacy 1000 / offline first hint, single retry / second hint, reward-only 409 and choice OK');

  checkpoint = 'snapshot-only differences, both conflict choices';
  const currentFull = await mac.evaluate(progressThrough, { stage: 1000 });
  const newEdition = JSON.parse(secondHint);
  newEdition.games[1000] = JSON.parse(currentFull).games[1000];
  newEdition.rewards.stages[1000].clue = newEdition.games[1000].marks;
  await mac.evaluate(data => localStorage.setItem('udoku.v1', JSON.stringify(data)), newEdition);
  await mac.reload();
  await state(mac, '충돌 해결');
  await menu(mac);
  assert.match(await text(mac, 'comparison'), /1000단계 첫 풀이 차이 · 판 크기 · 이 기기 12×12 \/ NAS 10×10/);
  await click(mac, 'takeRemote');
  await confirm(mac);
  assert.ok(await saved(mac) === secondHint);
  const noClue = JSON.parse(secondHint);
  delete noClue.rewards.stages[1000].clue;
  const legacySecond = JSON.stringify(noClue);
  const differentClue = secondHint.replace('"clue":"' + clue, '"clue":"' + clue.slice(0, -1) + '.');
  const beforeClueChoice = writes;
  await mac.evaluate(raw => localStorage.setItem('udoku.v1', raw), differentClue);
  await mac.reload();
  await state(mac, '충돌 해결');
  await menu(mac);
  assert.match(await text(mac, 'comparison'), /1000단계 첫 풀이 차이 · 10행 10열/);
  await click(mac, 'takeRemote');
  assert.match(await text(mac, 'message'), /첫 풀이/);
  await confirm(mac);
  assert.ok(await saved(mac) === secondHint);
  await mac.evaluate(raw => localStorage.setItem('udoku.v1', raw), legacySecond);
  await mac.reload();
  await state(mac, '충돌 해결');
  await menu(mac);
  assert.match(await text(mac, 'comparison'), /1000단계 첫 풀이 · 이 기기 없음 \/ NAS 있음/);
  assert.equal(writes, beforeClueChoice);
  await click(mac, 'keepLocal');
  assert.match(await text(mac, 'message'), /첫 풀이가 달라요/);
  await confirm(mac);
  await synced(mac);
  await close(mac);
  await mobile.reload();
  await active(mobile, name, 2);
  assert.ok(await saved(mobile) === legacySecond);
  assert.equal(writes, beforeClueChoice + 1);
  console.log('Snapshot-only conflict, first differing cell, explicit NAS and 1.3 choices OK');

  checkpoint = 'legacy tab dropped rewards at the current revision';
  const beforeLoss = writes;
  await mac.evaluate(raw => localStorage.setItem('udoku.v1', raw), updatedFull);
  await mac.reload();
  await state(mac, '충돌 해결');
  await menu(mac);
  assert.match(await text(mac, 'comparison'), /사탕 · 이 기기 5개 \/ NAS 2개/);
  assert.equal(writes, beforeLoss);
  await click(mac, 'keepLocal');
  assert.match(await text(mac, 'message'), /힌트 사용 기록과 훈장이 사라져요/);
  await confirm(mac);
  await synced(mac);
  await close(mac);
  assert.equal(writes, beforeLoss + 1);
  await mobile.reload();
  await active(mobile, name, 2);
  assert.ok(await saved(mobile) === updatedFull);

  checkpoint = 'reward backup validation, restore and registration';
  await logout(mobile);
  await menu(mobile);
  const solved = await mobile.evaluate(() => {
    const { n, solution } = window.UDOKU_LEGACY[1000 - 350];
    return Array.from({ length: n ** 2 }, (_, i) => solution[Math.floor(i / n)] === i % n ? 'o' : '.').join('');
  });
  for (const invalid of [rewardBackup.replace('"used":2', '"used":0'),
    rewardBackup.replace('"medal":0', '"medal":1'), rewardBackup.replace('"candy":2', '"candy":true'),
    rewardBackup.replace('"used":2,"assisted":true', '"used":0,"assisted":false'),
    rewardBackup.replace('"clue":', '"draft":'),
    rewardBackup.replace('"clue":"' + clue + '"', '"clue":"' + newEdition.games[1000].marks + '"'),
    ...[null, 1, [], clue.slice(1), clue + '.', clue.replace('x', '?'), clue.replace('!', 'o'),
      clue.replace('o', '!'), clue.replace(/x/g, '!'), solved].map(value =>
      rewardBackup.replace('"clue":"' + clue + '"', '"clue":' + JSON.stringify(value)))]) {
    await upload(mobile, invalid);
    await mobile.locator('#notice').waitFor();
    assert.match(await text(mobile, 'notice'), /JSON/);
    assert.equal(await saved(mobile), null);
  }
  const oldPurchase = JSON.parse(firstHint);
  delete oldPurchase.rewards.stages[1000].clue;
  const legacyFirst = JSON.stringify(oldPurchase);
  await upload(mobile, legacyFirst);
  await confirm(mobile);
  await mobile.reload();
  assert.ok(await saved(mobile) === legacyFirst);
  await click(mobile, 'candy');
  assert.ok(await mobile.locator('#replayClue').isHidden());
  await confirm(mobile);
  assert.ok(await saved(mobile) === legacySecond);
  await menu(mobile);
  assert.ok(await download(mobile) === legacySecond);
  await upload(mobile, rewardBackup);
  await confirm(mobile);
  await mobile.reload();
  assert.ok(await saved(mobile) === secondHint);
  assert.equal(await text(mobile, 'candyCount'), '2');
  await click(mobile, 'candy');
  await click(mobile, 'replayClue');
  assert.deepEqual(await readExplanation(mobile, clue), purchased);
  assert.ok(await saved(mobile) === secondHint);
  await openRegistration(mobile, '달사탕', 0);
  await click(mobile, 'useLocal');
  await submit(mobile, pins[1]);
  await active(mobile, '달사탕', 0);
  console.log('Missing rewards held for comparison, deliberate legacy replacement, invalid and valid backup restore OK');

  checkpoint = 'medals on a new player, replay and profile separation';
  await openRegistration(mac, '별구름', 4);
  await submit(mac, pins[2]);
  await active(mac, '별구름', 4);
  assert.equal(await text(mac, 'candyCount'), '5');
  assert.deepEqual(JSON.parse(await saved(mac)), { stage: 1, games: {} });
  const { n, solution } = await mac.evaluate(() => window.UDOKU_LEVELS[0]);
  await tile(mac, 0).click();
  const firstBoard = await boardMarks(mac);
  await click(mac, 'candy');
  await confirm(mac);
  await click(mac, 'clueDone');
  await click(mac, 'retry');
  await confirm(mac);
  await tile(mac, (solution[0] + 1) % n).dblclick();
  for (const medal of [1, 2]) {
    for (const [row, col] of solution.entries()) await tile(mac, row * n + col).dblclick();
    await mac.locator('dialog[open] #message').waitFor();
    await close(mac);
    await click(mac, 'retry');
    await synced(mac);
    const raw = await saved(mac);
    assert.deepEqual(JSON.parse(raw).rewards, { candy: 4, progress: 1, streak: 0,
      stages: { 1: { used: 1, assisted: false, medal, clue: firstBoard } } });
    if (medal === 1) {
      await mobile.reload();
      await active(mobile, '달사탕', 0);
      assert.ok(await saved(mobile) === secondHint);
      await login(mobile, '별구름', pins[2]);
      await confirm(mobile);
    } else await mobile.reload();
    await active(mobile, '별구름', 4);
    assert.ok(await saved(mobile) === raw);
    await menu(mobile);
    assert.match(await text(mobile, 'summary'), medal === 1 ? /별 1개/ : /왕관 1개/);
    assert.ok(await download(mobile) === raw);
    await close(mobile);
  }
  const crown = await saved(mac);
  const beforeSwitch = writes;
  await mobile.evaluate(raw => localStorage.setItem('udoku.v1', raw), crown.replace('"medal":2', '"medal":1'));
  await mobile.reload();
  await state(mobile, '충돌 해결');
  await menu(mobile);
  assert.match(await text(mobile, 'comparison'), /1단계 최고 훈장 · 이 기기 별 \/ NAS 왕관/);
  await capture(mobile, '12_NAS_별과왕관비교.png');
  await click(mobile, 'takeRemote');
  await confirm(mobile);
  assert.ok(await saved(mobile) === crown);
  const tab = await desktop.newPage();
  watch(tab);
  await tab.goto(url);
  await active(tab, '별구름', 4);
  await click(tab, 'practice');
  await tile(tab, 2).click();
  assert.equal(await tile(tab, 2).getAttribute('data-draft'), 'x');
  await click(tab, 'candy');
  await tab.locator('#actions button.primary').waitFor();
  assert.equal(writes, beforeSwitch);
  await click(tab, 'replayClue');
  await tab.locator('#clueNav').waitFor();
  // A free replay on a fresh retry records assistance once. No marks, candy,
  // purchase count, original snapshot or existing crown should change.
  await synced(tab);
  const replayed = JSON.parse(crown);
  replayed.rewards.stages[1].assisted = true;
  assert.ok(await saved(tab) === JSON.stringify(replayed));
  assert.equal(writes, beforeSwitch + 1);
  await login(mac, '달사탕', pins[1]);
  await confirm(mac);
  await active(tab, '달사탕', 0);
  assert.ok(await tab.locator('#clueNav').isHidden());
  assert.equal(await tab.locator('#board [data-draft]').count(), 0);
  assert.equal(await tab.locator('#practice').getAttribute('aria-pressed'), 'false');
  assert.equal(await text(tab, 'candyCount'), '2');
  assert.ok(await saved(tab) === secondHint);
  await mobile.reload();
  await active(mobile, '별구름', 4);
  assert.ok(await saved(mobile) === JSON.stringify(replayed));
  assert.equal(writes, beforeSwitch + 1);
  assert.equal(failures, 0);
  console.log('New player star then crown / no replay credit / medal-only comparison / tab and player separation OK');
  await tab.close();

  checkpoint = 'challenge-only backup and player registration';
  await logout(mac);
  await logout(mobile);
  const blank = { stage: 1, games: {} };
  const attempts = { stage: 1, games: {}, challenge: {
    13: { tries: 2, bestMs: 43210 }, 15: { tries: 1, bestMs: null }
  } };
  const only = JSON.stringify(attempts);
  await menu(mac);
  for (const challenge of [{}, { 12: attempts.challenge[13] }, { 13: { tries: 0, bestMs: null } },
    { 13: { tries: 1, bestMs: 0 } }, { 13: { ...attempts.challenge[13], marks: '.' } }]) {
    await upload(mac, JSON.stringify({ ...blank, challenge }));
    await mac.locator('#notice').waitFor();
    assert.match(await text(mac, 'notice'), /JSON/);
    assert.equal(await saved(mac), null);
  }
  await upload(mac, only);
  await mac.locator('#message').waitFor();
  assert.match(await text(mac, 'message'), /챌린지 13×13 · 시도 2회 · 최고 43\.210초/);
  await confirm(mac);
  await openRegistration(mac, '시계토끼', 1);
  await click(mac, 'useLocal');
  await submit(mac, pins[2]);
  await active(mac, '시계토끼', 1);
  await login(mobile, '시계토끼', pins[2]);
  assert.match(await text(mobile, 'message'), /챌린지 15×15 · 시도 1회 · 최고 없음/);
  await confirm(mobile);
  await active(mobile, '시계토끼', 1);
  await menu(mobile);
  assert.equal(await download(mobile), only);
  await close(mobile);

  checkpoint = 'offline challenge start, missing local copy and draft recovery';
  await desktop.setOffline(true);
  const offlineStart = mac.waitForEvent('requestfailed', req => req.method() === 'PUT');
  await startChallenge(mac);
  const sizePlayed = Math.sqrt((await boardMarks(mac)).length);
  assert.ok([13, 14, 15].includes(sizePlayed));
  attempts.challenge[sizePlayed] ??= { tries: 0, bestMs: null };
  attempts.challenge[sizePlayed].tries++;
  await offlineStart;
  await state(mac, '전송 대기');
  assert.equal(await saved(mac), JSON.stringify(attempts));
  await desktop.route('**/api/progress', route => route.abort());
  await desktop.setOffline(false);
  await mac.evaluate(() => localStorage.removeItem('udoku.v1'));
  await mac.reload();
  await state(mac, '전송 대기');
  assert.equal(await text(mac, 'stage'), '1단계');
  assert.ok(await mac.locator('#challengeHud').isHidden());
  assert.equal(await saved(mac), JSON.stringify(attempts));
  await desktop.unroute('**/api/progress');
  await mac.evaluate(() => dispatchEvent(new Event('online')));
  await active(mac, '시계토끼', 1);
  await mobile.reload();
  await active(mobile, '시계토끼', 1);
  assert.equal(await saved(mobile), JSON.stringify(attempts));

  checkpoint = 'challenge-only same-revision 409, both choices and player isolation';
  // Model an older tab with an owned draft but no challenge support.
  const dropped = mobile.waitForResponse(r => r.request().method() === 'PUT');
  await mobile.evaluate(data => {
    const meta = JSON.parse(localStorage.getItem('udoku.nas.v1'));
    meta.draft = JSON.stringify(data);
    localStorage.setItem('udoku.v1', meta.draft);
    localStorage.setItem('udoku.nas.v1', JSON.stringify(meta));
  }, blank);
  await mobile.reload();
  const rejected = await dropped;
  assert.equal(rejected.status(), 409);
  assert.equal(rejected.request().headers()['x-udoku-replace-rewards'], undefined);
  await state(mobile, '충돌 해결');
  await menu(mobile);
  await checkMenu(mobile);
  assert.match(await text(mobile, 'comparison'), /챌린지 13×13 · 이 기기 기록 없음 \/ NAS 시도 [23]회 · 최고 43\.210초/);
  await click(mobile, 'takeRemote');
  await confirm(mobile);
  assert.equal(await saved(mobile), JSON.stringify(attempts));
  const slower = JSON.stringify(attempts).replace('"bestMs":43210', '"bestMs":43211');
  await mobile.evaluate(raw => localStorage.setItem('udoku.v1', raw), slower);
  await mobile.reload();
  await state(mobile, '충돌 해결');
  await menu(mobile);
  assert.match(await text(mobile, 'comparison'), /최고 43\.211초 \/ NAS 시도 [23]회 · 최고 43\.210초/);
  await click(mobile, 'keepLocal');
  assert.match(await text(mobile, 'message'), /챌린지 시도 횟수가 줄거나/);
  const consent = mobile.waitForResponse(r => r.request().method() === 'PUT');
  await confirm(mobile);
  const replaced = await consent;
  assert.equal(replaced.status(), 200);
  assert.equal(replaced.request().headers()['x-udoku-replace-rewards'], '1');
  await synced(mobile);
  assert.equal(await download(mobile), slower);
  await close(mobile);
  await login(mac, '별구름', pins[2]);
  await confirm(mac);
  await active(mac, '별구름', 4);
  assert.ok(await saved(mac) === JSON.stringify(replayed));
  await login(mac, '시계토끼', pins[2]);
  await confirm(mac);
  await active(mac, '시계토끼', 1);
  assert.equal(await saved(mac), slower);
  console.log('Challenge only / offline start, draft recovery, 409, millisecond comparison, explicit choice and player switch OK');

  checkpoint = 'a challenge finish syncs only the improved time';
  // Observe the real generator once. The solution must never reach either save.
  await mac.evaluate(() => {
    const generate = window.UdokuChallenge.generate;
    window.UdokuChallenge.generate = n => {
      window.UdokuChallenge.generate = generate;
      const puzzle = generate(n);
      window.roundSolution = puzzle.solution;
      return puzzle;
    };
  });
  await startChallenge(mac);
  await synced(mac);
  const answer = await mac.evaluate(() => window.roundSolution);
  const expectedRun = JSON.parse(slower);
  expectedRun.challenge[answer.length] ??= { tries: 0, bestMs: null };
  const entry = expectedRun.challenge[answer.length];
  entry.tries++;
  assert.equal(await saved(mac), JSON.stringify(expectedRun));
  const beforeFinish = writes;
  for (const [row, col] of answer.entries()) await tile(mac, row * answer.length + col).dblclick();
  await mac.locator('dialog[open] #message').waitFor();
  await close(mac);
  await synced(mac);
  const completed = await saved(mac);
  const best = JSON.parse(completed).challenge[answer.length].bestMs;
  assert.ok(Number.isSafeInteger(best) && best > 0 && (entry.bestMs === null || best < entry.bestMs));
  entry.bestMs = best;
  assert.equal(completed, JSON.stringify(expectedRun));
  assert.equal(writes, beforeFinish + 1);
  await mobile.reload();
  await active(mobile, '시계토끼', 1);
  assert.equal(await saved(mobile), completed);
  await login(mac, '별구름', pins[2]);
  await confirm(mac);
  await active(mac, '별구름', 4);
  assert.ok(await mac.locator('#challengeHud').isHidden());
  assert.ok(await saved(mac) === JSON.stringify(replayed));
  console.log('Challenge completion / one best-time PUT, no live board, second device and player isolation OK');

  checkpoint = 'maximum-size 1000-board reward and challenge backup and draft';
  await logout(mac);
  await logout(mobile);
  const maximum = JSON.parse(currentFull);
  maximum.rewards = { candy: 10, progress: 4, streak: 2, stages: {} };
  for (const [id, board] of Object.entries(maximum.games)) {
    board.cleared = false;
    board.marks = '.'.repeat(board.marks.length);
    maximum.rewards.stages[id] = { used: 2, assisted: false, medal: 0, clue: board.marks };
  }
  maximum.challenge = Object.fromEntries([13, 14, 15].map(size =>
    [size, { tries: 2147483647, bestMs: Number.MAX_SAFE_INTEGER }]));
  const largest = JSON.stringify(maximum);
  assert.ok(Buffer.byteLength(largest) > 512 * 1024 && Buffer.byteLength(largest) <= 1024 * 1024);
  await menu(mac);
  await upload(mac, largest);
  await confirm(mac);
  await menu(mac);
  await click(mac, 'createProfile');
  await synced(mac);
  await checkMenu(mac);
  const fullCode = await code(mac);
  assert.ok(await download(mac) === largest);
  await close(mac);
  const saving = mac.waitForResponse(r => r.request().method() === 'PUT');
  await tile(mac, 143).click();
  const savedFull = await saving;
  assert.equal(savedFull.status(), 200);
  const size = savedFull.request().postDataBuffer().length;
  assert.ok(size <= 1024 * 1024);
  await synced(mac);
  await menu(mobile);
  await preview(mobile, fullCode);
  await confirm(mobile);
  await synced(mobile);
  maximum.games[1000].marks = '.'.repeat(143) + 'x';
  assert.ok(await saved(mobile) === JSON.stringify(maximum));
  assert.equal(await text(mobile, 'candyCount'), '10');
  assert.equal(failures, 0);
  console.log('1000 boards + rewards + first clues + challenges / import, export, edit, sync OK. Bytes: backup', Buffer.byteLength(largest), 'PUT', size);
  await desktop.close();
  await phone.close();
}

(async () => {
  const dir = fs.mkdtempSync(path.join(root, 'server', '.nas-'));
  const server = spawn('python3', ['server/app.py', '--host', '127.0.0.1', '--port', '0', '--data-dir', dir],
    { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  const stopped = once(server, 'exit');
  let browser, other;
  try {
    const [line] = await Promise.race([once(server.stdout, 'data'), stopped]);
    const port = /127\.0\.0\.1:(\d+)/.exec(String(line))?.[1];
    assert.ok(port);
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' });
    console.log('Chrome', browser.version(), 'isolated loopback server');
    const url = 'http://127.0.0.1:' + port + '/';
    await run(browser, url);
    checkpoint = 'second browser';
    other = process.env.UDOKU_WEBKIT === '1' ? await webkit.launch() :
      await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' });
    console.log('Mobile', other.browserType().name(), other.version());
    await runPlayers(browser, other, url);
  } finally {
    await other?.close();
    await browser?.close();
    server.kill();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => {
  const location = error.stack?.match(/nas\.cjs:\d+:\d+/)?.[0];
  console.error('Check failed:', checkpoint, error.name, location);
  if (error.actual?.fits !== undefined) console.error('Layout', error.actual);
  process.exitCode = 1;
});

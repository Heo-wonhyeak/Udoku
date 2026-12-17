'use strict';

// Optional browser checks. The game itself needs no Node runtime or packages.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium, webkit } = require('playwright');
const root = path.resolve(__dirname, '..');
const file = pathToFileURL(path.join(root, 'index.html')).href;
const captureDir = process.env.UDOKU_CAPTURE_DIR?.normalize('NFD');
const captureOnly = process.env.UDOKU_CAPTURE_ONLY?.split(',');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = http.createServer((req, res) => {
  const name = req.url === '/' ? '/index.html' : req.url;
  if (!/^\/(index\.html|style\.css|(?:levels|legacy|challenge|hints|game|sync|zoom)\.js|assets\/[\w.-]+\.(?:svg|png))$/.test(name)) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader('Content-Type', types[path.extname(name)]);
  fs.createReadStream(path.join(root, name)).on('error', () => res.writeHead(404).end()).pipe(res);
});

function waitForEffects(page) {
  return page.waitForFunction(() => !document.querySelector('#collection .celebrate'));
}

async function fits(page) {
  // A newly found bunny bounces above the row until its animation finishes.
  await waitForEffects(page);
  const info = await page.evaluate(() => {
    const rect = id => document.querySelector(id).getBoundingClientRect();
    const board = rect('#board');
    const row = rect('#collection');
    const heads = [...document.querySelectorAll('#collection button')].map(head => head.getBoundingClientRect());
    const rows = new Set(heads.map(box => box.top));
    const size = board.width / heads.length;
    const grid = rect('#board > svg');
    return {
      fits: document.documentElement.scrollWidth <= innerWidth &&
        document.documentElement.scrollHeight <= innerHeight &&
        rect('nav').bottom <= innerHeight && board.bottom <= innerHeight,
      // HUD text has visible overflow (font ascenders can exceed line-height).
      // Check its on-screen position independently from button clipping.
      hud: [...document.querySelectorAll('#challengeHud > *')].every(el => {
        if (!el.getClientRects().length) return true;
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= rect('.status').top &&
          el.scrollWidth <= el.clientWidth;
      }),
      controls: [...document.querySelectorAll('nav button, #hint button, #clueNav > *, #clue')].every(el => {
        if (!el.getClientRects().length) return true;
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + Number(el.id === 'clue');
      }),
      square: Math.abs(board.width - board.height) < 1,
      clear: rect('#picker').left >= rect('.status').left - 1 &&
        rect('#count').right <= rect('.status').right + 1 &&
        rect('#picker').right <= rect('#count').left && (
        rect('#picker').bottom <= rect('#puddings').top ||
        (rect('#picker').right <= rect('#puddings').left && rect('#puddings').right <= rect('#count').left)),
      row: heads.length === Number(document.querySelector('#total').textContent) &&
        row.top >= rect('.status').bottom && (row.bottom <= board.top || row.left >= board.right) &&
        rows.size <= (heads.length >= 11 ? 2 : 1) && rows.has(row.top) &&
        heads.every((box, i) => box.width >= 24 && box.height >= 24 &&
          box.left >= 0 && box.right <= innerWidth && box.top >= row.top && box.bottom <= row.bottom &&
          heads.slice(0, i).every(prev => prev.bottom <= box.top || prev.right <= box.left)),
      aligned: Math.abs(grid.width - board.width) < 1 && Math.abs(grid.height - board.height) < 1 &&
        [...document.querySelectorAll('#board button')].every((button, i) => {
          const cell = button.getBoundingClientRect();
          return Math.abs(cell.x - board.x - i % heads.length * size) < 1 &&
            Math.abs(cell.y - board.y - Math.floor(i / heads.length) * size) < 1 &&
            Math.abs(cell.width - size) < 1 && Math.abs(cell.height - size) < 1;
        }),
      images: [...document.images].every(image => image.naturalWidth > 0),
      scale: visualViewport.scale, scroll: scrollY
    };
  });
  assert.deepEqual(info, { fits: true, hud: true, controls: true, square: true, clear: true, row: true, aligned: true,
    images: true, scale: 1, scroll: 0 });
}

async function capture(page, name, animations = 'disabled') {
  if (!captureDir || (captureOnly && !captureOnly.includes(name.split('_')[0]))) return;
  assert.ok(fs.realpathSync(captureDir).startsWith('/Volumes/External-SSD/'));
  assert.ok(await page.evaluate(() =>
    ['inputCode', 'outputCode', 'playerPin'].every(id => !document.getElementById(id).value)));
  await page.mouse.move(2, 2);
  await page.screenshot({ path: path.join(captureDir, name.normalize('NFD')), animations });
}

// Inspect the actual pixels, including SVG scaling and color inheritance.
async function checkPalette(page) {
  const png = await page.locator('#collection').screenshot();
  const heads = await page.evaluate(async base64 => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + base64;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    const row = document.querySelector('#collection');
    const bounds = row.getBoundingClientRect();
    return [...row.children].map(bunny => {
      const box = bunny.getBoundingClientRect();
      const x = (box.x + box.width / 2 - bounds.x) * image.width / bounds.width;
      const y = (box.y + box.height / 2 - bounds.y) * image.height / bounds.height;
      const pixel = ctx.getImageData(x, y, 1, 1).data;
      const cell = document.querySelector('#board [data-color="' + bunny.dataset.color + '"]');
      const rgb = getComputedStyle(cell).backgroundColor.match(/\d+/g);
      const size = Math.min(box.width, box.height) * devicePixelRatio;
      let left = image.width, right = 0, top = image.height, bottom = 0;
      let features = 0, glints = 0, tongue = false;
      // Never count the face or outline of a bunny in the other row.
      for (let j = Math.max(0, Math.ceil(y - size / 2)); j < Math.min(image.height, y + size / 2); j++) {
        for (let i = Math.ceil(x - size / 2); i < x + size / 2; i++) {
          const k = 4 * (j * image.width + i);
          const r = pixels[k], g = pixels[k + 1], b = pixels[k + 2];
          const dx = (i + .5 - x) / size, dy = (j + .5 - y) / size;
          if (r < 175 && g < 132 && b < 128) {
            left = Math.min(left, i);
            right = Math.max(right, i);
            top = Math.min(top, j);
            bottom = Math.max(bottom, j);
            // Sample eyes and mouth below the SVG midpoint. A fractional WebKit
            // crop can bring the base of an ear into the upper corners.
            if (Math.abs(dx) < .24 && dy > 0 && dy < .34) features++;
          }
          if (Math.abs(dx) < .21 && dy > .03 && dy < .17 && Math.min(r, g, b) > 226) {
            glints |= dx < 0 ? 1 : 2;
          }
          if (Math.abs(dx) < .045 && dy > .19 && dy < .3 &&
              r > 210 && g < 170 && b > 130 && b < 185) tongue = true;
        }
      }
      return { color: bunny.dataset.color, found: bunny.disabled, size,
        delta: Math.max(...rgb.map((channel, i) => Math.abs(channel - pixel[i]))),
        width: (right - left + 1) / size, height: (bottom - top + 1) / size,
        features, glints, tongue };
    });
  }, png.toString('base64'));
  for (const head of heads) {
    const detail = JSON.stringify(head);
    assert.ok(head.delta <= 12, detail); // Allow for the paper grain.
    assert.ok(head.width >= .80 && head.height >= .86, detail);
    assert.equal(head.features > 0, head.found, detail);
    // A catchlight can be smaller than one pixel at desktop scale.
    if (head.size >= 48 && head.found) {
      assert.equal(head.glints, 3, detail);
      assert.ok(head.tongue, detail);
    }
  }
}

function boardMarks(page) {
  return page.locator('#board button').evaluateAll(items => items.map(b => b.dataset.mark).join(''));
}

function savedGame(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('udoku.v1')));
}

function controls(page, touch, cdp) {
  const data = id => page.evaluate(id => window.UDOKU_LEVELS[id - 1], id);
  const marks = () => boardMarks(page);
  const click = selector => page.locator(selector)[touch ? 'tap' : 'click']();
  const text = selector => page.locator(selector).innerText();
  const center = async locator => {
    const box = await locator.boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const getBox = index => center(page.locator('#board button').nth(index));
  async function press(index, twice = false) {
    const { x, y } = await getBox(index);
    if (touch) {
      await page.touchscreen.tap(x, y);
      if (twice) await page.touchscreen.tap(x, y);
    } else if (twice) await page.mouse.dblclick(x, y);
    else await page.mouse.click(x, y);
  }
  async function findRows(level, start = 0, end) {
    const regular = typeof level === 'number';
    const { solution, n } = regular ? await data(level) : level;
    assert.equal(await text('#stage'), regular ? level + '단계' : n + '×' + n);
    assert.equal(await page.locator('#board button').count(), n * n);
    for (let row = start; row < (end ?? n); row++) await press(row * n + solution[row], true);
    return n;
  }
  async function counts(found, lives) {
    assert.equal(await text('#found'), String(found));
    assert.equal(await page.locator('#board img').count(), found);
    assert.equal(await page.locator('#collection button:disabled').count(), found);
    assert.equal(await page.locator('#puddings img:not(.lost)').count(), lives);
    assert.equal(await page.locator('#board [data-mark="!"]').count(), 3 - lives);
  }
  async function stroke(...indices) {
    const points = await Promise.all(indices.map(getBox));
    await strokePoints(...points);
  }
  async function pointer(action, point) {
    if (cdp) return cdp.send('Input.dispatchTouchEvent', { type: 'touch' + action, touchPoints: point ? [point] : [] });
    if (point) await page.mouse.move(point.x, point.y);
    if (action === 'Start') await page.mouse.down();
    if (action === 'End') await page.mouse.up();
  }
  async function strokePoints(start, ...waypoints) {
    await pointer('Start', start);
    for (const next of waypoints) await pointer('Move', next);
    await pointer('End');
  }
  return { data, marks, click, text, center, getBox, press, findRows, counts, pointer, stroke, strokePoints };
}

async function checkLastPage(page) {
  assert.equal(await page.locator('#range').innerText(), '991 – 1000');
  assert.ok(await page.locator('#next').isDisabled());
  assert.ok(await page.locator('#prev').isEnabled());
  const buttons = page.locator('#choices button');
  assert.deepEqual(await buttons.allTextContents(), Array.from({ length: 10 }, (_, i) => String(991 + i)));
  assert.ok(await buttons.evaluateAll(items => items.every(button => {
    const box = button.getBoundingClientRect();
    return box.width >= 36 && box.height >= 36 && box.left >= 0 && box.right <= innerWidth &&
      button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight;
  })));
}

async function exercise(browser, url, touch) {
  const label = touch ? 'touch HTTP' : 'mouse file';
  const viewport = touch ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: touch ? 3 : 1 });
  const page = await context.newPage();
  const cdp = touch && await context.newCDPSession(page);
  const errors = [];
  page.setDefaultTimeout(4500);
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', req => errors.push(req.url()));
  await page.goto(url);
  assert.equal(await page.locator('#playerButton').isVisible(), touch);
  assert.equal(await page.evaluate(() => window.UDOKU_LEVELS.length), 1000);
  const { data, marks, click, text, center, getBox, press, findRows, counts, pointer, stroke, strokePoints } = controls(page, touch, cdp);
  async function solve(id, start) {
    const n = await findRows(id, start);
    assert.match(await text('dialog[open] h2'), /성공/);
    await counts(n, 3);
  }
  async function checkViewports() {
    const sizes = touch ? [[320, 480], [320, 568], [375, 667], [390, 844]] : [[1280, 720], [1440, 900]];
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await fits(page);
    }
  }
  const { n, solution } = await data(1);
  const correct = solution[0];
  const wrong = Array.from({ length: n }, (_, i) => i).filter(i => i !== correct);
  const empty = '.'.repeat(n * n);
  await fits(page);
  if (!touch) await capture(page, '01_데스크톱.png');
  await click('#help');
  assert.match(await text('#rules p:first-child'), /5×5 판에는 총 5마리.*동시에/);
  assert.match(await text('#rules'), /얼굴 없는 토끼.*꾹 누르는 동안.*같은 색/);
  await click('#actions .primary');
  await press(correct);
  assert.equal((await marks())[correct], 'x');
  await counts(0, 3);
  await page.waitForTimeout(460);
  await press(correct);
  assert.equal(await marks(), empty);
  await press(wrong[0]);
  await press(wrong[1]);
  await counts(0, 3);
  await click('#retry');
  await click('#actions button:last-child');
  assert.equal((await marks()).split('x').length - 1, 2);
  await click('#retry');
  await click('#actions .primary');
  assert.equal(await marks(), empty);
  await stroke(0, n - 1, 0);
  assert.equal(await marks(), 'x'.repeat(n) + empty.slice(n));
  await stroke(n - 1, 0);
  assert.equal(await marks(), empty);
  await stroke(0, n * (n - 1));
  assert.equal(await marks(), ('x' + '.'.repeat(n - 1)).repeat(n));
  await stroke(0, n * (n - 1));
  await press(correct);
  await stroke(correct, correct === n - 1 ? 0 : n - 1);
  assert.equal(await marks(), empty);
  await counts(0, 3);
  console.log(label, 'neutral / slow taps / sparse drag / backtrack / erase / second press drag OK');

  await stroke(0, n - 1);
  await press(correct, true);
  await press(wrong[0], true);
  await press(wrong[0], true);
  await press(correct, true);
  await counts(1, 2);
  const mixed = await marks();
  assert.equal(mixed[correct], 'o');
  assert.equal(mixed[wrong[0]], '!');
  await page.reload();
  assert.equal(await marks(), mixed);
  await counts(1, 2);
  await stroke(0, n - 1);
  await counts(1, 2);
  assert.ok(!(await marks()).includes('x'));
  await fits(page);
  if (touch) {
    await press(n * 2 + solution[2], true);
    await press(n + 1);
    await press(n + 2);
    await counts(2, 2);
    await page.evaluate(() => Promise.all([...document.images].map(img => img.decode())));
    await capture(page, '02_모바일.png');
    await click('#retry');
    await click('#actions .primary');
    await press(correct, true);
    await press(wrong[0], true);
  }
  await click('#picker');
  await click('#choices button:nth-child(2)');
  assert.equal(await text('#stage'), '2단계');
  await counts(0, 3);
  await press(0);
  await page.reload();
  assert.equal(await text('#stage'), '2단계');
  assert.equal((await marks())[0], 'x');
  await click('#picker');
  await click('#choices button:first-child');
  await counts(1, 2);
  await press(wrong[1], true);
  await press(wrong[2], true);
  await counts(1, 0);
  assert.equal(await text('dialog[open] h2'), '아쉬워요!');
  const failed = await marks();
  await page.reload();
  assert.equal(await text('dialog[open] h2'), '아쉬워요!');
  await click('#close');
  await press(wrong[3], true);
  assert.equal(await marks(), failed);
  await click('#result');
  await counts(0, 3);
  assert.equal(await marks(), empty);
  console.log(label, 'deduction / locks / reload / stage persistence / failure / retry OK');

  await solve(1);
  await page.reload();
  assert.equal(await text('dialog[open] h2'), '1단계 성공!');
  await click('#actions .primary');
  assert.equal(await text('#stage'), '2단계');
  assert.equal((await marks())[0], 'x');
  await click('#picker');
  assert.equal(await page.locator('#choices .cleared').count(), 1);
  for (let i = 0; i < 9; i++) await click('#next');
  assert.equal(await text('#range'), '271 – 300');
  assert.equal(await page.locator('#choices button').count(), 30);
  assert.ok(await page.locator('#next').isEnabled());
  await click('#choices button:last-child');
  assert.equal(await text('#stage'), '300단계');
  assert.equal(await page.locator('#collection button:enabled').count(), 10);
  await checkPalette(page);
  await checkViewports();
  await click('#help');
  assert.match(await text('#goal'), /10×10 판에는 총 10마리/);
  await click('#close');
  if (touch) {
    const { n, solution } = await data(300);
    const index = solution[0];
    const direction = index === n - 1 ? -1 : 1;
    const center = await getBox(index);
    const neighbor = await getBox(index + direction);
    const edge = (center.x + neighbor.x) / 2;
    const wobble = () => strokePoints(
      { x: edge - 2 * direction, y: center.y },
      { x: edge + 2 * direction, y: center.y }
    );
    await wobble();
    const first = await marks();
    await wobble();
    assert.equal(first, '.'.repeat(index) + 'x' + '.'.repeat(n * n - index - 1));
    assert.equal(await marks(), first.replace('x', 'o'));
    await counts(1, 3);
    await click('#retry');
    await click('#actions .primary');

    // Cross a corner inside the 10px tolerance, then continue into a real drag.
    // The segment from the press crosses cell 1 before entering cell n + 1.
    const box = await page.locator('#board button').first().boundingBox();
    const x = box.x + box.width, y = box.y + box.height;
    await strokePoints({ x: x - 2, y: y - 6 }, { x: x + 2, y: y + 2 }, { x: x + 20, y: y + 12 });
    assert.deepEqual([...(await marks())].flatMap((v, i) => v === 'x' ? [i] : []), [0, 1, n + 1]);
    await click('#retry');
    await click('#actions .primary');
    console.log(label, 'F2 edge wobble / double tap / drag from press OK');
  }
  await stroke(0, 9);
  assert.equal((await marks()).slice(0, 10), 'xxxxxxxxxx');
  await solve(300);
  assert.equal(await text('dialog[open] h2'), '300단계 성공!');
  await click('#actions .primary');
  assert.equal(await text('#stage'), '301단계');
  await press(0);
  await page.reload();
  assert.equal(await text('#stage'), '301단계');
  assert.equal((await marks())[0], 'x');
  await click('#picker');
  assert.equal(await text('#range'), '301 – 330');
  for (let i = 10; i < 33; i++) await click('#next');
  await checkLastPage(page);
  await click('#prev');
  assert.equal(await text('#range'), '961 – 990');
  await click('#next');
  await click('#choices button:last-child');
  assert.equal(await text('#stage'), '1000단계');
  assert.equal(await text('#total'), '12');
  await counts(0, 3);
  await click('#picker');
  assert.equal(await text('#choices [aria-current]'), '1000');
  await click('#choices button:nth-child(9)');
  await solve(999);
  assert.equal(await text('dialog[open] h2'), '999단계 성공!');
  await click('#actions .primary');
  assert.equal(await page.locator('#picker').getAttribute('aria-label'), '단계 선택, 현재 1000단계');
  assert.equal(await findRows(1000, 0, 6), 12);
  const partial = await marks();
  await page.reload();
  assert.equal(await text('#stage'), '1000단계');
  assert.equal(await marks(), partial);
  await counts(6, 3);
  await checkViewports();
  await checkPalette(page);
  await capture(page, touch ? '05_1000단계_모바일_열두가지색.png' : '06_1000단계_데스크톱.png');
  const missing = page.locator('#collection button:enabled').last();
  const color = await missing.getAttribute('data-color');
  await pointer('Start', await center(missing));
  assert.equal(await missing.getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('#board button:not(.dim)').evaluateAll(
    (buttons, color) => buttons.length > 0 && buttons.every(b => b.dataset.color === color), color));
  await pointer('End');
  assert.equal(await page.locator('#board .dim').count(), 0);
  assert.equal(await marks(), partial);
  await solve(1000, 6);
  assert.equal(await text('dialog[open] h2'), '마지막 단계 성공!');
  assert.equal(await text('#actions .primary'), '단계 선택');
  await page.reload();
  assert.equal(await text('dialog[open] h2'), '마지막 단계 성공!');
  await click('#actions .primary');
  assert.equal(await text('#progress'), '1000단계 중 4단계 완료');
  await checkLastPage(page);
  assert.equal(await page.locator('#choices .cleared').count(), 2);
  if (touch) await capture(page, '07_1000단계_마지막목록.png');
  await click('#close');
  await checkViewports();
  await checkPalette(page);
  await click('#result');
  await click('#actions button:last-child');
  await page.reload();
  assert.equal(await text('#stage'), '1000단계');
  await counts(0, 3);
  assert.equal(await marks(), '.'.repeat(144));
  await click('#picker');
  assert.ok(await page.locator('#choices button:last-child.cleared').count());
  await click('#close');
  if (touch) {
    await page.setViewportSize({ width: 844, height: 390 });
    const box = await page.locator('#board').boundingBox();
    assert.ok(box.height >= 300 && box.y + box.height <= 390);
    await fits(page);
    await capture(page, '08_1000단계_가로화면.png');
    await stroke(0, 11);
    assert.equal(await marks(), 'x'.repeat(12) + '.'.repeat(132));
  }
  assert.deepEqual(errors, []);
  console.log(label, '300→301 / 999→1000 / last page / 12 colors / hold / pixels / restore / retry / viewport OK');
  await context.close();
}

async function collectionTest(browser, url, touch) {
  const engine = browser.browserType().name();
  const viewport = !touch ? { width: 1280, height: 720 } :
    engine === 'webkit' ? { width: 320, height: 568 } : { width: 390, height: 844 };
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: touch ? 2 : 1 });
  const page = await context.newPage();
  const cdp = touch && engine === 'chromium' && await context.newCDPSession(page);
  const { data, marks, click, text, center, getBox, press, findRows, pointer } = controls(page, touch, cdp);
  const errors = [];
  page.setDefaultTimeout(4500);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.effects = [];
    document.addEventListener('animationstart', event => {
      const bunny = event.target.closest('#collection button');
      if (bunny) window.effects.push(bunny.dataset.color + '/' + event.animationName);
    });
    window.addEventListener('pointerdown', event => {
      if (event.target.closest('#collection button:enabled')) {
        window.held = [event.pointerType, document.querySelectorAll('#board .dim').length];
        window.heldPointer = event.pointerId;
      }
    });
  });
  await page.goto(url);
  await click('#picker');
  await click('#next');
  await click('#next');
  await click('#choices button:nth-child(25)');
  assert.equal(await text('#stage'), '85단계');
  const { n, solution, regions } = await data(85);
  const last = 3 * n + 2;
  assert.deepEqual([n, solution[3], regions[3][2]], [7, 2, 6]);
  const mint = page.locator('#collection [data-color="6"]');
  const saved = () => page.evaluate(() => localStorage.getItem('udoku.v1'));
  const effects = () => page.evaluate(() => window.effects.sort());
  const pair = color => [color + '/bounce', color + '/sparkle'];
  const assertHighlight = async active => {
    assert.equal(await mint.getAttribute('aria-pressed'), String(active));
    const dimmed = await page.locator('#board button').evaluateAll(items =>
      items.map(cell => Number(getComputedStyle(cell).opacity) < .5));
    assert.deepEqual(dimmed, regions.flat().map(color => active && color !== 6));
  };
  assert.equal(await page.locator('#collection button:enabled').count(), 7);
  for (const [row, col] of solution.entries()) {
    if (row !== 3) await press(row * n + col, true);
  }
  await waitForEffects(page);
  assert.deepEqual(await effects(), [0, 1, 2, 3, 4, 5].flatMap(pair));
  assert.equal(await text('#found'), '6');
  assert.equal(await page.locator('#collection button:disabled .smile:visible').count(), 6);
  assert.ok(await mint.locator('.smile').isHidden());
  assert.match(await mint.getAttribute('aria-label'), /색 7 민트.*미발견/);
  await fits(page);
  await checkPalette(page);
  const original = await marks();
  const raw = await saved();
  assert.equal(original[last], '.');
  assert.deepEqual(Object.keys(JSON.parse(raw).games[85]).sort(), ['cleared', 'layout', 'marks']);
  if (cdp) await capture(page, '03_85단계_민트만남음.png');
  const start = await center(mint);
  const end = await getBox(last);
  await click('#collection button:enabled');
  assert.deepEqual(await page.evaluate(() => window.held), [touch ? 'touch' : 'mouse', regions.flat().filter(c => c !== 6).length]);
  await assertHighlight(false);
  await pointer('Start', start);
  await assertHighlight(true);
  if (cdp) await capture(page, '04_85단계_민트강조.png');
  await pointer('Move', end);
  await assertHighlight(true);
  await pointer('End');
  await assertHighlight(false);
  if (cdp) {
    await pointer('Start', start);
    await pointer('Move', end);
    await pointer('Cancel');
    await assertHighlight(false);
  } else if (!touch) {
    await pointer('Start', start);
    await pointer('Move', end);
    await mint.evaluate(bunny => bunny.releasePointerCapture(window.heldPointer));
    await pointer('Move', await getBox(0));
    await assertHighlight(false);
    await pointer('End');
  }
  await pointer('Start', await center(page.locator('#collection button:disabled').first()));
  await assertHighlight(false);
  await pointer('End');
  await mint.focus();
  await page.keyboard.down('Space');
  await assertHighlight(true);
  await page.keyboard.up('Space');
  await assertHighlight(false);
  await page.keyboard.down('Enter');
  await assertHighlight(true);
  await page.locator('#picker').focus();
  await page.keyboard.up('Enter');
  await assertHighlight(false);
  assert.equal(await marks(), original);
  assert.equal(await saved(), raw);
  await mint.focus();
  await page.keyboard.down('Space');
  await page.locator('#picker').evaluate(button => button.click());
  await page.keyboard.up('Space');
  await assertHighlight(false);
  await click('#choices button:nth-child(26)');
  assert.equal(await page.locator('#board .dim, #collection [aria-pressed="true"]').count(), 0);
  await click('#picker');
  await click('#choices button:nth-child(25)');
  await assertHighlight(false);
  assert.equal(await marks(), original);
  await page.reload();
  await fits(page);
  assert.equal(await marks(), original);
  assert.equal(await page.locator('#collection button:disabled').count(), 6);
  assert.deepEqual(await effects(), []);
  await press(last, true);
  assert.equal(await text('dialog[open] h2'), '85단계 성공!');
  assert.deepEqual(await effects(), pair(6));
  assert.equal(await page.locator('#collection button:disabled').count(), 7);
  await click('#actions .primary');
  assert.equal(await text('#stage'), '86단계');
  assert.equal(await page.locator('#collection button:disabled').count(), 0);
  await click('#picker');
  await click('#choices button:nth-child(25)');
  await click('#close');
  assert.equal(await page.locator('#collection button:disabled').count(), 7);
  await click('#retry');
  assert.equal(await page.locator('#collection button:enabled').count(), 7);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await press(last, true);
  assert.equal(await mint.isDisabled(), true);
  assert.equal(await page.locator('#collection').evaluate(row => row.getAnimations({ subtree: true }).length), 0);
  assert.deepEqual(await effects(), pair(6));
  if (engine === 'webkit') {
    await click('#picker');
    for (let i = 2; i < 33; i++) await click('#next');
    await page.setViewportSize({ width: 320, height: 480 });
    await checkLastPage(page);
    await click('#choices button:last-child');
    assert.equal(await findRows(1000, 0, 6), 12);
    assert.equal(await text('#found'), '6');
    await fits(page);
    await checkPalette(page);
    await capture(page, '09_1000단계_작은화면_WebKit.png');
    await findRows(1000, 6);
    assert.equal(await text('dialog[open] h2'), '마지막 단계 성공!');
    await click('#actions .primary');
    await checkLastPage(page);
    await click('#close');
    await fits(page);
    await checkPalette(page);
    await page.setViewportSize({ width: 375, height: 667 });
    await fits(page);
    await page.setViewportSize({ width: 480, height: 320 });
    await fits(page);
    console.log('WebKit 1000 / last page / 12 faces / small portrait and landscape OK');
  }
  assert.deepEqual(errors, []);
  console.log(engine, touch ? 'touch' : 'mouse', '85 / mint hold / slide / release / keyboard / restore / reward / retry / reduced motion OK');
  await context.close();
}

async function legacyProgress(browser) {
  const page = await browser.newPage();
  await page.goto(file);
  const { marks, text, click } = controls(page, false);
  // The hash is from the 1.1.1 levels. A fixture built only from today's puzzles
  // would still pass if an existing region, color index or answer had changed.
  const layouts = await page.evaluate(() => window.UDOKU_LEVELS.slice(0, 300)
    .map(({ regions, solution }) => JSON.stringify([regions, solution])));
  assert.equal(createHash('sha256').update(JSON.stringify(layouts)).digest('hex'),
    '5a80fa5b598c117370d1017fcb7858f1381a3deb6075fba53709a2b820e0592e');
  const save = { stage: 104, games: {
    104: { layout: layouts[103], marks: '!x...o'.padEnd(49, '.'), cleared: false },
    300: { layout: layouts[299], marks: 'x!..o'.padEnd(100, '.'), cleared: true }
  } };
  await page.evaluate(save => localStorage.setItem('udoku.v1', JSON.stringify(save)), save);
  await page.reload();
  assert.equal(await text('#stage'), '104단계');
  assert.equal(await marks(), save.games[104].marks);
  assert.equal(await page.locator('#puddings .lost').count(), 1);
  await click('#picker');
  for (let i = 3; i < 9; i++) await click('#next');
  await click('#choices button:last-child.cleared');
  await page.reload();
  assert.equal(await text('#stage'), '300단계');
  assert.equal(await marks(), save.games[300].marks);
  assert.deepEqual(await savedGame(page), { stage: 300, games: save.games });
  assert.equal(await text('#candyCount'), '5');
  await click('#candy');
  await click('#close');
  assert.equal((await savedGame(page)).rewards, undefined);
  await page.close();
  console.log('1.1.1 layouts 1–300 / stage 104 progress / stage 300 replay and completion stamp OK');
}

async function largeBoards(page, input, takeShots) {
  const { click, text, marks, data, press, findRows, counts, stroke, strokePoints } = input;
  // A 1.4 player was on 330, had already cleared 351 and was replaying it
  // with a purchased clue. The adjacent stages have never been opened.
  const old = await page.evaluate(() => {
    const current = window.UDOKU_LEVELS[329], replay = window.UDOKU_LEGACY[351 - 350];
    const layout = level => JSON.stringify([level.regions, level.solution]);
    const save = {
      stage: 330,
      games: {
        330: { layout: layout(current), marks: '!xo'.padEnd(100, '.'), cleared: false },
        351: { layout: layout(replay), marks: 'ox'.padEnd(64, '.'), cleared: true }
      },
      rewards: { candy: 8, progress: 0, streak: 0, stages: {
        351: { used: 1, assisted: true, medal: 1, clue: 'o'.padEnd(64, '.') }
      } }
    };
    localStorage.setItem('udoku.v1', JSON.stringify(save));
    return save;
  });
  await page.reload();
  assert.equal(await text('#stage'), '330단계');
  assert.equal(await marks(), old.games[330].marks);
  await counts(1, 2);
  await click('#picker');
  await click('#next');
  await click('#choices [aria-label^="351단계 완료"].cleared');
  assert.equal(await text('#total'), '8');
  assert.equal(await marks(), old.games[351].marks);
  assert.ok(await page.locator('#zoomToggle').isHidden());
  await click('#candy');
  assert.match(await text('#remaining'), /1회/);
  await click('#replayClue');
  await page.locator('#clueNav').waitFor();
  assert.equal(await marks(), old.rewards.stages[351].clue);
  await click('#clueDone');
  assert.equal(await marks(), old.games[351].marks);
  assert.deepEqual(await savedGame(page), { ...old, stage: 351 });

  for (const [id, n] of [[350, 11], [400, 12]]) {
    await click('#picker');
    if (id === 400) {
      await click('#next');
      await click('#next');
    }
    await click('#choices [aria-label="' + (id - 1) + '단계"]');
    assert.equal(await findRows(id - 1), id === 350 ? 8 : 11);
    await click('dialog[open] #actions .primary');
    assert.equal(await text('#stage'), id + '단계');
    assert.equal(await text('#total'), String(n));
    assert.equal(await marks(), '.'.repeat(n ** 2));
    await fits(page);
    await checkPalette(page);
    if (takeShots) await capture(page, id === 350 ? '20_350단계_11×11.png' : '21_400단계_12×12.png');

    assert.equal(await text('#zoomToggle'), '확대');
    await click('#zoomToggle');
    assert.equal(await text('#zoomToggle'), '축소');
    const view = page.locator('#boardView');
    const { x, y, width } = await view.boundingBox();
    assert.ok((await page.locator('#board').boundingBox()).width > width * 1.9);
    assert.ok(await view.evaluate(el => el.scrollLeft > 0 && el.scrollTop > 0));
    await click('#panToggle');
    const point = f => ({ x: x + width * f, y: y + width * f });
    await strokePoints(point(.17), point(.83));
    assert.deepEqual(await view.evaluate(el => [el.scrollLeft, el.scrollTop]), [0, 0]);
    assert.equal(await marks(), '.'.repeat(n ** 2));
    await click('#panToggle');
    await press(0);
    await stroke(n, n + 3);
    const marked = ('x'.padEnd(n, '.') + 'xxxx').padEnd(n ** 2, '.');
    assert.equal(await marks(), marked);
    assert.equal((await savedGame(page)).games[id].marks, marked);
    await click('#zoomToggle');
    assert.ok(await page.locator('#panToggle').isHidden());
    assert.ok(Math.abs((await page.locator('#board').boundingBox()).width - width) < 1);
    await click('#zoomToggle');

    // A paid explanation must leave zoom and show the entire board.
    const { regions, solution } = await data(id);
    const { steps } = await page.evaluate(([r, m]) => window.UdokuHints.explain(r, m), [regions, marked]);
    const candy = Number(await text('#candyCount'));
    await click('#candy');
    await click('#actions .primary');
    await page.locator('#clueNav').waitFor();
    assert.equal(await page.locator('#boardView.zoomed').count(), 0);
    await checkStep(page, steps, 0);
    await click('#clueDone');
    assert.equal(await text('#zoomToggle'), '확대');
    assert.equal(await marks(), marked);
    assert.equal(await text('#candyCount'), String(candy - 1));
    await click('#candy');
    await click('#actions .primary');
    await page.locator('#board .ears').waitFor();
    const index = await page.locator('#board button').evaluateAll(buttons =>
      buttons.findIndex(b => b.querySelector('.ears')));
    assert.equal(index % n, solution[Math.floor(index / n)]);
    await press(index, true);
    await counts(1, 3);
    await page.reload();
    await counts(1, 3);
    const saved = await savedGame(page);
    assert.equal(saved.rewards.candy, candy - 3);
    assert.deepEqual(saved.rewards.stages[id], { used: 2, assisted: true, medal: 0, clue: marked });
    assert.equal(saved.games[id].layout, JSON.stringify([regions, solution]));
    assert.equal(saved.games[id].marks[index], 'o');
    assert.deepEqual(saved.games[330], old.games[330]);
    assert.deepEqual(saved.games[351], old.games[351]);
    assert.deepEqual(saved.rewards.stages[351], old.rewards.stages[351]);
    assert.equal(saved.challenge, undefined);
  }
}

async function challenges(page, input, takeShots) {
  const { click, text, marks, press, findRows, counts } = input;
  const regular = await savedGame(page);
  const challenge = {};
  const action = label => '#actions button:text-is("' + label + '")';
  const verifySave = async () => {
    assert.deepEqual(await savedGame(page), { ...regular, challenge });
  };
  const verifyReturn = async () => {
    await verifySave();
    assert.equal(await text('#stage'), regular.stage + '단계');
    assert.equal(await marks(), regular.games[regular.stage].marks);
    assert.ok(await page.locator('#challengeHud').isHidden());
    assert.ok(await page.locator('#candy').isVisible());
    assert.equal(await text('#candyCount'), String(regular.rewards.candy));
  };
  // Observe actual generated puzzles. Only the size draw is controlled,
  // leaving every random decision within generate() to the game.
  await page.evaluate(() => {
    const generate = window.UdokuChallenge.generate;
    window.draws = [];
    window.UdokuChallenge.generate = n => {
      const puzzle = generate(n);
      window.draws.push(puzzle);
      return puzzle;
    };
  });
  let puzzle, draws = 0;
  async function start(label, n, draw) {
    if (draw !== undefined) {
      await page.locator(action(label)).evaluate((button, value) => {
        button.addEventListener('click', () => {
          const random = Math.random;
          Math.random = () => {
            Math.random = random;
            return value;
          };
        }, { capture: true, once: true });
      }, draw);
      draws++;
    }
    await click(action(label));
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    const entry = challenge[n] ??= { tries: 0, bestMs: null };
    entry.tries++;
    assert.equal(await page.evaluate(() => window.draws.length), draws);
    if (draw !== undefined) puzzle = await page.evaluate(() => window.draws.at(-1));
    assert.equal(puzzle.n, n);
    assert.deepEqual(await page.locator('#board button').evaluateAll(buttons =>
      buttons.map(button => Number(button.dataset.color))), puzzle.regions.flat());
    assert.equal(await text('#stage'), n + '×' + n);
    assert.equal(await text('#challengeTries'), entry.tries + '회째');
    assert.ok(await page.locator('#candy').isHidden());
    assert.equal(await marks(), '.'.repeat(n ** 2));
    await counts(0, 3);
    await verifySave();
  }
  function milliseconds(value) {
    assert.match(value, /^\d{2,}:[0-5]\d\.\d{2}$/);
    const [min, sec, hundredths] = value.match(/\d+/g).map(Number);
    return min * 60000 + sec * 1000 + hundredths * 10;
  }
  async function finish(win, improve = false) {
    const { n, solution } = puzzle;
    const entry = challenge[n];
    const before = milliseconds(await text('#challengeTime'));
    if (win) {
      await findRows(puzzle, Number(await text('#found')));
    } else {
      for (let i = 1; i <= 3; i++) await press((solution[0] + i) % n, true);
    }
    // Sample on the final tap, before the last bunny finishes bouncing.
    const frozen = await text('#challengeTime');
    const elapsed = milliseconds(frozen);
    assert.ok(elapsed >= before);
    await page.clock.fastForward(2000);
    assert.equal(await text('dialog[open] h2'), win ? '챌린지 성공!' : '푸딩을 모두 썼어요');
    assert.equal(await text('#challengeTime'), frozen);
    await counts(win ? n : 0, win ? 3 : 0);
    if (improve) {
      const best = (await savedGame(page)).challenge[n].bestMs;
      assert.ok(Number.isSafeInteger(best) && best > 0 && (entry.bestMs == null || best < entry.bestMs));
      assert.equal(elapsed, Math.floor(best / 10) * 10);
      entry.bestMs = best;
    } else if (win) assert.ok(elapsed > entry.bestMs);
    await verifySave();
    const bestText = await text('#challengeBest');
    if (entry.bestMs === null) assert.equal(bestText, '최고 —');
    else assert.equal(milliseconds(bestText.slice(3)), Math.floor(entry.bestMs / 10) * 10);
    const result = await text('#message');
    assert.ok(result.includes(n + '×' + n + ' · ' + entry.tries + '회째'));
    assert.ok(result.includes('이번 기록 ' + frozen + ' · ' + bestText));
    assert.equal(result.includes('신기록'), improve);
    assert.deepEqual(await page.locator('#actions button').allTextContents(), ['같은 판 재도전', '새 판', '일반 복귀']);
  }

  await click('#picker');
  await click('#challengeOpen');
  assert.deepEqual(await page.locator('#challengeStats span').allTextContents(), Array(3).fill('시도 0회'));
  if (takeShots) await capture(page, '22_챌린지_첫도전.png');
  await start('랜덤 도전', 13, .1);
  await fits(page);
  await click('#practice');
  await press(0, true);
  await checkPractice(page, true, { 0: 'o' });
  await counts(0, 3);
  await verifySave();
  await click('#practice');
  await finish(false);
  await start('같은 판 재도전', 13);
  await checkPractice(page, false, {});
  await click('#picker');
  assert.match(await text('#challengeStats'), /시도 2회/);
  await click(action('새 판'));
  assert.match(await text('#message'), /이어서 풀 수 없어요/);
  await click(action('취소'));
  await verifySave();
  await click('#picker');
  await click(action('새 판'));
  await start('새 판', 15, .9);
  await findRows(puzzle, 0, 5);
  await fits(page);
  await checkPalette(page);
  if (takeShots) await capture(page, '23_챌린지_15×15_진행.png');
  const portrait = page.viewportSize();
  await page.setViewportSize({ width: portrait.height, height: portrait.width });
  await fits(page);
  await page.setViewportSize(portrait);
  await verifySave();
  await click('#picker');
  await page.clock.fastForward(61230);
  await click('#close');
  assert.ok(milliseconds(await text('#challengeTime')) >= 61230);
  await finish(true, true);
  if (takeShots) await capture(page, '24_챌린지_신기록.png');
  await start('같은 판 재도전', 15);
  await page.clock.fastForward(challenge[15].bestMs + 5000);
  await finish(true); // Slower.
  await start('같은 판 재도전', 15);
  await finish(true, true); // Faster.
  await start('같은 판 재도전', 15);
  await finish(false);
  await click(action('일반 복귀'));
  await verifyReturn();

  await click('#picker');
  await click('#challengeOpen');
  assert.deepEqual(await page.locator('#challengeStats span').allTextContents(), ['시도 2회', '시도 0회', '시도 4회']);
  await start('랜덤 도전', 14, .5);
  await press(0);
  await click('#picker');
  await click(action('일반 복귀'));
  assert.match(await text('#message'), /시도 횟수와 기존 최고 기록은 남아요/);
  await click(action('일반 복귀'));
  await verifyReturn();
  await click('#picker');
  await click('#challengeOpen');
  await start('랜덤 도전', 14, .5);
  await press(1);
  await page.reload();
  await verifyReturn();

  // A finished regular board returns to the picker, without replaying
  // its result. This draw also exercises the unmodified random path.
  await click('#picker');
  await click('#choices [aria-label^="399단계 완료"]');
  await click(action('단계 선택'));
  await click('#challengeOpen');
  await click(action('랜덤 도전'));
  await page.locator('#challengeHud').waitFor();
  const n = Number(await text('#total'));
  assert.ok([13, 14, 15].includes(n));
  challenge[n].tries++;
  await click('#picker');
  await click(action('일반 복귀'));
  await click(action('일반 복귀'));
  assert.equal(await text('dialog[open] h2'), '단계 선택');
  assert.equal(await text('#choices [aria-current].cleared'), '399');
  assert.deepEqual(await savedGame(page), { ...regular, stage: 399, challenge });
}

async function expansionTest(browser, url) {
  const engine = browser.browserType().name();
  const chrome = engine === 'chromium';
  const page = await browser.newPage({
    viewport: chrome ? { width: 390, height: 844 } : { width: 320, height: 480 },
    hasTouch: true, isMobile: true, deviceScaleFactor: 2
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const input = controls(page, true, chrome && await page.context().newCDPSession(page));
  await page.clock.install();
  await page.goto(url);
  await largeBoards(page, input, chrome);
  console.log(engine, '330 / legacy 351 replay + clue / 349→350 / 399→400 / zoom, pan, mark and both hints OK');
  await challenges(page, input, chrome);
  console.log(engine, '13 / 15 / 14 challenge, practice, failure, retry, new board, clock, best, return and reload OK');
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkPractice(page, active, expected) {
  assert.equal(await page.locator('#practice').getAttribute('aria-pressed'), String(active));
  assert.equal(await page.locator('#board.practicing').count(), Number(active));
  assert.equal(await page.locator('#clearPractice').isVisible(), active || !!Object.keys(expected).length);
  const drafts = await page.locator('#board button').evaluateAll(buttons =>
    Object.fromEntries(buttons.flatMap((b, i) => b.hasAttribute('data-draft') ? [[i, b.dataset.draft]] : [])));
  assert.deepEqual(drafts, expected);
  assert.ok(await page.locator('#board [data-draft]').evaluateAll(buttons => buttons.every(b => {
    const style = getComputedStyle(b, '::before');
    return style.opacity > 0 && style.opacity < 1 &&
      (b.dataset.draft === 'o' ? style.backgroundImage.includes('usagi.png') : style.backgroundImage === 'none');
  })));
}

async function practiceTest(page, input) {
  const { click, text, marks, press, stroke, data, counts } = input;
  const { n, solution } = await data(85);
  const tile = i => page.locator('#board button').nth(i);
  const hit = solution[0], miss = (hit + 1) % n;
  const empty = '.'.repeat(n * n);
  const initial = await savedGame(page);
  await checkPractice(page, false, {});
  await click('#practice');
  await checkPractice(page, true, {});
  await press(miss);
  await checkPractice(page, true, { [miss]: 'x' });
  // A keyboard click must not finish a double tap begun on a touchscreen or mouse.
  await tile(miss).press('Enter');
  await checkPractice(page, true, {});
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await page.keyboard.press('Space');
  await checkPractice(page, true, { [miss + 1]: 'o' });
  await press(miss, true);
  await press(hit, true);
  await checkPractice(page, true, { [hit]: 'o', [miss]: 'o', [miss + 1]: 'o' });
  await press(hit, true);
  await press(miss);
  await checkPractice(page, true, { [miss]: 'x', [miss + 1]: 'o' });
  await counts(0, 3);
  assert.equal(await marks(), empty);
  assert.deepEqual(await savedGame(page), initial);
  await click('#clearPractice');
  await stroke(n, 2 * n - 1, n);
  await checkPractice(page, true, Object.fromEntries(Array.from({ length: n }, (_, i) => [n + i, 'x'])));
  await stroke(2 * n - 1, n);
  await checkPractice(page, true, {});
  await press(hit);
  await press(miss, true);
  await press(n, true);
  await press(n + 1);
  await page.locator('#practice').press('Space');
  await checkPractice(page, false, { [hit]: 'x', [miss]: 'o', [n]: 'o', [n + 1]: 'x' });
  assert.equal(await text('#candyCount'), '5');
  assert.deepEqual(await savedGame(page), initial);

  // Each real input replaces just its own draft, with no preliminary tap to clear it.
  await press(n);
  assert.equal((await marks())[n], 'x');
  await checkPractice(page, false, { [hit]: 'x', [miss]: 'o', [n + 1]: 'x' });
  await press(hit, true);
  await press(miss, true);
  await counts(1, 2);
  await checkPractice(page, false, { [n + 1]: 'x' });
  const real = await marks();
  assert.deepEqual([real[hit], real[miss], real[n]], ['o', '!', 'x']);
  const saved = await savedGame(page);
  assert.equal(saved.games[85].marks, real);
  await click('#clearPractice');
  await checkPractice(page, false, {});
  await click('#practice');
  await press(hit, true);
  await press(miss, true);
  await press(n, true);
  await checkPractice(page, true, { [n]: 'o' });
  assert.equal(await marks(), real);
  await click('#clearPractice');
  await checkPractice(page, true, {});
  assert.equal(await marks(), real);
  // A single real tap over a draft on top of an older × must still leave a real ×.
  await press(n, true);
  await click('#practice');
  await press(n);
  await checkPractice(page, false, {});
  assert.equal(await marks(), real);
  await click('#practice');
  await stroke(0, n - 1);
  await checkPractice(page, true, { 0: 'x', 1: 'x', 2: 'x', 5: 'x', 6: 'x' });
  await counts(1, 2);
  assert.deepEqual(await savedGame(page), saved);
  await fits(page);
  await page.reload();
  await checkPractice(page, false, {});
  assert.equal(await marks(), real);
  await click('#practice');
  await press(n + 2, true);
  await click('#picker');
  await click('#choices button:nth-child(26)');
  await checkPractice(page, false, {});
  await click('#picker');
  await click('#choices button:nth-child(25)');
  await checkPractice(page, false, {});
  assert.equal(await marks(), real);
  await click('#practice');
  await press(n + 2);
  await click('#retry');
  await click('#actions .primary');
  await checkPractice(page, false, {});
  assert.equal(await marks(), empty);
  await counts(0, 3);
}

async function checkStep(page, steps, index) {
  const step = steps[index];
  assert.ok(step.text.trim() && step.text.length <= 62);
  assert.ok(await page.locator('#clue').isVisible());
  assert.equal(await page.locator('#clue').textContent(), step.text);
  assert.equal(await page.locator('#clue > *, #board .ears, dialog[open], nav:visible, #hint:visible').count(), 0);
  assert.ok(await page.locator('main.explaining #clueNav').isVisible());
  assert.ok(await page.locator('#board [data-draft]:not(.clue-assume)').evaluateAll(buttons =>
    buttons.every(b => {
      const style = getComputedStyle(b, '::before');
      return style.opacity === '1' && style.backgroundImage === 'none';
    })));
  assert.deepEqual((await page.locator('#clueStep').innerText()).match(/\d+/g).map(Number), [index + 1, steps.length]);
  assert.equal(await page.locator('#cluePrev').isDisabled(), index === 0);
  assert.equal(await page.locator('#clueNext').isDisabled(), index === steps.length - 1);
  const highlights = await page.locator('#board button').evaluateAll(buttons =>
    Object.fromEntries(['focus', 'blocked', 'reason', 'assume'].map(role =>
      [role, buttons.flatMap((b, i) => b.classList.contains('clue-' + role) ? [i] : [])])));
  for (const [role, indices] of Object.entries(highlights)) {
    const expected = role === 'assume' ? [step.assume].filter(i => i !== null) : step[role];
    assert.deepEqual(indices, [...expected].sort((a, b) => a - b), role + ' step ' + (index + 1));
  }
  await fits(page);
}

async function hintTest(browser, url, touch) {
  const engine = browser.browserType().name();
  const mobile = engine === 'webkit';
  const portrait = mobile ? { width: 320, height: 480 } : { width: 390, height: 844 };
  const context = await browser.newContext({
    viewport: touch ? portrait : { width: 1280, height: 800 }, hasTouch: touch,
    isMobile: touch, deviceScaleFactor: touch ? 2 : 1, reducedMotion: mobile ? 'reduce' : 'no-preference'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const cdp = touch && engine === 'chromium' && await context.newCDPSession(page);
  const input = controls(page, touch, cdp);
  const { click, text, marks, data, press, findRows, counts } = input;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const primary = '#actions button.primary';
  const check = async (candy, used, assisted, medal, progress = 0) => {
    const save = await savedGame(page);
    assert.equal(await text('#candyCount'), String(candy));
    const rewards = { candy, progress, streak: progress, stages: { 85: { used, assisted, medal, clue: original } } };
    assert.deepEqual(save.rewards, rewards);
    assert.equal(save.games[85].marks, await marks());
    assert.equal(await page.evaluate(() => localStorage.getItem('udoku.v1')), JSON.stringify({
      stage: 85, games: save.games, rewards
    }));
  };
  if (!touch) await page.clock.install();
  await page.goto(url);
  assert.deepEqual(await page.locator('nav button').evaluateAll(nodes => nodes.map(b => b.id)),
    ['help', 'candy', 'retry', 'recordsButton']);
  await click('#picker');
  await click('#next');
  await click('#next');
  await click('#choices button:nth-child(25)');
  await practiceTest(page, input);
  const { n, solution } = await data(85);
  await findRows(85, 0, 3);
  await press(0); // A legal gray ×, part of the explanation even after the player changes it.
  const original = await marks();
  const legacy = await savedGame(page);
  assert.equal(legacy.rewards, undefined);
  const { steps } = await page.evaluate(m => window.UdokuHints.explain(window.UDOKU_LEVELS[84].regions, m), original);
  const assumption = steps.findIndex(s => s.assume !== null);
  const blocked = steps.findIndex(s => s.assume !== null && s.blocked.length);
  const reason = steps.findIndex(s => s.reason.includes(0));
  assert.ok(assumption >= 0 && blocked > assumption && reason >= 0);
  const guess = steps[assumption].assume;
  assert.notEqual(guess % n, solution[Math.floor(guess / n)]);
  assert.ok(steps.at(-1).blocked.includes(guess));
  await click('#practice');
  await press(guess, true);
  const fourth = 3 * n + solution[3];
  await press(fourth); // A draft × on an actual answer must not trigger a different hint.
  await press(32);
  const drafts = { [fourth]: 'x', 32: 'x', [guess]: 'o' };
  await checkPractice(page, true, drafts);
  await counts(3, 3);
  await fits(page);
  if (cdp) await capture(page, '15_85단계_연습모드.png');
  await click('#practice');
  await click('#candy');
  assert.match(await text('#remaining'), /2회/);
  assert.match(await text(primary), /1개/);
  assert.ok(await page.locator('#replayClue').isHidden());
  if (touch && !mobile) await capture(page, '10_85단계_사탕과힌트.png');
  await click('#close');
  assert.deepEqual(await savedGame(page), legacy);
  if (touch) {
    await click('#candy');
    await click(primary);
  } else {
    await page.locator('#candy').press('Enter');
    await page.locator(primary).press('Space');
  }
  const navigate = id => touch ? click(id) : page.locator(id).press('Enter');
  async function walk(replay) {
    await page.locator('#clueNav').waitFor();
    const saved = await savedGame(page);
    assert.equal(await marks(), original);
    await counts(3, 3);
    assert.ok(await page.locator('#clue').evaluate(el => el.getBoundingClientRect().top >=
      document.querySelector('#board').getBoundingClientRect().bottom));
    await press(fourth, true);
    if (!touch) await page.clock.fastForward(13000); // The old first hint expired after 12 seconds.
    await checkStep(page, steps, 0);
    await navigate('#clueNext');
    await checkStep(page, steps, 1);
    await navigate('#cluePrev');
    for (const i of steps.keys()) {
      if (i) await navigate('#clueNext');
      assert.equal(await marks(), original);
      await checkStep(page, steps, i);
      if (cdp && !replay) {
        if (i === assumption) await capture(page, '16_85단계_우사기가정.png');
        if (i === blocked) await capture(page, '17_85단계_막힌후보.png');
        if (i === steps.length - 1) await capture(page, '11_85단계_첫단서.png');
      }
      if (cdp && replay && i === reason) await capture(page, '19_85단계_다시본풀이근거.png');
      if (touch && i === reason && !replay) {
        await page.setViewportSize(mobile ? { width: 480, height: 320 } : { width: 844, height: 390 });
        await checkStep(page, steps, i);
        assert.ok(await page.locator('#clue').evaluate(el => el.getBoundingClientRect().left >=
          document.querySelector('#board').getBoundingClientRect().right));
        await page.setViewportSize(portrait);
      }
    }
    assert.deepEqual(await savedGame(page), saved);
    await navigate('#clueDone');
    assert.ok(await page.locator('nav').isVisible());
    assert.equal(await page.locator('main.explaining, #clue:visible, #clueNav:visible, #board button:disabled, ' +
      '#board :is(.clue-focus,.clue-blocked,.clue-reason,.clue-assume)').count(), 0);
    assert.deepEqual(await savedGame(page), saved);
    assert.equal(await marks(), saved.games[85].marks);
  }
  await walk(false);
  await check(4, 1, true, 0);
  await checkPractice(page, false, drafts);
  await press(0);
  await press(fourth, true);
  await counts(4, 3);
  await checkPractice(page, false, { 32: 'x', [guess]: 'o' });
  const changed = await savedGame(page);
  assert.equal(changed.games[85].marks[0], '.');
  await page.reload();
  await checkPractice(page, false, {});
  await check(4, 1, true, 0);
  await click('#candy');
  assert.ok(await page.locator('#treats #replayClue').isVisible());
  assert.match(await text(primary), /2개/);
  if (cdp) await capture(page, '18_85단계_무료다시보기.png');
  await navigate('#replayClue');
  await walk(true);
  assert.deepEqual(await savedGame(page), changed);
  await counts(4, 3);
  await click('#retry');
  await click(primary);
  assert.equal(await page.locator('#clue:visible, #board .dim').count(), 0);
  await check(4, 1, false, 0);
  await page.reload();
  await check(4, 1, false, 0);
  await findRows(85, 0, 4);
  const before = await marks();
  const second = await page.evaluate(m => window.UdokuHints.next(window.UDOKU_LEVELS[84].regions, m), before);
  assert.equal(before[second.index], '.');
  await click('#practice');
  await press(second.index, true);
  await checkPractice(page, true, { [second.index]: 'o' });
  await click('#candy');
  assert.match(await text('#remaining'), /1회/);
  assert.match(await text(primary), /2개/);
  await click(primary);
  const ears = page.locator('#board button').nth(second.index).locator('.ears');
  await ears.waitFor();
  assert.equal(await page.locator('#board .ears').count(), 1);
  assert.ok(await page.locator('#clueNav').isHidden());
  assert.ok(await page.locator('#practice').isHidden());
  assert.equal(await marks(), before);
  await check(2, 2, true, 0);
  if (mobile) assert.equal(await ears.evaluate(e => e.getAnimations({ subtree: true }).length), 0);
  if (touch && !mobile) {
    await page.waitForTimeout(700);
    await capture(page, '12_85단계_두번째힌트_귀.png', 'allow');
  }
  if (!touch) {
    await ears.waitFor({ state: 'detached' });
    assert.equal(await marks(), before);
  }
  await press(second.index, true);
  assert.equal((await marks())[second.index], 'o');
  await checkPractice(page, false, {});
  await click('#candy');
  assert.match(await text('#offer'), /모두 썼/);
  assert.equal(await page.locator(primary).count(), 0);
  await click('#replayClue');
  await page.locator('#clueNav').waitFor();
  await checkStep(page, steps, 0);
  assert.equal(await marks(), original);
  await click('#clueDone');
  await check(2, 2, true, 0);
  assert.equal((await marks())[second.index], 'o');
  for (let row = 4; row < n; row++) {
    const index = row * n + solution[row];
    if (index !== second.index) await press(index, true);
  }
  await page.locator('dialog[open]').waitFor();
  assert.doesNotMatch(await text('#message'), /별|왕관/);
  await check(2, 2, true, 0, 1);
  if (!touch) {
    // A free replay still counts as help on this retry, even after both purchases.
    await click('#close');
    await click('#retry');
    await check(2, 2, false, 0, 1);
    await click('#candy');
    assert.match(await text('#offer'), /별.*왕관/);
    await click('#replayClue');
    await click('#clueDone');
    await check(2, 2, true, 0, 1);
    await findRows(85);
    await page.locator('dialog[open]').waitFor();
    assert.doesNotMatch(await text('#message'), /별|왕관/);
    await check(2, 2, true, 0, 1);
    for (const [miss, medal] of [[true, 1], [false, 2], [true, 2]]) {
      await click('#close');
      await click('#retry');
      if (miss) await press((solution[0] + 1) % n, true);
      await findRows(85);
      await page.locator('dialog[open]').waitFor();
      assert.match(await text('#message'), medal === 1 ? /별/ : /왕관/);
      await check(2, 2, false, medal, 1);
      await click('#actions button:last-child');
      assert.equal(await text('#choices [aria-current]'), '85');
      assert.equal(await page.locator('#choices [aria-current] use').getAttribute('href'), medal === 1 ? '#star' : '#crown');
    }
    await click('#close');
    const completed = await savedGame(page);
    await click('#candy');
    await click('#replayClue');
    await click('#clueDone');
    assert.deepEqual(await savedGame(page), completed);
    await counts(n, 2);
  }
  assert.deepEqual(errors, []);
  await context.close();
  console.log(engine, touch ? 'touch + keyboard' : 'keyboard + mouse',
    '85 / practice / overwrite / drag / manual steps / reload + replay / retry / ears / limit / medals OK');
}

async function candyEconomy(browser, url) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    isMobile: true, reducedMotion: 'reduce', deviceScaleFactor: 2 });
  page.setDefaultTimeout(4500);
  const { data, press, findRows, click, text } = controls(page, true);
  const next = '#actions .primary';
  const load = async value => {
    await page.evaluate(value => localStorage.setItem('udoku.v1', JSON.stringify(value)), value);
    await page.reload();
  };
  await page.goto(url);
  assert.equal(await savedGame(page), null);
  assert.equal(await text('#candyCount'), '5');
  for (let id = 1; id <= 5; id++) {
    await findRows(id);
    await page.locator('dialog[open]').waitFor();
    const { candy, progress, streak, stages } = (await savedGame(page)).rewards;
    assert.deepEqual([candy, progress, streak], [5 + Number(id >= 3) + Number(id >= 5), id % 5, id % 3]);
    assert.deepEqual(stages[id], { used: 0, assisted: false, medal: 2 });
    if (id === 5) {
      assert.match(await text('#message'), /왕관.*\n사탕 \+1개 · 보유 사탕 7개/);
      await capture(page, '13_첫완료_왕관과사탕.png');
      const completed = await savedGame(page);
      await page.reload();
      assert.deepEqual(await savedGame(page), completed);
    }
    await click(next);
  }
  const { solution, n } = await data(6);
  await press((solution[0] + 1) % n, true);
  assert.equal((await savedGame(page)).rewards.streak, 0);
  await findRows(6);
  await click('#actions button:last-child');
  assert.equal(await page.locator('#choices use[href="#star"]').count(), 1);
  assert.equal(await page.locator('#choices use[href="#crown"]').count(), 5);
  await capture(page, '14_단계선택_별과왕관.png');

  // Both counters wrap even if one or both awards would exceed the cap.
  for (const candy of [8, 9, 10]) {
    await load({ stage: 1, games: {}, rewards: { candy, progress: 4, streak: 2, stages: {} } });
    await findRows(1);
    await page.locator('dialog[open]').waitFor();
    const r = (await savedGame(page)).rewards;
    assert.deepEqual([r.candy, r.progress, r.streak], [10, 0, 0]);
    assert.equal((await text('#message')).includes('사탕 +'), candy < 10);
    if (candy < 10) assert.ok((await text('#message')).includes('사탕 +' + (10 - candy) + '개'));
  }
  await load({ stage: 1, games: {}, rewards: { candy: 2, progress: 4, streak: 2, stages: {} } });
  await click('#candy');
  await click(next);
  await click('#clueDone');
  await click('#candy');
  assert.match(await text('#offer'), /2개.*1개 더/);
  assert.equal(await page.locator(next).count(), 0);
  await click('#replayClue');
  await click('#clueDone');
  await findRows(1);
  assert.deepEqual((await savedGame(page)).rewards, { candy: 3, progress: 0, streak: 0,
    stages: { 1: { used: 1, assisted: true, medal: 0, clue: '.'.repeat(25) } } });

  // 1.3.0 recorded the purchase but not the board. A second purchase must not invent it.
  const { layout } = (await savedGame(page)).games[1];
  const legacy = { stage: 1, games: { 1: { layout, marks: 'x'.padEnd(25, '.'), cleared: false } },
    rewards: { candy: 4, progress: 0, streak: 0, stages: { 1: { used: 1, assisted: true, medal: 0 } } } };
  await load(legacy);
  await click('#candy');
  assert.deepEqual(await savedGame(page), legacy);
  assert.ok(await page.locator('#replayClue').isHidden());
  assert.match(await text(next), /2개/);
  await click(next);
  await page.locator('#board .ears').waitFor();
  await page.reload();
  await click('#candy');
  assert.ok(await page.locator('#replayClue').isHidden());
  assert.deepEqual((await savedGame(page)).rewards, { candy: 2, progress: 0, streak: 0,
    stages: { 1: { used: 2, assisted: true, medal: 0 } } });
  await load({ stage: 1, games: {}, rewards: { candy: 0, progress: 0, streak: 0, stages: {} } });
  await click('#candy');
  assert.match(await text('#offer'), /1개 더/);
  assert.equal(await page.locator(next).count(), 0);
  await page.close();
  console.log('first clears 1–5 / immediate streak reset / star + crown / 8,9,10 cap / assisted double bonus / insufficient / 1.3.0 OK');
}

async function guardedPurchases(browser, url) {
  const context = await browser.newContext();
  const first = await context.newPage();
  const other = await context.newPage();
  const primary = '#actions button.primary';
  for (const page of [first, other]) {
    page.setDefaultTimeout(4500);
    await page.goto(url);
    await page.locator('#candy').click();
  }
  await first.locator(primary).evaluate(button => { button.click(); button.click(); });
  await first.locator('#clue').waitFor();
  const purchase = await savedGame(first);
  assert.deepEqual(purchase.rewards, { candy: 4, progress: 0, streak: 0,
    stages: { 1: { used: 1, assisted: true, medal: 0, clue: '.'.repeat(25) } } });
  await first.locator('#clueDone').click();
  await other.locator(primary).click();
  await other.locator('#heading').getByText('기록이 바뀌었어요').waitFor();
  assert.deepEqual(await savedGame(other), purchase);
  assert.equal(await other.locator('#clue:visible').count(), 0);
  await other.locator('#close').click();
  await other.locator('#candy').click();
  await first.evaluate(() => { window.UdokuHints.next = () => null; });
  await first.locator('#candy').click();
  await first.locator(primary).click();
  await first.getByText(/단서를 찾지 못/).waitFor();
  assert.deepEqual(await savedGame(first), purchase);
  await first.locator('#close').click();
  await first.locator('#board button').first().click();
  const newer = await savedGame(first);
  await other.locator(primary).click();
  await other.locator('#heading').getByText('기록이 바뀌었어요').waitFor();
  assert.deepEqual(await savedGame(other), newer);
  assert.equal(await boardMarks(other), newer.games[1].marks);

  // A generation change with a pending confirmation must discard the old action.
  await other.locator('#close').click();
  await other.locator('#candy').click();
  await other.evaluate(() => {
    localStorage.setItem('udoku.v1', JSON.stringify({ stage: 2, games: {} }));
    localStorage.setItem('udoku.nas.v1', JSON.stringify({ generation: 1 }));
    document.querySelector('#actions button.primary').click();
  });
  await other.getByText('2단계', { exact: true }).waitFor();
  assert.deepEqual(await savedGame(other), { stage: 2, games: {} });
  assert.equal(await other.locator('#candyCount').innerText(), '5');
  assert.equal(await other.locator('#clue:visible, #board .ears').count(), 0);
  await other.evaluate(() => { window.UdokuHints.explain = () => null; });
  await other.locator('#candy').click();
  await other.locator(primary).click();
  await other.getByText(/단서를 찾지 못/).waitFor();
  assert.deepEqual(await savedGame(other), { stage: 2, games: {} });
  await other.reload();
  await other.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'udoku.v1') throw new DOMException('Full', 'QuotaExceededError');
      return write.call(this, key, value);
    };
  });
  await other.locator('#candy').click();
  await other.locator(primary).click();
  await other.locator('#storage').waitFor();
  assert.deepEqual(await savedGame(other), { stage: 2, games: {} });
  assert.equal(await other.locator('#candyCount').innerText(), '5');
  assert.equal(await other.locator('#clue:visible, #board .ears, #actions button.primary').count(), 0);
  await other.reload();
  await other.locator('#candy').click();
  await other.locator(primary).click();
  await other.locator('#clue').waitFor();
  assert.equal((await savedGame(other)).rewards.candy, 4);
  await context.close();
  console.log('repeated confirm / stale purchase and board / changed owner / null hint / quota failure + reload OK');
}

async function sharedProgress(browser) {
  const context = await browser.newContext();
  const old = await context.newPage();
  const current = await context.newPage();
  await old.goto(file);
  await current.goto(file);
  const tile = (page, index) => page.locator('#board button').nth(index);
  const { n, solution } = await current.evaluate(() => window.UDOKU_LEVELS[0]);
  const other = (solution[0] + 1) % n;
  await tile(current, solution[0]).dblclick();
  await tile(old, other).click();
  assert.equal((await boardMarks(old))[solution[0]], 'o');
  for (let row = 1; row < n; row++) await tile(current, row * n + solution[row]).dblclick();
  const solved = await boardMarks(current);
  assert.equal(solved[other], 'x');
  await current.locator('#actions .primary').click();
  await tile(current, 0).click();
  const second = await boardMarks(current);

  // This tab has not seen the first-stage clear or the new mark on stage 2.
  await tile(old, (other + 1) % n).click();
  await old.reload();
  assert.equal(await boardMarks(old), solved);
  assert.equal(await old.locator('dialog[open] h2').innerText(), '1단계 성공!');
  await old.locator('#actions .primary').click();
  assert.equal(await boardMarks(old), second);
  await tile(old, 1).click();
  await tile(current, 2).click();
  await current.reload();
  assert.equal((await boardMarks(current)).slice(0, 3), 'xxx');
  await current.locator('#picker').click();
  assert.equal(await current.locator('#choices .cleared').count(), 1);
  await context.close();
  console.log('F1 shared file tabs: same board edits / completed attempt / other stage / reload OK');
}

async function storageUnavailable(browser) {
  const page = await browser.newPage();
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Blocked', 'SecurityError'); }
  }));
  await page.goto(file);
  assert.ok(await page.locator('#storage').isVisible());
  await page.locator('#board button').first().click();
  await page.locator('#picker').click();
  await page.locator('#choices button').nth(1).click();
  await page.locator('#picker').click();
  await page.locator('#choices button').first().click();
  assert.equal(await page.locator('#board button').first().getAttribute('data-mark'), 'x');
  await page.close();
  console.log('storage blocked: warning and in-memory progress OK');
}

module.exports = { fits, capture, boardMarks, file };

if (require.main === module) (async () => {
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' });
  try {
    console.log('Chrome', browser.version());
    await legacyProgress(browser);
    await exercise(browser, file, false);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    await exercise(browser, url, true);
    await expansionTest(browser, url);
    await collectionTest(browser, url, false);
    await collectionTest(browser, url, true);
    await hintTest(browser, file, false);
    await hintTest(browser, url, true);
    await candyEconomy(browser, url);
    await guardedPurchases(browser, url);
    if (process.env.UDOKU_WEBKIT === '1') {
      const mobile = await webkit.launch();
      try {
        console.log('WebKit', mobile.version());
        await collectionTest(mobile, url, true);
        await expansionTest(mobile, url);
        await hintTest(mobile, url, true);
      } finally {
        await mobile.close();
      }
    }
    await sharedProgress(browser);
    await storageUnavailable(browser);
  } finally {
    server.close();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

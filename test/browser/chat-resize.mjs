// Run against the UI dev server (API responses are stubbed):
// node test/browser/chat-resize.mjs <path-to-playwright/index.mjs> [http://127.0.0.1:5179]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])).href);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const project = { id: 'p', name: 'Resize test', path: '.', mainBranch: 'main', status: 'idle', phase: 'build', settings: { maxParallel: 4, maxEvalRounds: 3 }, archived: false };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/api/setup' ? { onboarded: true } : path === '/api/projects' ? [project] : path === '/api/projects/p' ? { project, tasks: [], counts: {}, acceptance: [], waiting: null, usage: {} } : [];
    return route.fulfill({ json: body });
  });
  await page.addInitScript(() => { localStorage.setItem('plexus.chat.pinned', 'false'); });
  await page.goto(process.argv[3] ?? 'http://127.0.0.1:5179');
  await page.locator('.net').waitFor();
  await page.evaluate(() => document.fonts.ready);
  const measure = () => page.evaluate(() => {
    const net = document.querySelector('.net');
    const main = document.querySelector('.main');
    const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.net-world')).transform);
    return { width: net.clientWidth, mainWidth: main.clientWidth, height: net.clientHeight, x: (net.clientWidth / 2 - m.e) / m.a, y: (net.clientHeight / 2 - m.f) / m.a, zoom: m.a };
  });
  const sameCenter = (before, after) => {
    assert.ok(Math.abs(before.x - after.x) < 1, 'horizontal graph center follows the viewport');
    assert.ok(Math.abs(before.y - after.y) < 1, 'vertical graph center follows the viewport');
    assert.equal(after.zoom, before.zoom, 'resize preserves zoom');
  };
  const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  // Give the initial project fit and font reflow two animation frames to settle.
  await settle();
  for (let cycle = 0; cycle < 2; cycle++) {
    const before = await measure();
    if (cycle === 0) {
      await page.locator('.edge-peek').hover();
      sameCenter(before, await measure()); // Hover overlays do not resize the viewport.
      await page.getByRole('button', { name: 'Keep chat open', exact: true }).click();
    } else {
      // One click on Show chat docks the chat; nothing else is needed.
      await page.getByRole('button', { name: 'Show chat', exact: true }).click();
      assert.equal(await page.getByRole('button', { name: 'Keep chat open', exact: true }).count(), 0);
    }
    await page.waitForFunction(() => document.querySelector('.net').clientWidth === 776);
    await settle();
    const pinned = await measure();
    assert.equal(pinned.width, before.width - 400);
    assert.equal(pinned.mainWidth, pinned.width);
    sameCenter(before, pinned);
    await page.getByRole('button', { name: 'Hide chat', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.net').clientWidth === 1176);
    await settle();
    const unpinned = await measure();
    assert.equal(unpinned.width, before.width);
    sameCenter(before, unpinned);
    // Repeat after manual zoom and pan to catch accidental refits on resize.
    const net = await page.locator('.net').boundingBox();
    await page.mouse.move(net.x + 100, net.y + 200);
    await page.mouse.wheel(0, 100);
    await settle();
    await page.mouse.down();
    await page.mouse.move(net.x + 140, net.y + 220);
    await page.mouse.up();
    await settle();
  }
  const before = await measure();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForFunction(() => document.querySelector('.net').clientWidth === 1016);
  await settle();
  sameCenter(before, await measure());
  assert.deepEqual(errors, []);
  console.log('PASS: first pin, unpin, repeated pin after pan/zoom, hover overlay, window resize; center and zoom preserved.');
} finally {
  await browser.close();
}

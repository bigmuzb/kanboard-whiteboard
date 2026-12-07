const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
if (!process.env.TEST_KANBOARD_URL || !process.env.TEST_KANBOARD_KEY) throw new Error('Disposable Kanboard URL and token required');
let browser, child, dir, base;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-browser-test-'));
  for (const name of ['server.js', 'auth.js', 'kanboard-login.js', 'api-guard.js', 'index.html', 'login.html', 'admin.html', 'app.js', 'style.css', 'logo.png', 'logo.svg', 'logo-light.svg', 'icon-192.png', 'icon-512.png', 'sw.js'])
    fs.copyFileSync(path.join(root, name), path.join(dir, name));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, PORT: String(port), KANBOARD_URL: process.env.TEST_KANBOARD_URL, KANBOARD_KEY: process.env.TEST_KANBOARD_KEY }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await wait(50);
  }
  assert.equal((await fetch(base + '/health')).status, 200);
  browser = await chromium.launch({ headless: true, ...(process.env.TEST_CHROMIUM_PATH ? { executablePath: process.env.TEST_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
});
after(async () => {
  if (browser) await browser.close();
  if (child) child.kill();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});
async function signIn(page, username, password, remember = false) {
  await page.goto(base + '/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  if (remember) await page.getByLabel('Remember me for 30 days').check();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(base + '/');
}
test('fresh browser signs in with native password, sees admin, logs out and logs back in', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(base + '/');
    await page.waitForURL(base + '/login');
    await signIn(page, 'admin', 'SyntheticAdminPass!42');
    await page.locator('#admin-link').waitFor({ state: 'visible' });
    await page.locator('#board').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('link', { name: 'Admin' }).isVisible(), true);
    // The signed-in name is a label, not a doorway to an empty "Who are you?" picker.
    await page.locator('#identity-chip').click();
    assert.equal(await page.locator('#identity-modal').isVisible(), false);
    assert.equal(await page.locator('#identity-chip').getAttribute('title'), 'Signed in as Admin');
    await page.getByRole('link', { name: 'Admin' }).click();
    await page.waitForURL(base + '/admin');
    assert.equal(await page.getByRole('heading', { name: 'Board Admin' }).isVisible(), true);
    await page.goto(base + '/');
    await page.getByRole('button', { name: 'Log out' }).click();
    await page.waitForURL(base + '/login');
    await signIn(page, 'admin', 'SyntheticAdminPass!42');
    await page.locator('#admin-link').waitFor({ state: 'visible' });
  } finally { await context.close(); }
});
test('incorrect password leaves a usable retry path without disclosing account state', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(base + '/login');
    await page.getByLabel('Username').fill('fixture-user');
    await page.getByLabel('Password').fill('wrong');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Try again' }).click();
    await signIn(page, 'fixture-user', 'SyntheticUserPass!42');
    assert.equal(new URL(page.url()).pathname, '/');
  } finally { await context.close(); }
});
test('normal account cannot see or visit admin; remembered cookie survives browser context reopen', async () => {
  const context = await browser.newContext();
  let state;
  try {
    const page = await context.newPage();
    await signIn(page, 'fixture-user', 'SyntheticUserPass!42', true);
    await page.waitForFunction(() => state.authUser?.role === 'user');
    assert.equal(await page.locator('#admin-link').isVisible(), false);
    await page.goto(base + '/admin');
    assert.equal(await page.getByRole('heading', { name: 'Board Admin' }).count(), 0);
    assert.equal(await page.locator('body').innerText(), '{"error":"Admin access required"}');
    state = await context.storageState();
    assert.ok(state.cookies.some(c => c.name === 'kw_session' && c.expires > Date.now() / 1000));
  } finally { await context.close(); }
  const reopened = await browser.newContext({ storageState: state });
  try {
    const page = await reopened.newPage();
    await page.goto(base + '/');
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(await page.getByRole('button', { name: 'Log out' }).isVisible(), true);
  } finally { await reopened.close(); }
});

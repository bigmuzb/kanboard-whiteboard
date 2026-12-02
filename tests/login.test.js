const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const kanboardUrl = process.env.TEST_KANBOARD_URL;
if (!kanboardUrl) throw new Error('TEST_KANBOARD_URL must point to a disposable real Kanboard instance seeded with fixture users');
let dir, child, base;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(url, options = {}) {
  return fetch(base + url, { redirect: 'manual', ...options });
}
async function login(username, password, { remember = false, extra = {}, origin = base } = {}) {
  const body = new URLSearchParams({ username, password, ...(remember ? { remember: 'on' } : {}), ...extra });
  return request('/auth/password', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin }, body });
}
function cookie(response) { return response.headers.get('set-cookie')?.split(';')[0]; }
function db() { return new Database(path.join(dir, 'data/board.db')); }
async function waitUntilReady() {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('server exited');
    try { if ((await request('/health')).ok) return; } catch {}
    await sleep(50);
  }
  throw new Error('server not ready');
}
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-login-test-'));
  for (const file of ['server.js', 'auth.js', 'kanboard-login.js', 'api-guard.js', 'login.html', 'index.html', 'app.js', 'admin.html', 'style.css', 'sw.js', 'logo.png']) fs.copyFileSync(file === 'auth.js' && process.env.TEST_AUTH_SOURCE ? process.env.TEST_AUTH_SOURCE : path.join(root, file), path.join(dir, file));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, PORT: String(port), KANBOARD_URL: kanboardUrl, KANBOARD_KEY: process.env.TEST_KANBOARD_KEY || 'fixture-only', DEMO_MODE: 'false' }, stdio: 'ignore' });
  await waitUntilReady();
});
after(() => {
  if (child) child.kill();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('fresh login displays password form with conventional autocomplete', async () => {
  const page = await request('/login');
  const html = await page.text();
  assert.match(html, /<form[^>]+method="post"[^>]+action="\/auth\/password"/i);
  assert.match(html, /autocomplete="username"/);
  assert.match(html, /autocomplete="current-password"/);
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY[^\n]*kanboard-login\.js[^\n]*api-guard\.js/);
});
test('native account passwords work, incorrect and disabled credentials fail', async () => {
  const good = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(good.status, 302);
  assert.equal((await request('/auth/me', { headers: { Cookie: cookie(good) } })).status, 200);
  assert.equal((await login('fixture-user', 'wrong')).status, 401);
  assert.equal((await login('fixture-disabled', 'SyntheticDisabledPass!42')).status, 401);
});
test('existing local mapping and project restrictions survive login', async () => {
  const store = db();
  store.prepare('INSERT INTO users (kanboard_user_id, name, role, allowed_projects) VALUES (?, ?, ?, ?) ON CONFLICT(kanboard_user_id) DO UPDATE SET name=excluded.name, allowed_projects=excluded.allowed_projects').run(2, 'Preserved Name', 'user', '[8]');
  store.close();
  const response = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(response.status, 302);
  const me = await (await request('/auth/me', { headers: { Cookie: cookie(response) } })).json();
  assert.equal(me.name, 'Preserved Name');
  assert.deepEqual(me.allowed_projects, [8]);
  assert.equal(me.role, 'user');
});
test('a locally marked admin without native Kanboard admin role cannot use admin', async () => {
  const store = db();
  store.prepare('INSERT INTO users (kanboard_user_id, name, role, allowed_projects) VALUES (2, ?, ?, ?) ON CONFLICT(kanboard_user_id) DO UPDATE SET role=excluded.role').run('Mapped User', 'admin', '[8]');
  store.close();
  const response = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(response.status, 302);
  const me = await (await request('/auth/me', { headers: { Cookie: cookie(response) } })).json();
  assert.equal(me.role, 'user');
  assert.equal((await request('/admin', { headers: { Cookie: cookie(response) } })).status, 403);
  const restore = db();
  restore.prepare('UPDATE users SET role = ? WHERE kanboard_user_id = ?').run('user', 2);
  restore.close();
});
test('shared application API cannot expose projects or unrelated procedures to a signed-in user', async () => {
  const response = await login('fixture-user', 'SyntheticUserPass!42');
  const headers = { Cookie: cookie(response), Origin: base, 'Content-Type': 'application/json' };
  const rpc = (method, params = {}) => request('/api', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) });
  assert.deepEqual((await (await rpc('getAllProjects')).json()).result, []);
  assert.equal((await rpc('removeUser', { user_id: 1 })).status, 403);
  assert.equal((await rpc('getBoard', { project_id: 1 })).status, 403);
  assert.equal((await rpc('removeTask', { task_id: 9999 })).status, 403);
  const admin = await login('admin', 'SyntheticAdminPass!42');
  assert.equal((await request('/api', { method: 'POST', headers: { Cookie: cookie(admin), Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'createTask', params: { project_id: 1, title: 'Must not create', creator_id: 2 }, id: 1 }) })).status, 403);
  assert.equal((await request('/api', { method: 'POST', headers: { Cookie: cookie(response), Origin: 'https://attacker.invalid', 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'getAllProjects', id: 1 }) })).status, 403);
});
test('admin navigation is visible only to admin and route independently denies user', async () => {
  const admin = await login('admin', 'SyntheticAdminPass!42');
  const user = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(admin.status, 302);
  const adminPage = await (await request('/', { headers: { Cookie: cookie(admin) } })).text();
  assert.match(adminPage, /id="admin-link"/);
  const adminMe = await (await request('/auth/me', { headers: { Cookie: cookie(admin) } })).json();
  assert.equal(adminMe.role, 'admin');
  const userMe = await (await request('/auth/me', { headers: { Cookie: cookie(user) } })).json();
  assert.equal(userMe.role, 'user');
  assert.equal((await request('/admin', { headers: { Cookie: cookie(user) } })).status, 403);
  assert.equal((await request('/admin', { headers: { Cookie: cookie(admin) } })).status, 200);
});
test('remembered cookie and database expiry align; ordinary cookie is session-only', async () => {
  const remembered = await login('fixture-user', 'SyntheticUserPass!42', { remember: true });
  assert.equal(remembered.status, 302);
  assert.match(remembered.headers.get('set-cookie'), /Max-Age=2592000/);
  assert.match(remembered.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  const normal = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(normal.status, 302);
  assert.doesNotMatch(normal.headers.get('set-cookie'), /Max-Age=/);
  const store = db();
  const row = store.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(cookie(remembered).split('=')[1]);
  assert.ok(Date.parse(row.expires_at) - Date.now() > 29 * 86400000);
  const normalRow = store.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(cookie(normal).split('=')[1]);
  assert.ok(Date.parse(normalRow.expires_at) - Date.now() > 23 * 3600000);
  assert.ok(Date.parse(normalRow.expires_at) - Date.now() < 25 * 3600000);
  store.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run('2000-01-01T00:00:00.000Z', cookie(remembered).split('=')[1]);
  store.close();
  assert.equal((await request('/auth/me', { headers: { Cookie: cookie(remembered) } })).status, 401);
});
test('HTTPS termination sets Secure on session and logout cookies', async () => {
  const body = new URLSearchParams({ username: 'fixture-user', password: 'SyntheticUserPass!42', remember: 'on' });
  const signedIn = await request('/auth/password', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base.replace('http:', 'https:'), 'X-Forwarded-Proto': 'https' }, body });
  assert.equal(signedIn.status, 302);
  assert.match(signedIn.headers.get('set-cookie'), /; Secure/);
  const signedOut = await request('/auth/logout', { method: 'POST', headers: { Cookie: cookie(signedIn), Origin: base.replace('http:', 'https:'), 'X-Forwarded-Proto': 'https' } });
  assert.equal(signedOut.status, 302);
  assert.match(signedOut.headers.get('set-cookie'), /; Secure/);
});
test('ISO-formatted sessions and magic links expired earlier today cannot authenticate', async () => {
  const signedIn = await login('fixture-user', 'SyntheticUserPass!42');
  const expired = new Date(Date.now() - 60_000).toISOString();
  const store = db();
  store.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(expired, cookie(signedIn).split('=')[1]);
  store.close();
  assert.equal((await request('/auth/me', { headers: { Cookie: cookie(signedIn) } })).status, 401);
  const auth = require(path.join(dir, 'auth.js'));
  auth.init();
  const link = auth.createMagicLink(1, 'expired-fixture', 1);
  const store2 = db();
  store2.prepare('UPDATE magic_links SET expires_at = ? WHERE token = ?').run(expired, link.token);
  store2.close();
  assert.equal((await request(`/auth/login?token=${link.token}`)).status, 401);
});
test('logout revokes session and password relogin works', async () => {
  const first = await login('fixture-user', 'SyntheticUserPass!42');
  const firstCookie = cookie(first);
  assert.equal((await request('/auth/logout', { method: 'POST', headers: { Cookie: firstCookie, Origin: 'https://attacker.invalid' } })).status, 403);
  assert.equal((await request('/auth/me', { headers: { Cookie: firstCookie } })).status, 200);
  assert.equal((await request('/auth/logout', { method: 'POST', headers: { Cookie: firstCookie, Origin: base } })).status, 302);
  assert.equal((await request('/auth/me', { headers: { Cookie: firstCookie } })).status, 401);
  assert.equal((await login('fixture-user', 'SyntheticUserPass!42')).status, 302);
});
test('hostile, empty, oversized, forged privilege and cross-origin submissions fail safely', async () => {
  assert.equal((await login('', '')).status, 400);
  assert.equal((await login('fixture-user', 'SyntheticUserPass!42', { origin: 'https://attacker.invalid' })).status, 403);
  assert.equal((await login('fixture-user', 'SyntheticUserPass!42', { extra: { role: 'admin', kanboard_user_id: '1' } })).status, 400);
  assert.equal((await login('fixture-user', 'a'.repeat(10000))).status, 413);
  assert.equal((await login('fixture-user', '<script>')).status, 401);
});
test('repeated failed submissions are throttled without blocking other accounts', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await login('nonexistent-fixture', 'wrong')).status, 401);
  assert.equal((await login('nonexistent-fixture', 'wrong')).status, 429);
  assert.equal((await login('fixture-user', 'SyntheticUserPass!42')).status, 302);
});
test('existing magic link remains usable and is consumed once', async () => {
  const auth = require(path.join(dir, 'auth.js'));
  auth.init();
  const link = auth.createMagicLink(1, 'fixture', 1);
  const first = await request(`/auth/login?token=${link.token}`);
  assert.equal(first.status, 302);
  assert.equal((await request('/auth/me', { headers: { Cookie: cookie(first) } })).status, 200);
  assert.equal((await request(`/auth/login?token=${link.token}`)).status, 401);
});
test('Kanboard disablement revokes an already signed-in whiteboard session', async () => {
  const key = process.env.TEST_KANBOARD_KEY;
  assert.ok(key, 'isolated Kanboard application token required');
  const rpc = async (method) => {
    const response = await fetch(kanboardUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`jsonrpc:${key}`).toString('base64')}` }, body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params: { user_id: 2 } }) });
    const data = await response.json();
    assert.equal(data.result, true, method);
  };
  const signedIn = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(signedIn.status, 302);
  try {
    await rpc('disableUser');
    assert.equal((await request('/auth/me', { headers: { Cookie: cookie(signedIn) } })).status, 401);
  } finally {
    await rpc('enableUser');
  }
  assert.equal((await request('/auth/me', { headers: { Cookie: cookie(signedIn) } })).status, 401);
});
test('Kanboard outage fails closed for login and existing sessions', async () => {
  const good = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(good.status, 302);
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const offlineBase = `http://127.0.0.1:${port}`;
  const offline = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, PORT: String(port), KANBOARD_URL: 'http://127.0.0.1:1/jsonrpc.php', KANBOARD_KEY: process.env.TEST_KANBOARD_KEY }, stdio: 'ignore' });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(offlineBase + '/health')).ok) { ready = true; break; } } catch {}
      await sleep(50);
    }
    assert.ok(ready);
    const body = new URLSearchParams({ username: 'fixture-user', password: 'SyntheticUserPass!42' });
    const response = await fetch(offlineBase + '/auth/password', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: offlineBase }, body });
    assert.equal(response.status, 503);
    assert.equal((await fetch(offlineBase + '/auth/me', { headers: { Cookie: cookie(good) } })).status, 503);
  } finally { offline.kill(); }
});
test('magic link cannot revive a disabled Kanboard account', async () => {
  const auth = require(path.join(dir, 'auth.js'));
  auth.init();
  const store = db();
  store.prepare('INSERT INTO users (kanboard_user_id, name, role, allowed_projects) VALUES (3, ?, ?, ?)').run('Disabled Fixture', 'user', '[]');
  store.close();
  const user = auth.getUserByKanboardId(3);
  const link = auth.createMagicLink(user.id, 'disabled-fixture', 1);
  assert.equal((await request(`/auth/login?token=${link.token}`)).status, 401);
});

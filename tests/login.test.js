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
  for (const file of ['server.js', 'auth.js', 'kanboard-login.js', 'api-guard.js', 'login.html', 'index.html', 'app.js', 'admin.html', 'style.css', 'sw.js', 'logo.png', 'logo.svg', 'logo-light.svg', 'icon-192.png']) fs.copyFileSync(file === 'auth.js' && process.env.TEST_AUTH_SOURCE ? process.env.TEST_AUTH_SOURCE : path.join(root, file), path.join(dir, file));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  // Synthetic private files that a deployment directory may contain.
  fs.writeFileSync(path.join(dir, '.env'), 'FIXTURE_ONLY=synthetic\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture-only"}\n');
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
test('an unparseable request target returns 400 and the server keeps running', async () => {
  for (const target of ['//', '///', '//:x']) {
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect(Number(new URL(base).port), '127.0.0.1');
      let data = '';
      socket.on('data', chunk => { data += chunk; });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
    assert.match(reply, /^HTTP\/1\.1 400 /, `target ${target}`);
  }
  await sleep(100);
  assert.equal(child.exitCode, null);
  assert.equal((await request('/health')).status, 200);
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
    assert.equal((await fetch(offlineBase + '/allowed-projects', { headers: { Cookie: cookie(good) } })).status, 503);
    // Admission accounting is independent of the backend: six concurrent
    // attempts admit exactly five, and unverifiable attempts keep their slot.
    const attempt = () => fetch(offlineBase + '/auth/password', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: offlineBase }, body: new URLSearchParams({ username: 'offline-nonexistent-fixture', password: 'invalid-synthetic-password' }) }).then(r => r.status);
    const statuses = (await Promise.all(Array.from({ length: 6 }, attempt))).sort();
    assert.deepEqual(statuses, [429, 503, 503, 503, 503, 503]);
    assert.equal(await attempt(), 429);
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
// ===== Review regressions (2026-12-05 owner review) =====
const PRIVATE_PATHS = ['/data/board.db', '/data/board.db-wal', '/server.js', '/auth.js', '/api-guard.js', '/kanboard-login.js', '/.env', '/package.json', '/node_modules/better-sqlite3/package.json', '/login.html', '/admin.html'];
async function appRpc(method, params = {}) {
  const key = process.env.TEST_KANBOARD_KEY;
  assert.ok(key, 'isolated Kanboard application token required');
  const response = await fetch(kanboardUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`jsonrpc:${key}`).toString('base64')}` }, body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) });
  const data = await response.json();
  assert.equal(response.status, 200, method);
  assert.ok(!data.error, `${method}: ${JSON.stringify(data.error)}`);
  return data.result;
}
function boardRpc(session, method, params = {}) {
  return request('/api', { method: 'POST', headers: { Cookie: session, Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) });
}
function setAllowedProjects(kanboardUserId, projects) {
  const store = db();
  store.prepare('UPDATE users SET allowed_projects = ? WHERE kanboard_user_id = ?').run(JSON.stringify(projects), kanboardUserId);
  store.close();
}
test('private server files are never served; public assets and pages remain available', async () => {
  const user = await login('fixture-user', 'SyntheticUserPass!42');
  assert.equal(user.status, 302);
  for (const target of PRIVATE_PATHS) {
    const anonymous = await request(target);
    assert.ok([401, 404].includes(anonymous.status), `${target} anonymous ${anonymous.status}`);
    assert.doesNotMatch(await anonymous.text(), /^SQLite format 3/);
    const signedIn = await request(target, { headers: { Cookie: cookie(user) } });
    // /admin.html falls under the existing /admin guard (403 for non-admins); everything else is 404.
    assert.ok([403, 404].includes(signedIn.status), `${target} signed-in ${signedIn.status}`);
    assert.doesNotMatch(await signedIn.text(), /^SQLite format 3|FIXTURE_ONLY|fixture-only|require\(/);
  }
  for (const [target, type] of [['/style.css', /^text\/css/], ['/app.js', /^text\/javascript/], ['/sw.js', /^text\/javascript/], ['/icon-192.png', /^image\/png/], ['/logo.png', /^image\/png/], ['/logo.svg', /^image\/svg/], ['/logo-light.svg', /^image\/svg/], ['/manifest.json', /^application\/json/], ['/config.js', /^text\/javascript/], ['/login', /^text\/html/]]) {
    const response = await request(target);
    assert.equal(response.status, 200, target);
    assert.match(response.headers.get('content-type'), type, target);
  }
  assert.equal((await request('/')).status, 302);
  const board = await request('/', { headers: { Cookie: cookie(user) } });
  assert.equal(board.status, 200);
  assert.match(await board.text(), /id="admin-link"/);
  const admin = await login('admin', 'SyntheticAdminPass!42');
  assert.equal((await request('/admin', { headers: { Cookie: cookie(admin) } })).status, 200);
});
test('current native membership and role gate an existing session while the stored allowlist is preserved', async () => {
  const project = await appRpc('createProject', { name: 'Synthetic membership review' });
  assert.ok(Number.isInteger(project));
  try {
    assert.equal(await appRpc('addProjectUser', { project_id: project, user_id: 2, role: 'project-viewer' }), true);
    setAllowedProjects(2, [project, 8]);
    const signedIn = await login('fixture-user', 'SyntheticUserPass!42');
    assert.equal(signedIn.status, 302);
    const session = cookie(signedIn);
    const me = await (await request('/auth/me', { headers: { Cookie: session } })).json();
    assert.deepEqual(me.allowed_projects, [project, 8], 'stored allowlist preserved');
    assert.deepEqual(me.effective_projects, [project], 'effective list intersects native membership');
    assert.deepEqual(await (await request('/allowed-projects', { headers: { Cookie: session } })).json(), { projectIds: [project] });
    assert.deepEqual((await (await boardRpc(session, 'getAllProjects')).json()).result.map(p => Number(p.id)), [project]);
    // Viewer: reads allowed, writes denied.
    assert.equal((await boardRpc(session, 'getBoard', { project_id: project })).status, 200);
    assert.equal((await boardRpc(session, 'getProjectUsers', { project_id: project })).status, 200);
    assert.equal((await boardRpc(session, 'createTask', { project_id: project, title: 'Viewer must not create' })).status, 403);
    // Member: normal writes on own tasks and comments.
    assert.equal(await appRpc('changeProjectUserRole', { project_id: project, user_id: 2, role: 'project-member' }), true);
    const created = await (await boardRpc(session, 'createTask', { project_id: project, title: 'Synthetic member task' })).json();
    assert.ok(Number.isInteger(created.result) && created.result > 0, JSON.stringify(created));
    const taskId = created.result;
    assert.equal((await boardRpc(session, 'updateTask', { id: taskId, title: 'Synthetic member task edited' })).status, 200);
    assert.equal((await boardRpc(session, 'createComment', { task_id: taskId, content: 'synthetic comment' })).status, 200);
    assert.equal((await boardRpc(session, 'getAllComments', { task_id: taskId })).status, 200);
    // Demoted back to viewer: existing task becomes read-only for this session.
    assert.equal(await appRpc('changeProjectUserRole', { project_id: project, user_id: 2, role: 'project-viewer' }), true);
    assert.equal((await boardRpc(session, 'updateTask', { id: taskId, title: 'Viewer edit' })).status, 403);
    assert.equal((await boardRpc(session, 'removeTask', { task_id: taskId })).status, 403);
    assert.equal((await boardRpc(session, 'getAllComments', { task_id: taskId })).status, 200);
    assert.equal(await appRpc('changeProjectUserRole', { project_id: project, user_id: 2, role: 'project-member' }), true);
    assert.equal((await boardRpc(session, 'removeTask', { task_id: taskId })).status, 200);
    // Membership removed natively: the same session loses the project immediately.
    assert.equal(await appRpc('removeProjectUser', { project_id: project, user_id: 2 }), true);
    assert.equal((await boardRpc(session, 'getBoard', { project_id: project })).status, 403);
    assert.deepEqual(await (await request('/allowed-projects', { headers: { Cookie: session } })).json(), { projectIds: [] });
    const after = await (await request('/auth/me', { headers: { Cookie: session } })).json();
    assert.deepEqual(after.allowed_projects, [project, 8]);
    assert.deepEqual(after.effective_projects, []);
    // Native member again, but the operator's local restriction still applies.
    assert.equal(await appRpc('addProjectUser', { project_id: project, user_id: 2, role: 'project-member' }), true);
    setAllowedProjects(2, [8]);
    assert.equal((await boardRpc(session, 'getBoard', { project_id: project })).status, 403);
    assert.equal((await boardRpc(session, 'createTask', { project_id: project, title: 'Locally restricted' })).status, 403);
  } finally {
    setAllowedProjects(2, [8]);
    await appRpc('removeProject', { project_id: project });
  }
});
test('native administrator demotion removes admin and project bypass for an existing session', async () => {
  const project = await appRpc('createProject', { name: 'Synthetic admin review' });
  assert.ok(Number.isInteger(project));
  try {
    setAllowedProjects(1, [project]);
    const admin = await login('admin', 'SyntheticAdminPass!42');
    assert.equal(admin.status, 302);
    const session = cookie(admin);
    assert.equal((await request('/admin', { headers: { Cookie: session } })).status, 200);
    assert.equal((await boardRpc(session, 'getBoard', { project_id: project })).status, 200, 'native administrator opens an allowlisted project without explicit membership');
    assert.equal(await appRpc('updateUser', { id: 1, role: 'app-user' }), true);
    try {
      assert.equal((await request('/admin', { headers: { Cookie: session } })).status, 403);
      assert.equal((await (await request('/auth/me', { headers: { Cookie: session } })).json()).role, 'user');
      assert.equal((await boardRpc(session, 'getBoard', { project_id: project })).status, 403);
      assert.deepEqual(await (await request('/allowed-projects', { headers: { Cookie: session } })).json(), { projectIds: [] });
    } finally {
      assert.equal(await appRpc('updateUser', { id: 1, role: 'app-admin' }), true);
    }
    assert.equal((await request('/admin', { headers: { Cookie: session } })).status, 200);
  } finally {
    setAllowedProjects(1, [1]);
    await appRpc('removeProject', { project_id: project });
  }
});
test('concurrent invalid submissions never lose a failure increment', async () => {
  const attempt = () => login('concurrent-nonexistent-fixture', 'invalid-synthetic-password').then(r => r.status);
  const statuses = await Promise.all(Array.from({ length: 6 }, attempt));
  // 401 = verified invalid, 429 = throttled, 503 = backend could not verify (fail closed).
  assert.ok(statuses.every(status => [401, 429, 503].includes(status)), JSON.stringify(statuses));
  assert.equal(await attempt(), 429);
  assert.equal((await login('fixture-user', 'SyntheticUserPass!42')).status, 302, 'other accounts unaffected');
});
test('one magic link yields exactly one session under concurrent use', async () => {
  const auth = require(path.join(dir, 'auth.js'));
  auth.init();
  const link = auth.createMagicLink(1, 'concurrency-fixture', 1);
  const responses = await Promise.all(Array.from({ length: 8 }, () => request(`/auth/login?token=${link.token}`)));
  const successes = responses.filter(r => r.status === 302);
  assert.equal(successes.length, 1, JSON.stringify(responses.map(r => r.status)));
  assert.ok(responses.filter(r => r.status === 401).length === 7);
  assert.equal((await request('/auth/me', { headers: { Cookie: cookie(successes[0]) } })).status, 200);
  assert.equal(auth.validateMagicLink(link.token), null);
  assert.equal((await request(`/auth/login?token=${link.token}`)).status, 401);
});

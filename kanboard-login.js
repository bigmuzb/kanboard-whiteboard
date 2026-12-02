// Authenticate against Kanboard's documented User API, never its application token.
const auth = require('./auth');

async function userRpc(username, password, method) {
  const response = await fetch(process.env.KANBOARD_URL || 'http://kanboard:80/jsonrpc.php', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method, id: 1 }),
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error('Kanboard unavailable');
  const data = await response.json();
  if (data.error?.code === 401 || data.error?.code === 403) return null;
  if (data.error || !Object.hasOwn(data, 'result')) throw new Error('Kanboard API error');
  return data.result;
}

async function authenticate(username, password) {
  const user = await userRpc(username, password, 'getMe');
  if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id) < 1 || user.username !== username ||
      !['app-admin', 'app-manager', 'app-user'].includes(user.role) ||
      user.is_active === 0 || user.is_active === '0' || user.is_active === false) return null;
  // Kanboard's User API enforces the account's native permissions here.
  const projects = await userRpc(username, password, 'getMyProjects');
  if (!Array.isArray(projects)) throw new Error('Kanboard projects unavailable');
  const ids = projects.map(project => Number(project.id));
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('Invalid Kanboard projects');
  const local = auth.resolvePasswordUser({ ...user, id: Number(user.id) }, ids);
  return local && { ...local, nativeRole: user.role };
}

async function lookupUser(id) {
  const key = process.env.KANBOARD_KEY;
  if (!key) throw new Error('Kanboard API token not configured');
  const response = await fetch(process.env.KANBOARD_URL || 'http://kanboard:80/jsonrpc.php', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${process.env.KANBOARD_USER || 'jsonrpc'}:${key}`).toString('base64')}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'getUser', id: 1, params: { user_id: id } }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Kanboard unavailable');
  const data = await response.json();
  if (data.error || !Object.hasOwn(data, 'result')) throw new Error('Kanboard API error');
  const user = data.result;
  if (!user || Number(user.id) !== id || user.is_active === 0 || user.is_active === '0' || user.is_active === false) return null;
  return user;
}
module.exports = { authenticate, lookupUser };

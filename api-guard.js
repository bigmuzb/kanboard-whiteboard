// Narrow the application-token proxy to the board's actual operations.
// The Kanboard application token bypasses native permissions, so these checks
// cannot be delegated to Kanboard's application API. Every project operation
// must pass both the operator's stored local allowlist and the account's
// current native project role, looked up at request time.
const METHODS = new Set(['getAllProjects', 'getProjectUsers', 'getBoard', 'getAllComments',
  'moveTaskPosition', 'createTask', 'updateTask', 'removeTask', 'createComment']);
const PARAMS = {
  getAllProjects: [], getProjectUsers: ['project_id'], getBoard: ['project_id'],
  getAllComments: ['task_id'],
  moveTaskPosition: ['project_id', 'task_id', 'column_id', 'position', 'swimlane_id'],
  createTask: ['title', 'project_id', 'column_id', 'owner_id', 'date_due'],
  updateTask: ['id', 'title', 'owner_id', 'date_due', 'priority', 'description'],
  removeTask: ['task_id'], createComment: ['task_id', 'content', 'user_id'],
};
// Mirrors Kanboard v1.2.52 app/ServiceProvider/AuthenticationProvider.php (API
// project ACL): unlisted procedures default to project-viewer; createTask,
// updateTask, removeTask, moveTaskPosition and createComment need project-member.
const ROLE_LEVEL = { 'project-viewer': 1, 'project-member': 2, 'project-manager': 3 };
const READ_METHODS = new Set(['getProjectUsers', 'getBoard', 'getAllComments']);
function requiredLevel(method) { return READ_METHODS.has(method) ? ROLE_LEVEL['project-viewer'] : ROLE_LEVEL['project-member']; }

function localAllowlist(session) {
  let allowed;
  try { allowed = JSON.parse(session.allowed_projects); } catch { return null; }
  if (!Array.isArray(allowed)) return null;
  return allowed.map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
}

// Current native project role, or null when the account is not a member.
// Kanboard's own web UI grants administrators every project (UserHelper::
// hasProjectAccess), so an active app-admin is treated as project-manager on
// projects the operator's local allowlist already grants.
async function nativeProjectRole(session, projectId, appRpc) {
  if (session.native_role === 'app-admin') return 'project-manager';
  const role = await appRpc('getProjectUserRole', { project_id: Number(projectId), user_id: Number(session.kanboard_user_id) });
  return typeof role === 'string' && ROLE_LEVEL[role] ? role : null;
}

// Stored allowlist intersected with the account's current native membership.
// Throws when Kanboard cannot answer so callers fail closed.
async function effectiveProjects(session, appRpc) {
  const allowed = localAllowlist(session);
  if (!allowed) return [];
  const roles = await Promise.all(allowed.map(id => nativeProjectRole(session, id, appRpc)));
  return allowed.filter((id, index) => roles[index] !== null);
}

async function permits(session, projectId, method, appRpc) {
  const allowed = localAllowlist(session);
  const id = Number(projectId);
  if (!allowed || !Number.isSafeInteger(id) || id < 1 || !allowed.includes(id)) return false;
  const role = await nativeProjectRole(session, id, appRpc);
  return role !== null && ROLE_LEVEL[role] >= requiredLevel(method);
}

async function authorize(payload, session, appRpc) {
  if (!payload || Array.isArray(payload) || payload.jsonrpc !== '2.0' ||
      !METHODS.has(payload.method) || !payload.params || Array.isArray(payload.params) ||
      typeof payload.params !== 'object') return null;
  if (Object.keys(payload.params).some(key => !PARAMS[payload.method].includes(key))) return null;
  if (!localAllowlist(session)) return null;
  const params = { ...payload.params };
  if (payload.method === 'getAllProjects') return { ...payload, params };
  if (['getProjectUsers', 'getBoard', 'createTask', 'moveTaskPosition'].includes(payload.method) &&
      !(await permits(session, params.project_id, payload.method, appRpc))) return null;
  if (['getAllComments', 'moveTaskPosition', 'updateTask', 'removeTask', 'createComment'].includes(payload.method)) {
    const id = payload.method === 'updateTask' ? params.id : params.task_id;
    if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) return null;
    const task = await appRpc('getTask', { task_id: Number(id) });
    if (!task || (payload.method === 'moveTaskPosition' && Number(params.project_id) !== Number(task.project_id))) return null;
    if (!(await permits(session, task.project_id, payload.method, appRpc))) return null;
  }
  if (payload.method === 'createComment') params.user_id = session.kanboard_user_id;
  return { ...payload, params };
}

async function filterResult(method, response, session, appRpc) {
  if (method === 'getAllProjects' && Array.isArray(response.result)) {
    const effective = await effectiveProjects(session, appRpc);
    response.result = response.result.filter(project => effective.includes(Number(project.id)));
  }
  return response;
}
module.exports = { authorize, filterResult, effectiveProjects };

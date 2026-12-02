// Narrow the application-token proxy to the board's actual operations.
// The Kanboard application token bypasses native permissions, so these checks
// cannot be delegated to Kanboard's application API.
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

async function authorize(payload, session, appRpc) {
  if (!payload || Array.isArray(payload) || payload.jsonrpc !== '2.0' ||
      !METHODS.has(payload.method) || !payload.params || Array.isArray(payload.params) ||
      typeof payload.params !== 'object') return null;
  if (Object.keys(payload.params).some(key => !PARAMS[payload.method].includes(key))) return null;
  const allowed = JSON.parse(session.allowed_projects);
  if (!Array.isArray(allowed)) return null;
  const hasProject = id => Number.isSafeInteger(Number(id)) && Number(id) > 0 && allowed.includes(Number(id));
  const params = { ...payload.params };
  if (payload.method === 'getAllProjects') return { ...payload, params };
  if (['getProjectUsers', 'getBoard', 'createTask', 'moveTaskPosition'].includes(payload.method) && !hasProject(params.project_id)) return null;
  if (['getAllComments', 'moveTaskPosition', 'updateTask', 'removeTask', 'createComment'].includes(payload.method)) {
    const id = payload.method === 'updateTask' ? params.id : params.task_id;
    if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) return null;
    const task = await appRpc('getTask', { task_id: Number(id) });
    if (!task || !hasProject(task.project_id) ||
        (payload.method === 'moveTaskPosition' && Number(params.project_id) !== Number(task.project_id))) return null;
  }
  if (payload.method === 'createComment') params.user_id = session.kanboard_user_id;
  return { ...payload, params };
}

function filterResult(method, response, session) {
  if (method === 'getAllProjects' && Array.isArray(response.result)) {
    const allowed = JSON.parse(session.allowed_projects);
    response.result = response.result.filter(project => allowed.includes(Number(project.id)));
  }
  return response;
}
module.exports = { authorize, filterResult };

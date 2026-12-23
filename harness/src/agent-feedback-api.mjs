const route = /^\/api\/dsh\/feedback(?:\/([a-f0-9]{32})(?:\/(evidence|send|retry))?)?$/;
const fail = (status, message) => { throw Object.assign(Error(message), {status}); };

async function withStatus(worker, summary) {
  const old = await worker.status(summary.id);
  const processing = summary.deliveries?.length ? {status:'assigned'} :
    (['running','queued'].includes(old.status) ? {status:'saved'} : old);
  return {...summary, processing};
}

export async function workspaceFeedback({store, worker}, workspaceId) {
  const records = await store.listWorkspace(workspaceId);
  return {items: await Promise.all(records.map(row => withStatus(worker, row)))};
}

export async function agentFeedbackRequest({store, worker, developerSessions}, pathname, method, query, payload) {
  const match = route.exec(pathname);
  if (!match) fail(404, '反馈接口不存在');
  const agentId = query.get('agent');
  if (!agentId || agentId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(agentId)) fail(400, '请选择血糖 Agent');
  const [, id, action] = match;
  if (!id) {
    if (method === 'POST') {
      const summary = await store.submit(agentId, await payload());
      return [201, await withStatus(worker, summary)];
    }
    if (method === 'GET') {
      const items = await store.list(agentId);
      return [200, {items: await Promise.all(items.map(row => withStatus(worker, row)))}];
    }
  } else {
    const summary = await store.summary(id);
    if (summary.agentId !== agentId) fail(404, '此 Agent 中没有这条反馈');
    if (method === 'GET' && !action) {
      const detail = await withStatus(worker, summary);
      const changes = (await worker.status(id)).status === 'completed' ? await worker.changes(id) : [];
      const [goal, legacyCandidate] = await Promise.all([worker.goal(id), worker.legacy(id)]);
      return [200, {...detail, ...(goal && {goal}), ...(legacyCandidate && {legacyCandidate}), changes, ...(changes.length && {patchPath: detail.processing.patchPath})}];
    }
    if (method === 'GET' && action === 'evidence') return [200, await store.get(id)];
    if (method === 'POST' && action === 'send') {
      if (!developerSessions) fail(503, '开发会话服务尚未连接');
      return [202, await store.handoff(id, (await payload())?.threadId, developerSessions)];
    }
    if (action === 'retry') fail(410, '请选择开发会话接收反馈');
  }
  fail(405, '此反馈接口不支持该请求方式');
}

import http from 'node:http';

const prefix = '/api/developer/sessions';
const sessionRoute = /^\/api\/developer\/sessions\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})(?:\/(messages|approval|input|fork))?$/i;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const fail = (status, message) => Object.assign(Error(message), {status});
const eventRoute = /^\/api\/developer\/sessions\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\/events$/i;
const validAgent = /^[a-z][a-z0-9_-]{0,31}$/;
export const developerEventThread = route => eventRoute.exec(route)?.[1];
export function developerAgentParam(query) {
  const raw = query?.get?.('agent');
  if (!raw || raw === 'codex') return undefined;
  if (!validAgent.test(raw)) throw fail(400, '开发 Agent 类型无效');
  return raw;
}

function beginEvents(res) {
  res.socket?.setTimeout?.(0);
  res.socket?.setKeepAlive?.(true, 15000);
  res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no'});
  res.flushHeaders();
}

// Private socket listener. Scope is verified before returning the event stream.
export async function publishDeveloperEvents(codex, id, res) {
  let pending = [];
  const emit = event => {
    if (event.threadId !== id || res.destroyed) return;
    if (pending) { pending.push(event); return; }
    if (res.writableNeedDrain) { res.destroy(); return; }
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  };
  const unsubscribe = await codex.subscribe(id, emit);
  if (res.destroyed) { unsubscribe(); return; }
  const heartbeat = setInterval(() => {
    if (res.writableNeedDrain) res.destroy();
    else res.write(': heartbeat\n\n');
  }, 10000);
  heartbeat.unref();
  res.once('close', () => { clearInterval(heartbeat); unsubscribe(); });
  beginEvents(res);
  res.write('retry: 1500\n\n');
  const initial = pending;
  pending = undefined;
  for (const event of initial) emit(event);
}

// Relay the private event frames without accumulating a completed response.
export async function forwardDeveloperEvents(service, id, res, authorized, agent) {
  if (!service) throw fail(503, '开发会话服务尚未连接');
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const upstream = await service.events(id, controller.signal, agent);
  if (res.destroyed) { upstream.destroy(); return; }
  beginEvents(res);
  try {
    for await (const chunk of upstream) {
      if (!authorized()) { res.end('event: signed-out\ndata: {}\n\n'); return; }
      if (res.writableNeedDrain) { res.destroy(); return; }
      res.write(chunk);
    }
  } finally {
    upstream.destroy();
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

// The public console and its local socket share a narrow interface.
export async function developerRequest(service, route, method, query, payload) {
  if (!service) throw fail(503, '开发会话服务尚未连接');
  const cursor = query.get('cursor') || undefined;
  const agent = developerAgentParam(query);
  const opts = agent ? {agent} : {};
  if (cursor?.length > 2048) throw fail(400, '会话游标无效');
  if (route === prefix + '/agents' && method === 'GET') {
    if (typeof service.agents === 'function') return [200, await service.agents()];
    return [200, {defaultAgent: 'codex', agents: [{id: 'codex', name: 'Codex', available: true, signedIn: true,
      supportsFork: true, supportsSteer: true, supportsApproval: true, statusText: '已连接'}]}];
  }
  if (route === prefix + '/models' && method === 'GET') return [200, await service.models(opts)];
  if (route === prefix && method === 'GET') return [200, await service.list({cursor, ...opts})];
  const match = sessionRoute.exec(route);
  if (route !== prefix && !match) throw fail(404, '开发会话接口不存在');
  const [, id, action] = match ?? [];
  if (id && !action && method === 'GET') return [200, await service.read(id, {cursor, ...opts})];
  if ((route === prefix || action === 'messages') && method === 'POST') {
    const body = await payload();
    if (typeof body?.text !== 'string' || !body.text.trim() || body.text.length > 16000 ||
        typeof body.requestId !== 'string' || !uuid.test(body.requestId)) {
      throw fail(400, '请输入 1–16000 字的消息及有效的请求编号');
    }
    const bodyAgent = typeof body.agent === 'string' && body.agent !== 'codex'
      ? (validAgent.test(body.agent) ? body.agent : (() => { throw fail(400, '开发 Agent 类型无效'); })())
      : undefined;
    const targetAgent = agent ?? bodyAgent;
    const selected = body.selection;
    if (selected !== undefined && (!selected || ![selected.provider, selected.model].every(v => typeof v === 'string' && v.length && v.length <= 256) ||
        (selected.effort != null && (typeof selected.effort !== 'string' || selected.effort.length > 40)))) throw fail(400, '模型选择格式无效');
    const selection = selected === undefined ? {} : {selection: {provider: selected.provider, model: selected.model, effort: selected.effort ?? null}};
    const agentField = targetAgent ? {agent: targetAgent} : {};
    if (route === prefix) return [201, await service.create({text: body.text, requestId: body.requestId, ...selection, ...agentField})];
    if (body.mode !== undefined && body.mode !== 'steer') throw fail(400, '不支持此发送方式');
    return [202, await service.send(id, {text: body.text, requestId: body.requestId, ...selection, ...agentField, ...(body.mode ? {mode: body.mode} : {}),
      ...(body.mode === 'steer' && body.retryFailed === true ? {retryFailed: true} : {})})];
  }
  if (action === 'fork' && method === 'POST') {
    const body = await payload();
    if (typeof body?.requestId !== 'string' || !uuid.test(body.requestId)) throw fail(400, '无效的分叉请求编号');
    return [201, await service.fork(id, {requestId: body.requestId, ...opts})];
  }
  if (action === 'approval' && method === 'POST') {
    const body = await payload();
    if (typeof body?.requestId !== 'string' || !body.requestId.length || body.requestId.length > 200 ||
        !['approve', 'decline'].includes(body.decision)) throw fail(400, '请选择本次审批的处理方式');
    return [200, await service.respond(id, {requestId: body.requestId, decision: body.decision, ...opts})];
  }
  if (action === 'input' && method === 'POST') {
    const body = await payload();
    if (typeof body?.requestId !== 'string' || !body.requestId.length || body.requestId.length > 200 ||
        !body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers) ||
        !Object.keys(body.answers).length || Object.values(body.answers).some(value => typeof value !== 'string' || value.length > 4000)) {
      throw fail(400, '请填写此请求的问题');
    }
    return [200, await service.answer(id, {requestId: body.requestId, answers: body.answers, ...opts})];
  }
  throw fail(405, '此接口不支持该请求方式');
}

export function openDeveloperSessionClient(socketPath) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function queryString(cursor, agent) {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    if (agent) params.set('agent', agent);
    const s = params.toString();
    return s ? '?' + s : '';
  }
  function requestOnce(suffix, {cursor, agent} = {}, body) {
    const path = prefix + suffix + queryString(cursor, agent);
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(fail(503, '无法连接开发会话服务，请稍后重试'));
      const req = http.request({socketPath, path, method: body ? 'POST' : 'GET', agent: false,
        headers: body ? {'Content-Type': 'application/json', Connection: 'close'} : {Connection: 'close'},
        signal: AbortSignal.timeout(45000)}, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', unavailable);
        res.on('end', () => {
          let data;
          try { data = JSON.parse(Buffer.concat(chunks).toString()); } catch { return unavailable(); }
          if (res.statusCode >= 400) return reject(fail(res.statusCode, data.error ?? '开发会话请求失败'));
          resolve(data);
        });
      });
      req.on('error', unavailable);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  async function request(suffix, params = {}, body) {
    const maxAttempts = body ? 1 : 3;
    let lastError;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await requestOnce(suffix, params, body);
      } catch (error) {
        lastError = error;
        if (attempt + 1 >= maxAttempts || ![502, 503, 504].includes(error.status)) throw error;
        await sleep(attempt === 0 ? 250 : 750);
      }
    }
    throw lastError;
  }
  function openEventsOnce(id, signal, agent) {
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(fail(503, '暂时无法连接开发会话实时输出'));
      const req = http.get({socketPath, path: prefix + '/' + id + '/events' + queryString(undefined, agent), agent: false,
        headers: {Connection: 'close'}, signal}, async res => {
        res.socket?.setTimeout?.(0);
        if (res.statusCode === 200 && res.headers['content-type']?.startsWith('text/event-stream')) { resolve(res); return; }
        res.resume();
        reject(fail(res.statusCode === 404 ? 404 : 503, res.statusCode === 404 ? '会话不存在' : '无法订阅开发会话实时输出'));
      });
      req.on('error', unavailable);
    });
  }
  return {
    events: async (id, signal, agent) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return await openEventsOnce(id, signal, agent); }
        catch (error) {
          if (signal?.aborted || attempt === 1 || error.status === 404) throw error;
          await sleep(300);
        }
      }
    },
    agents: () => request('/agents'),
    models: ({agent} = {}) => request('/models', {agent}),
    list: ({cursor, agent} = {}) => request('', {cursor, agent}),
    create: body => request('', {agent: body?.agent}, body),
    fork: (id, body) => request('/' + id + '/fork', {agent: body?.agent}, body),
    read: (id, {cursor, agent} = {}) => request('/' + id, {cursor, agent}),
    send: (id, body) => request('/' + id + '/messages', {agent: body?.agent}, body),
    respond: (id, body) => request('/' + id + '/approval', {agent: body?.agent}, body),
    answer: (id, body) => request('/' + id + '/input', {agent: body?.agent}, body),
  };
}

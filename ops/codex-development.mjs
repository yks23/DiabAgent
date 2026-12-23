import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {WebSocket} from '../harness/node_modules/ws/wrapper.mjs';
import {openCodexLive} from './codex-live.mjs';
import {openCodexSteering} from './codex-steering.mjs';
import {openThreadActions} from './codex-thread-actions.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sources = ['cli', 'vscode', 'appServer', 'exec', 'unknown'];
const fail = (status, message) => Object.assign(new Error(message), {status});
const unavailable = () => fail(503, '暂时无法连接本机 Codex，请稍后重试');
const missing = () => fail(404, '此项目中没有这个 Codex 会话');

const READ_ONLY_METHODS = new Set(['thread/list', 'thread/read', 'model/list', 'thread/resume']);
export function openCodexConnection(socketPath, receive, disconnected, clientName = 'sweet_development') {
  let socket, ready, heartbeat, stopped = false, sequence = 0;
  const calls = new Map();
  function clearHeartbeat() {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined; }
  }
  function request(ws, method, params) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        calls.delete(id);
        reject(unavailable());
        // The daemon may have accepted a write before the connection timed out.
        ws.terminate();
      }, 25_000);
      const finish = (error, value) => {
        clearTimeout(timer);
        calls.delete(id);
        if (error) reject(error);
        else resolve(value);
      };
      calls.set(id, finish);
      ws.send(JSON.stringify({id, method, params}), error => { if (error) finish(unavailable()); });
    });
  }
  function connect() {
    if (stopped) return Promise.reject(unavailable());
    if (ready) return ready;
    const ws = new WebSocket('ws+unix://' + socketPath + ':/', {
      handshakeTimeout: 5000, perMessageDeflate: false,
    });
    socket = ws;
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const drop = () => {
      if (socket !== ws) return;
      clearHeartbeat();
      socket = undefined;
      ready = undefined;
      for (const finish of calls.values()) finish(unavailable());
      disconnected();
    };
    ready = new Promise((resolve, reject) => {
      ws.once('open', async () => {
        try {
          await request(ws, 'initialize', {
            clientInfo: {name: clientName, title: '网页开发会话', version: '1'},
            capabilities: {experimentalApi: true, requiredHumanApproval: true},
          });
          ws.send(JSON.stringify({method: 'initialized'}));
          clearHeartbeat();
          heartbeat = setInterval(() => {
            if (socket !== ws || ws.readyState !== WebSocket.OPEN) { clearHeartbeat(); return; }
            if (!alive) { ws.terminate(); return; }
            alive = false;
            try { ws.ping(); } catch { ws.terminate(); }
          }, 20_000);
          heartbeat.unref?.();
          resolve(ws);
        } catch (error) { drop(); reject(error); ws.terminate(); }
      });
      ws.on('error', () => { drop(); reject(unavailable()); });
      ws.once('close', () => { drop(); reject(unavailable()); });
      ws.on('message', raw => {
        let event;
        try { event = JSON.parse(raw.toString()); } catch { ws.terminate(); return; }
        if (event.method) { receive(event); return; }
        const finish = calls.get(event.id);
        if (!finish) return;
        if (event.error) {
          const error = fail(409, 'Codex 未接受请求，请刷新会话后重试');
          error.rpcError = event.error;
          finish(error);
        } else finish(null, event.result);
      });
    });
    return ready;
  }
  return {
    async call(method, params) {
      try {
        return await request(await connect(), method, params);
      } catch (error) {
        if (!READ_ONLY_METHODS.has(method) || error?.status !== 503 || stopped) throw error;
        return request(await connect(), method, params);
      }
    },
    async reply(id, result) {
      // Server request IDs are local to this connection. Never reconnect to reply.
      if (socket?.readyState !== WebSocket.OPEN) throw unavailable();
      await new Promise((resolve, reject) => socket.send(JSON.stringify({id, result}), error =>
        error ? reject(unavailable()) : resolve()));
    },
    close() { stopped = true; clearHeartbeat(); socket?.terminate(); },
  };
}

function state(thread) {
  const flags = thread.status?.activeFlags ?? [];
  if (flags.includes('waitingOnApproval')) return 'awaitingApproval';
  if (flags.includes('waitingOnUserInput')) return 'awaitingInput';
  return {active: 'active', systemError: 'error'}[thread.status?.type] ?? 'idle';
}
function info(thread) {
  return {id: thread.id, ...(thread.model && {selection: {provider: thread.modelProvider, model: thread.model, effort: thread.reasoningEffort ?? null}}), title: (thread.name || thread.preview || 'Codex 会话').slice(0, 160),
    ...(thread.forkedFromId && {forkedFromId: thread.forkedFromId}),
    updatedAt: new Date(thread.updatedAt * 1000).toISOString(), status: state(thread), busy: thread.status?.type === 'active'};
}
function cursorValue(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 4096) throw fail(400, '会话分页参数无效');
  return value;
}
function userText(content = []) {
  return content.map(item => {
    if (item.type === 'text') return item.text;
    if (item.type === 'image' || item.type === 'localImage') return '〔图片〕';
    if (item.type === 'audio' || item.type === 'localAudio') return '〔音频〕';
    return item.name || '';
  }).filter(Boolean).join('\n');
}
function messages(turns) {
  const rows = [];
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (item.type === 'agentMessage' && item.text) rows.push({id: item.id, role: 'assistant', text: item.text});
      if (item.type === 'userMessage') rows.push({id: item.id, role: 'user', text: userText(item.content),
        ...(item.clientId ? {requestId: item.clientId} : {})});
    }
    if (turn.error?.message) rows.push({id: turn.id + '-error', role: 'system', text: turn.error.message});
  }
  return rows;
}

export function openCodexDevelopment({cwd, socketPath, receiptDir}) {
  if (!path.isAbsolute(cwd) || !path.isAbsolute(socketPath) || !path.isAbsolute(receiptDir)) {
    throw new Error('Codex development paths must be absolute');
  }
  const project = path.resolve(cwd);
  const work = new Map();
  const webTurns = new Map();
  const requestsByToken = new Map();
  const projectFilters = {cwd: project, sourceKinds: sources, modelProviders: [], sortKey: 'updated_at'};
  const mutations = new Map();
  const starting = new Set();
  const rpc = openCodexConnection(socketPath, onEvent, () => {
    requestsByToken.clear(); webTurns.clear(); live.disconnect();
  });
  const inProject = thread => thread && thread.cwd === project && !thread.parentThreadId &&
    !thread.attachedToThreadId && !thread.ephemeral &&
    (typeof thread.source === 'string' ? sources.includes(thread.source) : false);

  const live = openCodexLive({call: rpc.call, scoped, inProject, userText,
    keepAttached: id => webTurns.has(id) || starting.has(id)});
  function mutate(id, operation) {
    const next = (mutations.get(id) ?? Promise.resolve()).then(operation);
    const barrier = next.catch(() => {});
    mutations.set(id, barrier);
    barrier.then(() => { if (mutations.get(id) === barrier) mutations.delete(id); });
    return next;
  }

  let modelCatalog, catalogExpires = 0;
  async function models() {
    if (modelCatalog && Date.now() < catalogExpires) return modelCatalog;
    const pending = (async () => {
      const providers = await rpc.call('modelProvider/list', {});
      const listed = await Promise.allSettled(providers.data.map(async provider => {
        const models = [];
        let cursor;
        do {
          const page = await rpc.call('model/list', {modelProvider: provider.id, limit: 100, includeHidden: false, cursor});
          for (const model of page.data) {
            if (!model.hidden) models.push({id: model.model, name: model.displayName || model.model, default: model.isDefault,
              efforts: model.supportedReasoningEfforts.map(row => row.reasoningEffort), defaultEffort: model.defaultReasoningEffort});
          }
          cursor = page.nextCursor;
        } while (cursor);
        return {id: provider.id, name: provider.name, models};
      }));
      const groups = listed.filter(result => result.status === 'fulfilled').map(result => result.value);
      if (!groups.length && listed.length) throw listed[0].reason;
      return {groups, defaultProvider: providers.defaultProviderId};
    })();
    modelCatalog = pending;
    catalogExpires = Date.now() + 60000;
    try { return await pending; }
    catch (error) { if (modelCatalog === pending) modelCatalog = null; throw error; }
  }
  async function validateSelection(selection) {
    if (selection === undefined) return;
    const catalog = await models();
    const model = catalog.groups.find(group => group.id === selection?.provider)?.models.find(item => item.id === selection?.model);
    if (!model || (selection.effort != null && !model.efforts.includes(selection.effort))) {
      throw fail(400, '所选模型或思考强度不可用，请重新选择');
    }
    return model;
  }

  async function scoped(id) {
    if (typeof id !== 'string' || !uuid.test(id)) throw missing();
    // An ID in the URL is never sufficient authority to read, resume or respond.
    const page = await rpc.call('thread/list', {...projectFilters, includedThreadIds: [id], limit: 1});
    const thread = page.data.find(row => row.id === id && inProject(row));
    if (!thread) throw missing();
    return thread;
  }

  function onEvent({id, method, params = {}}) {
    live.notify(method, params);
    const thread = params.threadId, turn = params.turnId ?? params.turn?.id;
    if (method === 'serverRequest/resolved' || method === 'turn/completed') {
      for (const [token, request] of requestsByToken) {
        if (request.thread === thread && (method === 'turn/completed' ? request.turn === turn : request.rpcId === params.requestId)) {
          requestsByToken.delete(token);
        }
      }
      if (method === 'turn/completed' && webTurns.get(thread) === turn) webTurns.delete(thread);
      return;
    }
    if (id == null || !turn || !(webTurns.get(thread) === turn || starting.has(thread))) return;
    let kind, label, detail, questions;
    if (method === 'item/commandExecution/requestApproval') {
      if (params.kind === 'writeStdin' || !params.command || (params.availableDecisions && !params.availableDecisions.includes('accept'))) return;
      kind = 'command';
      label = '允许执行此命令？';
      detail = [params.command, params.cwd, params.reason,
        params.additionalPermissions && JSON.stringify(params.additionalPermissions),
        params.networkApprovalContext && JSON.stringify(params.networkApprovalContext)].filter(Boolean).join('\n');
    } else if (method === 'item/fileChange/requestApproval') {
      // A root grant can outlive this one edit. Only offer one-time approvals here.
      if (params.grantRoot) return;
      kind = 'fileChange';
      label = '允许本次文件修改？';
      detail = params.reason ?? '';
    } else if (method === 'item/tool/requestUserInput') {
      if (!Array.isArray(params.questions) || !params.questions.length) return;
      const ids = params.questions.map(q => q.id);
      if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return;
      kind = 'question';
      label = 'Codex 需要你的答复';
      questions = params.questions.map(({id, header, question, options, isOther, isSecret}) =>
        ({id, header, question, options, isOther, isSecret}));
    } else return;
    const token = randomUUID();
    requestsByToken.set(token, {thread, turn, rpcId: id, item: params.itemId, kind, label, detail, questions, token});
  }

  async function pendingRequests(id) {
    const pending = [...requestsByToken.values()].filter(row => row.thread === id && webTurns.get(id) === row.turn);
    const rows = [];
    for (const row of pending) {
      if (row.kind === 'question') {
        row.reviewable = true;
        rows.push({id: row.token, kind: row.kind, label: row.label, questions: row.questions});
        continue;
      }
      let detail = row.detail;
      if (row.kind === 'fileChange') {
        const page = await rpc.call('thread/items/read', {threadId: id, turnId: row.turn, itemIds: [row.item]}).catch(error => {
          if (!error.rpcError) throw error;
          return {data: []}; // The pending item may not have been persisted yet.
        });
        const item = page.data.find(entry => entry.item.id === row.item)?.item;
        if (item?.type !== 'fileChange' || !item.changes?.length) continue;
        detail = [detail, ...item.changes.map(change => [change.kind?.type, change.path, change.kind?.move_path, change.diff].filter(Boolean).join('\n'))].filter(Boolean).join('\n');
      }
      if (!requestsByToken.has(row.token) || !detail || detail.length > 32000) continue;
      row.reviewable = true;
      rows.push({id: row.token, kind: row.kind, label: row.label, detail});
    }
    return rows;
  }

  const receipt = (id, requestId) => path.join(receiptDir, id + '.' + requestId + '.json');
  async function getReceipt(file) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  }
  async function acknowledge(file, fingerprint, requestId, turnId) {
    const temp = file + '.' + randomUUID();
    await writeFile(temp, JSON.stringify({fingerprint, turnId}), {flag: 'wx', mode: 0o600});
    await rename(temp, file);
    return {accepted: true, requestId, turnId};
  }
  const turns = (id, cursor, limit) => rpc.call('thread/turns/list', {
    threadId: id, cursor, limit, itemsView: 'summary', sortDirection: 'desc',
  });

  async function dispatch(id, text, requestId, entry, freshThread) {
    const thread = freshThread ?? await scoped(id);
    const file = receipt(id, requestId);
    const previous = await getReceipt(file);
    const fingerprint = entry.fingerprint;
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw fail(409, '同一发送编号已用于其他消息');
      if (previous.turnId) return {accepted: true, requestId, turnId: previous.turnId};
      // Reconcile a disconnected send using Codex's persistent client message ID.
      // Never issue a second turn when delivery of the original is ambiguous.
      const page = await turns(id, null, 30);
      const found = page.data.find(t => t.items.some(item => item.type === 'userMessage' && item.clientId === requestId));
      if (found) return acknowledge(file, fingerprint, requestId, found.id);
      throw fail(503, '上次发送的结果尚未确认，请先查看会话记录');
    }
    const queued = await queue.lookup(id, requestId, fingerprint);
    if (queued) return queued;
    if (thread.status.type === 'active') throw fail(409, 'Codex 正在处理此会话，请在当前回复结束后发送');
    const selection = entry.selection;
    const chosen = await validateSelection(selection);
    const effort = selection?.effort ?? chosen?.defaultEffort;
    const switching = selection && thread.modelProvider !== selection.provider;
    const resumed = freshThread ? null : await rpc.call('thread/resume', {threadId: id, excludeTurns: true,
      ...(switching && {modelProvider: selection.provider, model: selection.model})});
    const current = freshThread ?? resumed.thread;
    if (selection && (resumed?.modelProvider ?? current.modelProvider) !== selection.provider) throw fail(409, 'Codex 未切换到所选 API，请在新会话中选择该 API');
    if (!inProject(current) || current.id !== id) throw missing();
    if (current.status.type === 'active') throw fail(409, 'Codex 正在处理此会话，请稍后发送');
    await mkdir(receiptDir, {recursive: true, mode: 0o700});
    await writeFile(file, JSON.stringify({fingerprint}), {flag: 'wx', mode: 0o600});
    starting.add(id);
    let started;
    try {
      started = await rpc.call('turn/start', {threadId: id, clientUserMessageId: requestId,
        ...(selection && {model: selection.model, ...(effort != null && {effort})}),
        input: [{type: 'text', text, text_elements: []}]});
    } catch (error) {
      if (error.rpcError) await unlink(file);
      throw error;
    } finally { starting.delete(id); }
    webTurns.set(id, started.turn.id);
    return acknowledge(file, fingerprint, requestId, started.turn.id);
  }
  const queue = openCodexSteering({receiptDir, scoped, publish: live.publish,
    existing: (id, requestId) => getReceipt(receipt(id, requestId)),
    acknowledge: (id, row, turnId) => acknowledge(receipt(id, row.requestId), row.fingerprint, row.requestId, turnId),
    reconcile: async (id, row) => {
      await scoped(id);
      const ack = await getReceipt(receipt(id, row.requestId));
      if (ack?.turnId) return ack.turnId;
      if (row.turnId) {
        let cursor;
        do {
          const items = await rpc.call('thread/items/list', {threadId: id, turnId: row.turnId, cursor, limit: 64,
            sortDirection: 'desc', deferOutput: {commandExecution: true, mcpToolCall: true}}).catch(error => {
            if (!error.rpcError) throw error;
            return {data: [], nextCursor: null};
          });
          if (items.data.some(({item}) => item.type === 'userMessage' && item.clientId === row.requestId)) return row.turnId;
          cursor = items.nextCursor;
        } while (cursor);
      }
      const page = await turns(id, null, 30);
      return page.data.find(t => t.items.some(item => item.type === 'userMessage' && item.clientId === row.requestId))?.id;
    },
    deliver: (id, row, prepare) => mutate(id, async () => {
      await scoped(id);
      const ack = await getReceipt(receipt(id, row.requestId));
      if (ack && ack.fingerprint !== row.fingerprint) throw fail(400, '同一发送编号已用于其他消息');
      if (ack?.turnId) return ack.turnId;
      if (ack) throw unavailable();
      const resumed = (await rpc.call('thread/resume', {threadId: id, excludeTurns: true})).thread;
      if (!inProject(resumed) || resumed.id !== id) throw missing();
      const params = {threadId: id, clientUserMessageId: row.requestId, input: [{type: 'text', text: row.text, text_elements: []}]};
      let metadata = resumed;
      let rejectedTarget, rejected;
      // An existing turn may end while the phone is submitting the input.
      // Only retry native, definite rejections and only when the target changed.
      for (let attempt = 0; attempt < 2; attempt++) {
        const active = metadata.status?.type === 'active';
        const target = active ? (await turns(id, null, 1)).data[0]?.id : undefined;
        if (active && !target) throw unavailable();
        if (attempt && rejectedTarget === target) throw rejected;
        await prepare(target);
        try {
          if (target) return (await rpc.call('turn/steer', {...params, expectedTurnId: target})).turnId;
          starting.add(id);
          const started = await rpc.call('turn/start', params);
          webTurns.set(id, started.turn.id);
          return started.turn.id;
        } catch (error) {
          if (!error.rpcError) throw error;
          error.submissionRejected = true;
          if (attempt) throw error;
          await prepare(undefined, 'queued');
          rejectedTarget = target;
          rejected = error;
          metadata = await scoped(id);
        } finally { starting.delete(id); }
      }
    })
  });

  async function send(id, {text, requestId, mode, retryFailed, selection} = {}, freshThread) {
    if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof text !== 'string' || !text.trim() ||
        text.length > 16000 || (mode !== undefined && mode !== 'steer')) {
      throw fail(400, '请输入 1 至 16000 字的消息并提供有效的发送编号');
    }
    if (selection !== undefined && (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string' ||
        (selection.effort != null && typeof selection.effort !== 'string'))) throw fail(400, '模型选择格式无效');
    if (mode === 'steer' && selection !== undefined) throw fail(409, '追加消息沿用进行中回合的模型');
    const fingerprint = createHash('sha256').update(selection ? JSON.stringify([text, selection.provider, selection.model, selection.effort ?? null]) : text).digest('hex');
    const running = work.get(id);
    if (running?.requestId === requestId && running.fingerprint === fingerprint) return running.task;
    if (mode === 'steer') return queue.enqueue(id, text, requestId, fingerprint, retryFailed === true);
    if (running) throw fail(409, '正在发送消息，请稍后重试');
    const entry = {requestId, fingerprint, selection};
    work.set(id, entry);
    try {
      entry.task = mutate(id, () => dispatch(id, text, requestId, entry, freshThread));
      return await entry.task;
    } finally { work.delete(id); }
  }
  const sendInitial = (thread, args) => {
    if (!uuid.test(thread?.id ?? '') || !inProject(thread)) throw missing();
    return send(thread.id, args, thread);
  };
  return {
    models,
    async list({cursor} = {}) {
      const page = await rpc.call('thread/list', {...projectFilters, limit: 40, cursor: cursorValue(cursor)});
      return {project: path.basename(project), sessions: page.data.filter(inProject).map(info), nextCursor: page.nextCursor};
    },
    async read(id, {cursor} = {}) {
      const thread = await scoped(id);
      const page = await turns(id, cursorValue(cursor), 14);
      const latest = page.data[0];
      if (!cursor && latest?.status === 'inProgress') {
        const recent = await rpc.call('thread/items/list', {threadId: id, turnId: latest.id, sortDirection: 'desc',
          limit: 32, deferOutput: {commandExecution: true, mcpToolCall: true}});
        const visible = new Map(latest.items.map(item => [item.id, item]));
        for (const {item} of recent.data.reverse()) {
          if (item.type === 'userMessage' || item.type === 'agentMessage') visible.set(item.id, item);
        }
        latest.items = [...visible.values()];
      }
      const result = info(thread);
      const requests = await pendingRequests(id);
      const history = messages([...page.data].reverse());
      const content = cursor ? history : live.overlay(id, page.data, history);
      return {...result, pendingRequests: requests, busy: thread.status.type === 'active', queue: await queue.read(id, history),
        messages: content, nextCursor: page.nextCursor};
    },
    send,
    subscribe: live.subscribe,
    ...openThreadActions({project, receiptDir, call: rpc.call, scoped, inProject, info, sendInitial, validateSelection}),
    async respond(id, {requestId, decision} = {}) {
      if (typeof requestId !== 'string' || !uuid.test(requestId) || !['approve', 'decline'].includes(decision)) {
        throw fail(400, '审批格式无效');
      }
      await scoped(id);
      const row = requestsByToken.get(requestId);
      if (!row || row.kind === 'question' || row.thread !== id || !row.reviewable || webTurns.get(id) !== row.turn) {
        throw fail(409, '此请求已结束，请刷新会话');
      }
      requestsByToken.delete(requestId);
      await rpc.reply(row.rpcId, {decision: decision === 'approve' ? 'accept' : 'decline'});
      return {accepted: true};
    },
    async answer(id, {requestId, answers} = {}) {
      if (typeof requestId !== 'string' || !uuid.test(requestId) || !answers || typeof answers !== 'object' || Array.isArray(answers)) {
        throw fail(400, '答复格式无效');
      }
      await scoped(id);
      const row = requestsByToken.get(requestId);
      if (!row || row.kind !== 'question' || row.thread !== id || !row.reviewable || webTurns.get(id) !== row.turn) {
        throw fail(409, '此问题已结束，请刷新会话');
      }
      if (Object.keys(answers).length !== row.questions.length) throw fail(400, '请答复每个问题');
      const entries = row.questions.map(question => {
        const answer = answers[question.id];
        if (!Object.hasOwn(answers, question.id) || typeof answer !== 'string' || !answer.trim() || answer.length > 4000) {
          throw fail(400, '每个问题须填写 1 至 4000 字的答复');
        }
        if (question.options?.length && !question.isOther && !question.options.some(option => option.label === answer)) {
          throw fail(400, '请从提供的选项中选择');
        }
        return [question.id, {answers: [answer]}];
      });
      requestsByToken.delete(requestId);
      await rpc.reply(row.rpcId, {answers: Object.fromEntries(entries)});
      return {accepted: true};
    },
    close() { live.close(); queue.close(); rpc.close(); },
  };
}

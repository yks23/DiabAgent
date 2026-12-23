import {createHash} from 'node:crypto';
import {lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm} from 'node:fs/promises';
import path from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sessionPattern = /^session-(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const reportPattern = /^[a-f0-9]{32}$/;
const hiddenSource = new Set(['runtime-context', 'compact-checkpoint', 'skill-catalog', 'skill-invocation', 'sweet-empty-reply-retry']);
const numberId = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const problem = (status, message) => Object.assign(Error(message), {status});
const missing = () => problem(404, '找不到这条反馈');
const readJson = file => readFile(file, 'utf8').then(JSON.parse);
const optional = error => { if (error.code !== 'ENOENT') throw error; };

async function findLog(home, sessionId) {
  const base = path.join(home, 'sessions');
  const buckets = await readdir(base, {withFileTypes: true}).catch(error => optional(error) ?? []);
  const matches = [];
  for (const bucket of buckets.filter(entry => entry.isDirectory())) {
    const directory = path.join(base, bucket.name, sessionId);
    if (!(await lstat(directory).catch(optional))?.isDirectory()) continue;
    const file = path.join(directory, 'session.v4.jsonl');
    if ((await lstat(file).catch(optional))?.isFile()) matches.push(file);
  }
  if (!matches.length) throw problem(404, '找不到该 Agent 的会话记录');
  if (matches.length !== 1) throw problem(409, '会话标识对应多份记录，无法确定来源');
  return matches[0];
}

// Only the selected turn's conversation and observable execution are copied.
// Model transport payloads, private reasoning and unrelated inbox events stay out.
const secretField = key => /^(?:(?:[a-z]+)?(?:password|secret|token)|apiKey|aiKey|adminKey|authorization|xAiKey|cookie|setCookie|credentials|privateKey)$/i.test(key.replace(/[-_]/g, ''));
const marker = '[凭证已隐藏]';
function redactor(configs) {
  const secrets = new Set();
  const collect = obj => {
    if (!obj || typeof obj !== 'object') return;
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === 'string' && secretField(key) && value.length >= 6) secrets.add(value);
      else if (value && typeof value === 'object') collect(value);
    }
  };
  configs.forEach(collect);
  return value => {
    if (typeof value !== 'string') return value;
    let text = value;
    for (const secret of secrets) text = text.replaceAll(secret, marker);
    return text.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1' + marker + '@')
      .replace(/((?:bearer|basic)\s+)[\w~+/.=:%-]+/gi, '$1' + marker)
      .replace(/((?:["']?(?:api[-_]?key|ai[-_]?key|api[-_]?secret|access[-_]?token|api[-_]?token|password|x-ai-key|authorization|sessionCookie)["']?\s*[:=]\s*["']?))([^\s,;&"'}]+)/gi, '$1' + marker)
      .replace(/([?&](?:token|secret|key)=)[^&\s"']+/gi, '$1' + marker);
  };
}

function textBlocks(content, clean) {
  if (typeof content === 'string') return [{type: 'text', text: clean(content)}];
  return (Array.isArray(content) ? content : []).flatMap(block => {
    if (block?.type === 'text' && typeof block.text === 'string') return [{type: 'text', text: clean(block.text)}];
    if (block?.type === 'tool-addition') return [{type: block.type, toolName: clean(block.toolName)}];
    if (['image', 'audio', 'file'].includes(block?.type)) return [{type: block.type}];
    return [];
  });
}
const joined = blocks => blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] != null).map(k => [k, obj[k]]));
function sourceEvent(event, clean) {
  const data = event.data ?? {};
  const markerFields = {seq: event.seq, type: event.type, time: event.time};
  const fields = pick(data, ['turn', 'step']);
  switch (event.type) {
    case 'turn/start': case 'step/start': case 'step/end': case 'compaction/start': case 'compaction/end':
      return {...markerFields, data: fields};
    case 'turn/end':
      return {...markerFields, data: {...fields, reason: {kind: clean(data.reason?.kind), ...(typeof data.reason?.message === 'string' && {message: clean(data.reason.message)})}}};
    case 'compaction/summary':
      return {...markerFields, data: {summary: textBlocks(data.summary, clean), ...pick(data, ['shadowedRange', 'shadowedTokenCount'])}};
    case 'request/context':
    case 'request/header': {
      const header = data.header;
      const model = pick(header?.config ?? data, ['model', 'provider', 'maxTokens', 'contextWindow']);
      const toolNames = Array.isArray(header?.tools) ? header.tools.map(tool => tool.name).filter(Boolean) : undefined;
      return {...markerFields, data: {...model, ...(toolNames && {tools: toolNames})}};
    }
    case 'tool/call':
      return {...markerFields, data: {...fields, name: clean(data.name), callId: data.callId,
        arguments: clean(typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments))}};
    case 'user/message': case 'assistant/message': case 'developer/message': case 'system/message': case 'tool/result': {
      const m = event.type === 'user/message' ? data : data.message;
      if (!m) return;
      const message = {...pick(m, ['role', 'toolCallId', 'isError']), source: {kind: m.source?.kind},
        content: textBlocks(m.content, clean)};
      return {...markerFields, data: event.type === 'user/message' ? message : {...fields, message}};
    }
  }
}

function projectTurn(events, id) {
  const first = events[0], end = events.at(-1), items = [], calls = new Map();
  for (const {type, data, time: at, seq} of events) {
    const base = {id: seq, at};
    if (type === 'user/message' && !hiddenSource.has(data.source.kind)) {
      const text = joined(data.content);
      if (!text.trim()) continue;
      const kind = data.source.kind === 'schedule' ? 'schedule' :
        data.source.kind === 'sweet-glucose' || text.startsWith('后台目标唤醒。') ? 'monitor' : 'user';
      items.push({...base, type: kind, text});
    } else if (type === 'assistant/message') {
      const text = joined(data.message.content);
      if (text.trim()) items.push({...base, type: 'assistant', text});
    } else if (type === 'tool/call') {
      const item = {...base, type: 'tool', name: data.name, callId: data.callId, input: data.arguments};
      items.push(item);
      calls.set(item.callId, item);
    } else if (type === 'tool/result') {
      const item = calls.get(data.message.toolCallId);
      if (item) Object.assign(item, {output: joined(data.message.content), error: Boolean(data.message.isError)});
    } else if (type === 'compaction/end') items.push({...base, type: 'compact'});
  }
  const ended = end.type === 'turn/end';
  return {id, at: first.time, status: ended ? end.data.reason.kind ?? 'interrupted' : 'running',
    ...(ended && {finishedAt: end.time}), items};
}

// DSH appends newline-terminated records. Freeze the byte boundary on open and
// ignore an incomplete trailing record while a live worker appends its next event.
async function snapshot(home, sessionId, turnId, clean) {
  const handle = await open(await findLog(home, sessionId), 'r');
  const events = [];
  let source, prompt = null, capturing = false, followedByAnotherTurn = false;
  try {
    const {size} = await handle.stat();
    if (size) {
      const stream = handle.createReadStream({encoding: 'utf8', start: 0, end: size - 1, autoClose: false});
      let tail = '';
      outer: for await (const chunk of stream) {
        const lines = (tail + chunk).split('\n');
        tail = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          let e;
          try { e = JSON.parse(line); }
          catch { throw problem(409, '原会话包含无法解析的事件'); }
          if (!source) {
            if (e.type !== 'session' || e.id !== sessionId || e.version !== 4) throw problem(409, '会话记录与所选会话不一致');
            source = {format: 'dsh-session-v4', sessionId: e.id, createdAt: e.createdAt};
            continue;
          }
          if (e.type === 'turn/start') {
            if (capturing) { followedByAnotherTurn = true; break outer; }
            capturing = e.data?.turn === turnId;
          }
          if (e.type === 'system/message') {
            const row = sourceEvent(e, clean);
            if (row && (!row.data.message.source.kind || row.data.message.source.kind === 'system-prompt')) {
              prompt = {seq: e.seq, at: e.time, text: joined(row.data.message.content)};
            }
          }
          if (!capturing) continue;
          const row = sourceEvent(e, clean);
          if (row) events.push(row);
          if (e.type === 'turn/end') break outer;
        }
      }
    }
  } finally { await handle.close(); }
  if (!events.length) throw problem(404, '该会话中没有选中的轮次');
  const turn = projectTurn(events, turnId);
  if (followedByAnotherTurn && turn.status === 'running') turn.status = 'interrupted';
  return {source, prompt, turn, events};
}

async function correlateReceipts(home, sessionId, items, relay, clean) {
  const receipts = [];
  const identity = relay?.baseUrl && relay.deviceId ? JSON.stringify([
    relay.baseUrl.trim().replace(/\/+$/, '').replace(/^(https:\/\/[^/]+)/i, v => v.toLowerCase()), relay.deviceId.trim(),
  ]) : null;
  for (const item of items) {
    if (item.type !== 'tool' || !item.name?.startsWith('aaps_') || !item.callId) continue;
    let output;
    try { output = JSON.parse(item.output); } catch {}
    let key = output?.clientRequestId;
    if (!uuid.test(key ?? '') && identity) {
      const v = hash([sessionId, identity, item.callId]);
      key = [v.slice(0, 8), v.slice(8, 12), v.slice(12, 16), v.slice(16, 20), v.slice(20, 32)].join('-');
    }
    if (typeof key !== 'string' || !uuid.test(key)) continue;
    const stored = await readJson(path.join(home, 'glucose', 'relay-requests', key + '.json')).catch(error => {
      // A live Agent reserves a new journal file before finishing its first write.
      if (!(error instanceof SyntaxError)) return optional(error);
    });
    if (!stored || stored.audit?.sessionId !== sessionId || stored.audit?.tool !== item.name || stored.audit?.source !== 'agent') continue;
    const receipt = pick(stored.receipt ?? stored, ['operationId', 'clientRequestId', 'status', 'errorCode', 'code']);
    if (output?.operationId && receipt.operationId && receipt.operationId !== output.operationId) continue;
    receipts.push({itemId: item.id, callId: item.callId, audit: {...pick(stored.audit, ['at', 'sessionId', 'tool', 'source']),
      parameters: pick(stored.audit.parameters, ['insulinU','carbsG','rateUph','percent','durationMinutes','preset'])}, receipt});
  }
  return JSON.parse(JSON.stringify(receipts, (_, value) => typeof value === 'string' ? clean(value) : value));
}

async function syncDir(directory) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function writeRecord(file, data) {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); } finally { await handle.close(); }
}

async function capture(home, sessionId, turnId) {
  const configs = await Promise.all(['glucose', 'model', 'network'].map(name => readJson(path.join(home, name + '.json')).catch(optional)));
  const clean = redactor(configs);
  const evidence = await snapshot(home, sessionId, turnId, clean);
  evidence.receipts = await correlateReceipts(home, sessionId, evidence.turn.items, configs[0]?.relay, clean);
  return {clean, evidence};
}
function counts(evidence, selected) {
  return {events: evidence.events.length, items: evidence.turn.items.length, receipts: evidence.receipts.length,
    hasPrompt: Boolean(evidence.prompt?.text), status: evidence.turn.status, ...(selected?.name && {toolName: selected.name})};
}

// Publish the whole directory together. Once a competing publisher has committed
// its nonempty directory, rename fails and both readers use the winning snapshot.
async function publish(directory, records) {
  const parent = path.dirname(directory);
  await mkdir(parent, {recursive: true, mode: 0o700});
  const staged = await mkdtemp(path.join(parent, '.incoming-'));
  try {
    for (const [name, record] of Object.entries(records)) await writeRecord(path.join(staged, name + '.json'), record);
    await syncDir(staged);
    try { await rename(staged, directory); }
    catch (error) {
      if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) return false;
      throw error;
    }
    await syncDir(parent);
    return true;
  } finally { await rm(staged, {recursive: true, force: true}); }
}

export function openAgentFeedbackStore({root, nativeAgents, now = Date.now}) {
  const sourceDir = path.join(root, 'private', 'agent-feedback', 'reports');
  function file(id, name) {
    if (typeof id !== 'string' || !reportPattern.test(id)) throw missing();
    return path.join(sourceDir, id, name + '.json');
  }
  const metadata = id => readJson(file(id, 'report')).catch(error => { if (error.code === 'ENOENT') throw missing(); throw error; });
  const completion = id => readJson(file(id, 'outcome/info')).catch(optional);
  const publicSummary = ({fingerprint, ...summary}) => ({deliveries: [], ...summary});
  async function deliveries(id) {
    const dir = path.join(path.dirname(file(id, 'report')), 'deliveries');
    const entries = await readdir(dir).catch(error => optional(error) ?? []);
    return Promise.all(entries.filter(entry => uuid.test(entry)).map(entry => readJson(path.join(dir, entry, 'receipt.json'))));
  }
  async function summary(id) {
    const record = await metadata(id);
    const extra = await completion(id);
    return {...publicSummary(record), deliveries: await deliveries(id), ...(extra && {completion: extra})};
  }
  async function recordIds() {
    const entries = await readdir(sourceDir, {withFileTypes: true}).catch(error => optional(error) ?? []);
    return entries.filter(e => e.isDirectory() && reportPattern.test(e.name)).map(e => e.name);
  }
  async function list({agentId, workspaceId}) {
    const records = [];
    for (const id of await recordIds()) {
      const row = await metadata(id);
      if (agentId !== undefined && row.agentId !== agentId) continue;
      if (workspaceId !== undefined && row.workspaceId !== workspaceId) continue;
      const extra = await completion(id);
      records.push({...publicSummary(row), deliveries: await deliveries(id), ...(extra && {completion: extra})});
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }
  async function finalize(id) {
    const record = await metadata(id);
    const existing = await completion(id);
    if (existing || record.capture.status !== 'running') return {ready: true};
    const initial = await readJson(file(id, 'evidence'));
    let evidence, reason;
    try {
      const agent = await nativeAgents.describe(record.agentId);
      const current = await capture(nativeAgents.home(record.agentId), record.sessionId, record.turnId);
      if (current.evidence.source.createdAt !== initial.source.createdAt || current.evidence.turn.at !== initial.turn.at ||
          current.evidence.events[0].seq !== initial.events[0].seq || current.evidence.events.length < initial.events.length) {
        reason = '原会话记录发生变化，保留提交时记录';
      } else {
        evidence = current.evidence;
        if (evidence.turn.status !== 'running') reason = '已补录本轮后续过程';
        else if (agent.enabled === false) reason = 'Agent 已暂停，使用已保存的过程';
        else if (now() - Date.parse(record.createdAt) >= 600_000) reason = '本轮仍在执行，已补录最近可用的过程';
        else return {ready: false, reason: '等待这一轮结束'};
      }
    } catch (error) {
      if (![404, 409].includes(error.status) && error.code !== 'ENOENT') throw error;
      reason = '原会话已不可用，保留提交时记录';
    }
    const best = evidence ?? initial;
    const selected = best.turn.items.find(item => item.id === record.itemId);
    const info = {at: new Date(now()).toISOString(), reason, status: best.turn.status === 'running' ? 'partial' : best.turn.status,
      capture: counts(best, selected), supplemented: Boolean(evidence)};
    await publish(path.dirname(file(id, 'outcome/info')), {info, ...(evidence && {evidence})});
    return {ready: true};
  }
  async function pendingIds() {
    // Enumeration is independent of the payload so one unreadable report cannot
    // keep the worker from discovering later submissions.
    const rows = [];
    for (const id of await recordIds()) {
      const saved = await lstat(file(id, 'report')).catch(optional);
      if (saved?.isFile()) rows.push({id, at: saved.mtimeMs});
    }
    return rows.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).map(row => row.id);
  }
  return {sourceDir, list: agentId => list({agentId}), listWorkspace: workspaceId => list({workspaceId}), summary, finalize, pendingIds,
    async handoff(id, threadId, service) {
      if (typeof threadId !== 'string' || !uuid.test(threadId)) throw problem(400, '请选择开发会话');
      threadId = threadId.toLowerCase();
      const record = await metadata(id);
      await finalize(id);
      const ref = 'private/agent-feedback/reports/' + id;
      const parts = hash([id, threadId.toLowerCase()]).slice(0, 32).match(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/);
      const requestId = parts.slice(1).join('-');
      const thread = await service.read(threadId, {});
      const text = '请修复反馈 ' + id + ' 并验证结果。项目中的 ' + ref +
        '/report.json 保存了用户反馈和所选操作，evidence.json 保存了当时的会话和工具回执；如有 outcome/evidence.json，请一并查看。' +
        '\n用户反馈：' + record.text;
      const ack = await service.send(threadId, {text, requestId, mode:'steer', retryFailed:true});
      if (!ack.accepted || ack.status === 'failed') throw problem(503, '开发会话未接收反馈');
      const receipt = {threadId, title: thread.title, at: new Date(now()).toISOString(), requestId};
      await publish(path.join(sourceDir, id, 'deliveries', threadId), {receipt});
      return {...receipt, status: ack.status};
    },
    async get(id) {
      const row = await summary(id);
      const original = await readJson(file(id, 'evidence'));
      if (row.completion?.supplemented) return {...row, evidence: await readJson(file(id, 'outcome/evidence')), originalEvidence: original};
      return {...row, evidence: original};
    },
    async submit(agentId, input) {
      const {sessionId, turnId, itemId, requestId, text} = input ?? {};
      if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof sessionId !== 'string' || !sessionPattern.test(sessionId) ||
          !numberId(turnId) || (itemId !== undefined && !numberId(itemId)) ||
          typeof text !== 'string' || !text.trim() || text.length > 4000) {
        throw problem(400, '请为所选轮次或操作填写 1–4000 字的反馈');
      }
      const id = hash([agentId, requestId.toLowerCase()]).slice(0, 32);
      const fingerprint = hash([sessionId, turnId, itemId ?? null, text.trim()]);
      const replay = row => {
        if (row.fingerprint !== fingerprint) throw problem(409, '同一请求编号已用于其他反馈');
        return publicSummary(row);
      };
      const previous = await metadata(id).catch(error => { if (error.status !== 404) throw error; });
      if (previous) return replay(previous);
      const agent = await nativeAgents.describe(agentId);
      const home = nativeAgents.home(agentId);
      const {evidence, clean} = await capture(home, sessionId, turnId);
      const selected = itemId === undefined ? undefined : evidence.turn.items.find(item => item.id === itemId);
      if (itemId !== undefined && !selected) throw problem(404, '该轮次中没有选中的操作或消息');
      const record = {id, fingerprint, agentId, agentName: clean(agent.name), workspaceId: agent.workspaceId,
        sessionId, turnId, ...(itemId !== undefined && {itemId}), text: clean(text.trim()), createdAt: new Date(now()).toISOString(),
        capture: counts(evidence, selected)};
      if (!await publish(path.dirname(file(id, 'report')), {evidence, report: record})) return replay(await metadata(id));
      return publicSummary(record);
    },
  };
}

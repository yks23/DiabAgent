import http from 'node:http';
import {errorDetail} from './goal-errors.mjs';
import path from 'node:path';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile, mkdir, readdir, stat} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {atomicWrite} from './goal-platform.mjs';
import {createConsoleUsers} from './console-users.mjs';
import {createPlatformRelay} from '../../ops/platform-relay.mjs';
import {createSkillManager} from '../../ops/agent-skills.mjs';
import {createGoalLive, parseUnitStates} from './goal-console-live.mjs';
import {dshWorkspaceClient, workspaceSocketName} from './dsh-workspace-link.mjs';
import {developerRequest, developerEventThread, forwardDeveloperEvents} from './developer-session-link.mjs';
import {agentFeedbackRequest, workspaceFeedback} from './agent-feedback-api.mjs';
import {acknowledgeAllWorkspaceAlarms, acknowledgeWorkspaceAlarm, emitWorkspaceAlarm, listWorkspaceAlarms, writeAlarmPolicy} from './goal-alarm-policy.mjs';
import {permitsBinding, readWriteBindings} from './goal-relay-allowlist.mjs';
import {isWriteMode, parseInstanceConfig, parseModelConfig, parseRelayConfig, publicConfig, stateDirectory, validateName} from './goal-instance-config.mjs';

const exec = promisify(execFile);
const WEB = fileURLToPath(new URL('../goal-console/', import.meta.url));
const ID = /^(?:legacy|[a-f0-9]{32})$/;
const SESSION = 'sweet_goal_console';
// The server-side session has no expiry. Use the largest broadly supported
// persistent-cookie lifetime and refresh it on every authenticated request;
// browsers that apply a shorter cap still receive a fresh cookie when opened.
const SESSION_MAX_AGE = 2147483647;
const HASH = value => createHash('sha256').update(value).digest();
const fail = (status, message) => { throw Object.assign(Error(message), {status}); };
const active = value => ['active', 'activating', 'reloading', 'deactivating'].includes(value);
const resource = { '/': ['index.html', 'text/html; charset=utf-8'], '/console.js': ['console.js', 'text/javascript; charset=utf-8'],
  '/console.css': ['console.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'], '/favicon.ico': ['favicon.ico', 'image/x-icon'] };
const workspaceResource = {
  '/': ['workspace.html', 'text/html; charset=utf-8'],
  '/workspace.css': ['workspace.css', 'text/css; charset=utf-8'],
  '/workspace.js': ['workspace.js', 'text/javascript; charset=utf-8'],
  '/model-picker.js': ['model-picker.js', 'text/javascript; charset=utf-8'],
  '/chart-activity.js': ['chart-activity.js', 'text/javascript; charset=utf-8'],
  '/event-ledger.js': ['event-ledger.js', 'text/javascript; charset=utf-8'],
  '/device-panels.js': ['device-panels.js', 'text/javascript; charset=utf-8'],
  '/device-watch.js': ['device-watch.js', 'text/javascript; charset=utf-8'],
  '/device-chart.js': ['device-chart.js', 'text/javascript; charset=utf-8'],
  '/glucose-prediction.js': ['glucose-prediction.js', 'text/javascript; charset=utf-8'],
  '/trend-forecast.js': ['trend-forecast.js', 'text/javascript; charset=utf-8'],
  '/predict-panel.js': ['predict-panel.js', 'text/javascript; charset=utf-8'],
  '/session-timeline.js': ['session-timeline.js', 'text/javascript; charset=utf-8'],
  '/developer-sessions.js': ['developer-sessions.js', 'text/javascript; charset=utf-8'],
  '/developer-sessions.css': ['developer-sessions.css', 'text/css; charset=utf-8'],
  '/alarm-client.js': ['alarm-client.js', 'text/javascript; charset=utf-8'],
  '/slash-commands.js': ['slash-commands.js', 'text/javascript; charset=utf-8'],
  '/voice-input.js': ['voice-input.js', 'text/javascript; charset=utf-8'],
  '/message-enhancer.js': ['message-enhancer.js', 'text/javascript; charset=utf-8'],
  '/permission-control.js': ['permission-control.js', 'text/javascript; charset=utf-8'],
  '/quick-drawer.js': ['quick-drawer.js', 'text/javascript; charset=utf-8'],
  '/workspace-diagnostics.js': ['workspace-diagnostics.js', 'text/javascript; charset=utf-8'],
  '/workspace-feedback.js': ['workspace-feedback.js', 'text/javascript; charset=utf-8'],
  '/skills-panel.js': ['skills-panel.js', 'text/javascript; charset=utf-8'],
  '/message-markdown.js': ['message-markdown.js', 'text/javascript; charset=utf-8'],
  '/vendor/chat-markdown-parser.js': ['../node_modules/marked/lib/marked.esm.js', 'text/javascript; charset=utf-8'],
  '/chat-markdown.css': ['chat-markdown.css', 'text/css; charset=utf-8'],
};
const readJSON = async (file, fallback) => {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
};
const unitName = id => id === 'legacy' ? 'sweet-goal-agent.service' : `sweet-goal-agent@${id}.service`;

export const systemUnits = {
  async statusMany(ids) {
    if (!ids.length) return new Map();
    const {stdout} = await exec('/usr/bin/systemctl', ['--user', 'show', ...ids.map(unitName),
      '-p', 'Id', '-p', 'ActiveState', '-p', 'SubState', '-p', 'UnitFileState', '-p', 'MainPID', '-p', 'NRestarts'],
    {timeout: 6000});
    const states = parseUnitStates(stdout);
    return new Map(ids.map(id => {
      const status = states.get(unitName(id));
      if (!status) fail(503, '无法读取进程状态');
      return [id, status];
    }));
  },
  async status(id) {
    const {stdout} = await exec('/usr/bin/systemctl', ['--user', 'show', unitName(id),
      '-p', 'ActiveState', '-p', 'SubState', '-p', 'UnitFileState', '-p', 'MainPID', '-p', 'NRestarts'],
    {timeout: 6000});
    const p = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    if (!p.ActiveState) fail(503, '无法读取进程状态');
    return {state: p.ActiveState, detail: p.SubState, enabled: ['enabled', 'enabled-runtime'].includes(p.UnitFileState),
      pid: Number(p.MainPID) || null, restarts: Number(p.NRestarts) || 0};
  },
  async control(id, action) {
    const command = action === 'start' ? 'enable' : 'disable';
    try {await exec('/usr/bin/systemctl', ['--user', command, '--now', unitName(id)], {timeout: 45000});}
    catch {fail(503, '系统未完成操作，请刷新进程状态');}
  },
};

export async function testRelayConnection(relay, fetcher = fetch, {requireIdentity = false} = {}) {
  const endpoint = relay.baseUrl + '/api/v1/device/' + encodeURIComponent(relay.deviceId) + '/status';
  try {
    const response = await fetcher(endpoint, {headers: {'X-AI-Key': relay.aiKey, Accept: 'application/json'},
      redirect: 'error', signal: AbortSignal.timeout(15000)});
    if (!response.ok) fail(422, '中转站返回 HTTP ' + response.status + '，请核对服务地址、设备 ID 和 AI Key');
    const data = (await response.json());
    if (data?.status !== 'ok' || !data.data || typeof data.data !== 'object' ||
        Array.isArray(data.data) || ((requireIdentity || data.data.device_id != null) &&
          data.data.device_id !== relay.deviceId)) fail(422, '中转站返回了无效的设备状态');
    return {online: data.data.offline === true ? false : data.data.offline === false ? true : null};
  } catch (error) {
    if (error.status === 422) throw error;
    fail(422, '无法连接中转站，请核对服务地址和网络后重试');
  }
}

async function providerRequest(url, model, method, body, fetcher = fetch) {
  try {
    const response = await fetcher(url, {method, headers: {Authorization: 'Bearer ' + model.apiKey,
      'Content-Type': 'application/json', Accept: 'application/json'}, redirect: 'error',
    signal: AbortSignal.timeout(method === 'GET' ? 18000 : 35000), ...(body ? {body: JSON.stringify(body)} : {})});
    if (!response.ok) fail(422, '模型服务返回 HTTP ' + response.status + '，请核对地址、Key 或模型名');
    return await response.json();
  } catch (error) {
    if (error.status === 422) throw error;
    fail(422, '无法连接模型服务，或服务未返回有效 JSON');
  }
}
export async function testModelConnection(model, fetcher) {
  const data = await providerRequest(model.baseUrl + '/chat/completions', model, 'POST', {
    model: model.model, messages: [{role: 'user', content: 'Reply OK only.'}], max_tokens: 2048, stream: false,
  }, fetcher);
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'length' || typeof choice?.message?.content !== 'string' || !choice.message.content.trim()) {
    fail(422, '模型没有返回完整正文，原配置未更改');
  }
}
export async function listAvailableModels(model, fetcher) {
  const data = await providerRequest(model.baseUrl + '/models', model, 'GET', null, fetcher);
  const ids = (Array.isArray(data?.data) ? data.data : []).map(item => item?.id)
    .filter(id => typeof id === 'string' && id.trim() && id.length <= 128 && !/(image|audio|realtime|transcri|speech|tts)/i.test(id));
  if (!ids.length) fail(422, '服务未返回可用的对话模型，请核对服务地址和 Key。');
  return [...new Set(ids)].sort().slice(0, 500);
}

const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const ASR_SYSTEM_PROMPT = '你是精确的语音转写器（ASR）。只输出音频中真实听到的原话文本，保留口述的数字与单位（如 U、克、mmol/L）。严禁寒暄、解释、加前缀或编造音频中没有的内容。若音频为静音、纯噪音或没有清晰人声，只输出 [空]。';

function wavHasSpeechEnergy(bytes, minPeakInt16 = 260) {
  if (bytes.length < 46) return false;
  // Locate 'data' subchunk safely (standard PCM WAV starts at 44, scan if extra chunks exist)
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === 'data') {
      const start = offset + 8;
      const end = Math.min(bytes.length, start + size);
      for (let i = start; i + 1 < end; i += 2) {
        if (Math.abs(bytes.readInt16LE(i)) >= minPeakInt16) return true;
      }
      return false;
    }
    offset += 8 + size + (size % 2);
  }
  return true;
}

export async function transcribeAudio({data, format = 'wav'}, model, fetcher = fetch) {
  if (typeof data !== 'string' || !data.trim()) fail(400, '缺少语音数据');
  const cleanB64 = data.replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  const bytes = Buffer.from(cleanB64, 'base64');
  if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) fail(400, '语音时长过长或音频为空（上限 6MB）');
  const isWav = bytes.length >= 44 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
  const fmt = isWav ? 'wav' : (['mp3', 'wav'].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : null);
  if (!fmt) fail(400, '仅支持 WAV/MP3 格式音频');
  const baseUrl = String(model?.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(model?.apiKey || '');
  const asrModel = String(model?.model || process.env.SWEET_ASR_MODEL || 'qwen3.8-omni-flash');
  if (!baseUrl || !apiKey) fail(503, '服务端未配置语音转写模型');
  if (isWav && !wavHasSpeechEnergy(bytes)) return {text: '', model: asrModel};
  const response = await fetcher(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      model: asrModel,
      enable_thinking: false,
      temperature: 0,
      max_tokens: 512,
      stream: false,
      messages: [
        {role: 'system', content: ASR_SYSTEM_PROMPT},
        {
          role: 'user',
          content: [
            {type: 'input_audio', input_audio: {data: `data:audio/${fmt};base64,${cleanB64}`, format: fmt}},
            {type: 'text', text: '转写这段语音。'},
          ],
        },
      ],
    }),
  });
  if (!response.ok) fail(502, `语音转写服务返回 HTTP ${response.status}`);
  const body = await response.json();
  const raw = String(body?.choices?.[0]?.message?.content ?? '').trim();
  const cleaned = raw
    .replace(/^(?:好的[，,。]?\s*)?(?:这是(?:对您提供的)?音频的(?:逐字)?转写|转写结果|语音内容)[：:]\s*/g, '')
    .replace(/^\[空\]$|^（无语音）$|^\(无语音\)$/g, '')
    .replace(/^[“"「『]+|[”"」』]+$/g, '')
    .trim();
  return {text: cleaned, model: asrModel};
}

const PUBLIC_PREFIX = '/agent-console';
export function createGoalConsole({root, accessKey, units = systemUnits, probeRelay = testRelayConnection,
  probeModel = testModelConnection, modelsFor = listAvailableModels, transcribe = transcribeAudio, publicHost, dshHome,
  publicPrefix = PUBLIC_PREFIX, workspaceOnly = false, nativeAgents, codeEdits, developerSessions, agentFeedback}) {
  if (typeof accessKey !== 'string' || !/^[a-f0-9]{64}$/.test(accessKey)) throw Error('Invalid console access key');
  const keyHash = HASH(accessKey);
  const dsh = dshHome ? dshWorkspaceClient(path.join(dshHome, workspaceSocketName)) : null;
  const workspaceLive = dsh ? createGoalLive(dsh.snapshot, {event: 'workspace', interval: 1400}) : null;
  const consoleUsers = createConsoleUsers(root);
  const platformRelay = createPlatformRelay(root);
  const skillManager = createSkillManager({
    skillsDir: path.join(root, 'native-runtime', 'skills'),
    bundledSkillsDir: path.join(root, 'native-runtime', 'skill-source', 'skills'),
    mirrorSkillsDir: path.join(root, 'native-dsh-20261202-w1dcifcd', 'harness', 'skills'),
  });
  const BUILTIN_ADMIN = Object.freeze({id: 'admin', username: 'admin', displayName: '管理员', role: 'admin', builtIn: true});
  const isAdmin = actor => actor?.role === 'admin';
  const requireAdmin = actor => { if (!isAdmin(actor)) fail(403, '仅管理员可执行此操作'); };
  const canAccessWorkspace = (actor, ws) => isAdmin(actor) || Boolean(ws?.ownerId && ws.ownerId === actor?.id);
  async function requireWorkspaceAccess(actor, workspaceId) {
    const ws = await nativeAgents.workspace(workspaceId);
    if (!canAccessWorkspace(actor, ws)) fail(403, '无权访问该工作区');
    return ws;
  }
  async function requireAgentAccess(actor, agentId) {
    const agent = await nativeAgents.describe(agentId);
    await requireWorkspaceAccess(actor, agent.workspaceId);
    return agent;
  }
  async function validateOwnerId(ownerId) {
    if (ownerId === null || ownerId === '') return null;
    if (typeof ownerId !== 'string') fail(400, '工作区归属用户格式无效');
    const user = await consoleUsers.get(ownerId.trim());
    if (!user) fail(400, '指定的归属用户不存在');
    return user.id;
  }
  async function saveWorkspaceImage(workspaceId, body) {
    const {data, mediaType, name} = body?.image ?? {};
    const bytes = typeof data === 'string' && Buffer.from(data, 'base64');
    const detected = bytes && (bytes.subarray(0,3).equals(Buffer.from([255,216,255])) ? 'image/jpeg' :
      bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png' :
      ['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6)) ? 'image/gif' :
      bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP' ? 'image/webp' : null);
    if (!detected || mediaType !== detected || bytes.length > 12*1024*1024) fail(400, '图片格式或大小无效');
    return nativeAgents.saveMeal(workspaceId, {requestId: body.requestId, food: String(name || '图片').trim().slice(0,180) || '图片',
      eatenAt: body.uploadedAt, imageType: detected, sha256: createHash('sha256').update(bytes).digest('hex')}, bytes);
  }
  async function enrichWorkspaces(list, actor) {
    const visible = list.filter(ws => canAccessWorkspace(actor, ws));
    if (!isAdmin(actor)) return visible;
    const byId = new Map((await consoleUsers.list()).map(u => [u.id, u]));
    return visible.map(ws => {
      const owner = ws.ownerId ? byId.get(ws.ownerId) : null;
      return {...ws, ownerUsername: owner?.username ?? null, ownerDisplayName: owner?.displayName ?? null};
    });
  }
  const nativeClients = new Map();
  async function workspaceFor(agentId, actor) {
    if (!nativeAgents) return {client: dsh, events: workspaceLive};
    if (!agentId) {
      const allowedWs = new Set((await nativeAgents.workspaces()).filter(ws => canAccessWorkspace(actor, ws)).map(ws => ws.id));
      const available = (await nativeAgents.list()).filter(a => allowedWs.has(a.workspaceId));
      if (available.length > 1) fail(400, '请选择要进入的助手');
      agentId = available[0]?.id;
    }
    if (!agentId) fail(404, 'Agent 不存在');
    const agent = await requireAgentAccess(actor, agentId);
    if (!agent.ready) fail(503, agent.enabled ? 'Agent 正在启动' : 'Agent 已暂停');
    if (!nativeClients.has(agentId)) {
      const client = dshWorkspaceClient(path.join(nativeAgents.home(agentId), workspaceSocketName));
      nativeClients.set(agentId, {client, events: createGoalLive(client.snapshot, {event: 'workspace', interval: 1400})});
    }
    return {...nativeClients.get(agentId), agent};
  }
  const sessions = new Map();
  const sessionFile = path.join(root, 'console-sessions.json');
  let sessionStore = Promise.resolve();
  const loadSessions = async () => {
    const rows = await readJSON(sessionFile, []);
    if (!Array.isArray(rows)) fail(503, '登录状态存储格式无效');
    for (const row of rows.slice(-100)) {
      if (typeof row === 'string' && /^[a-f0-9]{64}$/.test(row)) {
        sessions.set(row, {userId: 'admin', role: 'admin'});
      } else if (row && /^[a-f0-9]{64}$/.test(row.tokenHash)) {
        sessions.set(row.tokenHash, {userId: row.userId ?? 'admin', role: row.role ?? 'admin'});
      }
    }
  };
  const persistSessions = () => {
    const rows = [...sessions.entries()].slice(-100).map(([tokenHash, info]) => ({
      tokenHash, userId: info.userId ?? 'admin', role: info.role ?? 'admin',
    }));
    return sessionStore = sessionStore.catch(() => {}).then(() => atomicWrite(sessionFile, JSON.stringify(rows) + '\n'));
  };
  async function revokeUserSessions(userId) {
    let changed = false;
    for (const [tokenHash, info] of sessions) {
      if (info.userId === userId) { sessions.delete(tokenHash); changed = true; }
    }
    if (changed) await persistSessions();
  }
  async function resolveActor(sessionHash) {
    const info = sessions.get(sessionHash);
    if (!info) return null;
    if (info.userId === 'admin') return BUILTIN_ADMIN;
    const user = await consoleUsers.get(info.userId);
    if (!user || !user.enabled) {
      sessions.delete(sessionHash);
      await persistSessions();
      return null;
    }
    return user;
  }
  const sessionsReady = loadSessions();
  const registry = path.join(root, 'instances');
  const loadBindings = async () => {
    try {return await readWriteBindings(path.join(root, 'relay-write-bindings.json'));}
    catch {fail(503, '写入白名单暂时无法读取，不能启用写入权限');}
  };
  const permits = bindings => relay => permitsBinding(bindings, relay);
  const effectiveConfig = (config, bindings) => config.relay
    ? {...config, relay: {...config.relay, mode: permitsBinding(bindings, config.relay) ? 'write' : 'read'}} : config;
  const files = id => {
    if (!ID.test(id)) fail(404, 'Agent 不存在');
    const dir = id === 'legacy' ? root : path.join(registry, id);
    return {dir, entry: path.join(dir, id === 'legacy' ? 'console-agent.json' : 'instance.json'),
      config: path.join(dir, 'goal.json'), state: path.join(dir, 'state')};
  };
  const get = async id => {
    const info = files(id);
    const config = await readJSON(info.config, null);
    const meta = await readJSON(info.entry, id === 'legacy' ? {name: '默认决策 Agent'} : null);
    if (!config || !meta) fail(404, 'Agent 不存在');
    return {info, config, meta};
  };
  const ids = async () => {
    await mkdir(registry, {recursive: true, mode: 0o700});
    const names = (await readdir(registry, {withFileTypes: true})).filter(i => i.isDirectory() && /^[a-f0-9]{32}$/.test(i.name));
    const items = [];
    if ((await readJSON(files('legacy').config, null))) items.push('legacy');
    for (const item of names) if (await readJSON(files(item.name).entry, null)) items.push(item.name);
    return items;
  };
  const summaryCache = new Map();
  const cachedState = async (id, file) => {
    let index;
    try {
      const info = await stat(file);
      index = file + ':' + info.ino + ':' + info.size + ':' + info.mtimeMs;
    } catch (error) { if (error.code === 'ENOENT') { summaryCache.delete(id); return {}; } throw error; }
    const current = summaryCache.get(id);
    if (current?.index === index) return current.state;
    const {nextPeriodicAt, extraWake, runs} = await readJSON(file, {});
    const last = runs?.at(-1);
    const state = {nextPeriodicAt, extraWake, runs: last ? [Object.fromEntries(
      ['id', 'status', 'reason', 'startedAt', 'scheduledAt', 'finishedAt', 'stage'].map(key => [key, last[key]]))] : []};
    summaryCache.set(id, {index, state});
    return state;
  };
  const describe = async (id, detail = false, cachedSystem, bindings) => {
    const {info, config, meta} = await get(id);
    const settings = publicConfig(effectiveConfig(config, bindings ?? await loadBindings()));
    const system = cachedSystem ?? await units.status(id);
    const stateFile = path.join(stateDirectory(info.state, config.stateRevision), 'goal.json');
    const state = detail ? await readJSON(stateFile, {}) : await cachedState(id, stateFile);
    const runs = (state.runs ?? []).slice(-20).reverse();
    const brief = run => ({
      id: run.id, status: run.status === 'running' && !active(system.state) ? 'interrupted' : run.status,
      reason: run.reason, startedAt: run.startedAt, scheduledAt: run.scheduledAt, finishedAt: run.finishedAt, stage: run.stage,
    });
    return {id, name: meta.name, system, intervalMinutes: config.intervalMinutes,
      modelName: config.model.model, relayMode: settings.relay.mode,
      nextPeriodicAt: active(system.state) ? state.nextPeriodicAt ?? null : null,
      extraWake: active(system.state) ? state.extraWake ?? null : null,
      lastRun: runs.length ? brief(runs[0]) : null,
      ...(detail ? {config: settings, runs: runs.map(run => ({...brief(run), text: run.text ?? '',
        ...(run.error ? {error: errorDetail({code: run.error.kind, message: run.error.message}, run.error.stage,
          [config.model?.apiKey, config.relay?.aiKey, config.nightscout?.apiToken])} : {}),
        actions: (run.simulationActions ?? []).map(action => ({tool: action.tool, status: action.receipt?.status,
          operationId: action.receipt?.operationId}))}))} : {})};
  };
  // One writer serializes access, especially checking and enabling the only
  // writer allowed for a virtual device, including units enabled for reboot.
  let working = Promise.resolve();
  const exclusive = task => {
    const next = working.then(task);
    working = next.catch(() => {});
    return next;
  };
  const journalBlocked = async (info, relay, requireIndexed) => {
    const directory = path.join(info.state, 'action-journal');
    let names;
    try { names = await readdir(directory); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    for (const name of names.filter(name => /^[a-f0-9]{64}$/.test(name))) {
      if (requireIndexed && names.includes(name + '.key')) continue;
      const record = await readJSON(path.join(directory, name), {});
      if (record.deviceId !== relay.deviceId || (record.identity && record.identity !== JSON.stringify([relay.baseUrl, relay.deviceId]))) continue;
      if (record.state !== 'receipt' || !['failed', 'succeeded'].includes(record.receipt?.status) ||
          record.receipt?.errorCode === 'execution_status_unknown') return true;
    }
    return false;
  };
  const reserveSimulator = async (id, config) => {
    if (!isWriteMode(config.relay)) return;
    const bindings = await loadBindings();
    if (await journalBlocked(files(id), config.relay, true)) fail(409, '此 Agent 的旧操作日志里有未核对回执，不能安全恢复写入');
    for (const other of await ids()) if (id !== other) {
      const {config: existing, meta, info} = await get(other);
      if (existing.relay && permitsBinding(bindings, existing.relay) && existing.relay.baseUrl === config.relay.baseUrl &&
          existing.relay.deviceId === config.relay.deviceId) {
        const status = await units.status(other);
        if (active(status.state) || status.enabled) fail(409, '此虚拟设备已有写入进程：' + meta.name);
      }
      if (await journalBlocked(info, config.relay, false)) fail(409, '已有待核对的操作，不能移交写入：' + meta.name);
    }
  };
  const persistConfig = async (id, config) => {
    const info = files(id);
    // A changed input gets a fresh decision session, not a fresh action journal.
    await mkdir(info.state, {recursive: true, mode: 0o700});
    config.stateRevision = randomBytes(16).toString('hex');
    await atomicWrite(info.config, JSON.stringify(config, null, 2) + '\n');
  };
  const listAgents = async () => {
    const current = await ids();
    const systems = await units.statusMany?.(current);
    const bindings = await loadBindings();
    return {agents: await Promise.all(current.map(id => describe(id, false, systems?.get(id), bindings)))};
  };
  const live = createGoalLive(listAgents);
  const failedLogins = new Map();
  const staticAssetCache = new Map();
  return http.createServer({
    requestTimeout: 60000, headersTimeout: 15000, maxHeaderSize: 8192,
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
    const send = (status, data) => {
      const json = Buffer.from(JSON.stringify(data));
      if (acceptsGzip && json.length >= 1024) {
        const gz = gzipSync(json, {level: 6});
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          'Content-Length': String(gz.length),
        });
        return res.end(gz);
      }
      res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(json.length)});
      res.end(json);
    };
    const payload = async (limit=65536) => {
      if (req.headers['content-type'] !== 'application/json') fail(400, '需要 JSON 请求');
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>limit)fail(413,'请求过大');chunks.push(chunk);}
      const raw=Buffer.concat(chunks).toString('utf8');
      try { return JSON.parse(raw); } catch { fail(400, '请求格式无效'); }
    };
    try {
      const host = req.headers.host;
      const isPublic = Boolean(publicHost && host === publicHost);
      if ((!isPublic && !/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host ?? '')) ||
          (isPublic && req.headers['x-forwarded-proto'] !== 'https')) fail(403, '此工作台仅限受信任的 HTTPS 或本机转发入口');
      const origin = (isPublic ? 'https://' : 'http://') + host;
      const sessionCookie = workspaceOnly ? SESSION + '-sim' : SESSION;
      const cookieName = isPublic ? '__Secure-' + sessionCookie : sessionCookie;
      const cookieAttrs = 'HttpOnly; SameSite=Strict; Path=' + (isPublic ? publicPrefix + '/; Secure' : '/');
      const method = req.method;
      const requestURL = new URL(req.url, origin);
      const requestPath = requestURL.pathname;
      if (isPublic && !requestPath.startsWith(publicPrefix + '/')) fail(404, '路径不存在');
      const route = isPublic ? requestPath.slice(publicPrefix.length) : requestPath;
      if (['/legacy', '/legacy/'].includes(route) || (dsh && ['/console.css', '/console.js'].includes(route))) {
        fail(404, '路径不存在');
      }
      const font = dsh && /^\/fonts\/kai-1\.7\.0\/(?:font\.css|files\/lxgwwenkaigbscreenr-subset-\d{1,3}\.woff2)$/.test(route);
      if (workspaceOnly && !font && !Object.hasOwn(workspaceResource, route) &&
          !['/favicon.svg', '/favicon.ico', '/api/login', '/api/logout', '/api/me', '/api/dsh', '/api/dsh/live', '/api/dsh/message', '/api/dsh/device', '/api/dsh/history', '/api/dsh/day', '/api/dsh/persona'].includes(route)) {
        fail(404, '路径不存在');
      }
      const asset = font ? [route.slice(1), route.endsWith('.woff2') ? 'font/woff2' : 'text/css; charset=utf-8']
        : dsh && Object.hasOwn(workspaceResource, route) ? workspaceResource[route]
        : Object.hasOwn(resource, route) ? resource[route] : null;
      if (method === 'GET' && asset) {
        const [file, type] = asset;
        const fullPath = path.join(WEB, file);
        const st = await stat(fullPath);
        const isWorkspaceRoot = Boolean(dsh && route === '/');
        let authVariant = 'static';
        if (isWorkspaceRoot) {
          await sessionsReady;
          const reqCookie = (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.split('=')[1];
          const reqHash = reqCookie && HASH(reqCookie).toString('hex');
          const reqActor = reqHash ? await resolveActor(reqHash) : null;
          authVariant = reqActor ? 'auth' : 'guest';
        }
        const cacheKey = `${fullPath}:${workspaceOnly && route === '/' ? 'sim' : 'live'}:${authVariant}`;
        let cached = staticAssetCache.get(cacheKey);
        if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          let rawBuf;
          if (isWorkspaceRoot) {
            let html = await readFile(fullPath, 'utf8');
            if (workspaceOnly) {
              html = html
                .replace('Sweet Agent · 会话工作台', 'Sweet Agent · 仿真工作台')
                .replace('<h1>进入工作台</h1>', '<h1>进入仿真工作台</h1>');
            }
            if (authVariant === 'guest') {
              // Instant first-paint login screen on unauthenticated cold mobile visits (zero wait for JS/401!)
              html = html
                .replace('<div id="boot-state" class="boot-state">', '<div id="boot-state" class="boot-state" hidden>')
                .replace('<section id="login" class="login" hidden>', '<section id="login" class="login" data-initial-auth="guest">');
            } else {
              html = html.replace('<section id="login" class="login" hidden>', '<section id="login" class="login" data-initial-auth="auth" hidden>');
            }
            rawBuf = Buffer.from(html);
          } else {
            rawBuf = await readFile(fullPath);
          }
          const compressible = /^(?:text\/|application\/javascript|image\/svg\+xml)/.test(type) && rawBuf.length >= 1024;
          const gzBuf = compressible ? gzipSync(rawBuf, {level: 6}) : null;
          const etag = '"' + createHash('sha1').update(rawBuf).digest('base64url').slice(0, 16) + '"';
          cached = {mtimeMs: st.mtimeMs, size: st.size, raw: rawBuf, gz: gzBuf, etag};
          if (staticAssetCache.size > 256) staticAssetCache.clear();
          staticAssetCache.set(cacheKey, cached);
        }
        const immutable = !isWorkspaceRoot && (font || requestURL.searchParams.has('v') || route.startsWith('/vendor/') || route === '/favicon.svg' || route === '/favicon.ico');
        res.setHeader('Cache-Control', isWorkspaceRoot ? 'private, no-store' : (immutable ? 'public, max-age=31536000, immutable' : 'no-cache'));
        if (!isWorkspaceRoot) {
          res.setHeader('ETag', cached.etag);
          if (req.headers['if-none-match'] === cached.etag) {
            res.writeHead(304);
            return res.end();
          }
        }
        if (acceptsGzip && cached.gz) {
          res.writeHead(200, {
            'Content-Type': type,
            'Content-Encoding': 'gzip',
            'Vary': 'Accept-Encoding',
            'Content-Length': String(cached.gz.length),
          });
          return res.end(cached.gz);
        }
        res.writeHead(200, {'Content-Type': type, 'Content-Length': String(cached.raw.length)});
        return res.end(cached.raw);
      }
      if (method !== 'GET' && (req.headers.origin !== origin || req.headers['x-sweet-console'] !== '1')) {
        fail(403, '请求来源无法验证');
      }
      const now = Date.now();
      await sessionsReady;
      const cookie = (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.split('=')[1];
      const sessionHash = cookie && HASH(cookie).toString('hex');
      if (method === 'POST' && route === '/api/login') {
        for (const [ip, record] of failedLogins) if (record.until <= now) failedLogins.delete(ip);
        const ip = isPublic ? String(req.headers['cf-connecting-ip'] ?? 'public').slice(0, 64) : 'local';
        const failed = failedLogins.get(ip) ?? {count: 0, until: now + 600000};
        if (failed.count >= 10) fail(429, '尝试次数过多，请稍后重试');
        const body = await payload();
        let actor = null;
        if (typeof body?.username === 'string' && body.username.trim()) {
          actor = await consoleUsers.authenticate(body.username, body.password);
          if (!actor) {
            if (failedLogins.size >= 1024) failedLogins.delete(failedLogins.keys().next().value);
            failedLogins.set(ip, {...failed, count: failed.count + 1});
            fail(401, '用户名或密码不正确，或账号已停用');
          }
        } else {
          if (!timingSafeEqual(HASH(typeof body?.key === 'string' ? body.key.trim() : ''), keyHash)) {
            if (failedLogins.size >= 1024) failedLogins.delete(failedLogins.keys().next().value);
            failedLogins.set(ip, {...failed, count: failed.count + 1});
            fail(401, '访问密钥不正确');
          }
          actor = BUILTIN_ADMIN;
        }
        failedLogins.delete(ip);
        if (sessions.size >= 100) sessions.delete(sessions.keys().next().value);
        const token = randomBytes(32).toString('hex');
        sessions.set(HASH(token).toString('hex'), {userId: actor.id, role: actor.role});
        await persistSessions();
        res.setHeader('Set-Cookie', `${cookieName}=${token}; ${cookieAttrs}; Max-Age=${SESSION_MAX_AGE}`);
        // Bundle initial catalog + default agent snapshot directly into /api/login so cold mobile login
        // transitions straight into live chat in a SINGLE network round-trip!
        const bootstrap = {};
        if (dsh && body?.bootstrap !== false) {
          try {
            if (nativeAgents) {
              const [allWs, allAgents] = await Promise.all([nativeAgents.workspaces(), nativeAgents.list()]);
              const visibleWs = await enrichWorkspaces(allWs, actor);
              const allowedIds = new Set(visibleWs.map(ws => ws.id));
              const visibleAgents = allAgents.filter(a => allowedIds.has(a.workspaceId));
              bootstrap.nativeCatalog = true;
              bootstrap.workspaces = visibleWs;
              bootstrap.agents = visibleAgents;
              const prefAgent = typeof body?.preferredAgent === 'string'
                ? visibleAgents.find(a => a.id === body.preferredAgent)
                : null;
              const targetWsId = (typeof body?.preferredWorkspace === 'string' && allowedIds.has(body.preferredWorkspace))
                ? body.preferredWorkspace
                : (prefAgent?.workspaceId ?? visibleWs[0]?.id);
              const wsAgents = visibleAgents.filter(a => a.workspaceId === targetWsId);
              const targetAgent = prefAgent
                ?? wsAgents.find(a => a.enabled !== false && a.ready)
                ?? wsAgents.find(a => a.enabled !== false)
                ?? null;
              if (targetAgent?.ready) {
                const {client} = await workspaceFor(targetAgent.id, actor);
                const snap = await Promise.race([
                  client.snapshot().catch(() => null),
                  new Promise(r => setTimeout(() => r(null), 2000)),
                ]);
                if (snap) {
                  bootstrap.initialAgentId = targetAgent.id;
                  bootstrap.initialSnapshot = snap;
                }
              }
            } else {
              bootstrap.nativeCatalog = false;
              const snap = await Promise.race([
                dsh.snapshot().catch(() => null),
                new Promise(r => setTimeout(() => r(null), 2000)),
              ]);
              if (snap) {
                bootstrap.initialAgentId = 'default';
                bootstrap.initialSnapshot = snap;
              }
            }
          } catch {}
        }
        return send(200, {ok: true, user: actor, ...bootstrap});
      }
      const actor = await resolveActor(sessionHash);
      if (!actor) fail(401, '请登录工作台');
      res.setHeader('Set-Cookie', `${cookieName}=${cookie}; ${cookieAttrs}; Max-Age=${SESSION_MAX_AGE}`);
      if (method === 'GET' && route === '/api/me') {
        return send(200, {user: actor});
      }
      if (method === 'POST' && route === '/api/logout') {
        sessions.delete(sessionHash);
        await persistSessions();
        res.setHeader('Set-Cookie', `${cookieName}=; ${cookieAttrs}; Max-Age=0`);
        return send(200, {ok: true});
      }
      if (route === '/api/users') {
        requireAdmin(actor);
        if (method === 'GET') {
          const users = await consoleUsers.list();
          const counts = new Map();
          if (nativeAgents) {
            for (const ws of await nativeAgents.workspaces()) {
              if (ws.ownerId) counts.set(ws.ownerId, (counts.get(ws.ownerId) ?? 0) + 1);
            }
          }
          return send(200, {users: users.map(u => ({...u, workspaceCount: counts.get(u.id) ?? 0}))});
        }
        if (method === 'POST') return send(201, {user: await consoleUsers.create(await payload())});
      }
      const userAction = route.match(/^\/api\/users\/(u_[a-f0-9]{16})\/(update|delete)$/);
      if (userAction && method === 'POST') {
        requireAdmin(actor);
        const [, uid, action] = userAction;
        if (action === 'update') {
          const {user, revokeSessions} = await consoleUsers.update(uid, await payload());
          if (revokeSessions) await revokeUserSessions(uid);
          return send(200, {user});
        }
        if (nativeAgents) {
          const owned = (await nativeAgents.workspaces()).filter(ws => ws.ownerId === uid);
          if (owned.length) fail(409, `该用户仍归属 ${owned.length} 个工作区，请先转移或清空归属后再删除`);
        }
        const removed = await consoleUsers.remove(uid);
        await revokeUserSessions(uid);
        return send(200, removed);
      }
      if (route === '/api/developer/sessions' || route.startsWith('/api/developer/sessions/')) {
        requireAdmin(actor);
        const eventThread = developerEventThread(route);
        if (method === 'GET' && eventThread) {
          const agent = requestURL.searchParams.get('agent') || undefined;
          return await forwardDeveloperEvents(developerSessions, eventThread, res, () => sessions.has(sessionHash), agent && agent !== 'codex' ? agent : undefined);
        }
        return send(...await developerRequest(developerSessions, route, method, requestURL.searchParams, payload));
      }
      if (route === '/api/dsh/feedback' || route.startsWith('/api/dsh/feedback/')) {
        requireAdmin(actor);
        if (!agentFeedback) fail(404, '此工作台未配置反馈处理');
        return send(...await agentFeedbackRequest(agentFeedback, route, method, requestURL.searchParams, payload));
      }
      if (route === '/api/platform-relay/config' || route === '/api/platform-relay/dashboard' ||
          route === '/api/platform-relay/devices' || route.startsWith('/api/platform-relay/devices/')) {
        requireAdmin(actor);
        if (route === '/api/platform-relay/config' && method === 'GET') {
          return send(200, await platformRelay.publicConfig());
        }
        if (route === '/api/platform-relay/config' && method === 'PUT') {
          return send(200, await platformRelay.saveConfig(await payload()));
        }
        if (route === '/api/platform-relay/dashboard' && method === 'GET') {
          const dash = await platformRelay.dashboard();
          const allWs = nativeAgents ? await nativeAgents.workspaces() : [];
          const normUrl = u => String(u || '').replace(/\/+$/, '');
          const relayUrl = normUrl(dash.baseUrl);
          const byDevice = new Map(allWs
            .filter(w => w.hasRelay && normUrl(w.baseUrl) === relayUrl)
            .map(w => [w.deviceId, {id: w.id, name: w.name}]));
          return send(200, {
            ...dash,
            devices: dash.devices.map(d => ({...d, boundWorkspace: byDevice.get(d.deviceId) ?? null})),
          });
        }
        if (route === '/api/platform-relay/devices' && method === 'POST') {
          return send(201, await platformRelay.registerDevice(await payload()));
        }
        const devMatch = route.match(/^\/api\/platform-relay\/devices\/([a-zA-Z0-9._-]{3,64})(?:\/(reset-key|reset-ai-key))?$/);
        if (devMatch) {
          const [, devId, action] = devMatch;
          if (!action && method === 'GET') return send(200, await platformRelay.deviceDetail(devId));
          if (!action && method === 'DELETE') return send(200, await platformRelay.deleteDevice(devId));
          if (action === 'reset-key' && method === 'POST') return send(200, await platformRelay.resetKey(devId, 'api'));
          if (action === 'reset-ai-key' && method === 'POST') return send(200, await platformRelay.resetKey(devId, 'ai'));
        }
      }
      if (route === '/api/skills') {
        if (method === 'GET') return send(200, await skillManager.list());
        if (method === 'POST') {
          requireAdmin(actor);
          const body = await payload(128 * 1024);
          return send(200, await skillManager.save(body?.id, body));
        }
      }
      const skillRoute = route.match(/^\/api\/skills\/([a-z0-9][a-z0-9-]{1,47})(?:\/(toggle|delete))?$/);
      if (skillRoute) {
        const [, sid, sub] = skillRoute;
        requireAdmin(actor);
        if (sub === 'toggle' && method === 'POST') {
          const body = await payload();
          return send(200, await skillManager.toggle(sid, body?.enabled));
        }
        if ((sub === 'delete' && method === 'POST') || (!sub && method === 'DELETE')) {
          return send(200, await skillManager.remove(sid));
        }
        if (!sub && (method === 'PUT' || method === 'POST')) {
          return send(200, await skillManager.save(sid, await payload(128 * 1024)));
        }
      }
      if (nativeAgents && route === '/api/native-workspaces/provision-relay' && method === 'POST') {
        return send(201, await nativeAgents.provisionRelay(await payload()));
      }
      if (nativeAgents && route === '/api/native-workspaces') {
        if (method === 'GET') return send(200, await enrichWorkspaces(await nativeAgents.workspaces(), actor));
        if (method === 'POST') {
          const body = await payload();
          const ownerId = isAdmin(actor) ? await validateOwnerId(body?.ownerId ?? null) : actor.id;
          const created = await nativeAgents.connect({...body, ownerId});
          const {defaultAgent, ...wsOnly} = created;
          const [enriched] = await enrichWorkspaces([wsOnly], actor);
          return send(201, {...enriched, ...(defaultAgent ? {defaultAgent} : {})});
        }
      }
      const feedbackIndex = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/feedback$/);
      if (nativeAgents && agentFeedback && feedbackIndex && method === 'GET') {
        requireAdmin(actor);
        const workspace = await nativeAgents.workspace(feedbackIndex[1]);
        return send(200, await workspaceFeedback(agentFeedback, workspace.id));
      }
      const advance = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/advance$/);
      if (nativeAgents && advance && method === 'POST') {
        await requireWorkspaceAccess(actor, advance[1]);
        return send(200, await nativeAgents.advanceClock(advance[1], await payload()));
      }
      const quickActionRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/quick-action$/);
      if (nativeAgents && quickActionRoute && method === 'POST') {
        await requireWorkspaceAccess(actor, quickActionRoute[1]);
        return send(200, await nativeAgents.quickAction(quickActionRoute[1], await payload(), actor));
      }
      const predictModelRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/prediction-model(\/fit)?$/);
      if (nativeAgents && predictModelRoute) {
        await requireWorkspaceAccess(actor, predictModelRoute[1]);
        if (!predictModelRoute[2] && method === 'GET') return send(200, await nativeAgents.getPredictionModel(predictModelRoute[1]));
        if (!predictModelRoute[2] && (method === 'PUT' || method === 'POST')) return send(200, await nativeAgents.updatePredictionModel(predictModelRoute[1], await payload(), actor));
        if (predictModelRoute[2] === '/fit' && method === 'POST') return send(200, await nativeAgents.fitPredictionModel(predictModelRoute[1]));
      }
      const simulateActionRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/simulate-action$/);
      if (nativeAgents && simulateActionRoute && method === 'POST') {
        await requireWorkspaceAccess(actor, simulateActionRoute[1]);
        return send(200, await nativeAgents.simulateAction(simulateActionRoute[1], await payload()));
      }
      const predictSessionRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/predict-session(?:\/(apply-profile|profile-status|dismiss-profile))?$/);
      if (nativeAgents && predictSessionRoute) {
        const [, wsId, subAction] = predictSessionRoute;
        await requireWorkspaceAccess(actor, wsId);
        if (!subAction && method === 'GET') return send(200, await nativeAgents.getPredictSession(wsId));
        if (!subAction && method === 'POST') return send(200, await nativeAgents.sendPredictSession(wsId, await payload(), actor));
        if (!subAction && method === 'DELETE') return send(200, await nativeAgents.clearPredictSession(wsId));
        if (subAction === 'apply-profile' && method === 'POST') return send(200, await nativeAgents.applyPredictProfileProposal(wsId, await payload(), actor));
        if (subAction === 'profile-status' && method === 'POST') return send(200, await nativeAgents.checkPredictProfileStatus(wsId, await payload(), actor));
        if (subAction === 'dismiss-profile' && method === 'POST') return send(200, await nativeAgents.dismissPredictProfileProposal(wsId, await payload()));
      }
      const meals = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/meals$/);
      if(nativeAgents && meals && method==='GET'){await requireWorkspaceAccess(actor,meals[1]);return send(200,await nativeAgents.listMeals(meals[1]));}
      if (nativeAgents && meals && method === 'POST') {
        await requireWorkspaceAccess(actor, meals[1]);
        return send(201, await saveWorkspaceImage(meals[1], await payload(17*1024*1024)));
      }
      const mealImage=route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/meals\/([a-f0-9-]{36})\/photo$/);
      if(nativeAgents && mealImage && method==='GET'){
        await requireWorkspaceAccess(actor,mealImage[1]);
        const image=await nativeAgents.mealImage(mealImage[1],mealImage[2]);
        res.writeHead(200,{'Content-Type':image[0]===137?'image/png':image[0]===71?'image/gif':image[0]===82?'image/webp':'image/jpeg','Cache-Control':'private, no-store'});return res.end(image);
      }
      const eventsRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/events(?:\/([a-f0-9-]{36})(?:\/(confirm))?)?$/);
      if (nativeAgents && eventsRoute) {
        await requireWorkspaceAccess(actor, eventsRoute[1]);
        if (method === 'GET' && !eventsRoute[2]) return send(200, await nativeAgents.listWorkspaceEvents(eventsRoute[1]));
        if (method === 'POST' && !eventsRoute[2]) return send(201, await nativeAgents.addWorkspaceEvent(eventsRoute[1], await payload()));
        if (method === 'POST' && eventsRoute[2] && eventsRoute[3] === 'confirm') {
          return send(200, await nativeAgents.confirmWorkspaceEvent(eventsRoute[1], eventsRoute[2]));
        }
        if (method === 'DELETE' && eventsRoute[2] && !eventsRoute[3]) return send(200, await nativeAgents.deleteWorkspaceEvent(eventsRoute[1], eventsRoute[2]));
      }
      const therapySkillsRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/therapy-skills(?:\/([a-z0-9][a-z0-9-]{1,47})(?:\/(toggle|delete))?)?$/);
      if (nativeAgents && therapySkillsRoute) {
        const [, wsId, skillId, sub] = therapySkillsRoute;
        await requireWorkspaceAccess(actor, wsId);
        const actorName = actor?.displayName || actor?.username || '用户';
        if (method === 'GET' && !skillId) return send(200, await nativeAgents.listTherapySkills(wsId));
        if (method === 'POST' && !skillId) return send(200, await nativeAgents.saveTherapySkill(wsId, await payload(128 * 1024), actorName));
        if (skillId && sub === 'toggle' && method === 'POST') {
          const body = await payload();
          return send(200, await nativeAgents.toggleTherapySkill(wsId, skillId, body?.enabled, actorName));
        }
        if (skillId && ((sub === 'delete' && method === 'POST') || (!sub && method === 'DELETE'))) {
          return send(200, await nativeAgents.deleteTherapySkill(wsId, skillId));
        }
        if (skillId && !sub && (method === 'PUT' || method === 'POST')) {
          return send(200, await nativeAgents.saveTherapySkill(wsId, {...(await payload(128 * 1024)), id: skillId}, actorName));
        }
      }
      const deviceOverview = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/device$/);
      if (nativeAgents && deviceOverview && method === 'GET') {
        await requireWorkspaceAccess(actor, deviceOverview[1]);
        const fresh = requestURL.searchParams.get('fresh') === '1';
        return send(200, await nativeAgents.deviceOverview(deviceOverview[1], {fresh}));
      }
      const manual = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/(manual|manual-status)$/);
      if (nativeAgents && manual && method === 'POST') {
        await requireWorkspaceAccess(actor, manual[1]);
        return send(200, await nativeAgents.workspaceManual(manual[1], await payload(), actor, manual[2] === 'manual-status'));
      }
      const diagnostic = route.match(/^\/api\/native-workspaces(?:\/([a-z0-9][a-z0-9-]{0,63}))?\/diagnostics$/);
      if (nativeAgents && diagnostic && method === 'POST') {
        if (diagnostic[1]) await requireWorkspaceAccess(actor, diagnostic[1]);
        return send(200, await nativeAgents.diagnose(diagnostic[1], await payload()));
      }
      const safetyLimits = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/safety-limits$/);
      if (nativeAgents && safetyLimits) {
        await requireWorkspaceAccess(actor, safetyLimits[1]);
        if (method === 'GET') return send(200, await nativeAgents.getSafetyLimits(safetyLimits[1]));
        if (method === 'POST') return send(200, await nativeAgents.updateSafetyLimits(safetyLimits[1], await payload()));
      }
      const workspaceAction = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/(settings|delete)$/);
      if (nativeAgents && workspaceAction && method === 'POST') {
        const [, id, action] = workspaceAction;
        await requireWorkspaceAccess(actor, id);
        if (action === 'delete') return send(200, await nativeAgents.deleteWorkspace(id));
        const body = await payload();
        if (Object.hasOwn(body ?? {}, 'ownerId')) {
          requireAdmin(actor);
          body.ownerId = await validateOwnerId(body.ownerId);
        }
        const updated = await nativeAgents.updateWorkspace(id, body);
        const [enriched] = await enrichWorkspaces([updated], actor);
        return send(200, enriched);
      }
      const alarmsRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/alarms$/);
      if (nativeAgents && alarmsRoute && method === 'GET') {
        await requireWorkspaceAccess(actor, alarmsRoute[1]);
        const alarmsDir = path.join(root, 'managed-native', 'alarms');
        return send(200, await listWorkspaceAlarms(alarmsDir, alarmsRoute[1]));
      }
      const alarmAckAll = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/alarms\/ack-all$/);
      if (nativeAgents && alarmAckAll && method === 'POST') {
        await requireWorkspaceAccess(actor, alarmAckAll[1]);
        const alarmsDir = path.join(root, 'managed-native', 'alarms');
        const actorName = actor?.displayName || actor?.username || '管理员';
        return send(200, await acknowledgeAllWorkspaceAlarms(alarmsDir, alarmAckAll[1], actorName));
      }
      const alarmAck = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/alarms\/(alm_[a-f0-9]{16})\/ack$/);
      if (nativeAgents && alarmAck && method === 'POST') {
        await requireWorkspaceAccess(actor, alarmAck[1]);
        const alarmsDir = path.join(root, 'managed-native', 'alarms');
        const actorName = actor?.displayName || actor?.username || '管理员';
        return send(200, await acknowledgeWorkspaceAlarm(alarmsDir, alarmAck[1], alarmAck[2], actorName));
      }
      const alarmPolicyRoute = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/alarm-policy(\/test)?$/);
      if (nativeAgents && alarmPolicyRoute) {
        await requireWorkspaceAccess(actor, alarmPolicyRoute[1]);
        const alarmsDir = path.join(root, 'managed-native', 'alarms');
        if (alarmPolicyRoute[2] === '/test' && method === 'POST') {
          return send(200, await emitWorkspaceAlarm(alarmsDir, alarmPolicyRoute[1], {
            source: 'test', severity: 'high', category: 'other',
            title: '测试告警通知', message: '这是一条来自工作台的告警测试消息。',
            actionRequired: '点击横幅上的「确认已处理」即可关闭本次测试告警。',
          }, {force: true}));
        }
        if (!alarmPolicyRoute[2] && (method === 'PUT' || method === 'POST')) {
          return send(200, {policy: await writeAlarmPolicy(alarmsDir, alarmPolicyRoute[1], await payload())});
        }
      }
      const writes = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/writes$/);
      const workspaceName = route.match(/^\/api\/native-workspaces\/([a-z0-9][a-z0-9-]{0,63})\/name$/);
      if (nativeAgents && workspaceName && method === 'POST') {
        await requireWorkspaceAccess(actor, workspaceName[1]);
        return send(200, await nativeAgents.renameWorkspace(workspaceName[1], await payload()));
      }
      if (nativeAgents && writes && method === 'GET') {
        await requireWorkspaceAccess(actor, writes[1]);
        const before = requestURL.searchParams.get('before');
        if (before && !/^\d{15}-[a-f0-9-]{36}$/.test(before)) fail(400, '无效的时间线游标');
        return send(200, await nativeAgents.writeHistory(writes[1], before, requestURL.searchParams.get('actor')));
      }
      if (nativeAgents && route === '/api/native-agents') {
        if (method === 'GET') {
          const allWs = await nativeAgents.workspaces();
          const allowedWs = new Set(allWs.filter(ws => canAccessWorkspace(actor, ws)).map(ws => ws.id));
          return send(200, (await nativeAgents.list()).filter(a => allowedWs.has(a.workspaceId)));
        }
        if (method === 'POST') {
          const body = await payload();
          await requireWorkspaceAccess(actor, body?.workspaceId);
          return send(201, await nativeAgents.create(body));
        }
      }
      const agentPermissions = route.match(/^\/api\/native-agents\/([a-z0-9][a-z0-9-]{0,63})\/permissions$/);
      if (nativeAgents && agentPermissions && method === 'POST') {
        await requireAgentAccess(actor, agentPermissions[1]);
        return send(200, await nativeAgents.setPermissions(agentPermissions[1], await payload()));
      }
      const agentName = route.match(/^\/api\/native-agents\/([a-z0-9][a-z0-9-]{0,63})\/name$/);
      if (nativeAgents && agentName && method === 'POST') {
        await requireAgentAccess(actor, agentName[1]);
        return send(200, await nativeAgents.renameAgent(agentName[1], await payload()));
      }
      if (codeEdits && route === '/api/code-edits' && method === 'POST') {
        requireAdmin(actor);
        return send(202, await codeEdits.submit(await payload()));
      }
      const codeEdit = route.match(/^\/api\/code-edits\/([a-f0-9]{32})(\/file)?$/);
      if (codeEdits && codeEdit && method === 'GET') {
        requireAdmin(actor);
        const [, id, file] = codeEdit;
        return send(200, file ? {contents: await codeEdits.file(id, requestURL.searchParams.get('path'))}
          : await codeEdits.status(id));
      }
      const agentLifecycleExtra = route.match(/^\/api\/native-agents\/([a-z0-9][a-z0-9-]{0,63})\/(refresh|clear)$/);
      if (nativeAgents && agentLifecycleExtra && method === 'POST') {
        await requireAgentAccess(actor, agentLifecycleExtra[1]);
        const [, id, op] = agentLifecycleExtra;
        return send(200, op === 'refresh' ? await nativeAgents.refresh(id) : await nativeAgents.clearSession(id));
      }
      const control = route.match(/^\/api\/native-agents\/([a-z0-9][a-z0-9-]{0,63})\/(start|stop|kill|delete)$/);
      if (nativeAgents && control && method === 'POST') {
        await requireAgentAccess(actor, control[1]);
        return send(200, await nativeAgents.control(control[1], control[2]));
      }
      if (dsh && (route === '/api/dsh' || route.startsWith('/api/dsh/'))) {
        const {client, events, agent} = await workspaceFor(requestURL.searchParams.get('agent'), actor);
        if (route === '/api/dsh' && method === 'GET') return send(200, await client.snapshot());
        if (route === '/api/dsh/persona' && method === 'GET') return send(200, await client.persona());
        if (route === '/api/dsh/compact' && method === 'POST') return send(200, await client.compact());
        if (route === '/api/dsh/goal' && method === 'POST') {
          const body = await payload();
          return send(200, await client.setGoal({...body, actor: actor?.displayName || actor?.username || '用户'}));
        }
        if (route === '/api/dsh/device' && method === 'GET') return send(200, await client.device());
        if (route === '/api/dsh/history' && method === 'GET') return send(200, await client.history(requestURL.searchParams.get('before')));
        if (route === '/api/dsh/day' && method === 'GET') return send(200, await client.day(requestURL.searchParams.get('date') ?? ''));
        if (route === '/api/dsh/manual' && method === 'POST') {
          const input = await payload();
          if (nativeAgents) {
            const workspace = await nativeAgents.workspace(agent.workspaceId);
            if (!workspace.manualTools?.some(spec => spec.name === input?.tool)) fail(403, '工作区未授权此手动操作');
          }
          return send(200, await client.manual(input));
        }
        if (route === '/api/dsh/manual-status' && method === 'POST') return send(200, await client.manualStatus(await payload()));
        if (route === '/api/dsh/live' && method === 'GET') {
          if (!events.subscribe(res, () => sessions.has(sessionHash))) fail(503, '实时连接已满');
          return;
        }
        if (route === '/api/dsh/message' && method === 'POST') {
          const body = await payload(52 * 1024 * 1024);
          if (Array.isArray(body?.images) && body.images.length) {
            if (!agent) fail(400, '请选择要保存图片的工作区');
            if (typeof body.text !== 'string' || body.text.length > 4000) fail(400, '消息格式无效');
            if (body.images.length > 6) fail(400, '单条消息最多附加 6 张图片');
            const imageIds = [];
            for (const img of body.images) {
              const imgId = typeof img?.id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(img.id)
                ? img.id : body.requestId;
              await saveWorkspaceImage(agent.workspaceId, {requestId: imgId, uploadedAt: body.uploadedAt, image: img});
              imageIds.push(imgId);
            }
            delete body.images;
            body.imageIds = imageIds;
          } else if (body?.image) {
            if (!agent) fail(400, '请选择要保存图片的工作区');
            if (typeof body.text !== 'string' || body.text.length > 4000) fail(400, '消息格式无效');
            await saveWorkspaceImage(agent.workspaceId, body);
            delete body.image;
            body.imageId = body.requestId;
          } else if (body?.imageId || body?.imageIds) fail(400, '请上传图片');
          return send(202, await client.submit(body));
        }
      }
      if (route === '/api/transcribe' && method === 'POST') {
        const body = await payload(9 * 1024 * 1024);
        const goalCfg = await readJSON(path.join(root, 'goal.json'), {});
        const asrModel = {
          baseUrl: process.env.SWEET_ASR_BASE_URL || goalCfg?.model?.baseUrl || '',
          apiKey: process.env.SWEET_ASR_API_KEY || goalCfg?.model?.apiKey || '',
          model: process.env.SWEET_ASR_MODEL || 'qwen3.8-omni-flash',
        };
        return send(200, await transcribe({data: body?.audio, format: body?.format}, asrModel));
      }
      requireAdmin(actor);
      if (method === 'GET' && route === '/api/agents/live') {
        if (!live.subscribe(res, () => sessions.has(sessionHash))) fail(503, '实时连接已满');
        return;
      }
      if (method === 'GET' && route === '/api/agents') return send(200, await listAgents());
      if (method === 'GET' && route === '/api/write-bindings') return send(200, {bindings: await loadBindings()});
      if (method === 'POST' && route === '/api/relay/test') {
        const relay = parseRelayConfig(await payload(), undefined, true, permits(await loadBindings()));
        if (!relay) fail(400, '请填写中转站配置');
        return send(200, {connection: await probeRelay(relay), mode: relay.mode});
      }
      if (method === 'POST' && ['/api/model/test', '/api/model/list'].includes(route)) {
        const list = route.endsWith('/list');
        const model = parseModelConfig(await payload(), undefined, {list});
        if (list) return send(200, {models: await modelsFor(model)});
        await probeModel(model);
        return send(200, {ok: true});
      }
      if (method === 'POST' && route === '/api/agents') {
        const body = await payload();
        const result = await exclusive(async () => {
          const name = validateName(body?.name);
          const id = randomBytes(16).toString('hex');
          const info = files(id);
          if ((await ids()).length >= 32) fail(409, '已达到 32 个 Agent 的管理上限');
          const config = parseInstanceConfig(body.config, undefined, {permits: permits(await loadBindings())});
          await probeModel(config.model);
          if (config.relay) await probeRelay(config.relay);
          await persistConfig(id, config);
          await atomicWrite(info.entry, JSON.stringify({name}));
          return describe(id, true);
        });
        return send(201, result);
      }
      const match = route.match(/^\/api\/agents\/([a-z0-9]+)(?:\/(name|config|relay|relay-test|model|model-test|model-list|start|stop))?$/);
      if (!match) fail(404, '路径不存在');
      const [, id, action] = match;
      if (method === 'GET' && !action) return send(200, await describe(id, true));
      if (method === 'PUT' && (action === 'name' || action === 'config')) {
        const body = await payload();
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          if (action === 'name') await atomicWrite(agent.info.entry, JSON.stringify({...agent.meta, name: validateName(body?.name)}));
          else {
            const system = await units.status(id);
            if (active(system.state) || system.enabled) fail(409, '请先暂停 Agent，再编辑配置');
            const bindings = await loadBindings();
            const original = effectiveConfig(agent.config, bindings);
            const config = parseInstanceConfig({...body, model: original.model, relay: original.relay ?
              {...original.relay, mode: original.relay.mode ?? 'write'} : {mode: 'none'}}, original,
              {allowEmptyModelKey: true, permits: permits(bindings)});
            await persistConfig(id, config);
          }
          return describe(id, true);
        }));
      }
      if (method === 'POST' && ['relay-test', 'model-test', 'model-list'].includes(action)) {
        const agent = await get(id);
        const body = await payload();
        if (action === 'relay-test') {
          const relay = parseRelayConfig(body, agent.config.relay, true, permits(await loadBindings()));
          if (!relay) fail(400, '请填写中转站配置');
          return send(200, {connection: await probeRelay(relay), mode: relay.mode});
        }
        const model = parseModelConfig(body, agent.config.model, {list: action === 'model-list'});
        if (action === 'model-list') return send(200, {models: await modelsFor(model)});
        await probeModel(model);
        return send(200, {ok: true});
      }
      if (action === 'model' && ['PUT', 'DELETE'].includes(method)) {
        const body = method === 'PUT' ? await payload() : null;
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          const system = await units.status(id);
          if (active(system.state) || system.enabled) fail(409, '请先暂停 Agent，再保存或清除模型配置');
          const model = body ? parseModelConfig(body, agent.config.model) : {...agent.config.model, apiKey: ''};
          if (body) await probeModel(model);
          if (JSON.stringify(model) !== JSON.stringify(agent.config.model)) await persistConfig(id, {...agent.config, model});
          return describe(id, true);
        }));
      }
      if (action === 'relay' && ['PUT', 'DELETE'].includes(method)) {
        const body = method === 'PUT' ? await payload() : null;
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          const system = await units.status(id);
          if (active(system.state) || system.enabled) fail(409, '请先暂停 Agent，等待本轮结束后再修改后台中转站');
          const relay = parseRelayConfig(body, agent.config.relay, true, permits(await loadBindings()));
          if (method === 'PUT' && !relay) fail(400, '请填写中转站配置');
          const connection = relay ? await probeRelay(relay) : null;
          // A connection failure leaves the saved endpoint and key untouched.
          await persistConfig(id, {...agent.config, relay});
          return {...await describe(id, true), connection};
        }));
      }
      if (method === 'POST' && ['start', 'stop'].includes(action)) {
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          if (action === 'start') {
            if (!agent.config.model?.apiKey) fail(409, '请先保存模型配置');
            await reserveSimulator(id, effectiveConfig(agent.config, await loadBindings()));
          }
          await units.control(id, action);
          return describe(id, true);
        }));
      }
      fail(405, '请求方法不支持');
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(Number.isInteger(error.status) ? error.status : 500,
        {error: Number.isInteger(error.status) ? error.message : '工作台暂时无法读取或保存'});
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.umask(0o077);
  const [directory, port = '18449'] = process.argv.slice(2);
  const root = path.resolve(directory);
  const keyFile = path.join(root, 'console-key');
  if ((await stat(keyFile)).mode & 0o077) throw Error('Console key file must be private');
  const accessKey = (await readFile(keyFile, 'utf8')).trim();
  createGoalConsole({root, accessKey, publicHost: process.env.SWEET_CONSOLE_PUBLIC_HOST}).listen(Number(port), '127.0.0.1', () => console.log('Agent console ready'));
}

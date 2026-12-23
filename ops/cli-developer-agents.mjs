import {randomUUID} from 'node:crypto';
import {spawn, execFile} from 'node:child_process';
import {access, mkdir, readdir, readFile, rename, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fail = (status, message) => Object.assign(new Error(message), {status});

const DEFAULT_CATALOGS = {
  agy: {
    defaultProvider: 'antigravity',
    groups: [{
      id: 'antigravity',
      name: 'Antigravity',
      models: [
        {id: 'pro', name: 'Gemini Pro (默认推荐)', default: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high'},
        {id: 'flash', name: 'Gemini Flash (快速)', default: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium'},
        {id: 'flash_lite', name: 'Gemini Flash Lite (轻量)', default: false, efforts: ['low', 'medium'], defaultEffort: 'low'},
      ],
    }],
  },
  claude: {
    defaultProvider: 'anthropic',
    groups: [{
      id: 'anthropic',
      name: 'Anthropic Claude',
      models: [
        {id: 'sonnet', name: 'Claude Sonnet (默认)', default: true, efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high'},
        {id: 'opus', name: 'Claude Opus (深度)', default: false, efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high'},
        {id: 'haiku', name: 'Claude Haiku (快速)', default: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'low'},
      ],
    }],
  },
};

function encodeClaudeProjectDir(cwd) {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

async function resolveBinary(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

async function atomicWriteJson(file, data) {
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(data, null, 2), {mode: 0o600});
  await rename(tmp, file);
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'output_text' && typeof part.text === 'string') return part.text;
      if (part.type === 'tool_use' && part.name) return `〔调用工具：${part.name}〕`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function parseStreamLine(agentId, rawLine) {
  const line = rawLine.trim();
  if (!line) return null;
  let obj;
  try { obj = JSON.parse(line); } catch {
    return {type: 'text_delta', text: rawLine + '\n'};
  }
  const sessionId = obj.session_id || obj.conversation_id || obj.conversationId || obj.sessionId || null;

  // Claude Code & Antigravity stream-json common patterns
  if (obj.type === 'system') {
    return {type: 'meta', sessionId, subtype: obj.subtype};
  }
  if (obj.type === 'stream_event' && obj.event) {
    const ev = obj.event;
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
      return {type: 'text_delta', text: ev.delta.text, sessionId};
    }
    return sessionId ? {type: 'meta', sessionId} : null;
  }
  if (obj.type === 'assistant') {
    const text = extractTextBlocks(obj.message?.content ?? obj.content ?? obj.text);
    if (text) return {type: 'assistant_full', text, sessionId};
    return sessionId ? {type: 'meta', sessionId} : null;
  }
  if (obj.type === 'message' && obj.role === 'assistant') {
    const text = extractTextBlocks(obj.content ?? obj.text);
    if (text) return {type: 'assistant_full', text, sessionId};
  }
  if (obj.type === 'delta' && typeof obj.text === 'string') {
    return {type: 'text_delta', text: obj.text, sessionId};
  }
  if (obj.type === 'result') {
    const text = typeof obj.result === 'string' ? obj.result : extractTextBlocks(obj.content ?? obj.output);
    const isError = Boolean(obj.is_error || obj.error);
    const errorMsg = typeof obj.error === 'string' ? obj.error : obj.error?.message || (isError ? text : '');
    return {type: 'result', text: isError ? '' : text, error: isError ? (errorMsg || '执行失败') : null, sessionId};
  }
  if (obj.type === 'error') {
    const msg = typeof obj.error === 'string' ? obj.error : obj.error?.message || obj.message || '执行失败';
    return {type: 'error', error: msg, sessionId};
  }
  if (typeof obj.text === 'string' && obj.text) {
    return {type: 'text_delta', text: obj.text, sessionId};
  }
  return sessionId ? {type: 'meta', sessionId} : null;
}

export function createCliDeveloperAgent({
  id,
  name,
  cwd,
  storageDir,
  binaryCandidates = [],
  defaultCatalog,
  probeAuth,
  buildArgs,
  discoverExternalSessions,
  spawnProcess = spawn,
  env = process.env,
}) {
  const project = path.resolve(cwd);
  const sessionsDir = path.join(storageDir, id);
  const subscribers = new Map(); // sessionId -> Set<fn>
  const activeRuns = new Map(); // sessionId -> {child, messageId, text, requestId}
  let cachedStatus = null;
  let statusExpires = 0;

  function emit(sessionId, event) {
    const set = subscribers.get(sessionId);
    if (!set) return;
    const payload = {threadId: sessionId, agent: id, ...event};
    for (const fn of set) {
      try { fn(payload); } catch {}
    }
  }

  async function binaryPath() {
    return resolveBinary(binaryCandidates);
  }

  async function status() {
    if (cachedStatus && Date.now() < statusExpires) return cachedStatus;
    const bin = await binaryPath();
    if (!bin) {
      cachedStatus = {
        id, name, installed: false, available: false, signedIn: false,
        supportsFork: false, supportsSteer: false, supportsApproval: false,
        statusText: `未检测到 ${id} CLI`,
      };
      statusExpires = Date.now() + 30_000;
      return cachedStatus;
    }
    let auth = {signedIn: true, statusText: '已就绪', version: null, catalog: null};
    if (probeAuth) {
      try { auth = await probeAuth(bin, env); }
      catch (err) { auth = {signedIn: false, statusText: err.message || '状态检查失败'}; }
    }
    cachedStatus = {
      id, name,
      installed: true,
      available: true,
      signedIn: Boolean(auth.signedIn),
      version: auth.version ?? null,
      supportsFork: false,
      supportsSteer: false,
      supportsApproval: false,
      statusText: auth.statusText || (auth.signedIn ? '已就绪' : '待登录'),
      hint: auth.hint ?? null,
      _catalog: auth.catalog ?? null,
    };
    statusExpires = Date.now() + 30_000;
    return cachedStatus;
  }

  function sessionFile(sessionId) {
    if (typeof sessionId !== 'string' || !uuid.test(sessionId)) throw fail(404, `此项目中没有这个 ${name} 会话`);
    return path.join(sessionsDir, sessionId + '.json');
  }

  async function readStoredSession(sessionId) {
    try {
      const raw = await readFile(sessionFile(sessionId), 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function listStoredSessions() {
    let entries = [];
    try { entries = await readdir(sessionsDir); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const rows = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const data = JSON.parse(await readFile(path.join(sessionsDir, entry), 'utf8'));
        if (data?.id && uuid.test(data.id)) rows.push(data);
      } catch {}
    }
    return rows;
  }

  function toInfo(session) {
    const running = activeRuns.has(session.id);
    return {
      id: session.id,
      agent: id,
      title: (session.title || `${name} 会话`).slice(0, 160),
      ...(session.selection ? {selection: session.selection} : {}),
      updatedAt: session.updatedAt || new Date().toISOString(),
      status: running ? 'active' : session.lastError ? 'error' : 'idle',
      busy: running,
    };
  }

  async function list() {
    const stored = await listStoredSessions();
    const byId = new Map(stored.map(row => [row.id, row]));
    if (discoverExternalSessions) {
      try {
        const external = await discoverExternalSessions(project);
        for (const ext of external) {
          if (ext?.id && uuid.test(ext.id) && !byId.has(ext.id)) byId.set(ext.id, ext);
        }
      } catch {}
    }
    const sessions = [...byId.values()]
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
      .slice(0, 40)
      .map(toInfo);
    const st = await status();
    return {
      project: path.basename(project),
      agent: id,
      agentStatus: {
        id: st.id, name: st.name, installed: st.installed, available: st.available,
        signedIn: st.signedIn, statusText: st.statusText, hint: st.hint,
        supportsFork: false, supportsSteer: false, supportsApproval: false,
      },
      sessions,
      nextCursor: null,
    };
  }

  async function read(sessionId) {
    let session = await readStoredSession(sessionId);
    if (!session && discoverExternalSessions) {
      const external = await discoverExternalSessions(project, sessionId).catch(() => []);
      session = external.find(item => item.id === sessionId) ?? null;
    }
    if (!session) throw fail(404, `此项目中没有这个 ${name} 会话`);
    const msgs = [...(session.messages ?? [])];
    const run = activeRuns.get(sessionId);
    if (run && run.text) {
      const idx = msgs.findIndex(m => m.id === run.messageId);
      const liveMsg = {id: run.messageId, role: 'assistant', text: run.text};
      if (idx >= 0) msgs[idx] = liveMsg;
      else msgs.push(liveMsg);
    }
    return {
      ...toInfo(session),
      pendingRequests: [],
      queue: [],
      messages: msgs,
      nextCursor: null,
      ...(session.lastError ? {error: session.lastError} : {}),
    };
  }

  async function models() {
    const st = await status();
    return st._catalog || defaultCatalog;
  }

  async function runTurn(session, {text, requestId, selection}) {
    const bin = await binaryPath();
    if (!bin) throw fail(503, `未检测到 ${name} CLI，请先在宿主机安装`);
    const st = await status();
    if (!st.signedIn) {
      throw fail(503, st.hint || `${name} 尚未登录，请先在宿主机终端完成登录`);
    }
    if (activeRuns.has(session.id)) throw fail(409, `${name} 正在处理此会话，请等待当前回复结束`);

    const userMsg = {id: 'u-' + requestId, role: 'user', text, requestId};
    const assistantMsgId = 'a-' + randomUUID();
    const effectiveSelection = selection ?? session.selection ?? null;
    const isResume = Boolean(session.externalSessionId || session.messages.length > 0);

    session.messages.push(userMsg);
    session.updatedAt = new Date().toISOString();
    session.lastError = null;
    if (effectiveSelection) session.selection = effectiveSelection;
    if (!session.title) session.title = text.replace(/\s+/g, ' ').slice(0, 80);
    await atomicWriteJson(sessionFile(session.id), session);
    emit(session.id, {type: 'message', message: userMsg});

    const args = buildArgs({
      sessionId: session.id,
      externalSessionId: session.externalSessionId,
      isResume,
      text,
      selection: effectiveSelection,
      cwd: project,
    });

    const child = spawnProcess(bin, args, {
      cwd: project,
      env: {...env},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const run = {child, messageId: assistantMsgId, text: '', requestId, stderr: ''};
    activeRuns.set(session.id, run);

    let buffer = '';
    const handleLine = line => {
      const parsed = parseStreamLine(id, line);
      if (!parsed) return;
      if (parsed.sessionId && !session.externalSessionId) {
        session.externalSessionId = parsed.sessionId;
      }
      if (parsed.type === 'text_delta' && parsed.text) {
        run.text += parsed.text;
        emit(session.id, {type: 'message', message: {id: assistantMsgId, role: 'assistant', text: run.text}});
      } else if (parsed.type === 'assistant_full' && parsed.text) {
        if (!run.text || parsed.text.length >= run.text.length) {
          run.text = parsed.text;
        } else if (!run.text.endsWith(parsed.text)) {
          run.text = run.text + '\n' + parsed.text;
        }
        emit(session.id, {type: 'message', message: {id: assistantMsgId, role: 'assistant', text: run.text}});
      } else if (parsed.type === 'result') {
        if (parsed.text && !run.text) {
          run.text = parsed.text;
          emit(session.id, {type: 'message', message: {id: assistantMsgId, role: 'assistant', text: run.text}});
        }
        if (parsed.error) run.error = parsed.error;
      } else if (parsed.type === 'error' && parsed.error) {
        run.error = parsed.error;
      }
    };

    child.stdout?.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr?.on('data', chunk => {
      if (run.stderr.length < 8000) run.stderr += chunk.toString('utf8');
    });

    const finalize = async (code, spawnErr) => {
      if (buffer.trim()) handleLine(buffer);
      activeRuns.delete(session.id);
      const finalText = run.text.trim();
      if (finalText) {
        session.messages.push({id: assistantMsgId, role: 'assistant', text: finalText});
      }
      const errMsg = spawnErr?.message || run.error || (code && code !== 0 ? (run.stderr.trim() || `${name} 进程退出（代码 ${code}）`).slice(0, 500) : null);
      if (errMsg) {
        session.lastError = errMsg;
        const sysMsg = {id: 'err-' + randomUUID(), role: 'system', text: errMsg};
        session.messages.push(sysMsg);
        emit(session.id, {type: 'message', message: sysMsg});
        if (/sign in|login|auth|unauthorized|401/i.test(errMsg)) {
          statusExpires = 0; // force re-probe auth next time
        }
      }
      session.updatedAt = new Date().toISOString();
      await atomicWriteJson(sessionFile(session.id), session).catch(() => {});
      emit(session.id, {type: 'reset'});
    };

    child.once('error', err => { void finalize(1, err); });
    child.once('close', code => { void finalize(code, null); });

    return {accepted: true, requestId, turnId: assistantMsgId};
  }

  async function create({text, requestId, selection} = {}) {
    if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof text !== 'string' || !text.trim() || text.length > 16000) {
      throw fail(400, '请输入 1 至 16000 字的消息并提供有效的发送编号');
    }
    // Check idempotency across existing sessions
    const existing = (await listStoredSessions()).find(s => s.createdRequestId === requestId);
    if (existing) {
      return {session: toInfo(existing), accepted: true, requestId};
    }
    const idNew = randomUUID();
    const session = {
      id: idNew,
      agent: id,
      externalSessionId: null,
      createdRequestId: requestId,
      title: text.replace(/\s+/g, ' ').slice(0, 80),
      selection: selection ?? null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
      lastError: null,
    };
    const receipt = await runTurn(session, {text, requestId, selection});
    return {session: toInfo(session), ...receipt};
  }

  async function send(sessionId, {text, requestId, selection, mode} = {}) {
    if (mode === 'steer') throw fail(400, `${name} 暂不支持运行中追加，请等待当前回复完成后发送`);
    if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof text !== 'string' || !text.trim() || text.length > 16000) {
      throw fail(400, '请输入 1 至 16000 字的消息并提供有效的发送编号');
    }
    let session = await readStoredSession(sessionId);
    if (!session && discoverExternalSessions) {
      const external = await discoverExternalSessions(project, sessionId).catch(() => []);
      session = external.find(item => item.id === sessionId) ?? null;
    }
    if (!session) throw fail(404, `此项目中没有这个 ${name} 会话`);
    if (session.messages.some(m => m.role === 'user' && m.requestId === requestId)) {
      return {accepted: true, requestId};
    }
    return runTurn(session, {text, requestId, selection});
  }

  function subscribe(sessionId, listener) {
    if (!uuid.test(sessionId)) throw fail(404, '会话不存在');
    let set = subscribers.get(sessionId);
    if (!set) { set = new Set(); subscribers.set(sessionId, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) subscribers.delete(sessionId);
    };
  }

  async function close() {
    for (const run of activeRuns.values()) {
      try { run.child.kill('SIGTERM'); } catch {}
    }
    activeRuns.clear();
  }

  return {
    id,
    name,
    status,
    models,
    list,
    read,
    create,
    send,
    subscribe,
    fork: async () => { throw fail(400, `${name} 会话暂不支持分叉`); },
    respond: async () => { throw fail(400, `${name} 会话不支持交互审批`); },
    answer: async () => { throw fail(400, `${name} 会话不支持交互问答`); },
    close,
  };
}

async function discoverClaudeSessions(projectDir, targetId = null) {
  const dir = path.join(os.homedir(), '.claude', 'projects', encodeClaudeProjectDir(projectDir));
  let entries = [];
  try { entries = await readdir(dir); } catch { return []; }
  const rows = [];
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const sid = name.slice(0, -6);
    if (!uuid.test(sid)) continue;
    if (targetId && sid !== targetId) continue;
    const full = path.join(dir, name);
    try {
      const info = await stat(full);
      const raw = await readFile(full, 'utf8');
      const messages = [];
      let title = '';
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const role = obj.message?.role || obj.type;
        if (role !== 'user' && role !== 'assistant') continue;
        const text = extractTextBlocks(obj.message?.content ?? obj.content);
        if (!text.trim()) continue;
        if (role === 'user' && !title) title = text.replace(/\s+/g, ' ').slice(0, 80);
        messages.push({id: obj.uuid || `${role}-${messages.length}`, role, text});
      }
      if (!messages.length) continue;
      rows.push({
        id: sid,
        agent: 'claude',
        externalSessionId: sid,
        title: title || 'Claude Code 会话',
        updatedAt: info.mtime.toISOString(),
        messages: targetId ? messages.slice(-80) : [],
      });
    } catch {}
  }
  return rows;
}

export function openCliDeveloperAgents({cwd, storageDir, env = process.env, spawnProcess = spawn}) {
  const home = env.HOME || os.homedir();

  const agy = createCliDeveloperAgent({
    id: 'agy',
    name: 'Antigravity (agy)',
    cwd,
    storageDir,
    env,
    spawnProcess,
    binaryCandidates: [env.AGY_BIN, path.join(home, '.local/bin/agy'), '/usr/local/bin/agy'],
    defaultCatalog: DEFAULT_CATALOGS.agy,
    async probeAuth(bin, procEnv) {
      try {
        const {stdout, stderr} = await execFileAsync(bin, ['models'], {env: procEnv, timeout: 4000});
        const combined = (stdout + '\n' + stderr).trim();
        if (/please sign in|not signed in|login/i.test(combined)) {
          return {
            signedIn: false,
            statusText: '已安装，待登录',
            hint: 'Antigravity CLI (agy) 已安装但尚未登录，请在宿主机终端运行 `agy` 完成登录后刷新。',
          };
        }
        return {signedIn: true, statusText: '已就绪'};
      } catch (err) {
        const msg = ((err.stdout || '') + '\n' + (err.stderr || '') + '\n' + (err.message || '')).trim();
        if (/please sign in|not signed in|login/i.test(msg)) {
          return {
            signedIn: false,
            statusText: '已安装，待登录',
            hint: 'Antigravity CLI (agy) 已安装但尚未登录，请在宿主机终端运行 `agy` 完成登录后刷新。',
          };
        }
        return {signedIn: false, statusText: '暂不可用', hint: msg.slice(0, 180)};
      }
    },
    buildArgs({externalSessionId, text, selection}) {
      const args = ['-p', '--output-format', 'stream-json', '--mode', 'accept-edits'];
      if (externalSessionId) args.push('--conversation', externalSessionId);
      if (selection?.model) args.push('--model', selection.model);
      if (selection?.effort) args.push('--effort', selection.effort);
      args.push(text);
      return args;
    },
  });

  const claude = createCliDeveloperAgent({
    id: 'claude',
    name: 'Claude Code',
    cwd,
    storageDir,
    env,
    spawnProcess,
    binaryCandidates: [env.CLAUDE_BIN, path.join(home, '.local/bin/claude'), '/usr/local/bin/claude'],
    defaultCatalog: DEFAULT_CATALOGS.claude,
    discoverExternalSessions: discoverClaudeSessions,
    async probeAuth(bin, procEnv) {
      let version = null;
      try {
        const v = await execFileAsync(bin, ['--version'], {env: procEnv, timeout: 3000});
        version = v.stdout.trim().split(/\s+/)[0] || null;
      } catch {}
      if (procEnv.ANTHROPIC_API_KEY) {
        return {signedIn: true, version, statusText: version ? `API Key 就绪 (${version})` : 'API Key 就绪'};
      }
      try {
        const {stdout} = await execFileAsync(bin, ['auth', 'status'], {env: procEnv, timeout: 4000});
        const parsed = JSON.parse(stdout);
        if (parsed.loggedIn) {
          return {signedIn: true, version, statusText: version ? `已登录 (${version})` : '已登录'};
        }
        return {
          signedIn: false,
          version,
          statusText: version ? `已安装 ${version}，待登录` : '已安装，待登录',
          hint: 'Claude Code CLI 已安装但尚未登录，请在宿主机终端执行 `claude login`（或配置 ANTHROPIC_API_KEY）后刷新。',
        };
      } catch (err) {
        return {
          signedIn: false,
          version,
          statusText: '待登录',
          hint: '请在宿主机终端执行 `claude login` 完成登录。',
        };
      }
    },
    buildArgs({sessionId, externalSessionId, isResume, text, selection}) {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits'];
      if (externalSessionId) args.push('--resume', externalSessionId);
      else if (!isResume) args.push('--session-id', sessionId);
      if (selection?.model) args.push('--model', selection.model);
      if (selection?.effort) args.push('--effort', selection.effort);
      args.push(text);
      return args;
    },
  });

  const registry = new Map([
    ['agy', agy],
    ['claude', claude],
  ]);

  return {
    get(agentId) {
      return registry.get(agentId) ?? null;
    },
    ids() {
      return [...registry.keys()];
    },
    async statuses() {
      return Promise.all([...registry.values()].map(async agent => {
        const st = await agent.status();
        const {_catalog, ...pub} = st;
        return pub;
      }));
    },
    async close() {
      await Promise.all([...registry.values()].map(a => a.close()));
    },
  };
}

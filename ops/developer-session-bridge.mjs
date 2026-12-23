import http from 'node:http';
import path from 'node:path';
import {chmod, lstat, unlink} from 'node:fs/promises';
import {developerRequest, developerEventThread, developerAgentParam, publishDeveloperEvents, forwardDeveloperEvents, openDeveloperSessionClient} from '../harness/src/developer-session-link.mjs';
import {openCodexDevelopment} from './codex-development.mjs';
import {openFeedbackCodexGoals} from './feedback-codex-goal.mjs';

process.umask(0o077);
const cwd = process.env.DEVELOPER_PROJECT_DIR;
const socketPath = process.env.DEVELOPER_CODEX_SOCKET;
if (!cwd || !path.isAbsolute(cwd) || !socketPath || !path.isAbsolute(socketPath)) {
  throw Error('Set DEVELOPER_PROJECT_DIR and DEVELOPER_CODEX_SOCKET to absolute paths');
}
const directory = process.env.DEVELOPER_BRIDGE_DIR ?? '/bridge';
const socket = path.join(directory, 'console.sock');
const cliAgentsSocket = process.env.DEVELOPER_CLI_AGENTS_SOCKET ?? path.join(directory, 'cli-agents.sock');
const codex = await openCodexDevelopment({cwd, socketPath, receiptDir: path.join(directory, 'requests')});
const cliAgents = openDeveloperSessionClient(cliAgentsSocket);
const goals = openFeedbackCodexGoals({project: cwd, socketPath, receiptDir: path.join(directory, 'feedback-goals'),
  goalsDir: process.env.FEEDBACK_GOALS_DIR ?? '/feedback-goals'});

async function listAvailableAgents() {
  let codexAvailable = false;
  try {
    await codex.models();
    codexAvailable = true;
  } catch {}
  const list = [{
    id: 'codex',
    name: 'Codex',
    installed: true,
    available: codexAvailable,
    signedIn: codexAvailable,
    supportsFork: true,
    supportsSteer: true,
    supportsApproval: true,
    statusText: codexAvailable ? '已连接' : '暂不可用',
  }];
  try {
    const extra = await cliAgents.agents();
    if (Array.isArray(extra?.agents)) list.push(...extra.agents);
  } catch {
    list.push(
      {id: 'agy', name: 'Antigravity (agy)', installed: false, available: false, signedIn: false,
        supportsFork: false, supportsSteer: false, supportsApproval: false, statusText: '宿主机桥接未启动'},
      {id: 'claude', name: 'Claude Code', installed: false, available: false, signedIn: false,
        supportsFork: false, supportsSteer: false, supportsApproval: false, statusText: '宿主机桥接未启动'},
    );
  }
  return {defaultAgent: 'codex', agents: list};
}

const server = http.createServer({requestTimeout: 120000, headersTimeout: 66000, keepAliveTimeout: 65000, maxHeaderSize: 8192}, async (req, res) => {
  const payload = async () => {
    if (req.headers['content-type'] !== 'application/json') throw Object.assign(Error('需要 JSON 请求'), {status: 400});
    const chunks = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > 65536) throw Object.assign(Error('输入过长'), {status: 413});
      chunks.push(part);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString()); }
    catch { throw Object.assign(Error('输入格式不正确'), {status: 400}); }
  };
  let status, data;
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/internal/feedback-goals/')) {
      data = await goals.request(req.method, url.pathname, req.method === 'POST' ? await payload() : undefined);
      status = 200;
    } else if (url.pathname === '/api/developer/sessions/agents' && req.method === 'GET') {
      data = await listAvailableAgents();
      status = 200;
    } else {
      const agent = developerAgentParam(url.searchParams);
      const eventThread = developerEventThread(url.pathname);
      if (agent) {
        if (req.method === 'GET' && eventThread) return await forwardDeveloperEvents(cliAgents, eventThread, res, () => true, agent);
        [status, data] = await developerRequest(cliAgents, url.pathname, req.method, url.searchParams, payload);
      } else {
        if (req.method === 'GET' && eventThread) return await publishDeveloperEvents(codex, eventThread, res);
        [status, data] = await developerRequest(codex, url.pathname, req.method, url.searchParams, payload);
      }
    }
  } catch (error) {
    status = [400, 403, 404, 405, 409, 413, 429, 503, 504].includes(error.status) ? error.status : 503;
    data = {error: status === 503 && error.status !== 503 ? '开发会话服务暂不可用' : error.message};
  }
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(data ?? {}));
});

// The launcher holds the directory lock for the lifetime of this listener.
const existing = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
if (existing) {
  if (!existing.isSocket()) throw Error('Unexpected file at developer console socket path');
  await unlink(socket);
}
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
await chmod(socket, 0o600);
console.log('Developer session bridge ready');
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await Promise.all([codex.close(),goals.close()]);
}
process.once('SIGTERM', close);
process.once('SIGINT', close);

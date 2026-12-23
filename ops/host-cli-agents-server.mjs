import http from 'node:http';
import path from 'node:path';
import {chmod, lstat, mkdir, unlink} from 'node:fs/promises';
import {developerRequest, developerEventThread, publishDeveloperEvents} from '../harness/src/developer-session-link.mjs';
import {openCliDeveloperAgents} from './cli-developer-agents.mjs';

process.umask(0o077);
const cwd = process.env.DEVELOPER_PROJECT_DIR || path.resolve(import.meta.dirname, '..');
const bridgeDir = process.env.DEVELOPER_BRIDGE_DIR || path.join(cwd, 'private', 'developer-bridge');
const socket = path.join(bridgeDir, 'cli-agents.sock');
const storageDir = path.join(bridgeDir, 'cli-sessions');

await mkdir(bridgeDir, {recursive: true, mode: 0o700});
const agents = openCliDeveloperAgents({cwd, storageDir});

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
    if (url.pathname === '/api/developer/sessions/agents' && req.method === 'GET') {
      status = 200;
      data = {agents: await agents.statuses()};
    } else {
      const agentId = url.searchParams.get('agent') || '';
      const target = agents.get(agentId);
      if (!target) {
        status = 400;
        data = {error: '不支持的开发 Agent 类型'};
      } else {
        const eventThread = developerEventThread(url.pathname);
        if (req.method === 'GET' && eventThread) return await publishDeveloperEvents(target, eventThread, res);
        [status, data] = await developerRequest(target, url.pathname, req.method, url.searchParams, payload);
      }
    }
  } catch (error) {
    status = [400, 403, 404, 405, 409, 413, 429, 503, 504].includes(error.status) ? error.status : 503;
    data = {error: error.message || 'CLI Agent 服务暂不可用'};
  }
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(data ?? {}));
});

const existing = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
if (existing) {
  if (!existing.isSocket()) throw Error('Unexpected file at CLI agents socket path');
  await unlink(socket);
}
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
await chmod(socket, 0o600);
console.log('Host CLI developer agents ready:', agents.ids().join(', '));

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await agents.close();
  await unlink(socket).catch(() => {});
}
process.once('SIGTERM', close);
process.once('SIGINT', close);

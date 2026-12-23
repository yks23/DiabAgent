import http from 'node:http';
import {chmod, lstat, unlink} from 'node:fs/promises';

export const workspaceSocketName = 'workspace.sock';
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function failure(status, message) {
  return Object.assign(Error(message), {status});
}

async function readJson(stream, limit) {
  let raw = '';
  for await (const chunk of stream) {
    raw += chunk;
    if (Buffer.byteLength(raw) > limit) throw failure(413, '消息太长');
  }
  try { return JSON.parse(raw); }
  catch { throw failure(400, '请求格式不正确'); }
}

export async function openDshWorkspaceLink(socketPath, {snapshot, submit, device, history, day, manual, manualStatus, persona, advance, compact, setGoal}) {
  try {
    const file = await lstat(socketPath);
    if (!file.isSocket()) throw Error('Invalid workspace socket path');
    await unlink(socketPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify(value));
    };
    try {
      if (req.url === '/advance' && req.method === 'POST' && advance) return send(200, await advance(await readJson(req, 160000)));
      if (req.url === '/compact' && req.method === 'POST' && compact) return send(200, await compact());
      if (req.url === '/goal' && req.method === 'POST' && setGoal) return send(200, await setGoal(await readJson(req, 10_000)));
      if (req.url === '/persona' && req.method === 'GET' && persona) return send(200, persona());
      if (req.url === '/snapshot' && req.method === 'GET') return send(200, await snapshot());
      if (req.url === '/device' && req.method === 'GET' && device) return send(200, await device());
      if (req.method === 'GET' && (history || day)) {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/history' && history) {
          const raw = url.searchParams.get('before');
          if (raw !== null && (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
            throw failure(400, '历史记录游标无效');
          }
          return send(200, await history(raw === null ? undefined : Number(raw)));
        }
        if (url.pathname === '/day' && day) {
          const date = url.searchParams.get('date') ?? '';
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw failure(400, '日期格式须为 YYYY-MM-DD');
          return send(200, await day(date));
        }
      }
      if (req.url === '/manual' && req.method === 'POST' && manual) {
        const input = await readJson(req, 20_000);
        if (!requestIdPattern.test(input?.requestId ?? '')) throw failure(400, '缺少有效的操作请求编号');
        return send(200, await manual(input));
      }
      if (req.url === '/manual-status' && req.method === 'POST' && manualStatus) {
        const {operationId} = await readJson(req, 20_000) ?? {};
        if (typeof operationId !== 'string' || !/^cmd_[a-zA-Z0-9_-]{1,100}$/.test(operationId)) {
          throw failure(400, '缺少有效的操作编号');
        }
        return send(200, await manualStatus(operationId));
      }
      if (req.url === '/message' && req.method === 'POST') {
        const {sessionId, requestId, text, imageId, imageIds, selection} = await readJson(req, 20_000) ?? {};
        const validImageIds = Array.isArray(imageIds)
          ? (imageIds.length >= 1 && imageIds.length <= 6 && imageIds.every(id => typeof id === 'string' && requestIdPattern.test(id)))
          : imageIds === undefined;
        const hasImages = Boolean(imageId || (Array.isArray(imageIds) && imageIds.length));
        if (typeof sessionId !== 'string' || !requestIdPattern.test(requestId ?? '') ||
            typeof text !== 'string' || (!text.trim() && !hasImages) ||
            (imageId !== undefined && imageId !== requestId) || !validImageIds || text.length > 4000) {
          throw failure(400, '请输入 1–4000 字的消息');
        }
        if (selection !== undefined && (!selection || ![selection.provider, selection.model].every(v =>
            typeof v === 'string' && v.length > 0 && v.length <= 256) || (selection.effort != null &&
            (typeof selection.effort !== 'string' || selection.effort.length > 40)))) throw failure(400, '模型选择格式无效');
        return send(202, await submit({sessionId, requestId, text: text.trim(),
          ...(imageId && {imageId}),
          ...(Array.isArray(imageIds) && imageIds.length && {imageIds}),
          ...(selection && {selection: {provider: selection.provider, model: selection.model, effort: selection.effort ?? null}})}));
      }
      send(404, {error: '接口不存在'});
    } catch (error) {
      const status = [400, 403, 409, 413].includes(error.status) ? error.status : 503;
      send(status, {error: status === 503 ? 'DSH 会话暂不可用' : error.message});
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  try { await chmod(socketPath, 0o600); }
  catch (error) {server.close(); throw error;}
  return async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await unlink(socketPath).catch(e => {if (e.code !== 'ENOENT') throw e;});
  };
}

export function dshWorkspaceClient(socketPath) {
  function request(route, body) {
    return new Promise((resolve, reject) => {
      const req = http.request({socketPath, path: route,
        method: body ? 'POST' : 'GET',
        headers: body ? {'Content-Type': 'application/json'} : undefined,
        signal: AbortSignal.timeout(route.startsWith('/manual') || route === '/compact' ? 55000 : (route === '/device' || route.startsWith('/day')) ? 25000 : 12000),
      }, async res => {
        try {
          const value = await readJson(res, 6_000_000);
          if (res.statusCode < 300) resolve(value);
          else reject(failure(res.statusCode, value.error));
        } catch (error) { reject(error); }
      });
      req.once('error', () => reject(failure(503, 'DSH 会话暂不可用')));
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  return {advance: input => request('/advance', input), compact: () => request('/compact', {}), setGoal: input => request('/goal', input), persona: () => request('/persona'), snapshot: () => request('/snapshot'), device: () => request('/device'),
    history: before => request('/history' + (before == null ? '' : '?before=' + encodeURIComponent(before))),
    day: date => request('/day?date=' + encodeURIComponent(date)),
    manual: input => request('/manual', input), manualStatus: input => request('/manual-status', input),
    submit: input => request('/message', input)};
}

import {randomUUID} from 'node:crypto';
import {parseRemoteStreamServerMessage, REMOTE_STREAM_MUX_PATH} from '@deepseek-ai/dsh-api-gateway/stream-protocol';

export async function connectDsh(startupUrl) {
  const base = new URL(startupUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || !base.searchParams.has('token')) {
    throw Error('Use the authenticated startup URL printed by dsh web');
  }
  const response = await fetch(base, {redirect: 'manual', signal: AbortSignal.timeout(5000)})
    .catch(() => { throw Error('Unable to reach DSH Web'); });
  const cookie = response.headers.getSetCookie().map(entry => entry.split(';', 1)[0]).join('; ');
  await response.body?.cancel();
  if (!cookie) throw Error('DSH Web login failed. Use its current startup URL.');
  base.search = '';
  base.hash = '';
  const headers = {Cookie: cookie, Origin: base.origin};

  async function rpc(method, args) {
    const rpcId = randomUUID();
    const response = await fetch(new URL('api/' + method, base), {method: 'POST', redirect: 'error',
      headers: {...headers, 'Content-Type': 'application/json'},
      body: JSON.stringify({type: 'client-request', rpcId, method, payload: {args}}),
      signal: AbortSignal.timeout(10_000)});
    if (!response.ok) throw Error(`DSH request failed (HTTP ${response.status})`);
    const reply = await response.json();
    if (reply.type !== 'server-response' || reply.rpcId !== rpcId) throw Error('Invalid DSH reply');
    if (!reply.result.ok) throw Error(reply.result.error.message);
    return reply.result.value;
  }
  return {
    list: () => rpc('session/list', {_request: {}}),
    send(sessionId, text, requestId = randomUUID()) {
      return rpc('session/prompt', {request: {sessionId, requestId, mode: 'queue',
        content: [{type: 'text', text}]}});
    },
    command: (agentId, line) => rpc('commands/execute', {agentId, line, submittedAttachments: []}),
    follow(sessionId, onFrame) {
      const streamId = randomUUID();
      const url = new URL(REMOTE_STREAM_MUX_PATH.slice(1), base);
      url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
      // Node 24's WebSocket accepts a RequestInit-style options object.
      const socket = new WebSocket(url, {headers});
      const ready = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const timeout = setTimeout(() => { ready.reject(Error('DSH session did not open')); socket.close(); }, 10_000);
      socket.addEventListener('open', () => socket.send(JSON.stringify({type: 'open', streamId,
        endpoint: 'session/follow', payload: {args: {request: {
          address: {kind: 'session', sessionId}, maxMessages: 24,
        }}}})));
      socket.addEventListener('message', ({data}) => {
        try {
          const frame = parseRemoteStreamServerMessage(data);
          if (frame.streamId !== streamId) return;
          if (frame.type === 'error') throw Error(frame.error.message);
          if (frame.type === 'end') {socket.close(); return;}
          onFrame(frame.value);
          if (frame.value.type === 'snapshot') {
            clearTimeout(timeout);
            ready.resolve();
          }
        } catch (error) {
          ready.reject(error);
          closed.resolve(error);
          socket.close();
        }
      });
      socket.addEventListener('close', () => {
        clearTimeout(timeout);
        ready.reject(Error('DSH session stream closed'));
        closed.resolve();
      });
      socket.addEventListener('error', () => {
        ready.reject(Error('Unable to open the DSH session stream'));
        socket.close();
      });
      return {ready: ready.promise, closed: closed.promise, close: () => socket.close()};
    },
  };
}

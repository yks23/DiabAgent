/** Correlated worker/native calls. No automatic retries of side effects. */
export function createWorkerToolTransport(channel, {timeoutMs = 120000} = {}) {
  const pending = new Map();
  let closed = false;
  const receive = event => {
    const message = event.data;
    if (message?.type !== 'sweet.tool.result') return;
    const item = pending.get(message.id);
    if (!item || message.sessionId !== item.sessionId) return;
    pending.delete(message.id);
    item.cleanup();
    if (message.ok === true) item.resolve(message.result);
    else item.reject(new Error(typeof message.error === 'string' ? message.error : 'Native tool failed'));
  };
  channel.addEventListener('message', receive);
  return {
    invoke({sessionId, callId, name, arguments: args}, signal) {
      if (closed) return Promise.reject(new Error('Tool transport closed'));
      if (!sessionId || !callId || !name) return Promise.reject(new Error('Missing tool identity'));
      if (signal?.aborted) return Promise.reject(new Error('Tool call cancelled'));
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const cancel = reason => {
          if (!pending.delete(id)) return;
          cleanup();
          channel.postMessage({type: 'sweet.tool.cancel', id, sessionId});
          reject(new Error(reason));
        };
        const abort = () => cancel('Tool call cancelled');
        const timer = setTimeout(() => cancel('Native tool timed out; execution status may be unknown'), timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
        };
        pending.set(id, {sessionId, resolve, reject, cleanup});
        signal?.addEventListener('abort', abort, {once: true});
        try {
          channel.postMessage({type: 'sweet.tool.call', id, sessionId, callId, name, arguments: args});
        } catch (error) {
          pending.delete(id); cleanup(); reject(error);
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      channel.removeEventListener('message', receive);
      for (const item of pending.values()) {
        item.cleanup(); item.reject(new Error('Tool transport closed'));
      }
      pending.clear();
    },
  };
}

/** Route only the configured model's chat endpoint through the native host. */
export function installNativeModelFetch(channel, baseUrl) {
  const original = globalThis.fetch.bind(globalThis);
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const pending = new Map();
  channel.addEventListener('message', event => {
    const data = event.data;
    if (data?.type !== 'sweet.model.result') return;
    const item = pending.get(data.id);
    if (!item) return;
    pending.delete(data.id); item.cleanup();
    if (data.ok) item.resolve(new Response(data.body, {status: data.status, headers: data.headers}));
    else item.reject(new Error(data.error || 'Native model request failed'));
  });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== endpoint) return original(input, init);
    if (request.method !== 'POST') throw new Error('Model bridge only permits POST');
    const body = await request.text();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (!pending.delete(id)) return;
        cleanup(); channel.postMessage({type: 'sweet.model.cancel', id});
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      const timer = setTimeout(() => {
        pending.delete(id); cleanup(); channel.postMessage({type: 'sweet.model.cancel', id});
        reject(new Error('Native model request timed out'));
      }, 180000);
      const cleanup = () => {clearTimeout(timer); request.signal.removeEventListener('abort', abort);};
      pending.set(id, {resolve, reject, cleanup});
      request.signal.addEventListener('abort', abort, {once: true});
      if (request.signal.aborted) {abort(); return;}
      channel.postMessage({type: 'sweet.model.request', id, body});
    });
  };
}

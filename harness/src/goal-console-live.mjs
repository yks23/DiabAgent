/** Authenticated SSE. Read the system once for all connected browsers. */
export function createGoalLive(snapshot, {interval = 900, event = 'agents'} = {}) {
  const clients = new Set();
  let timer, sampling = false, lastHeartbeat = 0;

  function disconnect(client) {
    clients.delete(client);
    if (!clients.size) { clearInterval(timer); timer = undefined; }
  }
  function write(client, data, {isHeartbeat = false} = {}) {
    if (client.response.destroyed || client.response.writableEnded) {
      disconnect(client);
      return false;
    }
    if (client.response.writableNeedDrain) {
      const now = Date.now();
      client.stalledSince ??= now;
      if (now - client.stalledSince > 15_000) {
        disconnect(client);
        try { client.response.destroy(); } catch {}
      }
      return false;
    }
    client.stalledSince = null;
    try {
      const ok = client.response.write(data);
      if (!ok && !isHeartbeat) client.stalledSince = Date.now();
      return true;
    } catch {
      disconnect(client);
      try { client.response.destroy(); } catch {}
      return false;
    }
  }
  async function sample() {
    if (sampling) return;
    for (const client of clients) if (!client.isAuthorized()) {
      write(client, 'event: signed-out\ndata: {}\n\n');
      try { client.response.end(); } catch {}
      disconnect(client);
    }
    if (!clients.size) return;
    sampling = true;
    try {
      const current = JSON.stringify(await snapshot());
      const now = Date.now();
      const heartbeat = now - lastHeartbeat >= 12000;
      for (const client of clients) {
        if (!client.isAuthorized()) continue;
        const changed = client.previous !== current;
        if (changed) {
          if (write(client, 'event: ' + event + '\ndata: ' + current + '\n\n')) client.previous = current;
        } else if (heartbeat) write(client, ': heartbeat\n\n', {isHeartbeat: true});
      }
      if (heartbeat) lastHeartbeat = now;
    } catch {
      for (const client of clients) if (client.previous !== null && client.isAuthorized()) {
        if (write(client, 'event: delayed\ndata: {}\n\n')) client.previous = null;
      }
    } finally { sampling = false; }
  }
  return {
    subscribe(response, isAuthorized) {
      if (clients.size >= 48) return false;
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      const client = {response, isAuthorized, stalledSince: null};
      clients.add(client);
      response.once('close', () => disconnect(client));
      response.once('error', () => disconnect(client));
      write(client, 'retry: 3000\n\n');
      if (clients.size && !timer) {
        timer = setInterval(() => void sample(), interval);
        timer.unref();
      }
      void sample();
      return true;
    },
  };
}

/** Keep the deployed interface usable when no templated goals exist yet. */
export function parseUnitStates(text) {
  return new Map(text.trim().split(/\n\s*\n/).flatMap(block => {
    const properties = Object.fromEntries(block.split('\n').flatMap(line => {
      const at = line.indexOf('=');
      return at < 0 ? [] : [[line.slice(0, at), line.slice(at + 1)]];
    }));
    if (!properties.Id || !properties.ActiveState) return [];
    return [[properties.Id, {state: properties.ActiveState, detail: properties.SubState,
      enabled: ['enabled', 'enabled-runtime'].includes(properties.UnitFileState),
      pid: Number(properties.MainPID) || null, restarts: Number(properties.NRestarts) || 0}]];
  }));
}

// One daemon subscription per thread serves all of its connected browser tabs.
export function openCodexLive({call, scoped, inProject, userText, keepAttached}) {
  const rooms = new Map();
  let closed = false;

  function publish(id, event) {
    const room = rooms.get(id);
    if (!room) return;
    for (const send of room.listeners) {
      try { send({...event, threadId: id}); } catch { room.listeners.delete(send); }
    }
  }
  function reset(id) { publish(id, {type: 'reset'}); }
  function flush(id, room) {
    clearTimeout(room.flushTimer);
    room.flushTimer = null;
    for (const key of room.dirty) {
      const row = room.items.get(key);
      if (!row) continue;
      publish(id, {type: 'message', turnId: row.turnId, message: {...row.message}});
    }
    room.dirty.clear();
  }
  function schedule(id, room, itemId) {
    room.dirty.add(itemId);
    room.flushTimer ??= setTimeout(() => flush(id, room), 50);
  }
  function expire(id, room) {
    clearTimeout(room.expiry);
    if (room.listeners.size || closed) return;
    room.expiry = setTimeout(() => {
      if (room.listeners.size) return;
      if (keepAttached(id)) { expire(id, room); return; }
      // Release only after the web-originated turn no longer needs approval events.
      rooms.delete(id);
      clearTimeout(room.flushTimer);
      clearTimeout(room.retry);
      if (room.attached) void call('thread/unsubscribe', {threadId: id}).catch(() => {});
    }, 30000);
    room.expiry.unref?.();
  }
  async function attach(id, room) {
    if (room.attached || closed) return;
    if (room.attaching) return room.attaching;
    room.attaching = (async () => {
      await scoped(id);
      const result = await call('thread/resume', {threadId: id, excludeTurns: true});
      if (result.thread.id !== id || !inProject(result.thread)) throw Object.assign(Error('此项目中没有这个 Codex 会话'), {status: 404});
      room.attached = true;
      room.backoff = 400;
      reset(id);
    })();
    try { await room.attaching; }
    finally { room.attaching = undefined; }
  }
  function retry(id, room) {
    clearTimeout(room.retry);
    if (closed || !room.listeners.size || rooms.get(id) !== room) return;
    room.retry = setTimeout(() => {
      if (!room.listeners.size || closed || rooms.get(id) !== room) return;
      attach(id, room).catch(() => { room.backoff = Math.min(room.backoff * 2, 8000); retry(id, room); });
    }, room.backoff);
    room.retry.unref?.();
  }
  function disconnect() {
    for (const [id, room] of rooms) {
      if (room.attached) {
        room.attached = false;
        // A disconnect can skip arbitrary tokens. Reconcile when we reattach.
        for (const row of room.items.values()) { row.prefix = row.message.text; row.needsSeed = true; }
        reset(id);
      }
      retry(id, room);
    }
  }
  function messageRow(room, turnId, itemId, role) {
    let row = room.items.get(itemId);
    if (!row) {
      row = {turnId, message: {id: itemId, role, text: ''}, needsSeed: true, prefix: ''};
      room.items.set(itemId, row);
    }
    return row;
  }
  function notify(method, params) {
    const id = params.threadId;
    const room = rooms.get(id);
    if (!room) return;
    const turnId = params.turnId || params.turn?.id;
    if (method === 'item/agentMessage/delta' && turnId && typeof params.delta === 'string' && params.itemId) {
      const row = messageRow(room, turnId, params.itemId, 'assistant');
      row.message.text += params.delta;
      schedule(id, room, params.itemId);
    } else if ((method === 'item/started' || method === 'item/completed') && turnId) {
      const item = params.item;
      if (item?.type !== 'agentMessage' && item?.type !== 'userMessage') return;
      const row = messageRow(room, turnId, item.id, item.type === 'agentMessage' ? 'assistant' : 'user');
      row.message.text = item.type === 'agentMessage' ? item.text : userText(item.content);
      if (item.clientId) row.message.requestId = item.clientId;
      row.needsSeed = false;
      schedule(id, room, item.id);
    } else if (method === 'turn/completed' || method === 'turn/started') {
      flush(id, room);
      // Keep the newest turn's completed text until the daemon's history catches up.
      if (method === 'turn/started') {
        for (const [key, row] of room.items) if (row.turnId !== turnId) room.items.delete(key);
      }
      reset(id);
    } else if (method === 'thread/status/changed' || method === 'serverRequest/resolved' ||
        method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' ||
        method === 'item/tool/requestUserInput') reset(id);
  }
  function overlay(id, turns, history) {
    const room = rooms.get(id);
    if (!room) return history;
    const turnIds = new Set(turns.map(t => t.id));
    const rows = new Map(history.map(message => [message.id, message]));
    // A second tab can enter after item/started. Seed the current turn's
    // existing prefix so the very next delta extends its visible message.
    for (const item of turns[0]?.items ?? []) {
      if (item.type !== 'agentMessage' || !item.text || room.items.has(item.id)) continue;
      const row = messageRow(room, turns[0].id, item.id, 'assistant');
      row.message.text = item.text;
      row.prefix = item.text;
    }
    for (const row of room.items.values()) {
      if (!turnIds.has(row.turnId)) continue;
      const native = rows.get(row.message.id);
      if (native?.text && row.needsSeed) {
        // On reconnection disk can contain both a missing middle and some of
        // the newly received suffix. Item/completed always replaces this with
        // the canonical full text.
        const suffix = row.message.text.slice(row.prefix.length);
        const base = row.prefix.startsWith(native.text) ? row.prefix : native.text;
        if (base.endsWith(suffix) || native.text.startsWith(row.message.text)) row.message.text = base;
        else {
          let overlap = Math.min(suffix.length, base.length);
          while (overlap && !base.endsWith(suffix.slice(0, overlap))) overlap--;
          row.message.text = base + suffix.slice(overlap);
        }
        row.needsSeed = false;
      }
      if (row.message.text) rows.set(row.message.id, {...row.message});
    }
    return [...rows.values()];
  }
  async function subscribe(id, emit) {
    // IDs supplied by another client must be scoped before watching any events.
    await scoped(id);
    let room = rooms.get(id);
    if (!room) {
      room = {listeners: new Set(), items: new Map(), dirty: new Set(), backoff: 400};
      rooms.set(id, room);
    }
    clearTimeout(room.expiry);
    room.listeners.add(emit);
    try {
      if (room.attached) emit({type: 'reset', threadId: id});
      else await attach(id, room);
    } catch (error) { room.listeners.delete(emit); expire(id, room); throw error; }
    return () => { room.listeners.delete(emit); expire(id, room); };
  }
  return {subscribe, notify, publish, overlay, disconnect, reset, close() {
    closed = true;
    for (const room of rooms.values()) {
      clearTimeout(room.flushTimer); clearTimeout(room.retry); clearTimeout(room.expiry);
      room.listeners.clear();
    }
    rooms.clear();
  }};
}

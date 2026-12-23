import {lstat, open, readdir} from 'node:fs/promises';
import path from 'node:path';

const day = 86400000;
const sessionName = /^session-(?:[a-f0-9]{32}|[a-f0-9-]{36})$/;

async function directories(parent) {
  try { return (await readdir(parent, {withFileTypes: true})).filter(entry => entry.isDirectory()); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

// The v4 log is append-only. Keep only turn boundaries, never the transcript.
export function createTurnReader() {
  const cache = new Map();
  function boundary(line, turns, since) {
    if (!/"type"\s*:\s*"turn\/(?:start|end)"/.test(line.subarray(0, 100).toString())) return;
    const {type, data, time} = JSON.parse(line);
    if (!Number.isFinite(time) || time < since || !Number.isSafeInteger(data?.turn)) return;
    const id = data.turn;
    if (type === 'turn/start') turns.set(id, {turn: id, at: time, status: 'open'});
    if (type === 'turn/end' && turns.has(id)) {
      const turn = turns.get(id);
      turns.set(id, {...turn, finishedAt: time, status: ['completed', 'interrupted', 'aborted'].includes(data.reason?.kind) ? data.reason.kind : 'ended'});
    }
  }

  async function readSession(file, since) {
    const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info?.isFile() || info.mtimeMs < since) { cache.delete(file); return []; }
    let entry = cache.get(file);
    if (!entry || entry.ino !== info.ino || entry.size > info.size || (entry.size === info.size && entry.modified !== info.mtimeMs)) {
      entry = {ino: info.ino, offset: 0, turns: new Map()};
    }
    if (entry.offset < info.size) {
      entry = {...entry, turns: new Map(entry.turns)};
      const handle = await open(file, 'r');
      const stream = handle.createReadStream({start: entry.offset, end: info.size - 1, autoClose: false});
      let tail = Buffer.alloc(0);
      try {
        for await (const chunk of stream) {
          const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
          let start = 0, newline;
          while ((newline = data.indexOf(10, start)) >= 0) {
            boundary(data.subarray(start, newline), entry.turns, since);
            entry.offset += newline - start + 1;
            start = newline + 1;
          }
          tail = data.subarray(start);
        }
      } finally { await handle.close(); }
    }
    cache.set(file, entry);
    entry.size = info.size;
    entry.modified = info.mtimeMs;
    for (const [id, turn] of entry.turns) if (turn.at < since) entry.turns.delete(id);
    return [...entry.turns.values()];
  }

  return async function readAgentTurns(home, since) {
    for (const [file, entry] of cache) if (entry.modified < since - day) cache.delete(file);
    const root = path.join(home, 'sessions');
    const rows = [];
    for (const bucket of await directories(root)) {
      const parent = path.join(root, bucket.name);
      for (const session of await directories(parent)) {
        if (!sessionName.test(session.name)) continue;
        const turns = await readSession(path.join(parent, session.name, 'session.v4.jsonl'), since);
        for (const turn of turns) rows.push({...turn, key: session.name + ':' + turn.turn});
      }
    }
    return rows;
  };
}

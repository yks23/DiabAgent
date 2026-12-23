import {randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';

const conflict = message => Object.assign(Error(message), {status: 409});
const directoryMissing = error => { if (error.code !== 'ENOENT') throw error; return []; };

// Persist the submit intent before dispatch. A lost transport acknowledgement
// must be reconciled using Codex's client message ID, never by resending text.
export function openCodexSteering({receiptDir, scoped, deliver, reconcile, acknowledge, existing, publish}) {
  const directory = path.join(receiptDir, 'steering');
  const locks = new Map(), workers = new Map(), retries = new Map();
  let stopped = false;
  const file = id => path.join(directory, id + '.json');
  const load = id => readFile(file(id), 'utf8').then(JSON.parse, directoryMissing);
  const view = rows => rows.map(({requestId, text, status, createdAt, turnId, error}) =>
    ({requestId, text, status, createdAt, ...(turnId ? {turnId} : {}), ...(error ? {error} : {})}));
  function edit(id, change) {
    const task = (locks.get(id) ?? Promise.resolve()).then(async () => {
      const rows = await load(id);
      if (await change(rows)) {
        await mkdir(directory, {recursive: true, mode: 0o700});
        const tmp = file(id) + '.' + randomUUID();
        await writeFile(tmp, JSON.stringify(rows), {mode: 0o600, flag: 'wx'});
        await rename(tmp, file(id));
        publish(id, {type: 'queue', queue: view(rows)});
      }
      return rows;
    });
    const barrier = task.catch(() => {});
    locks.set(id, barrier);
    barrier.then(() => { if (locks.get(id) === barrier) locks.delete(id); });
    return task;
  }
  function setState(id, requestId, update) {
    return edit(id, rows => {
      const row = rows.find(r => r.requestId === requestId);
      if (!row) return false;
      Object.assign(row, update);
      return true;
    });
  }
  function later(id, ms = 4000) {
    if (stopped || retries.has(id)) return;
    const timer = setTimeout(() => { retries.delete(id); kick(id); }, ms);
    timer.unref?.();
    retries.set(id, timer);
  }
  async function processRow(id, row) {
    let submitting = row.status === 'sending' || row.status === 'uncertain';
    try {
      if (submitting) {
        const turnId = await reconcile(id, row);
        if (!turnId) {
          if (row.status !== 'uncertain') await setState(id, row.requestId, {status: 'uncertain', error: '正在核对上次提交的回执'});
          later(id, 8000);
          return false;
        }
        await acknowledge(id, row, turnId);
        await setState(id, row.requestId, {status: 'delivered', turnId, error: undefined});
        return true;
      }
      const turnId = await deliver(id, row, async (target, status = 'sending') => {
        if (stopped) throw Error('Bridge stopped');
        await setState(id, row.requestId, {status, turnId: target, error: undefined});
        submitting = status === 'sending';
      });
      await acknowledge(id, row, turnId);
      await setState(id, row.requestId, {status: 'delivered', turnId, error: undefined});
      return true;
    } catch (error) {
      if (stopped) return false;
      const reconciling = row.status === 'sending' || row.status === 'uncertain';
      if (!reconciling && (error.submissionRejected || error.status === 404 || error.status === 400)) {
        await setState(id, row.requestId, {status: 'failed', error: error.message});
        return true;
      }
      if (submitting && row.status !== 'uncertain') {
        await setState(id, row.requestId, {status: 'uncertain', error: '正在核对上次提交的回执'});
      }
      later(id);
      return false;
    }
  }
  function kick(id) {
    if (stopped) return;
    if (workers.has(id)) { workers.get(id).again = true; return; }
    const worker = {again: false};
    workers.set(id, worker);
    (async () => {
      do {
        worker.again = false;
        const rows = await edit(id, () => false);
        const row = rows.find(r => !['delivered', 'failed'].includes(r.status));
        if (stopped || !row) continue;
        if (!await processRow(id, row)) break;
        worker.again = true;
      } while (worker.again && !stopped);
    })().catch(() => later(id)).finally(() => {
      workers.delete(id);
      if (worker.again && !retries.has(id)) kick(id);
    });
  }
  const initialized = readdir(directory).catch(directoryMissing).then(files => {
    for (const name of files) if (/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.json$/i.test(name)) kick(name.slice(0, -5));
  });
  // Surface storage errors to clients without an unhandled startup rejection.
  initialized.catch(() => {});
  return {
    async enqueue(id, text, requestId, fingerprint, retryFailed) {
      await initialized;
      await scoped(id);
      let result;
      await edit(id, async rows => {
        const prior = rows.find(row => row.requestId === requestId);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw conflict('同一发送编号已用于其他消息');
          const retry = retryFailed && prior.status === 'failed';
          if (retry) { prior.status = 'queued'; delete prior.error; }
          result = {accepted: true, requestId, status: prior.status, turnId: prior.turnId};
          return retry;
        }
        const receipt = await existing(id, requestId);
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) throw conflict('同一发送编号已用于其他消息');
          if (!receipt.turnId) throw Object.assign(Error('上次发送的结果尚未确认'), {status: 503});
          result = {accepted: true, requestId, status: 'delivered', turnId: receipt.turnId};
          return false;
        }
        rows.push({requestId, fingerprint, text, createdAt: Date.now(), status: 'queued'});
        result = {accepted: true, requestId, status: 'queued'};
        return true;
      });
      kick(id);
      return result;
    },
    async lookup(id, requestId, fingerprint) {
      const rows = await edit(id, () => false);
      const row = rows.find(entry => entry.requestId === requestId);
      if (!row) return null;
      if (row.fingerprint !== fingerprint) throw conflict('同一发送编号已用于其他消息');
      return {accepted: true, requestId, status: row.status, turnId: row.turnId};
    },
    async read(id, known = []) {
      await initialized;
      const seen = new Set(known.map(m => m.requestId).filter(Boolean));
      const rows = await edit(id, rows => {
        let changed = false;
        for (let index = rows.length - 1; index >= 0; index--) {
          const row = rows[index];
          if (row.status === 'delivered' && (seen.has(row.requestId) || Date.now() - row.createdAt > 86400000)) {
            rows.splice(index, 1);
            changed = true;
          }
        }
        return changed;
      });
      return view(rows);
    },
    close() { stopped = true; for (const timer of retries.values()) clearTimeout(timer); retries.clear(); },
  };
}

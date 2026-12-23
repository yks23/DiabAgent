import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const fail = (status, message) => Object.assign(Error(message), {status});

export function openThreadActions({project, receiptDir, call, scoped, inProject, info, sendInitial, validateSelection}) {
  const directory = path.join(receiptDir, 'threads');
  const active = new Map();
  async function createOrFork(parent, text, requestId, fingerprint, selection) {
    if (parent) await scoped(parent);
    await mkdir(directory, {recursive: true, mode: 0o700});
    const file = path.join(directory, requestId + '.json');
    const save = async record => {
      const temp = file + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(record), {mode: 0o600, flag: 'wx'});
      await rename(temp, file);
    };
    let record = {fingerprint};
    let first = true;
    try { await writeFile(file, JSON.stringify(record), {mode: 0o600, flag: 'wx'}); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      first = false;
      record = JSON.parse(await readFile(file, 'utf8'));
      if (record.fingerprint !== fingerprint) throw fail(409, '该请求编号已用于另一个会话操作');
      if (record.complete) return {session: record.session};
      if (!record.session) throw fail(503, '上次创建结果待确认，请先刷新会话列表');
    }
    let thread;
    if (first) {
      if (selection !== undefined) {
        try { await validateSelection(selection); }
        catch (error) { await unlink(file); throw error; }
      }
      try {
        ({thread} = parent ? await call('thread/fork', {threadId: parent, excludeTurns: true}) :
          await call('thread/start', {cwd: project, ...(selection && {modelProvider: selection.provider, model: selection.model, allowProviderModelFallback: false}), threadSource: 'user', historyMode: 'paginated', ephemeral: false}));
      } catch (error) {
        if (error.rpcError) await unlink(file);
        throw error;
      }
      if (!inProject(thread) || !uuid.test(thread.id) || thread.id === parent) throw fail(503, 'Codex 返回的会话与项目不匹配');
      record.session = info(thread);
      record.complete = Boolean(parent);
      await save(record);
    } else {
      ({thread} = await call('thread/read', {threadId: record.session.id, includeTurns: false}));
      if (!inProject(thread) || thread.id !== record.session.id) throw fail(404, '创建的会话已不可用');
    }
    if (!parent) {
      await sendInitial(thread, {text, requestId, ...(selection && {selection})});
      record.complete = true;
      await save(record);
    }
    return {session: record.session};
  }
  function run(parent, body) {
    const {requestId, text, selection} = body ?? {};
    if (typeof requestId !== 'string' || !uuid.test(requestId) ||
        (!parent && (typeof text !== 'string' || !text.trim() || text.length > 16000))) throw fail(400, '会话请求无效');
    const fingerprint = createHash('sha256').update(JSON.stringify(selection ? [parent, text, selection.provider, selection.model, selection.effort ?? null] : [parent, text])).digest('hex');
    const pending = active.get(requestId);
    if (pending) {
      if (pending.fingerprint !== fingerprint) throw fail(409, '该请求编号已用于另一个会话操作');
      return pending.task;
    }
    const task = createOrFork(parent, text, requestId, fingerprint, selection).finally(() => active.delete(requestId));
    active.set(requestId, {fingerprint, task});
    return task;
  }
  return {create: body => run(null, body), fork: (id, body) => run(id, body)};
}

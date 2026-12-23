import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {openThreadActions} from './codex-thread-actions.mjs';

test('creation retries the first message in the same thread and forks once per request', async t => {
  const receiptDir = await mkdtemp(path.join(os.tmpdir(), 'web-threads-'));
  t.after(() => rm(receiptDir, {recursive: true, force: true}));
  const project = '/project';
  const threads = new Map(), calls = [], sends = [];
  const options = {
    validateSelection: async selected => assert.equal(selected.provider, 'provider'),
    project, receiptDir, inProject: thread => thread.cwd === project, info: thread => ({id: thread.id}),
    scoped: async id => {
      if (!threads.has(id)) throw Object.assign(Error('foreign thread'), {status: 404});
    },
    call: async (method, params) => {
      calls.push({method, params});
      if (method === 'thread/read') return {thread: threads.get(params.threadId)};
      if (method === 'thread/fork') assert.ok(threads.has(params.threadId));
      else { assert.equal(method, 'thread/start'); assert.equal(params.cwd, project); }
      const thread = {id: randomUUID(), cwd: project};
      threads.set(thread.id, thread);
      return {thread};
    },
    sendInitial: async (thread, input) => {
      sends.push({thread: thread.id, ...input});
      if (sends.length === 1) throw Error('initial request unavailable');
    },
  };
  const body = {text: 'hello', requestId: randomUUID()};
  const first = openThreadActions(options);
  await assert.rejects(first.create(body), /initial request unavailable/);
  const next = openThreadActions(options);
  const [a, b] = await Promise.all([next.create(body), next.create(body)]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, await next.create(body));
  assert.deepEqual(sends[0], sends[1]);
  assert.equal(calls.filter(x => x.method === 'thread/start').length, 1);
  await assert.rejects(next.create({...body, text: 'different'}), {status: 409});
  const fork = {requestId: randomUUID()};
  await assert.rejects(next.fork(randomUUID(), fork), {status: 404});
  const {session} = await next.fork(a.session.id, fork);
  assert.notEqual(session.id, a.session.id);
  assert.deepEqual(await next.fork(a.session.id, fork), {session});
  assert.equal(calls.filter(x => x.method === 'thread/fork').length, 1);
  assert.equal(sends.length, 2);
  const selection = {provider: 'provider', model: 'model', effort: 'high'};
  await next.create({...body, requestId: randomUUID(), selection});
  assert.deepEqual(sends.at(-1).selection, selection);
  const created = calls.filter(x => x.method === 'thread/start').at(-1).params;
  assert.equal(created.model, selection.model);
  assert.equal(created.modelProvider, selection.provider);
  assert.equal(created.allowProviderModelFallback, false);
});

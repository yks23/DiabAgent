import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, readFile, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openFeedbackWorker} from './feedback-worker.mjs';

const first = '1'.repeat(32), second = '2'.repeat(32);
const patch = {path: 'src/example.mjs', diff: '--- a/src/example.mjs\n+++ b/src/example.mjs\n@@ -1 +1 @@\n-old\n+new\n'};
const fixtureHash = 'a'.repeat(64);
const verdict = {passed: true, outcome: 'verified', criterion: '应显示已连接', summary: '同一用例先失败后通过',
  before: {passed: false, fixtureHash, detail: '返回了内部状态码'}, after: {passed: true, fixtureHash, detail: '已连接'}, changes: [patch]};
async function waitFor(fn) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Timed out waiting for goal');
}
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'flaw-worker-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const ids = [first], state = new Map(), counts = {start: 0, resume: 0, finish: 0, verify: 0};
  const read = id => ({threadId: 'thread-' + id, turnStatus: 'running', goalStatus: 'active',
    events: [{id: 'tool-1', kind: 'tool', text: '已读取案例'}], ...state.get(id)});
  const options = {root, store: {pendingIds: async () => ids, get: async id => ({id, text: '案例'})}, scanMs: 15, pollMs: 10,
    native: {async start(id) {counts.start++; return read(id);}, async status(id) {return read(id);},
      async resume(id) {counts.resume++; return read(id);},
      async finish(id, {status}) {counts.finish++; state.set(id, {goalStatus: status});}},
    async prepare() {}, async verify() {counts.verify++; return verdict;}};
  const create = () => {
    const worker = openFeedbackWorker(options);
    t.after(() => worker.close());
    worker.start();
    return worker;
  };
  return {root, ids, state, counts, options, create};
}

test('different flaws have independent native goals; duplicates and a service restart reattach to the original', async t => {
  const f = await fixture(t);
  f.ids.push(second);
  const a = f.create(); a.notify(); a.notify();
  await waitFor(async () => (await a.goal(second))?.threadId);
  assert.equal(f.counts.start, 2);
  await a.close();
  const b = f.create();
  f.state.set(second, {readyForVerification: true});
  await waitFor(async () => (await b.status(second)).verified === true && (await b.status(second)).status === 'completed');
  assert.equal((await b.status(first)).status, 'running');
  assert.equal((await b.goal(second)).verification.before.passed, false);
  assert.equal((await b.goal(second)).events.filter(e => e.nativeId === 'tool-1').length, 1);
  assert.equal(f.counts.start, 2);
  const result = await b.status(second);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.root, result.patchPath))), [patch]);
  assert.deepEqual(await b.changes(second), [patch]);
  await assert.rejects(b.retry(second), {status: 409});
});

test('a native completion without behavioral proof cannot publish even if the subagent claims success', async t => {
  const f = await fixture(t);
  f.state.set(first, {goalStatus: 'complete'});
  f.options.verify = async () => ({...verdict, before: {passed: true, detail: '原版也通过'}});
  const w = f.create();
  await waitFor(async () => (await w.status(first)).status === 'failed');
  const record = await w.status(first), goal = await w.goal(first);
  assert.equal(record.verified, false);
  assert.equal(goal.verification.status, 'inconclusive');
  assert.equal(f.counts.resume, 2); assert.equal(f.counts.start, 1);
  assert.deepEqual(await w.changes(first), []);
});

test('failed verification sends observations to the same thread; independent proof can then release its patch', async t => {
  const f = await fixture(t);
  f.state.set(first, {readyForVerification: true});
  f.options.verify = async ({onEvent}) => {
    await onEvent({phase: 'baseline', message: '运行原版案例'});
    if (++f.counts.verify === 1) return {...verdict, outcome: 'failed', passed: false, after: {passed: false, detail: '仍然是状态码'}};
    return verdict;
  };
  let resumed;
  f.options.native.resume = async (id, data) => {resumed = data; return {threadId: 'thread-' + id, goalStatus: 'active'};};
  const w = f.create();
  await waitFor(async () => (await w.status(first)).status === 'completed');
  assert.match(resumed.text, /仍然是状态码/); assert.ok(resumed.requestId);
  assert.equal(f.counts.start, 1);
  assert.equal((await w.status(first)).attempts, 2);
  assert.ok((await w.goal(first)).events.some(e => e.phase === 'baseline' && e.at));
});

test('an unfinished source turn does not block others; manual retry is idempotent and preserves the thread', async t => {
  const f = await fixture(t);
  f.ids.push(second);
  let waiting = true;
  f.options.store.finalize = async id => ({ready: id !== first || !waiting});
  f.options.native.status = async id => ({threadId: 'thread-' + id, goalStatus: 'paused', readyForVerification: true});
  f.options.verify = async () => ({...verdict, passed: false, outcome: 'not_reproduced'});
  const w = f.create();
  await waitFor(async () => (await w.status(second)).status === 'failed');
  assert.equal((await w.status(first)).attempts, 1);
  assert.ok((await w.goal(first)).threadId);
  assert.equal(f.counts.resume, 0);
  await Promise.all([w.retry(second), w.retry(second)]);
  await waitFor(async () => (await w.status(second)).attempts === 2 && (await w.status(second)).status === 'failed');
  assert.equal(f.counts.resume, 0);
  assert.equal(f.counts.start, 2);
  waiting = false; w.notify();
  await waitFor(async () => (await w.status(first)).status === 'failed');
  assert.equal(f.counts.start, 2);
});

test('a reproduction retry verifies the sealed candidate and retains the first observation on the same thread', async t => {
  const f = await fixture(t);
  f.state.set(first, {readyForVerification:true});
  f.options.verify = async () => ++f.counts.verify === 1 ?
    {...verdict, passed:false, outcome:'not_reproduced', before:{passed:true, fixtureHash}, after:null} : verdict;
  const worker = f.create();
  await waitFor(async () => (await worker.status(first)).status === 'failed');
  const originalThread = (await worker.goal(first)).threadId;
  await Promise.all([worker.retry(first), worker.retry(first)]);
  await waitFor(async () => (await worker.status(first)).status === 'completed');
  const goal = await worker.goal(first);
  assert.equal(goal.threadId, originalThread);
  assert.equal(f.counts.start,1); assert.equal(f.counts.resume,0); assert.equal(f.counts.verify,2);
  assert.deepEqual(goal.events.filter(e => e.verification).map(e => e.verification.status), ['not_reproduced','verified']);
});

test('older generated patches stay readable without being marked verified', async t => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'private/feedback-edits', first);
  await mkdir(path.join(dir, 'attempt-1'), {recursive: true});
  await writeFile(path.join(dir, 'status.json'), JSON.stringify({id:first, status:'completed', attempts:1, files:['src/example.mjs']}));
  await writeFile(path.join(dir, 'attempt-1/changes.json'), JSON.stringify([patch]));
  const w = f.create();
  assert.deepEqual(await w.changes(first), [patch]);
  assert.equal(await w.goal(first), undefined);
  assert.equal((await w.status(first)).verified, undefined);
  await w.retry(first);
  await waitFor(async () => (await w.goal(first))?.threadId);
  assert.deepEqual((await w.legacy(first)).changes, [patch]);
});

test('startup adopts failed legacy repairs once, preserves their reason and reattaches after restart', async t => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'private/feedback-edits', first);
  await mkdir(dir, {recursive:true});
  const updatedAt = '2026-11-01T00:00:00.000Z';
  await writeFile(path.join(dir, 'status.json'), JSON.stringify({id:first, status:'failed',
    attempts:1, failures:1, retryAt:null, summary:'旧处理器达到轮次上限', updatedAt, files:[]}));
  const worker = f.create();
  // The background scan alone must claim old failures, with no browser retry.
  await waitFor(async () => (await worker.goal(first))?.threadId);
  await Promise.all([worker.retry(first), worker.retry(first)]);
  await worker.close();
  const restored = f.create();
  f.state.set(first, {readyForVerification:true});
  await waitFor(async () => (await restored.status(first)).status === 'completed');
  const record = await restored.goal(first);
  assert.equal(f.counts.start, 1);
  assert.equal((await restored.status(first)).attempts, 2);
  assert.equal(record.events.filter(e => e.phase === 'legacy').length, 1);
  assert.ok(record.events.some(e => e.phase === 'legacy' && e.at === updatedAt && e.message.includes('轮次上限')));
});

test('a report submitted mid-turn starts immediately and its original goal receives the completed capture once', async t => {
  const f = await fixture(t);
  let ended = false, resumed;
  const report = () => ({agentId: 'fixture-agent', text: '状态标签错误', turnId: 1, itemId: 7,
    completion: ended ? {supplemented:true} : undefined, evidence:{turn:{status: ended ? 'completed' : 'running',
      items:[{id:7, type:'tool', name:'read_connection', ...(ended && {output:'online'})}]}}});
  f.options.store.get = async () => report();
  f.options.store.finalize = async () => ({ready:ended});
  f.options.prepare = async ({dir}) => {
    await mkdir(path.join(dir,'candidate'), {recursive:true});
    await writeFile(path.join(dir,'candidate/REPORT.json'), '{}');
  };
  f.state.set(first, {readyForVerification:true});
  f.options.native.resume = async (id, data) => { f.counts.resume++; resumed = data; return {threadId:'thread-'+id,goalStatus:'active'}; };
  f.options.modelFileFor = row => '/agent-config/' + row.agentId + '/model.json';
  f.options.verify = async ({report, modelFile}) => {
    assert.equal(report.evidence.turn.items[0].output,'online');
    assert.equal(modelFile, '/agent-config/fixture-agent/model.json');
    return verdict;
  };
  const worker = f.create();
  await waitFor(async () => (await worker.status(first)).stage === '等待本轮会话结束');
  assert.equal(f.counts.start, 1);
  ended = true; worker.notify();
  await waitFor(async () => (await worker.status(first)).status === 'completed');
  const onDisk = JSON.parse(await readFile(path.join(f.root, 'private/feedback-goals', first, 'candidate/REPORT.json')));
  assert.equal(onDisk.selected.output, 'online');
  assert.equal(f.counts.resume, 1); assert.ok(resumed.requestId);
});

test('a disconnected verifier bridge reattaches and rejects evidence from different inputs', async t => {
  const f = await fixture(t);
  let polls = 0;
  f.options.native.status = async id => {
    if (!polls++) throw Object.assign(Error('offline'), {status:503});
    return {threadId:'thread-'+id, goalStatus:'active', readyForVerification:true};
  };
  f.options.verify = async () => ({...verdict, after:{...verdict.after, fixtureHash:'b'.repeat(64)}});
  const worker = f.create();
  await waitFor(async () => (await worker.status(first)).status === 'failed');
  const goal = await worker.goal(first);
  assert.equal(f.counts.start,1);
  assert.equal(goal.verification.status,'inconclusive');
  assert.ok(goal.events.some(e => e.phase === 'connection'));
  assert.deepEqual(await worker.changes(first), []);
});

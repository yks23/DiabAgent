import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {openAgentFeedbackStore} from './agent-feedback-store.mjs';

const sessionId = 'session-' + 'a'.repeat(32), otherSession = 'session-' + 'b'.repeat(32);
const text = value => [{type: 'text', text: value}];
const event = (seq, type, data) => ({seq, time: seq * 1000, type, data});
const create = (turn, id, extra = {}) => ({requestId: randomUUID(), sessionId: id, turnId: turn, text: '请检查这次操作', ...extra});
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-feedback-evidence-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = path.join(root, 'home'), journal = path.join(home, 'glucose', 'relay-requests');
  await mkdir(journal, {recursive: true});
  const nativeAgents = {describe: async id => {
    if (id !== 'sample') throw Object.assign(Error('missing agent'), {status: 404});
    return {name: '示例', workspaceId: 'workspace'};
  }, home: () => home};
  const store = openAgentFeedbackStore({root, nativeAgents});
  async function writeSession(id, rows, bucket = 'workspace') {
    const dir = path.join(home, 'sessions', bucket, id);
    await mkdir(dir, {recursive: true});
    const file = path.join(dir, 'session.v4.jsonl');
    const header = {type: 'session', version: 4, id, createdAt: 0};
    await writeFile(file, [header, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n');
    return file;
  }
  return {root, store, home, nativeAgents, journal, writeSession};
}

test('captures one complete native turn and its matching journal with private prompt context', async t => {
  const {root, store, home, nativeAgents, journal, writeSession} = await fixture(t);
  const clientRequestId = randomUUID();
  const knownSecret = 'private-fixture-key';
  await writeFile(path.join(home, 'model.json'), JSON.stringify({apiKey: knownSecret}));
  const hugeOutput = '记录'.repeat(5000);
  const rows = [
    event(1, 'turn/start', {turn: 0}), event(2, 'system/message', {turn: 0, message: {source: {kind: 'system-prompt'}, content: text('captured prompt')}}),
    event(3, 'user/message', {content: text('unrelated-user-in-older-turn')}), event(4, 'turn/end', {turn: 0, reason: {kind: 'completed'}}),
    event(5, 'turn/start', {turn: 1}), event(6, 'user/message', {source: {kind: 'sweet-glucose'}, content: text('observations')}),
    event(7, 'tool/call', {name: 'aaps_bolus', callId: 'call', arguments: '{"insulinU":1}'}),
    event(8, 'tool/result', {message: {toolCallId: 'call', content: text(JSON.stringify({hugeOutput, clientRequestId, operationId: 'cmd_one'}))}}),
    event(9, 'user/message', {source: {kind: 'skill-invocation', name: 'hypo-protection'}, content: text('<skill_content name="hypo-protection">SOP</skill_content>')}),
    event(10, 'user/message', {source: {kind: 'sweet-empty-reply-retry'}, content: text('请输出可见正文')}),
    event(11, 'assistant/message', {message: {content: [...text('verified ' + knownSecret), {type: 'reasoning', text: 'private-thought'}]}, stream: 'private-transport'}),
    event(12, 'turn/end', {reason: {kind: 'completed'}}), event(13, 'turn/start', {turn: 2}),
    event(14, 'user/message', {content: text('unrelated-next-turn')})];
  await writeSession(sessionId, rows);
  await writeSession(otherSession, rows);
  await writeFile(path.join(journal, clientRequestId + '.json'), JSON.stringify({
    audit: {sessionId, source: 'agent', tool: 'aaps_bolus', at: 123, parameters: {insulinU: 1}}, receipt: {status: 'pending', operationId: 'cmd_one'},
  }));
  const input = create(1, sessionId, {itemId: 7});
  const copies = await Promise.all([store.submit('sample', input), store.submit('sample', input)]);
  assert.deepEqual(copies[0], copies[1]);
  const summary = copies[0], rec = await store.get(summary.id), data = rec.evidence;
  assert.equal(summary.capture.items, 3);
  assert.equal(summary.capture.events, 8);
  assert.equal(data.turn.items.some(i => i.type === 'user'), false);
  assert.equal(summary.capture.receipts, 1);
  assert.equal(summary.capture.toolName, 'aaps_bolus');
  assert.equal(data.prompt.text, 'captured prompt');
  assert.equal(data.turn.status, 'completed');
  assert.equal(data.turn.items[0].type, 'monitor');
  assert.equal(JSON.parse(data.turn.items[1].output).hugeOutput, hugeOutput);
  assert.equal(data.receipts[0].receipt.operationId, 'cmd_one');
  assert.doesNotMatch(JSON.stringify(rec), /private-thought|unrelated-user|unrelated-next|private-fixture-key|private-transport/);
  const persisted = path.join(store.sourceDir, summary.id);
  assert.equal((await stat(persisted)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(persisted, 'evidence.json'))).mode & 0o777, 0o600);
  await rm(home, {recursive: true});
  const reopened = openAgentFeedbackStore({root, nativeAgents});
  assert.deepEqual(await reopened.submit('sample', input), summary);
  assert.deepEqual(await reopened.get(summary.id), rec);
  assert.deepEqual(await reopened.summary(summary.id), summary);
  assert.deepEqual(await reopened.list('sample'), [summary]);
  assert.deepEqual(await reopened.list('other'), []);
  assert.deepEqual(await reopened.listWorkspace('workspace'), [summary]);
  assert.deepEqual(await reopened.listWorkspace('unrelated'), []);
  assert.deepEqual(await reopened.pendingIds(), [summary.id]);
  await assert.rejects(reopened.submit('sample', {...input, text: 'changed'}), {status: 409});
});

test('active snapshot is fixed at submit, recognizes archived session IDs and ignores a partial final JSONL record', async t => {
  const {store, writeSession} = await fixture(t);
  const file = await writeSession(otherSession, [event(0, 'turn/start', {turn: 0}),event(1,'tool/call',{callId: 'x',name:'read_goal_observation',arguments: '{}'})]);
  const end = JSON.stringify(event(2, 'turn/end', {reason: {kind: 'completed'}}));
  await appendFile(file, end.slice(0,10));
  const first = await store.submit('sample', create(0,otherSession,{itemId: 1}));
  await appendFile(file, end.slice(10) + '\n');
  const final = await store.submit('sample', create(0,otherSession));
  assert.equal((await store.get(first.id)).evidence.turn.status, 'running');
  assert.equal((await store.get(final.id)).evidence.turn.status, 'completed');
  assert.deepEqual((await store.list('sample')).map(f=>f.id), [final.id,first.id]);
  await assert.rejects(store.submit('sample', create(0,otherSession,{itemId: 99})), {status:404});
  await assert.rejects(store.submit('bad', create(0,otherSession)), {status:404});
  await assert.rejects(store.submit('sample', create(1,otherSession)), {status:404});
  await assert.rejects(store.submit('sample', create(0,'../test')), {status:400});
  await assert.rejects(store.get('../test'), {status:404});
  await writeSession(otherSession, [event(1,'turn/start',{turn:0})], 'another');
  await assert.rejects(store.submit('sample', create(0,otherSession)), {status:409});
  assert.equal((await readdir(store.sourceDir)).length,2);
});

test('finalization captures later results once and preserves the immutable submission snapshot', async t => {
  const {store, writeSession} = await fixture(t);
  const file = await writeSession(sessionId,[event(0,'turn/start',{turn:0}), event(1,'tool/call',{callId:'a',name:'inspect',arguments:'{}'})]);
  const original = await store.submit('sample', create(0, sessionId, {itemId: 1}));
  assert.equal(original.capture.status,'running');
  assert.equal((await store.finalize(original.id)).ready,false);
  const end = [event(2,'tool/result',{message:{toolCallId:'a',content:text('late result')}}),event(3,'turn/end',{reason:{kind:'completed'}})];
  await appendFile(file,end.map(JSON.stringify).join('\n')+'\n');
  const finalized = await Promise.all([store.finalize(original.id), store.finalize(original.id)]);
  assert.ok(finalized.every(r => r.ready));
  const record = await store.get(original.id);
  assert.equal(record.evidence.turn.items[0].output,'late result');
  assert.equal(record.originalEvidence.turn.items[0].output,undefined);
  assert.equal(record.originalEvidence.turn.status,'running');
  assert.equal(record.completion.status,'completed');
  assert.equal(record.completion.capture.events,4);
  assert.equal((await store.summary(original.id)).completion.at, record.completion.at);
  await rm(file);
  assert.deepEqual(await store.finalize(original.id),{ready:true});
  assert.deepEqual(await store.get(original.id), record);
});

test('the feedback worker can proceed with available evidence on timeout, pause, deletion or a missing end marker', async t => {
  const {root, home, nativeAgents, writeSession} = await fixture(t);
  let clock = Date.now(), enabled = true;
  const store = openAgentFeedbackStore({root, nativeAgents:{...nativeAgents, describe: async id => ({...await nativeAgents.describe(id),enabled})}, now:()=>clock});
  const file = await writeSession(sessionId,[event(0,'turn/start',{turn:0}),event(1,'user/message',{content:text('one')})]);
  const createReport = async () => (await store.submit('sample',create(0,sessionId))).id;
  const [deadline, pause, deleted, interrupted] = await Promise.all([createReport(),createReport(),createReport(),createReport()]);
  await appendFile(file, JSON.stringify(event(2,'assistant/message',{message:{content:text('two')}}))+'\n');
  clock += 600001;
  assert.deepEqual(await store.finalize(deadline),{ready:true});
  const expired = await store.get(deadline);
  assert.equal(expired.evidence.turn.items.length,2);
  assert.equal(expired.completion.status,'partial');
  clock -= 600001; enabled = false;
  assert.deepEqual(await store.finalize(pause),{ready:true});
  assert.match((await store.summary(pause)).completion.reason,/暂停/);
  enabled = true;
  await appendFile(file, JSON.stringify(event(3,'turn/start',{turn:1}))+'\n');
  assert.deepEqual(await store.finalize(interrupted),{ready:true});
  assert.equal((await store.get(interrupted)).completion.status,'interrupted');
  await rm(home,{recursive:true});
  assert.deepEqual(await store.finalize(deleted),{ready:true});
  const missing = await store.get(deleted);
  assert.equal(missing.evidence.turn.items.length,1);
  assert.equal(missing.completion.status,'partial');
  assert.equal(missing.completion.supplemented,false);
});

test('explicit handoff supplies a stable case reference to the selected project session', async t => {
  const {store, writeSession} = await fixture(t);
  await writeSession(sessionId, [event(0,'turn/start',{turn:0}),event(1,'turn/end',{reason:{kind:'completed'}})]);
  const report = await store.submit('sample', create(0, sessionId));
  const threadId = randomUUID(), messages = [];
  const service = {async read(id) {assert.equal(id,threadId); return {title:'开发中'};},
    async send(id, body) {assert.equal(id,threadId); messages.push(body); return {accepted:true,status:'queued'};}};
  await store.handoff(report.id, threadId, service);
  await store.handoff(report.id, threadId, service);
  assert.deepEqual(messages[0],messages[1]);
  assert.equal(messages[0].mode,'steer');
  assert.ok(messages[0].text.includes('private/agent-feedback/reports/' + report.id + '/report.json'));
  assert.equal((await store.summary(report.id)).deliveries.length,1);
});

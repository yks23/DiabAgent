import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {WebSocketServer} from '../harness/node_modules/ws/wrapper.mjs';
import {openCodexDevelopment} from './codex-development.mjs';

const wait = async (check, label) => {
  for (let n = 0; n < 200; n++) { const value = await check(); if (value) return value; await sleep(20); }
  throw Error('Timed out: ' + label);
};

test('two clients stream a desktop turn, steer in order, recover a lost acknowledgement and hand off a closing turn', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-stream-'));
  const options = {cwd: '/scoped', socketPath: path.join(dir, 'rpc.sock'), receiptDir: path.join(dir, 'receipts')};
  const id = randomUUID(), foreign = randomUUID();
  const thread = {id, cwd: options.cwd, name: 'desktop thread', source: 'vscode', status: {type: 'active'}, updatedAt: 1700000000};
  const turns = [{id: randomUUID(), status: 'inProgress', items: []}];
  const server = createServer();
  const sockets = new WebSocketServer({server});
  let client, release, dropAck, endBeforeSteer, rejectSteer, resumes = 0;
  const steers = [], starts = [];
  function emit(method, params) { client.send(JSON.stringify({method, params: {threadId: id, ...params}})); }
  sockets.on('connection', c => {
    client = c;
    c.on('message', async raw => {
      const {method, id: request, params} = JSON.parse(raw);
      const ok = result => c.send(JSON.stringify({id: request, result}));
      const user = () => ({type: 'userMessage', id: randomUUID(), clientId: params.clientUserMessageId, content: params.input});
      switch (method) {
        case 'initialize': return ok({});
        case 'initialized': return;
        case 'thread/list': return ok({data: [params.includedThreadIds?.[0] === foreign ? {...thread, id: foreign, cwd: '/other'} : thread]});
        case 'thread/resume': resumes++; return ok({thread});
        case 'thread/turns/list': return ok({data: turns, nextCursor: null});
        case 'thread/items/list': return ok({data: turns.find(t => t.id === params.turnId)?.items.map(item => ({item})) ?? [], nextCursor: null});
        case 'thread/unsubscribe': return ok({});
        case 'turn/steer': {
          steers.push(params);
          if (endBeforeSteer || rejectSteer) {
            if (endBeforeSteer) { thread.status = {type: 'idle'}; turns[0].status = 'completed'; }
            endBeforeSteer = rejectSteer = false;
            return c.send(JSON.stringify({id: request, error: {code: -32600, message: 'rejected'}}));
          }
          assert.equal(params.expectedTurnId, turns[0].id);
          if (params.input[0].text === 'first') await new Promise(resolve => { release = resolve; });
          turns[0].items.push(user());
          if (dropAck) { dropAck = false; c.terminate(); return; }
          return ok({turnId: turns[0].id});
        }
        case 'turn/start': {
          starts.push(params);
          turns.unshift({id: randomUUID(), status: 'inProgress', items: [user()]});
          thread.status = {type: 'active'};
          return ok({turn: turns[0]});
        }
        default: throw Error('Unexpected method ' + method);
      }
    });
  });
  server.listen(options.socketPath);
  await once(server, 'listening');
  let service = openCodexDevelopment(options);
  t.after(async () => {
    service.close(); for (const c of sockets.clients) c.terminate();
    sockets.close(); await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive: true, force: true});
  });
  const a = [], b = [];
  await assert.rejects(service.subscribe(foreign, () => assert.fail()), {status: 404});
  const closeA = await service.subscribe(id, e => a.push(e));
  const closeB = await service.subscribe(id, e => b.push(e));
  assert.equal(resumes, 1);
  assert.equal(a[0].type, 'reset');
  const turnId = turns[0].id, itemId = randomUUID();
  const mid = {type:'agentMessage',id:randomUUID(),text:'Earlier '};
  turns[0].items.push(mid);
  assert.equal((await service.read(id)).messages.at(-1).text,'Earlier ');
  emit('item/agentMessage/delta',{turnId,itemId:mid.id,delta:'content'});
  await wait(()=>a.some(e=>e.message?.id===mid.id&&e.message.text==='Earlier content'),'mid-answer resume');
  emit('item/completed',{turnId,item:{...mid,text:'Earlier content'}});
  emit('item/started', {turnId, item: {type: 'agentMessage', id: itemId, text: ''}});
  emit('item/agentMessage/delta', {turnId, itemId, delta: '血'});
  await wait(() => b.find(e => e.message?.text === '血'), 'first delta before native completion');
  emit('item/agentMessage/delta', {turnId, itemId, delta: '糖'});
  await wait(() => a.find(e => e.message?.text === '血糖'), 'cumulative delta on second tab');
  assert.equal((await service.read(id)).messages.at(-1).text, '血糖');
  emit('item/completed', {turnId, item: {type: 'agentMessage', id: itemId, text: '血糖。'}});
  await wait(() => a.find(e => e.message?.text === '血糖。'), 'canonical item');
  const first = {mode: 'steer', requestId: randomUUID(), text: 'first'};
  const next = {mode: 'steer', requestId: randomUUID(), text: 'second'};
  assert.equal((await service.send(id, first)).status, 'queued');
  await wait(() => release, 'held first steer');
  assert.equal((await service.send(id, next)).status, 'queued');
  assert.deepEqual((await service.read(id)).queue.map(r => [r.text, r.status]), [['first','sending'],['second','queued']]);
  assert.equal((await service.send(id, first)).status,'sending');
  release();
  await wait(() => b.some(e => e.queue?.some(r => r.text === 'second' && r.status === 'delivered')), 'both steered');
  assert.deepEqual(steers.map(r => r.input[0].text), ['first','second']);
  assert.equal((await service.read(id)).queue.length,0);
  assert.equal((await service.send(id, first)).status, 'delivered');
  await assert.rejects(service.send(id, {...first, text: 'very different'}), {status: 409});
  endBeforeSteer = true;
  const handoff = {mode:'steer', requestId:randomUUID(), text:'continue'};
  await service.send(id, handoff);
  await wait(() => b.some(e => e.queue?.some(r => r.text === 'continue' && r.status === 'delivered')), 'turn-end fallback');
  assert.deepEqual(starts.map(p => p.clientUserMessageId), [handoff.requestId]);
  rejectSteer = true;
  const retry = {mode:'steer', requestId:randomUUID(), text:'retry'};
  await service.send(id, retry);
  await wait(() => b.some(e => e.queue?.some(r=>r.text==='retry'&&r.status==='failed')), 'known rejection');
  assert.equal((await service.send(id, retry)).status,'failed');
  await service.send(id,{...retry,retryFailed:true});
  await wait(() => b.some(e => e.queue?.some(r=>r.text==='retry'&&r.status==='delivered')), 'retry');
  dropAck = true;
  const lost = {mode:'steer', requestId:randomUUID(), text:'lost'};
  await service.send(id,lost);
  await wait(() => b.some(e=>e.queue?.some(r=>r.text==='lost'&&r.status==='uncertain')), 'ambiguous');
  const before = resumes;
  await wait(()=>resumes>before,'live subscribers rejoined daemon');
  closeA(); closeB(); service.close();
  service=openCodexDevelopment(options);
  await wait(async()=> (await service.send(id,lost)).status==='delivered','recovered after restart');
  assert.equal(steers.filter(p=>p.clientUserMessageId===lost.requestId).length,1);
  assert.equal(starts.length,1);
});

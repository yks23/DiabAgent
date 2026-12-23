import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {atomicWrite} from '../src/goal-platform.mjs';
import {createGoalConsole} from '../src/goal-console.mjs';
import {parseUnitStates} from '../src/goal-console-live.mjs';

test('systemd batch parser preserves state and IDs', () => {
  const states = parseUnitStates('Id=sweet-goal-agent.service\nActiveState=active\nMainPID=606\nUnitFileState=enabled\n\n' +
    'Id=sweet-goal-agent@abc.service\nActiveState=inactive\nMainPID=0\nUnitFileState=disabled\n');
  assert.equal(states.get('sweet-goal-agent.service').pid, 606);
  assert.equal(states.get('sweet-goal-agent@abc.service').enabled, false);
});

test('authenticated stream pushes external state changes and closes on logout', {timeout: 12000}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'goal-live-'));
  const c = new AbortController();
  await mkdir(path.join(root, 'state'));
  const stateFile = path.join(root, 'state', 'goal.json');
  await writeFile(path.join(root, 'goal.json'), JSON.stringify({objective: 'goal', intervalMinutes: 5,
    model: {model: 'fixture', baseUrl: 'https://model.example/', apiKey: 'never-push-key'},
    nightscout: {url: 'https://ns.example/'}}));
  let current = 'active', batchCalls = 0;
  const server = createGoalConsole({root, accessKey: 'a'.repeat(64), units: {async statusMany() {
    batchCalls++;
    return new Map([['legacy', {state: current, enabled: current === 'active'}]]);
  }}});
  t.after(async () => {
    c.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, {recursive: true, force: true});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, cookie) => fetch(origin + '/api/' + route, {method: 'POST',
    headers: {Origin: origin, 'X-Sweet-Console': '1', 'Content-Type': 'application/json', ...(cookie ? {Cookie: cookie} : {})},
    body: JSON.stringify(body)});
  const unauthenticated = await fetch(origin + '/api/agents/live');
  assert.equal(unauthenticated.status, 401);
  const login = await post('login', {key: 'a'.repeat(64)});
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const stream = await fetch(origin + '/api/agents/live', {headers: {Cookie: cookie}, signal: c.signal});
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const reader = stream.body.getReader(), decoder = new TextDecoder();
  let raw = '';
  async function nextEvent(name) {
    for (;;) {
      const end = raw.indexOf('\n\n');
      if (end >= 0) {
        const frame = raw.slice(0, end); raw = raw.slice(end + 2);
        if (!frame.startsWith('event: ' + name + '\n')) continue;
        return JSON.parse(frame.split('\n')[1].slice(6));
      }
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      raw += decoder.decode(chunk.value, {stream: true});
    }
  }
  const opening = await nextEvent('agents');
  assert.equal(opening.agents[0].system.state, 'active');
  await atomicWrite(stateFile, JSON.stringify({nextPeriodicAt: 200, runs: [
    {id: 'new-run', status: 'completed', startedAt: 100, text: 'private-run-body'},
  ]}));
  const update = await nextEvent('agents');
  assert.equal(update.agents[0].lastRun.id, 'new-run');
  assert.doesNotMatch(JSON.stringify(update), /private-run-body|never-push-key/);
  current = 'inactive';
  assert.equal((await nextEvent('agents')).agents[0].system.state, 'inactive');
  assert.ok(batchCalls >= 3);
  await post('logout', {}, cookie);
  await nextEvent('signed-out');
});

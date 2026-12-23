import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openNativeAgents} from './native-agents.mjs';
import {openGoalData} from '../private/native-runtime/src/dsh-goal-data.mjs';

async function until(fn) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await delay(30);
  }
  throw Error('Timed out waiting for fixture worker');
}

test('device grants persist, reload enabled workers and represent legacy permissions', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-grants-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = path.join(root, 'fixture');
  const runtime = path.join(root, 'runtime');
  await mkdir(home);
  await mkdir(path.join(runtime, 'scripts'), {recursive: true});
  await symlink(path.resolve(import.meta.dirname, '../private/native-runtime/src'), path.join(runtime, 'src'));
  const relay = {baseUrl: 'https://fixture.invalid/aapssim', deviceId: 'virtual-simulation-fixture', aiKey: 'fixture', mode: 'virtual-write'};
  await writeFile(path.join(home, 'glucose.json'), JSON.stringify({relay}));
  await writeFile(path.join(home, 'agent-lifecycle.json'), '{"action":"stop"}');
  for (const file of ['model.json', 'network.json']) await writeFile(path.join(home, file), '{}');
  // The child reads the grants once at startup, like a DSH session, and exposes
  // a local socket. It has no relay or model client.
  await writeFile(path.join(runtime, 'scripts/dsh-native-launch.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    import net from 'node:net';
    const home=process.env.DSH_HOME;
    const config=JSON.parse(fs.readFileSync(path.join(home, 'glucose.json')));
    const server=net.createServer();
    server.listen(path.join(home,'workspace.sock'), () => fs.writeFileSync(path.join(home,'loaded.json'),
      JSON.stringify({pid:process.pid,tools:config.deviceTools})));
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `);
  const deployment = {workspaces: [{id: 'room', home: 'fixture', name: 'Room'}],
    agents: [{id: 'external', home: 'fixture', workspaceId: 'room', name: 'External'}]};
  const registry = await openNativeAgents(root, home, runtime, () => { throw Error('unexpected probe'); }, deployment);
  try {
    const legacy = await registry.describe('external');
    assert.equal(legacy.permissionsEditable, true);
    assert.equal(legacy.monitorIntervalMinutes, 120);
    assert.equal((await registry.workspace(legacy.workspaceId)).defaultMonitorIntervalMinutes, 120);
    assert.ok(legacy.deviceTools.includes('aaps_record_carbs'));
    assert.ok(legacy.deviceTools.includes('aaps_bolus'));
    const subset = ['aaps_bolus', 'aaps_record_carbs'];
    const edited = await registry.setPermissions('external', {deviceTools: subset});
    assert.deepEqual(edited.deviceTools, subset);
    assert.equal(edited.enabled, false);
    const editedConfig = JSON.parse(await readFile(path.join(home, 'glucose.json')));
    const data = openGoalData(editedConfig, home, 'synthetic-session', new AbortController().signal);
    try {
      assert.equal(data.canSubmitDeviceAction('aaps_bolus'), true);
      assert.equal(data.canSubmitDeviceAction('aaps_temp_basal_percent'), false);
      await assert.rejects(data.submitDeviceAction('aaps_temp_basal_percent', {}, {callId: 'manual:test'}), /无权/);
    } finally { await data.close(); }
    await registry.control('external', 'start');
    const server = createServer();
    server.listen(path.join(home, 'workspace.sock'));
    await once(server, 'listening');
    const stopOnSignal = until(async () => {
      const signal = await readFile(path.join(home, 'agent-lifecycle.json'), 'utf8').catch(() => '');
      if (!signal.includes('reload-permissions')) return false;
      await new Promise(resolve => server.close(resolve));
      return true;
    });
    const [updated] = await Promise.all([registry.setPermissions('external', {deviceTools: []}), stopOnSignal]);
    assert.equal(updated.enabled, true);
    assert.deepEqual(updated.deviceTools, []);
    assert.ok(updated.availableDeviceTools.includes('aaps_record_carbs'));
    assert.equal(await readFile(path.join(home, 'agent-lifecycle.json')).catch(e => e.code), 'ENOENT');
    await assert.rejects(registry.create({name:'Invalid', workspaceId:'room', monitorIntervalMinutes:-1}), {status:400});
    const agent = await registry.create({name: 'Fixture', workspaceId: 'room', deviceTools: ['aaps_bolus']});
    assert.equal(agent.monitorIntervalMinutes, 120);
    const loaded = () => readFile(path.join(registry.home(agent.id), 'loaded.json'), 'utf8')
      .then(JSON.parse).catch(() => ({}));
    await until(async () => (await loaded()).tools?.[0] === 'aaps_bolus');
    const {pid} = await loaded();
    await assert.rejects(registry.setPermissions(agent.id, {deviceTools: ['unknown']}), {status: 400});
    await assert.rejects(registry.setPermissions(agent.id, {deviceTools: ['aaps_bolus', 'aaps_bolus']}), {status: 400});
    await registry.setPermissions(agent.id, {deviceTools: ['aaps_bolus']});
    assert.equal((await loaded()).pid, pid);
    await registry.setPermissions(agent.id, {deviceTools: ['aaps_record_carbs']});
    await until(async () => (await loaded()).tools?.includes('aaps_record_carbs'));
    await registry.setPermissions(agent.id, {deviceTools: []});
    await until(async () => (await loaded()).tools?.length === 0);
    assert.notEqual((await loaded()).pid, pid);
    await assert.rejects(registry.setPermissions(agent.id, {
      expectedDeviceTools: ['aaps_bolus'], deviceTools: ['aaps_bolus', 'aaps_temp_target'],
    }), {status: 409});
    assert.deepEqual((await registry.describe(agent.id)).deviceTools, []);
    assert.equal((await registry.describe(agent.id)).monitorIntervalMinutes, 120);
    await registry.control(agent.id, 'stop');
    await assert.rejects(registry.setPermissions(agent.id, {deviceTools: [], monitorIntervalMinutes: '60'}), {status:400});
    assert.equal((await registry.setPermissions(agent.id, {deviceTools: [], monitorIntervalMinutes: 45})).monitorIntervalMinutes, 45);
    assert.equal((await registry.setPermissions(agent.id, {deviceTools: [], monitorIntervalMinutes: null})).monitorIntervalMinutes, null);
    assert.equal((await registry.describe('external')).monitorIntervalMinutes, 120);
    assert.equal((await registry.setPermissions(agent.id, {deviceTools: ['aaps_temp_target']})).enabled, false);
    assert.deepEqual((await registry.describe(agent.id)).deviceTools, ['aaps_temp_target']);
    assert.equal((await registry.describe(agent.id)).monitorIntervalMinutes, null);
  } finally { await registry.close(); }
});

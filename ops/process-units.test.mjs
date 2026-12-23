import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ProcessUnits} from './process-units.mjs';

async function fixture(command, testBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diab-process-test-'));
  fs.mkdirSync(path.join(root, 'harness'));
  const desiredFile = path.join(root, 'desired.json');
  fs.writeFileSync(desiredFile, '{}');
  const units = new ProcessUnits({root, desiredFile, logDirectory: path.join(root, 'logs'), command, restartMs: 30, stopMs: 2000});
  try { await testBody(units, desiredFile); }
  finally { await units.close(); fs.rmSync(root, {recursive: true}); }
}
async function until(check) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await delay(20); }
  throw Error('Condition not reached');
}
test('start, duplicate start, stop and restart persistence', async () => {
  await fixture([process.execPath, '-e', 'setInterval(()=>{},1000)'], async (units, file) => {
    await units.control('legacy', 'start');
    await until(async () => (await units.status('legacy')).state === 'active');
    const pid = (await units.status('legacy')).pid;
    await units.control('legacy', 'start');
    assert.equal((await units.status('legacy')).pid, pid);
    await units.control('legacy', 'stop');
    assert.equal((await units.status('legacy')).state, 'inactive');
    assert.equal(JSON.parse(fs.readFileSync(file)).legacy, false);
    await units.control('legacy', 'start');
    await until(async () => (await units.status('legacy')).state === 'active');
    await units.close();
    assert.equal(JSON.parse(fs.readFileSync(file)).legacy, true);
  });
});
test('failed children restart; stop cancels retry', async () => {
  await fixture([process.execPath, '-e', 'process.exit(1)'], async units => {
    await units.control('legacy', 'start');
    await until(async () => (await units.status('legacy')).restarts >= 2);
    await units.control('legacy', 'stop');
    const count = (await units.status('legacy')).restarts;
    await delay(100);
    assert.equal((await units.status('legacy')).restarts, count);
    assert.equal((await units.status('legacy')).enabled, false);
    await assert.rejects(units.control('../bad', 'start'));
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {parseSlashCommand, SLASH_COMMANDS} from '../harness/goal-console/slash-commands.js';
import {dshWorkspaceClient, openDshWorkspaceLink} from '../harness/src/dsh-workspace-link.mjs';

test('parseSlashCommand recognizes all built-in slash commands and ignores normal text', () => {
  assert.ok(SLASH_COMMANDS.length >= 7);
  assert.deepEqual(parseSlashCommand('/clear'), {command: 'clear', args: ''});
  assert.deepEqual(parseSlashCommand('/compact'), {command: 'compact', args: ''});
  assert.deepEqual(parseSlashCommand('/refresh'), {command: 'refresh', args: ''});
  assert.deepEqual(parseSlashCommand('/goal 今晚平稳控在 5-8'), {command: 'goal', args: '今晚平稳控在 5-8'});
  assert.deepEqual(parseSlashCommand('/goal clear'), {command: 'goal', args: 'clear'});
  assert.deepEqual(parseSlashCommand('/alarm ack'), {command: 'alarm', args: 'ack'});
  assert.equal(parseSlashCommand('/unknown foo'), null);
  assert.equal(parseSlashCommand('帮我打1U'), null);
});

test('dshWorkspaceLink exposes /compact and /goal RPC endpoints', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-link-cmd-'));
  const sock = path.join(dir, 'workspace.sock');
  let goalState = null;
  let compactedCount = 0;
  const close = await openDshWorkspaceLink(sock, {
    snapshot: async () => ({sessionId: 'session-1', activeGoal: goalState}),
    submit: async () => ({accepted: true}),
    compact: async () => { compactedCount++; return {compacted: true}; },
    setGoal: async ({goal}) => { goalState = goal ? {text: goal} : null; return {activeGoal: goalState}; },
  });
  try {
    const client = dshWorkspaceClient(sock);
    const setRes = await client.setGoal({goal: '今晚防低糖'});
    assert.deepEqual(setRes.activeGoal, {text: '今晚防低糖'});
    const compRes = await client.compact();
    assert.equal(compRes.compacted, true);
    assert.equal(compactedCount, 1);
    const clearRes = await client.setGoal({goal: ''});
    assert.equal(clearRes.activeGoal, null);
  } finally {
    await close();
    await rm(dir, {recursive: true, force: true});
  }
});

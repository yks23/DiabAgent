import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm, writeFile, mkdir, readFile} from 'node:fs/promises';
import {
  checkSiblingWriteConflict,
  compactWorkspaceActions,
  postWorkspaceNote,
  readRecentWorkspaceActions,
  readWorkspaceCoordination,
  recordWorkspaceAction,
  setAgentInflight,
  setWorkspaceSharedGoal,
  withWorkspaceWriteLock,
  workspaceCoordDir,
} from '../private/native-runtime/src/goal-workspace-coordination.mjs';

const MINUTE = 60_000;

test('withWorkspaceWriteLock serializes concurrent sibling writes and reclaims stale locks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sweet-coord-'));
  try {
    const order = [];
    const t1 = withWorkspaceWriteLock(dir, 'ws-1', {agentId: 'a1', agentName: '夜间监测', tool: 'aaps_bolus'}, async () => {
      order.push('a1-start');
      await new Promise(r => setTimeout(r, 120));
      order.push('a1-end');
      return 'ok-1';
    });
    const t2 = withWorkspaceWriteLock(dir, 'ws-1', {agentId: 'a2', agentName: 'test 1', tool: 'aaps_bolus'}, async () => {
      order.push('a2-start');
      order.push('a2-end');
      return 'ok-2';
    });
    const [r1, r2] = await Promise.all([t1, t2]);
    assert.equal(r1, 'ok-1');
    assert.equal(r2, 'ok-2');
    // Must not interleave: either a1 completes before a2 starts or vice versa
    assert.ok(
      (order[0] === 'a1-start' && order[1] === 'a1-end' && order[2] === 'a2-start') ||
      (order[0] === 'a2-start' && order[1] === 'a2-end' && order[2] === 'a1-start'),
    );

    // Stale lock (>15s old) is automatically reclaimed
    const cdir = workspaceCoordDir(dir, 'ws-1');
    await mkdir(cdir, {recursive: true});
    await writeFile(path.join(cdir, 'write.lock'), JSON.stringify({token: 'dead', at: Date.now() - 30_000}));
    const reclaimed = await withWorkspaceWriteLock(dir, 'ws-1', {agentId: 'a2', tool: 'aaps_bolus'}, async () => 'reclaimed');
    assert.equal(reclaimed, 'reclaimed');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('checkSiblingWriteConflict blocks cross-agent double-dosing but allows same-agent and patient overrides', () => {
  const now = 1_797_156_000_000;
  const recent = [
    {
      at: now - 3 * MINUTE,
      agentId: 'a1',
      agentName: 'test 1',
      tool: 'aaps_bolus',
      parameters: {insulinU: 1.0},
      status: 'succeeded',
    },
    {
      at: now - 2 * MINUTE,
      agentId: 'a1',
      agentName: 'test 1',
      tool: 'aaps_record_carbs',
      parameters: {carbsG: 30},
      status: 'succeeded',
    },
  ];

  // Sibling trying temp basal 3 min after bolus -> blocked!
  const blockedInsulin = checkSiblingWriteConflict({
    recentActions: recent, currentAgentId: 'a2', tool: 'aaps_temp_basal_percent',
    parameters: {percent: 150, durationMinutes: 60}, now,
  });
  assert.equal(blockedInsulin?.status, 'blocked_by_sibling_agent');
  assert.equal(blockedInsulin?.conflictGroup, 'insulin');
  assert.equal(blockedInsulin?.siblingAgentName, 'test 1');

  // Sibling trying duplicate 30g carbs 2 min later -> blocked!
  const blockedCarbs = checkSiblingWriteConflict({
    recentActions: recent, currentAgentId: 'a2', tool: 'aaps_record_carbs',
    parameters: {carbsG: 30}, now,
  });
  assert.equal(blockedCarbs?.status, 'blocked_by_sibling_agent');
  assert.equal(blockedCarbs?.conflictGroup, 'carbs');

  // Same agent follow-up -> allowed
  assert.equal(checkSiblingWriteConflict({
    recentActions: recent, currentAgentId: 'a1', tool: 'aaps_temp_basal_percent',
    parameters: {percent: 120}, now,
  }), null);

  // Explicit patient override -> allowed
  assert.equal(checkSiblingWriteConflict({
    recentActions: recent, currentAgentId: 'a2', tool: 'aaps_bolus',
    parameters: {insulinU: 1.0}, now, patientOverride: true,
  }), null);
});

test('shared workspace blackboard syncs goal, constraints, inflight peers, and actions across sibling agents', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sweet-board-'));
  try {
    const now = Date.now();
    await setWorkspaceSharedGoal(dir, 'ws-lixin', {
      text: '踢球前保持 7.5–9.0', setAt: now, setBy: '患者A', agentId: 'a1', agentName: 'test 1',
    });
    await postWorkspaceNote(dir, 'ws-lixin', {
      kind: 'constraint', text: '18:30 踢球，未来 90 分钟禁止自动追加校正大剂量',
      ttlMinutes: 90, agentId: 'a1', agentName: 'test 1',
    }, now);
    await setAgentInflight(dir, 'ws-lixin', {agentId: 'a1', agentName: 'test 1', trigger: 'user', active: true}, now);
    await recordWorkspaceAction(dir, 'ws-lixin', {
      at: now - 2 * MINUTE, agentId: 'a1', agentName: 'test 1',
      tool: 'aaps_temp_target', parameters: {preset: 'activity'},
      reason: '运动前防低糖', status: 'succeeded',
    });

    const boardForB = await readWorkspaceCoordination(dir, 'ws-lixin', 'a2', now);
    assert.equal(boardForB.sharedGoal?.text, '踢球前保持 7.5–9.0');
    assert.equal(boardForB.activeConstraintsAndNotes.length, 1);
    assert.equal(boardForB.activeConstraintsAndNotes[0].isSibling, true);
    assert.equal(boardForB.inflightSiblings.length, 1);
    assert.equal(boardForB.inflightSiblings[0].agentName, 'test 1');
    assert.equal(boardForB.recentSiblingActions.length, 1);
    assert.equal(boardForB.recentSiblingActions[0].agentName, 'test 1');

    const actions = await readRecentWorkspaceActions(dir, 'ws-lixin', now);
    assert.equal(actions.length, 1);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('updateState serializes concurrent note, inflight, and goal updates without lost writes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sweet-state-race-'));
  try {
    const now = Date.now();
    const ops = [];
    for (let i = 0; i < 10; i++) {
      ops.push(postWorkspaceNote(dir, 'ws-race', {
        kind: 'constraint',
        text: `并发约束-${i}`,
        ttlMinutes: 120,
        agentId: `a${i}`,
        agentName: `助手${i}`,
      }, now + i));
      ops.push(setAgentInflight(dir, 'ws-race', {
        agentId: `a${i}`,
        agentName: `助手${i}`,
        trigger: 'user',
        active: true,
      }, now + i));
    }
    ops.push(setWorkspaceSharedGoal(dir, 'ws-race', {
      text: '并发安全目标',
      setAt: now,
      setBy: '患者',
      agentId: 'a0',
      agentName: '助手0',
    }));
    await Promise.all(ops);

    const raw = await readFile(path.join(workspaceCoordDir(dir, 'ws-race'), 'state.json'), 'utf8');
    const state = JSON.parse(raw);
    assert.equal(state.sharedGoal?.text, '并发安全目标');
    assert.equal(state.notes.length, 10);
    assert.equal(Object.keys(state.inflight).length, 10);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('compactWorkspaceActions atomically prunes stale actions beyond 72h while preserving recent tail and avoiding lock deadlock', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sweet-compact-actions-'));
  try {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const cdir = workspaceCoordDir(dir, 'ws-compact');
    await mkdir(cdir, {recursive: true});
    const actionsFile = path.join(cdir, 'actions.jsonl');

    const lines = [];
    // 120 old rows (> 72h ago)
    for (let i = 0; i < 120; i++) {
      lines.push(JSON.stringify({
        at: now - (100 * 60 + i) * MINUTE,
        agentId: 'a1',
        tool: 'aaps_bolus',
        parameters: {insulinU: 1},
        status: 'succeeded',
      }));
    }
    // 5 recent rows (< 72h ago)
    for (let i = 0; i < 5; i++) {
      lines.push(JSON.stringify({
        at: now - (30 - i) * MINUTE,
        agentId: 'a1',
        tool: 'aaps_bolus',
        parameters: {insulinU: 2},
        status: 'succeeded',
      }));
    }
    await writeFile(actionsFile, lines.join('\n') + '\n');

    const res = await compactWorkspaceActions(dir, 'ws-compact', {
      now,
      maxBytes: 1024,
      retainMs: 72 * 60 * MINUTE,
      minTailRows: 10,
    });
    assert.equal(res.compacted, true);
    assert.equal(res.beforeCount, 125);
    assert.equal(res.afterCount, 10);

    const recent = await readRecentWorkspaceActions(dir, 'ws-compact', now);
    assert.equal(recent.length, 5);

    // Also verify calling recordWorkspaceAction inside withWorkspaceWriteLock compacts > 512KB without deadlocking
    const bigRow = {at: now - 100 * 60 * MINUTE, agentId: 'a1', tool: 'aaps_bolus', parameters: {insulinU: 1}, reason: 'x'.repeat(180), status: 'succeeded'};
    const bigBatch = Array.from({length: 1800}, () => JSON.stringify(bigRow)).join('\n') + '\n';
    await writeFile(actionsFile, bigBatch);

    await withWorkspaceWriteLock(dir, 'ws-compact', {agentId: 'a1', tool: 'aaps_bolus'}, async () => {
      await recordWorkspaceAction(dir, 'ws-compact', {
        at: now,
        agentId: 'a1',
        tool: 'aaps_bolus',
        parameters: {insulinU: 3},
        status: 'succeeded',
      });
    });

    const afterLines = (await readFile(actionsFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(afterLines.length, 100);
    assert.equal(afterLines.at(-1).parameters.insulinU, 3);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('concurrent recordWorkspaceAction during compactWorkspaceActions never loses recent writes or corrupts JSONL', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sweet-actions-race-'));
  try {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const cdir = workspaceCoordDir(dir, 'ws-race');
    await mkdir(cdir, {recursive: true});
    const actionsFile = path.join(cdir, 'actions.jsonl');

    // Seed ~3.5MB of old entries (> 72h) so compaction spans several ms
    const oldLine = JSON.stringify({
      at: now - 100 * 60 * MINUTE,
      agentId: 'seed',
      tool: 'aaps_bolus',
      parameters: {insulinU: 1.0},
      reason: 'x'.repeat(160),
      status: 'succeeded',
    });
    await writeFile(actionsFile, Array.from({length: 14000}, () => oldLine).join('\n') + '\n');

    const compaction = compactWorkspaceActions(dir, 'ws-race', {now: now + 500});
    const writers = [];
    for (let i = 0; i < 20; i++) {
      writers.push((async () => {
        await new Promise(r => setTimeout(r, i * 2));
        return recordWorkspaceAction(dir, 'ws-race', {
          at: now + i + 1,
          agentId: `writer-${i}`,
          agentName: `W${i}`,
          tool: 'aaps_bolus',
          parameters: {insulinU: 1.0},
          reason: `concurrent-${i}`,
          status: 'succeeded',
        });
      })());
    }
    await Promise.all([compaction, ...writers]);

    const raw = await readFile(actionsFile, 'utf8');
    const parsed = raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    const survived = new Set(parsed.map(r => r.agentId).filter(id => String(id).startsWith('writer-')));
    assert.equal(survived.size, 20, `Expected all 20 concurrent writes to survive compaction, got ${survived.size}`);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

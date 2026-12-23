import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createNextWake, matchNextWake} from '../private/native-runtime/src/goal-next-wake.mjs';
import {installScheduleGuard, pruneLegacyMonitoringSchedules} from '../private/native-runtime/src/dsh-goal-plugin.mjs';
import {evaluatePumpAvailability, syncAndResolvePatchLifecycle} from '../private/native-runtime/src/goal-workspace-coordination.mjs';
import {renderGoalWake} from '../private/native-runtime/src/dsh-goal-messages.mjs';
import {createWorkspaceSnapshot} from '../private/native-runtime/src/dsh-workspace-view.mjs';
import {createSkillManager} from './agent-skills.mjs';

const min = 60_000;
const pt = (at, mmolL) => ({date: at, sgv: Math.round(mmolL * 18), type: 'sgv'});

test('glucose_hold fires after waitMinutes+holdMinutes when 30m slope stays shallow, tolerates 15m blip, blocks rapid drop', () => {
  const t0 = Date.parse('2026-12-20T03:00:00Z');
  const group = createNextWake({
    reason: '高位滞留复查',
    conditions: [{
      type: 'glucose_hold',
      above: 9.0,
      holdMinutes: 20,
      waitMinutes: 15,
      minSlope30m: -1.0,
      label: '高位滞留',
      plan: '立即补校正剂量向 6.0 拉回',
    }],
  }, {now: t0});

  // High plateau around 11.1 with a tiny 15m downward blip (-2.0/h over last 15m, but flat -0.2/h over 30m)
  const plateauEntries = [
    pt(t0 - 20 * min, 11.0),
    pt(t0 - 15 * min, 11.1),
    pt(t0 - 10 * min, 11.2),
    pt(t0 - 5 * min, 11.2),
    pt(t0, 11.2),
    pt(t0 + 5 * min, 11.6),
    pt(t0 + 10 * min, 11.6),
    pt(t0 + 15 * min, 11.1),
  ];

  // Blocked before waitMinutes elapsed
  assert.equal(matchNextWake(group, {
    now: t0 + 10 * min,
    cgm: {lastAt: t0 + 10 * min, valueMgdl: 11.6 * 18},
    entries: plateauEntries,
  }), null);

  // Fires at +15m despite 15m blip because 30m slope is ~0.0 (>= -1.0)
  const hit = matchNextWake(group, {
    now: t0 + 15 * min,
    cgm: {lastAt: t0 + 15 * min, valueMgdl: 11.1 * 18},
    entries: plateauEntries,
  });
  assert.ok(hit);
  const m = hit.matches[0];
  assert.equal(m.type, 'glucose_hold');
  assert.equal(m.label, '高位滞留');
  assert.equal(m.plan, '立即补校正剂量向 6.0 拉回');
  assert.ok(m.heldMinutes >= 20);
  assert.ok(m.slope30m >= -1.0);

  // Blocked when dropping rapidly over 30m (-2.6/h < -1.0)
  const dropEntries = [
    pt(t0 - 15 * min, 12.4),
    pt(t0 - 10 * min, 12.0),
    pt(t0 - 5 * min, 11.7),
    pt(t0, 11.4),
    pt(t0 + 5 * min, 11.2),
    pt(t0 + 10 * min, 11.1),
    pt(t0 + 15 * min, 11.1),
  ];
  assert.equal(matchNextWake(group, {
    now: t0 + 15 * min,
    cgm: {lastAt: t0 + 15 * min, valueMgdl: 11.1 * 18},
    entries: dropEntries,
  }), null);
});

test('slope_threshold ignores pre-registration sample and fires on new sample inside BG gate', () => {
  const t0 = Date.parse('2026-12-20T04:00:00Z');
  const group = createNextWake({
    reason: '中位爬坡抢跑',
    conditions: [
      {type: 'slope_threshold', abovePerHr: 2.4, minBg: 7.2, windowMinutes: 15, label: '快速爬坡', plan: '小步抢跑压峰'},
      {type: 'slope_threshold', belowPerHr: -2.0, maxBg: 5.8, windowMinutes: 15, label: '低位急降'},
    ],
  }, {now: t0});

  const preEntries = [
    pt(t0 - 15 * min, 6.8),
    pt(t0 - 10 * min, 7.1),
    pt(t0 - 5 * min, 7.3),
    pt(t0, 7.6),
  ];
  // Same sample timestamp (lastAt === createdAt) must NOT self-trigger
  assert.equal(matchNextWake(group, {
    now: t0 + min,
    cgm: {lastAt: t0, valueMgdl: 7.6 * 18},
    entries: preEntries,
  }), null);

  // New sample rising +3.2/h with BG=7.9 >= 7.2 fires upward hook
  const upEntries = [...preEntries, pt(t0 + 5 * min, 7.9)];
  const upHit = matchNextWake(group, {
    now: t0 + 5 * min,
    cgm: {lastAt: t0 + 5 * min, valueMgdl: 7.9 * 18},
    entries: upEntries,
  });
  assert.ok(upHit);
  assert.equal(upHit.matches[0].label, '快速爬坡');
  assert.equal(upHit.matches[0].side, 'up');

  // Steep drop while BG=7.5 (> maxBg 5.8) must NOT trigger low-guard
  const highDrop = [pt(t0 - 10 * min, 8.2), pt(t0 - 5 * min, 7.9), pt(t0 + 5 * min, 7.5)];
  assert.equal(matchNextWake(group, {
    now: t0 + 5 * min,
    cgm: {lastAt: t0 + 5 * min, valueMgdl: 7.5 * 18},
    entries: highDrop,
  }), null);
});

test('slope_inflection detects upward reversal with fromBelowPerHr and downward reversal, gated by new sample', () => {
  const t0 = Date.parse('2026-12-20T05:00:00Z');
  const group = createNextWake({
    reason: '盯拐点',
    conditions: [
      {
        type: 'slope_inflection',
        direction: 'up',
        minBg: 6.5,
        fromBelowPerHr: 0.8,
        minSlopePerHr: 1.5,
        minDeltaPerHr: 2.0,
        label: '止跌反翘',
        plan: '补 1.5U',
      },
      {
        type: 'slope_inflection',
        direction: 'down',
        fromAbovePerHr: 0.5,
        maxSlopePerHr: -1.5,
        minDeltaPerHr: 2.0,
        label: '冲顶下拐',
      },
    ],
  }, {now: t0});

  const upEntries = [
    pt(t0 - 25 * min, 8.5),
    pt(t0 - 20 * min, 8.2),
    pt(t0 - 15 * min, 7.8), // prev slope ~ -4.2/h
    pt(t0 - 10 * min, 7.8),
    pt(t0 - 5 * min, 8.1),
    pt(t0, 8.4),
    pt(t0 + 5 * min, 8.8), // now slope ~ +4.0/h
  ];

  // Pre-registration timestamp blocked
  assert.equal(matchNextWake(group, {
    now: t0 + 5 * min,
    cgm: {lastAt: t0, valueMgdl: 8.4 * 18},
    entries: upEntries,
  }), null);

  // Fires on new sample
  const upHit = matchNextWake(group, {
    now: t0 + 5 * min,
    cgm: {lastAt: t0 + 5 * min, valueMgdl: 8.8 * 18},
    entries: upEntries,
  });
  assert.ok(upHit);
  assert.equal(upHit.matches[0].label, '止跌反翘');
  assert.ok(upHit.matches[0].deltaSlopePerHr >= 2.0);

  // Downward reversal
  const downEntries = [
    pt(t0 - 25 * min, 9.0),
    pt(t0 - 20 * min, 9.4),
    pt(t0 - 15 * min, 9.8), // prev slope ~ +4.8/h
    pt(t0 - 10 * min, 9.8),
    pt(t0 - 5 * min, 9.4),
    pt(t0, 9.1),
    pt(t0 + 5 * min, 8.8), // now slope ~ -4.0/h
  ];
  const downHit = matchNextWake(group, {
    now: t0 + 5 * min,
    cgm: {lastAt: t0 + 5 * min, valueMgdl: 8.8 * 18},
    entries: downEntries,
  });
  assert.ok(downHit);
  assert.equal(downHit.matches[0].label, '冲顶下拐');
});

test('asymmetric forecast_deviation only triggers configured side and respects sustainSamples', () => {
  const t0 = Date.parse('2026-12-20T06:00:00Z');
  const fc = {endAt: t0, endBg: 9.0, tangent: {v0PerMin: 0, v0PerHr: 0}};
  const group = createNextWake({
    reason: '单边高于预期复查',
    conditions: [
      {type: 'time', afterMinutes: 30},
      {type: 'forecast_deviation', aboveMmolL: 0.8, sustainSamples: 2, label: '高于预期', plan: '补针'},
    ],
  }, {now: t0, trendForecast: fc});

  // Below expected by -1.5 for 2 samples must NOT wake (only aboveMmolL is configured)
  assert.equal(matchNextWake(group, {now: t0 + 5 * min, cgm: {lastAt: t0 + 5 * min, valueMgdl: 7.5 * 18}}), null);
  assert.equal(matchNextWake(group, {now: t0 + 10 * min, cgm: {lastAt: t0 + 10 * min, valueMgdl: 7.4 * 18}}), null);

  // Above expected by +1.0 for 1 sample does not wake yet, 2nd sample wakes
  assert.equal(matchNextWake(group, {now: t0 + 15 * min, cgm: {lastAt: t0 + 15 * min, valueMgdl: 10.0 * 18}}), null);
  const hit = matchNextWake(group, {now: t0 + 20 * min, cgm: {lastAt: t0 + 20 * min, valueMgdl: 10.1 * 18}});
  assert.ok(hit);
  assert.equal(hit.matches.length, 1);
  assert.equal(hit.matches[0].side, 'above');
  assert.equal(hit.matches[0].label, '高于预期');

  // sustainSamples=1 fires immediately
  const group1 = createNextWake({
    reason: '单点偏高',
    conditions: [{type: 'forecast_deviation', aboveMmolL: 0.7, sustainSamples: 1}],
  }, {now: t0, trendForecast: fc});
  const hit1 = matchNextWake(group1, {now: t0 + 5 * min, cgm: {lastAt: t0 + 5 * min, valueMgdl: 9.8 * 18}});
  assert.ok(hit1);
  assert.equal(hit1.matches[0].side, 'above');
});

test('renderGoalWake formats pure-curve triggers with label and OPD plan, snapshot preserves fields, and wake-hooks is a core skill', async () => {
  const t0 = Date.parse('2026-12-20T07:00:00Z');
  const text = renderGoalWake({
    at: t0,
    timeZone: 'Asia/Shanghai',
    triggers: [],
    monitorDue: false,
    group: {
      groupId: 'grp-1',
      reason: '餐后监测',
      matches: [
        {
          type: 'glucose_hold',
          label: '高位滞留',
          plan: '立即补校正剂量向 6.0 拉回',
          side: 'high',
          above: 9.0,
          heldMinutes: 25,
          slope30m: -0.2,
          observedAt: t0,
          observedMmolL: 9.8,
        },
        {
          type: 'slope_inflection',
          label: '上翘拐点',
          direction: 'up',
          slopePrevPerHr: -1.0,
          slopeNowPerHr: 2.5,
          deltaSlopePerHr: 3.5,
          observedAt: t0,
          observedMmolL: 8.2,
        },
      ],
    },
  });
  assert.ok(text.includes('[高位滞留] 血糖滞留条件命中'));
  assert.ok(text.includes('【上轮预定行动】立即补校正剂量向 6.0 拉回'));
  assert.ok(text.includes('[上翘拐点] 斜率拐点命中'));

  const snap = createWorkspaceSnapshot({
    agent: {status: 'idle', inbox: {nextTurn: []}},
    state: {
      sessionId: 's1',
      nextWakeGroup: {
        createdAt: t0,
        reason: 'test',
        conditions: [{type: 'glucose_hold', above: 9.0, holdMinutes: 20, waitMinutes: 15, label: '高位滞留', plan: '补针'}],
      },
    },
    config: {},
    conversation: {},
  });
  assert.equal(snap.conditions[0].holdMinutes, 20);
  assert.equal(snap.conditions[0].label, '高位滞留');
  assert.equal(snap.conditions[0].plan, '补针');

  // Verify wake-hooks is protected as a core skill in agent-skills manager
  const root = await mkdtemp(path.join(os.tmpdir(), 'diab-wake-skill-'));
  try {
    const dir = path.join(root, 'skills');
    await mkdir(path.join(dir, 'wake-hooks'), {recursive: true});
    await writeFile(path.join(dir, 'wake-hooks', 'SKILL.md'), '---\nname: wake-hooks\ndescription: test\n---\n\n# Hook\n');
    const mgr = createSkillManager({skillsDir: dir});
    const list = await mgr.list();
    const wh = list.skills.find(s => s.id === 'wake-hooks');
    assert.ok(wh);
    assert.equal(wh.category, 'core');
    assert.equal(wh.deletable, false);
    await assert.rejects(() => mgr.remove('wake-hooks'), err => err.status === 403);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('glucose_threshold ignores pre-registration sample (no self-trigger loop) and Equil reusable pump never hard-expires at 72h', async () => {
  const t0 = Date.parse('2026-12-20T08:37:36Z');
  const group = createNextWake({
    reason: '3.7低糖观察',
    conditions: [{type: 'time', afterMinutes: 12}, {type: 'glucose_threshold', below: 3.9, label: '仍低需补碳'}],
  }, {now: t0});

  // Same pre-registration sample (16:37:10 <= 16:37:36) must NOT self-trigger immediately
  assert.equal(matchNextWake(group, {
    now: t0 + 1000,
    cgm: {lastAt: t0 - 26_000, valueMgdl: Math.round(3.7 * 18)},
  }), null);

  // Next fresh CGM sample still <= 3.9 DOES trigger cleanly
  const hit = matchNextWake(group, {
    now: t0 + 5 * min,
    cgm: {lastAt: t0 + 5 * min, valueMgdl: Math.round(3.5 * 18)},
  });
  assert.ok(hit);
  assert.equal(hit.matches[0].type, 'glucose_threshold');

  // Equil reusable semi-patch pump seen 80h ago must NOT lock into advisory_only
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-equil-patch-'));
  try {
    const equilLife = await syncAndResolvePatchLifecycle({
      baseDir: dir,
      workspaceId: 'ws-equil',
      pumpIdentity: {pumpType: 'Equil', pumpSerial: 'DEMO01', firstAt: t0 - 80 * 3_600_000},
      pumpFormFactor: 'patch',
      now: t0,
    });
    assert.equal(equilLife.hasHardExpiry, false);
    assert.equal(equilLife.status, 'no_hard_expiry');
    const avail = evaluatePumpAvailability({
      deviceStatus: {connection: 'online'},
      patchLifecycle: equilLife,
      recentCommands: [],
      now: t0,
    });
    assert.equal(avail.available, true);
    assert.equal(avail.mode, 'normal');

    // Contrast: EOPatch 2 at 86h (>84h) MUST still expire into advisory_only
    const eopatchLife = await syncAndResolvePatchLifecycle({
      baseDir: dir,
      workspaceId: 'ws-eopatch',
      pumpIdentity: {pumpType: 'EOPatch2', pumpSerial: 'EP001', firstAt: t0 - 86 * 3_600_000},
      pumpFormFactor: 'patch',
      now: t0,
    });
    assert.equal(eopatchLife.hasHardExpiry, true);
    assert.equal(eopatchLife.status, 'expired');
    const eoAvail = evaluatePumpAvailability({
      deviceStatus: {connection: 'online'},
      patchLifecycle: eopatchLife,
      recentCommands: [],
      now: t0,
    });
    assert.equal(eoAvail.available, false);
    assert.equal(eoAvail.mode, 'advisory_only');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('installScheduleGuard blocks monitoring/short schedule_create & schedule_update while exempting daily/weekly, and pruneLegacyMonitoringSchedules cleans legacy tasks', async () => {
  let offlineStreak = 5;
  const now = Date.parse('2026-12-20T12:00:00Z');
  const created = [];
  const updated = [];
  const deleted = [];
  const storedTasks = [
    {id: 'sched-daily', kind: 'daily', title: '血糖监测 · 每日复盘', prompt: '执行每日血糖复盘'},
    {id: 'sched-weekly', kind: 'weekly', title: '每周总结', prompt: '每周复盘'},
    {id: 'sched-legacy-after', kind: 'after', afterSeconds: 1200, title: '离线复查（20 分钟）', prompt: '血糖监测事件复查：请用 read_goal_observation 检查最新血糖与设备状态'},
    {id: 'sched-short-every', kind: 'every', everySeconds: 600, title: '提醒', prompt: '定时检查'},
    {id: 'sched-user-ok', kind: 'after', afterSeconds: 3600, title: '喝水提醒', prompt: '记得多喝水'},
  ];
  const inactiveTasks = [
    {id: 'sched-old-1', sessionId: 'sess-1', status: 'inactive', kind: 'after', afterSeconds: 1200, title: '离线复查（20 分钟）', prompt: '血糖监测事件复查'},
    {id: 'sched-old-user', sessionId: 'sess-1', status: 'inactive', kind: 'after', afterSeconds: 3600, title: '吃药提醒', prompt: '按时吃药'},
  ];
  const schedule = {
    async create(sessionId, req) {
      created.push({sessionId, req});
      return {id: 'new-1', ...req};
    },
    async update(req) {
      updated.push(req);
      return {id: req.id, updated: true, record: {id: req.id, ...req.expected}};
    },
    async list() {
      return storedTasks;
    },
    async catalog() {
      return inactiveTasks;
    },
    async delete({sessionId, id}) {
      deleted.push({sessionId, id});
      return {id, deleted: true};
    },
  };

  installScheduleGuard(schedule, {getOfflineStreak: () => offlineStreak, nowFn: () => now});

  // 1. Offline monitoring schedule_create (after_seconds: 1200) -> rejected with ScheduleInputError directing to set_next_wake
  await assert.rejects(
    () => schedule.create('sess-1', {after_seconds: 1200, title: '离线复查（20 分钟）', prompt: '检查血糖与设备状态'}),
    err => err.name === 'ScheduleInputError' && /set_next_wake/.test(err.message),
  );

  // 2. Short < 900s rejected across every_seconds, after_seconds, ISO at, and LocalAtInput
  await assert.rejects(
    () => schedule.create('sess-1', {every_seconds: 600, title: '喝水', prompt: '喝水'}),
    err => err.name === 'ScheduleInputError' && err.code === 'frequency_too_high',
  );
  await assert.rejects(
    () => schedule.create('sess-1', {after_seconds: 300, title: '喝水', prompt: '喝水'}),
    err => err.name === 'ScheduleInputError' && /900/.test(err.message),
  );
  await assert.rejects(
    () => schedule.create('sess-1', {at: new Date(now + 600_000).toISOString(), title: '喝水', prompt: '喝水'}),
    err => err.name === 'ScheduleInputError' && /900/.test(err.message),
  );
  await assert.rejects(
    () => schedule.create('sess-1', {at: {date: '2026-12-20', time: '20:10:00', time_zone: 'Asia/Shanghai'}, title: '喝水', prompt: '喝水'}),
    err => err.name === 'ScheduleInputError' && /900/.test(err.message),
  );

  // 3. schedule.update change guarded too
  await assert.rejects(
    () => schedule.update({
      sessionId: 'sess-1',
      id: 'sched-user-ok',
      expected: {id: 'sched-user-ok', kind: 'after', afterSeconds: 3600, title: '喝水', prompt: '喝水'},
      change: {kind: 'every', every_seconds: 600},
    }),
    err => err.name === 'ScheduleInputError' && err.code === 'frequency_too_high',
  );
  await assert.rejects(
    () => schedule.update({
      sessionId: 'sess-1',
      id: 'sched-user-ok',
      expected: {id: 'sched-user-ok', kind: 'after', afterSeconds: 3600, title: '离线复查', prompt: '复查血糖'},
      change: {kind: 'at', at: new Date(now + 1800_000).toISOString()},
    }),
    err => err.name === 'ScheduleInputError' && /set_next_wake/.test(err.message),
  );

  // 4. daily & weekly are ALWAYS exempt even when offlineStreak >= 2
  await schedule.create('sess-1', {title: '血糖监测 · 每日复盘', prompt: '每日复盘', daily: {time: '21:00:00.000', time_zone: 'Asia/Shanghai'}});
  await schedule.create('sess-1', {title: '每周复盘', prompt: '每周复盘', weekly: {time: '09:00:00.000', time_zone: 'Asia/Shanghai', weekdays: [1]}});
  await schedule.update({
    sessionId: 'sess-1',
    id: 'sched-daily',
    expected: storedTasks[0],
    prompt: '每日复盘',
    change: {kind: 'daily', daily: {time: '21:00:00.000', time_zone: 'Asia/Shanghai'}},
  });
  assert.equal(created.length, 2);
  assert.equal(updated.length, 1);

  // 5. Legitimate >= 900s user reminder allowed when online (offlineStreak === 0)
  offlineStreak = 0;
  await schedule.create('sess-1', {after_seconds: 1800, title: '吃药提醒', prompt: '记得按时吃药'});
  assert.equal(created.length, 3);

  // 6. Startup hygiene deletes legacy monitoring/short tasks (active & inactive) while keeping daily, weekly, and legitimate user reminders
  const prunedCount = await pruneLegacyMonitoringSchedules(schedule, 'sess-1', new AbortController().signal, {getOfflineStreak: () => offlineStreak});
  assert.equal(prunedCount, 3);
  assert.deepEqual(deleted.map(d => d.id), ['sched-legacy-after', 'sched-short-every', 'sched-old-1']);
});

test('pruneLegacyMonitoringSchedules preserves legitimate user reminders (<=7200s) even when offlineStreak >= 2', async () => {
  const deleted = [];
  const schedule = {
    async list() {
      return [
        {id: 'sched-daily', kind: 'daily', title: '血糖监测 · 每日复盘', prompt: '执行每日血糖复盘'},
        {id: 'sched-legacy-offline', kind: 'after', afterSeconds: 1200, title: '离线复查', prompt: '检查设备状态'},
        {id: 'sched-user-meds', kind: 'after', afterSeconds: 3600, title: '吃药提醒', prompt: '记得吃维生素'},
        {id: 'sched-user-water', kind: 'every', everySeconds: 7200, title: '喝水提醒', prompt: '记得补充水分'},
      ];
    },
    async delete({id}) {
      deleted.push(id);
      return {id, deleted: true};
    },
  };
  const pruned = await pruneLegacyMonitoringSchedules(schedule, 'sess-1', new AbortController().signal, {
    getOfflineStreak: () => 5,
  });
  assert.equal(pruned, 1);
  assert.deepEqual(deleted, ['sched-legacy-offline']);
});

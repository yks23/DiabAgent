import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {apply} from '../private/native-runtime/src/dsh-goal-plugin.mjs';
import {recordCgmTriggers} from '../private/native-runtime/src/goal-wake-triggers.mjs';
import {createNextWake, matchNextWake} from '../private/native-runtime/src/goal-next-wake.mjs';
import {computeTrendForecast} from '../private/native-runtime/src/trend-forecast.mjs';
import {renderGoalWake} from '../private/native-runtime/src/dsh-goal-messages.mjs';
import {lastSessionCheck, monitorAlarm, recordMonitorCheck, restoreMonitor, sampleEvidence} from '../private/native-runtime/src/monitor-deadline.mjs';

const minute = 60_000;
const start = Date.UTC(2026, 11, 12, 2);
const glucose = at => ({glucoseHistory: {status: 'available', timeBasis:'sampled', latest: {at, mmolL: 6.2}}});
const sessionFor = events => ({seq: events.length, eventAt: index => events[index], snapshotEvents: () => events});

test('first enable uses the last successful agent observation, never a stale result or unrelated tool', () => {
  const events = [];
  for (const [id, name, at, sample] of [['a', 'read_goal_observation', start, start],
    ['b', 'read_goal_observation', start + 20 * minute, start], ['c', 'set_next_wake', start + 30 * minute, start + 30 * minute]]) {
    events.push({type: 'tool/call', data: {callId: id, name}}, {type: 'tool/result', time: at,
      data: {message: {toolCallId: id, content: [{type: 'text', text: JSON.stringify(glucose(sample))}]}}});
  }
  const initial = restoreMonitor(null, 120, start + 80 * minute, () => lastSessionCheck(sessionFor(events), start + 80 * minute));
  assert.equal(initial.lastCheckedAt, start);
  assert.equal(initial.nextAt, start + 120 * minute);
  assert.equal(recordMonitorCheck(initial, sampleEvidence(glucose(start), start + 16 * minute)).nextAt, initial.nextAt);
  assert.equal(recordMonitorCheck(initial, sampleEvidence(null, start + 60 * minute)).lastCheckedAt, start);
  assert.equal(restoreMonitor(initial, 30, start + 80 * minute, assert.fail).nextAt, start + 30 * minute);
  assert.equal(monitorAlarm(restoreMonitor(initial, null, start, assert.fail)), Infinity);
});

test('first enrollment shares a pending timed review, while a previously armed overdue deadline catches up immediately', () => {
  const now = start + 5 * 60 * minute;
  const scheduled = now + 10 * minute;
  const first = restoreMonitor(null, 120, now, () => start, scheduled);
  assert.equal(first.nextAt, scheduled);
  assert.equal(first.lastCheckedAt, start);
  assert.equal(restoreMonitor(first, 120, scheduled + 1, assert.fail, scheduled + 20 * minute).nextAt, scheduled);
  assert.ok(restoreMonitor(null, 120, now, () => start, now + 121 * minute).nextAt <= now);
});

async function until(check) {
  for (let i = 0; i < 180; i++) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  assert.fail('fixture timed out');
}

test('worker clock survives cancellation, busy or interrupted turns, simultaneous wakes, and overdue restart', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'monitor-worker-'));
  const oldHome = process.env.DSH_HOME, oldConfig = process.env.SWEET_DSH_CONFIG;
  const configFile = path.join(home, 'glucose.json');
  process.env.DSH_HOME = home;
  process.env.SWEET_DSH_CONFIG = configFile;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldConfig === undefined) delete process.env.SWEET_DSH_CONFIG; else process.env.SWEET_DSH_CONFIG = oldConfig;
    await rm(home, {force: true, recursive: true});
  });
  const id = 'session-' + 'a'.repeat(32);
  const config = {workspace: home, sessionId: id, glucose:{unit:'mmol/L',min:4,max:8}, nightscout: {url:'https://fixture.invalid'}};
  await writeFile(configFile, JSON.stringify(config));
  let now = start, feed = null;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'fixture.invalid');
    assert.equal(options?.method ?? 'GET', 'GET');
    const rows = new URL(url).pathname.includes('/entries') ? (feed ?? [{date: now, sgv: 112, type:'sgv'}]) : [];
    return Response.json(rows);
  });
  const inbox = [], sent = [], events = [];
  const agent = {id, status:'running', inbox:{nextTurn: inbox}, session:{
    header: {cwd: home}, get seq() { return events.length; }, eventAt: i => events[i], snapshotEvents: () => events,
  }, followup(msg) { sent.push(msg); inbox.push(msg); }};
  const file = path.join(home, 'glucose', 'wake.json');
  const state = () => readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
  async function boot() {
    const timers = new Set(), tools = new Map(), listeners = {};
    let dispose, scan;
    agent.ctx = {effect(fn) {fn();}, tools:{register(spec) {tools.set(spec.name, spec);}}};
    await apply({
      on(event, fn) {listeners[event] = fn;}, interval(fn,ms) {if (ms===15_000) scan=fn;}, effect(fn) {const result = fn(); if (typeof result === 'function') dispose ??= result;},
      timeout(fn, ms) {const timer = {fn, ms}; timers.add(timer); return () => timers.delete(timer);},
      logger: () => ({info() {}, warn() {}}), schedule: {list: async () => []},
      sessionController:{resolveAgent: async () => ({agent})}, sessions:{flush: async () => {}},
      workspaceRegistry:{create:async () => ({path:home, attachSession: async () => {}})},
    });
    listeners['agent/created']({agent});
    const fire = async () => {
      const timer = await until(() => timers.values().next().value);
      timers.delete(timer);
      timer.fn();
    };
    await fire();
    await until(() => timers.size);
    return {fire, scan:() => scan(), close: dispose, tool: (name, args) => tools.get(name).execute(args, {agent, signal:new AbortController().signal})};
  }
  let worker = await boot();
  try {
    // On a new session the first observation is immediately due.
    await until(async () => (await state()).monitor?.probe?.status === 'fresh');
    assert.equal(sent.length, 1);
    assert.equal((await state()).monitor.lastCheckedAt, null);
    // A queued notice must survive retries without duplicating the conversation.
    now += 5 * minute; await worker.fire();
    await until(async () => (await state()).monitor?.retryAt === now + 5 * minute);
    assert.equal(sent.length, 1);
    const claimed = inbox.shift();
    events.push({type:'turn/start'}, {type:'user/message',data:{id:claimed.id}});
    now += 5 * minute; await worker.fire();
    await until(async () => (await state()).monitor?.retryAt === now + 5 * minute);
    assert.equal(sent.length, 1);
    events.push({type:'turn/end', data:{reason:{kind:'interrupted'}}});
    agent.status = 'idle';
    now += 5 * minute; await worker.fire();
    await until(() => sent.length === 2);
    inbox.length = 0;
    await worker.tool('read_goal_observation', {});
    const due = now + 120 * minute;
    assert.equal((await state()).monitor.nextAt, due);
    await worker.tool('set_next_wake', {reason:'check sooner', conditions:[{type:'time',afterMinutes:5}]});
    now += 5 * minute; await worker.fire();
    await until(() => sent.length === 3);
    assert.equal((await state()).monitor.nextAt, due);
    await worker.tool('set_next_wake', {cancel:true});
    await worker.close(); worker = null;
    now = due + 6 * 60 * minute;
    worker = await boot();
    await until(() => sent.length === 4);
    assert.equal((await state()).monitor.nextAt, due);
    assert.match(sent[3].content[0].text, /最长复查/);
    await worker.tool('read_goal_observation', {});
    assert.equal((await state()).monitor.nextAt, now + 120 * minute);
    await worker.tool('set_next_wake', {reason:'same time',conditions:[{type:'time',afterMinutes:120}]});
    now += 120 * minute; await worker.fire();
    await until(() => sent.length === 5);
    assert.match(sent[4].content[0].text, /same time/);
    assert.match(sent[4].content[0].text, /最长复查/);
    assert.equal((await state()).nextWakeGroup, undefined);
    // A real agent observation arms the read-only review. The same persisted
    // trend must not send a second notice after a restart or a later review.
    now += minute;
    inbox.length = 0;
    const highStart = now;
    feed = [{date: now, sgv: 216, type:'sgv'}];
    await worker.tool('read_goal_observation', {});
    assert.equal((await state()).monitor.highReview.sampleAt, now);
    now += 20 * minute;
    feed = [0,5,10,15,20].map(m=>({date:highStart + m*minute, sgv:216+m, type:'sgv'}));
    worker.scan();
    await until(() => sent.length === 6);
    assert.match(sent[5].content[0].text, /连续实测仍高于/);
    await worker.close(); worker = await boot();
    assert.equal(sent.length,6);
    const result = await worker.tool('read_goal_observation', {});
    assert.match(JSON.stringify(result),/same_or_higher_above/);
    assert.equal((await state()).monitor.highReview.notifiedAt,now);
  } finally { await worker?.close(); }
});

test('offline or stale reads back off retryAt instead of waking every 5 minutes forever', () => {
  const due = {intervalMinutes: 120, lastCheckedAt: null, nextAt: start, retryAt: start + 5 * minute};
  const r1 = recordMonitorCheck(due, sampleEvidence(null, start + 5 * minute));
  assert.equal(r1.offlineStreak, 1);
  assert.equal(r1.retryAt, start + 20 * minute);
  const r2 = recordMonitorCheck(r1, sampleEvidence(null, start + 20 * minute));
  assert.equal(r2.offlineStreak, 2);
  assert.equal(r2.retryAt, start + 50 * minute);
  const r3 = recordMonitorCheck(r2, sampleEvidence(null, start + 50 * minute));
  assert.equal(r3.offlineStreak, 3);
  assert.equal(r3.retryAt, start + 95 * minute);
  const r4 = recordMonitorCheck(r3, sampleEvidence(null, start + 95 * minute));
  assert.equal(r4.offlineStreak, 4);
  assert.equal(r4.retryAt, start + 155 * minute);
  const r5 = recordMonitorCheck(r4, sampleEvidence(null, start + 155 * minute));
  assert.equal(r5.offlineStreak, 5);
  assert.equal(r5.retryAt, start + 275 * minute);
  // Fresh reading immediately clears offlineStreak and retryAt.
  const recovered = recordMonitorCheck(r5, sampleEvidence(glucose(start + 275 * minute), start + 275 * minute));
  assert.equal(recovered.offlineStreak, undefined);
  assert.equal(recovered.retryAt, undefined);
  assert.equal(recovered.nextAt, start + 395 * minute);
});

test('monitorDue coalesces a timed set_next_wake within 90s to prevent back-to-back double wakes', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'monitor-coalesce-'));
  const oldHome = process.env.DSH_HOME, oldConfig = process.env.SWEET_DSH_CONFIG;
  const configFile = path.join(home, 'glucose.json');
  process.env.DSH_HOME = home;
  process.env.SWEET_DSH_CONFIG = configFile;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldConfig === undefined) delete process.env.SWEET_DSH_CONFIG; else process.env.SWEET_DSH_CONFIG = oldConfig;
    await rm(home, {force: true, recursive: true});
  });
  const id = 'session-' + 'b'.repeat(32);
  const config = {workspace: home, sessionId: id, monitorIntervalMinutes: 30, glucose:{unit:'mmol/L',min:4,max:8}, nightscout: {url:'https://fixture.invalid'}};
  await writeFile(configFile, JSON.stringify(config));
  let now = start;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const rows = new URL(url).pathname.includes('/entries') ? [{date: now, sgv: 126, type:'sgv'}] : [];
    return Response.json(rows);
  });
  const inbox = [], sent = [], events = [];
  const agent = {id, status:'idle', inbox:{nextTurn: inbox}, session:{
    header: {cwd: home}, get seq() { return events.length; }, eventAt: i => events[i], snapshotEvents: () => events,
  }, followup(msg) { sent.push(msg); inbox.push(msg); }};
  const file = path.join(home, 'glucose', 'wake.json');
  const state = () => readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
  const timers = new Set(), tools = new Map(), listeners = {};
  let dispose;
  agent.ctx = {effect(fn) {fn();}, tools:{register(spec) {tools.set(spec.name, spec);}}};
  await apply({
    on(event, fn) {listeners[event] = fn;}, interval() {}, effect(fn) {const result = fn(); if (typeof result === 'function') dispose ??= result;},
    timeout(fn, ms) {const timer = {fn, ms}; timers.add(timer); return () => timers.delete(timer);},
    logger: () => ({info() {}, warn() {}}), schedule: {list: async () => []},
    sessionController:{resolveAgent: async () => ({agent})}, sessions:{flush: async () => {}},
    workspaceRegistry:{create:async () => ({path:home, attachSession: async () => {}})},
  });
  listeners['agent/created']({agent});
  const fire = async () => {
    const timer = await until(() => timers.values().next().value);
    timers.delete(timer);
    timer.fn();
  };
  try {
    await fire();
    await until(() => sent.length === 1);
    inbox.length = 0;
    // read_goal_observation runs at t=0 -> monitor.nextAt = t+30m
    await tools.get('read_goal_observation').execute({}, {agent, signal:new AbortController().signal});
    // set_next_wake runs 10s later -> nextWakeGroup.at = t+30m+10s
    now += 10_000;
    await tools.get('set_next_wake').execute({reason:'30m check', conditions:[{type:'time', afterMinutes:30}]}, {agent, signal:new AbortController().signal});
    // Advance to monitor.nextAt (10s BEFORE nextWakeGroup)
    now = start + 30 * minute;
    await fire();
    await until(() => sent.length === 2);
    assert.match(sent[1].content[0].text, /30m check/);
    assert.match(sent[1].content[0].text, /最长复查/);
    assert.equal((await state()).nextWakeGroup, undefined);
    // Verify send_user_alarm tool executes cleanly with nowFn + fresh lastObservedCgm (suppresses false hypo at 7.0 mmol/L)
    await tools.get('read_goal_observation').execute({}, {agent, signal: new AbortController().signal});
    const alarmTool = tools.get('send_user_alarm');
    assert.ok(alarmTool, 'send_user_alarm tool should be registered');
    const suppressed = await alarmTool.execute({
      severity: 'notice', category: 'hypoglycemia', title: '误报测试', message: '正常血糖 7.0',
    }, {agent, signal: new AbortController().signal});
    assert.equal(suppressed.delivered, false);
    assert.equal(suppressed.reason, 'clinical_threshold_not_met');
  } finally { await dispose?.(); }
});

test('recordCgmTriggers detects tube_breakout (surge & reversal), stays silent on flat oscillation, enforces 45m cooldown, and formats wake text', () => {
  const t0 = Date.UTC(2026, 11, 19, 10, 0);
  const glucoseCfg = {unit: 'mmol/L', min: 4.0, max: 12.0};
  const state = {};
  const mkEntries = vals => vals.map((mmolL, i) => ({date: t0 + i * 5 * minute, sgv: Math.round(mmolL * 18), type: 'sgv'}));

  // 1. Flat ±0.1 oscillation over 30m establishes stable flat block without waking
  const flat = mkEntries([7.1, 7.2, 7.1, 7.2, 7.1, 7.2, 7.1]);
  recordCgmTriggers(state, flat, flat.at(-1).date, glucoseCfg, {emitTubeBreakout: true});
  assert.equal(state.cgmWake.tube.confirmed.runMin >= 20, true);
  assert.equal(state.pendingCgmTriggers?.length ?? 0, 0);

  // 2. Sudden surge out of flat block (7.1 -> 7.6 -> 8.1 over 10m, ~+6.0/h) fires breakout_surge
  const surge = [
    ...flat,
    {date: t0 + 35 * minute, sgv: Math.round(7.6 * 18), type: 'sgv'},
    {date: t0 + 40 * minute, sgv: Math.round(8.1 * 18), type: 'sgv'},
  ];
  recordCgmTriggers(state, surge, surge.at(-1).date, glucoseCfg, {emitTubeBreakout: true});
  assert.equal(state.pendingCgmTriggers?.length, 1);
  const bo = state.pendingCgmTriggers[0];
  assert.equal(bo.type, 'tube_breakout');
  assert.equal(bo.kind, 'breakout_surge');
  const rendered = renderGoalWake({at: surge.at(-1).date, group: null, triggers: [bo], monitorDue: false, timeZone: 'Asia/Shanghai'});
  assert.match(rendered, /管道突变（平稳突升）/);

  // 3. Drop reversal only 20m later stays inside 45m cooldown -> suppressed
  delete state.pendingCgmTriggers;
  const earlyDrop = [
    ...surge,
    {date: t0 + 45 * minute, sgv: Math.round(7.7 * 18), type: 'sgv'},
    {date: t0 + 50 * minute, sgv: Math.round(7.2 * 18), type: 'sgv'},
    {date: t0 + 55 * minute, sgv: Math.round(6.7 * 18), type: 'sgv'},
  ];
  recordCgmTriggers(state, earlyDrop, earlyDrop.at(-1).date, glucoseCfg, {emitTubeBreakout: true});
  assert.equal(state.pendingCgmTriggers?.length ?? 0, 0);

  // 4. Fresh rising -> falling reversal after cooldown fires reversal_down
  const state2 = {};
  const rise = mkEntries([7.0, 7.3, 7.6, 7.9, 8.2, 8.5, 8.8]);
  recordCgmTriggers(state2, rise, rise.at(-1).date, glucoseCfg, {emitTubeBreakout: true});
  const revDown = [
    ...rise,
    {date: t0 + 35 * minute, sgv: Math.round(8.4 * 18), type: 'sgv'},
    {date: t0 + 40 * minute, sgv: Math.round(8.0 * 18), type: 'sgv'},
    {date: t0 + 45 * minute, sgv: Math.round(7.6 * 18), type: 'sgv'},
  ];
  recordCgmTriggers(state2, revDown, revDown.at(-1).date, glucoseCfg, {emitTubeBreakout: true});
  assert.equal(state2.pendingCgmTriggers?.length, 1);
  assert.equal(state2.pendingCgmTriggers[0].kind, 'reversal_down');
});

test('recordCgmTriggers emits hard low hypoglycemia wake with emitLowSafety even when autoCgmWake is off, while staying silent on high', () => {
  const t0 = Date.UTC(2026, 11, 19, 12, 0);
  const glucoseCfg = {unit: 'mmol/L', min: 4.0, max: 10.0};
  const mkEntries = vals => vals.map((mmolL, i) => ({date: t0 + i * 5 * minute, sgv: Math.round(mmolL * 18), type: 'sgv'}));

  const state = {};
  const normal = mkEntries([6.0, 5.9, 5.8]);
  recordCgmTriggers(state, normal, normal.at(-1).date, glucoseCfg, {emitTriggers: false, emitLowSafety: true});
  assert.equal(state.pendingCgmTriggers?.length ?? 0, 0);

  const high = [...normal, {date: t0 + 15 * minute, sgv: Math.round(13.0 * 18), type: 'sgv'}];
  recordCgmTriggers(state, high, high.at(-1).date, glucoseCfg, {emitTriggers: false, emitLowSafety: true});
  assert.equal(state.pendingCgmTriggers?.length ?? 0, 0);

  const low = [...high, {date: t0 + 20 * minute, sgv: Math.round(3.7 * 18), type: 'sgv'}];
  recordCgmTriggers(state, low, low.at(-1).date, glucoseCfg, {emitTriggers: false, emitLowSafety: true});
  assert.equal(state.pendingCgmTriggers?.length, 1);
  assert.equal(state.pendingCgmTriggers[0].type, 'glucose_out_of_range');
  assert.equal(state.pendingCgmTriggers[0].side, 'low');
});

test('createNextWake freezes local trend forecast, wakes on 2-sample forecast_deviation & glucose_threshold, and annotates timed wake residual', () => {
  const t0 = Date.UTC(2026, 11, 19, 14, 0);
  const pts = [8.0, 7.8, 7.6, 7.4, 7.2, 7.0].map((mmolL, i) => ({at: t0 - (25 - i * 5) * minute, mmolL}));
  const fc = computeTrendForecast({points: pts, endAt: t0, futureMinutes: 20});
  const group = createNextWake({
    reason: '等胰岛素继续降糖',
    conditions: [
      {type: 'time', afterMinutes: 20},
      {type: 'glucose_threshold', below: 4.5, above: 10.5},
    ],
  }, {now: t0, trendForecast: fc});

  assert.ok(group.forecast, 'frozen forecast should be attached');
  assert.equal(group.forecast.deviationMmolL, 1.0);
  assert.equal(group.forecast.maxHorizonMin, 20);
  assert.ok(Number.isFinite(group.forecast.targetBg));

  // 1st sample deviating >= 1.0 mmol/L above falling curve -> anti-glitch, does NOT wake yet
  const s1 = {lastAt: t0 + 10 * minute, valueMgdl: Math.round(7.9 * 18)};
  assert.equal(matchNextWake(group, {now: s1.lastAt, cgm: s1}), null);
  assert.equal(group.forecast.devStreak.count, 1);

  // 2nd consecutive sample still >= 1.0 mmol/L above expected -> triggers forecast_deviation
  const s2 = {lastAt: t0 + 15 * minute, valueMgdl: Math.round(8.0 * 18)};
  const devHit = matchNextWake(group, {now: s2.lastAt, cgm: s2});
  assert.ok(devHit);
  const dev = devHit.matches.find(m => m.type === 'forecast_deviation');
  assert.ok(dev);
  assert.ok(dev.residualMmolL >= 1.0);
  const devText = renderGoalWake({at: s2.lastAt, group: devHit, triggers: [], monitorDue: false, timeZone: 'Asia/Shanghai'});
  assert.match(devText, /实测偏离本轮预期曲线/);

  // Timed wake within <=20m carries expected vs actual linear residual; >20m omits long-range expectation
  const groupTime = createNextWake({reason: '20m复查', conditions: [{type: 'time', afterMinutes: 20}]}, {now: t0, trendForecast: fc});
  const tWake = t0 + 20 * minute;
  const timeHit = matchNextWake(groupTime, {now: tWake, cgm: {lastAt: tWake, valueMgdl: Math.round(6.6 * 18)}});
  assert.ok(timeHit);
  assert.ok(Number.isFinite(timeHit.matches[0].expectedMmolL));
  assert.ok(Number.isFinite(timeHit.matches[0].residualMmolL));
  const timeText = renderGoalWake({at: tWake, group: timeHit, triggers: [], monitorDue: false, timeZone: 'Asia/Shanghai'});
  assert.match(timeText, /上轮预期/);

  const groupLong = createNextWake({reason: '30m复查', conditions: [{type: 'time', afterMinutes: 30}]}, {now: t0, trendForecast: fc});
  assert.equal(groupLong.forecast.targetBg, null, 'must not extrapolate linear targetBg beyond 20m');
  const longHit = matchNextWake(groupLong, {now: t0 + 30 * minute, cgm: {lastAt: t0 + 30 * minute, valueMgdl: Math.round(6.6 * 18)}});
  assert.equal(longHit.matches[0].expectedMmolL, undefined, 'must not attach long-range >20m expectation on timed wake');

  // Absolute glucose_threshold triggers cleanly when crossed
  const thrHit = matchNextWake(group, {now: t0 + 5 * minute, cgm: {lastAt: t0 + 5 * minute, valueMgdl: Math.round(4.4 * 18)}});
  assert.ok(thrHit);
  const thr = thrHit.matches.find(m => m.type === 'glucose_threshold');
  assert.equal(thr.side, 'low');
  const thrText = renderGoalWake({at: t0 + 5 * minute, group: thrHit, triggers: [], monitorDue: false, timeZone: 'Asia/Shanghai'});
  assert.match(thrText, /跌破 ≤ 4\.5 mmol\/L/);
});

test('set_next_wake clones frozen condition objects when offlineStreak >= 2 and applies up to 120m backoff without TypeError', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'monitor-frozen-wake-'));
  const oldHome = process.env.DSH_HOME, oldConfig = process.env.SWEET_DSH_CONFIG;
  const configFile = path.join(home, 'glucose.json');
  process.env.DSH_HOME = home;
  process.env.SWEET_DSH_CONFIG = configFile;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldConfig === undefined) delete process.env.SWEET_DSH_CONFIG; else process.env.SWEET_DSH_CONFIG = oldConfig;
    await rm(home, {force: true, recursive: true});
  });
  const id = 'session-' + 'c'.repeat(32);
  await writeFile(configFile, JSON.stringify({
    workspace: home,
    sessionId: id,
    monitorIntervalMinutes: 120,
    dailyReview: '21:00',
    timeZone: 'Asia/Shanghai',
    glucose: {unit: 'mmol/L', min: 4, max: 8},
  }));
  const {mkdir} = await import('node:fs/promises');
  await mkdir(path.join(home, 'glucose'), {recursive: true});
  await writeFile(path.join(home, 'glucose', 'wake.json'), JSON.stringify({
    sessionId: id,
    bound: true,
    monitor: {intervalMinutes: 120, lastCheckedAt: null, nextAt: start, retryAt: start + 60 * minute, lastReadStatus: 'unavailable', offlineStreak: 10},
  }));
  const now = start + 60 * minute;
  t.mock.method(Date, 'now', () => now);
  const events = [];
  const agent = {
    id,
    status: 'idle',
    inbox: {nextTurn: []},
    session: {header: {cwd: home}, get seq() { return events.length; }, eventAt: i => events[i], snapshotEvents: () => events},
    followup() {},
  };
  const tools = new Map(), listeners = {};
  let dispose;
  agent.ctx = {effect(fn) { fn(); }, tools: {register(spec) { tools.set(spec.name, spec); }}};
  const deletedIds = [];
  const schedule = {
    async create() {
      return {id: 'new-1'};
    },
    async list() {
      return [
        {id: 'sched-daily', kind: 'daily', title: '血糖监测 · 每日复盘', prompt: '复盘'},
        {id: 'sched-legacy', kind: 'after', afterSeconds: 1200, title: '离线复查（20 分钟）', prompt: '血糖监测事件复查'},
      ];
    },
    async update(req) {
      return {id: req.id, updated: true, record: {id: req.id, ...req.expected}};
    },
    async delete({id: delId}) {
      deletedIds.push(delId);
      return {id: delId, deleted: true};
    },
  };
  const timers = new Set();
  await apply({
    on(event, fn) { listeners[event] = fn; },
    interval() {},
    effect(fn) { const result = fn(); if (typeof result === 'function') dispose ??= result; },
    timeout(fn, ms) { const timer = {fn, ms}; timers.add(timer); return () => timers.delete(timer); },
    logger: () => ({info() {}, warn() {}}),
    schedule,
    sessionController: {resolveAgent: async () => ({agent})},
    sessions: {flush: async () => {}},
    workspaceRegistry: {create: async () => ({path: home, attachSession: async () => {}})},
  });
  listeners['agent/created']({agent});
  try {
    const firstTimer = await until(() => timers.values().next().value);
    timers.delete(firstTimer);
    firstTimer.fn();
    await until(() => deletedIds.includes('sched-legacy'));
    assert.deepEqual(deletedIds, ['sched-legacy']);
    // Schedule guard is wired to lazy state.monitor.offlineStreak === 10
    await assert.rejects(
      () => schedule.create(id, {after_seconds: 1200, title: '离线复查', prompt: '复查'}),
      err => err.name === 'ScheduleInputError' && /set_next_wake/.test(err.message),
    );
    // DSH freezes tool arguments deeply before calling execute()
    const frozenCond = Object.freeze({type: 'time', afterMinutes: 20});
    const frozenArgs = Object.freeze({reason: '离线复查', conditions: Object.freeze([frozenCond])});
    const res = await tools.get('set_next_wake').execute(frozenArgs, {agent, signal: new AbortController().signal});
    assert.equal(res.scheduled, true);
    assert.equal(res.offlineBackoffApplied, true);
    assert.equal(res.effectiveAfterMinutes, 120);
    assert.equal(res.group.conditions[0].at, now + 120 * minute);
    // Offline monitor.retryAt advances in lockstep with set_next_wake (capped at 180m) so retryAt doesn't wake early
    const persisted = JSON.parse(await readFile(path.join(home, 'glucose', 'wake.json'), 'utf8'));
    assert.equal(persisted.monitor.retryAt, now + 120 * minute);
    await tools.get('set_next_wake').execute({reason: '离线 4 小时', conditions: [{type: 'time', afterMinutes: 240}]}, {agent, signal: new AbortController().signal});
    const persistedCap = JSON.parse(await readFile(path.join(home, 'glucose', 'wake.json'), 'utf8'));
    assert.equal(persistedCap.monitor.retryAt, now + 180 * minute);
  } finally {
    await dispose?.();
  }
});

test('out-of-range idle turn without set_next_wake auto-arms fallback wake (35m high / 15m low), while in-range or already-scheduled turns stay untouched', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'monitor-orphan-wake-'));
  const oldHome = process.env.DSH_HOME, oldConfig = process.env.SWEET_DSH_CONFIG;
  const configFile = path.join(home, 'glucose.json');
  process.env.DSH_HOME = home;
  process.env.SWEET_DSH_CONFIG = configFile;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldConfig === undefined) delete process.env.SWEET_DSH_CONFIG; else process.env.SWEET_DSH_CONFIG = oldConfig;
    await rm(home, {force: true, recursive: true});
  });
  const id = 'session-' + 'd'.repeat(32);
  const config = {workspace: home, sessionId: id, monitorIntervalMinutes: 120, glucose: {unit: 'mg/dL', min: 72, max: 144}, nightscout: {url: 'https://fixture.invalid'}};
  await writeFile(configFile, JSON.stringify(config));
  let now = start;
  let currentSgv = 153; // 8.5 mmol/L (high)
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async url => {
    const rows = new URL(url).pathname.includes('/entries') ? [{date: now, sgv: currentSgv, type: 'sgv'}] : [];
    return Response.json(rows);
  });
  const inbox = [], sent = [], events = [];
  const agent = {
    id,
    status: 'running',
    inbox: {nextTurn: inbox},
    session: {header: {cwd: home}, get seq() { return events.length; }, eventAt: i => events[i], snapshotEvents: () => events},
    followup(msg) { sent.push(msg); inbox.push(msg); },
  };
  const file = path.join(home, 'glucose', 'wake.json');
  const readState = () => readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
  const timers = new Set(), tools = new Map(), listeners = {};
  let dispose;
  agent.ctx = {effect(fn) { fn(); }, tools: {register(spec) { tools.set(spec.name, spec); }}};
  await apply({
    on(event, fn) { listeners[event] = fn; },
    interval() {},
    effect(fn) { const result = fn(); if (typeof result === 'function') dispose ??= result; },
    timeout(fn, ms) { const timer = {fn, ms}; timers.add(timer); return () => timers.delete(timer); },
    logger: () => ({info() {}, warn() {}}),
    schedule: {list: async () => []},
    sessionController: {resolveAgent: async () => ({agent})},
    sessions: {flush: async () => {}},
    workspaceRegistry: {create: async () => ({path: home, attachSession: async () => {}})},
  });
  listeners['agent/created']({agent});
  try {
    const firstTimer = await until(() => timers.values().next().value);
    timers.delete(firstTimer);
    firstTimer.fn();
    await until(() => sent.length === 1);
    inbox.length = 0;

    // 1. High BG (8.5) + forgot set_next_wake -> idle arms 35m fallback + thresholds
    await tools.get('read_goal_observation').execute({}, {agent, signal: new AbortController().signal});
    assert.equal((await readState()).nextWakeGroup, undefined);
    agent.status = 'idle';
    listeners['agent/status']({agent, status: 'idle'});
    await until(async () => Boolean((await readState()).nextWakeGroup));
    const highGroup = (await readState()).nextWakeGroup;
    assert.match(highGroup.reason, /高糖.*35 分兜底/);
    assert.equal(highGroup.conditions[0].at, now + 35 * minute);
    assert.equal(highGroup.conditions[1].type, 'glucose_threshold');
    assert.equal(highGroup.conditions[1].above, 9.7);

    // 2. If agent explicitly sets a 20m wake while high, idle does NOT overwrite it
    now += 5 * minute;
    agent.status = 'running';
    await tools.get('read_goal_observation').execute({}, {agent, signal: new AbortController().signal});
    await tools.get('set_next_wake').execute({reason: 'manual 20m', conditions: [{type: 'time', afterMinutes: 20}]}, {agent, signal: new AbortController().signal});
    agent.status = 'idle';
    listeners['agent/status']({agent, status: 'idle'});
    await delay(30);
    assert.equal((await readState()).nextWakeGroup.reason, 'manual 20m');

    // 3. In-range BG (6.5) without set_next_wake -> NO fallback armed
    now += 5 * minute;
    currentSgv = 117; // 6.5 mmol/L
    agent.status = 'running';
    await tools.get('set_next_wake').execute({cancel: true}, {agent, signal: new AbortController().signal});
    await tools.get('read_goal_observation').execute({}, {agent, signal: new AbortController().signal});
    agent.status = 'idle';
    listeners['agent/status']({agent, status: 'idle'});
    await delay(30);
    assert.equal((await readState()).nextWakeGroup, undefined);

    // 4. Low BG (3.6) without set_next_wake -> arms 15m fallback
    now += 5 * minute;
    currentSgv = 65; // 3.61 mmol/L
    agent.status = 'running';
    await tools.get('read_goal_observation').execute({}, {agent, signal: new AbortController().signal});
    agent.status = 'idle';
    listeners['agent/status']({agent, status: 'idle'});
    await until(async () => Boolean((await readState()).nextWakeGroup));
    const lowGroup = (await readState()).nextWakeGroup;
    assert.match(lowGroup.reason, /低糖.*15 分兜底/);
    assert.equal(lowGroup.conditions[0].at, now + 15 * minute);

    // 5. In-range BG (5.5) with recent pump intervention (20m ago) + forgot set_next_wake -> arms 25m safety fallback
    now += 5 * minute;
    currentSgv = 99; // 5.5 mmol/L
    events.push({type: 'tool/call', time: now - 20 * minute, data: {name: 'aaps_temp_basal_percent', arguments: '{"percent":0,"durationMinutes":45}'}});
    agent.status = 'running';
    await tools.get('set_next_wake').execute({cancel: true}, {agent, signal: new AbortController().signal});
    await tools.get('read_goal_observation').execute({}, {agent, signal: new AbortController().signal});
    agent.status = 'idle';
    listeners['agent/status']({agent, status: 'idle'});
    await until(async () => Boolean((await readState()).nextWakeGroup));
    const activeGroup = (await readState()).nextWakeGroup;
    assert.match(activeGroup.reason, /泵端干预.*25 分兜底/);
    assert.equal(activeGroup.conditions[0].at, now + 25 * minute);

    // 6. set_next_wake infers omitted conditions[].type cleanly (prevents repeated schema rejections)
    const inferred = await tools.get('set_next_wake').execute({
      reason: 'omitted type test',
      conditions: [{afterMinutes: 25, label: '复查'}, {below: 5.5, label: '跌破5.5'}],
    }, {agent, signal: new AbortController().signal});
    assert.equal(inferred.scheduled, true);
    assert.equal(inferred.group.conditions[0].type, 'time');
    assert.equal(inferred.group.conditions[1].type, 'glucose_threshold');
    assert.equal(inferred.group.conditions[1].below, 5.5);
  } finally {
    await dispose?.();
  }
});

test('native DSH hooks: tools/post-execute matches real ToolExecutionSuccess (isError:false), deduplicates per compaction window, hot-reloads on edit, contains errors, and agent/turn-stopping + readPatientInteraction parse real session.v4 schema', async t => {
  const {readPatientInteraction} = await import('../private/native-runtime/src/dsh-goal-plugin.mjs');
  const home = await mkdtemp(path.join(os.tmpdir(), 'monitor-dsh-hooks-'));
  const oldHome = process.env.DSH_HOME, oldConfig = process.env.SWEET_DSH_CONFIG;
  const configFile = path.join(home, 'glucose.json');
  process.env.DSH_HOME = home;
  process.env.SWEET_DSH_CONFIG = configFile;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldConfig === undefined) delete process.env.SWEET_DSH_CONFIG; else process.env.SWEET_DSH_CONFIG = oldConfig;
    await rm(home, {force: true, recursive: true});
  });
  const id = 'session-' + 'e'.repeat(32);
  await writeFile(configFile, JSON.stringify({workspace: home, sessionId: id, monitorIntervalMinutes: 120, glucose: {unit: 'mmol/L', min: 4, max: 8}}));
  const nowMs = Date.UTC(2026, 11, 22, 4, 20);
  // Real session.v4.jsonl shapes: user/message uses data.source.kind, tool/call uses JSON-stringified data.arguments
  const events = [
    {type: 'user/message', time: nowMs - 40 * minute, data: {source: {kind: 'user'}, content: [{type: 'text', text: '准备睡了'}]}},
    {type: 'tool/call', time: nowMs - 15 * minute, data: {name: 'send_user_alarm', arguments: JSON.stringify({category: 'hypoglycemia', severity: 'high'})}},
    {type: 'turn/start', time: nowMs - 1 * minute, data: {turn: 7}},
    {type: 'tool/call', time: nowMs - 1 * minute, data: {name: 'read_goal_observation', arguments: '{}'}},
    {type: 'assistant/message', time: nowMs - 1 * minute, data: {message: {content: [{type: 'text', text: '...'}, {type: 'tool-call', toolName: 'set_next_wake'}]}}},
  ];
  const steered = [];
  let skillBody = '# 低糖护航\n主动暂停基础率';
  let shouldThrow = false;
  const mockSkills = {
    async get(name) {
      if (shouldThrow) throw Error('skill provider transient failure');
      return name === 'hypo-protection' ? {name, provider: 'filesystem', content: skillBody} : undefined;
    },
  };
  const registeredTools = new Set();
  const agent = {
    id, status: 'running', inbox: {nextTurn: []},
    session: {header: {cwd: home}, get seq() { return events.length; }, eventAt: i => events[i], snapshotEvents: () => events},
    followup() {},
    steer(msg) { steered.push(msg); },
    ctx: {
      effect(fn) { fn(); },
      tools: {register(t) { if (t?.name) registeredTools.add(t.name); }},
      get(k) { return k === 'skills' ? mockSkills : undefined; },
    },
  };
  const listeners = {};
  let dispose;
  await apply({
    on(event, fn) { listeners[event] = fn; },
    interval() {},
    effect(fn) { const result = fn(); if (typeof result === 'function') dispose ??= result; },
    timeout() { return () => {}; },
    logger: () => ({info() {}, warn() {}}),
    schedule: {list: async () => []},
    sessionController: {resolveAgent: async () => ({agent})},
    sessions: {flush: async () => {}},
    workspaceRegistry: {create: async () => ({path: home, attachSession: async () => {}})},
  });
  listeners['agent/created']({agent});
  try {
    // 1. readPatientInteraction accurately reads real session.v4.jsonl user/message (data.source.kind) & tool/call (JSON string arguments)
    const pi = await readPatientInteraction({session: agent.session, now: nowMs});
    assert.equal(pi.lastHumanMessageAt, nowMs - 40 * minute);
    assert.equal(pi.lastEatAdviceAt, nowMs - 15 * minute);

    // 2. tools/post-execute matches real DSH ToolExecutionSuccess ({isError: false, value, content})
    const postExec = listeners['tools/post-execute'];
    assert.equal(typeof postExec, 'function');
    const obsResult = {isError: false, value: {decisionContext: {hypoProtection: {unrespondedHypoWarning: true}}}, content: [{type: 'text', text: '{}'}]};
    const d1 = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(d1.additionalContexts?.length, 1);
    assert.equal(d1.additionalContexts[0].source?.kind, 'skill-invocation');
    assert.equal(d1.additionalContexts[0].source?.name, 'hypo-protection');
    assert.match(d1.additionalContexts[0].content[0].text, /<skill_content name="hypo-protection">[\s\S]*主动暂停基础率/);

    // 3. Failed tool result ({isError: true}) is ignored cleanly
    const dErr = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, {isError: true, error: {message: 'timeout'}, content: []}, async () => ({kind: 'accept'}));
    assert.equal(dErr.additionalContexts, undefined);

    // 4. Deduplication: once injected in the same uncompacted window, identical skill is NOT duplicated on next turn
    events.push({type: 'user/message', time: nowMs, data: {source: d1.additionalContexts[0].source, content: d1.additionalContexts[0].content}});
    const dDup = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dDup.additionalContexts, undefined);

    // 5. Hot-reload: editing SKILL.md body changes rendered text -> immediately re-injects updated skill!
    skillBody = '# 低糖护航 v2\n更新后的策略';
    const dHot = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dHot.additionalContexts?.length, 1);
    assert.match(dHot.additionalContexts[0].content[0].text, /更新后的策略/);

    // 6. Compaction resets dedup window -> re-injects skill cleanly after compaction/end
    events.push({type: 'user/message', time: nowMs + 1000, data: {source: dHot.additionalContexts[0].source, content: dHot.additionalContexts[0].content}});
    events.push({type: 'compaction/end', time: nowMs + 2000, data: {compactionId: 'c1'}});
    const dPostCompact = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dPostCompact.additionalContexts?.length, 1);

    // 7. Error containment + downstream block guard + inbox.nextStep / deriveMessages tool-skill dedup
    shouldThrow = true;
    const dSafe = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dSafe.kind, 'accept');
    assert.equal(dSafe.additionalContexts, undefined);
    shouldThrow = false;
    const dBlocked = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'block', feedback: []}));
    assert.equal(dBlocked.kind, 'block');
    assert.equal(dBlocked.additionalContexts, undefined);
    // Same-step inbox.nextStep deduplicates parallel read_goal_observation calls
    agent.inbox.nextStep = [dPostCompact.additionalContexts[0]];
    const dSameStep = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dSameStep.additionalContexts, undefined);
    agent.inbox.nextStep = [];
    // Active surface deriveMessages() dedups model-called `skill` tool AND re-injects if pruned
    agent.session.deriveMessages = () => [{role: 'tool', content: dPostCompact.additionalContexts[0].content}];
    const dToolSkill = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dToolSkill.additionalContexts, undefined);
    agent.session.deriveMessages = () => [{role: 'tool', content: [{type: 'text', text: '<skill_content name="hypo-protection">\n[pruned]'}]}];
    const dPruned = await postExec({name: 'read_goal_observation', agent, signal: new AbortController().signal}, obsResult, async () => ({kind: 'accept'}));
    assert.equal(dPruned.additionalContexts?.length, 1);
    // Long-range simulate_action & manage_prediction_model tools are disabled
    assert.equal(registeredTools.has('read_goal_observation'), true);
    assert.equal(registeredTools.has('simulate_action'), false);
    assert.equal(registeredTools.has('manage_prediction_model'), false);
    delete agent.session.deriveMessages;

    // 8. agent/turn-stopping ignores placeholder "..." alongside tool-call, respects existing nextStep steer, and steers once per turn
    const stopHook = listeners['agent/turn-stopping'];
    assert.equal(typeof stopHook, 'function');
    agent.inbox.nextStep = [{role: 'user', content: [{type: 'text', text: 'already steered'}]}];
    stopHook({agent, turn: 7});
    assert.equal(steered.length, 0);
    agent.inbox.nextStep = [];
    stopHook({agent, turn: 7});
    stopHook({agent, turn: 7});
    assert.equal(steered.length, 1);
    assert.equal(steered[0].source?.kind, 'sweet-empty-reply-retry');
  } finally {
    await dispose?.();
  }
});

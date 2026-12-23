import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  acknowledgeWorkspaceAlarm,
  buildWebhookPayload,
  defaultAlarmPolicy,
  emitWorkspaceAlarm,
  evaluateDeterministicAlarms,
  listWorkspaceAlarms,
  writeAlarmPolicy,
} from '../private/native-runtime/src/goal-alarm-policy.mjs';

test('alarm policy persists, deduplicates during cooldown, sends webhook, and acknowledges', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-alarms-'));
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({url, body: JSON.parse(opts.body)});
    return {ok: true, status: 200};
  };
  try {
    const policy = await writeAlarmPolicy(dir, 'ws1', {
      lowMmolL: 4.0,
      criticalLowMmolL: 3.1,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-token',
    });
    assert.equal(policy.lowMmolL, 4.0);
    assert.equal(policy.criticalLowMmolL, 3.1);

    const t0 = 1_700_000_000_000;
    const first = await emitWorkspaceAlarm(dir, 'ws1', {
      severity: 'high', category: 'hypoglycemia',
      title: '低血糖预警 3.6 mmol/L', message: '血糖低于下限', actionRequired: '喝半杯果汁',
    }, {fetchImpl: fakeFetch, now: t0});
    assert.equal(first.delivered, true);
    assert.deepEqual(first.channels, ['web_console', 'webhook']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.msg_type, 'text');

    // Duplicate within cooldown is suppressed
    const dup = await emitWorkspaceAlarm(dir, 'ws1', {
      severity: 'high', category: 'hypoglycemia',
      title: '低血糖预警 3.5 mmol/L', message: '重复',
    }, {fetchImpl: fakeFetch, now: t0 + 60_000});
    assert.equal(dup.delivered, false);
    assert.equal(dup.suppressed, true);
    assert.equal(dup.reason, 'cooldown');
    assert.equal(calls.length, 1);

    // Active alarms lists unacknowledged alert
    let state = await listWorkspaceAlarms(dir, 'ws1', {now: t0 + 120_000});
    assert.equal(state.active.length, 1);
    assert.equal(state.active[0].id, first.alarm.id);

    // Acknowledge clears active alarm
    await acknowledgeWorkspaceAlarm(dir, 'ws1', first.alarm.id, '患者B', t0 + 180_000);
    state = await listWorkspaceAlarms(dir, 'ws1', {now: t0 + 200_000});
    assert.equal(state.active.length, 0);
    assert.equal(state.recent[0].ackBy, '患者B');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('evaluateDeterministicAlarms triggers on critical hypo, sustained high, and expired command', () => {
  const policy = defaultAlarmPolicy();
  const crit = evaluateDeterministicAlarms({policy, sample: {status: 'fresh', mmolL: 2.8}});
  assert.equal(crit.length, 1);
  assert.equal(crit[0].severity, 'critical');

  const high = evaluateDeterministicAlarms({
    policy,
    sample: {status: 'fresh', mmolL: 14.5},
    excursion: {side: 'above', observedMinutes: 75},
  });
  assert.equal(high.length, 1);
  assert.equal(high[0].category, 'hyperglycemia');

  const expired = evaluateDeterministicAlarms({
    policy,
    failedCommand: {operationId: 'cmd_abc', status: 'failed', code: 'expired_before_device_pickup'},
  });
  assert.equal(expired.length, 1);
  assert.equal(expired[0].category, 'command_failed');

  assert.equal(buildWebhookPayload(crit[0], 'auto', 'https://api.day.app/key').level, 'timeSensitive');
  assert.equal(buildWebhookPayload(high[0], 'auto', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send').msgtype, 'text');
});

test('emitWorkspaceAlarm suppresses false normal-BG alarms and enforces anti-fatigue cooldown on unacked episodes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-alarms-guard-'));
  try {
    const t0 = 1_700_000_000_000;
    // False hypoglycemia alarm at normal BG 6.8 is suppressed
    const falseHypo = await emitWorkspaceAlarm(dir, 'ws2', {
      severity: 'notice', category: 'hypoglycemia',
      title: '血糖 6.8 下滑', message: '短暂下探',
    }, {now: t0, context: {sampleFresh: true, currentBgMmolL: 6.8}});
    assert.equal(falseHypo.delivered, false);
    assert.equal(falseHypo.reason, 'clinical_threshold_not_met');

    // False infusion_check alarm at normal BG 7.6 is suppressed
    const falseInf = await emitWorkspaceAlarm(dir, 'ws2', {
      severity: 'high', category: 'infusion_check',
      title: '贴片超期 血糖 7.6', message: '观察中',
    }, {now: t0 + 1000, context: {sampleFresh: true, currentBgMmolL: 7.6}});
    assert.equal(falseInf.delivered, false);
    assert.equal(falseInf.reason, 'clinical_threshold_not_met');

    // Hyperglycemia at 12.4 caps critical -> high, and suppresses unacked repeat at +50m (<90m)
    const high1 = await emitWorkspaceAlarm(dir, 'ws2', {
      severity: 'critical', category: 'hyperglycemia',
      title: '血糖 12.4 上行', message: '请手动补针',
    }, {now: t0 + 2000, context: {sampleFresh: true, currentBgMmolL: 12.4}});
    assert.equal(high1.delivered, true);
    assert.equal(high1.alarm.severity, 'high');

    const highRepeat = await emitWorkspaceAlarm(dir, 'ws2', {
      severity: 'critical', category: 'hyperglycemia',
      title: '血糖 13.5 仍高', message: '重复提醒',
    }, {now: t0 + 2000 + 50 * 60_000, context: {sampleFresh: true, currentBgMmolL: 13.5}});
    assert.equal(highRepeat.delivered, false);
    assert.equal(highRepeat.reason, 'cooldown');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {buildDecisionContext} from '../private/native-runtime/src/goal-decision-context.mjs';
import {
  checkAutonomousBolusBudget,
  evaluateAutonomousBolusBudget,
} from '../private/native-runtime/src/goal-workspace-coordination.mjs';
import {validatePersonaEdit} from './code-edits.mjs';
import {parseDocument} from '../harness/node_modules/yaml/dist/index.js';

const now = Date.parse('2026-12-13T03:13:00Z');
const min = 60_000;

test('buildDecisionContext flags correction_bolus_preferred on sustained 10.4 high plateau with low IOB', () => {
  const ctx = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mg/dL', min: 72, max: 144},
      currentExcursion: {side: 'above', observedMinutes: 115},
      samples: [
        {at: now - 30 * min, mmolL: 10.7},
        {at: now - 20 * min, mmolL: 10.6},
        {at: now - 10 * min, mmolL: 10.5},
        {at: now - 2 * min, mmolL: 10.4},
      ],
    },
    deviceStatus: {
      data: {
        iob: 0.2,
        loop_mode: 'disabled',
        currentBasalUph: 0,
        safety_limits: {max_single_bolus: 3.0, max_iob_for_bolus: 5.0},
      },
    },
    profile: {
      units: 'mmol/L',
      values: {
        sens: {value: 1.2},
        target_low: {value: 5.5},
        target_high: {value: 5.5},
        basal: {value: 0.7},
      },
    },
    recentDeviceCommands: {commands: []},
  }, now);

  assert.equal(ctx.highPlateau, true);
  assert.equal(ctx.isMeaningfulDrop, false);
  assert.equal(ctx.loopDisabled, true);
  assert.equal(ctx.correctionBolusIndicated, true);
  assert.ok(ctx.clampedCorrectionU >= 2.0 && ctx.clampedCorrectionU <= 3.0);
  assert.equal(ctx.suggestedActionBias, 'correction_bolus_preferred');
});

test('buildDecisionContext observes when blood glucose is genuinely dropping rapidly', () => {
  const ctx = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      currentExcursion: {side: 'above', observedMinutes: 40},
      samples: [
        {at: now - 30 * min, mmolL: 12.2},
        {at: now - 15 * min, mmolL: 11.4},
        {at: now - 2 * min, mmolL: 10.6},
      ],
    },
    deviceStatus: {data: {iob: 2.5, loop_mode: 'closed'}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.0}, target_low: {value: 5.5}, target_high: {value: 6.5}, basal: {value: 1.0}}},
  }, now);

  assert.equal(ctx.isMeaningfulDrop, true);
  assert.equal(ctx.highPlateau, false);
  assert.equal(ctx.correctionBolusIndicated, false);
  assert.equal(ctx.suggestedActionBias, 'observe');
});

test('buildDecisionContext detects urgent_hypo_alarm and repeated expired commands', () => {
  const hypo = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      samples: [{at: now - 20 * min, mmolL: 4.8}, {at: now - 2 * min, mmolL: 3.6}],
    },
    deviceStatus: {data: {iob: 1.5}},
  }, now);
  assert.equal(hypo.suggestedActionBias, 'urgent_hypo_alarm');

  const expired = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      samples: [{at: now - 20 * min, mmolL: 11.0}, {at: now - 2 * min, mmolL: 11.5}],
    },
    deviceStatus: {data: {iob: 0.5}},
    recentDeviceCommands: {commands: [
      {operationId: 'cmd_1', status: 'failed', code: 'expired_before_device_pickup'},
      {operationId: 'cmd_2', status: 'failed', code: 'expired_before_device_pickup'},
    ]},
  }, now);
  assert.equal(expired.recentExpiredCommands, 2);
  assert.equal(expired.suggestedActionBias, 'check_connection_and_alarm');
});

test('dropAssessment denoises CGM jitter and gates carb advice strictly', () => {
  // LiXin 16:50 case: BG 10.3 flat/slight jitter -> NO drop, NO carb advice!
  const flatHigh = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0},
      samples: [
        {at: now - 30 * min, mmolL: 10.1},
        {at: now - 25 * min, mmolL: 10.4},
        {at: now - 20 * min, mmolL: 10.2},
        {at: now - 15 * min, mmolL: 10.3},
        {at: now - 10 * min, mmolL: 10.2},
        {at: now - 5 * min, mmolL: 10.3},
      ],
    },
    deviceStatus: {data: {iob: 3.6}},
  }, now);
  assert.equal(flatHigh.dropAssessment.withinNoiseFloor, true);
  assert.equal(flatHigh.dropAssessment.dropSeverity, 'none');
  assert.equal(flatHigh.dropAssessment.hypoRiskLevel, 'none');
  assert.equal(flatHigh.dropAssessment.shouldRecommendEatingCarbs, false);
  assert.equal(flatHigh.dropAssessment.projected15MinMmolL, 10.3);
  assert.equal(flatHigh.dropAssessment.projected30MinMmolL, undefined);
  assert.equal(flatHigh.dropAssessment.projected60MinMmolL, undefined);
  assert.equal(flatHigh.dropAssessment.minutesToLow39, undefined);
  assert.equal(flatHigh.gaussianForecast, undefined);
  assert.equal(flatHigh.currentForecast, undefined);
  assert.equal(flatHigh.forecastCalibration, undefined);
  assert.equal(flatHigh.wakeLearning, undefined);

  // BG 9.3 gentle drift -> still NO carb advice!
  const mildHigh = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0},
      samples: [
        {at: now - 30 * min, mmolL: 9.8},
        {at: now - 20 * min, mmolL: 9.6},
        {at: now - 10 * min, mmolL: 9.4},
        {at: now - 2 * min, mmolL: 9.3},
      ],
    },
    deviceStatus: {data: {iob: 3.0}},
  }, now);
  assert.equal(mildHigh.dropAssessment.shouldRecommendEatingCarbs, false);
  assert.equal(mildHigh.dropAssessment.hypoRiskLevel, 'none');

  // BG 5.1 moderate drop -> prepare (device protection), not eating yet
  const prepareLow = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 8.0},
      samples: [
        {at: now - 30 * min, mmolL: 6.3},
        {at: now - 20 * min, mmolL: 5.9},
        {at: now - 10 * min, mmolL: 5.5},
        {at: now - 2 * min, mmolL: 5.1},
      ],
    },
    deviceStatus: {data: {iob: 2.0}},
  }, now);
  assert.equal(prepareLow.dropAssessment.dropSeverity, 'moderate');
  assert.equal(prepareLow.dropAssessment.hypoRiskLevel, 'prepare');
  assert.equal(prepareLow.dropAssessment.shouldRecommendEatingCarbs, false);

  // BG 4.4 rapid drop -> act_now (eat carbs + alarm!)
  const rapidLow = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 8.0},
      samples: [
        {at: now - 30 * min, mmolL: 6.6},
        {at: now - 20 * min, mmolL: 5.9},
        {at: now - 10 * min, mmolL: 5.1},
        {at: now - 2 * min, mmolL: 4.4},
      ],
    },
    deviceStatus: {data: {iob: 2.0}},
  }, now);
  assert.equal(rapidLow.dropAssessment.dropSeverity, 'rapid');
  assert.equal(rapidLow.dropAssessment.hypoRiskLevel, 'act_now');
  assert.equal(rapidLow.dropAssessment.shouldRecommendEatingCarbs, true);
  assert.equal(rapidLow.suggestedActionBias, 'urgent_hypo_alarm');
});

test('updated dsh-native.cordis.yml parses cleanly and passes validatePersonaEdit', async () => {
  const current = await readFile(new URL('../private/native-runtime/profiles/dsh-native.cordis.yml', import.meta.url), 'utf8');
  const synced = await readFile(new URL('../private/native-dsh-20261202-w1dcifcd/harness/profiles/dsh-native.cordis.yml', import.meta.url), 'utf8');
  validatePersonaEdit(synced, current);
  const doc = parseDocument(current);
  assert.equal(doc.errors.length, 0);
  const text = doc.contents.items.find(p => p.get('id') === 'preset-standard')
    .getIn(['config', 'plugins'], true).items.find(p => p.get('id') === 'persona').getIn(['config', 'prefix']);
  assert.ok(text.includes('send_user_alarm'));
  assert.ok(text.includes('decisionContext'));
  assert.ok(text.includes('服从患者明确指令'));
  assert.ok(text.includes('后台兜底'));
  assert.ok(text.includes('deviceBehavior'));
  assert.ok(text.includes('dropAssessment'));
  assert.ok(text.includes('8.0'));
  assert.ok(text.includes('夜间或无人值守'));
  assert.ok(text.includes('不重复建议'));
  assert.ok(text.includes('方糖'));
  assert.ok(text.includes('血糖与泵数据'));
  assert.ok(text.length < 3200, `Prompt should stay concise, got ${text.length} chars`);
});

test('buildDecisionContext acts proactively at 8.0-8.4 mmol/L plateau aligned to 5-6 target', () => {
  const ctx = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      samples: [
        {at: now - 30 * min, mmolL: 8.1},
        {at: now - 20 * min, mmolL: 8.2},
        {at: now - 10 * min, mmolL: 8.3},
        {at: now - 2 * min, mmolL: 8.4},
      ],
    },
    deviceStatus: {
      data: {
        iob: 0.3,
        loop_mode: 'open',
        currentBasalUph: 0.5,
        safety_limits: {max_single_bolus: 2.0},
      },
    },
    profile: {
      units: 'mmol/L',
      values: {
        sens: {value: 2.0},
        target_low: {value: 5.0},
        target_high: {value: 6.0},
        basal: {value: 0.8},
      },
    },
    recentDeviceCommands: {commands: []},
  }, now);

  assert.equal(ctx.highActionThresholdMmolL, 8);
  assert.equal(ctx.highPlateau, true);
  assert.equal(ctx.loopUnderDelivering, true);
  assert.equal(ctx.correctionBolusIndicated, true);
  assert.equal(ctx.suggestedActionBias, 'correction_bolus_preferred');
});

test('absorptionGuard prevents 15-min post-meal & pre-peak stacking and suppresses false weak-insulin alarms', () => {
  // Replay of patient_b 19:01 incident: dinner 45m ago (60g carbs) + 6.0U meal bolus + 0.4U 15m ago; BG rising 7.6->9.0
  const forecastHistory = [{
    at: now - 30 * min,
    bgMmolL: 7.6,
    predicted15mMmolL: 6.8,
    predicted30mMmolL: 6.0,
    predicted45mMmolL: 5.5,
    predicted60mMmolL: 5.2,
    source: 'trend_iob_model',
  }];
  const ctx = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      samples: [
        {at: now - 30 * min, mmolL: 7.6},
        {at: now - 15 * min, mmolL: 8.3},
        {at: now - 2 * min, mmolL: 9.0},
      ],
    },
    _simulationContext: {
      carbs: [{at: now - 45 * min, carbsG: 60, food: '晚餐'}],
      insulin: [{at: now - 45 * min, insulinU: 6.0}, {at: now - 15 * min, insulinU: 0.4}],
    },
    deviceStatus: {data: {iob: 5.8, cob: 38, loop_mode: 'open'}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.5}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
  }, now, null, forecastHistory);

  assert.equal(ctx.absorptionGuard.mealAbsorbing, true);
  assert.equal(ctx.absorptionGuard.insulinPrePeak, true);
  assert.equal(ctx.absorptionGuard.shouldWait, true);
  assert.ok(ctx.absorptionGuard.recommendedWaitMinutes >= 5);
  assert.equal(ctx.forecastCalibration, undefined);
  assert.equal(ctx.correctionBolusIndicated, false);
  assert.equal(ctx.suggestedActionBias, 'wait_for_absorption');

  // Emergency override at BG >= 13.5 rising: allows cautious intervention even within 20-min post-bolus guard
  const emerg = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      samples: [
        {at: now - 30 * min, mmolL: 12.2},
        {at: now - 15 * min, mmolL: 13.5},
        {at: now - 2 * min, mmolL: 14.6},
      ],
    },
    _simulationContext: {
      carbs: [{at: now - 50 * min, carbsG: 50}],
      insulin: [{at: now - 10 * min, insulinU: 1.0}],
    },
    deviceStatus: {data: {iob: 1.0, loop_mode: 'open'}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.0}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
  }, now);
  assert.equal(emerg.absorptionGuard.active, true);
  assert.equal(emerg.absorptionGuard.emergencyOverride, true);
  assert.equal(emerg.absorptionGuard.shouldWait, false);

  // Counterfactual replay check: 140m post-meal BG 10.3 rising with active COB & profile CR
  // is NO LONGER blocked by stale mealAbsorbing lock and computes clean static clampedCorrectionU (no 60m forecast needed!)
  const replayHigh = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0},
      samples: [
        {at: now - 30 * min, mmolL: 9.1},
        {at: now - 15 * min, mmolL: 9.7},
        {at: now - 2 * min, mmolL: 10.3},
      ],
      latest: {at: now - 2 * min, mmolL: 10.3},
    },
    _simulationContext: {
      carbs: [{at: now - 140 * min, carbsG: 62, absorptionType: 'high_fat'}],
      insulin: [{at: now - 140 * min, insulinU: 2.5}],
    },
    deviceStatus: {data: {iob: 4.4, cob: 35, loop_mode: 'open'}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.38}, carbratio: {value: 10}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
  }, now);
  assert.equal(replayHigh.absorptionGuard.shouldWait, false);
  assert.equal(replayHigh.correctionBolusIndicated, true);
  assert.equal(replayHigh.gaussianForecast, undefined);
  assert.ok(replayHigh.clampedCorrectionU >= 1.0 && replayHigh.clampedCorrectionU <= 2.0, `expected 1.0-2.0U capped at high-IOB step cap, got ${replayHigh.clampedCorrectionU}`);
  assert.equal(replayHigh.suggestedActionBias, 'correction_bolus_preferred');
});

test('autonomous bolus 1-hour hard cap limits BG change to <= 5.0 mmol/L while never blocking patient overrides', () => {
  // ISF = 2.5 mmol/L/U => 5.0 / 2.5 = 2.00 U/h max autonomous budget
  const recent = [
    {at: now - 40 * min, tool: 'aaps_bolus', source: 'agent', status: 'succeeded', parameters: {insulinU: 0.85}},
    {at: now - 20 * min, tool: 'aaps_bolus', source: 'agent', status: 'pending', operationId: 'cmd_ok', parameters: {insulinU: 0.85}},
    // Expired/failed & patientOverride boluses must NOT consume autonomous budget
    {at: now - 30 * min, tool: 'aaps_bolus', source: 'agent', status: 'failed', parameters: {insulinU: 2.0}},
    {at: now - 25 * min, tool: 'aaps_bolus', source: 'agent', status: 'pending', operationId: 'cmd_exp', parameters: {insulinU: 2.0}},
    {at: now - 10 * min, tool: 'aaps_bolus', source: 'agent', status: 'succeeded', patientOverride: true, parameters: {insulinU: 4.0}},
    // Bolus > 60 min ago rolled off the window
    {at: now - 70 * min, tool: 'aaps_bolus', source: 'agent', status: 'succeeded', parameters: {insulinU: 1.5}},
  ];

  const budget = evaluateAutonomousBolusBudget({
    recentActions: recent,
    isfMmolPerU: 2.5,
    bolusStepU: 0.05,
    now,
    expiredOperationIds: ['cmd_exp'],
  });
  assert.equal(budget.maxUnitsPerHour, 2.0);
  assert.equal(budget.usedLast60mU, 1.7);
  assert.equal(budget.usedLast60mMmolL, 4.25);
  assert.equal(budget.remainingUnits, 0.3);
  assert.equal(budget.remainingBgDropMmolL, 0.75);

  // 0.30U fits within 5.0 mmol/L -> allowed
  assert.equal(checkAutonomousBolusBudget({
    recentActions: recent, tool: 'aaps_bolus', requestedInsulinU: 0.30, isfMmolPerU: 2.5, now, expiredOperationIds: ['cmd_exp'],
  }), null);

  // 0.75U would reach 4.25 + 1.875 = 6.125 > 5.0 mmol/L -> HARD BLOCKED
  const blocked = checkAutonomousBolusBudget({
    recentActions: recent, tool: 'aaps_bolus', requestedInsulinU: 0.75, isfMmolPerU: 2.5, now, expiredOperationIds: ['cmd_exp'],
  });
  assert.ok(blocked);
  assert.equal(blocked.status, 'blocked_by_auto_bolus_cap');
  assert.equal(blocked.remainingUnits, 0.3);
  assert.equal(blocked.oldestExpiresInMinutes, 20);

  // Explicit patient instruction (`patientOverride: true` or `manual: true`) NEVER blocked!
  assert.equal(checkAutonomousBolusBudget({
    recentActions: recent, tool: 'aaps_bolus', requestedInsulinU: 3.0, isfMmolPerU: 2.5, now, patientOverride: true,
  }), null);
  assert.equal(checkAutonomousBolusBudget({
    recentActions: recent, tool: 'aaps_bolus', requestedInsulinU: 3.0, isfMmolPerU: 2.5, now, manual: true,
  }), null);
});

test('failed relay receipts excluded from budget/absorptionGuard and patchLifecycle tracks 84h expiry', async () => {
  const now = Date.UTC(2026, 11, 17, 4, 20, 0);

  // 1. Failed relay commands in recentDeviceCommands.items must be excluded from BOTH absorptionGuard & 1h bolus budget,
  //    and trigger pump_execution_failing_alarm when >= 2 pump rejections occur!
  const samples = [
    {at: now - 30 * 60_000, mmolL: 9.2},
    {at: now - 20 * 60_000, mmolL: 9.6},
    {at: now - 10 * 60_000, mmolL: 10.1},
    {at: now - 2 * 60_000, mmolL: 10.5},
  ];
  const ctx = buildDecisionContext({
    glucoseHistory: {
      latest: samples.at(-1),
      samples,
      monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0},
      currentExcursion: {side: 'above', observedMinutes: 60},
    },
    deviceStatus: {status: 'succeeded', data: {iob: 0.22, loopMode: 'disabled', currentBasalUph: 0.45}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.0}, basal: {value: 0.45}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
    recentDeviceCommands: {
      status: 'available',
      items: [
        {operationId: 'cmd_fail_2', at: now - 15 * 60_000, command: 'BOLUS', status: 'failed', failureDetail: '大剂量执行失败'},
        {operationId: 'cmd_fail_1', at: now - 45 * 60_000, command: 'BOLUS', status: 'failed', failureDetail: '大剂量执行失败'},
      ],
    },
  }, now, null, [], null, null, [
    {at: now - 15 * 60_000, tool: 'aaps_bolus', status: 'pending', operationId: 'cmd_fail_2', parameters: {insulinU: 1.5}},
    {at: now - 45 * 60_000, tool: 'aaps_bolus', status: 'pending', operationId: 'cmd_fail_1', parameters: {insulinU: 1.5}},
  ]);

  assert.equal(ctx.recentPumpRejectedCommands, 2);
  assert.equal(ctx.autonomousBolusBudget.usedLast60mU, 0, 'failed boluses must NOT consume 1h autonomous bolus budget');
  assert.equal(ctx.absorptionGuard.shouldWait, false, 'failed boluses must NOT trigger pre-peak absorption wait');
  assert.equal(ctx.suggestedActionBias, 'advisory_reminder_only');
  assert.equal(ctx.correctionBolusIndicated, false, 'must suppress correction bolus when pump is unavailable');
  assert.equal(ctx.pumpAvailability.available, false);
  assert.equal(ctx.pumpAvailability.mode, 'advisory_only');
  assert.ok(ctx.pumpDeliveryAlert && ctx.pumpDeliveryAlert.includes('纯提醒模式'));

  // 3. Hard write-gate blocks autonomous pump delivery writes while allowing carb logging, manual & patientOverride,
  //    and auto-recovers once a site_change is recorded or a newer pump command succeeds
  const {
    syncAndResolvePatchLifecycle,
    evaluatePumpAvailability,
    checkPumpAvailabilityGate,
  } = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');

  const blockedBolus = checkPumpAvailabilityGate({tool: 'aaps_bolus', pumpAvailability: ctx.pumpAvailability});
  assert.equal(blockedBolus?.blocked, true);
  assert.equal(blockedBolus?.status, 'blocked_by_pump_unavailable');
  assert.equal(checkPumpAvailabilityGate({tool: 'aaps_temp_basal_percent', pumpAvailability: ctx.pumpAvailability})?.blocked, true);
  assert.equal(checkPumpAvailabilityGate({tool: 'aaps_record_carbs', pumpAvailability: ctx.pumpAvailability}), null, 'carb logging still allowed');
  assert.equal(checkPumpAvailabilityGate({tool: 'aaps_bolus', pumpAvailability: ctx.pumpAvailability, patientOverride: true}), null, 'patient override passes through');
  assert.equal(checkPumpAvailabilityGate({tool: 'aaps_bolus', pumpAvailability: ctx.pumpAvailability, manual: true}), null, 'manual click passes through');

  // Auto-recovery on newer succeeded command
  const recoveredBySuccess = evaluatePumpAvailability({
    pumpStatus: {data: {offline: false, pump_connected: true}},
    recentCommands: [
      {operationId: 'cmd_ok', at: now - 5 * 60_000, command: 'BOLUS', status: 'succeeded'},
      {operationId: 'cmd_fail_2', at: now - 15 * 60_000, command: 'BOLUS', status: 'failed'},
      {operationId: 'cmd_fail_1', at: now - 45 * 60_000, command: 'BOLUS', status: 'failed'},
    ],
    now,
  });
  assert.equal(recoveredBySuccess.available, true);
  assert.equal(recoveredBySuccess.mode, 'normal');

  // Auto-recovery on newer patient site_change
  const recoveredBySite = evaluatePumpAvailability({
    pumpStatus: {data: {offline: false, pump_connected: true}},
    recentCommands: [
      {operationId: 'cmd_fail_2', at: now - 35 * 60_000, command: 'BOLUS', status: 'failed'},
      {operationId: 'cmd_fail_1', at: now - 55 * 60_000, command: 'BOLUS', status: 'failed'},
    ],
    patchLifecycle: {status: 'ok', source: 'patient_recorded', installedAt: new Date(now - 10 * 60_000).toISOString()},
    now,
  });
  assert.equal(recoveredBySite.available, true);
  assert.equal(recoveredBySite.mode, 'normal');

  // Offline / disconnected / expired patch each trip advisory_only
  assert.equal(evaluatePumpAvailability({pumpStatus: {data: {offline: true}}, now}).available, false);
  assert.equal(evaluatePumpAvailability({pumpStatus: {data: {pump_connected: false}}, now}).available, false);
  assert.equal(evaluatePumpAvailability({patchLifecycle: {status: 'expired', remainingHours: -2.5}, now}).available, false);

  // 4. Patch lifecycle tracks EOPatch 84h expiry and auto-resets on new pumpSerial or site_change event
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const path = await import('node:path');
  const tmp = await mkdtemp(path.join(tmpdir(), 'sweet-patch-'));
  try {
    const expired = await syncAndResolvePatchLifecycle({
      baseDir: tmp,
      workspaceId: 'ws1',
      pumpIdentity: {pumpType: 'EOFLOW_EOPATCH2', pumpSerial: 'S2P1', firstAt: now - 85 * 3_600_000},
      now,
    });
    assert.equal(expired.lifetimeHours, 84);
    assert.equal(expired.status, 'expired');
    assert.ok(expired.remainingHours < 0);

    const fresh = await syncAndResolvePatchLifecycle({
      baseDir: tmp,
      workspaceId: 'ws1',
      pumpIdentity: {pumpType: 'EOFLOW_EOPATCH2', pumpSerial: 'S2P1', firstAt: now - 85 * 3_600_000},
      customEvents: [{kind: 'site_change', at: now - 2 * 3_600_000, lifetimeHours: 84}],
      now,
    });
    assert.equal(fresh.status, 'ok');
    assert.equal(fresh.source, 'patient_recorded');
    assert.equal(fresh.remainingHours, 82);
  } finally {
    await rm(tmp, {recursive: true, force: true});
  }
});

test('reconcileTimedOutCommands upgrades Nightscout-confirmed 180s bolus timeouts and avoids false pump circuit breaker', async () => {
  const {recentDeviceCommands, reconcileTimedOutCommands} = await import('../private/native-runtime/src/device-review-evidence.mjs');
  const {evaluatePumpAvailability} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const now = Date.parse('2026-12-17T10:40:00Z');
  const created1 = Date.parse('2026-12-17T10:33:00Z');
  const failed1 = Date.parse('2026-12-17T10:36:15Z');
  const created2 = Date.parse('2026-12-17T10:36:30Z');
  const failed2 = Date.parse('2026-12-17T10:39:40Z');

  const envelope = {
    status: 'ok',
    data: {
      device_id: 'demo-device-a',
      logs: [
        {command_id: 'cmd_b1', action: 'created', detail: 'AI 创建命令 BOLUS 4.3 (confidence=1.0)', timestamp: new Date(created1).toISOString()},
        {command_id: 'cmd_b1', action: 'failed', detail: '大剂量执行超时（180秒内泵回调未返回）', timestamp: new Date(failed1).toISOString()},
        {command_id: 'cmd_b2', action: 'created', detail: 'AI 创建命令 BOLUS 5.0 (confidence=1.0)', timestamp: new Date(created2).toISOString()},
        {command_id: 'cmd_b2', action: 'failed', detail: '大剂量执行超时（180秒内泵回调未返回）', timestamp: new Date(failed2).toISOString()},
      ],
    },
  };
  const raw = recentDeviceCommands(envelope, 'demo-device-a', now - 3600_000, now, 120);
  const reconciled = reconcileTimedOutCommands(raw, [
    {at: created1 + 210_000, insulinU: 4.3, actor: 'unknown'},
  ]);

  assert.equal(reconciled.reconciledTimeoutCount, 1);
  const b1 = reconciled.items.find(x => x.operationId === 'cmd_b1');
  const b2 = reconciled.items.find(x => x.operationId === 'cmd_b2');
  assert.equal(b1.status, 'succeeded');
  assert.equal(b1.reconciledViaNightscout, true);
  assert.equal(b1.deliveredU, 4.3);
  assert.equal(b2.status, 'failed');
  assert.equal(b2.timeoutUnverified, true);

  // Neither reconciled timeout nor single timeoutUnverified should trip pump availability breaker
  const avail = evaluatePumpAvailability({
    pumpStatus: {data: {offline: false, pump_connected: true}},
    recentCommands: reconciled.items,
    now,
  });
  assert.equal(avail.available, true);
  assert.equal(avail.mode, 'normal');
});

test('checkBolusInfusionBusyGate blocks same-turn temp basal / extended bolus right after bolus', async () => {
  const {checkBolusInfusionBusyGate, estimateBolusInfusionSeconds} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const now = Date.parse('2026-12-17T10:33:40Z');
  const bolusAt = now - 6_000; // 6 seconds earlier

  assert.equal(estimateBolusInfusionSeconds(4.3), 262);

  // Blocks temp basal 6s after 4.3U bolus
  const blockedBasal = checkBolusInfusionBusyGate({
    recentActions: [{at: bolusAt, tool: 'aaps_bolus', status: 'pending', parameters: {insulinU: 4.3}, operationId: 'cmd_43'}],
    tool: 'aaps_temp_basal_absolute',
    now,
  });
  assert.equal(blockedBasal?.status, 'blocked_by_bolus_infusion_busy');
  assert.equal(blockedBasal?.activeBolusU, 4.3);

  // Blocks extended bolus 6s after 4.3U bolus via lastSubmittedBolus
  const blockedExt = checkBolusInfusionBusyGate({
    lastSubmittedBolus: {at: bolusAt, insulinU: 4.3, operationId: 'cmd_43'},
    tool: 'aaps_extended_bolus',
    now,
  });
  assert.equal(blockedExt?.status, 'blocked_by_bolus_infusion_busy');

  // Allows carbs and manual console override
  assert.equal(checkBolusInfusionBusyGate({
    lastSubmittedBolus: {at: bolusAt, insulinU: 4.3},
    tool: 'aaps_record_carbs',
    now,
  }), null);
  assert.equal(checkBolusInfusionBusyGate({
    lastSubmittedBolus: {at: bolusAt, insulinU: 4.3},
    tool: 'aaps_temp_basal_absolute',
    now,
    manual: true,
  }), null);

  // Allows temp basal once infusion window (> 262s) completes
  assert.equal(checkBolusInfusionBusyGate({
    lastSubmittedBolus: {at: bolusAt, insulinU: 4.3},
    tool: 'aaps_temp_basal_absolute',
    now: bolusAt + 270_000,
  }), null);
});

test('buildMealBolusReference groups 7-day meal boluses by period, merges split boluses, and computes 2h outcomes', async () => {
  const {buildMealBolusReference} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  // 2026-12-17 18:30 Asia/Shanghai = 2026-12-17T10:30:00Z
  const now = Date.parse('2026-12-17T10:30:00Z');
  const d1 = Date.parse('2026-12-15T10:40:00Z'); // 18:40 dinner (split 7.0 + 3.0 = 10.0U)
  const d2 = Date.parse('2026-12-16T10:15:00Z'); // 18:15 dinner (6.6U)
  const lunch1 = Date.parse('2026-12-16T04:20:00Z'); // 12:20 lunch (6.0U)

  const boluses = [
    {at: d1, insulinU: 7.0, actor: 'unknown'},
    {at: d1 + 20 * 60_000, insulinU: 3.0, actor: 'unknown'},
    {at: d1 + 50 * 60_000, insulinU: 0.25, actor: 'loop', type: 'SMB'}, // filtered SMB
    {at: d2, insulinU: 6.6, actor: 'unknown'},
    {at: lunch1, insulinU: 6.0, actor: 'unknown'},
  ];
  const points = [
    {at: d2 - 5 * 60_000, mmolL: 6.4},
    {at: d2 + 60 * 60_000, mmolL: 9.8},
    {at: d2 + 90 * 60_000, mmolL: 10.5},
    {at: d2 + 120 * 60_000, mmolL: 8.2},
  ];
  const meals = [
    {at: d2 - 2 * 60_000, carbsG: 80, food: '红烧牛肉面'},
  ];

  const ref = buildMealBolusReference({boluses, points, meals, now, timeZone: 'Asia/Shanghai'});
  assert.equal(ref.currentPeriod, 'dinner');
  assert.equal(ref.totalMealClusters, 3);
  assert.equal(ref.currentPeriodSummary.count, 2);
  assert.equal(ref.currentPeriodSummary.medianTotalU, 8.3);
  assert.equal(ref.currentPeriodSummary.minTotalU, 6.6);
  assert.equal(ref.currentPeriodSummary.maxTotalU, 10);

  const latestDinner = ref.currentPeriodSummary.recentMeals[0];
  assert.equal(latestDinner.totalU, 6.6);
  assert.equal(latestDinner.carbsG, 80);
  assert.equal(latestDinner.food, '红烧牛肉面');
  assert.equal(latestDinner.preBgMmolL, 6.4);
  assert.equal(latestDinner.peak2hMmolL, 10.5);
  assert.equal(latestDinner.bg2hMmolL, 8.2);

  const splitDinner = ref.currentPeriodSummary.recentMeals[1];
  assert.equal(splitDinner.totalU, 10);
  assert.deepEqual(splitDinner.splitDosesU, [7, 3]);
});

test('autonomous 5 mmol/L/h bolus cap exempts meal boluses and labels appliesTo=autonomous_correction_only', async () => {
  const {evaluateAutonomousBolusBudget, checkAutonomousBolusBudget} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const now = Date.parse('2026-12-17T10:33:00Z');
  const budget = evaluateAutonomousBolusBudget({
    recentActions: [
      {at: now - 10 * 60_000, tool: 'aaps_bolus', status: 'succeeded', parameters: {insulinU: 8.0}, mealBolus: true},
    ],
    isfMmolPerU: 1.15,
    now,
  });
  assert.equal(budget.appliesTo, 'autonomous_correction_only');
  assert.equal(budget.usedLast60mU, 0);

  // Meal bolus of 8.0U (9.2 mmol/L drop) is NOT blocked by autonomous 5 mmol/L/h cap
  const mealCheck = checkAutonomousBolusBudget({
    recentActions: [],
    tool: 'aaps_bolus',
    requestedInsulinU: 8.0,
    isfMmolPerU: 1.15,
    now,
    isMealBolus: true,
  });
  assert.equal(mealCheck, null);

  // Autonomous correction bolus of 5.0U (5.75 mmol/L > 5.0) IS still blocked
  const autoCheck = checkAutonomousBolusBudget({
    recentActions: [],
    tool: 'aaps_bolus',
    requestedInsulinU: 5.0,
    isfMmolPerU: 1.15,
    now,
    isMealBolus: false,
  });
  assert.equal(autoCheck?.status, 'blocked_by_auto_bolus_cap');
});

test('absorptionGuard keeps pure activeCobG separate from delayed FPU and simulateActionScenarios deduplicates just-recorded carbs', async () => {
  const {simulateActionScenarios} = await import('../private/native-runtime/src/goal-action-simulator.mjs');
  const now = Date.parse('2026-12-18T11:50:00Z');
  const points = [
    {at: now - 20 * 60_000, mmolL: 7.4},
    {at: now - 10 * 60_000, mmolL: 7.2},
    {at: now, mmolL: 7.1},
  ];
  const obs = {
    glucoseHistory: {latest: {at: now, mmolL: 7.1}, samples: points, monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}},
    deviceStatus: {data: {iob: 6.5, cob: 76.2}},
    profile: {values: {isf: {value: 1.92}, cr: {value: 13.3}, basal: {value: 0.4}}},
    mealHistory: [
      {eatenAt: new Date(now - 50 * 60_000).toISOString(), carbsG: 30, fatG: 45, proteinG: 50, absorptionType: 'high_fat', food: '三菜'},
      {eatenAt: new Date(now - 25 * 60_000).toISOString(), carbsG: 60, fatG: 40, proteinG: 50, absorptionType: 'high_fat', food: '米饭+烤鱼'},
    ],
  };
  const dc = buildDecisionContext(obs, now);
  // Pure carb COB must NOT inflate to 148g by adding FPU equivalents into activeCobG
  assert.ok(dc.absorptionGuard.activeCobG <= 92, `activeCobG (${dc.absorptionGuard.activeCobG}) should not include FPU inflation`);
  assert.ok(dc.absorptionGuard.activeFpuCarbsG > 20, 'delayed FPU should be reported separately in activeFpuCarbsG');

  // Simulator deduplicates 60g carbs recorded 2 min earlier when candidate scenario also specifies carbsG: 60
  const sim = simulateActionScenarios({
    points,
    insulin: [],
    basal: [],
    carbs: [{at: now - 2 * 60_000, carbsG: 60, fatG: 40, proteinG: 50, absorptionType: 'high_fat'}],
    profile: {isfMmolPerU: 1.92, crGPerU: 13.3, scheduledBasalUph: 0.4, diaHours: 5},
    now,
    input: {
      horizonMinutes: 180,
      scenarios: [
        {label: '仅记碳不补', carbsG: 60, fatG: 40, proteinG: 50, absorptionType: 'high_fat'},
      ],
    },
  });
  const baseEnd = sim.scenarios[0].summary.endMean;
  const dupEnd = sim.scenarios[1].summary.endMean;
  assert.ok(Math.abs(dupEnd - baseEnd) <= 0.3, `just-recorded 60g should not double-count in simulator (base=${baseEnd}, scen=${dupEnd})`);
});

test('buildMealBolusReference excludes unpaired overnight high-BG correction shots from night meal median', async () => {
  const {buildMealBolusReference} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const now = Date.parse('2026-12-18T16:30:00Z'); // 00:30 Beijing
  const nightCorrectionAt = Date.parse('2026-12-16T20:17:00Z'); // 04:17 Beijing
  const nightSnackAt = Date.parse('2026-12-18T14:21:00Z'); // 22:21 Beijing
  const ref = buildMealBolusReference({
    boluses: [
      {at: nightCorrectionAt, insulinU: 7.0, actor: 'manual'},
      {at: nightSnackAt, insulinU: 1.5, actor: 'manual'},
    ],
    points: [
      {at: nightCorrectionAt - 5 * 60_000, mmolL: 19.8},
      {at: nightSnackAt - 5 * 60_000, mmolL: 8.1},
    ],
    meals: [
      {at: nightSnackAt - 2 * 60_000, carbsG: 25, food: '小包子'},
    ],
    now,
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(ref.byPeriod.night.count, 1);
  assert.equal(ref.byPeriod.night.medianTotalU, 1.5);
  assert.equal(ref.totalMealClusters, 1);
});

test('buildMealBolusReference computes effectiveCrGPerU/outcome and excludes daytime unpaired high-BG corrections; normalizeRelayHistoryResult adds localTime', async () => {
  const {buildMealBolusReference} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const {normalizeRelayHistoryResult} = await import('../private/native-runtime/src/dsh-goal-data.mjs');
  const now = Date.parse('2026-12-21T00:35:00Z'); // 08:35 CST
  const goodMealAt = Date.parse('2026-12-19T01:43:00Z'); // 09:43 CST: 78g / 6U -> peak 7.9
  const underMealAt = Date.parse('2026-12-20T00:52:00Z'); // 08:52 CST: 70g / 4.5U -> peak 13.6
  const corrAt = Date.parse('2026-12-20T01:47:00Z'); // 09:47 CST: 1.5U no carbs @ 12.7
  const ref = buildMealBolusReference({
    boluses: [
      {at: goodMealAt, insulinU: 6.0},
      {at: underMealAt, insulinU: 4.5},
      {at: corrAt, insulinU: 1.5},
    ],
    points: [
      {at: goodMealAt - 5 * 60_000, mmolL: 8.6},
      {at: goodMealAt + 60 * 60_000, mmolL: 7.9},
      {at: goodMealAt + 120 * 60_000, mmolL: 5.7},
      {at: underMealAt - 5 * 60_000, mmolL: 8.8},
      {at: underMealAt + 60 * 60_000, mmolL: 13.6},
      {at: underMealAt + 120 * 60_000, mmolL: 12.1},
      {at: corrAt - 5 * 60_000, mmolL: 12.7},
    ],
    meals: [
      {at: goodMealAt, carbsG: 78, food: '油豆腐皮+半根油条'},
      {at: underMealAt, carbsG: 70, food: '东鹏+香蕉'},
    ],
    now,
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(ref.currentPeriodSummary.count, 2); // unpaired 1.5U @12.7 excluded
  assert.equal(ref.currentPeriodSummary.wellControlledCrGPerU, 13);
  assert.match(ref.currentPeriodSummary.effectiveCrSummary, /13 g\/U.*15\.6 g\/U/);
  const underRow = ref.currentPeriodSummary.recentMeals[0];
  assert.equal(underRow.effectiveCrGPerU, 15.6);
  assert.equal(underRow.outcome, 'underdosed_high');
  const goodRow = ref.currentPeriodSummary.recentMeals[1];
  assert.equal(goodRow.effectiveCrGPerU, 13);
  assert.equal(goodRow.outcome, 'well_controlled');

  // Naive UTC string "2026-12-20T06:43:13.123456" is 14:43 Asia/Shanghai (NOT 06:43 breakfast!)
  const norm = normalizeRelayHistoryResult({
    status: 'succeeded',
    summary: 'raw',
    data: {
      device_id: 'demo-device-a',
      treatments: [{type: 'bolus', value: 3, time: '2026-12-20T06:43:13.123456'}],
    },
  }, 'Asia/Shanghai');
  assert.equal(norm.data.timeZone, 'Asia/Shanghai');
  assert.equal(norm.data.treatments[0].time, '2026-12-20T06:43:13.123Z');
  assert.equal(norm.data.treatments[0].localTime, '2026-12-20 14:43');
  assert.match(norm.summary, /不含泵端手动大剂量/);
});

test('evaluateDeviceWriteGuards blocks temp_basal_percent semantic inversion and recognizes top-level connection=offline', async () => {
  const {evaluateDeviceWriteGuards, evaluatePumpAvailability} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const now = Date.now();
  // 1. Passing percent: 80 at BG 10.3 not falling is blocked as semantic mismatch (suggests 180)
  const badHigh = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_percent',
    parameters: {percent: 80, durationMinutes: 90},
    currentMmolL: 10.3,
    slopeMmolPerHour: 0.2,
    now,
  });
  assert.equal(badHigh.allowed, false);
  assert.equal(badHigh.block.status, 'blocked_semantic_mismatch');
  assert.equal(badHigh.block.suggestedPercent, 180);

  // 2. Passing percent: 80 with explicit increase reason is blocked even at normal BG
  const badReason = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_percent',
    parameters: {percent: 80, durationMinutes: 90},
    reason: '加 80% 临时基础率防后升',
    currentMmolL: 8.2,
    now,
  });
  assert.equal(badReason.allowed, false);
  assert.equal(badReason.block.status, 'blocked_semantic_mismatch');

  // 3. Passing percent: 180 (+80%) is allowed, and explicit reduction reason is allowed
  assert.equal(evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_percent',
    parameters: {percent: 180, durationMinutes: 90},
    currentMmolL: 10.3,
    slopeMmolPerHour: 0.2,
    now,
  }).allowed, true);
  assert.equal(evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_percent',
    parameters: {percent: 80, durationMinutes: 90},
    reason: '高 IOB 预防低糖，下调基础率至 80%',
    currentMmolL: 10.3,
    slopeMmolPerHour: 0.2,
    now,
  }).allowed, true);

  // 4. evaluatePumpAvailability recognizes projected deviceStatus.connection === 'offline'
  const avail = evaluatePumpAvailability({
    pumpStatus: {status: 'succeeded', connection: 'offline', data: {pump_connected: true}},
    now,
  });
  assert.equal(avail.available, false);
  assert.equal(avail.mode, 'advisory_only');
  assert.ok(avail.reasons.includes('relay_offline'));
});

test('buildDecisionContext emits breakoutAttribution for unexplained upward breakout and active-insulin reversal', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const mkSamples = vals => vals.map((mmolL, i) => ({at: now - (vals.length - 1 - i) * 5 * 60_000, mmolL}));

  // 1. Flat 30m plateau -> sharp surge without logged carbs => unexplained_upward_breakout
  const surgeCtx = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 10.0}, samples: mkSamples([7.1, 7.2, 7.1, 7.2, 7.1, 7.2, 7.1, 7.6, 8.2, 8.8])},
    deviceStatus: {data: {iob: 0.2}},
    mealHistory: [],
    therapyHistory: {insulin: []},
  }, now);
  assert.equal(surgeCtx.breakoutAttribution?.regimeShift, 'breakout_surge');
  assert.equal(surgeCtx.breakoutAttribution?.attributionHint, 'unexplained_upward_breakout');

  // 2. Sustained rise -> sharp drop with recent bolus & high IOB => likely_active_insulin_effect
  const revCtx = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 10.0}, samples: mkSamples([8.0, 8.4, 8.8, 9.2, 9.6, 10.0, 9.5, 9.0, 8.5])},
    deviceStatus: {data: {iob: 2.1}},
    mealHistory: [],
    therapyHistory: {insulin: [{at: now - 35 * 60_000, insulinU: 2.5}]},
  }, now);
  assert.equal(revCtx.breakoutAttribution?.regimeShift, 'reversal_down');
  assert.equal(revCtx.breakoutAttribution?.attributionHint, 'likely_active_insulin_effect');
  assert.ok(revCtx.breakoutAttribution?.recent3hBolusU >= 2.5);
});

test('high-plateau stall (11.0) triggers correction_bolus_preferred using 15m linear + profile math only, while 8.0 stays strictly in-range', () => {
  const now = Date.parse('2026-12-20T03:44:10Z');
  const samples = [12.2, 12.1, 11.9, 11.6, 11.4, 11.3, 11.3, 11.4, 11.3, 11.6, 11.6, 11.0]
    .map((mmolL, i) => ({at: now - (11 - i) * 5 * 60_000, mmolL}));
  const dc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mg/dL', min: 72, max: 144}, latest: {at: now, mmolL: 11.0}, samples},
    deviceStatus: {data: {iob: 1.83, cob: 0, pump_connected: true, safety_limits: {max_single_bolus: 6}}},
    profile: {values: {sensitivity: {value: 1.69}, sens: {value: 1.69}, basal: {value: 0.455}, target_low: {value: 5.0}, target_high: {value: 5.0}}},
  }, now);
  assert.equal(dc.monitoredBounds.max, 8);
  assert.equal(dc.aimMmolL, 6);
  assert.equal(dc.onTrack90mToTarget, false);
  assert.equal(dc.correctionBolusIndicated, true);
  assert.equal(dc.suggestedActionBias, 'correction_bolus_preferred');
  assert.ok(dc.requiredDropPerHrFor90m < -3.0);
  assert.equal(dc.gaussianForecast, undefined);
  assert.equal(dc.currentForecast, undefined);
  assert.equal(dc.forecastCalibration, undefined);

  // Steady 8.2 plateau -> gently nudges toward 6.0 without any 60m forecast
  const s82 = [8.2, 8.2, 8.1, 8.2, 8.2, 8.2].map((mmolL, i) => ({at: now - (5 - i) * 5 * 60_000, mmolL}));
  const dc82 = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mg/dL', min: 72, max: 144}, latest: {at: now, mmolL: 8.2}, samples: s82},
    deviceStatus: {data: {iob: 0.4, cob: 0, pump_connected: true, safety_limits: {max_single_bolus: 6}}},
    profile: {values: {sensitivity: {value: 1.5}, sens: {value: 1.5}, basal: {value: 0.5}, target_low: {value: 5.0}, target_high: {value: 5.0}}},
  }, now);
  assert.ok(dc82.clampedCorrectionU > 0, `expected >0 correction on steady 8.2 plateau aiming for 6.0, got ${dc82.clampedCorrectionU}`);
  assert.equal(dc82.correctionBolusIndicated, true);

  // Boundary 8.0 and in-range 7.9 must NEVER trigger autonomous correctionBolusIndicated
  for (const bg of [7.9, 8.0]) {
    const pts = [bg - 0.5, bg - 0.3, bg - 0.1, bg].map((mmolL, i) => ({at: now - (15 - i * 5) * 60_000, mmolL}));
    const dcIn = buildDecisionContext({
      glucoseHistory: {status: 'available', monitoredRange: {unit: 'mg/dL', min: 72, max: 144}, latest: {at: now, mmolL: bg}, samples: pts},
      deviceStatus: {data: {iob: 0.46, cob: 0, pump_connected: true, safety_limits: {max_single_bolus: 6}}},
      profile: {values: {sensitivity: {value: 1.5}, sens: {value: 1.5}, basal: {value: 0.7}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
    }, now);
    assert.equal(dcIn.correctionBolusIndicated, false, `BG ${bg} is in range and must not auto-bolus`);
  }

  // Above-range rapid drop (BG 9.1 falling steeply): 15m linear is 7.6 (calm), hypoRiskLevel stays none
  const s91 = [12.6, 11.7, 10.7, 9.1].map((mmolL, i) => ({at: now - (15 - i * 5) * 60_000, mmolL}));
  const dc91 = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mg/dL', min: 72, max: 144}, latest: {at: now, mmolL: 9.1}, samples: s91},
    deviceStatus: {data: {iob: 3.22, cob: 0, pump_connected: true}},
    profile: {values: {sens: {value: 2.5}, basal: {value: 1.6}, target_low: {value: 5.0}, target_high: {value: 5.0}}},
  }, now);
  assert.equal(dc91.dropAssessment.projected15MinMmolL, 7.6);
  assert.equal(dc91.dropAssessment.hypoRiskLevel, 'none');
  assert.equal(dc91.onTrack90mToTarget, true);

  // Inverted-V post-meal peak (8.6 -> 9.4 -> 8.5, 15m slope -3.6/h even though 30m endpoint delta is -0.1)
  // MUST recognize isMeaningfulDrop=true and NOT suggest correction bolus on top of high IOB!
  const sPeak = [8.4, 8.6, 8.8, 9.0, 9.4, 9.1, 8.8, 8.5].map((mmolL, i) => ({at: now - (35 - i * 5) * 60_000, mmolL}));
  const dcPeak = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: sPeak.at(-1), samples: sPeak},
    deviceStatus: {data: {iob: 8.01, cob: 154.5, pump_connected: true}},
    profile: {values: {sens: {value: 2.5}, carbratio: {value: 14}, basal: {value: 1.6}, target_low: {value: 5.0}, target_high: {value: 5.0}}},
  }, now);
  assert.equal(dcPeak.isMeaningfulDrop, true);
  assert.equal(dcPeak.onTrack90mToTarget, true);
  assert.equal(dcPeak.correctionBolusIndicated, false);
  assert.equal(dcPeak.suggestedActionBias, 'observe');
  assert.ok(dcPeak.insulinAccounting && dcPeak.insulinAccounting.activeIobU === 8.01);
});

test('hypoProtection exposes clean factual signals and selectContextualSkillNames routes hypo-protection / mpc-controller / device-troubleshoot', async () => {
  const {selectContextualSkillNames} = await import('../private/native-runtime/src/dsh-goal-data.mjs');
  // 2026-12-22 04:17 Asia/Shanghai = 2026-12-21T20:17:00Z
  const nightNow = Date.parse('2026-12-21T20:17:00Z');
  const flatLow = [4.5, 4.4, 4.4, 4.3, 4.4].map((mmolL, i) => ({at: nightNow - (20 - i * 5) * min, mmolL}));
  const baseObs = {
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: flatLow.at(-1), samples: flatLow},
    deviceStatus: {data: {iob: 0.7, cob: 0, pump_connected: true, loop_mode: 'open', currentBasalUph: 0.55}},
    profile: {units: 'mmol/L', values: {sens: {value: 1.5}, basal: {value: 0.55}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
  };

  // 1. 15m after eat/hypo warning, patient silent & no carbs -> thin factual hypoProtection + routes hypo-protection Skill
  const unresp = buildDecisionContext({
    ...baseObs,
    _patientInteraction: {
      lastHumanMessageAt: nightNow - 300 * min,
      lastEatAdviceAt: nightNow - 15 * min,
      lastHypoAlarmAt: nightNow - 15 * min,
      lastHypoAlarmAcked: false,
      timeZone: 'Asia/Shanghai',
    },
  }, nightNow);
  assert.equal(unresp.hypoProtection?.unrespondedHypoWarning, true);
  assert.equal(unresp.hypoProtection?.unrespondedWarningMinutesAgo, 15);
  assert.equal(unresp.hypoProtection?.likelyAsleep, true);
  assert.equal(unresp.hypoProtection?.basalAlreadyReduced, false);
  assert.deepEqual(selectContextualSkillNames(unresp), ['hypo-protection']);

  // 2. Once patient replies after warning -> unrespondedHypoWarning & likelyAsleep clear; calm 6.5 routes zero skills
  const responded = buildDecisionContext({
    ...baseObs,
    _patientInteraction: {
      lastHumanMessageAt: nightNow - 5 * min,
      lastEatAdviceAt: nightNow - 15 * min,
      lastHypoAlarmAt: nightNow - 15 * min,
      lastHypoAlarmAcked: false,
      timeZone: 'Asia/Shanghai',
    },
  }, nightNow);
  assert.equal(responded.hypoProtection?.unrespondedHypoWarning ?? false, false);
  assert.equal(responded.hypoProtection?.likelyAsleep ?? false, false);
  assert.equal(responded.hypoProtection?.patientUnresponsive ?? false, false);
  const calmPts = [6.5, 6.5, 6.4, 6.5].map((mmolL, i) => ({at: nightNow - (15 - i * 5) * min, mmolL}));
  const calm = buildDecisionContext({
    ...baseObs,
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: calmPts.at(-1), samples: calmPts},
  }, nightNow);
  assert.equal(calm.hypoProtection, undefined);
  assert.deepEqual(selectContextualSkillNames(calm), []);

  // 3. Active 0% TBR -> basalAlreadyReduced = true (prevents duplicate TBR calls)
  const alreadyCut = buildDecisionContext({
    ...baseObs,
    _patientInteraction: {lastHumanMessageAt: nightNow - 300 * min, lastEatAdviceAt: nightNow - 15 * min, timeZone: 'Asia/Shanghai'},
  }, nightNow, null, null, null, null, [
    {at: nightNow - 10 * min, tool: 'aaps_temp_basal_percent', status: 'succeeded', parameters: {percent: 0, durationMinutes: 60}},
  ]);
  assert.equal(alreadyCut.hypoProtection?.basalAlreadyReduced, true);

  // 4. Offline pump -> routes device-troubleshoot skill alongside advisory_reminder_only, and suppresses mpc-controller even on high BG
  const offline = buildDecisionContext({
    ...baseObs,
    deviceStatus: {data: {iob: 0.7, offline: true, pump_connected: false, loop_mode: 'open'}},
    _patientInteraction: {lastHumanMessageAt: nightNow - 300 * min, lastEatAdviceAt: nightNow - 15 * min, timeZone: 'Asia/Shanghai'},
  }, nightNow);
  assert.equal(offline.suggestedActionBias, 'advisory_reminder_only');
  assert.ok(selectContextualSkillNames(offline).includes('device-troubleshoot'));

  const highOfflinePts = [13.5, 13.8, 14.0, 14.1].map((mmolL, i) => ({at: nightNow - (15 - i * 5) * min, mmolL}));
  const highOffline = buildDecisionContext({
    ...baseObs,
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: highOfflinePts.at(-1), samples: highOfflinePts},
    deviceStatus: {data: {iob: 0, offline: true, pump_connected: false, loop_mode: 'open'}},
  }, nightNow);
  assert.equal(highOffline.pumpAvailability?.available, false);
  assert.deepEqual(selectContextualSkillNames(highOffline), ['device-troubleshoot']);
});

test('sensorIntegrity flags impossible lows & whipsaw noise, guards block broken-sensor resumes & 10m temp-basal ping-pong, and createNextWake allows hypo rebound above=3.8', async () => {
  const {evaluateDeviceWriteGuards} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const {createNextWake} = await import('../private/native-runtime/src/goal-next-wake.mjs');
  const now = Date.parse('2026-12-22T21:30:16Z'); // 05:30 CST
  const min = 60_000;
  // Real XIN 05:30 broken-sensor trajectory: 3.4 -> 0.9 -> 0.6 -> 2.1 -> 3.2 -> 5.4
  const noisyPts = [
    {at: now - 25 * min, mmolL: 3.4},
    {at: now - 20 * min, mmolL: 0.9},
    {at: now - 15 * min, mmolL: 0.6},
    {at: now - 10 * min, mmolL: 2.1},
    {at: now - 5 * min, mmolL: 3.2},
    {at: now, mmolL: 5.4},
  ];
  const dc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: noisyPts.at(-1), samples: noisyPts},
    deviceStatus: {data: {iob: 0, loop_mode: 'open'}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.0}, basal: {value: 0.7}}},
  }, now);
  assert.equal(dc.sensorIntegrity?.reliable, false);
  assert.ok(dc.sensorIntegrity.reasons.includes('physically_implausible_low'));
  assert.equal(dc.suggestedActionBias, 'sensor_artifact_verify_fingerstick');
  assert.equal(dc.correctionBolusIndicated, false);

  // Guard 0.6: broken sensor blocks autonomous basal resume (0.45U/h) & bolus, allows protective 0% suspend
  const blockResume = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_absolute', parameters: {rateUph: 0.45, durationMinutes: 60},
    currentAgentId: 'agent-xin', sensorUnreliable: true, now,
  });
  assert.equal(blockResume.allowed, false);
  assert.equal(blockResume.block.status, 'blocked_by_sensor_artifact');

  const allowSuspend = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_percent', parameters: {percent: 0, durationMinutes: 60},
    currentAgentId: 'agent-xin', sensorUnreliable: true, now,
  });
  assert.equal(allowSuspend.allowed, true);

  // Guard 0.7: 10-min same-agent temp-basal cooldown blocks 4-min ping-pong & 5-min duplicate 0%
  const recentSuspend = [{at: now - 4 * min, agentId: 'agent-xin', tool: 'aaps_temp_basal_percent', status: 'succeeded', parameters: {percent: 0, durationMinutes: 60}}];
  const blockPingPong = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_absolute', parameters: {rateUph: 0.45, durationMinutes: 60},
    currentAgentId: 'agent-xin', recentActions: recentSuspend, currentMmolL: 5.4, now,
  });
  assert.equal(blockPingPong.allowed, false);
  assert.equal(blockPingPong.block.status, 'blocked_temp_basal_cooldown');

  const blockDupZero = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_absolute', parameters: {rateUph: 0, durationMinutes: 60},
    currentAgentId: 'agent-xin', recentActions: recentSuspend, currentMmolL: 2.2, now,
  });
  assert.equal(blockDupZero.allowed, false);
  assert.equal(blockDupZero.block.status, 'blocked_temp_basal_cooldown');

  // Safety escape: switching from non-zero basal to 0% when BG < 4.5 IS allowed immediately
  const recentHigh = [{at: now - 4 * min, agentId: 'agent-xin', tool: 'aaps_temp_basal_absolute', status: 'succeeded', parameters: {rateUph: 0.7, durationMinutes: 60}}];
  const allowEmergencyZero = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_percent', parameters: {percent: 0, durationMinutes: 60},
    currentAgentId: 'agent-xin', recentActions: recentHigh, currentMmolL: 3.8, now,
  });
  assert.equal(allowEmergencyZero.allowed, true);

  // Wake schema: hypo rebound above=3.8 succeeds without throwing
  const wake = createNextWake({
    reason: '0.9异常低值复查',
    conditions: [{type: 'time', afterMinutes: 10}, {type: 'glucose_threshold', above: 3.8, label: '回升'}],
  }, {now, cgm: {at: new Date(now).toISOString(), value: 16}});
  assert.equal(wake.conditions[1].above, 3.8);
});

test('stale/offline relay deviceStatus.iob=0 falls back to Nightscout bolus-history IOB so advisory mode never recommends double-dosing', () => {
  const now = Date.parse('2026-12-23T01:42:06Z'); // 09:42 CST (real LCX T317)
  const min = 60_000;
  const pts = [12.4, 12.6, 12.9, 13.1].map((mmolL, i) => ({at: now - (15 - i * 5) * min, mmolL}));
  const dc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: pts.at(-1), samples: pts},
    deviceStatus: {
      connection: 'offline',
      uploadFreshness: 'stale',
      heartbeatFreshness: 'stale',
      data: {iob: 0, cob: 45, loop_mode: 'open', pump_connected: true},
    },
    reportedInsulinHistory: {
      source: 'nightscout',
      status: 'available',
      boluses: [
        {at: now - 102 * min, insulinU: 6.0},
        {at: now - 48 * min, insulinU: 1.5},
      ],
    },
    profile: {units: 'mmol/L', diaHours: 5, values: {sens: {value: 2.0}, basal: {value: 0.7}, target_low: {value: 5.5}, target_high: {value: 6.5}}},
  }, now);
  assert.equal(dc.iobEstimatedFromHistory, true);
  assert.ok(dc.iobU >= 3.5 && dc.iobU <= 4.5, `expected reconstructed bolus IOB ~3.9U, got ${dc.iobU}`);
  assert.equal(dc.insulinAccounting?.netDeficitU, 0);
  assert.equal(dc.clampedCorrectionU, 0);
  assert.equal(dc.absorptionGuard.activeCobG, 0, 'stale offline ds.cob=45 must not be trusted');
});

test('deviceSafetyLimits is loaded into systemPrompt section (not repeated in wakes) and pre-flight blocks >max_single_bolus even on patientOverride', async () => {
  const {evaluateDeviceWriteGuards} = await import('../private/native-runtime/src/goal-workspace-coordination.mjs');
  const {formatDeviceConfigPromptSection, renderGoalWake} = await import('../private/native-runtime/src/dsh-goal-messages.mjs');
  const now = Date.parse('2026-12-23T04:50:29Z');
  const limits = {max_single_bolus: 6, max_daily_bolus: 60, min_bg_for_bolus: 70, bolus_cooldown_minutes: 5};
  const dc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4.0, max: 8.0}, latest: {at: now, mmolL: 8.2}, samples: [{at: now - 5 * 60_000, mmolL: 8.1}, {at: now, mmolL: 8.2}]},
    deviceStatus: {data: {iob: 0.5, loop_mode: 'disabled', safety_limits: limits}},
    profile: {units: 'mmol/L', values: {sens: {value: 2.0}, basal: {value: 0.7}}},
  }, now);
  assert.deepEqual(dc.deviceSafetyLimits, {maxSingleBolusU: 6, maxDailyBolusU: 60, minBgForBolusMmolL: 3.9, bolusCooldownMinutes: 5});

  const block7u = evaluateDeviceWriteGuards({
    tool: 'aaps_bolus', parameters: {insulinU: 7},
    pumpStatus: {data: {safety_limits: limits}},
    patientOverride: true, now,
  });
  assert.equal(block7u.allowed, false);
  assert.equal(block7u.block.status, 'blocked_exceeds_max_single_bolus');
  assert.equal(block7u.block.maxSingleBolusU, 6);
  assert.equal(block7u.block.remainingAfterSplitU, 1);

  const allow6u = evaluateDeviceWriteGuards({
    tool: 'aaps_bolus', parameters: {insulinU: 6},
    pumpStatus: {data: {safety_limits: limits}},
    patientOverride: true, now,
  });
  assert.equal(allow6u.allowed, true);

  const sysSec = formatDeviceConfigPromptSection({
    config: {glucose: {unit: 'mmol/L', min: 4, max: 8}, timeZone: 'Asia/Shanghai'},
    deviceProfile: {pumpFormFactor: 'patch', bolusStepU: 0.05, autoInfusionEnabled: false},
    safetyLimits: limits,
  });
  assert.match(sysSec, /当前工作区已配置设备与硬安全上限/);
  assert.match(sysSec, /单次最大大剂量 6U/);
  assert.match(sysSec, /贴片泵/);

  const wakeMsg = renderGoalWake({at: now, triggers: [], monitorDue: true, timeZone: 'Asia/Shanghai'});
  assert.doesNotMatch(wakeMsg, /设备安全上限/);
});

test('IOB fallback deduplicates 4–7 min physical pump upload lag (no 2x double-count), keeps live online relay IOB at 5m upload lag, and overrides secondary monitor zero IOB', () => {
  const now = Date.parse('2026-12-23T06:19:10Z'); // 14:19 CST (real XIN T1533)
  const min = 60_000;
  const submitAt = Date.parse('2026-12-23T04:50:35Z'); // 12:50:35 CST
  const nsAt = Date.parse('2026-12-23T04:54:53Z');     // 12:54:53 CST (4m18s physical pump lag!)
  const pts = [9.2, 9.8, 10.4].map((mmolL, i) => ({at: now - (10 - i * 5) * min, mmolL}));

  // 1. Offline relay + both action (12:50:35) and Nightscout (12:54:53) 6U -> must deduplicate to ~3.4U (NOT 6.8U!)
  const offlineDc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4, max: 8}, latest: pts.at(-1), samples: pts},
    deviceStatus: {connection: 'offline', uploadFreshness: 'stale', heartbeatFreshness: 'stale', data: {iob: 0}},
    reportedInsulinHistory: {status: 'available', boluses: [{at: nsAt, insulinU: 6.0}]},
    profile: {units: 'mmol/L', diaHours: 5, values: {sens: {value: 2.0}, basal: {value: 0.7}}},
  }, now, null, null, null, null, [
    {at: submitAt, tool: 'aaps_bolus', status: 'pending', parameters: {insulinU: 6.0}, operationId: 'cmd_f5'},
  ]);
  assert.equal(offlineDc.iobEstimatedFromHistory, true);
  assert.ok(offlineDc.iobU >= 3.0 && offlineDc.iobU <= 4.3, `expected single deduplicated 6U IOB ~3.6U, got ${offlineDc.iobU}`);

  // 2. Live online relay with 5.5m upload lag (uploadFreshness=stale, heartbeatFreshness=recent) -> trust live ds.iob=5.48
  const liveDc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4, max: 8}, latest: pts.at(-1), samples: pts},
    deviceStatus: {
      connection: 'online', uploadFreshness: 'stale', heartbeatFreshness: 'recent',
      data: {iob: 5.48, last_seen: new Date(now - 4 * min).toISOString(), statusUploadAt: new Date(now - 5.5 * min).toISOString()},
    },
    reportedInsulinHistory: {status: 'available', boluses: [{at: nsAt, insulinU: 6.0}]},
    profile: {units: 'mmol/L', diaHours: 5, values: {sens: {value: 2.0}, basal: {value: 0.7}}},
  }, now);
  assert.equal(liveDc.iobU, 5.48);
  assert.equal(liveDc.iobEstimatedFromHistory, undefined);

  // 3. Secondary monitor phone online with ds.iob=0 while Nightscout has 6U bolus 30m ago -> reconstruct from history
  const t330Now = Date.parse('2026-12-23T05:24:18Z');
  const secDc = buildDecisionContext({
    glucoseHistory: {status: 'available', monitoredRange: {unit: 'mmol/L', min: 4, max: 8}, latest: {at: t330Now, mmolL: 9.2}, samples: [{at: t330Now - 5 * min, mmolL: 8.6}, {at: t330Now, mmolL: 9.2}]},
    deviceStatus: {connection: 'online', uploadFreshness: 'recent', heartbeatFreshness: 'recent', data: {iob: 0, last_seen: new Date(t330Now - min).toISOString()}},
    reportedInsulinHistory: {status: 'available', boluses: [{at: nsAt, insulinU: 6.0}]},
    profile: {units: 'mmol/L', diaHours: 5, values: {sens: {value: 2.0}, basal: {value: 0.7}}},
  }, t330Now);
  assert.equal(secDc.iobEstimatedFromHistory, true);
  assert.ok(secDc.iobU >= 5.0 && secDc.iobU <= 6.0, `expected secondary-phone override IOB ~5.5U, got ${secDc.iobU}`);
});

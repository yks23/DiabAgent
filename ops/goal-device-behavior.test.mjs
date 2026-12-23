import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveDeviceBehavior} from '../private/native-runtime/src/goal-device-behavior.mjs';
import {buildDecisionContext} from '../private/native-runtime/src/goal-decision-context.mjs';

const now = Date.parse('2026-12-13T08:30:00Z');
const min = 60_000;

test('detects active closed-loop SMB conflict when relay reports disabled but Nightscout enacted SMB/temp basal', () => {
  const behavior = resolveDeviceBehavior({
    deviceProfile: {kind: 'cgm-pump'},
    equipment: {
      cgm: {source: 'T1Care'},
      pump: {driver: 'Eoflow Eopatch2', connected: true},
      loop: {system: 'AndroidAPS', mode: 'disabled', algorithm: 'SMB'},
    },
    deviceStatus: {data: {loop_mode: 'disabled'}},
    loopUpload: {
      enacted: {
        timestamp: new Date(now - 6 * min).toISOString(),
        rate: 0.98,
        duration: 30,
        smb: 0.1,
        received: true,
      },
    },
    now,
  });

  assert.equal(behavior.pumpFormFactor, 'patch');
  assert.equal(behavior.hasTubing, false);
  assert.equal(behavior.observedLoopActive, true);
  assert.equal(behavior.loopModeConflict, true);
  assert.equal(behavior.loopControlMode, 'closed_smb');
  assert.equal(behavior.autoInfusionEnabled, true);
  assert.equal(behavior.autoSmbEnabled, true);
  assert.equal(behavior.tempBasalOverrideMinutes, 10);
  assert.ok(behavior.operatingRules.some(r => r.includes('贴片泵')));
  assert.ok(behavior.operatingRules.some(r => r.includes('闭环状态冲突')));

  // decisionContext uses fused behavior rather than stale relay loop_mode='disabled'
  const ctx = buildDecisionContext({
    glucoseHistory: {
      monitoredRange: {unit: 'mmol/L', min: 4.0, max: 10.0},
      samples: [{at: now - 15 * min, mmolL: 9.2}, {at: now - 2 * min, mmolL: 9.6}],
    },
    deviceStatus: {data: {loop_mode: 'disabled', iob: 2.0}},
  }, now, behavior);
  assert.equal(ctx.autoInfusionEnabled, true);
  assert.equal(ctx.loopDisabled, false);
  assert.equal(ctx.loopModeConflict, true);
  assert.equal(ctx.pumpFormFactor, 'patch');
});

test('models tubed open-loop pump, CGM-only MDI, and user custom parameters/notes', () => {
  const tubed = resolveDeviceBehavior({
    deviceProfile: {
      devicePreset: 'tubed_pump_classic',
      pumpModel: 'Medtronic M712',
      bolusStepU: 0.1,
      insulinDiaHours: 4,
      customNotes: '夜间易升糖，优先校正大剂量',
    },
    now,
  });
  assert.equal(tubed.pumpFormFactor, 'tubed');
  assert.equal(tubed.hasTubing, true);
  assert.equal(tubed.autoInfusionEnabled, false);
  assert.equal(tubed.bolusStepU, 0.1);
  assert.equal(tubed.insulinDiaHours, 4);
  assert.equal(tubed.customNotes, '夜间易升糖，优先校正大剂量');
  assert.ok(tubed.operatingRules.some(r => r.includes('管路泵')));

  const mdi = resolveDeviceBehavior({
    deviceProfile: {devicePreset: 'cgm_mdi'},
    now,
  });
  assert.equal(mdi.pumpFormFactor, 'none');
  assert.equal(mdi.capabilities.canAutoInfuse, false);
  assert.equal(mdi.bolusStepU, 0.5);
  assert.ok(mdi.operatingRules.some(r => r.includes('无自动输注泵')));
});

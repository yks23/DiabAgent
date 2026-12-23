import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {
  applyPredictProfileProposal,
  buildDeviceProfileProposal,
  checkPredictProfileProposalStatus,
  computePostApplyPredictionParams,
  dismissPredictProfileProposal,
  readPredictionModel,
  readPredictSession,
  runPredictReviewTurn,
  savePredictionModel,
} from './prediction-model.mjs';

const SAMPLE_LIVE_PROFILE = {
  platform: 'loop',
  revision: 4,
  reported_at: '2026-12-18T08:00:00Z',
  profile: {
    profile_name: 'Loop Virtual',
    dia_hours: 6,
    display_units: 'mmol/L',
    basal: [
      {time: '00:00', value: 0.40},
      {time: '08:00', value: 0.50},
    ],
    isf: [
      {time: '00:00', value: 54.1}, // ~3.00 mmol/L/U
      {time: '08:00', value: 72.1}, // ~4.00 mmol/L/U
    ],
    ic: [
      {time: '00:00', value: 15.0},
      {time: '12:00', value: 12.0},
    ],
  },
};

test('buildDeviceProfileProposal applies conservative damping, ±20% step clamp, and canonical mg/dL units', () => {
  const res = buildDeviceProfileProposal({
    liveProfile: SAMPLE_LIVE_PROFILE,
    deviceId: 'demo-ios-device',
    targetParams: {
      isfMultiplier: 0.5, // raw -50% -> damped 0.5 => -25% -> clamped to -20% (0.80x)
      crMultiplier: 0.65, // raw -35% -> damped 0.5 => -17.5% (0.83x)
      basalDriftMmolPerHour: 0.6, // positive drift => raise basal
    },
    damping: 0.5,
    maxStepPct: 20,
    reason: '今日拟合显示 ISF/CR 偏弱且空腹略升',
  });

  assert.ok(res.proposal, 'proposal should be built');
  const p = res.proposal;
  assert.equal(p.status, 'pending_confirmation');
  assert.equal(p.stepClamped, true);
  assert.equal(p.appliedFactors.isfFactor, 0.8);
  assert.equal(p.appliedFactors.crFactor, 0.83);
  assert.ok(p.appliedFactors.basalDeltaUph > 0, 'positive drift should raise basal');

  // Canonical mg/dL patch values
  assert.equal(p.patch.isf.length, 2);
  assert.equal(p.patch.isf[0].value, 43.3); // 54.1 * 0.8 = 43.28 -> 43.3 mg/dL
  assert.equal(p.patch.ic[0].value, 12.5); // 15 * 0.83 = 12.45 -> 12.5 g/U
  // Basal clamped at +20%: 0.40 * 1.2 = 0.48
  assert.ok(p.patch.basal[0].value <= 0.48 && p.patch.basal[0].value > 0.40);

  // Human-readable diffs show mmol/L/U for ISF
  const isfDiff = p.diffs.find(d => d.field === 'isf');
  assert.equal(isfDiff.unit, 'mmol/L/U');
  assert.equal(isfDiff.segments[0].beforeDisplay, '3.00');
  assert.equal(isfDiff.segments[0].afterDisplay, '2.40');
});

test('buildDeviceProfileProposal converts explicit mmol/L ISF overrides to canonical mg/dL', () => {
  const res = buildDeviceProfileProposal({
    liveProfile: SAMPLE_LIVE_PROFILE,
    deviceId: 'demo-ios-device',
    fields: ['isf'],
    explicitOverrides: {
      isf_mmol: [
        {time: '00:00', value: 2.5},
        {time: '08:00', value: 3.5},
      ],
    },
    reason: '按用户要求明确调整两段 ISF',
  });
  assert.ok(res.proposal);
  assert.equal(res.proposal.patch.isf[0].value, 45); // 2.5 * 18.0182 = 45.04 -> 45.0
  assert.equal(res.proposal.patch.isf[1].value, 63.1); // 3.5 * 18.0182 = 63.06 -> 63.1
  assert.equal(res.proposal.patch.basal, undefined);
});

test('computePostApplyPredictionParams prevents double-counting without flipping basal sign', () => {
  const next = computePostApplyPredictionParams(
    {isfMultiplier: 0.6, crMultiplier: 0.83, basalDriftMmolPerHour: 0.30},
    {isfFactor: 0.8, crFactor: 0.83, basalDeltaUph: 0.08, effectiveIsfMmolPerU: 3.0},
  );
  // 0.6 / 0.8 = 0.75 remaining local ISF adjustment
  assert.equal(next.isfMultiplier, 0.75);
  // 0.83 / 0.83 = 1.0 fully absorbed
  assert.equal(next.crMultiplier, 1);
  // 0.30 - 0.08 * 3.0 = 0.06 remaining drift
  assert.equal(next.basalDriftMmolPerHour, 0.06);

  // Overshooting basal reset clamps at 0 instead of flipping negative
  const zeroed = computePostApplyPredictionParams(
    {isfMultiplier: 0.8, crMultiplier: 1.0, basalDriftMmolPerHour: 0.15},
    {isfFactor: 0.8, crFactor: 1.0, basalDeltaUph: 0.10, effectiveIsfMmolPerU: 3.0},
  );
  assert.equal(zeroed.isfMultiplier, 1);
  assert.equal(zeroed.basalDriftMmolPerHour, 0);
});

test('semi-auto E2E: review turn never auto-writes relay; explicit confirm writes, polls receipt, and syncs local model', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'predict-profile-test-'));
  try {
    const modelDir = path.join(tmpDir, 'prediction-models');
    const coordDir = path.join(tmpDir, 'coordination');
    const workspace = {
      id: 'ws-test-ios',
      name: 'demo_ios',
      relay: {baseUrl: 'https://relay.example.test', deviceId: 'demo-ios-device', aiKey: 'secret-ai-key'},
    };

    // Seed local fitted prediction model (like user's screenshot: ISF 0.6x, CR 0.65x, basal +0.25/h)
    await savePredictionModel(modelDir, workspace.id, {
      isfMultiplier: 0.6,
      crMultiplier: 0.65,
      basalDriftMmolPerHour: 0.25,
    }, {by: 'auto-fit', reason: 'initial fit'});

    let llmStep = 0;
    const relayCalls = [];
    let auditPhase = 'pending';

    const mockFetcher = async (url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/chat/completions')) {
        llmStep++;
        if (llmStep === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{id: 'tc1', type: 'function', function: {name: 'aaps_get_profile', arguments: '{}'}}],
              },
            }],
          }), {status: 200});
        }
        if (llmStep === 2) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'tc2',
                  type: 'function',
                  function: {
                    name: 'propose_device_profile_update',
                    arguments: JSON.stringify({
                      isfMultiplier: 0.6,
                      crMultiplier: 0.65,
                      basalDriftMmolPerHour: 0.25,
                      damping: 0.5,
                      maxStepPct: 20,
                      reason: '根据近 24h 拟合，建议先温和下调 ISF/CR 并略增基础率',
                    }),
                  },
                }],
              },
            }],
          }), {status: 200});
        }
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '已为您生成手机配置变更对比卡片，请核对后点击「确认下发到手机」。',
            },
          }],
        }), {status: 200});
      }

      relayCalls.push({method: opts.method || 'GET', url: u, body: opts.body ? JSON.parse(opts.body) : null});

      if (u.endsWith('/api/v1/device/demo-ios-device/profile')) {
        return new Response(JSON.stringify({status: 'ok', data: SAMPLE_LIVE_PROFILE}), {status: 200});
      }
      if (u.endsWith('/api/v1/device/demo-ios-device/profile/update')) {
        return new Response(JSON.stringify({
          status: 'ok',
          data: {command_id: 'cmd_prop_001', status: 'approved'},
        }), {status: 201});
      }
      if (u.includes('/api/v1/device/demo-ios-device/audit')) {
        const logs = [{command_id: 'cmd_prop_001', action: 'created', detail: 'AI 创建配置修改命令', timestamp: '2026-12-18T08:01:00Z'}];
        if (auditPhase === 'executed') {
          logs.unshift({command_id: 'cmd_prop_001', action: 'executed', detail: 'Profile updated on Loop Virtual', timestamp: '2026-12-18T08:01:05Z'});
        } else if (auditPhase === 'failed') {
          logs.unshift({command_id: 'cmd_prop_001', action: 'failed', detail: 'Pump offline', timestamp: '2026-12-18T08:01:05Z'});
        }
        return new Response(JSON.stringify({status: 'ok', data: {logs}}), {status: 200});
      }
      return new Response('not found', {status: 404});
    };

    // 1. Run curve review turn -> must NOT call /profile/update!
    const turn = await runPredictReviewTurn({
      workspace,
      overview: {trend: {points: [], insulin: [], basal: [], carbs: []}, profile: null},
      modelDir,
      coordinationDir: coordDir,
      canUpdateDeviceProfile: true,
      message: '请生成手机调参方案',
      apiKey: 'dummy-llm-key',
      baseUrl: 'https://llm.example.test/v1',
      fetcher: mockFetcher,
    });

    assert.equal(relayCalls.filter(c => c.url.includes('/profile/update')).length, 0, 'review turn must NEVER auto-write phone profile');
    const propAction = turn.actions.find(a => a.tool === 'propose_device_profile_update');
    assert.ok(propAction?.proposal, 'proposal card should be attached to assistant actions');
    const proposalId = propAction.proposal.id;
    assert.equal(propAction.proposal.status, 'pending_confirmation');

    // 2. Read-only workspace must be rejected with 403
    await assert.rejects(
      () => applyPredictProfileProposal({workspace, writeMode: null, modelDir, coordinationDir: coordDir, proposalId, fetcher: mockFetcher}),
      err => err.status === 403,
    );

    // 3. Writable workspace confirms -> submits POST /profile/update
    const applied = await applyPredictProfileProposal({
      workspace,
      writeMode: 'virtual-write',
      modelDir,
      coordinationDir: coordDir,
      proposalId,
      actor: {displayName: '测试员'},
      fetcher: mockFetcher,
    });
    assert.equal(applied.status, 'submitted');
    assert.equal(applied.commandId, 'cmd_prop_001');
    const writeCall = relayCalls.find(c => c.url.includes('/profile/update'));
    assert.ok(writeCall, 'explicit confirm must POST /profile/update');
    assert.ok(Array.isArray(writeCall.body.isf), 'canonical isf array sent');

    // 4. First poll while pending -> still submitted, local model untouched
    const poll1 = await checkPredictProfileProposalStatus({
      workspace, modelDir, coordinationDir: coordDir, proposalId, fetcher: mockFetcher,
    });
    assert.equal(poll1.status, 'submitted');
    assert.equal(poll1.updatedModel, null);
    const modelMid = await readPredictionModel(modelDir, workspace.id);
    assert.equal(modelMid.isfMultiplier, 0.6);

    // 5. Second poll once phone executes -> status=succeeded AND local multipliers auto-reset!
    auditPhase = 'executed';
    const poll2 = await checkPredictProfileProposalStatus({
      workspace, modelDir, coordinationDir: coordDir, proposalId, fetcher: mockFetcher,
    });
    assert.equal(poll2.status, 'succeeded');
    assert.equal(poll2.proposal.modelSynced, true);
    assert.ok(poll2.updatedModel, 'local prediction model should be auto-adjusted');
    // 0.6 / 0.8 = 0.75 (not double-counted!)
    assert.equal(poll2.updatedModel.isfMultiplier, 0.75);
    assert.ok(poll2.updatedModel.crMultiplier > 0.65 && poll2.updatedModel.crMultiplier <= 1.0);
    assert.ok(poll2.updatedModel.basalDriftMmolPerHour < 0.25);

    // 6. Reloading session preserves succeeded & synced status
    const reloaded = await readPredictSession(modelDir, workspace.id);
    const savedProp = reloaded.messages.at(-1).actions.find(a => a.proposal?.id === proposalId).proposal;
    assert.equal(savedProp.status, 'succeeded');
    assert.equal(savedProp.modelSynced, true);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('dismissPredictProfileProposal marks pending proposal as dismissed', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'predict-dismiss-test-'));
  try {
    const modelDir = path.join(tmpDir, 'prediction-models');
    const workspace = {id: 'ws-dismiss', relay: {baseUrl: 'https://relay.example.test', deviceId: 'dev1', aiKey: 'k'}};
    let step = 0;
    const fetcher = async (url) => {
      if (String(url).endsWith('/chat/completions')) {
        step++;
        if (step === 1) {
          return new Response(JSON.stringify({
            choices: [{message: {role: 'assistant', content: '', tool_calls: [{id: 't1', type: 'function', function: {name: 'propose_device_profile_update', arguments: JSON.stringify({isfMultiplier: 0.75, reason: 'test'})}}]}}],
          }), {status: 200});
        }
        return new Response(JSON.stringify({choices: [{message: {role: 'assistant', content: 'ok'}}]}), {status: 200});
      }
      return new Response(JSON.stringify({status: 'ok', data: SAMPLE_LIVE_PROFILE}), {status: 200});
    };
    const turn = await runPredictReviewTurn({
      workspace,
      overview: {trend: {points: [], insulin: [], basal: [], carbs: []}, profile: null},
      modelDir,
      message: 'test',
      apiKey: 'k',
      baseUrl: 'https://llm.example.test/v1',
      fetcher,
    });
    const proposalId = turn.actions.find(a => a.proposal).proposal.id;
    const res = await dismissPredictProfileProposal({workspace, modelDir, proposalId});
    assert.equal(res.status, 'dismissed');
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('buildDeviceProfileProposal splits single segment into dawn/day segments with step-lookup, ±20% safety clamp, and time-weighted mean', () => {
  const singleBasalProfile = {
    platform: 'loop',
    revision: 5,
    profile: {
      profile_name: 'Loop',
      display_units: 'mmol/L',
      basal: [{time: '00:00', value: 0.40}],
      isf: [{time: '00:00', value: 54.1}],
      ic: [{time: '00:00', value: 15.0}],
    },
  };
  const res = buildDeviceProfileProposal({
    liveProfile: singleBasalProfile,
    deviceId: 'demo-ios-dash',
    fields: ['basal'],
    explicitOverrides: {
      // Omit 00:00 intentionally to verify auto midnight anchor, and overshoot 04:00 to 0.60 (+50%) to verify ±20% safety clamp!
      basal: [
        {time: '04:00', value: 0.60},
        {time: '08:00', value: 0.40},
      ],
    },
    maxStepPct: 20,
    reason: '仅黎明 04:00–08:00 空腹走高，拆分黎明基础率段',
  });
  assert.ok(res.proposal, 'proposal should succeed');
  const p = res.proposal;
  assert.equal(p.scheduleChanged, true);
  assert.equal(p.stepClamped, true);
  assert.deepEqual(p.patch.basal, [
    {time: '00:00', value: 0.40},
    {time: '04:00', value: 0.48}, // clamped from 0.60 to +20% of 0.40
    {time: '08:00', value: 0.40},
  ]);
  const bDiff = p.diffs.find(d => d.field === 'basal');
  assert.equal(bDiff.scheduleChanged, true);
  assert.equal(bDiff.segments[0].segmentChange, 'unchanged');
  assert.equal(bDiff.segments[1].segmentChange, 'added');
  assert.equal(bDiff.segments[1].before, 0.40);
  assert.equal(bDiff.segments[1].after, 0.48);
  assert.equal(bDiff.segments[1].deltaPct, 20);
  // 24h time-weighted delta: +0.08 * (4/24) = +0.0133 -> 0.01 U/h
  assert.equal(p.appliedFactors.basalDeltaUph, 0.01);
});

test('buildDeviceProfileProposal records removedTimes when merging segments and honors allowExactUserValues', () => {
  const res = buildDeviceProfileProposal({
    liveProfile: SAMPLE_LIVE_PROFILE,
    deviceId: 'demo-ios-dash',
    fields: ['isf'],
    explicitOverrides: {
      isf_mmol: [{time: '00:00', value: 2.0}], // -33% from 3.00, merging 08:00
    },
    allowExactUserValues: true,
    reason: '按用户要求合并为全天 2.0 mmol/L/U',
  });
  assert.ok(res.proposal);
  assert.equal(res.proposal.stepClamped, false);
  const isfDiff = res.proposal.diffs[0];
  assert.equal(isfDiff.scheduleChanged, true);
  assert.deepEqual(isfDiff.removedTimes, ['08:00']);
  assert.equal(res.proposal.patch.isf.length, 1);
  assert.equal(res.proposal.patch.isf[0].value, 36); // 2.0 * 18.0182 = 36.0
});

test('propose_device_profile_update with only basal_schedule does not accidentally scale untouched ISF', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'predict-seg-scope-'));
  try {
    const modelDir = path.join(tmpDir, 'prediction-models');
    const workspace = {id: 'ws-seg', relay: {baseUrl: 'https://relay.example.test', deviceId: 'dev-seg', aiKey: 'k'}};
    // Seed an existing local fitted ISF multiplier (0.6x)
    await savePredictionModel(modelDir, workspace.id, {isfMultiplier: 0.6, crMultiplier: 0.7}, {by: 'fit', reason: 'seed'});
    let step = 0;
    const fetcher = async (url) => {
      if (String(url).endsWith('/chat/completions')) {
        step++;
        if (step === 1) {
          return new Response(JSON.stringify({
            choices: [{message: {role: 'assistant', content: '', tool_calls: [{
              id: 'tc-seg', type: 'function',
              function: {
                name: 'propose_device_profile_update',
                arguments: JSON.stringify({
                  basal_schedule: [
                    {time: '00:00', value: 0.40},
                    {time: '04:00', value: 0.46},
                    {time: '08:00', value: 0.50},
                  ],
                  reason: '仅拆分并微调黎明段基础率',
                }),
              },
            }]}}],
          }), {status: 200});
        }
        return new Response(JSON.stringify({choices: [{message: {role: 'assistant', content: '已生成黎明分段提案'}}]}), {status: 200});
      }
      return new Response(JSON.stringify({status: 'ok', data: SAMPLE_LIVE_PROFILE}), {status: 200});
    };
    const turn = await runPredictReviewTurn({
      workspace,
      overview: {trend: {points: [], insulin: [], basal: [], carbs: []}, profile: null},
      modelDir,
      message: '把凌晨4点拆个黎明段',
      apiKey: 'k',
      baseUrl: 'https://llm.example.test/v1',
      fetcher,
    });
    const prop = turn.actions.find(a => a.proposal)?.proposal;
    assert.ok(prop);
    assert.deepEqual(Object.keys(prop.patch), ['basal']);
    assert.equal(prop.patch.basal.length, 3);
    assert.equal(prop.scheduleChanged, true);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

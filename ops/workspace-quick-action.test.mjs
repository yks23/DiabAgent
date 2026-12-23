import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {runWorkspaceQuickAction} from './workspace-quick-action.mjs';
import {readWorkspaceCoordination} from '../private/native-runtime/src/goal-workspace-coordination.mjs';
import {loadEphemeralQuickSession, saveEphemeralQuickSession} from '../harness/goal-console/quick-drawer.js';

test('runWorkspaceQuickAction executes bolus, carbs, and constraint, syncs blackboard, and fails over models', async () => {
  const coordDir = await mkdtemp(path.join(os.tmpdir(), 'sweet-qa-'));
  try {
    const relayCalls = [];
    const savedMeals = [];
    let fetchCall = 0;

    const mockFetch = async (url, init) => {
      fetchCall++;
      const body = JSON.parse(init.body);
      // First attempt fails with 503 to verify automatic failover to fallback model!
      if (fetchCall === 1) {
        return {ok: false, status: 503, async json() { return {error: 'busy'}; }};
      }
      if (fetchCall === 2) {
        assert.notEqual(body.model, 'primary-down-model');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {id: 'tc1', type: 'function', function: {name: 'aaps_bolus', arguments: JSON.stringify({insulinU: 1.0, reason: '患者指令打1U'})}},
                    {id: 'tc2', type: 'function', function: {name: 'aaps_record_carbs', arguments: JSON.stringify({carbsG: 30, food: '杨枝甘露', reason: '患者口述饮品'})}},
                    {id: 'tc3', type: 'function', function: {name: 'post_workspace_note', arguments: JSON.stringify({kind: 'constraint', text: '18:30踢球，勿自动追加大剂量', ttlMinutes: 90})}},
                  ],
                },
              }],
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {choices: [{message: {role: 'assistant', content: '已下发 1U 大剂量、录入 30g 杨枝甘露，并同步踢球约束给后台助手。'}}]};
        },
      };
    };

    const mockRelay = () => ({
      async prepareSubmission() { return {protocolVersion: 2}; },
      async invoke(call) {
        relayCalls.push(call);
        if (call.name === 'aaps_read_pump_status') return {status: 'succeeded', data: {online: true}};
        return {status: 'succeeded', operationId: 'cmd_' + call.name};
      },
      async recoverSubmission() { return {status: 'succeeded'}; },
    });

    const result = await runWorkspaceQuickAction({
      workspace: {
        id: 'ws-test',
        name: '测试工作区',
        relay: {baseUrl: 'https://relay.test', deviceId: 'dev-1', aiKey: 'key', mode: 'virtual-write'},
        monitoring: {},
        deviceProfile: {},
      },
      messages: [{role: 'user', content: '帮我打1U，喝了杨枝甘露30克，半小时后踢球别追加'}],
      modelConfig: {baseUrl: 'https://model.test/v1', apiKey: 'sk-test', model: 'primary-down-model'},
      coordinationDir: coordDir,
      appendMeal: async meal => savedMeals.push(meal),
      fetcher: mockFetch,
      readOverview: async () => ({
        glucoseHistory: {samples: [{at: Date.now() - 60_000, mmolL: 8.8}], latest: {at: Date.now() - 60_000, mmolL: 8.8}},
        deviceStatus: {data: {iob: 0.8, loop_mode: 'closed'}},
        profile: {units: 'mmol/L', values: {sens: {value: 2.0}, target_low: {value: 5.0}, target_high: {value: 6.0}}},
      }),
      createRelay: mockRelay,
    });

    assert.equal(result.actions.length, 3);
    assert.ok(result.actions.every(a => a.status === 'succeeded'));
    assert.equal(savedMeals.length, 1);
    assert.equal(savedMeals[0].carbsG, 30);
    assert.ok(result.reply.includes('1U'));

    // Sibling monitoring agent immediately sees all quick actions & constraint on the blackboard!
    const board = await readWorkspaceCoordination(coordDir, 'ws-test', 'sibling-agent');
    assert.equal(board.recentSiblingActions.length, 2);
    assert.equal(board.activeConstraintsAndNotes.length, 1);
    assert.ok(board.activeConstraintsAndNotes[0].text.includes('踢球'));
  } finally {
    await rm(coordDir, {recursive: true, force: true});
  }
});

test('ephemeral quick session persists within TTL and auto-deletes after expiry', () => {
  const map = new Map();
  const storage = {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: k => map.delete(k),
  };
  const t0 = 1_797_156_000_000;
  const expiresAt = saveEphemeralQuickSession('ws-1', [{role: 'user', content: '打1U'}], storage, t0, 30 * 60_000);
  assert.equal(expiresAt, t0 + 30 * 60_000);

  // Within TTL -> still available
  const active = loadEphemeralQuickSession('ws-1', storage, t0 + 10 * 60_000);
  assert.equal(active.messages.length, 1);

  // Past TTL -> automatically deleted!
  const expired = loadEphemeralQuickSession('ws-1', storage, t0 + 31 * 60_000);
  assert.equal(expired.messages.length, 0);
  assert.equal(map.has('sweet-quick-session:ws-1'), false);
});

test('runWorkspaceQuickAction grants full device tools when device is in SWEET_TEST_DEVICE_BINDINGS or session writeMode is passed', async () => {
  const prevBindings = process.env.SWEET_TEST_DEVICE_BINDINGS;
  process.env.SWEET_TEST_DEVICE_BINDINGS = JSON.stringify([
    {baseUrl: 'https://relay.test', deviceId: 'demo-patch-01', mode: 'virtual-write'},
  ]);
  try {
    let seenTools = [];
    let seenContext = null;
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      seenTools = (body.tools || []).map(t => t.function?.name);
      const sys = body.messages?.[0]?.content || '';
      const idx = sys.indexOf('{\"workspace\"');
      if (idx >= 0) seenContext = sys.slice(idx);
      return {
        ok: true,
        status: 200,
        async json() {
          return {choices: [{message: {role: 'assistant', content: '所有设备工具已就绪。'}}]};
        },
      };
    };

    const result = await runWorkspaceQuickAction({
      workspace: {
        id: 'ws-demo-b',
        name: 'patient_b',
        relay: {baseUrl: 'https://relay.test', deviceId: 'demo-patch-01', aiKey: 'key', mode: 'read'},
        monitoring: {},
        deviceProfile: {},
      },
      messages: [{role: 'user', content: '查状态'}],
      modelConfig: {baseUrl: 'https://model.test/v1', apiKey: 'sk-test', model: 'deepseek-v4.1-flash-1017'},
      fetcher: mockFetch,
    });

    assert.equal(result.reply, '所有设备工具已就绪。');
    for (const requiredTool of [
      'post_workspace_note',
      'set_workspace_goal',
      'aaps_bolus',
      'aaps_record_carbs',
      'aaps_temp_target',
      'aaps_temp_basal_percent',
      'aaps_temp_basal_absolute',
      'aaps_cancel_temp_basal',
      'aaps_extended_bolus',
      'aaps_cancel_extended_bolus',
      'aaps_update_safety_limits',
    ]) {
      assert.ok(seenTools.includes(requiredTool), `Missing tool: ${requiredTool}`);
    }
  } finally {
    if (prevBindings === undefined) delete process.env.SWEET_TEST_DEVICE_BINDINGS;
    else process.env.SWEET_TEST_DEVICE_BINDINGS = prevBindings;
  }
});

test('makeRelayClient passes headers and JSON body in the right order on POST /commands', async () => {
  const relayPosts = [];
  let modelCall = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://model.test')) {
      modelCall++;
      if (modelCall === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            return {choices: [{message: {role: 'assistant', content: '', tool_calls: [
              {id: 'tc_post', type: 'function', function: {name: 'aaps_bolus', arguments: JSON.stringify({insulinU: 1, reason: '测试1U'})}},
            ]}}]};
          },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() { return {choices: [{message: {role: 'assistant', content: '已下发 1U 大剂量。'}}]}; },
      };
    }
    if (u.endsWith('/status')) {
      return {ok: true, status: 200, headers: new Headers(), async json() { return {status: 'ok', data: {device_id: 'demo-device-a', online: true}}; }};
    }
    if (u.endsWith('/capabilities')) {
      return {ok: false, status: 404, headers: new Headers(), async json() { return {detail: 'Not Found'}; }};
    }
    if (u.endsWith('/commands')) {
      relayPosts.push({url: u, method: init.method, headers: init.headers, body: JSON.parse(init.body)});
      return {
        ok: true,
        status: 201,
        headers: new Headers(),
        async json() { return {status: 'ok', data: {command_id: 'cmd_ok_1u', cmd: 'BOLUS 1', device_id: 'demo-device-a', status: 'approved'}}; },
      };
    }
    throw new Error('Unexpected URL: ' + u);
  };

  const result = await runWorkspaceQuickAction({
    workspace: {
      id: 'live',
      name: '患者A',
      relay: {baseUrl: 'https://relay.test', deviceId: 'demo-device-a', aiKey: 'secret-ai-key', mode: 'virtual-write'},
      monitoring: {},
      deviceProfile: {},
    },
    messages: [{role: 'user', content: '帮我打 1U 大剂量'}],
    modelConfig: {baseUrl: 'https://model.test/v1', apiKey: 'sk-test', model: 'deepseek-v4.1-flash-1017'},
    fetcher: mockFetch,
  });

  assert.equal(relayPosts.length, 1);
  assert.equal(relayPosts[0].method, 'POST');
  assert.equal(relayPosts[0].headers['X-AI-Key'], 'secret-ai-key');
  assert.equal(relayPosts[0].headers['Content-Type'], 'application/json');
  assert.equal(relayPosts[0].body.cmd, 'BOLUS 1');
  assert.equal(relayPosts[0].body.confidence, 1);
  assert.equal(result.actions[0].status, 'pending');
  assert.equal(result.actions[0].operationId, 'cmd_ok_1u');
});

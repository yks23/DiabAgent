import assert from 'node:assert/strict';
import {test} from 'node:test';
import {feedbackAgents, feedbackStatus} from '../goal-console/workspace-feedback.js';

test('feedback detail labels a fix verified only for a completed red-to-green replay', () => {
  const completed = {status: 'completed', verified: true};
  const label = (verification, processing = completed) => feedbackStatus({processing, goal: {verification}});
  const fixtureHash = 'a'.repeat(64);
  const pass = {status: 'verified', before: {passed: false, fixtureHash}, after: {passed: true, fixtureHash}};
  assert.equal(label(pass), '已验证修复');
  for (const verification of [null, {}, {...pass, status: 'failed'}, {...pass, before: {passed: true}},
    {...pass, after: {passed: false}}, {...pass, after: {}}, {...pass, before: {passed: null}},
    {...pass, before: {passed: false}, after: {passed: true}},
    {...pass, before: {passed: false, fixtureHash: 'a'}, after: {passed: true, fixtureHash: 'a'}},
    {...pass, after: {passed: true, fixtureHash: 'b'.repeat(64)}}]) {
    assert.notEqual(label(verification, {...completed, verified: true}), '已验证修复');
  }
  assert.notEqual(label(pass, {status: 'running'}), '已验证修复');
  assert.notEqual(label(pass, {status: 'completed', verified: false}), '已验证修复');
});

test('feedback list distinguishes historical candidates, the current repair stage and unavailable evidence', () => {
  const completed = {status: 'completed'};
  assert.equal(feedbackStatus({processing: completed}), '历史候选修改');
  assert.equal(feedbackStatus({processing: {...completed, verified: true}}), '已验证修复');
  assert.notEqual(feedbackStatus({processing: {...completed, verified: true}}, true), '已验证修复');
  assert.equal(feedbackStatus({processing: {status: 'running', stage: '正在复现'}}), '正在复现');
  assert.equal(feedbackStatus({processing: {status: 'failed'}, goal: {verification: {status: 'not_reproduced'}}}), '未复现问题');
});

test('feedback filters use the selected workspace and retain the author of archived reports', () => {
  const agents = [
    {id: 'first', name: '新名字', workspaceId: 'here'},
    {id: 'second', name: '没有反馈', workspaceId: 'here'},
    {id: 'third', name: '其他工作区', workspaceId: 'elsewhere'},
  ];
  const saved = [{agentId: 'first', agentName: '旧名字'}, {agentId: 'retired', agentName: '旧会话'}];
  assert.deepEqual([...feedbackAgents(agents, 'here', saved)], [
    ['first', '新名字'], ['second', '没有反馈'], ['retired', '旧会话（历史）'],
  ]);
  assert.deepEqual([...feedbackAgents(agents, 'elsewhere', [])], [['third', '其他工作区']]);
});

test('a failure from the former editor is distinct from a failed goal or failed verification', () => {
  const old = {status: 'failed', legacyFailure: true, attempts: 1, summary: '本次未能在限定轮次内完成代码修改'};
  assert.equal(feedbackStatus({processing: old}), '旧修复任务未完成');
  assert.equal(feedbackStatus({processing: old}, true), '旧修复任务未完成');
  assert.equal(feedbackStatus({processing: {...old, legacyFailure: undefined, verified: false}}), '处理失败');
  assert.equal(feedbackStatus({processing: old, goal: {events: []}}), '处理失败');
  assert.equal(feedbackStatus({processing: old, goal: {verification: {status: 'failed'}}}), '案例验证未通过');
});

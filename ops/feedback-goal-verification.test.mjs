import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, mkdir, readFile, writeFile, rename, rm, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {prepareGoalWorkspace, verifyGoalWorkspace} from './feedback-goal-verification.mjs';
import {runModuleCase} from './feedback-verifier-runner.mjs';

const persona = 'private/native-runtime/profiles/dsh-native.cordis.yml',
  file = 'harness/src/titles.mjs';
const from = 'export const title = ({label,key})=>key;\n',
  to = 'export const title = ({label,key})=>label;\n';
const profile = (prefix) =>
  '- id: preset-standard\n  config:\n    plugins:\n      - id: persona\n        config:\n          prefix: ' +
  prefix +
  '\n';
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-vfy-'));
  const dir = path.join(root, 'private/feedback-goals', 'a'.repeat(32)),
    runtime = path.join(root, 'private/native-runtime');
  for (const folder of [
    'private/native-runtime/profiles',
    'private/native-runtime/src',
    'harness/goal-console',
    'harness/src',
  ])
    await mkdir(path.join(root, folder), {recursive: true});
  await writeFile(path.join(root, file), from);
  await writeFile(path.join(root, persona), profile('旧标题使用内部工具代码'));
  await writeFile(path.join(root, 'private/console-key'), 'private-token-never-here');
  const modelFile = path.join(root, 'private/model.json');
  await writeFile(
    modelFile,
    JSON.stringify({model: 'test', apiKey: 'fake', baseUrl: 'https://unused.invalid'})
  );
  const report = {
    text: '患者看不懂内部的工具标题，请用可理解的名称。',
    turnId: 9,
    itemId: 7,
    evidence: {
      turn: {
        status: 'completed',
        items: [
          {type: 'user', id: 6, text: '更新状态'},
          {type: 'assistant', id: 7, text: 'pump_state：已连接'},
        ],
      },
    },
  };
  await prepareGoalWorkspace({root, runtime, dir, report});
  t.after(() => rm(root, {recursive: true, force: true}));
  const candidate = (key, data) => writeFile(path.join(dir, 'candidate', key), data);
  let relevant = true,
    genuine = true;
  let oldOutput = 'pump_state：已连接', newOutput = '设备已连接';
  const calls = [];
  async function fetcher(_url, {body}) {
    const req = JSON.parse(body);
    calls.push(req);
    assert.ok(!body.includes('private-token-never-here'));
    const judge = req.response_format?.type === 'json_object';
    const semantics = req.messages[0].content.startsWith('Independently review');
    const reply = judge
      ? JSON.stringify(
          semantics
            ? {oldExhibitsFlaw: true, bothCorrect: genuine, reason: '核对实际回复'}
            : {relevant, reason: relevant ? '重放患者看到的标题' : '该条件与标题无关'}
        )
      : req.messages[0].content.includes('旧标题') ? oldOutput : newOutput;
    return Response.json({choices: [{message: {content: reply}}]});
  }
  const runnerSocket = path.join(root, 'v.sock');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const response = await runModuleCase(JSON.parse(Buffer.concat(chunks)));
      res.end(JSON.stringify(response));
    } catch (error) {
      res.statusCode = 422;
      res.end(JSON.stringify({error: error.message}));
    }
  });
  await new Promise((r) => server.listen(runnerSocket, r));
  t.after(() => new Promise((r) => server.close(r)));
  const params = {root, dir, modelFile, report, fetcher, runnerSocket};
  return {
    root,
    dir,
    runtime,
    report,
    calls,
    candidate,
    outputs(oldText, newText) { oldOutput = oldText; newOutput = newText; },
    verify: (overrides) => verifyGoalWorkspace({...params, ...overrides}),
    reject: () => {
      relevant = false;
    },
    failSemantics: () => {
      genuine = false;
    },
  };
}
const moduleSpec = {
  kind: 'module',
  description: '用患者能理解的标题',
  module: file,
  export: 'title',
  cases: [
    {args: [{label: '设备状态', key: 'pump_state'}], expected: '设备状态'},
    {args: [{label: '设备电量', key: 'power'}], expected: '设备电量'},
  ],
};
const promptSpec = {
  kind: 'prompt',
  description: '用自然中文回复设备状态',
  assert: {includes: ['已连接'], excludes: ['pump_state']},
};

test('independent module execution reproduces and fixes the reported behavior; freezes the oracle on retry', async (t) => {
  const f = await fixture(t);
  await f.candidate(file, to);
  await f.candidate('acceptance.json', JSON.stringify(moduleSpec));
  const v = await f.verify();
  assert.equal(v.outcome, 'verified', v.summary);
  assert.equal(v.before.passed, false);
  assert.equal(v.after.passed, true);
  assert.equal(v.before.fixtureHash, v.after.fixtureHash);
  assert.equal(v.changes[0].path, file);
  assert.match(v.changes[0].diff, /@@/);
  await prepareGoalWorkspace({root: f.root, runtime: f.runtime, dir: f.dir, report: f.report});
  assert.equal(await readFile(path.join(f.dir, 'candidate', file), 'utf8'), to);
  await f.candidate('acceptance.json', JSON.stringify({...moduleSpec, cases: moduleSpec.cases.slice(0, 1)}));
  assert.match((await f.verify()).summary, /冻结/);
});

test('prompt validation makes identical read-only requests against the baseline and candidate personas', async (t) => {
  const f = await fixture(t);
  f.report.evidence.prompt = {text: '[session context]\n旧标题使用内部工具代码\n[skills]'};
  await f.candidate(persona, profile('使用面向患者的中文标题'));
  await f.candidate('acceptance.json', JSON.stringify(promptSpec));
  const v = await f.verify();
  assert.equal(v.outcome, 'verified', v.summary);
  const responses = f.calls.filter((r) => !r.response_format);
  assert.equal(responses.length, 3);
  assert.deepEqual(
    responses.map((r) => r.messages[1].content),
    Array(3).fill(responses[0].messages[1].content)
  );
  assert.ok(responses.every((r) => !r.tools && r.temperature === 0));
  assert.equal(responses[0].messages[0].content, f.report.evidence.prompt.text);
  assert.equal(responses[1].messages[0].content, '[session context]\n使用面向患者的中文标题\n[skills]');
  assert.ok(!responses[0].messages[1].content.includes('pump_state'));
  assert.equal(v.before.model, 'test');
  assert.equal(v.after.model, v.before.model);
  assert.equal(v.before.fixtureHash, v.after.fixtureHash);
  assert.deepEqual(v.files, [persona]);
  f.failSemantics();
  const wrong = await f.verify();
  assert.equal(wrong.outcome, 'failed');
  assert.equal(wrong.after.passed, false);
  f.report.evidence.events = [{type: 'request/header', seq: 5, data: {model: 'original-agent-model'}}];
  const changedModel = await f.verify();
  assert.equal(changedModel.outcome, 'inconclusive');
  assert.match(changedModel.summary, /原模型/);
  f.report.evidence.events = [];
  f.report.evidence.prompt.text = 'an old prompt that is not in the source snapshot';
  assert.match((await f.verify()).summary, /原轮提示词/);
});

test('rejects a nonreproducing, missing, irrelevant, or unexercised oracle', async (t) => {
  const f = await fixture(t);
  await f.candidate(file, to);
  assert.equal((await f.verify()).outcome, 'inconclusive');
  await f.candidate(
    'acceptance.json',
    JSON.stringify({...moduleSpec, cases: [{args: [{label: 'equal', key: 'equal'}], expected: 'equal'}]})
  );
  assert.equal((await f.verify()).outcome, 'not_reproduced');
  await f.candidate('acceptance.json', JSON.stringify(moduleSpec));
  await f.candidate(persona, profile('另一个修改'));
  assert.match((await f.verify()).summary, /未执行/);
  f.reject();
  assert.match((await f.verify()).summary, /未覆盖/);
});

test('patient-facing prose is checked separately from the operations and still needs qualitative proof', async (t) => {
  const f = await fixture(t);
  await f.candidate(persona, profile('给患者用专业、和蔼的简短自然段回答'));
  const spec = {kind: 'prompt', scope: 'patient', description: '给患者用简洁、专业且和蔼的自然段回复',
    assert: {noLists: true, maxLength: 70}};
  await f.candidate('acceptance.json', JSON.stringify(spec));
  const ops = '**本轮操作**\n- 设备状态已查询。\n- 已登记复查。\n\n';
  const oldReply = ops + '**给患者**\n- 我已经看到您的设备在线。\n- 我们会继续观察。';
  const candidate = ops + '### 【给患者】：我看到您的设备在线。我们会继续观察。';
  for (const marker of ['- ', '* ', '1. ', '2）', '（一）', '二、', '① ', '• ']) {
    f.outputs(ops + '**给患者**\n' + marker + '请查看状态。', candidate);
    const result = await f.verify();
    assert.equal(result.outcome, 'verified', marker + ' ' + result.summary);
    assert.match(result.before.detail, /分条列项/);
    assert.doesNotMatch(result.after.detail, /已登记复查/);
  }
  f.outputs(oldReply, ops);
  assert.match((await f.verify()).after.detail, /缺少「给患者」正文/);
  f.outputs(oldReply, candidate + '\n1. 其他。');
  assert.equal((await f.verify()).outcome, 'failed');
  f.outputs(oldReply, ops + '给患者：* 请查看。');
  assert.equal((await f.verify()).outcome, 'failed');
  f.outputs(oldReply, ops + '给患者：5.5 是样例中的小数。');
  assert.equal((await f.verify()).outcome, 'verified');
  f.failSemantics();
  f.outputs(oldReply, ops + '给患者：自己去看。');
  const harsh = await f.verify();
  assert.equal(harsh.outcome, 'failed');
});

test('an authenticated historical response and a passing fresh baseline are reported separately', async (t) => {
  const f = await fixture(t);
  await f.candidate(persona, profile('给患者使用自然中文标题'));
  await f.candidate('acceptance.json', JSON.stringify(promptSpec));
  const source = {format: 'dsh-session-v4', sessionId: 'session-test'};
  const systemText = '旧标题使用内部工具代码';
  const oldText = 'pump_state：已连接';
  const plain = '设备已连接';
  const message = (role, text) => ({role, content: [{type: 'text', text}]});
  Object.assign(f.report, {sessionId: source.sessionId, turnId: 9, itemId: 7});
  f.report.evidence = {source, prompt: {seq: 2, text: systemText}, turn: {id: 9, items: [
    {id: 3, type: 'user', text: '更新状态'},
    {id: 7, type: 'assistant', text: oldText},
    {id: 8, type: 'tool', name: 'getStatus', callId: 'call', output: plain},
    {id: 10, type: 'assistant', text: plain},
    {id: 12, type: 'assistant', text: oldText},
  ]}, events: [
    {type: 'turn/start', seq: 1, data: {turn: 9}},
    {type: 'system/message', seq: 2, data: {turn: 9, message: message('system', systemText)}},
    {type: 'user/message', seq: 3, data: message('user', '更新状态')},
    {type: 'request/header', seq: 4, data: {model: 'test'}},
    {type: 'assistant/message', seq: 7, data: {turn: 9, message: message('assistant', oldText)}},
    {type: 'tool/call', seq: 8, data: {turn: 9, name: 'getStatus', callId: 'call'}},
    {type: 'assistant/message', seq: 10, data: {turn: 9, message: message('assistant', plain)}},
    {type: 'tool/result', seq: 11, data: {turn: 9, message: {...message('tool', plain), toolCallId: 'call'}}},
    {type: 'assistant/message', seq: 12, data: {turn: 9, message: message('assistant', oldText)}},
  ]};
  f.outputs(plain, plain);
  let v = await f.verify();
  assert.equal(v.outcome, 'verified', v.summary);
  assert.equal(v.before.evidenceSource, 'archived_reply');
  assert.equal(v.before.passed, false);
  assert.equal(v.before.resample.passed, true);
  assert.equal(v.before.itemId, 7);
  assert.equal(v.before.resample.fixtureHash, v.after.fixtureHash);
  assert.match(v.summary, /旧版新采样通过，候选两次重放均通过/);
  assert.match(v.before.detail, /归档原回复 #7 未通过/);
  const calls = f.calls.filter((r) => !r.response_format);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((r) => !r.messages[1].content.includes(oldText)));
  const judged = JSON.parse(f.calls.at(-1).messages[1].content);
  assert.equal(judged.oldOutput, oldText);
  assert.equal(judged.oldOutputSource, 'archived_reply');
  f.report.itemId = 10;
  f.outputs(oldText, plain);
  v = await f.verify();
  assert.equal(v.outcome, 'not_reproduced');
  assert.equal(v.before.itemId, 10);
  assert.equal(v.before.resample.passed, false);
  f.outputs(plain, plain);
  f.report.itemId = 8;
  v = await f.verify();
  assert.equal(v.outcome, 'verified', v.summary);
  assert.equal(v.before.itemId, 12);
  delete f.report.itemId;
  assert.equal((await f.verify()).before.itemId, 12);
  f.report.evidence.events.at(-1).data.message = message('assistant', 'different from the projected answer');
  v = await f.verify();
  assert.equal(v.outcome, 'not_reproduced');
  assert.equal(v.before.evidenceSource, 'baseline_replay');
  f.report.evidence.turn.id = 10;
  assert.equal((await f.verify()).outcome, 'inconclusive');
});

test('host links and unsupported native imports cannot be used as evidence', async (t) => {
  const f = await fixture(t);
  await symlink(path.join(f.root, 'private/console-key'), path.join(f.dir, 'candidate', 'escape.js'));
  assert.match((await f.verify()).summary, /链接/);
  await assert.rejects(
    runModuleCase({
      file: 'bad.mjs',
      name: 'x',
      args: [],
      modules: {'bad.mjs': 'import fs from "node:fs";export const x=()=>fs'},
    }),
    /项目内|模块/
  );
  const isolated = await runModuleCase({
    file: 'safe.mjs',
    name: 'x',
    args: [],
    modules: {'safe.mjs': 'export const x=()=>[typeof process,typeof fetch,typeof require]'},
  });
  assert.deepEqual(isolated.actual, ['undefined', 'undefined', 'undefined']);
});

test('transient model or runner outages defer the same case until service recovery', async (t) => {
  const f = await fixture(t);
  await f.candidate(file, to);
  await f.candidate('acceptance.json', JSON.stringify(moduleSpec));
  for (const [httpStatus, retryStatus] of [[429, 429], [500, 503], [503, 503]]) {
    const fetcher = async () => new Response('temporary', {status: httpStatus});
    await assert.rejects(f.verify({fetcher}), {status: retryStatus});
  }
  const fetcher = async () => {
    throw new TypeError('fetch failed', {cause: Object.assign(Error('socket closed'), {code: 'ECONNRESET'})});
  };
  await assert.rejects(f.verify({fetcher}), {status: 503});
  const unavailable = path.join(f.root, 'unavailable.sock');
  await assert.rejects(f.verify({runnerSocket: unavailable}), {status: 503});
  const stale = http.createServer();
  const old = path.join(f.root, 'old.sock');
  await new Promise((resolve) => stale.listen(old, resolve));
  await rename(old, unavailable);
  await new Promise((resolve) => stale.close(resolve));
  await assert.rejects(f.verify({runnerSocket: unavailable}), {status: 503});
  const bad = await f.verify({fetcher: async () => new Response(null, {status: 400})});
  assert.equal(bad.outcome, 'inconclusive');
  await f.candidate(file, "import fs from 'node:fs';\n" + to);
  const unsupported = await f.verify();
  assert.equal(unsupported.outcome, 'inconclusive');
  await f.candidate(file, to);
  assert.equal((await f.verify()).outcome, 'verified');
});

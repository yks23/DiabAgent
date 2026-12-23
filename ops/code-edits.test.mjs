import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {openCodeEdits} from './code-edits.mjs';

const target = 'private/native-runtime/profiles/dsh-native.cordis.yml';
const first = '1'.repeat(32), second = '2'.repeat(32);
const before = '- id: preset-standard\n  config:\n    plugins:\n      - id: persona\n        config:\n          prefix: >-\n            旧的示例措辞。\n- id: loader\n  config: !!js example()\n';
const after = before.replace('旧的示例措辞', '新的示例措辞');
const assistant = message => Response.json({choices: [{message: {role: 'assistant', ...message}}]});
const tool = (id, name, args) => ({id, type: 'function', function: {name, arguments: JSON.stringify(args)}});
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-worker-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const runtime = path.join(root, 'private/native-runtime');
  const modelFile = path.join(root, 'private/model.json');
  for (const dir of ['private/native-runtime/profiles', 'private/native-runtime/src', 'harness/src', 'harness/goal-console']) {
    await mkdir(path.join(root, dir), {recursive: true});
  }
  await writeFile(path.join(root, target), before);
  await writeFile(modelFile, JSON.stringify({apiKey: 'fixture-private-model-secret', model: 'test', baseUrl: 'https://fixture.invalid'}));
  function report(id) {
    return {id, text: id === first ? '反馈一' : '反馈二', itemId: '3', evidence: {
      turn: {id: 1, status: 'completed', items: [{id: 3, type: 'tool', name: 'example', output: 'selected-in-' + id}]},
      events: [{type: 'result', data: 'a'.repeat(10000) + 'this-is-page-two'}], prompt: {text: 'prompt evidence'},
    }};
  }
  const ids = [first], store = {pendingIds: async () => ids, get: async id => report(id)};
  return {root, runtime, modelFile, ids, store};
}

test('source editor reads scoped evidence and preserves original persona files', async t => {
  const f = await fixture(t);
  const seen = [];
  f.ids.push(second);
  const fetcher = async (url, request) => {
    assert.equal(url, 'https://fixture.invalid/chat/completions');
    const {messages} = JSON.parse(request.body);
    assert.doesNotMatch(JSON.stringify(messages), /fixture-private-model-secret/);
    const task = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
    if (task.reportedProblem === '反馈二') {
      assert.equal(task.selectedItem, 3);
      assert.doesNotMatch(JSON.stringify(messages), new RegExp(first));
      seen.push('unchanged');
      return assistant({content: '材料尚不足以支持修改。'});
    }
    const toolMessages = messages.filter(r => r.role === 'tool');
    if (!toolMessages.length) {
      seen.push('read');
      return assistant({tool_calls: [
        tool('list', 'list_files', {}), tool('read', 'read_file', {file: target}),
        tool('secret', 'read_file', {file: 'private/model.json'}),
        tool('evidence', 'read_feedback', {section: 'selected', offset: 0}),
        tool('next', 'read_feedback', {section: 'events', offset: 10000}),
      ]});
    }
    if (toolMessages.length === 5) {
      assert.deepEqual(JSON.parse(toolMessages[0].content), [target]);
      assert.match(toolMessages[1].content, /旧的示例措辞/);
      assert.match(toolMessages[2].content, /Unknown or out-of-scope/);
      assert.match(toolMessages[3].content, new RegExp('selected-in-' + first));
      assert.match(toolMessages[4].content, /this-is-page-two/);
      return assistant({tool_calls: [tool('replace', 'replace_text', {file: target, before: '旧的示例措辞', after: '新的示例措辞'})]});
    }
    return assistant({content: '已更新提示词措辞。'});
  };
  const editor = openCodeEdits({...f, fetcher});
  const dir = path.join(f.root, 'result');
  const edited = await editor.editFeedback(await f.store.get(first), dir);
  assert.deepEqual(edited.files, [target]);
  assert.equal(await readFile(path.join(dir, 'originals', target), 'utf8'), before);
  assert.equal(await readFile(path.join(dir, 'files', target), 'utf8'), after);
  assert.equal((await editor.editFeedback(await f.store.get(second), dir)).status, 'unchanged');
  assert.deepEqual(seen, ['read', 'unchanged']);
});

for (const [label, oldText, newText, reason] of [
  ['changing another field', 'example()', 'differentRuntimeConfig()', /其他运行配置/],
  ['retagging the persona as executable YAML', 'prefix: >-', 'prefix: !!js >-', /有效的 persona/],
  ['removing an existing DSH tag while retaining its scalar value', '!!js example()', 'example()', /其他运行配置/],
]) {
  test('feedback patch rejects ' + label, async t => {
    const f = await fixture(t);
    let calls = 0;
    const editor = openCodeEdits({...f, fetcher: async () => ++calls === 1 ? assistant({tool_calls: [
      tool('config', 'replace_text', {file: target, before: oldText, after: newText})]}) : assistant({content: '已修改配置'})});
    await assert.rejects(editor.editFeedback(await f.store.get(first), path.join(f.root, 'result')), reason);
    assert.equal(await readFile(path.join(f.root, target), 'utf8'), before);
  });
}

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openMessageModels} from '../private/native-runtime/src/dsh-message-model.mjs';

test('the glucose composer uses the selected session, advertised effort and image capabilities', async () => {
  const choices = [];
  const agent = {id: 'session-a', status: 'idle', inbox: {nextTurn: []}, session: {requestHeader: () => null}};
  let pending = null;
  const ctx = {
    sessionController: {
      modelCatalog: async () => ({
        default: {provider: 'test', model: 'first'},
        groups: [{id: 'test', name: 'Test', models: [{id: 'first'}, {id: 'second', reasoning: {efforts: [{id: 'high'}]}}]}],
      }),
      selectModel: async input => { choices.push(input); pending = input; },
    },
    sessionProjections: {stateOf: () => ({pending})},
    get: () => ({resolveModelInfo: async () => ({inputModalities: ['text']})}),
  };
  const models = openMessageModels(ctx, agent);
  const choice = {provider: 'test', model: 'second', effort: 'high'};
  assert.equal((await models.snapshot()).selection.model, 'first');
  await assert.rejects(models.apply({...choice, effort: 'unsupported'}), {status: 400});
  await assert.rejects(models.apply({...choice, provider: 'other'}), {status: 400});
  await assert.rejects(models.apply(choice, true), {status: 400});
  agent.inbox.nextTurn.push({});
  await assert.rejects(models.apply(choice), {status: 409});
  agent.inbox.nextTurn.pop();
  await models.apply(choice);
  assert.deepEqual((await models.snapshot()).selection, choice);
  agent.status = 'running';
  await models.apply(choice);
  assert.deepEqual(choices, [{sessionId: 'session-a', provider: 'test', model: 'second', reasoningEffort: 'high'}]);
});

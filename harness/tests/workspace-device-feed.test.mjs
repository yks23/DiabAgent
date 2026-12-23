import assert from 'node:assert/strict';
import {test} from 'node:test';
import {watchWorkspaceDevice} from '../goal-console/device-chart.js';

function fixture() {
  const requests = [], displayed = [], errors = [], states = [];
  const feed = watchWorkspaceDevice({
    read(route, signal) {
      const response = Promise.withResolvers();
      requests.push({route, signal, ...response});
      return response.promise;
    },
    render: value => displayed.push(value),
    fail: error => errors.push(error.message),
    busy: state => states.push(state),
  });
  return {feed, requests, displayed, errors, states};
}

test('a visible workspace polls without a chat session, deduplicates reads, and stops while hidden', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout']});
  const {feed, requests, displayed, states} = fixture();
  feed.select('workspace-a');
  feed.setVisible(false);
  assert.equal(requests.length, 0);
  feed.setVisible(true);
  feed.setVisible(true);
  await feed.refresh();
  assert.equal(requests.length, 1);
  requests[0].resolve('first');
  await Promise.resolve();
  t.mock.timers.tick(29_999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 2);
  requests[1].resolve('second');
  await Promise.resolve();
  feed.setVisible(false);
  t.mock.timers.tick(90_000);
  await feed.refresh();
  assert.equal(requests.length, 2);
  feed.setVisible(true);
  assert.equal(requests.length, 3);
  assert.deepEqual(displayed, ['first', 'second']);
  assert.deepEqual(states, [true, false, true, false, true]);
  feed.select(undefined);
});

test('a late reply cannot replace the new device, and errors are retried without a wake event', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout']});
  const {feed, requests, displayed, errors} = fixture();
  feed.select('workspace-a');
  feed.setVisible(true);
  feed.select('workspace-b');
  feed.setVisible(true);
  assert.ok(requests[0].signal.aborted);
  requests[0].resolve('outdated');
  requests[1].reject(Error('connection error'));
  await Promise.resolve();
  assert.deepEqual(displayed, []);
  assert.deepEqual(errors, ['connection error']);
  t.mock.timers.tick(30_000);
  assert.equal(requests[2].route, 'workspace-b');
  requests[2].resolve('latest');
  await Promise.resolve();
  assert.deepEqual(displayed, ['latest']);
  feed.select(undefined);
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 3);
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {replaySimulation, simulatedObservation} from '../private/native-runtime/src/simulation-wake.mjs';

test('a three hour jump consumes an elapsed check once and the next observation reads the simulated window', () => {
  const start = Date.UTC(2026,11,1);
  const state = {nextWakeGroup:{id:'test',reason:'test',conditions:[{type:'time',at:start+3600000}]}};
  const run = {start:start/1000,hours:3,offsetMs:10800000,points:Array.from({length:361},(_,i)=>[i*30,6+i/1000])};
  const replay = replaySimulation(state,run);
  assert.equal(replay.group.matches[0].observedAt,start+3600000);
  assert.equal(state.nextWakeGroup,undefined);
  assert.equal(replaySimulation(state,run),null);
  const result = simulatedObservation({asOf:new Date(start).toISOString(), glucoseHistory:{samples:[]}},state.simulation,60,start);
  assert.equal(result.glucoseHistory.count,121);
  assert.equal(result.glucoseHistory.latest.at,start+10800000);
  assert.equal(result.glucoseHistory.timeBasis,'simulation');
});

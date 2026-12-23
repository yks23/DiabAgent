import {test} from 'node:test';
import assert from 'node:assert/strict';
import {simulateInsulinEffect} from '../src/insulin-effect-simulation.mjs';

const curve = [[0, 0], [10, 1], [20, 0]];
const sample = (delivery, sampleMinutes) =>
  simulateInsulinEffect({curve, sensitivityMmolPerU: 2, delivery, sampleMinutes});

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
}

test('unit dose integrates to the assumed sensitivity', () => {
  const [start, peak, end] = sample({units: 1}, [0, 10, 20]);
  near(start.cumulativeGlucoseChangeMmolL, 0);
  near(peak.cumulativeGlucoseChangeMmolL, -1);
  near(peak.remainingEffectOfDeliveredMmolL, 1);
  near(end.cumulativeGlucoseChangeMmolL, -2);
});

test('square-wave delivery starts a separate activity clock for each increment', () => {
  const [early, endDelivery, endActivity] = sample({units: 1.2, durationMinutes: 90}, [5, 90, 110]);
  near(early.simulatedDeliveredU, 1.2 * 5 / 90);
  near(early.plannedRemainingU, 1.2 * 85 / 90);
  near(endDelivery.cumulativeGlucoseChangeMmolL, -2 * 1.2 * 80 / 90);
  near(endActivity.cumulativeGlucoseChangeMmolL, -2.4);
});

test('cancelling a scenario halts delivery but retains the activity tail', () => {
  const [beforeStop, atStop, afterStop, end] =
    sample({units: 1.2, durationMinutes: 90, stopMinute: 15}, [5, 15, 18, 35]);
  assert.ok(beforeStop.plannedRemainingU > 0);
  near(atStop.plannedRemainingU, 0);
  near(afterStop.simulatedDeliveredU, atStop.simulatedDeliveredU);
  assert.ok(afterStop.cumulativeGlucoseChangeMmolL < atStop.cumulativeGlucoseChangeMmolL);
  near(end.cumulativeGlucoseChangeMmolL, -0.4);
  near(end.remainingEffectOfDeliveredMmolL, 0);
  assert.throws(() => sample({units: 1, durationMinutes: 20, stopMinute: 21}, [0]), RangeError);
});

test('offline feedback comparison accounts for delayed effect before repeating a synthetic action', t => {
  // Dimensionless feedback fixture. Both branches use the same synthetic plant
  // and differ only in whether the controller accounts for committed effects.
  function replay(withCommittedEffect, disturbance) {
    const actions = [{minute: 0, delivery: {units: 1, durationMinutes: 30}}];
    const trace = [];
    for (let minute = 0; minute <= 60; minute += 5) {
      const effects = actions.map(action => sample(action.delivery, [minute - action.minute])[0]);
      const level = effects.reduce((value, effect) => value + effect.cumulativeGlucoseChangeMmolL,
        2 + disturbance(minute));
      const committed = effects.reduce((total, effect) =>
        total + effect.remainingEffectOfDeliveredMmolL + 2 * effect.plannedRemainingU, 0);
      // This threshold and action size are fixture constants, not device settings.
      if (minute > 0 && level - (withCommittedEffect ? committed : 0) > 0.5) {
        actions.push({minute, delivery: {units: 0.25}});
      }
      trace.push(level);
    }
    return {repeatActions: actions.length - 1, minimum: Math.min(...trace), final: trace.at(-1)};
  }

  const stable = () => 0;
  const lateDisturbance = minute => minute >= 35 ? 1 : 0;
  const baseline = replay(false, stable);
  const aware = replay(true, stable);
  assert.equal(aware.repeatActions, 0);
  near(aware.final, 0);
  assert.ok(baseline.repeatActions > aware.repeatActions);
  assert.ok(baseline.minimum < aware.minimum);
  const disturbed = replay(true, lateDisturbance);
  assert.ok(disturbed.repeatActions > 0, 'accounting for prior effects must not suppress a new disturbance');
  t.diagnostic(JSON.stringify({baseline, aware, disturbed}));
});

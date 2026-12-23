// Synthetic linear model. The activity curve is piecewise linear and normalized
// to unit area. Times are minutes and activity values are relative weights.
function integrateActivity(curve, time) {
  let area = 0;
  let firstMoment = 0;
  let density = 0;
  for (let index = 1; index < curve.length; index++) {
    const [start, activity] = curve[index - 1];
    const [end, nextActivity] = curve[index];
    if (time <= start) break;
    const width = Math.min(time, end) - start;
    const slope = (nextActivity - activity) / (end - start);
    if (time <= end) density = activity + slope * width;
    const segmentArea = width * (activity + slope * width / 2);
    area += segmentArea;
    firstMoment += start * segmentArea + activity * width ** 2 / 2 + slope * width ** 3 / 3;
  }
  return {area, firstMoment, density};
}

/**
 * Compare synthetic unit-dose curves or model uniform square-wave delivery.
 * A square-wave stop time is a scenario assumption, not a device receipt.
 */
export function simulateInsulinEffect({curve, sensitivityMmolPerU, delivery, sampleMinutes}) {
  if (!Array.isArray(curve) || curve.length < 2 || curve.some((point, index) =>
    !Array.isArray(point) || point.length !== 2 || point.some(value => !Number.isFinite(value) || value < 0) ||
    (index > 0 && point[0] <= curve[index - 1][0])) ||
    curve[0][1] !== 0 || curve.at(-1)[1] !== 0) {
    throw new RangeError('Expected ordered nonnegative curve points with zero activity at both ends');
  }
  const totalArea = integrateActivity(curve, Infinity).area;
  if (!Number.isFinite(totalArea) || totalArea <= 0 || !Number.isFinite(sensitivityMmolPerU) || sensitivityMmolPerU <= 0) {
    throw new RangeError('Expected a positive curve area and sensitivity');
  }
  const {units, durationMinutes = 0, stopMinute = durationMinutes} = delivery;
  if (![units, durationMinutes, stopMinute].every(value => Number.isFinite(value) && value >= 0) ||
      stopMinute > durationMinutes || !Array.isArray(sampleMinutes) ||
      sampleMinutes.some(value => !Number.isFinite(value) || value < 0)) {
    throw new RangeError('Expected nonnegative delivery parameters and sample times');
  }
  const instantaneous = durationMinutes === 0;
  const unitsPerMinute = instantaneous ? 0 : units / durationMinutes;
  const curveEnd = curve.at(-1)[0];

  return sampleMinutes.map(minute => {
    const elapsedDeliveryMinutes = Math.min(minute, stopMinute);
    const simulatedDeliveredU = instantaneous ? units : elapsedDeliveryMinutes * unitsPerMinute;
    const plannedRemainingU = instantaneous ? 0 : (stopMinute - elapsedDeliveryMinutes) * unitsPerMinute;
    const recent = integrateActivity(curve, minute);
    let actedU = units * (recent.area / totalArea);
    let activityUPerMinute = units * recent.density / totalArea;
    if (!instantaneous) {
      const oldestAge = minute;
      const youngestAge = minute - elapsedDeliveryMinutes;
      const older = recent;
      const younger = integrateActivity(curve, youngestAge);
      activityUPerMinute = unitsPerMinute * Math.max(0, older.area - younger.area) / totalArea;
      // Integral of cumulative activity between the youngest and oldest doses.
      // Beyond the curve tail, cumulative activity is exactly one.
      const earlier = Math.min(youngestAge, curveEnd);
      const later = Math.min(oldestAge, curveEnd);
      const integratedEffect = (later * older.area - older.firstMoment -
        (earlier * younger.area - younger.firstMoment)) / totalArea +
        Math.max(0, oldestAge - Math.max(curveEnd, youngestAge));
      actedU = unitsPerMinute * integratedEffect;
    }
    const boundedActedU = Math.max(0, Math.min(simulatedDeliveredU, actedU));
    return {minute, simulatedDeliveredU, plannedRemainingU, activityUPerMinute,
      glucoseRateMmolLPerMinute: -sensitivityMmolPerU * activityUPerMinute,
      cumulativeGlucoseChangeMmolL: -sensitivityMmolPerU * boundedActedU,
      remainingEffectOfDeliveredMmolL: sensitivityMmolPerU * (simulatedDeliveredU - boundedActedU)};
  });
}

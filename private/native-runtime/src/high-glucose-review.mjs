// This interval controls when to check an observation against later CGM samples.
// It carries no insulin setting or device action.
const minute = 60_000;
export const highReviewMinutes = 20;

export function observeHighReview(previous, sample, range) {
  if (sample.status !== 'fresh' || !Number.isFinite(sample.sampleAt) || !(sample.mmolL > 0)) return {watch: previous};
  const scale = range?.unit === 'mg/dL' ? 18 : range?.unit === 'mmol/L' ? 1 : null;
  if (!scale || !Number.isFinite(range.min) || !Number.isFinite(range.max) || !(range.min > 0 && range.max > range.min)) return {watch: null};
  const lower = range.min / scale, upper = range.max / scale;
  const prior = previous?.lower === lower && previous?.upper === upper ? previous : null;
  if (prior && sample.sampleAt <= prior.sampleAt) return {watch: prior};
  const value = sample.mmolL;
  const comparison = prior && {
    previousSampleAt: prior.sampleAt, previousMmolL: prior.mmolL,
    sampleAt: sample.sampleAt, mmolL: value,
    result: value < lower ? 'below_range' : value <= upper ? 'within_range'
      : value < prior.mmolL ? 'lower_but_above' : 'same_or_higher_above',
    ...(prior.notifiedAt && {reviewSignalAt: prior.notifiedAt}),
  };
  const watch = value > upper ? {sampleAt:sample.sampleAt, mmolL:value, lower, upper,
    ...(prior?.notifiedAt && !prior.exitedHighAt && {notifiedAt:prior.notifiedAt})} : null;
  return {watch, comparison};
}

export function checkHighReview(watch, entries, now, nextPlannedAt = Infinity) {
  if (!watch || watch.exitedHighAt || !entries?.length) return null;
  const readings = new Map(), conflicts = new Set();
  for (const row of entries) {
    if (row?.isValid === false || (row?.type != null && row.type !== 'sgv') ||
        !Number.isFinite(row?.date) || row.date <= watch.sampleAt || row.date > now ||
        !Number.isFinite(row.sgv) || row.sgv <= 0) continue;
    const unit = String(row.units ?? 'mg/dL').toLowerCase();
    const value = ['mg/dl','mgdl'].includes(unit) ? row.sgv / 18 :
      ['mmol/l','mmol'].includes(unit) ? row.sgv : null;
    if (value === null) continue;
    if (readings.has(row.date) && readings.get(row.date) !== value) conflicts.add(row.date);
    readings.set(row.date, value);
  }
  for (const at of conflicts) readings.delete(at);
  const points = [...readings].sort((a,b) => a[0]-b[0]);
  const latest = points.at(-1);
  if (!latest || now-latest[0] > 15*minute) return null;
  const recovered = points.find(([,v]) => v <= watch.upper);
  if (recovered) return {exitedHighAt:recovered[0]};
  if (watch.notifiedAt || latest[0]-watch.sampleAt < highReviewMinutes*minute) return null;
  if (nextPlannedAt > now && nextPlannedAt-now <= 5*minute) return null;

  // Compare two distinct pairs of samples. A single spike, a gap, or an
  // ongoing decline does not by itself contradict the expected improvement.
  const window = [[watch.sampleAt, watch.mmolL], ...points]
    .filter(([at]) => latest[0]-at <= (highReviewMinutes+1)*minute);
  if (window.length < 4 || latest[0]-window[0][0] < 15*minute ||
      window.some(([at],i) => i && at-window[i-1][0] > 10.5*minute)) return null;
  const firstMean = (window[0][1]+window[1][1])/2;
  const lastMean = (window.at(-2)[1]+latest[1])/2;
  if (lastMean < firstMean || latest[1] < firstMean) return null;
  return {notifiedAt:latest[0], windowFrom:window[0][0], windowSamples:window.length};
}

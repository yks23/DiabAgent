// Compare equal calendar-length windows of exported, timestamped CGM in mmol/L.
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const minute = 60_000;
const day = 24 * 60 * minute;
const percent = (duration, total) => total ? Math.round(1000 * duration / total) / 10 : null;

export function compareGlucoseOutcomes(samples, split, days = 7) {
  if (!Array.isArray(samples) || !Number.isFinite(split) || !Number.isSafeInteger(days) || days < 1) {
    throw Error('需要带采样时间和 mmol/L 的样本、有效分界时间与正整数天数');
  }
  const points = new Map();
  for (const row of samples) {
    if (!Array.isArray(row)) continue;
    const [at, value] = row;
    if (!Number.isFinite(at) || !Number.isFinite(value) || value <= 0) continue;
    if (!points.has(at)) points.set(at, value);
    else if (points.get(at) !== value) points.set(at, null);
  }
  const series = [...points].filter(([, v]) => v !== null).sort(([a], [b]) => a-b);
  function measure(from, until) {
    let observed = 0, above = 0, below = 0, veryLow = 0;
    for (let i = 1; i < series.length; i++) {
      const [start, value] = series[i-1], end = series[i][0];
      if (end-start > 15 * minute) continue;
      const interval = Math.min(until, end) - Math.max(from, start);
      if (interval <= 0) continue;
      observed += interval;
      if (value > 10) above += interval;
      if (value < 3.9) below += interval;
      if (value < 3) veryLow += interval;
    }
    return {from:new Date(from).toISOString(), until:new Date(until).toISOString(),
      observedMinutes:Math.round(observed / minute), coveragePct:percent(observed, until-from),
      TIR:percent(observed-above-below, observed), TAR:percent(above, observed),
      TBR:percent(below, observed), below3Pct:percent(veryLow, observed)};
  }
  return {before:measure(split-days*day, split), after:measure(split, split+days*day)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, boundary, days = '7'] = process.argv.slice(2);
  if (!file || !/(Z|[+-]\d\d:\d\d)$/i.test(boundary ?? '')) {
    throw Error('用法：node ops/compare-glucose-outcomes.mjs <CGM导出.json> <带时区的上线时间> [天数]');
  }
  const feed = JSON.parse(await readFile(file, 'utf8'));
  console.log(JSON.stringify(compareGlucoseOutcomes(feed.samples, Date.parse(boundary), Number(days)), null, 2));
}

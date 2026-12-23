import {computeTrendForecast} from './trend-forecast.js?v=3';
import {renderBolusHistoryCard, renderOperationAnalyticsCard, renderRangeStatsCard, renderStatsOverviewCard} from './device-panels.js?v=5';
export {deviceDataFingerprint, watchWorkspaceDevice} from './device-watch.js?v=3';

const hour = 3_600_000;
const minute = 60_000;
const gapLimit = 15 * minute;
const shortWindowMs = 20 * minute;
const mediumWindowMs = 38 * minute;
const staleTrendMs = 20 * minute;
const color = {glucose: '#1d7c64', insulin: '#7c65b3', basal: '#986229', grid: '#e8efeb', text: '#5c7267'};
const CHART_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Noto Sans SC", sans-serif';

function makeLineIcon(kind, size = 12) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('chart-mini-icon');
  const add = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  };
  if (kind === 'syringe') {
    add('path', {d: 'M11.5 2.5L13.5 4.5M10 4L12 6M4.5 11.5L2.5 13.5'});
    add('path', {d: 'M5 8.5L9.5 4L12 6.5L7.5 11L4.5 11.5L5 8.5Z'});
  } else if (kind === 'up') {
    add('path', {d: 'M3.5 11.5L12 3M6.5 3H12V8.5'});
  } else if (kind === 'down') {
    add('path', {d: 'M3.5 4.5L12 13M12 7.5V13H6.5'});
  } else if (kind === 'flat') {
    add('path', {d: 'M3 8H13M9.5 4.5L13 8L9.5 11.5'});
  } else if (kind === 'clock') {
    add('circle', {cx: 8, cy: 8, r: 5.5});
    add('path', {d: 'M8 5V8L10.2 9.5'});
  } else if (kind === 'scrub') {
    add('path', {d: 'M2.5 10.5L6 6.5L9.5 9L13.5 4.5'});
    add('circle', {cx: 9.5, cy: 9, r: 1.5, fill: 'currentColor', stroke: 'none'});
  }
  return svg;
}

// Clinical 5-tier CGM trend thresholds aligned to FreeStyle Libre / Ottai / CLSI POCT05:
//   ±0.055 mmol/L/min (≈ ±1.0 mg/dL/min, ±0.83 mmol/L per 15 min)
//   ±0.11  mmol/L/min (≈ ±2.0 mg/dL/min, ±1.65 mmol/L per 15 min)
export const CGM_TREND_LEVELS = Object.freeze({
  rising_fast:  {tier: 'rising_fast',  label: '快速上升', short: '直上', arrow: '↑', angle: -90},
  rising:       {tier: 'rising',       label: '缓慢上升', short: '斜上', arrow: '↗', angle: -45},
  flat:         {tier: 'flat',         label: '趋势平稳', short: '平稳', arrow: '→', angle: 0},
  falling:      {tier: 'falling',      label: '缓慢下降', short: '斜下', arrow: '↘', angle: 45},
  falling_fast: {tier: 'falling_fast', label: '快速下降', short: '直下', arrow: '↓', angle: 90},
});

function weightedSlopeMmolPerMin(pts, halfLifeMin = 12) {
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const latestAt = pts.at(-1).at;
  const t0 = pts[0].at;
  const spanMin = (latestAt - t0) / minute;
  if (spanMin < 8) return null;

  let sumW = 0;
  let sumWX = 0;
  let sumWY = 0;
  const xs = [];
  const ys = [];
  const ws = [];
  for (const p of pts) {
    const x = (p.at - t0) / minute;
    const ageMin = (latestAt - p.at) / minute;
    // Exponential recency weight so recent readings matter more without losing multi-point denoising
    const w = halfLifeMin > 0 ? Math.exp(-Math.LN2 * (ageMin / halfLifeMin)) : 1;
    xs.push(x);
    ys.push(p.mmolL);
    ws.push(w);
    sumW += w;
    sumWX += w * x;
    sumWY += w * p.mmolL;
  }
  if (sumW <= 0) return null;
  const meanX = sumWX / sumW;
  const meanY = sumWY / sumW;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - meanX;
    num += ws[i] * dx * (ys[i] - meanY);
    den += ws[i] * dx * dx;
  }
  if (den <= 1e-9) return null;
  const slope = num / den;
  const intercept = meanY - slope * meanX;
  let sqErr = 0;
  for (let i = 0; i < xs.length; i++) {
    const err = ys[i] - (intercept + slope * xs[i]);
    sqErr += ws[i] * err * err;
  }
  return {
    slope,
    residual: Math.sqrt(sqErr / sumW),
    spanMin,
    count: pts.length,
  };
}

export function computeGlucoseTrend(points, referenceAt = null) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const latest = points.at(-1);
  if (!latest || !Number.isFinite(latest.at) || !Number.isFinite(latest.mmolL)) return null;
  if (Number.isFinite(referenceAt) && referenceAt - latest.at > staleTrendMs) return null;

  // Collect continuous recent segment up to 38 minutes back (breaking on any >15m sensor dropout)
  const continuous = [latest];
  for (let i = points.length - 2; i >= 0; i--) {
    const p = points[i];
    if (!Number.isFinite(p?.at) || !Number.isFinite(p?.mmolL)) continue;
    const prevAdded = continuous[continuous.length - 1];
    if (prevAdded.at - p.at > gapLimit) break;
    if (latest.at - p.at > mediumWindowMs) break;
    continuous.push(p);
  }
  if (continuous.length < 2) return null;
  continuous.reverse();

  // Require at least an 8-minute continuous span (never classify from a single 5-min jump!)
  const totalSpanMin = (continuous.at(-1).at - continuous[0].at) / minute;
  if (totalSpanMin < 8) return null;

  const shortPts = continuous.filter(p => latest.at - p.at <= shortWindowMs);
  const shortReg = weightedSlopeMmolPerMin(shortPts, 12);
  const medReg = totalSpanMin >= 18 && continuous.length >= 4
    ? weightedSlopeMmolPerMin(continuous, 0)
    : null;

  if (!shortReg && !medReg) return null;

  let ratePerMin;
  let opposingScales = false;
  if (shortReg && medReg) {
    const s = shortReg.slope;
    const m = medReg.slope;
    // Detect inflection / reversal between 30m trend and recent 15-20m trend
    opposingScales = (s > 0.03 && m < -0.03) || (s < -0.03 && m > 0.03);
    const flattened = Math.abs(m) >= 0.055 && Math.abs(s) < 0.03;
    if (opposingScales || flattened) {
      // Respect recent inflection promptly while dampening overshoot
      ratePerMin = 0.78 * s + 0.22 * m;
    } else {
      // Both scales agree: multi-scale fusion (65% recent WLS + 35% 30m OLS)
      ratePerMin = 0.65 * s + 0.35 * m;
    }
  } else {
    ratePerMin = (shortReg ?? medReg).slope;
  }

  // Noise & consistency guard: require >=3 samples (or confirmed 30m scale) & non-opposing scales for fast arrows
  const canCallFast = (shortReg ? shortReg.count >= 3 : false) && !opposingScales;

  const deltaPer5Min = ratePerMin * 5;
  const deltaPer15Min = ratePerMin * 15;
  const deltaPerHour = ratePerMin * 60;

  let meta;
  if (ratePerMin >= 0.11) meta = canCallFast ? CGM_TREND_LEVELS.rising_fast : CGM_TREND_LEVELS.rising;
  else if (ratePerMin >= 0.055) meta = CGM_TREND_LEVELS.rising;
  else if (ratePerMin <= -0.11) meta = canCallFast ? CGM_TREND_LEVELS.falling_fast : CGM_TREND_LEVELS.falling;
  else if (ratePerMin <= -0.055) meta = CGM_TREND_LEVELS.falling;
  else meta = CGM_TREND_LEVELS.flat;

  return {
    ...meta,
    ratePerMin: Math.round(ratePerMin * 1000) / 1000,
    shortRatePerMin: shortReg ? Math.round(shortReg.slope * 1000) / 1000 : null,
    mediumRatePerMin: medReg ? Math.round(medReg.slope * 1000) / 1000 : null,
    deltaPer5Min: Math.round(deltaPer5Min * 100) / 100,
    deltaPer15Min: Math.round(deltaPer15Min * 10) / 10,
    deltaPerHour: Math.round(deltaPerHour * 10) / 10,
    spanMinutes: Math.round(medReg ? medReg.spanMin : shortReg.spanMin),
    sampleCount: medReg ? medReg.count : shortReg.count,
    latestMmolL: latest.mmolL,
    lowRisk: latest.mmolL <= 4.8 && (meta.tier === 'falling' || meta.tier === 'falling_fast'),
  };
}

export function buildBolusBarLayout(bolusItems = [], {
  start,
  end,
  left = 12,
  right = 320,
  x,
  barTop,
  barBottom,
  selectedBolusKey = null,
  hours = 8,
} = {}) {
  const visible = (Array.isArray(bolusItems) ? bolusItems : []).filter(b =>
    b && Number.isFinite(b.at) && b.at >= start && b.at <= end &&
    b.status !== 'failed' && Number.isFinite(b.insulinU) && b.insulinU > 0 &&
    (b.key === selectedBolusKey || !b.isSMB || b.insulinU >= 0.1),
  );
  if (!visible.length) return {bars: [], maxBarU: 0, plotTop: barTop};

  const rawMax = Math.max(...visible.map(b => b.insulinU));
  const maxBarU = rawMax <= 1.5 ? 2 : rawMax <= 3 ? 4 : rawMax <= 5 ? 6 : Math.ceil(rawMax / 2) * 2;
  const labelHeadroom = 13;
  const plotTop = barTop + labelHeadroom;
  const maxBarH = Math.max(12, barBottom - plotTop);
  const spanW = Math.max(40, right - left);
  const baseW = Math.max(4, Math.min(7, Math.round(spanW / Math.max(36, hours * 5.2))));
  const fmtU = u => `${u >= 10 ? u.toFixed(0) : Number(u.toFixed(2))}U`;

  const bars = visible.map(b => {
    const cx = x(b.at);
    // Gentle power scaling keeps 1U doses crisp & readable next to 8U meal boluses while staying strictly monotonic
    const ratio = Math.max(0, Math.min(1, b.insulinU / maxBarU));
    const barH = Math.max(6, Math.round(Math.pow(ratio, 0.65) * maxBarH));
    const yTop = barBottom - barH;
    const accent = b.actorKind === 'agent' ? '#1d7c64' : b.actorKind === 'loop' ? '#3b82f6' : '#7c65b3';
    const isSelected = selectedBolusKey === b.key;
    const isExt = Boolean(b.isExtended && b.durationMinutes > 0);
    const x0 = isExt ? cx : cx - baseW / 2;
    const x1 = isExt ? Math.max(cx + baseW, Math.min(right, x(b.at + b.durationMinutes * minute))) : cx + baseW / 2;
    return {
      item: b,
      cx,
      x0,
      w: Math.max(baseW, x1 - x0),
      yTop,
      h: barH,
      accent,
      isSelected,
      isExt,
      doseLabel: fmtU(b.insulinU),
      showLabel: false,
    };
  });

  // Prioritize selected > non-SMB > larger dose so dense clusters never collide text
  const priority = bars.slice().sort((a, b) =>
    (Number(b.isSelected) - Number(a.isSelected)) ||
    (Number(!b.item.isSMB) - Number(!a.item.isSMB)) ||
    (b.item.insulinU - a.item.insulinU),
  );
  const placedXs = [];
  for (const bar of priority) {
    if (!bar.isSelected && bar.item.isSMB && bar.item.insulinU < 0.4) continue;
    if (placedXs.every(px => Math.abs(bar.cx - px) >= 24)) {
      bar.showLabel = true;
      placedXs.push(bar.cx);
    }
  }
  return {bars, maxBarU, plotTop};
}

function formatSigned(num, digits = 1) {
  const rounded = Number(num.toFixed(digits));
  if (Object.is(rounded, -0) || rounded === 0) return (0).toFixed(digits);
  return (rounded > 0 ? '+' : '') + rounded.toFixed(digits);
}

function renderTrendArrowSvg(info) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 40 40');
  svg.setAttribute('width', '34');
  svg.setAttribute('height', '34');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('cgm-trend-dial');

  // Subtle compass background circle
  const bg = document.createElementNS(ns, 'circle');
  bg.setAttribute('cx', '20');
  bg.setAttribute('cy', '20');
  bg.setAttribute('r', '17.5');
  bg.setAttribute('class', 'cgm-dial-ring');
  svg.append(bg);

  if (!info) {
    const dash = document.createElementNS(ns, 'line');
    dash.setAttribute('x1', '14');
    dash.setAttribute('y1', '20');
    dash.setAttribute('x2', '26');
    dash.setAttribute('y2', '20');
    dash.setAttribute('class', 'cgm-dial-arrow');
    svg.append(dash);
    return svg;
  }

  // Rotatable directional group: base orientation is 0deg (pointing right ->)
  const g = document.createElementNS(ns, 'g');
  g.setAttribute('transform', `rotate(${info.angle} 20 20)`);

  // Ottai-inspired directional rim arc facing the trend direction (centered on +X axis)
  const arc = document.createElementNS(ns, 'path');
  arc.setAttribute('d', 'M 30.8 6.2 A 17.5 17.5 0 0 1 30.8 33.8');
  arc.setAttribute('class', 'cgm-dial-arc');
  g.append(arc);

  // Crisp vector arrow shaft + head (double-impulse chevron for fast tiers)
  const fast = info.tier === 'rising_fast' || info.tier === 'falling_fast';
  const shaft = document.createElementNS(ns, 'line');
  shaft.setAttribute('x1', fast ? '10' : '11.5');
  shaft.setAttribute('y1', '20');
  shaft.setAttribute('x2', fast ? '27' : '26.5');
  shaft.setAttribute('y2', '20');
  shaft.setAttribute('class', 'cgm-dial-arrow');
  g.append(shaft);

  const head = document.createElementNS(ns, 'polyline');
  head.setAttribute('points', fast ? '21,13.5 28,20 21,26.5' : '20.5,14 27,20 20.5,26');
  head.setAttribute('class', 'cgm-dial-arrow');
  g.append(head);

  if (fast) {
    const tail = document.createElementNS(ns, 'polyline');
    tail.setAttribute('points', '15,15.5 19.5,20 15,24.5');
    tail.setAttribute('class', 'cgm-dial-arrow-sub');
    g.append(tail);
  }

  svg.append(g);
  return svg;
}

const measure = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 3});
const percent = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 1});

function chartElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderEstimates(host, estimates, formatDateTime) {
  const metrics = [
    ['iob', '活性胰岛素', 'U', 'AAPS'],
    ['cob', '待吸收碳水', 'g', 'AAPS'],
    ['sensitivityRatio', '胰岛素敏感度系数', '倍', 'Nightscout'],
  ];
  const grid = chartElement('div', 'body-estimate-grid');
  const sources = chartElement('details', 'estimate-sources');
  sources.open = Boolean(host.querySelector('details')?.open);
  const samples = chartElement('dl', 'basal-values');
  sources.append(chartElement('summary', null, '采样详情'), samples);
  for (const [key, name, unit, source] of metrics) {
    const sample = estimates?.[key];
    if (!Number.isFinite(sample?.value)) continue;
    const cell = chartElement('div', 'body-estimate-cell');
    const reading = chartElement('p', 'estimate-reading');
    reading.append(chartElement('strong', null, measure.format(sample.value)), chartElement('span', null, unit));
    const at = sample.at != null && Number.isFinite(+new Date(sample.at)) ? formatDateTime(sample.at) : '未提供采样时间';
    cell.append(chartElement('h3', null, name), reading);
    samples.append(chartElement('dt', null, name), chartElement('dd', null, source + ' · ' + at));
    grid.append(cell);
  }
  if (grid.childElementCount) host.replaceChildren(grid, sources);
  else host.replaceChildren(chartElement('p', 'effect-note', '暂无估计值'));
}

// The fallback bins describe this set of readings; their edges are not glucose targets.
function readingBins(values) {
  const min = Math.min(...values), max = Math.max(...values);
  const roughStep = Math.max(1, (max - min) / 5);
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const step = [1, 2, 5, 10].find(size => size * magnitude >= roughStep) * magnitude;
  const first = Math.floor(min / step) * step;
  const counts = Array(Math.floor((max - first) / step) + 1).fill(0);
  for (const value of values) counts[Math.floor((value - first) / step)]++;
  const colors = ['#376451', '#77a38d', '#647ea0', '#c2975c', '#8f79a1', '#b97977'];
  return counts.map((count, index) => ({
    label: (first + index * step) + '–<' + (first + (index + 1) * step),
    count, color: colors[index % colors.length],
  })).filter(group => group.count > 0);
}

function renderDistribution(host, trend, status) {
  const values = (trend?.points ?? []).map(point => point.mmolL).filter(Number.isFinite);
  const total = values.length;
  if (!total) {
    host.replaceChildren(chartElement('p', 'effect-note', status === 'unavailable' ? '血糖数据暂不可用' : '近 24 小时暂无读数'));
    return;
  }
  const distribution = trend.distribution;
  const counts = distribution?.counts;
  const useTargets = counts && [counts.below, counts.within, counts.above]
    .every(count => Number.isInteger(count) && count >= 0) &&
    counts.below + counts.within + counts.above === total;
  const groups = useTargets ? [
    {label: '低于 ' + measure.format(distribution.low), count: counts.below, color: '#b66a68'},
    {label: measure.format(distribution.low) + '–' + measure.format(distribution.high), count: counts.within, color: '#538a72'},
    {label: '高于 ' + measure.format(distribution.high), count: counts.above, color: '#be8d50'},
  ] : readingBins(values);

  const figure = chartElement('figure', 'glucose-pie');
  const pie = chartElement('div', 'glucose-pie-disc');
  pie.setAttribute('aria-hidden', 'true');
  const legend = chartElement('ul', 'glucose-pie-legend');
  const unit = useTargets ? distribution.unit : 'mmol/L';
  legend.setAttribute('aria-label', '血糖区间（' + unit + '）及读数占比');
  const stops = [];
  let cumulative = 0;
  for (const group of groups) {
    const start = cumulative / total * 100;
    cumulative += group.count;
    if (group.count > 0) stops.push(group.color + ' ' + start + '% ' + cumulative / total * 100 + '%');
    const row = chartElement('li');
    const swatch = chartElement('i', 'pie-swatch');
    swatch.style.backgroundColor = group.color;
    swatch.setAttribute('aria-hidden', 'true');
    row.append(swatch, chartElement('span', 'pie-label', group.label),
      chartElement('strong', 'pie-share', percent.format(group.count / total)),
      chartElement('small', 'pie-count', group.count + ' 次'));
    legend.append(row);
  }
  if (stops.length === 1) pie.style.backgroundColor = groups.find(group => group.count > 0).color;
  else pie.style.backgroundImage = 'conic-gradient(' + stops.join(',') + ')';
  const caption = chartElement('figcaption', '', '近 24 小时 · ' + total + ' 次读数 · ' + unit);
  figure.append(pie, legend, caption);
  host.replaceChildren(figure);
}

export function renderDeviceInsights(estimateHost, rangeHost, data, formatDateTime) {
  renderEstimates(estimateHost, data.estimates, formatDateTime);
  renderDistribution(rangeHost, data.trend, data.glucoseStatus);
}

export function mountInsulinActivity(host, estimate, formatTime) {
  host.replaceChildren();
  if (estimate?.status !== 'estimated' || !estimate.points?.length) {
    const message = estimate?.status === 'missing-duration' ? '缺少胰岛素作用时长' : '暂无可用的剂量记录';
    host.append(chartElement('p', 'effect-note', message));
    return () => {};
  }
  const chart = document.createElement('canvas');
  chart.className = 'effect-canvas';
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', '已记录剂量的估算胰岛素作用强度，单位 U/min');
  const readout = document.createElement('p');
  readout.className = 'effect-readout';
  const legend = chartElement('div', 'effect-legend');
  legend.append(chartElement('span', 'activity-past', '估算作用'), chartElement('span', 'activity-future', '预计余效'));
  host.append(readout, chart, legend);
  const {points, now} = estimate;
  const start = points[0].at, end = points.at(-1).at;
  const ceiling = Math.max(0.001, Math.ceil(Math.max(...points.map(point => point.activity)) * 1000) / 1000);
  const current = points.find(point => point.at === now);
  let cursor = current;
  const format = point => (point.at === now ? '现在' : formatTime(point.at)) + ' · ' +
    point.activity.toFixed(3) + ' U/min';
  if (current) readout.textContent = format(current);
  let layoutW = 0;
  let layoutH = 0;
  let layoutDpr = 0;
  let baseCanvas = null;
  let baseDirty = true;
  let cachedGeom = null;

  function ensureSize() {
    const {width, height} = chart.getBoundingClientRect();
    if (!width || !height) return false;
    const ratio = devicePixelRatio || 1;
    const targetW = Math.round(width * ratio);
    const targetH = Math.round(height * ratio);
    if (targetW !== chart.width || targetH !== chart.height || layoutW !== width || layoutH !== height || layoutDpr !== ratio) {
      layoutW = width;
      layoutH = height;
      layoutDpr = ratio;
      chart.width = targetW;
      chart.height = targetH;
      baseCanvas ??= document.createElement('canvas');
      baseCanvas.width = targetW;
      baseCanvas.height = targetH;
      baseDirty = true;
    }
    return true;
  }

  function rebuildBase() {
    if (!baseCanvas || !layoutW || !layoutH) return;
    const ctx = baseCanvas.getContext('2d');
    ctx.setTransform(layoutDpr, 0, 0, layoutDpr, 0, 0);
    ctx.clearRect(0, 0, layoutW, layoutH);
    ctx.font = '12px "Sweet Kai", KaiTi, serif';
    ctx.textBaseline = 'middle';
    const left = 44, right = layoutW - 14, top = 12, bottom = layoutH - 25;
    const x = at => left + (at - start) / (end - start) * (right - left);
    const y = value => bottom - value / ceiling * (bottom - top);
    ctx.fillStyle = '#f5f2fb';
    ctx.fillRect(x(now), top, right - x(now), bottom - top);
    ctx.textAlign = 'right';
    ctx.fillStyle = color.text;
    for (const tick of [0, ceiling / 2, ceiling]) {
      ctx.strokeStyle = color.grid;
      ctx.beginPath(); ctx.moveTo(left, y(tick)); ctx.lineTo(right, y(tick)); ctx.stroke();
      ctx.fillText(tick.toFixed(3), left - 6, y(tick));
    }
    const trace = series => {
      ctx.beginPath();
      for (const [i, p] of series.entries()) {
        if (i) ctx.lineTo(x(p.at), y(p.activity));
        else ctx.moveTo(x(p.at), y(p.activity));
      }
      ctx.stroke();
    };
    ctx.lineWidth = 2.3;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = color.insulin;
    trace(points.filter(p => p.at <= now));
    ctx.setLineDash([5, 4]); trace(points.filter(p => p.at >= now)); ctx.setLineDash([]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#b2a4cc';
    ctx.beginPath(); ctx.moveTo(x(now), top); ctx.lineTo(x(now), bottom); ctx.stroke();
    const nowHalfWidth = ctx.measureText('现在').width / 2;
    for (const [at, label, align] of [[start, formatTime(start), 'left'], [now, '现在', 'center'], [end, formatTime(end), 'right']]) {
      const gap = Math.abs(x(now) - x(at));
      if (at !== now && gap < nowHalfWidth + ctx.measureText(label).width + 4) continue;
      ctx.textAlign = align;
      ctx.fillText(label, x(at), layoutH - 9);
    }
    cachedGeom = {left, right, x, y};
    baseDirty = false;
  }

  function draw() {
    if (baseDirty || !baseCanvas || !cachedGeom) {
      if (!ensureSize()) return;
      if (baseDirty || !cachedGeom) rebuildBase();
    }
    if (!baseCanvas || !cachedGeom) return;
    const ctx = chart.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, chart.width, chart.height);
    ctx.drawImage(baseCanvas, 0, 0);
    if (cursor) {
      ctx.setTransform(layoutDpr, 0, 0, layoutDpr, 0, 0);
      ctx.fillStyle = color.insulin;
      ctx.beginPath(); ctx.arc(cachedGeom.x(cursor.at), cachedGeom.y(cursor.activity), 3.3, 0, Math.PI * 2); ctx.fill();
      readout.textContent = format(cursor);
    }
  }

  let drawRaf = 0;
  const scheduleDraw = (needsBase = false) => {
    if (needsBase) baseDirty = true;
    if (drawRaf) return;
    drawRaf = requestAnimationFrame(() => { drawRaf = 0; draw(); });
  };
  const pickAtOffset = offsetX => {
    const plotW = (layoutW || chart.clientWidth) - 58;
    if (plotW <= 0) return;
    const at = start + (offsetX - 44) / plotW * (end - start);
    const next = points.reduce((best, p) => Math.abs(p.at - at) < Math.abs(best.at - at) ? p : best, points[0]);
    if (next === cursor) return;
    cursor = next;
    scheduleDraw(false);
  };
  let touchState = null;
  chart.onpointerdown = event => {
    if (event.pointerType === 'mouse') {
      pickAtOffset(event.offsetX);
      return;
    }
    const rect = chart.getBoundingClientRect();
    touchState = {pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, rect, locked: false};
  };
  chart.onpointermove = event => {
    if (event.pointerType === 'mouse') {
      pickAtOffset(event.offsetX);
      return;
    }
    if (!touchState || event.pointerId !== touchState.pointerId) return;
    const dx = event.clientX - touchState.startX;
    const dy = event.clientY - touchState.startY;
    if (!touchState.locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.1) { touchState = null; return; }
      if (Math.abs(dx) >= 6 && Math.abs(dx) >= Math.abs(dy)) {
        touchState.locked = true;
        try { chart.setPointerCapture?.(event.pointerId); } catch {}
      }
    }
    if (touchState.locked) {
      event.preventDefault?.();
      pickAtOffset(Math.max(0, Math.min(touchState.rect.width, event.clientX - touchState.rect.left)));
    }
  };
  const endTouch = event => {
    if (!touchState || event.pointerId !== touchState.pointerId) return;
    if (!touchState.locked && event.type === 'pointerup') {
      pickAtOffset(Math.max(0, Math.min(touchState.rect.width, event.clientX - touchState.rect.left)));
    }
    try { chart.releasePointerCapture?.(event.pointerId); } catch {}
    touchState = null;
  };
  chart.onpointerup = endTouch;
  chart.onpointercancel = endTouch;
  chart.onpointerleave = event => {
    if (event.pointerType === 'mouse' && cursor !== current) { cursor = current; scheduleDraw(false); }
  };
  const observer = new ResizeObserver(() => scheduleDraw(true));
  observer.observe(chart);
  draw();
  return () => { cancelAnimationFrame(drawRaf); observer.disconnect(); };
}

export function mountDeviceChart(host, trend, formatTime, formatDateTime, range, metadata = {}, toolName = name => name || '设备指令') {
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  let hours = Number(range.value) || 8;
  let cursor = null;
  let bolusExpanded = false;
  let selectedBolusKey = null;
  range.disabled = false;

  const wsRange = metadata.glucoseRange && Number.isFinite(metadata.glucoseRange.minMmolL) && Number.isFinite(metadata.glucoseRange.maxMmolL)
    ? {low: Number(metadata.glucoseRange.minMmolL), high: Number(metadata.glucoseRange.maxMmolL)}
    : null;
  const trendTarget = trend.target && Number.isFinite(trend.target.low) && Number.isFinite(trend.target.high) && trend.target.high > trend.target.low
    ? {low: Number(trend.target.low), high: Number(trend.target.high)}
    : null;
  const userTarget = wsRange ?? trendTarget ?? {low: 4.0, high: 8.0};
  const rangeLow = userTarget.low > 0 ? userTarget.low : 4.0;
  const rangeHigh = userTarget.high > rangeLow ? userTarget.high : 8.0;
  const target = {low: rangeLow, high: rangeHigh};

  // 1. Ottai-inspired Live Glucose Hero Banner
  const hero = make('div', '', 'ottai-hero');
  const heroTop = make('div', '', 'ottai-hero-top');
  const sampledAt = make('time', '', 'ottai-hero-time');
  const sourcePill = make('span', '', 'ottai-hero-source');
  heroTop.append(sampledAt, sourcePill);

  const heroMain = make('div', '', 'ottai-hero-main');
  const value = make('strong', '—', 'ottai-hero-value');
  const arrowSlot = make('span', '', 'ottai-hero-arrow');
  const unitStack = make('div', '', 'ottai-hero-unit-stack');
  const unit = make('span', 'mmol/L', 'ottai-hero-unit');
  const deltaBadge = make('span', '', 'ottai-hero-delta');
  unitStack.append(unit, deltaBadge);
  heroMain.append(value, arrowSlot, unitStack);

  const heroForecast = make('div', '', 'ottai-hero-forecast');
  heroForecast.hidden = true;
  heroForecast.title = '基于近期 Tube ±0.30 连通块的 60 分钟局部趋势外推（突变由助手结合上下文归因）';
  const heroPills = make('div', '', 'ottai-hero-pills');
  heroPills.hidden = true;
  hero.append(heroTop, heroMain, heroPills, heroForecast);

  // 2. Ottai-style Segmented Time Range Switcher (synced with #trend-range)
  const rangeBar = make('div', '', 'ottai-range-bar');
  rangeBar.setAttribute('role', 'tablist');
  rangeBar.setAttribute('aria-label', '选择查看时段');
  const rangeButtons = [];
  for (const [h, label] of [[3, '3小时'], [8, '8小时'], [12, '12小时'], [24, '24小时'], [48, '2天'], [72, '3天']]) {
    const btn = make('button', label, 'ottai-range-btn');
    btn.type = 'button';
    btn.dataset.hours = String(h);
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(h === hours));
    btn.onclick = () => {
      if (hours === h) return;
      hours = h;
      range.value = String(h);
      syncRangeButtons();
      clearSelection();
      updateList();
      draw(true);
    };
    rangeButtons.push(btn);
    rangeBar.append(btn);
  }
  function syncRangeButtons() {
    for (const btn of rangeButtons) {
      const active = Number(btn.dataset.hours) === hours;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }
  syncRangeButtons();

  // 3. Plot Canvas + Docked Crosshair Readout Bar + Legend
  const canvas = make('canvas', '血糖曲线、未来预期走势与操作记录时间图', 'trend-canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '血糖曲线、未来预期走势与操作记录时间图');
  const plot = make('div', '', 'trend-plot ottai-plot');
  const scrubBar = make('div', '', 'ottai-scrub-bar');
  const caption = make('p', '', 'trend-caption ottai-caption is-idle');
  const scrubClearBtn = make('button', '×', 'ottai-scrub-clear');
  scrubClearBtn.type = 'button';
  scrubClearBtn.setAttribute('aria-label', '取消固定读数');
  scrubClearBtn.hidden = true;
  scrubClearBtn.onclick = () => {
    clearSelection();
    scheduleDraw(false);
  };
  scrubBar.append(caption, scrubClearBtn);
  const oldCanvas = host.querySelector('.trend-canvas');
  let selection = oldCanvas?.dataset.at ? {at: Number(oldCanvas.dataset.at), series: oldCanvas.dataset.series} : null;
  plot.append(scrubBar, canvas);

  const SHOW_PRIOR_KEY = 'sweet-show-prior-days';
  let showPriorDays = true;
  try { showPriorDays = localStorage.getItem(SHOW_PRIOR_KEY) !== '0'; } catch {}
  let cachedPredKey = '';
  let cachedPred = null;
  function resolveForecastHorizon() {
    const latestAt = trend.points.at(-1)?.at ?? trend.endAt;
    if (Number.isFinite(latestAt) && Number.isFinite(metadata.nextWakeAt) && metadata.nextWakeAt > latestAt) {
      const rawMin = Math.round((metadata.nextWakeAt - latestAt) / minute);
      if (rawMin >= 10 && rawMin <= 20) {
        return {minutes: rawMin, targetAt: metadata.nextWakeAt, alignedToWake: true};
      }
    }
    return {minutes: 20, targetAt: Number.isFinite(latestAt) ? latestAt + 20 * minute : null, alignedToWake: false};
  }

  // Ottai-style "昨日 / 前日 + 近3日对比" compact bar right above the chart
  const compareBar = make('div', '', 'ottai-compare-bar');
  const compareLegend = make('div', '', 'ottai-compare-legend');
  const yestSwatch = make('span', '昨日', 'ottai-prior-swatch is-yesterday');
  const dayBeforeSwatch = make('span', '前日', 'ottai-prior-swatch is-daybefore');
  compareLegend.append(yestSwatch, dayBeforeSwatch);
  const priorToggleLabel = make('label', '', 'ottai-switch-label');
  const priorCheckbox = document.createElement('input');
  priorCheckbox.type = 'checkbox';
  priorCheckbox.className = 'ottai-switch-input';
  priorCheckbox.checked = showPriorDays;
  priorCheckbox.onchange = () => {
    showPriorDays = priorCheckbox.checked;
    try { localStorage.setItem(SHOW_PRIOR_KEY, showPriorDays ? '1' : '0'); } catch {}
    lastCaptionAt = null;
    draw(true);
  };
  const switchTrack = make('span', '', 'ottai-switch-track');
  priorToggleLabel.append(make('span', '近3日对比'), priorCheckbox, switchTrack);
  compareBar.append(compareLegend, priorToggleLabel);

  function getPredicted() {
    const horizon = resolveForecastHorizon();
    const fMin = horizon.minutes;
    const lastPt = trend.points.at(-1);
    const key = `${trend.endAt}:${fMin}:${horizon.alignedToWake ? 'w' : 'd'}:${trend.points.length}:${lastPt?.at ?? ''}:${lastPt?.mmolL ?? ''}`;
    if (key === cachedPredKey) return cachedPred;
    cachedPredKey = key;
    cachedPred = computeTrendForecast({
      points: trend.points,
      endAt: trend.endAt,
      futureMinutes: fMin,
      stepMinutes: 5,
    });
    return cachedPred;
  }

  // 4. Ottai-style Dynamic Range Summary Card (TIR Ring + Max/Min/Fluctuation/Mean)
  const statsCard = make('section', '', 'ottai-stats-card');
  statsCard.setAttribute('aria-label', '时段血糖统计');

  // 4.2 Ottai-style Full Stats Overview Card (5-tier distribution donut + rounded stat tiles for mobile Stats view)
  const statsOverviewCard = make('section', '', 'ottai-stats-overview');
  statsOverviewCard.setAttribute('aria-label', '血糖概览与五档分布');

  // 4.5 Operation Count / Total Dose Donut Pie & Correctness Score Card
  let pieMode = 'ops'; // 'ops' | 'dose'
  const opAnalyticsCard = make('section', '', 'op-analytics-card');
  opAnalyticsCard.setAttribute('aria-label', '操作次数、注射剂量与正确性评分');

  // 5. Simple Scannable Bolus History List Card
  const bolusCard = make('section', '', 'bolus-history-card');
  bolusCard.setAttribute('aria-label', '大剂量输注历史');

  const restoreFocus = document.activeElement === oldCanvas ? canvas : null;
  host.replaceChildren(hero, rangeBar, compareBar, plot, statsCard, statsOverviewCard, opAnalyticsCard, bolusCard);

  const visible = rows => rows.filter(row => row.at >= trend.endAt - hours * hour && row.at <= trend.endAt);
  let allBolusItems = [];

  function renderRangeStats(points) {
    renderRangeStatsCard(statsCard, {points, hours, rangeLow, rangeHigh, estimates: metadata.estimates ?? null});
    renderStatsOverviewCard(statsOverviewCard, {points, hours, rangeLow, rangeHigh, formatTime});
  }

  function renderOperationAnalytics() {
    renderOperationAnalyticsCard(opAnalyticsCard, {
      trend,
      metadata,
      hours,
      rangeLow,
      rangeHigh,
      pieMode,
      formatTime,
      onModeChange: nextMode => {
        pieMode = nextMode;
        renderOperationAnalytics();
      },
      onTraceAgentAction: metadata.onTraceAgentAction,
    });
  }

  function renderBolusHistory() {
    allBolusItems = renderBolusHistoryCard(bolusCard, {
      trend,
      metadata,
      selectedBolusKey,
      bolusExpanded,
      formatTime,
      formatDateTime,
      onTraceAgentAction: metadata.onTraceAgentAction,
      onSelectBolus: row => {
        selectedBolusKey = selectedBolusKey === row.key ? null : row.key;
        if (selectedBolusKey && row.at < trend.endAt - hours * hour && hours < 24) {
          hours = 24;
          range.value = '24';
          syncRangeButtons();
          updateList();
        } else {
          renderBolusHistory();
        }
        draw(true);
        if (selectedBolusKey) plot.scrollIntoView({behavior: 'smooth', block: 'nearest'});
      },
      onToggleExpand: () => {
        bolusExpanded = !bolusExpanded;
        renderBolusHistory();
      },
    });
  }

  function updateList() {
    const start = trend.endAt - hours * hour;
    const points = visible(trend.points);
    const pred = points.length >= 2 ? getPredicted(start) : null;

    const latest = points.at(-1);
    canvas.tabIndex = latest ? 0 : -1;
    canvas.setAttribute('role', latest ? 'slider' : 'img');
    canvas.setAttribute('aria-label', latest ? '按时间浏览血糖与预期读数' : '当前时段没有血糖读数');
    if (latest) {
      canvas.setAttribute('aria-valuemin', '1');
      canvas.setAttribute('aria-valuemax', String(points.length));
      canvas.setAttribute('aria-valuenow', String(points.length));
      canvas.setAttribute('aria-valuetext', formatDateTime(latest.at) + ' · ' + latest.mmolL.toFixed(1) + ' mmol/L');
    } else {
      for (const attr of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext']) canvas.removeAttribute(attr);
    }

    value.textContent = latest ? latest.mmolL.toFixed(1) : '—';
    unit.hidden = !latest;
    const zone = latest ? (latest.mmolL < rangeLow ? 'low' : latest.mmolL > Math.max(13.0, rangeHigh) ? 'high' : latest.mmolL > rangeHigh ? 'elevated' : 'normal') : 'none';
    hero.dataset.zone = zone;

    const cgmTrend = latest ? computeGlucoseTrend(trend.points, trend.endAt) : null;
    const prevPt = points.length >= 2 ? points[points.length - 2] : null;
    const stepDelta = latest && prevPt && (latest.at - prevPt.at <= 15 * minute) ? latest.mmolL - prevPt.mmolL : null;
    if (latest) {
      arrowSlot.replaceChildren(renderTrendArrowSvg(cgmTrend));
      arrowSlot.title = cgmTrend
        ? `${cgmTrend.label} · 约 ${formatSigned(cgmTrend.deltaPer15Min, 1)} / 15分`
        : '趋势待定';
      if (cgmTrend) {
        const sym = cgmTrend.deltaPer15Min > 0.05 ? '▲' : cgmTrend.deltaPer15Min < -0.05 ? '▼' : '•';
        deltaBadge.textContent = `${sym} ${Math.abs(cgmTrend.deltaPer15Min).toFixed(1)}/15分 · ${cgmTrend.short}`;
      } else if (stepDelta != null) {
        const sym = stepDelta > 0.05 ? '▲' : stepDelta < -0.05 ? '▼' : '•';
        deltaBadge.textContent = `${sym} ${Math.abs(stepDelta).toFixed(1)}`;
      } else {
        deltaBadge.textContent = '';
      }
    } else {
      arrowSlot.replaceChildren();
      deltaBadge.textContent = '';
    }

    const srcName = {relay: '中转站', nightscout: 'Nightscout'}[metadata.glucoseSource] || '';
    const devLabel = metadata.deviceProfile?.displayName || '';
    const pumpState = metadata.equipment?.pump?.connected === true ? '泵已连' : metadata.equipment?.pump?.connected === false ? '泵离线' : '';
    const topBadge = [devLabel && devLabel !== metadata.deviceId ? devLabel : '', pumpState, srcName].filter(Boolean).join(' · ');
    sourcePill.textContent = topBadge;
    sourcePill.hidden = !topBadge;
    sampledAt.textContent = latest ? formatDateTime(latest.at) :
      metadata.glucoseStatus === 'unavailable' ? '血糖数据暂不可用' : '时段内暂无读数';
    if (latest) sampledAt.dateTime = new Date(latest.at).toISOString();
    else sampledAt.removeAttribute('datetime');

    // Update Hero live IOB / COB pills + Tube ±0.30 connected-block & next-wake trend pill
    const iobSample = metadata.estimates?.iob;
    const cobSample = metadata.estimates?.cob;
    const heroPillEls = [];
    if (Number.isFinite(iobSample?.value)) {
      const p = make('span', '', 'ottai-hero-pill');
      p.append(make('small', 'IOB', 'ottai-hero-pill-k'), make('strong', `${iobSample.value.toFixed(2)} U`, 'ottai-hero-pill-v'));
      heroPillEls.push(p);
    }
    if (Number.isFinite(cobSample?.value)) {
      const p = make('span', '', 'ottai-hero-pill');
      p.append(make('small', 'COB', 'ottai-hero-pill-k'), make('strong', `${Math.round(cobSample.value)} g`, 'ottai-hero-pill-v'));
      heroPillEls.push(p);
    }
    if (points.length >= 2) {
      const vals = points.map(p => p.mmolL);
      const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
      if (mean > 0) {
        const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length);
        const cv = (100 * sd) / mean;
        const p = make('span', '', 'ottai-hero-pill');
        p.append(make('small', 'CV', 'ottai-hero-pill-k'), make('strong', `${cv.toFixed(1)}%`, 'ottai-hero-pill-v'));
        heroPillEls.push(p);
      }
    }
    heroPills.replaceChildren(...heroPillEls);
    heroPills.hidden = !heroPillEls.length;

    const fPts = pred?.futurePoints ?? [];
    if (latest && fPts.length >= 2) {
      const horizon = resolveForecastHorizon();
      const fEnd = fPts.at(-1);
      const vHr = pred?.tangent?.v0PerHr;
      const items = [];
      if (Number.isFinite(vHr)) {
        const slopeChip = make('span', '', 'hero-fc-chip');
        const dir = vHr >= 0.6 ? 'up' : vHr <= -0.6 ? 'down' : 'flat';
        slopeChip.append(makeLineIcon(dir, 12), make('span', `${formatSigned(vHr, 1)}/h`));
        items.push(slopeChip);
      }
      if (fEnd) {
        const endChip = make('span', '', 'hero-fc-chip');
        endChip.append(
          makeLineIcon('clock', 12),
          make('span', horizon.alignedToWake ? `${formatTime(fEnd.at)} ${fEnd.mmolL.toFixed(1)}` : `+${horizon.minutes}m ${fEnd.mmolL.toFixed(1)}`),
        );
        items.push(endChip);
      }
      heroForecast.replaceChildren(...items);
      heroForecast.hidden = !items.length;
    } else {
      heroForecast.hidden = true;
    }

    renderRangeStats(points);
    renderOperationAnalytics();
    renderBolusHistory();
    lastCaptionAt = null;
    if (!selection && !cursor) {
      renderIdleCaption();
      scrubBar.classList.remove('is-active');
      scrubClearBtn.hidden = true;
    }
  }

  function renderIdleCaption() {
    caption.classList.add('is-idle');
    if (!visible(trend.points).length) {
      caption.replaceChildren();
      return;
    }
    const hint = make('span', '', 'scrub-idle-hint');
    hint.append(makeLineIcon('scrub', 13), make('span', '滑动查看'));
    caption.replaceChildren(hint);
  }

  range.onchange = () => {
    hours = Number(range.value) || 8;
    syncRangeButtons();
    clearSelection();
    updateList();
    draw(true);
  };

  let drawRaf = 0;
  let lastCaptionAt = null;
  let lastCaptionText = '';
  const replayFanCache = new Map();

  function getHistoricalFan(anchorPt) {
    if (!anchorPt || !Number.isFinite(anchorPt.at)) return null;
    if (replayFanCache.has(anchorPt.at)) return replayFanCache.get(anchorPt.at);

    // Strictly causal 20m simple linear extrapolation replay (consistent with live curve)
    let result = null;
    const t0 = anchorPt.at;
    const trendCurve = computeTrendForecast({
      points: trend.points.filter(p => p.at <= t0),
      endAt: t0,
      futureMinutes: 20,
      stepMinutes: 5,
    });
    const fPts = trendCurve.futurePoints ?? [];
    if (fPts.length >= 2) {
      result = {
        source: 'trend',
        label: '20分线性回放',
        anchorAt: t0,
        anchorBg: anchorPt.mmolL,
        fitPoints: trendCurve.fitPoints ?? [],
        tubePoints: trendCurve.tubePoints ?? [],
        tubeEps: trendCurve.tangent?.tubeEps ?? 0.30,
        runMin: Math.round(trendCurve.trendRun?.runMin ?? 0),
        vHr: trendCurve.tangent?.v0PerHr ?? null,
        points: fPts.map(p => ({
          at: p.at,
          dtMin: Math.round((p.at - t0) / minute),
          mmolL: p.mmolL,
        })),
      };
    }

    if (replayFanCache.size >= 160) {
      replayFanCache.delete(replayFanCache.keys().next().value);
    }
    replayFanCache.set(anchorPt.at, result);
    return result;
  }

  let layoutW = 0;
  let layoutH = 0;
  let layoutDpr = 0;
  let baseCanvas = null;
  let baseDirty = true;
  let cachedView = null;
  let destroyed = false;

  const segmentColor = v => (v < rangeLow ? '#e04848' : v > rangeHigh ? '#e08214' : '#1d7c64');

  const scheduleDraw = (needsBase = false) => {
    if (destroyed) return;
    if (needsBase) baseDirty = true;
    if (drawRaf) return;
    drawRaf = requestAnimationFrame(() => {
      drawRaf = 0;
      draw(false);
    });
  };

  function ensureCanvasSize() {
    const {width, height} = canvas.getBoundingClientRect();
    if (!width || !height) return false;
    const pixelRatio = window.devicePixelRatio || 1;
    const targetW = Math.round(width * pixelRatio);
    const targetH = Math.round(height * pixelRatio);
    if (targetW !== canvas.width || targetH !== canvas.height || layoutW !== width || layoutH !== height || layoutDpr !== pixelRatio) {
      layoutW = width;
      layoutH = height;
      layoutDpr = pixelRatio;
      canvas.width = targetW;
      canvas.height = targetH;
      baseCanvas ??= document.createElement('canvas');
      baseCanvas.width = targetW;
      baseCanvas.height = targetH;
      baseDirty = true;
    }
    return true;
  }

  function rebuildBaseLayer() {
    if (!baseCanvas || !layoutW || !layoutH) return;
    const width = layoutW;
    const height = layoutH;
    const ctx = baseCanvas.getContext('2d');
    ctx.setTransform(layoutDpr, 0, 0, layoutDpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = `10.5px ${CHART_FONT}`;
    ctx.textBaseline = 'middle';

    // Ottai-inspired clean layout: Y-axis ticks on the right, dedicated 24px top header strip,
    // and an aligned insulin bolus bar-chart sub-band directly below the glucose curve when injections exist.
    const left = 12, right = width - 34, top = 24;
    const start = trend.endAt - hours * hour;
    const points = visible(trend.points);
    const latestPt = points.at(-1);
    const pred = points.length >= 2 ? getPredicted(start) : null;
    const futurePts = pred?.futurePoints?.length >= 2 ? pred.futurePoints : [];
    const horizon = resolveForecastHorizon();
    const futureMs = futurePts.length >= 2 ? horizon.minutes * minute : 0;
    const axisEnd = futurePts.length >= 2 && latestPt
      ? Math.max(trend.endAt + futureMs, latestPt.at + futureMs)
      : trend.endAt;
    const x = at => left + (at - start) / Math.max(1, axisEnd - start) * (right - left);

    const hasBolusInWindow = allBolusItems.some(b =>
      b && Number.isFinite(b.at) && b.at >= start && b.at <= trend.endAt &&
      b.status !== 'failed' && Number.isFinite(b.insulinU) && b.insulinU > 0 &&
      (b.key === selectedBolusKey || !b.isSMB || b.insulinU >= 0.1),
    );
    const bolusPaneH = hasBolusInWindow ? 46 : 0;
    const bottom = height - 24 - bolusPaneH;
    const barTop = bottom + 6;
    const barBottom = height - 22;
    const bolusLayout = hasBolusInWindow
      ? buildBolusBarLayout(allBolusItems, {start, end: trend.endAt, left, right, x, barTop, barBottom, selectedBolusKey, hours})
      : {bars: [], maxBarU: 0, plotTop: barTop};

    const readings = points.map(row => row.mmolL);
    const futureVals = futurePts.map(row => row.mmolL);
    const yestAll = Array.isArray(trend.priorDays?.yesterday) ? trend.priorDays.yesterday : [];
    const dayBeforeAll = Array.isArray(trend.priorDays?.dayBefore) ? trend.priorDays.dayBefore : [];
    const hasPriorData = yestAll.length >= 2 || dayBeforeAll.length >= 2;
    compareBar.hidden = !hasPriorData || hours > 24;
    yestSwatch.hidden = yestAll.length < 2;
    dayBeforeSwatch.hidden = dayBeforeAll.length < 2;
    const yestVisible = showPriorDays && hasPriorData && hours <= 24 ? yestAll.filter(p => p.at >= start && p.at <= axisEnd) : [];
    const dayBeforeVisible = showPriorDays && hasPriorData && hours <= 24 ? dayBeforeAll.filter(p => p.at >= start && p.at <= axisEnd) : [];
    const priorVals = [
      ...yestVisible.map(p => p.mmolL),
      ...dayBeforeVisible.map(p => p.mmolL),
    ];
    const upper = Math.max(15, Math.ceil(Math.max(...readings, ...futureVals, ...priorVals, rangeHigh) / 5) * 5);
    const y = b => bottom - b / upper * (bottom - top);

    // 1. Target band + subtle Ottai left-edge threshold numbers
    const bandTop = y(rangeHigh);
    const bandBot = y(rangeLow);
    ctx.fillStyle = '#edf6f1';
    ctx.fillRect(left, bandTop, right - left, Math.max(0, bandBot - bandTop));

    // Future zone soft shading to the right of the latest actual point
    if (futurePts.length >= 2 && latestPt) {
      const nowX = x(latestPt.at);
      ctx.fillStyle = 'rgba(217, 119, 6, 0.05)';
      ctx.fillRect(nowX, top, Math.max(0, right - nowX), bottom - top);
    }

    // 2. Whisper-light horizontal gridlines + right-aligned Y-axis ticks
    ctx.textAlign = 'left';
    ctx.font = `500 10.5px ${CHART_FONT}`;
    const step = upper >= 20 ? 5 : upper >= 15 ? 5 : 2.5;
    for (let tick = 0; tick <= upper + 0.01; tick += step) {
      const line = y(tick);
      ctx.strokeStyle = '#edf3ef';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(left, line); ctx.lineTo(right, line); ctx.stroke();
      ctx.fillStyle = '#85988e';
      ctx.fillText(String(Math.round(tick * 10) / 10), right + 6, line);
    }

    ctx.save();
    ctx.font = `600 10px ${CHART_FONT}`;
    ctx.textAlign = 'left';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    const hiY = Math.max(top + 6, bandTop - 7);
    const loY = Math.min(bottom - 6, bandBot + 8);
    ctx.strokeText(rangeHigh.toFixed(1), left + 3, hiY);
    ctx.fillStyle = '#c47b17';
    ctx.fillText(rangeHigh.toFixed(1), left + 3, hiY);
    ctx.strokeText(rangeLow.toFixed(1), left + 3, loY);
    ctx.fillStyle = '#cf4a4a';
    ctx.fillText(rangeLow.toFixed(1), left + 3, loY);
    ctx.restore();

    // 2.5 Prior days raw CGM curves (whisper-light so today's curve stays the hero)
    const drawPriorLine = (arr, stroke, lineWidth) => {
      if (!arr || arr.length < 2) return;
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.beginPath();
      for (let i = 0; i < arr.length; i++) {
        const p = arr[i];
        const prev = arr[i - 1];
        if (!prev || p.at - prev.at > gapLimit * 1.5) ctx.moveTo(x(p.at), y(p.mmolL));
        else ctx.lineTo(x(p.at), y(p.mmolL));
      }
      ctx.stroke();
      ctx.restore();
    };
    if (showPriorDays) {
      drawPriorLine(dayBeforeVisible, 'rgba(148, 163, 184, 0.25)', 1.05);
      drawPriorLine(yestVisible, 'rgba(100, 116, 139, 0.36)', 1.25);
    }

    // 3. Soft translucent fill under actual glucose curve + color-coded Ottai line segments
    if (points.length >= 2) {
      ctx.save();
      const grad = ctx.createLinearGradient(0, top, 0, bottom);
      grad.addColorStop(0, 'rgba(29, 124, 100, 0.12)');
      grad.addColorStop(1, 'rgba(29, 124, 100, 0.01)');
      ctx.fillStyle = grad;
      let segStart = 0;
      for (let i = 1; i <= points.length; i++) {
        const isEnd = i === points.length || points[i].at - points[i - 1].at > gapLimit;
        if (isEnd) {
          if (i - segStart >= 2) {
            ctx.beginPath();
            ctx.moveTo(x(points[segStart].at), bottom);
            for (let k = segStart; k < i; k++) ctx.lineTo(x(points[k].at), y(points[k].mmolL));
            ctx.lineTo(x(points[i - 1].at), bottom);
            ctx.closePath();
            ctx.fill();
          }
          segStart = i;
        }
      }
      ctx.restore();
    }

    ctx.lineWidth = 2.2;
    ctx.lineJoin = ctx.lineCap = 'round';
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const cur = points[i];
      if (cur.at - prev.at > gapLimit) continue;
      ctx.strokeStyle = segmentColor((prev.mmolL + cur.mmolL) / 2);
      ctx.beginPath();
      ctx.moveTo(x(prev.at), y(prev.mmolL));
      ctx.lineTo(x(cur.at), y(cur.mmolL));
      ctx.stroke();
    }

    // 4. Live Forward Prediction Curve branching tangentially off the latest CGM point -> Future!
    if (futurePts.length >= 2 && latestPt) {
      const nowX = x(latestPt.at);
      const fEnd = futurePts.at(-1);
      const endMin = Math.round((fEnd.at - latestPt.at) / minute);

      // Smooth quadratic midpoint path helper (renders C1 tangent curves without polygonal kinks)
      const traceSmooth = (coords, moveFirst = true) => {
        if (!coords.length) return;
        if (moveFirst) ctx.moveTo(coords[0][0], coords[0][1]);
        else ctx.lineTo(coords[0][0], coords[0][1]);
        if (coords.length === 2) {
          ctx.lineTo(coords[1][0], coords[1][1]);
          return;
        }
        for (let i = 1; i < coords.length - 1; i++) {
          const mx = (coords[i][0] + coords[i + 1][0]) / 2;
          const my = (coords[i][1] + coords[i + 1][1]) / 2;
          ctx.quadraticCurveTo(coords[i][0], coords[i][1], mx, my);
        }
        const last = coords[coords.length - 1];
        ctx.lineTo(last[0], last[1]);
      };

      // Vertical "现在" divider + curve-free top header strip (y = 11, strictly above top = 24!)
      ctx.save();
      ctx.strokeStyle = 'rgba(130, 150, 140, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(nowX, top); ctx.lineTo(nowX, hasBolusInWindow ? barBottom : bottom); ctx.stroke();
      ctx.setLineDash([]);

      const summaryText = horizon.alignedToWake
        ? `${formatTime(fEnd.at)} ${fEnd.mmolL.toFixed(1)}`
        : `+${endMin}m ${fEnd.mmolL.toFixed(1)}`;
      ctx.font = `600 10.5px ${CHART_FONT}`;
      const sumW = ctx.measureText(summaryText).width;
      const sumLeft = right - sumW - 4;
      const nowLabelX = Math.min(nowX, sumLeft - 18);
      ctx.fillStyle = '#7c9085';
      ctx.font = `500 10px ${CHART_FONT}`;
      ctx.textAlign = 'center';
      ctx.fillText('现在', Math.max(left + 14, nowLabelX), 11);

      ctx.font = `600 10.5px ${CHART_FONT}`;
      ctx.fillStyle = '#b96914';
      ctx.textAlign = 'right';
      ctx.fillText(summaryText, right - 2, 11);
      ctx.restore();

      // Clean dashed amber 20m linear projection off the latest CGM point (zero noisy overlays on actual curve)
      const meanCoords = futurePts.map(p => [x(p.at), y(p.mmolL)]);
      ctx.save();
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 2;
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.setLineDash([4.5, 3.5]);
      ctx.beginPath();
      traceSmooth(meanCoords, true);
      ctx.stroke();
      ctx.setLineDash([]);

      // Unobtrusive hollow endpoint dot on the short-range linear line
      ctx.beginPath(); ctx.arc(x(fEnd.at), y(fEnd.mmolL), 3.3, 0, 2 * Math.PI);
      ctx.fillStyle = '#fff'; ctx.fill();
      ctx.strokeStyle = '#d97706'; ctx.lineWidth = 1.9; ctx.stroke();
      ctx.restore();
    }

    // Latest CGM glowing anchor dot
    if (latestPt) {
      const lx = x(latestPt.at);
      const ly = y(latestPt.mmolL);
      const col = segmentColor(latestPt.mmolL);
      ctx.save();
      ctx.beginPath(); ctx.arc(lx, ly, 6.5, 0, 2 * Math.PI);
      ctx.fillStyle = col + '26'; ctx.fill();
      ctx.beginPath(); ctx.arc(lx, ly, 3.8, 0, 2 * Math.PI);
      ctx.fillStyle = col; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
      ctx.restore();
    }

    // 5. X-axis time ticks across [start, axisEnd]
    ctx.fillStyle = '#85988e';
    ctx.font = `500 10.5px ${CHART_FONT}`;
    const intervals = right - left < 180 ? 2 : 3;
    const formatTick = at => {
      if (hours < 36) return formatTime(at);
      const d = new Date(at + 8 * 3_600_000);
      const mm = d.getUTCMonth() + 1;
      const dd = d.getUTCDate();
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mi = String(d.getUTCMinutes()).padStart(2, '0');
      return `${mm}/${dd} ${hh}:${mi}`;
    };
    for (let i = 0; i <= intervals; i++) {
      const at = start + i * (axisEnd - start) / intervals;
      ctx.textAlign = i === 0 ? 'left' : i === intervals ? 'right' : 'center';
      ctx.fillText(formatTick(at), x(at), height - 9);
    }

    // 6. Clean micro-dots directly ON the curve + aligned insulin dose bar chart underneath!
    const curveValueAt = at => {
      if (!points.length) return null;
      let prev = null;
      let next = null;
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (p.at <= at) prev = p;
        if (p.at >= at) { next = p; break; }
      }
      if (prev && next) {
        if (prev.at === next.at) return prev.mmolL;
        if (next.at - prev.at <= gapLimit) {
          return prev.mmolL + (next.mmolL - prev.mmolL) * ((at - prev.at) / (next.at - prev.at));
        }
      }
      if (prev && at - prev.at <= gapLimit) return prev.mmolL;
      if (next && next.at - at <= gapLimit) return next.mmolL;
      return null;
    };

    if (bolusLayout.bars.length) {
      ctx.save();
      // Minimalist baseline + right-aligned U scale matching the glucose Y-axis above
      ctx.strokeStyle = '#e5ede8';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(left, barBottom); ctx.lineTo(right, barBottom); ctx.stroke();

      ctx.font = `500 9.5px ${CHART_FONT}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#92a49b';
      ctx.fillText(`${bolusLayout.maxBarU}U`, right + 6, bolusLayout.plotTop);
      ctx.fillText('0U', right + 6, barBottom);

      const drawRoundedBar = (rx, ry, rw, rh, rad) => {
        const r = Math.min(rad, rw / 2, rh);
        ctx.beginPath();
        ctx.moveTo(rx, ry + rh);
        ctx.lineTo(rx, ry + r);
        ctx.quadraticCurveTo(rx, ry, rx + r, ry);
        ctx.lineTo(rx + rw - r, ry);
        ctx.quadraticCurveTo(rx + rw, ry, rx + rw, ry + r);
        ctx.lineTo(rx + rw, ry + rh);
        ctx.closePath();
      };

      for (const bar of bolusLayout.bars) {
        const bg = curveValueAt(bar.item.at);
        // Only draw a subtle vertical stem when a bolus is actively selected (keeps resting chart crisp!)
        if (bar.isSelected && bg != null) {
          ctx.save();
          ctx.strokeStyle = bar.accent + '66';
          ctx.lineWidth = 1.2;
          ctx.setLineDash([2, 2.5]);
          ctx.beginPath();
          ctx.moveTo(bar.cx, y(bg) + 5);
          ctx.lineTo(bar.cx, bar.yTop - 11);
          ctx.stroke();
          ctx.restore();
        }
        drawRoundedBar(bar.x0, bar.yTop, bar.w, bar.h, 2.5);
        ctx.fillStyle = bar.isExt
          ? bar.accent + (bar.isSelected ? '66' : '38')
          : bar.accent + (bar.isSelected ? 'ff' : 'd8');
        ctx.fill();
        if (bar.isExt || bar.isSelected) {
          ctx.strokeStyle = bar.accent;
          ctx.lineWidth = bar.isSelected ? 1.4 : 1;
          ctx.stroke();
        }
        if (bar.showLabel) {
          ctx.font = `${bar.isSelected ? 700 : 600} 9.5px ${CHART_FONT}`;
          ctx.fillStyle = bar.accent;
          ctx.textAlign = 'center';
          const lx = Math.max(left + 13, Math.min(right - 13, bar.cx));
          ctx.fillText(bar.doseLabel, lx, bar.yTop - 5.5);
        }
      }
      ctx.restore();
    }

    for (const b of allBolusItems) {
      if (b.at < start || b.at > trend.endAt) continue;
      const isSelected = selectedBolusKey === b.key;
      // Only show micro-dots for non-trivial boluses (>=0.4U) or selected item
      if (!isSelected && b.isSMB && b.insulinU < 0.4) continue;
      const bg = curveValueAt(b.at);
      if (bg == null) continue;
      const ax = x(b.at);
      const ay = y(bg);
      const accent = b.actorKind === 'agent' ? '#1d7c64' : b.actorKind === 'loop' ? '#3b82f6' : '#7c65b3';
      ctx.save();
      if (isSelected) {
        ctx.beginPath(); ctx.arc(ax, ay, 8, 0, 2 * Math.PI);
        ctx.fillStyle = accent + '24'; ctx.fill();
      }
      ctx.beginPath(); ctx.arc(ax, ay, isSelected ? 4.4 : 3.0, 0, 2 * Math.PI);
      ctx.fillStyle = accent; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = isSelected ? 1.8 : 1.4; ctx.stroke();
      ctx.restore();
    }

    const allCandidates = points.map((p, idx) => ({
      at: p.at,
      mmolL: p.mmolL,
      isFuture: false,
      idx,
      prevPt: idx > 0 ? points[idx - 1] : null,
    })).concat(futurePts.slice(1).map(p => ({at: p.at, mmolL: p.mmolL, isFuture: true, idx: -1, prevPt: null})));

    cachedView = {
      left, right, top, bottom, barTop, barBottom, hasBolusInWindow, bolusBars: bolusLayout.bars,
      start, axisEnd, upper, x, y,
      points, futurePts, latestPt, yestVisible, dayBeforeVisible, allCandidates,
    };
    baseDirty = false;
  }

  function draw(forceBase = false) {
    if (forceBase) baseDirty = true;
    if (baseDirty || !baseCanvas || !cachedView) {
      if (!ensureCanvasSize()) return;
      if (baseDirty || !cachedView) rebuildBaseLayer();
    }
    if (!baseCanvas || !cachedView) return;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(baseCanvas, 0, 0);
    ctx.setTransform(layoutDpr, 0, 0, layoutDpr, 0, 0);

    const {
      left, right, top, bottom, barBottom, hasBolusInWindow, bolusBars = [],
      start, axisEnd, upper, x, y,
      points, latestPt, yestVisible, dayBeforeVisible, allCandidates,
    } = cachedView;

    // 7. Interactive hover / touch-scrub overlay across BOTH actual CGM points AND live future forecast points!
    let nearest;
    if (cursor) {
      const distance = row => Math.abs(x(row.at) - cursor.offsetX);
      nearest = allCandidates.reduce((best, row) => !best || distance(row) < distance(best) ? row : best, null);
      if (nearest && distance(nearest) >= 24) nearest = null;
      if (cursor.pin) {
        const samePin = selection && nearest && selection.at === nearest.at && selection.series === (nearest.isFuture ? 'future' : 'glucose');
        selection = (nearest && !samePin) ? {at: nearest.at, series: nearest.isFuture ? 'future' : 'glucose'} : null;
        cursor = null;
        if (!selection) nearest = null;
      }
    } else if (selection) {
      nearest = allCandidates.find(row => row.at === selection.at);
    }
    if (selection && !nearest && !cursor) selection = null;
    if (selection) {
      canvas.dataset.at = String(selection.at);
      canvas.dataset.series = selection.series;
    } else {
      delete canvas.dataset.at;
      delete canvas.dataset.series;
    }

    const activeActual = (nearest && !nearest.isFuture) ? nearest : points.at(-1);
    if (activeActual) {
      const idx = activeActual.idx >= 0 ? activeActual.idx : points.findIndex(p => p.at === activeActual.at);
      canvas.setAttribute('aria-valuenow', String(idx + 1));
      canvas.setAttribute('aria-valuetext', formatDateTime(activeActual.at) + ' · ' + activeActual.mmolL.toFixed(1) + ' mmol/L');
    }
    scrubClearBtn.hidden = !selection;
    scrubBar.classList.toggle('is-active', Boolean(nearest));
    if (!nearest) {
      if (lastCaptionAt !== null) { lastCaptionAt = null; lastCaptionText = ''; }
      renderIdleCaption();
      return;
    }
    caption.classList.remove('is-idle');

    // 7.5 Interactive Historical Tube Trend Replay (hover/click/scrub ANY historical point -> replay its 60m local trend!)
    let replayFan = null;
    if (!nearest.isFuture && latestPt && nearest.at <= latestPt.at - 5 * minute) {
      replayFan = getHistoricalFan(nearest);
    }

    const findActualNear = (arr, targetAt, maxMin = 6) => {
      if (!arr?.length) return null;
      let best = null;
      for (let i = 0; i < arr.length; i++) {
        const d = Math.abs(arr[i].at - targetAt);
        if (d <= maxMin * minute && (!best || d < best.d)) best = {d, pt: arr[i]};
      }
      return best ? best.pt : null;
    };

    if (replayFan && replayFan.points.length >= 2) {
      const fanPts = replayFan.points.filter(p => p.at >= start && p.at <= axisEnd);
      if (fanPts.length >= 2) {
        const traceSmoothFan = (coords, moveFirst = true) => {
          if (!coords.length) return;
          if (moveFirst) ctx.moveTo(coords[0][0], coords[0][1]);
          else ctx.lineTo(coords[0][0], coords[0][1]);
          if (coords.length === 2) { ctx.lineTo(coords[1][0], coords[1][1]); return; }
          for (let i = 1; i < coords.length - 1; i++) {
            const mx = (coords[i][0] + coords[i + 1][0]) / 2;
            const my = (coords[i][1] + coords[i + 1][1]) / 2;
            ctx.quadraticCurveTo(coords[i][0], coords[i][1], mx, my);
          }
          const lastC = coords[coords.length - 1];
          ctx.lineTo(lastC[0], lastC[1]);
        };

        const meanC = fanPts.map(p => [x(p.at), y(p.mmolL)]);

        ctx.save();
        ctx.beginPath();
        ctx.rect(left, top, right - left, bottom - top);
        ctx.clip();

        // Clean minimalist slate-emerald dashed 20m linear ray (no messy tube polygons on top of curve)
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 1.9;
        ctx.lineJoin = ctx.lineCap = 'round';
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        traceSmoothFan(meanC, true);
        ctx.stroke();
        ctx.setLineDash([]);

        // Single crisp +15m hollow target marker comparing linear extrapolation vs actual
        for (const hMin of [15]) {
          const targetAt = replayFan.anchorAt + hMin * minute;
          const predPt = fanPts.reduce((best, r) => !best || Math.abs(r.at - targetAt) < Math.abs(best.at - targetAt) ? r : best, null);
          if (!predPt || Math.abs(predPt.at - targetAt) > 6 * minute) continue;
          const actPt = findActualNear(points, predPt.at, 6);
          const px = x(predPt.at);
          const py = y(predPt.mmolL);
          if (actPt) {
            const ay = y(actPt.mmolL);
            ctx.strokeStyle = 'rgba(71, 85, 105, 0.42)';
            ctx.lineWidth = 1.1;
            ctx.setLineDash([2, 2]);
            ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px, ay); ctx.stroke();
            ctx.setLineDash([]);
            ctx.beginPath(); ctx.arc(px, ay, 2.8, 0, 2 * Math.PI);
            ctx.fillStyle = segmentColor(actPt.mmolL); ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.3; ctx.stroke();
          }
          ctx.beginPath(); ctx.arc(px, py, 2.9, 0, 2 * Math.PI);
          ctx.fillStyle = '#fff'; ctx.fill();
          ctx.strokeStyle = '#475569'; ctx.lineWidth = 1.6; ctx.stroke();
        }
        ctx.restore();
      }
    }

    const nearBolus = (!nearest.isFuture && bolusBars.length)
      ? bolusBars.reduce((best, bar) => {
        const dt = Math.abs(bar.item.at - nearest.at);
        const dx = Math.abs(bar.cx - x(nearest.at));
        if (dt > 10 * minute && dx > 12) return best;
        return !best || dt < Math.abs(best.item.at - nearest.at) ? bar : best;
      }, null)
      : null;

    const capKey = `${nearest.at}:${nearest.isFuture ? 'f' : 'a'}:${showPriorDays ? '1' : '0'}:${replayFan?.source ?? 'n'}:${nearBolus?.item.key ?? ''}`;
    if (lastCaptionAt !== capKey) {
      lastCaptionAt = capKey;
      const lookupNear = (arr, maxMin = 8) => {
        if (!arr.length) return null;
        let best = null;
        for (let i = 0; i < arr.length; i++) {
          const d = Math.abs(arr[i].at - nearest.at);
          if (d <= maxMin * minute && (!best || d < best.d)) best = {d, mmolL: arr[i].mmolL};
        }
        return best ? best.mmolL : null;
      };
      const yVal = showPriorDays ? lookupNear(yestVisible) : null;
      const dbVal = showPriorDays ? lookupNear(dayBeforeVisible) : null;

      const row = make('span', '', 'scrub-readout-row');
      const timeStr = hours > 24 ? formatDateTime(nearest.at) : formatTime(nearest.at);
      row.append(make('span', timeStr, 'scrub-time'));

      const valEl = make('strong', nearest.mmolL.toFixed(1), 'scrub-val');
      valEl.style.color = nearest.isFuture ? '#d97706' : segmentColor(nearest.mmolL);
      row.append(valEl);

      if (nearest.isFuture && latestPt) {
        const aheadMin = Math.round((nearest.at - latestPt.at) / minute);
        const futChip = make('span', '', 'scrub-chip is-future');
        futChip.append(makeLineIcon('clock', 11), make('span', `+${aheadMin}m`));
        row.append(futChip);
      } else {
        if (nearest.prevPt && (nearest.at - nearest.prevPt.at <= 15 * minute)) {
          row.append(make('span', formatSigned(nearest.mmolL - nearest.prevPt.mmolL, 1), 'scrub-delta'));
        }
        if (nearBolus) {
          const bChip = make('span', '', `scrub-chip is-bolus is-${nearBolus.item.actorKind || 'manual'}`);
          const extSuffix = nearBolus.item.isExtended && nearBolus.item.durationMinutes ? `/${nearBolus.item.durationMinutes}m` : '';
          bChip.title = `${nearBolus.item.actorLabel || '注射'} · ${nearBolus.doseLabel}${extSuffix}`;
          bChip.append(makeLineIcon('syringe', 11), make('span', `${nearBolus.doseLabel}${extSuffix}`));
          row.append(bChip);
        }
        if (replayFan && Number.isFinite(replayFan.vHr) && Math.abs(replayFan.vHr) >= 0.6) {
          const sChip = make('span', '', 'scrub-chip');
          sChip.append(makeLineIcon(replayFan.vHr > 0 ? 'up' : 'down', 11), make('span', `${formatSigned(replayFan.vHr, 1)}/h`));
          row.append(sChip);
        }
        if (replayFan && replayFan.points.length >= 2) {
          const targetAt = replayFan.anchorAt + 15 * minute;
          const predPt = replayFan.points.reduce((best, r) => !best || Math.abs(r.at - targetAt) < Math.abs(best.at - targetAt) ? r : best, null);
          if (predPt && Math.abs(predPt.at - targetAt) <= 6 * minute) {
            const pChip = make('span', '', 'scrub-chip');
            pChip.append(makeLineIcon('clock', 11), make('span', `15m ${predPt.mmolL.toFixed(1)}`));
            row.append(pChip);
          }
        }
      }
      if (yVal != null || dbVal != null) {
        const pGroup = make('span', '', 'scrub-prior');
        if (yVal != null) {
          const item = make('span', '', 'scrub-prior-item');
          item.title = '昨日同期';
          item.append(make('i', '', 'scrub-dot is-yest'), make('span', yVal.toFixed(1)));
          pGroup.append(item);
        }
        if (dbVal != null) {
          const item = make('span', '', 'scrub-prior-item');
          item.title = '前日同期';
          item.append(make('i', '', 'scrub-dot is-daybefore'), make('span', dbVal.toFixed(1)));
          pGroup.append(item);
        }
        row.append(pGroup);
      }
      caption.replaceChildren(row);
    }
    const dotColor = nearest.isFuture ? '#d97706' : segmentColor(nearest.mmolL);
    ctx.strokeStyle = nearest.isFuture ? 'rgba(217, 119, 6, 0.45)' : 'rgba(29, 124, 100, 0.36)';
    ctx.lineWidth = 1.15;
    ctx.beginPath(); ctx.moveTo(x(nearest.at), top); ctx.lineTo(x(nearest.at), hasBolusInWindow ? barBottom : bottom); ctx.stroke();
    if (nearBolus) {
      ctx.save();
      ctx.fillStyle = nearBolus.accent;
      ctx.fillRect(nearBolus.x0, nearBolus.yTop, nearBolus.w, nearBolus.h);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.3;
      ctx.strokeRect(nearBolus.x0 - 0.5, nearBolus.yTop - 0.5, nearBolus.w + 1, nearBolus.h + 1);
      if (!nearBolus.showLabel) {
        ctx.font = `700 9.5px ${CHART_FONT}`;
        ctx.fillStyle = nearBolus.accent;
        ctx.textAlign = 'center';
        const lx = Math.max(left + 13, Math.min(right - 13, nearBolus.cx));
        ctx.fillText(nearBolus.doseLabel, lx, nearBolus.yTop - 5.5);
      }
      ctx.restore();
    }
    ctx.beginPath(); ctx.arc(x(nearest.at), y(nearest.mmolL), 7.5, 0, 2 * Math.PI);
    ctx.fillStyle = dotColor + '22'; ctx.fill();
    ctx.beginPath(); ctx.arc(x(nearest.at), y(nearest.mmolL), 4.4, 0, 2 * Math.PI);
    ctx.fillStyle = dotColor; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.9; ctx.stroke();
  }

  function clearSelection() {
    cursor = selection = null;
    delete canvas.dataset.at;
    delete canvas.dataset.series;
  }
  let touchScrub = null;
  let ignoreClickUntil = 0;
  canvas.onpointerdown = event => {
    if (event.pointerType === 'mouse') return;
    const rect = canvas.getBoundingClientRect();
    touchScrub = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      rect,
      locked: false,
    };
  };
  canvas.onpointermove = event => {
    if (event.pointerType === 'mouse') {
      cursor = {offsetX: event.offsetX, offsetY: event.offsetY};
      scheduleDraw(false);
      return;
    }
    if (!touchScrub || event.pointerId !== touchScrub.pointerId) return;
    const dx = event.clientX - touchScrub.startX;
    const dy = event.clientY - touchScrub.startY;
    if (!touchScrub.locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.1) {
        touchScrub = null;
        return;
      }
      if (Math.abs(dx) >= 6 && Math.abs(dx) >= Math.abs(dy)) {
        touchScrub.locked = true;
        try { canvas.setPointerCapture?.(event.pointerId); } catch {}
      }
    }
    if (touchScrub.locked) {
      event.preventDefault?.();
      const ox = Math.max(0, Math.min(touchScrub.rect.width, event.clientX - touchScrub.rect.left));
      const oy = Math.max(0, Math.min(touchScrub.rect.height, event.clientY - touchScrub.rect.top));
      cursor = {offsetX: ox, offsetY: oy};
      scheduleDraw(false);
    }
  };
  const finishTouchScrub = event => {
    if (!touchScrub || event.pointerId !== touchScrub.pointerId) return;
    if (touchScrub.locked && event.type === 'pointerup') {
      const ox = Math.max(0, Math.min(touchScrub.rect.width, event.clientX - touchScrub.rect.left));
      const oy = Math.max(0, Math.min(touchScrub.rect.height, event.clientY - touchScrub.rect.top));
      // Pin the scrubbed point on lift so the docked readout stays visible without thumb occlusion
      selection = null;
      cursor = {offsetX: ox, offsetY: oy, pin: true};
      ignoreClickUntil = Date.now() + 350;
      scheduleDraw(false);
    } else if (event.type === 'pointercancel') {
      cursor = null;
      scheduleDraw(false);
    }
    try { canvas.releasePointerCapture?.(event.pointerId); } catch {}
    touchScrub = null;
  };
  canvas.onpointerup = finishTouchScrub;
  canvas.onpointercancel = finishTouchScrub;
  canvas.onclick = event => {
    if (Date.now() < ignoreClickUntil) return;
    if (cachedView?.hasBolusInWindow && event.offsetY >= cachedView.bottom && event.offsetY <= cachedView.barBottom + 4) {
      const hitBar = (cachedView.bolusBars || []).reduce((best, bar) => {
        const dx = Math.abs(bar.cx - event.offsetX);
        if (dx > Math.max(14, bar.w / 2 + 6)) return best;
        return !best || dx < Math.abs(best.cx - event.offsetX) ? bar : best;
      }, null);
      if (hitBar) {
        selectedBolusKey = selectedBolusKey === hitBar.item.key ? null : hitBar.item.key;
        renderBolusHistory();
        draw(true);
        return;
      }
    }
    cursor = {offsetX: event.offsetX, offsetY: event.offsetY, pin: true};
    scheduleDraw(false);
  };
  canvas.onpointerleave = event => {
    if (event.pointerType === 'mouse') {
      cursor = null;
      scheduleDraw(false);
    }
  };
  canvas.onkeydown = event => {
    const points = cachedView?.points ?? visible(trend.points);
    if (!points.length || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = Number(canvas.getAttribute('aria-valuenow')) - 1;
    const next = {Home: 0, End: points.length - 1, ArrowLeft: current - 1, ArrowDown: current - 1,
      ArrowRight: current + 1, ArrowUp: current + 1}[event.key];
    cursor = null;
    selection = {series: 'glucose', at: points[Math.max(0, Math.min(next, points.length - 1))].at};
    scheduleDraw(false);
  };
  const observer = new ResizeObserver(() => scheduleDraw(true));
  observer.observe(canvas);
  document.fonts?.ready.then(() => scheduleDraw(true));
  updateList();
  draw(true);
  if (restoreFocus?.getClientRects().length) restoreFocus.focus({preventScroll: true});
  return () => { destroyed = true; cancelAnimationFrame(drawRaf); observer.disconnect(); range.onchange = null; };
}

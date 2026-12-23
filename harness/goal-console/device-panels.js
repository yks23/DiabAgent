import {bolusHistoryItems, computeOperationAnalytics} from './chart-activity.js?v=10';

const HOUR = 3_600_000;

function make(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function renderTirRingSvg(pct, zone) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 72 72');
  svg.setAttribute('width', '68');
  svg.setAttribute('height', '68');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ottai-tir-svg');

  const r = 28;
  const circ = 2 * Math.PI * r;
  const track = document.createElementNS(ns, 'circle');
  track.setAttribute('cx', '36');
  track.setAttribute('cy', '36');
  track.setAttribute('r', String(r));
  track.setAttribute('class', 'ottai-tir-track');
  svg.append(track);

  const arc = document.createElementNS(ns, 'circle');
  arc.setAttribute('cx', '36');
  arc.setAttribute('cy', '36');
  arc.setAttribute('r', String(r));
  arc.setAttribute('class', 'ottai-tir-arc is-' + zone);
  arc.setAttribute('stroke-dasharray', `${circ.toFixed(1)} ${circ.toFixed(1)}`);
  const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  arc.setAttribute('stroke-dashoffset', (circ * (1 - clamped / 100)).toFixed(1));
  arc.setAttribute('transform', 'rotate(-90 36 36)');
  svg.append(arc);

  const label = document.createElementNS(ns, 'text');
  label.setAttribute('x', '36');
  label.setAttribute('y', '39');
  label.setAttribute('text-anchor', 'middle');
  label.setAttribute('class', 'ottai-tir-pct');
  label.textContent = Number.isFinite(pct) ? `${Math.round(pct)}%` : '—';
  svg.append(label);
  return svg;
}

export function renderDonutPieSvg(slices, centerMain, centerSub) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 112 112');
  svg.setAttribute('width', '104');
  svg.setAttribute('height', '104');
  svg.classList.add('op-donut-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${centerSub} ${centerMain}`);

  const cx = 56, cy = 56, r = 41, sw = 15;
  const circ = 2 * Math.PI * r;
  const track = document.createElementNS(ns, 'circle');
  track.setAttribute('cx', String(cx));
  track.setAttribute('cy', String(cy));
  track.setAttribute('r', String(r));
  track.setAttribute('fill', 'none');
  track.setAttribute('stroke', '#edf2ee');
  track.setAttribute('stroke-width', String(sw));
  svg.append(track);

  const nonZero = slices.filter(s => s.value > 0);
  const total = nonZero.reduce((sum, s) => sum + s.value, 0);
  if (total > 0) {
    let offset = 0;
    const gap = nonZero.length > 1 ? 1.8 : 0;
    for (const s of nonZero) {
      const segLen = Math.max(2, (s.value / total) * circ - gap);
      const arc = document.createElementNS(ns, 'circle');
      arc.setAttribute('cx', String(cx));
      arc.setAttribute('cy', String(cy));
      arc.setAttribute('r', String(r));
      arc.setAttribute('fill', 'none');
      arc.setAttribute('stroke', s.color);
      arc.setAttribute('stroke-width', String(sw));
      arc.setAttribute('stroke-dasharray', `${segLen.toFixed(2)} ${(circ - segLen).toFixed(2)}`);
      arc.setAttribute('stroke-dashoffset', (-offset).toFixed(2));
      arc.setAttribute('transform', `rotate(-90 ${cx} ${cy})`);
      arc.classList.add('op-donut-arc');
      const title = document.createElementNS(ns, 'title');
      title.textContent = `${s.label}：${s.titleValue} (${Math.round((s.value / total) * 100)}%)`;
      arc.append(title);
      svg.append(arc);
      offset += (s.value / total) * circ;
    }
  }

  const mainText = document.createElementNS(ns, 'text');
  mainText.setAttribute('x', String(cx));
  mainText.setAttribute('y', String(cy - 1));
  mainText.setAttribute('text-anchor', 'middle');
  mainText.setAttribute('class', 'op-donut-main');
  mainText.textContent = centerMain;
  svg.append(mainText);

  const subText = document.createElementNS(ns, 'text');
  subText.setAttribute('x', String(cx));
  subText.setAttribute('y', String(cy + 14));
  subText.setAttribute('text-anchor', 'middle');
  subText.setAttribute('class', 'op-donut-sub');
  subText.textContent = centerSub;
  svg.append(subText);
  return svg;
}

export function renderRangeStatsCard(statsCard, {points, hours, rangeLow, rangeHigh, estimates = null}) {
  if (!points.length) {
    statsCard.hidden = true;
    return;
  }
  statsCard.hidden = false;
  const vals = points.map(p => p.mmolL);
  const maxV = Math.max(...vals);
  const minV = Math.min(...vals);
  const avgV = vals.reduce((s, v) => s + v, 0) / vals.length;
  const swing = maxV - minV;
  const variance = vals.length >= 2 ? vals.reduce((s, v) => s + (v - avgV) ** 2, 0) / vals.length : 0;
  const sd = Math.sqrt(variance);
  const cvPct = avgV > 0 && vals.length >= 2 ? (100 * sd) / avgV : null;
  const inRange = vals.filter(v => v >= rangeLow && v <= rangeHigh).length;
  const tirPct = (inRange / vals.length) * 100;
  const tirZone = tirPct >= 70 ? 'good' : tirPct >= 50 ? 'warn' : 'low';

  const ringCol = make('div', '', 'ottai-tir-col');
  ringCol.title = `达标区间 ${rangeLow.toFixed(1)}–${rangeHigh.toFixed(1)} mmol/L（${inRange}/${vals.length} 个读数）`;
  ringCol.append(renderTirRingSvg(tirPct, tirZone), make('span', `${hours}小时达标率`, 'ottai-tir-label'));

  const kpiGrid = make('div', '', 'ottai-kpi-grid');
  const items = [
    ['最高血糖', maxV.toFixed(1)],
    ['最低血糖', minV.toFixed(1)],
    ['最大血糖波动', swing.toFixed(1)],
    ['平均血糖', avgV.toFixed(1)],
  ];
  for (const [k, v] of items) {
    const cell = make('div', '', 'ottai-kpi-cell');
    cell.append(make('span', k, 'ottai-kpi-name'));
    const valLine = make('strong', '', 'ottai-kpi-val');
    valLine.append(document.createTextNode(v + ' '), make('small', 'mmol/L'));
    cell.append(valLine);
    kpiGrid.append(cell);
  }

  const pillsRow = make('div', '', 'ottai-stats-pills');
  const mkPill = (label, valueText, toneClass, title) => {
    const pill = make('span', '', 'ottai-stat-pill' + (toneClass ? ' ' + toneClass : ''));
    if (title) pill.title = title;
    pill.append(make('span', label, 'ottai-stat-pill-label'), make('strong', valueText, 'ottai-stat-pill-val'));
    return pill;
  };
  const cvTone = cvPct == null ? 'is-muted' : cvPct <= 36 ? 'is-good' : 'is-warn';
  pillsRow.append(
    mkPill(
      '变异 CV',
      cvPct != null ? `${cvPct.toFixed(1)}%` : '—',
      cvTone,
      `血糖变异系数 CV（临床推荐 ≤ 36.0%）${vals.length >= 2 ? ` · 标准差 SD ${sd.toFixed(2)} mmol/L` : ''}`,
    ),
  );
  const iobVal = estimates?.iob?.value;
  const cobVal = estimates?.cob?.value;
  pillsRow.append(
    mkPill(
      '在效 IOB',
      Number.isFinite(iobVal) ? `${iobVal.toFixed(2)} U` : '—',
      Number.isFinite(iobVal) ? 'is-iob' : 'is-muted',
      '当前活性胰岛素 (IOB)',
    ),
    mkPill(
      '待吸收 COB',
      Number.isFinite(cobVal) ? `${Math.round(cobVal)} g` : '—',
      Number.isFinite(cobVal) ? 'is-cob' : 'is-muted',
      '当前待吸收碳水 (COB)',
    ),
  );

  statsCard.replaceChildren(ringCol, kpiGrid, pillsRow);
}

export function renderOperationAnalyticsCard(opAnalyticsCard, {
  trend, metadata, rangeLow, rangeHigh, pieMode, onModeChange, onTraceAgentAction, formatTime,
}) {
  const analyticsHours = 24;
  const startAt = trend.endAt - analyticsHours * HOUR;
  const schedBasal = Number(metadata.profile?.values?.basal?.value) || Number(metadata.basal?.scheduledUph) || 0.7;
  const stats = computeOperationAnalytics(
    metadata.clockJumps === null ? null : metadata.agentActivity,
    trend,
    metadata.clockJumps,
    {startAt, endAt: trend.endAt, targetLow: rangeLow, targetHigh: rangeHigh, scheduledBasalUph: schedBasal},
  );

  const head = make('div', '', 'op-analytics-head');
  const titleWrap = make('div', '', 'op-analytics-title');
  titleWrap.append(
    make('strong', '操作与剂量分布'),
    make('span', '近24h', 'op-analytics-range'),
  );
  const modeSwitch = make('div', '', 'op-mode-switch');
  modeSwitch.setAttribute('role', 'tablist');
  for (const [m, label] of [['ops', '操作次数'], ['dose', '注射总量']]) {
    const btn = make('button', label, 'op-mode-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(pieMode === m));
    btn.onclick = () => { if (pieMode !== m) onModeChange(m); };
    modeSwitch.append(btn);
  }
  head.append(titleWrap, modeSwitch);

  const actors = [stats.actors.agent, stats.actors.manual, stats.actors.loop];
  const isDose = pieMode === 'dose';
  const slices = actors.map(a => ({
    ...a,
    value: isDose ? a.doseU : a.ops,
    titleValue: isDose ? `${a.doseU.toFixed(2)} U` : `${a.ops} 次`,
  }));
  const totalVal = isDose ? stats.totalDoseU : stats.totalOps;
  const centerMain = isDose ? `${stats.totalDoseU.toFixed(1)}U` : `${stats.totalOps}次`;
  const centerSub = isDose ? '注射总计' : '操作总计';

  const body = make('div', '', 'op-analytics-body');
  const donutWrap = make('div', '', 'op-donut-wrap');
  donutWrap.append(renderDonutPieSvg(slices, centerMain, centerSub));

  const legendCol = make('div', '', 'op-legend-col');
  for (const s of slices) {
    const pct = totalVal > 0 ? Math.round((s.value / totalVal) * 100) : 0;
    const row = make('div', '', 'op-legend-row');
    const dot = make('i', '', 'op-legend-dot');
    dot.style.background = s.color;
    row.append(
      dot,
      make('span', s.label, 'op-legend-name'),
      make('strong', isDose ? `${s.doseU.toFixed(1)}U` : `${s.ops}次`, 'op-legend-val'),
      make('span', isDose ? `${pct}% · ${s.ops}次` : `${pct}% · ${s.doseU.toFixed(1)}U`, 'op-legend-sub'),
    );
    legendCol.append(row);
  }

  const h = stats.humanVsAi;
  const vsWrap = make('div', '', 'op-vs-wrap');
  const vsHead = make('div', '', 'op-vs-head');
  const aiValStr = isDose ? `${h.agentDoseU.toFixed(1)}U (${h.agentDosePct}%)` : `${h.agentOps}次 (${h.agentOpPct}%)`;
  const manValStr = isDose ? `${h.manualDoseU.toFixed(1)}U (${h.manualDosePct}%)` : `${h.manualOps}次 (${h.manualOpPct}%)`;
  vsHead.append(
    make('span', `AI 助手 ${aiValStr}`, 'op-vs-ai'),
    make('span', 'vs', 'op-vs-sep'),
    make('span', `人工 ${manValStr}`, 'op-vs-manual'),
  );
  const vsTrack = make('div', '', 'op-vs-track');
  const aiPct = isDose ? h.agentDosePct : h.agentOpPct;
  const hasHumanAi = isDose ? h.totalDoseU > 0 : h.totalOps > 0;
  const aiFill = make('span', '', 'op-vs-fill-ai');
  aiFill.style.width = hasHumanAi ? `${aiPct}%` : '50%';
  const manFill = make('span', '', 'op-vs-fill-manual');
  manFill.style.width = hasHumanAi ? `${100 - aiPct}%` : '50%';
  if (!hasHumanAi) vsTrack.classList.add('is-empty');
  vsTrack.append(aiFill, manFill);
  vsWrap.append(vsHead, vsTrack);
  legendCol.append(vsWrap);
  body.append(donutWrap, legendCol);

  const sc = stats.scores;
  const toneOf = s => s == null ? 'none' : s >= 80 ? 'good' : s >= 60 ? 'fair' : 'poor';
  const scoreStrip = make('div', '', 'op-score-strip');
  for (const [label, b] of [['综合正确性', sc.overall], ['AI 助手评分', sc.agent], ['人工评分', sc.manual]]) {
    const cell = make('div', '', `op-score-cell is-${toneOf(b.score)}`);
    cell.title = b.evaluated
      ? `${label}：共评 ${b.evaluated} 笔（精准 ${b.good} · 一般 ${b.fair} · 失误 ${b.poor}${b.pending ? ` · 待验证 ${b.pending}` : ''}）`
      : `${label}：时段内暂无满 35 分钟可评估操作`;
    cell.append(
      make('span', label, 'op-score-label'),
      make('strong', b.score != null ? `${b.score} 分` : '—', 'op-score-val'),
      make('small', b.evaluated ? `${b.good}优/${b.fair}平/${b.poor}差` : (b.pending ? `${b.pending}笔待验` : '暂无'), 'op-score-meta'),
    );
    scoreStrip.append(cell);
  }

  const children = [head, body, scoreStrip];
  if (stats.recentEvaluated.length) {
    const details = make('details', '', 'op-score-details');
    const summary = make('summary', `查看逐笔正确性评价（${sc.overall.evaluated} 笔已验${sc.overall.pending ? ` · ${sc.overall.pending} 笔待验` : ''}）`);
    const ul = make('ul', '', 'op-eval-list');
    for (const item of stats.recentEvaluated) {
      const li = make('li', '', `op-eval-item is-${item.grade}`);
      const badgeTxt = item.score != null ? `${item.score}分` : '待验';
      li.append(
        make('span', formatTime(item.at), 'op-eval-time'),
        make('span', item.actorKind === 'agent' ? 'AI' : item.actorKind === 'loop' ? '闭环' : '人工', `op-eval-actor is-${item.actorKind}`),
        make('strong', item.label, 'op-eval-op'),
        make('span', badgeTxt, `op-eval-badge is-${item.grade}`),
        make('span', item.reason, 'op-eval-reason'),
      );
      if (onTraceAgentAction && item.actorKind === 'agent' && (item.turn != null || item.agentId)) {
        const traceBtn = make('button', '溯源↗', 'op-eval-trace-btn');
        traceBtn.type = 'button';
        traceBtn.title = '跳转到助手对应回合查看原始推理过程';
        traceBtn.onclick = () => onTraceAgentAction(item);
        li.append(traceBtn);
      }
      ul.append(li);
    }
    const note = make('p', '口径：基于操作后 20–120 分钟实测血糖评估。落回理想区间且无低糖 88–100 分；偏保守未达标 55–78 分；引发低糖 (<3.9) 或执行失败 0–35 分。', 'op-eval-note');
    details.append(summary, ul, note);
    children.push(details);
  }
  opAnalyticsCard.replaceChildren(...children);
}

export function renderBolusHistoryCard(bolusCard, {
  trend, metadata, selectedBolusKey, bolusExpanded, formatTime, formatDateTime,
  onSelectBolus, onTraceAgentAction, onToggleExpand,
}) {
  const items = bolusHistoryItems(
    metadata.clockJumps === null ? null : metadata.agentActivity,
    trend,
    metadata.clockJumps,
  );
  const cutoff24h = (trend?.endAt ?? Date.now()) - 24 * HOUR;
  const items24h = items.filter(r => r.at >= cutoff24h);
  const head = make('div', '', 'bolus-history-head');
  const totalU = items24h.reduce((sum, r) => sum + (r.status === 'failed' ? 0 : r.insulinU), 0);
  head.append(
    make('strong', '大剂量输注记录'),
    make('span', items24h.length ? `近24h · ${items24h.length} 笔 · ${totalU.toFixed(2)} U` : '近24小时暂无输注', 'bolus-history-summary'),
  );

  if (!items.length) {
    bolusCard.replaceChildren(head);
    return items;
  }

  const shown = items.slice(0, bolusExpanded ? items.length : 5);
  const ul = make('ul', '', 'bolus-history-list');
  for (const row of shown) {
    const li = make('li', '', 'bolus-history-item');
    const btn = make('button', '', 'bolus-row-btn' + (selectedBolusKey === row.key ? ' is-selected' : ''));
    btn.type = 'button';
    const timeEl = make('time', formatDateTime(row.at).replace(/^\d+月\d+日\s*/, m => {
      const sameDay = new Date(row.at).toDateString() === new Date(trend.endAt).toDateString();
      return sameDay ? '' : m;
    }), 'bolus-row-time');
    timeEl.title = row.reconciledViaNightscout && row.deliveredAt
      ? `下单 ${formatDateTime(row.at)} · 泵实测入账 ${formatTime(row.deliveredAt)}`
      : formatDateTime(row.at);

    const doseText = row.isExtended
      ? `方波 ${row.insulinU.toFixed(2)} U${row.durationMinutes ? '/' + row.durationMinutes + '分' : ''}`
      : `${row.insulinU.toFixed(2)} U`;
    const metaEl = make('span', '', 'bolus-row-meta');
    const parts = [];
    if (row.bgMmolL != null) parts.push(`@${row.bgMmolL.toFixed(1)}`);
    if (row.status && row.status !== 'succeeded') parts.push(row.statusLabel);
    metaEl.textContent = parts.join(' · ');
    if (row.status === 'failed') metaEl.classList.add('is-failed');

    const canTrace = Boolean(onTraceAgentAction && row.actorKind === 'agent' && (row.turn != null || row.agentId));
    if (canTrace) {
      btn.classList.add('is-traceable');
      btn.title = '点击高亮走势并溯源到助手原始推理过程';
    }
    btn.append(
      timeEl,
      make('strong', doseText, 'bolus-row-dose'),
      make('span', row.actorLabel, `bolus-actor-pill is-${row.actorKind}`),
      metaEl,
      ...(canTrace ? [make('span', '溯源↗', 'bolus-trace-tag')] : []),
    );
    btn.onclick = () => {
      onSelectBolus(row);
      if (canTrace) onTraceAgentAction(row);
    };
    li.append(btn);
    ul.append(li);
  }

  const children = [head, ul];
  if (items.length > 5) {
    const moreLabel = bolusExpanded
      ? '收起记录'
      : (items.length > items24h.length
        ? `展开近72h 全部 ${items.length} 笔`
        : `展开全部 ${items.length} 笔`);
    const moreBtn = make('button', moreLabel, 'bolus-more-btn');
    moreBtn.type = 'button';
    moreBtn.onclick = onToggleExpand;
    children.push(moreBtn);
  }
  bolusCard.replaceChildren(...children);
  return items;
}

export function renderStatsOverviewCard(host, {points, hours, rangeLow, rangeHigh, formatTime}) {
  if (!host) return;
  if (!points || !points.length) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;

  let maxPt = points[0];
  let minPt = points[0];
  let sum = 0;
  for (const p of points) {
    sum += p.mmolL;
    if (p.mmolL > maxPt.mmolL) maxPt = p;
    if (p.mmolL < minPt.mmolL) minPt = p;
  }
  const avgV = sum / points.length;
  const swing = maxPt.mmolL - minPt.mmolL;
  const variance = points.length >= 2
    ? points.reduce((acc, p) => acc + (p.mmolL - avgV) ** 2, 0) / points.length
    : 0;
  const sd = Math.sqrt(variance);
  const cvPct = avgV > 0 && points.length >= 2 ? (100 * sd) / avgV : null;
  // Bergenstal 2018 GMI (%) = 3.31 + 0.02392 * mean(mg/dL)
  const gmiPct = 3.31 + 0.02392 * (avgV * 18.0182);

  const head = make('div', '', 'stats-overview-head');
  head.append(
    make('strong', '血糖概览', 'stats-overview-title'),
    make('span', `近 ${hours >= 48 ? `${Math.round(hours / 24)}天` : `${hours}小时`} · ${points.length} 次采样`, 'stats-overview-sub'),
  );

  const tileGrid = make('div', '', 'stats-tile-grid');
  const mkTile = (label, timeText, valueText, unitText, fullWidth = false) => {
    const tile = make('div', '', 'stats-tile' + (fullWidth ? ' is-full' : ''));
    const top = make('div', '', 'stats-tile-label');
    top.append(make('span', label));
    if (timeText) top.append(make('small', timeText, 'stats-tile-time'));
    const val = make('strong', '', 'stats-tile-val');
    val.append(document.createTextNode(valueText + ' '), make('small', unitText));
    tile.append(top, val);
    return tile;
  };
  const peakTime = typeof formatTime === 'function' && Number.isFinite(maxPt.at) ? `(${formatTime(maxPt.at)})` : '';
  const lowTime = typeof formatTime === 'function' && Number.isFinite(minPt.at) ? `(${formatTime(minPt.at)})` : '';
  tileGrid.append(
    mkTile('最高血糖', peakTime, maxPt.mmolL.toFixed(1), 'mmol/L'),
    mkTile('最低血糖', lowTime, minPt.mmolL.toFixed(1), 'mmol/L'),
    mkTile('最大血糖波动', cvPct != null ? `CV ${cvPct.toFixed(1)}%` : '', swing.toFixed(1), 'mmol/L'),
    mkTile('平均血糖', '', avgV.toFixed(1), 'mmol/L'),
    mkTile('预估糖化血红蛋白', 'GMI', gmiPct.toFixed(1), '%', true),
  );

  // 5-tier glucose distribution (极高 >13.9 / 偏高 >rangeHigh / 达标 / 偏低 <rangeLow / 极低 <3.0)
  const veryHighThresh = Math.max(13.9, rangeHigh);
  const veryLowThresh = Math.min(3.0, rangeLow);
  let cVeryHigh = 0;
  let cHigh = 0;
  let cIn = 0;
  let cLow = 0;
  let cVeryLow = 0;
  for (const p of points) {
    const v = p.mmolL;
    if (v > veryHighThresh) cVeryHigh++;
    else if (v > rangeHigh) cHigh++;
    else if (v >= rangeLow) cIn++;
    else if (v >= veryLowThresh) cLow++;
    else cVeryLow++;
  }
  const total = points.length;
  const tiers = [
    {label: '极高', count: cVeryHigh, color: '#ea580c'},
    {label: '偏高', count: cHigh, color: '#f59e0b'},
    {label: '达标', count: cIn, color: '#1e8168'},
    {label: '偏低', count: cLow, color: '#ef4444'},
    {label: '极低', count: cVeryLow, color: '#b91c1c'},
  ];

  const tierRow = make('div', '', 'stats-tier-row');
  const legend = make('ul', '', 'stats-tier-legend');
  for (const t of tiers) {
    const pct = Math.round((t.count / total) * 100);
    const li = make('li', '', 'stats-tier-item');
    const dot = make('i', '', 'stats-tier-dot');
    dot.style.background = t.color;
    li.append(
      dot,
      make('strong', `${pct}%`, 'stats-tier-pct'),
      make('span', t.label, 'stats-tier-name'),
    );
    legend.append(li);
  }

  const tirPct = Math.round((cIn / total) * 100);
  const donutWrap = make('div', '', 'stats-tier-donut');
  donutWrap.append(
    renderDonutPieSvg(
      tiers.map(t => ({label: t.label, value: t.count, color: t.color, titleValue: `${t.count} 次`})),
      `${tirPct}%`,
      '达标率',
    ),
  );
  tierRow.append(legend, donutWrap);

  host.replaceChildren(head, tileGrid, tierRow);
}

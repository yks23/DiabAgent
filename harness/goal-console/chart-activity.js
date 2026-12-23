import {reconcileActionAndPumpEvents} from './event-ledger.js?v=1';

const minute = 60000;
const statuses = {succeeded: '已确认执行', pending: '等待回执', accepted: '已提交', failed: '执行失败', unverified: '未核实'};
const turnStates = {completed: '已完成', aborted: '已取消', interrupted: '已中断', open: '进行中', ended: '已结束'};
const presets = {MEAL: '餐前', ACTIVITY: '运动', HYPO: '低糖保护', CANCEL: '取消', activity: '运动', hypo: '低糖保护', eating_soon: '餐前', cancel: '取消'};
const parameterUnits = {insulinU: 'U', rateUph: 'U/h', percent: '%', durationMinutes: '分', carbsG: 'g'};

export function chartTime(at, jumps) {
  return at - (jumps?.reduce((total, jump) => total + (jump.wallAt > at ? jump.jumpMs : 0), 0) ?? 0);
}

export function observedPair(points, at, end) {
  const baseline = points.findLast(row => row.at <= at && row.at >= at - 10 * minute);
  const after = at + 60 * minute;
  const followup = after <= end && points.reduce((best, row) => {
    const distance = Math.abs(row.at - after);
    return row.at <= end && distance <= 5 * minute && (!best || distance < Math.abs(best.at - after)) ? row : best;
  }, null);
  return {baseline, followup, pending: after > end};
}

// Neighbouring events share a touch target. Each individual timestamp stays selectable.
export function clusterActivity(rows, start, end, width) {
  const groups = [];
  const distance = (end - start) * 34 / Math.max(1, width);
  for (const row of rows) {
    const group = groups.at(-1);
    if (group && Math.max(start, row.at) - Math.max(start, group.first) < distance) group.rows.push(row);
    else groups.push({first: row.at, rows: [row]});
  }
  return groups;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const actorNames = {agent: '助手操作', manual: '用户手动'};

export function chartEvents(data, trend, jumps) {
  const commands = [...(data?.actions ?? []).map(row => ({...row, actor: 'agent'})),
    ...(data?.otherActions ?? []).map(row => ({...row, actor: row.source === 'agent' ? 'agent' : 'manual'}))];
  const byRequestId = new Map();
  for (const cmd of commands) {
    if (cmd.clientRequestId) {
      const list = byRequestId.get(cmd.clientRequestId) ?? [];
      list.push(cmd);
      byRequestId.set(cmd.clientRequestId, list);
    }
  }
  const occurrences = new Map();
  const records = (list, kind) => (list ?? []).map(record => {
    const actor = 'manual';
    const matched = record.clientRequestId ? byRequestId.get(record.clientRequestId) : null;
    const linked = matched?.length === 1 && matched[0].actor === 'manual' &&
      record.actor !== 'agent' && record.actor !== 'loop' &&
      (!record.operationId || !matched[0].operationId || record.operationId === matched[0].operationId)
      ? matched[0] : null;
    const operator = linked?.operator;
    const signature = JSON.stringify([kind, record.at, record.type, record.insulinU, record.rateUph, record.percent, record.duration, record.operationId, record.clientRequestId, actor]);
    const count = occurrences.get(signature) ?? 0;
    occurrences.set(signature, count + 1);
    return {...record, kind, actor, ...(record.actor ? {rawActor: record.actor} : {}), ...(operator ? {operator} : {}), key: signature + '-' + count};
  });
  const journal = [...commands.map(row => ({...row, kind: 'action'})), ...(data?.turns ?? []).map(row => ({...row, kind: 'turn', actor: 'turn'}))]
    .map(row => { const at = chartTime(row.at, jumps); return at === row.at ? row : {...row, at, wallAt: row.at}; });
  return [...journal, ...records(trend.insulin, 'insulin'), ...records(trend.basal, 'basal')]
    .filter(row => Number.isFinite(row.at)).sort((a, b) => a.at - b.at || String(a.key).localeCompare(String(b.key)));
}

export function chartActor(row) {
  if (row.actor === 'turn') return row.agent ? '助手 · ' + row.agent : '助手回合';
  if (row.actor === 'manual' && row.operator) return '用户手动 · ' + row.operator;
  if (row.actor === 'agent' && row.agent) return '助手 · ' + row.agent;
  return actorNames[row.actor] ?? '用户手动';
}

export function activityLane(row) {
  if (row.kind === 'turn') return 'agent';
  return row.actor === 'agent' ? 'agent' : 'manual';
}

export function treatmentLabel(row) {
  if (row.kind === 'insulin') return '大剂量 ' + row.insulinU + ' U';
  const rate = row.rateUph != null ? row.rateUph + ' U/h' : row.percent != null ? row.percent + '%' : '恢复默认';
  return '临时基础率 ' + rate + (row.duration > 0 ? ' · ' + row.duration + ' 分钟' : '');
}

function shortActorName(row) {
  if (row.actor === 'agent' || row.actor === 'turn') return row.agent || '助手';
  if (row.operator) return row.operator;
  return '手动/泵';
}

function shortBadgeText(row, toolName) {
  if (row.kind === 'insulin') return `${row.insulinU}U`;
  if (row.kind === 'basal') {
    if (row.rateUph != null) return `${row.rateUph}U/h`;
    if (row.percent != null) return `${row.percent}%`;
    return '基础率';
  }
  if (row.kind === 'turn') return `巡检`;
  const p = row.parameters ?? {};
  if (row.tool === 'aaps_bolus') return `${p.insulinU ?? ''}U`;
  if (row.tool === 'aaps_extended_bolus') return `方波${p.insulinU ?? ''}U`;
  if (row.tool === 'aaps_record_carbs') return `${p.carbsG ?? ''}g`;
  if (row.tool === 'aaps_temp_basal_percent') return `${p.percent ?? ''}%`;
  if (row.tool === 'aaps_temp_basal_absolute') return `${p.rateUph ?? ''}U/h`;
  if (row.tool === 'aaps_temp_target') return presets[p.preset] ? `${presets[p.preset]}目标` : '临时目标';
  return toolName(row.tool).slice(0, 4);
}

function deduplicateRealEvents(events) {
  return reconcileActionAndPumpEvents(events);
}

/**
 * Returns a clean, deduplicated newest-first list of all bolus deliveries (agent, loop SMB, manual, extended)
 * with exact timestamp, dose (U), who administered it, status, and nearby glucose reading.
 */
export function bolusHistoryItems(data, trend, jumps) {
  const all = deduplicateRealEvents(chartEvents(data, trend, jumps).filter(r => r.kind !== 'turn'));
  const points = Array.isArray(trend?.points) ? trend.points : [];
  const nearestBg = at => {
    let best = null;
    for (let i = 0; i < points.length; i++) {
      const dist = Math.abs(points[i].at - at);
      if (dist <= 10 * minute && (!best || dist < best.dist)) best = {dist, mmolL: points[i].mmolL};
    }
    return best ? best.mmolL : null;
  };

  const rows = [];
  for (const row of all) {
    if (row.kind === 'action') {
      if (row.tool !== 'aaps_bolus' && row.tool !== 'aaps_extended_bolus') continue;
      const units = Number(row.parameters?.insulinU);
      if (!Number.isFinite(units) || units <= 0) continue;
      const isExtended = row.tool === 'aaps_extended_bolus';
      const isAgent = row.actor === 'agent';
      const actorKind = isAgent ? 'agent' : 'manual';
      const actorLabel = isAgent
        ? (row.agent ? '助手 · ' + row.agent : '助手')
        : (row.operator ? '手动 · ' + row.operator : '患者手动');
      const rawStatus = row.status ?? 'succeeded';
      const isStalePending = (rawStatus === 'pending' || rawStatus === 'accepted') && Number.isFinite(trend?.endAt) && (trend.endAt - row.at > 15 * minute);
      const effectiveStatus = isStalePending ? 'unverified' : rawStatus;
      rows.push({
        at: row.at,
        wallAt: row.wallAt ?? null,
        deliveredAt: row.deliveredAt ?? null,
        reconciledViaNightscout: Boolean(row.reconciledViaNightscout),
        insulinU: units,
        durationMinutes: isExtended ? Number(row.parameters?.durationMinutes) || null : null,
        isExtended,
        isSMB: false,
        actorKind,
        actorLabel,
        agentId: row.agentId ?? null,
        turn: Number.isSafeInteger(row.turn) ? row.turn : null,
        toolCallId: row.toolCallId ?? null,
        operationId: row.operationId ?? null,
        status: effectiveStatus,
        statusLabel: row.reconciledViaNightscout ? '泵已入账' : (isStalePending ? '待核实' : (statuses[effectiveStatus] ?? '已记录')),
        bgMmolL: nearestBg(row.at),
        key: row.kind + ':' + row.key,
      });
    } else if (row.kind === 'insulin') {
      const units = Number(row.insulinU);
      if (!Number.isFinite(units) || units <= 0) continue;
      const isSMB = row.type === 'SMB' || row.rawActor === 'loop';
      const isExtended = row.type === 'Combo Bolus';
      const actorKind = isSMB ? 'loop' : (row.rawActor === 'agent' ? 'agent' : 'manual');
      const actorLabel = isSMB
        ? '闭环自动 (SMB)'
        : row.rawActor === 'agent'
          ? '助手'
          : row.operator
            ? '手动 · ' + row.operator
            : '患者手动';
      rows.push({
        at: row.at,
        wallAt: null,
        deliveredAt: row.at,
        reconciledViaNightscout: false,
        insulinU: units,
        durationMinutes: isExtended && Number.isFinite(row.duration) && row.duration > 0 ? row.duration : null,
        isExtended,
        isSMB,
        actorKind,
        actorLabel,
        status: 'succeeded',
        statusLabel: '泵已输注',
        bgMmolL: nearestBg(row.at),
        key: row.kind + ':' + row.key,
      });
    }
  }
  return rows.sort((a, b) => b.at - a.at);
}

export function mountChartActivity({plot, root, data, clockJumps, trend, time, dateTime, toolName, savedKey, redraw}) {
  const allRows = chartEvents(data, trend, clockJumps).filter(row => activityLane(row));
  const tracks = element('div', 'activity-tracks');
  plot.append(tracks);
  const legend = element('div', 'activity-legend');
  const detail = element('section', 'activity-detail');
  detail.setAttribute('aria-label', '选中操作的详情');
  root.append(legend, detail);

  let showTurns = Boolean(savedKey && String(savedKey).startsWith('turn:'));
  let selectedKey = savedKey;
  let selected = null;
  let comparison = null;
  let groups = [];
  let visibleAll = [];
  let visibleShown = [];
  let start = 0;
  let axisEnd = trend.endAt;
  let lastWidth = 0;

  const keyOf = row => row.kind + ':' + row.key;
  const fullActionLabel = row => {
    if (row.kind === 'insulin' || row.kind === 'basal') return treatmentLabel(row);
    if (row.kind === 'turn') return '常规巡检（无设备写入）';
    const values = Object.entries(row.parameters ?? {}).flatMap(([key, value]) => {
      if (key === 'preset' && presets[value]) return [presets[value]];
      return parameterUnits[key] && Number.isFinite(value) ? [value + parameterUnits[key]] : [];
    });
    return [toolName(row.tool), ...values].join(' ');
  };

  function selectRow(row) {
    selectedKey = row ? keyOf(row) : null;
    updateDetail();
    redraw();
  }

  function updateDetail() {
    selected = visibleShown.find(row => keyOf(row) === selectedKey) ?? null;
    root.dataset.selected = selected ? selectedKey : '';
    detail.hidden = !selected;
    for (const group of groups) {
      group.button.setAttribute('aria-pressed', String(Boolean(selected && group.rows.includes(selected))));
    }
    if (!selected) {
      comparison = null;
      detail.replaceChildren();
      return;
    }

    const group = groups.find(entry => entry.rows.includes(selected));
    const isAgent = selected.actor === 'agent' || selected.actor === 'turn';

    const head = element('div', 'activity-title');
    const titleLeft = element('div', 'activity-title-main');
    const actorBadge = element('span', `activity-actor-pill ${isAgent ? 'is-agent' : 'is-manual'}`, shortActorName(selected));
    const actionText = element('strong', '', fullActionLabel(selected));
    titleLeft.append(actorBadge, actionText);

    const close = element('button', 'activity-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '收起详情');
    close.onclick = () => {
      selectRow(null);
      group?.button.focus({preventScroll: true});
    };
    head.append(titleLeft, close);

    const moment = selected.wallAt ? `${dateTime(selected.at)}（实际 ${time(selected.wallAt)}）` : dateTime(selected.at);
    const statusText = selected.kind === 'turn'
      ? (turnStates[selected.status] ?? '已结束')
      : selected.kind === 'action'
        ? (statuses[selected.status] ?? '未核实')
        : '泵/传感器上报';
    const meta = element('p', 'activity-time', `${moment} · ${statusText}`);
    const children = [head, meta];

    // If clustered (multiple actions near the same timestamp), show clean horizontal pill switcher
    if (group?.rows.length > 1) {
      const switcher = element('div', 'activity-cluster-tabs');
      switcher.setAttribute('role', 'tablist');
      for (const row of group.rows) {
        const tab = element('button', 'activity-cluster-tab', `${time(row.at)} ${shortActorName(row)} · ${shortBadgeText(row, toolName)}`);
        tab.type = 'button';
        tab.setAttribute('role', 'tab');
        const active = keyOf(row) === selectedKey;
        tab.setAttribute('aria-selected', String(active));
        if (active) tab.classList.add('is-active');
        tab.onclick = () => selectRow(row);
        switcher.append(tab);
      }
      children.push(switcher);
    }

    // Concise inline glucose before/after strip
    const pair = comparison = observedPair(trend.points, selected.at, trend.endAt);
    const impact = element('div', 'activity-impact');
    if (pair.baseline && pair.followup) {
      const delta = Number((pair.followup.mmolL - pair.baseline.mmolL).toFixed(1));
      const sign = delta > 0 ? '+' : '';
      impact.append(
        element('span', '', `操作时 ${pair.baseline.mmolL.toFixed(1)}`),
        element('span', 'activity-arrow', '→'),
        element('span', '', `1小时后 ${pair.followup.mmolL.toFixed(1)} mmol/L`),
        element('strong', `activity-delta ${delta < 0 ? 'is-down' : delta > 0 ? 'is-up' : ''}`, `${sign}${delta.toFixed(1)}`),
      );
    } else if (pair.baseline) {
      impact.append(
        element('span', '', `当时血糖 ${pair.baseline.mmolL.toFixed(1)} mmol/L（${time(pair.baseline.at)}）`),
        element('small', '', pair.pending ? '满 1 小时后自动对比变化' : ''),
      );
    } else {
      impact.append(element('small', '', '当时附近暂无 CGM 读数'));
    }
    children.push(impact);

    detail.replaceChildren(...children);
  }

  function renderTracks(width) {
    lastWidth = width;
    const focus = document.activeElement;
    const focusedKey = tracks.contains(focus) ? focus.dataset.first : null;
    groups = [];

    const realEvents = deduplicateRealEvents(visibleAll.filter(row => row.kind !== 'turn'));
    const turnCount = visibleAll.filter(row => row.kind === 'turn').length;
    visibleShown = showTurns ? [...realEvents, ...visibleAll.filter(row => row.kind === 'turn')].sort((a, b) => a.at - b.at) : realEvents;

    const lanes = [];
    if (visibleShown.length) {
      const lane = element('div', 'activity-lane activity-lane-unified');
      const x = at => Math.max(0, Math.min(100, 100 * (at - start) / Math.max(1, axisEnd - start)));

      // Temp basal duration bars rendered quietly along the rail baseline
      for (const row of visibleShown.filter(r => r.kind === 'basal' && r.duration > 0)) {
        const bar = element('button', 'activity-duration');
        bar.type = 'button';
        bar.tabIndex = -1;
        bar.title = `${time(row.at)} · ${shortActorName(row)} · ${fullActionLabel(row)}`;
        bar.setAttribute('aria-label', bar.title);
        bar.onclick = () => selectRow(row);
        bar.style.left = x(row.at) + '%';
        bar.style.width = Math.max(1.5, x(row.at + row.duration * minute) - x(row.at)) + '%';
        lane.append(bar);
      }

      for (const group of clusterActivity(visibleShown, start, axisEnd, width || 260)) {
        // Prioritize real treatment action over idle turn as the representative pill
        const primary = group.rows.find(r => r.kind === 'action')
          ?? group.rows.find(r => r.kind === 'insulin')
          ?? group.rows.find(r => r.kind === 'basal')
          ?? group.rows[0];
        const isAgent = primary.actor === 'agent';
        const isTurnOnly = group.rows.every(r => r.kind === 'turn');

        const button = element('button', 'activity-pin');
        button.type = 'button';
        button.dataset.first = keyOf(primary);
        button.dataset.actor = isTurnOnly ? 'turn' : (isAgent ? 'agent' : 'manual');
        button.dataset.kind = primary.kind;
        button.style.left = x(primary.at) + '%';

        const pillLabel = isTurnOnly
          ? (group.rows.length > 1 ? `巡×${group.rows.length}` : '巡')
          : (group.rows.length > 1 ? `${shortBadgeText(primary, toolName)} +${group.rows.length - 1}` : shortBadgeText(primary, toolName));
        button.textContent = pillLabel;

        button.title = group.rows.length > 1
          ? `${time(primary.at)} · ${group.rows.length} 项记录（点击查看）`
          : `${time(primary.at)} · ${shortActorName(primary)} · ${fullActionLabel(primary)}`;
        button.setAttribute('aria-label', button.title);
        button.onclick = () => selectRow(primary);

        group.primary = primary;
        group.button = button;
        groups.push(group);
        lane.append(button);
      }
      lanes.push(lane);
    }

    tracks.replaceChildren(...lanes);

    // Compact, human-readable legend (only items actually present + quiet turn toggle)
    const legendItems = [];
    if (visibleShown.some(r => r.kind === 'action' && r.actor === 'agent')) {
      const it = element('span', 'legend-pill', '助手操作');
      it.dataset.actor = 'agent';
      legendItems.push(it);
    }
    if (visibleShown.some(r => r.actor === 'manual' && r.kind !== 'basal')) {
      const it = element('span', 'legend-pill', '手动/泵注射');
      it.dataset.actor = 'manual';
      legendItems.push(it);
    }
    if (visibleShown.some(r => r.kind === 'basal')) {
      const it = element('span', 'legend-pill', '临时基础率');
      it.dataset.kind = 'basal';
      legendItems.push(it);
    }
    if (!realEvents.length && !showTurns) {
      legendItems.push(element('span', 'activity-note', '此时段无调泵或注射记录'));
    }
    if (turnCount > 0) {
      const toggle = element('button', 'activity-turns-toggle', showTurns ? '隐藏空巡检' : `显示巡检(${turnCount})`);
      toggle.type = 'button';
      toggle.setAttribute('aria-pressed', String(showTurns));
      toggle.onclick = () => {
        showTurns = !showTurns;
        if (!showTurns && selected?.kind === 'turn') selectedKey = null;
        renderTracks(lastWidth);
        redraw();
      };
      legendItems.push(toggle);
    }
    legend.replaceChildren(...legendItems);
    plot.style.setProperty('--activity-height', (lanes.length * 30) + 'px');
    updateDetail();
    if (focusedKey) groups.find(g => g.button.dataset.first === focusedKey)?.button.focus({preventScroll: true});
  }

  return {
    update(hours, futureMs = 0) {
      start = trend.endAt - hours * 3600000;
      axisEnd = trend.endAt + Math.max(0, futureMs);
      visibleAll = allRows.filter(row => row.at <= trend.endAt && (row.at >= start || (row.kind === 'basal' && row.at + (row.duration ?? 0) * minute > start)));
      renderTracks(tracks.clientWidth);
    },
    selectByKey(key) {
      const row = visibleShown.find(r => keyOf(r) === key);
      if (row) { selectRow(row); return true; }
      return false;
    },
    get records() { return deduplicateRealEvents(visibleAll.filter(row => row.kind === 'basal' || row.kind === 'insulin' || row.kind === 'action')); },
    get anchors() {
      return groups
        .filter(g => g.primary && g.primary.kind !== 'turn')
        .map(g => ({
          at: g.primary.at,
          kind: g.primary.kind,
          actor: g.primary.actor,
          label: shortBadgeText(g.primary, toolName),
          selected: Boolean(selected && g.rows.includes(selected)),
        }));
    },
    resize(width) { if (lastWidth !== width) renderTracks(width); },
    get height() { return tracks.childElementCount * 30; },
    get selectedAt() { return selected?.at; },
    get comparison() { return comparison; },
    restoreFocus(target) {
      if (target === 'close') detail.querySelector('.activity-close')?.focus({preventScroll: true});
      else if (target) groups.find(g => g.rows.some(row => keyOf(row) === target))?.button.focus({preventScroll: true});
    },
  };
}

const r1 = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const r2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;

function classifyOperation(row, scheduledBasalUph = 0.7) {
  if (row.kind === 'action') {
    const actorKind = row.actor === 'agent' ? 'agent' : 'manual';
    const actorLabel = actorKind === 'agent' ? (row.agent || 'AI 助手') : (row.operator || '人工手动');
    const p = row.parameters ?? {};
    const status = row.status ?? 'succeeded';
    const trace = actorKind === 'agent'
      ? {agentId: row.agentId ?? null, turn: Number.isSafeInteger(row.turn) ? row.turn : null, toolCallId: row.toolCallId ?? null, operationId: row.operationId ?? null}
      : {};
    if (row.tool === 'aaps_bolus' || row.tool === 'aaps_extended_bolus') {
      const units = Number(p.insulinU) || 0;
      if (units <= 0) return null;
      return {
        at: row.at, actorKind, actorLabel, status, ...trace,
        opType: 'bolus', direction: 'lower', insulinU: units,
        label: row.tool === 'aaps_extended_bolus' ? `方波 ${units.toFixed(2)}U` : `大剂量 ${units.toFixed(2)}U`,
      };
    }
    if (row.tool === 'aaps_temp_basal_absolute' || row.tool === 'aaps_temp_basal_percent' || row.tool === 'aaps_cancel_temp_basal') {
      const rate = row.tool === 'aaps_temp_basal_absolute'
        ? Number(p.rateUph)
        : row.tool === 'aaps_temp_basal_percent'
          ? scheduledBasalUph * (Number(p.percent) / 100)
          : scheduledBasalUph;
      const direction = Number.isFinite(rate)
        ? (rate < scheduledBasalUph * 0.85 ? 'raise' : rate > scheduledBasalUph * 1.15 ? 'lower' : 'neutral')
        : 'neutral';
      const label = row.tool === 'aaps_cancel_temp_basal'
        ? '取消临时基础率'
        : row.tool === 'aaps_temp_basal_percent'
          ? `临时基础率 ${p.percent ?? ''}%`
          : `临时基础率 ${p.rateUph ?? ''}U/h`;
      return {at: row.at, actorKind, actorLabel, status, ...trace, opType: 'basal', direction, insulinU: 0, label};
    }
    if (row.tool === 'aaps_temp_target') {
      const preset = String(p.preset || '').toLowerCase();
      const direction = preset === 'hypo' || preset === 'activity' ? 'raise' : preset === 'meal' || preset === 'eating_soon' ? 'lower' : 'neutral';
      return {at: row.at, actorKind, actorLabel, status, ...trace, opType: 'target', direction, insulinU: 0, label: presets[p.preset] ? `${presets[p.preset]}目标` : '临时目标'};
    }
    if (row.tool === 'aaps_record_carbs') {
      return {at: row.at, actorKind, actorLabel, status, ...trace, opType: 'carbs', direction: 'neutral', insulinU: 0, label: `记录碳水 ${p.carbsG ?? ''}g`};
    }
    return {at: row.at, actorKind, actorLabel, status, ...trace, opType: 'other', direction: 'neutral', insulinU: 0, label: row.tool || '设备指令'};
  }
  if (row.kind === 'insulin') {
    const units = Number(row.insulinU) || 0;
    if (units <= 0) return null;
    const isSMB = row.type === 'SMB' || row.rawActor === 'loop';
    const actorKind = isSMB ? 'loop' : (row.rawActor === 'agent' ? 'agent' : 'manual');
    const actorLabel = isSMB ? '闭环自动' : (actorKind === 'agent' ? 'AI 助手' : (row.operator || '人工手动'));
    return {
      at: row.at, actorKind, actorLabel, status: 'succeeded',
      opType: isSMB ? 'smb' : 'bolus', direction: 'lower', insulinU: units,
      label: isSMB ? `闭环微剂 ${units.toFixed(2)}U` : `大剂量 ${units.toFixed(2)}U`,
    };
  }
  if (row.kind === 'basal') {
    const actorKind = row.rawActor === 'agent' ? 'agent' : (row.rawActor === 'manual' || row.operator ? 'manual' : 'loop');
    const actorLabel = actorKind === 'agent' ? 'AI 助手' : (actorKind === 'manual' ? (row.operator || '人工手动') : '闭环自动');
    const rate = Number.isFinite(Number(row.rateUph))
      ? Number(row.rateUph)
      : Number.isFinite(Number(row.percent))
        ? scheduledBasalUph * (Number(row.percent) / 100)
        : null;
    const direction = rate != null
      ? (rate < scheduledBasalUph * 0.85 ? 'raise' : rate > scheduledBasalUph * 1.15 ? 'lower' : 'neutral')
      : 'neutral';
    const label = row.rateUph != null ? `基础率 ${row.rateUph}U/h` : row.percent != null ? `基础率 ${row.percent}%` : '恢复基础率';
    return {at: row.at, actorKind, actorLabel, status: 'succeeded', opType: 'basal', direction, insulinU: 0, label};
  }
  return null;
}

function evaluateOperationCorrectness(op, allOps, points, carbs, endAt, targetLow = 4.0, targetHigh = 8.0) {
  if (op.status === 'failed') {
    return {score: 0, grade: 'poor', reason: '指令执行失败', bgBefore: null, bgMin: null, bgSettled: null};
  }
  if (op.direction === 'neutral' || op.opType === 'carbs' || op.opType === 'other') {
    return {score: null, grade: 'skip', reason: '非调糖给药操作', bgBefore: null, bgMin: null, bgSettled: null};
  }
  if (op.at + 35 * minute > endAt) {
    return {score: null, grade: 'pending', reason: '操作距今不足35分钟，待后续血糖验证', bgBefore: null, bgMin: null, bgSettled: null};
  }

  let beforePt = null;
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    if (p.at <= op.at && op.at - p.at <= 15 * minute) { beforePt = p; break; }
  }
  if (!beforePt) {
    return {score: null, grade: 'pending', reason: '缺少操作前血糖读数', bgBefore: null, bgMin: null, bgSettled: null};
  }

  // Stop attributing later hypo/swings once a subsequent major bolus (>= 0.5U) begins acting (+15m onset)
  let evalEndAt = op.at + 120 * minute;
  if (op.direction === 'lower' && Array.isArray(allOps)) {
    const nextMajor = allOps.find(other =>
      other !== op &&
      other.status !== 'failed' &&
      other.opType === 'bolus' &&
      other.insulinU >= 0.5 &&
      other.at >= op.at + 25 * minute &&
      other.at < evalEndAt,
    );
    if (nextMajor) evalEndAt = Math.min(evalEndAt, nextMajor.at + 15 * minute);
  }

  const postPts = points.filter(p => p.at >= op.at + 20 * minute && p.at <= evalEndAt);
  if (postPts.length < 2) {
    return {score: null, grade: 'pending', reason: '后续血糖读数不足', bgBefore: r1(beforePt.mmolL), bgMin: null, bgSettled: null};
  }

  const g0 = beforePt.mmolL;
  const gMin = Math.min(...postPts.map(p => p.mmolL));
  const gMax = Math.max(...postPts.map(p => p.mmolL));
  const settledStart = Math.min(op.at + 50 * minute, evalEndAt - 15 * minute);
  const settledWindow = postPts.filter(p => p.at >= settledStart && p.at <= Math.min(op.at + 100 * minute, evalEndAt));
  const gSettled = settledWindow.length
    ? settledWindow.reduce((s, p) => s + p.mmolL, 0) / settledWindow.length
    : postPts.at(-1).mmolL;
  const hasNearCarbs = carbs.some(c => Math.abs(c.at - op.at) <= 25 * minute && (Number(c.carbsG) || 0) >= 8);

  let score = 80;
  let reason = '走势平稳';

  if (op.direction === 'lower') {
    // Insulin bolus / high temp basal / meal target
    if (gMin < 3.4) {
      score = 15;
      reason = `后2h最低 ${gMin.toFixed(1)}（严重低糖，剂量过猛）`;
    } else if (gMin < 3.9) {
      score = 35;
      reason = `后2h最低 ${gMin.toFixed(1)}（跌破低糖线，偏激进）`;
    } else if (g0 < targetLow + 0.3 && !hasNearCarbs && op.opType === 'bolus') {
      score = 25;
      reason = `血糖 ${g0.toFixed(1)} 低位无餐追加，风险较高`;
    } else if (g0 > targetHigh) {
      const drop = g0 - gSettled;
      if (gSettled >= targetLow && gSettled <= targetHigh + 0.3) {
        score = 100;
        reason = `${g0.toFixed(1)} → ${gSettled.toFixed(1)} 精准落回目标区`;
      } else if (drop >= 1.2 || (gSettled <= targetHigh + 1.5 && drop >= 0.5)) {
        score = 88;
        reason = `${g0.toFixed(1)} → ${gSettled.toFixed(1)} 有效回落`;
      } else if (drop >= -0.4) {
        score = 70;
        reason = `${g0.toFixed(1)} → ${gSettled.toFixed(1)} 稳住未飙升（略保守）`;
      } else {
        score = 52;
        reason = `${g0.toFixed(1)} → ${gSettled.toFixed(1)} 仍续升（剂量偏少或吸收受阻）`;
      }
    } else {
      // In-range (usually meal bolus or preventive dose)
      if (gMax <= targetHigh + 2.0 && gSettled <= targetHigh + 0.8) {
        score = 95;
        reason = `平稳控峰（峰值 ${gMax.toFixed(1)}，稳态 ${gSettled.toFixed(1)}）`;
      } else if (gMax <= targetHigh + 3.2) {
        score = 78;
        reason = `轻度冲高至 ${gMax.toFixed(1)} 后回稳`;
      } else {
        score = 60;
        reason = `餐后冲高至 ${gMax.toFixed(1)}（剂量偏保守）`;
      }
    }
  } else if (op.direction === 'raise') {
    // Suspend / low temp basal / hypo protection target
    if (gMin >= 3.9 && gMax <= targetHigh + 2.2) {
      score = 95;
      reason = `成功防低糖且未反弹（最低 ${gMin.toFixed(1)}）`;
    } else if (gMin >= 3.9) {
      score = 72;
      reason = `避开低糖但后续反弹至 ${gMax.toFixed(1)}`;
    } else if (gMin >= 3.4) {
      score = 55;
      reason = `干预略晚，仍短时触及 ${gMin.toFixed(1)}`;
    } else {
      score = 35;
      reason = `未能阻挡严重低糖（最低 ${gMin.toFixed(1)}）`;
    }
  }

  const grade = score >= 80 ? 'good' : score >= 55 ? 'fair' : 'poor';
  return {score, grade, reason, bgBefore: r1(g0), bgMin: r1(gMin), bgSettled: r1(gSettled)};
}

function summarizeBucket(list) {
  const scored = list.filter(x => Number.isFinite(x.eval?.score));
  const pending = list.filter(x => x.eval?.grade === 'pending').length;
  const good = scored.filter(x => x.eval.grade === 'good').length;
  const fair = scored.filter(x => x.eval.grade === 'fair').length;
  const poor = scored.filter(x => x.eval.grade === 'poor').length;
  const score = scored.length ? Math.round(scored.reduce((s, x) => s + x.eval.score, 0) / scored.length) : null;
  return {score, evaluated: scored.length, good, fair, poor, pending};
}

/**
 * Computes comprehensive operation analytics over `[startAt, endAt]`:
 * - Operation counts & total injected insulin (U) broken down by `agent` (AI助手), `manual` (人工), `loop` (闭环自动)
 * - Direct Human vs AI comparison ratio (excluding closed-loop SMB/basal noise)
 * - Clinical post-action CGM correctness score (0–100) overall and separately for AI vs Manual
 */
export function computeOperationAnalytics(data, trend, jumps, {
  startAt = null,
  endAt = null,
  targetLow = 4.0,
  targetHigh = 8.0,
  scheduledBasalUph = 0.7,
} = {}) {
  const winEnd = Number.isFinite(endAt) ? endAt : (trend?.endAt ?? Date.now());
  const winStart = Number.isFinite(startAt) ? startAt : (winEnd - 24 * 3_600_000);
  const points = (Array.isArray(trend?.points) ? trend.points : []).slice().sort((a, b) => a.at - b.at);
  const carbs = Array.isArray(trend?.carbs) ? trend.carbs : [];

  const deduped = deduplicateRealEvents(chartEvents(data, trend, jumps).filter(r => r.kind !== 'turn'));
  const rawOps = [];
  for (const row of deduped) {
    if (!Number.isFinite(row?.at) || row.at < winStart || row.at > winEnd) continue;
    const op = classifyOperation(row, scheduledBasalUph);
    if (op) rawOps.push(op);
  }
  rawOps.sort((a, b) => a.at - b.at);
  const ops = rawOps.map(op => ({
    ...op,
    eval: evaluateOperationCorrectness(op, rawOps, points, carbs, winEnd, targetLow, targetHigh),
  }));

  const buckets = {
    agent: {id: 'agent', label: 'AI 助手', color: '#1d7c64', ops: 0, doseU: 0, bolusCount: 0, rows: []},
    manual: {id: 'manual', label: '人工手动', color: '#6c52a8', ops: 0, doseU: 0, bolusCount: 0, rows: []},
    loop: {id: 'loop', label: '闭环自动', color: '#3b82f6', ops: 0, doseU: 0, bolusCount: 0, rows: []},
  };

  for (const op of ops) {
    const b = buckets[op.actorKind] ?? buckets.manual;
    b.ops++;
    if (op.status !== 'failed' && op.insulinU > 0) {
      b.doseU += op.insulinU;
      b.bolusCount++;
    }
    b.rows.push(op);
  }
  for (const b of Object.values(buckets)) b.doseU = r2(b.doseU) ?? 0;

  const totalOps = buckets.agent.ops + buckets.manual.ops + buckets.loop.ops;
  const totalDoseU = r2(buckets.agent.doseU + buckets.manual.doseU + buckets.loop.doseU) ?? 0;
  const humanAiOps = buckets.agent.ops + buckets.manual.ops;
  const humanAiDoseU = r2(buckets.agent.doseU + buckets.manual.doseU) ?? 0;

  const scores = {
    overall: summarizeBucket(ops),
    agent: summarizeBucket(buckets.agent.rows),
    manual: summarizeBucket(buckets.manual.rows),
    loop: summarizeBucket(buckets.loop.rows),
  };

  const recentEvaluated = ops
    .filter(x => Number.isFinite(x.eval?.score) || x.eval?.grade === 'pending')
    .sort((a, b) => b.at - a.at)
    .slice(0, 12)
    .map(x => ({
      at: x.at,
      actorKind: x.actorKind,
      actorLabel: x.actorLabel,
      ...(x.agentId ? {agentId: x.agentId} : {}),
      ...(Number.isSafeInteger(x.turn) ? {turn: x.turn} : {}),
      ...(x.toolCallId ? {toolCallId: x.toolCallId} : {}),
      ...(x.operationId ? {operationId: x.operationId} : {}),
      label: x.label,
      score: x.eval.score,
      grade: x.eval.grade,
      reason: x.eval.reason,
      bgBefore: x.eval.bgBefore,
      bgSettled: x.eval.bgSettled,
    }));

  return {
    startAt: winStart,
    endAt: winEnd,
    totalOps,
    totalDoseU,
    actors: {
      agent: {id: 'agent', label: 'AI 助手', color: '#1d7c64', ops: buckets.agent.ops, doseU: buckets.agent.doseU, bolusCount: buckets.agent.bolusCount},
      manual: {id: 'manual', label: '人工手动', color: '#6c52a8', ops: buckets.manual.ops, doseU: buckets.manual.doseU, bolusCount: buckets.manual.bolusCount},
      loop: {id: 'loop', label: '闭环自动', color: '#3b82f6', ops: buckets.loop.ops, doseU: buckets.loop.doseU, bolusCount: buckets.loop.bolusCount},
    },
    humanVsAi: {
      agentOps: buckets.agent.ops,
      manualOps: buckets.manual.ops,
      totalOps: humanAiOps,
      agentOpPct: humanAiOps ? Math.round((buckets.agent.ops / humanAiOps) * 100) : 0,
      manualOpPct: humanAiOps ? Math.round((buckets.manual.ops / humanAiOps) * 100) : 0,
      agentDoseU: buckets.agent.doseU,
      manualDoseU: buckets.manual.doseU,
      totalDoseU: humanAiDoseU,
      agentDosePct: humanAiDoseU > 0 ? Math.round((buckets.agent.doseU / humanAiDoseU) * 100) : 0,
      manualDosePct: humanAiDoseU > 0 ? Math.round((buckets.manual.doseU / humanAiDoseU) * 100) : 0,
    },
    scores,
    recentEvaluated,
  };
}

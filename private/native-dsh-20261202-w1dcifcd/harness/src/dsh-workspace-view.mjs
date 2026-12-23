const internalSources = new Set(['runtime-context', 'compact-checkpoint', 'skill-catalog', 'skill-invocation', 'sweet-empty-reply-retry']);
const takeReasoning = (blocks, limit) => {
  const raw = Array.isArray(blocks)
    ? blocks.filter(block => block?.type === 'reasoning' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
  return raw.length > limit ? raw.slice(-limit) : raw;
};
function fallbackFromReasoning(reasoning) {
  const cleaned = (reasoning ?? '').trim();
  if (!cleaned) return '';
  const idxOp = cleaned.lastIndexOf('本轮操作');
  const idxPatient = cleaned.lastIndexOf('给患者');
  const start = idxOp >= 0 ? idxOp : idxPatient;
  if (start >= 0 && cleaned.length - start >= 12) {
    return cleaned.slice(start).trim();
  }
  return '（本轮模型仅输出了思考过程、未生成可见正文，可展开上方「处理过程」查看。）';
}
const takeText = (blocks, limit) => {
  const raw = typeof blocks === 'string' ? blocks : Array.isArray(blocks)
    ? blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
  return raw.length > limit ? raw.slice(0, limit) + '\n…' : raw;
};

function inputSource(data, text) {
  const source = data.source?.kind;
  if (source === 'schedule') return 'schedule';
  if (source === 'sweet-glucose' || text.startsWith('后台目标唤醒。')) return 'monitor';
  return 'user';
}

function relayState(tool, message, at) {
  if (!['aaps_read_pump_status', 'read_goal_observation'].includes(tool)) return null;
  let payload;
  try { payload = JSON.parse(takeText(message.content, 128_000)); } catch {}
  const result = tool === 'read_goal_observation' ? payload?.device : payload;
  if (message.isError || result?.status !== 'succeeded') {
    return {state: 'unavailable', at};
  }
  const connection = result.connection ?? (result.data?.offline === true ? 'offline' :
    result.data?.offline === false ? 'online' : 'unknown');
  return {state: ['online', 'offline'].includes(connection) ? connection : 'unknown', at};
}

function projectEvents(events) {
  const turns = [];
  let turn, model, relay;
  for (const event of events) {
    const {type, data: d, time, seq} = event;
    if (type === 'request/header' && d.header?.config?.model) model = d.header.config.model;
    if (type === 'turn/start') {
      turn = {id: d.turn, at: time, status: 'running', items: [], _lastReasoning: null};
      turns.push(turn);
      continue;
    }
    if (!turn) continue;
    if (type === 'turn/end') {
      turn.status = d.reason?.kind ?? 'interrupted';
      turn.finishedAt = time;
      if (turn.status === 'completed' && !turn.items.some(i => i.type === 'assistant') && turn._lastReasoning) {
        const recovered = fallbackFromReasoning(turn._lastReasoning.text);
        if (recovered) turn.items.push({id: turn._lastReasoning.seq, type: 'assistant', text: recovered, at: turn._lastReasoning.at});
      }
      delete turn._lastReasoning;
      turn = null;
    } else if (type === 'user/message' && !internalSources.has(d.source?.kind)) {
      const text = [...(d.content??[]).filter(p=>p.type==='image').map(p=>'📎 '+(p.attachment?.name||'图片')),takeText(d.content,6000)].filter(Boolean).join('\n');
      if (text.trim()) turn.items.push({id: seq, type: inputSource(d, text), text, at: time,
        ...(typeof d.source?.rpcId === 'string' ? {requestId: d.source.rpcId} : {})});
    } else if (type === 'assistant/message') {
      const text = takeText(d.message?.content, 8500);
      const trimmed = text.trim();
      const hasToolCall = Array.isArray(d.message?.content) && d.message.content.some(p => p?.type === 'tool-call');
      if (trimmed && !(hasToolCall && /^[.。…\s]+$/.test(trimmed))) turn.items.push({id: seq, type: 'assistant', text, at: time});
      else {
        const reasoning = takeReasoning(d.message?.content, 8500);
        if (reasoning.trim()) turn._lastReasoning = {seq, text: reasoning, at: time};
      }
    } else if (type === 'tool/call') {
      turn.items.push({id: seq, type: 'tool', at: time, name: d.name, callId: d.callId,
        input: typeof d.arguments === 'string' ? d.arguments.slice(0, 1500) : ''});
    } else if (type === 'tool/result') {
      const item = turn.items.findLast(i => i.type === 'tool' && i.callId === d.message?.toolCallId);
      if (item) {
        item.output = takeText(d.message.content, 1800);
        item.error = Boolean(d.message.isError);
        relay = relayState(item.name, d.message, time) ?? relay;
      }
    } else if (type === 'compaction/end') {
      turn.items.push({id: seq, type: 'compact', at: time});
    }
  }
  for (const t of turns) delete t._lastReasoning;
  return {model: typeof model === 'string' ? model.slice(0, 100) : null, relay, turns};
}

export function projectWorkspaceConversation(events) {
  const {model, relay, turns} = projectEvents(events);
  const recent = [];
  let bytes = 0;
  for (const entry of turns.reverse()) {
    if (!entry.items.length) continue;
    entry.items = entry.items.slice(-30);
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (recent.length && (recent.length === 18 || bytes + size > 700_000)) break;
    recent.push(entry);
    bytes += size;
  }
  return {model, relay, turns: recent.reverse()};
}

const BJ_OFFSET_MS = 8 * 3_600_000;
const ACTION_TOOL_NAMES = new Set([
  'aaps_bolus', 'aaps_extended_bolus', 'aaps_cancel_extended_bolus',
  'aaps_temp_basal_absolute', 'aaps_temp_basal_percent', 'aaps_cancel_temp_basal',
  'aaps_temp_target', 'aaps_record_carbs', 'aaps_update_safety_limits', 'aaps_update_profile',
]);
const PERIOD_SPECS = [
  {id: 'night', label: '凌晨 0–6', minH: 0, maxH: 6},
  {id: 'morning', label: '上午 6–12', minH: 6, maxH: 12},
  {id: 'afternoon', label: '下午 12–18', minH: 12, maxH: 18},
  {id: 'evening', label: '晚上 18–24', minH: 18, maxH: 24},
];

function toMs(time) {
  const n = typeof time === 'number' ? time : Date.parse(time);
  return Number.isFinite(n) ? n : null;
}
function localDateKey(time) {
  const ms = toMs(time);
  if (ms === null) return null;
  const d = new Date(ms + BJ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function localDateLabel(dateKey) {
  const parts = String(dateKey || '').split('-');
  if (parts.length !== 3) return dateKey;
  return `${Number(parts[1])}月${Number(parts[2])}日`;
}
function localPeriodId(time) {
  const ms = toMs(time);
  if (ms === null) return 'morning';
  const h = new Date(ms + BJ_OFFSET_MS).getUTCHours();
  if (h < 6) return 'night';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

const dayIndexCache = new WeakMap();

/**
 * Lightweight multi-scale index over the ENTIRE session across ALL days (cached by session.seq).
 * Enables instant Day-level and Intra-day (night/morning/afternoon/evening) navigation without
 * truncating or losing any historical context.
 */
export function workspaceDayIndex(session) {
  if (!session || typeof session.snapshotEvents !== 'function') {
    return {totalTurns: 0, totalDays: 0, days: []};
  }
  const seq = session.seq ?? 0;
  const cached = dayIndexCache.get(session);
  if (cached && cached.seq === seq) return cached.value;

  const events = session.snapshotEvents(0, seq);
  const byDay = new Map();
  let curTurn = null;
  let totalTurns = 0;

  const flushTurn = () => {
    if (!curTurn || !curTurn.hasVisible) { curTurn = null; return; }
    const key = curTurn.dateKey;
    if (!key) { curTurn = null; return; }
    totalTurns++;
    let day = byDay.get(key);
    if (!day) {
      day = {
        date: key,
        label: localDateLabel(key),
        turnCount: 0,
        userCount: 0,
        actionCount: 0,
        compactCount: 0,
        firstAt: curTurn.at,
        lastAt: curTurn.at,
        firstSeq: curTurn.startSeq,
        lastSeq: curTurn.endSeq,
        _periods: new Map(),
      };
      byDay.set(key, day);
    }
    day.turnCount++;
    if (curTurn.hasUser) day.userCount++;
    if (curTurn.hasAction) day.actionCount++;
    if (curTurn.hasCompact) day.compactCount++;
    if (curTurn.at < day.firstAt) day.firstAt = curTurn.at;
    if (curTurn.at > day.lastAt) day.lastAt = curTurn.at;
    if (curTurn.startSeq < day.firstSeq) day.firstSeq = curTurn.startSeq;
    if (curTurn.endSeq > day.lastSeq) day.lastSeq = curTurn.endSeq;

    const pid = localPeriodId(curTurn.at);
    let per = day._periods.get(pid);
    if (!per) {
      const spec = PERIOD_SPECS.find(p => p.id === pid) ?? PERIOD_SPECS[1];
      per = {id: pid, label: spec.label, count: 0, userCount: 0, actionCount: 0, firstAt: curTurn.at, firstTurnId: curTurn.id};
      day._periods.set(pid, per);
    }
    per.count++;
    if (curTurn.hasUser) per.userCount++;
    if (curTurn.hasAction) per.actionCount++;
    curTurn = null;
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const {type, data: d, time, seq: evSeq} = ev;
    if (type === 'turn/start') {
      flushTurn();
      curTurn = {
        id: d?.turn,
        at: toMs(time) ?? Date.now(),
        dateKey: localDateKey(time),
        startSeq: evSeq ?? i,
        endSeq: evSeq ?? i,
        hasVisible: false,
        hasUser: false,
        hasAction: false,
        hasCompact: false,
      };
      continue;
    }
    if (!curTurn) continue;
    curTurn.endSeq = evSeq ?? i;
    if (type === 'turn/end') {
      flushTurn();
    } else if (type === 'user/message' && !internalSources.has(d?.source?.kind)) {
      curTurn.hasVisible = true;
      const src = d?.source?.kind;
      const text = takeText(d?.content, 120);
      if (src !== 'schedule' && src !== 'sweet-glucose' && !text.startsWith('后台目标唤醒。')) curTurn.hasUser = true;
    } else if (type === 'assistant/message') {
      curTurn.hasVisible = true;
    } else if (type === 'tool/call') {
      curTurn.hasVisible = true;
      if (ACTION_TOOL_NAMES.has(d?.name)) curTurn.hasAction = true;
    } else if (type === 'compaction/end') {
      curTurn.hasVisible = true;
      curTurn.hasCompact = true;
    }
  }
  flushTurn();

  const days = [...byDay.values()]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(day => ({
      date: day.date,
      label: day.label,
      turnCount: day.turnCount,
      userCount: day.userCount,
      actionCount: day.actionCount,
      compactCount: day.compactCount,
      firstAt: day.firstAt,
      lastAt: day.lastAt,
      periods: PERIOD_SPECS.map(s => day._periods.get(s.id)).filter(Boolean),
    }));

  const value = {totalTurns, totalDays: days.length, days};
  dayIndexCache.set(session, {seq, value});
  return value;
}

/**
 * Loads EVERY SINGLE turn belonging to a specific Asia/Shanghai calendar date (`YYYY-MM-DD`) in full.
 */
export function workspaceDayTurns(session, dateStr) {
  if (!session || typeof session.snapshotEvents !== 'function' || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
    return {date: dateStr, turns: [], prevDate: null, nextDate: null};
  }
  const index = workspaceDayIndex(session);
  const idx = index.days.findIndex(d => d.date === dateStr);
  const prevDate = idx >= 0 && idx + 1 < index.days.length ? index.days[idx + 1].date : null;
  const nextDate = idx > 0 ? index.days[idx - 1].date : null;

  const events = session.snapshotEvents(0, session.seq);
  const {turns} = projectEvents(events);
  const matched = turns.filter(t => t.items.length > 0 && localDateKey(t.at) === dateStr);
  return {date: dateStr, turns: matched, prevDate, nextDate};
}

// The cursor is an exclusive event offset. A page can split a long turn while
// retaining the same turn ID and the final tool result on either side.
export function workspaceHistoryPage(session, before) {
  const limit = Math.min(before ?? session.seq, session.seq);
  let start = limit, end = limit;
  if (end > 0 && session.eventAt(end - 1)?.type !== 'turn/end') {
    while (end < session.seq && session.eventAt(end).type !== 'turn/start') end++;
  }
  let count = 0, bytes = 0, firstItem;
  const turns = [];
  while (start > 0) {
    do { start--; } while (start > 0 && session.eventAt(start).type !== 'turn/start');
    const turn = projectEvents(session.snapshotEvents(start, end)).turns[0];
    end = start;
    if (!turn) continue;
    const items = [];
    for (let i = turn.items.length - 1; i >= 0; i--) {
      const item = turn.items[i];
      if (item.id >= limit) continue;
      const size = Buffer.byteLength(JSON.stringify(item));
      if (count >= 240 || turns.length >= 36 || (count && bytes + size > 1_100_000)) {
        if (items.length) turns.push({...turn, items: items.reverse()});
        return {turns: turns.reverse(), nextBefore: firstItem};
      }
      firstItem = item.id;
      items.push(item);
      count++;
      bytes += size;
    }
    if (items.length) turns.push({...turn, items: items.reverse()});
  }
  return {turns: turns.reverse(), nextBefore: null};
}

export function createWorkspaceSnapshot({agent, state, config, nextReviewAt, conversation, schedules = [], dayIndex = null}) {
  const time = value => Number.isFinite(value) ? value : null;
  const latest = state.cgmWake;
  const conditions = (state.nextWakeGroup?.conditions ?? []).map(c => ({
    type: c.type, at: time(c.at), changeMmolL: time(c.changeMmolL), direction: c.direction,
    below: time(c.below), above: time(c.above),
    deviationMmolL: time(c.deviationMmolL), aboveMmolL: time(c.aboveMmolL), belowMmolL: time(c.belowMmolL),
    sustainSamples: time(c.sustainSamples),
    holdMinutes: time(c.holdMinutes), waitMinutes: time(c.waitMinutes),
    minSlope30m: time(c.minSlope30m), maxSlope30m: time(c.maxSlope30m),
    abovePerHr: time(c.abovePerHr), belowPerHr: time(c.belowPerHr), windowMinutes: time(c.windowMinutes),
    minBg: time(c.minBg), maxBg: time(c.maxBg),
    minDeltaPerHr: time(c.minDeltaPerHr), minSlopePerHr: time(c.minSlopePerHr), maxSlopePerHr: time(c.maxSlopePerHr),
    fromBelowPerHr: time(c.fromBelowPerHr), fromAbovePerHr: time(c.fromAbovePerHr),
    ...(c.label ? {label: String(c.label).slice(0, 40)} : {}),
    ...(c.plan ? {plan: String(c.plan).slice(0, 240)} : {}),
    operationId: c.operationId,
  }));
  const fc = state.nextWakeGroup?.forecast;
  return {
    sessionId: state.sessionId,
    status: agent.status === 'running' ? 'running' : 'idle',
    queued: agent.inbox.nextTurn.length,
    ...conversation,
    cgm: Number.isFinite(latest?.valueMgdl) && Number.isFinite(latest.lastAt)
      ? {mmolL: Math.round(latest.valueMgdl / 1.8) / 10, at: latest.lastAt} : null,
    relay: config.relay ? {...(conversation.relay ?? {state: 'unknown'}),
      mode: config.relay.mode ?? 'read'} : {state: 'unconfigured'},
    nextReviewAt: nextReviewAt ?? null,
    monitor: state.monitor ? {intervalMinutes: state.monitor.intervalMinutes, lastCheckedAt: state.monitor.lastCheckedAt,
      nextAt: state.monitor.nextAt, retryAt: state.monitor.retryAt ?? null, probe: state.monitor.probe ?? null,
      lastReadStatus: state.monitor.lastReadStatus ?? null} : null,
    schedules: schedules.slice(0, 20).map(task => ({title: String(task.title ?? '').slice(0, 100), at: task.scheduledAt})),
    conditions,
    nextWakeMeta: state.nextWakeGroup ? {
      createdAt: time(state.nextWakeGroup.createdAt),
      reason: String(state.nextWakeGroup.reason ?? '').slice(0, 120),
      ...(fc ? {forecast: {
        endAt: time(fc.endAt), endBg: time(fc.endBg),
        targetAt: time(fc.targetAt), targetBg: time(fc.targetBg),
        deviationMmolL: time(fc.deviationMmolL),
      }} : {}),
    } : null,
    ...(dayIndex ? {dayIndex} : {}),
  };
}

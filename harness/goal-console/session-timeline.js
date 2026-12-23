const writeTools = new Set([
  'aaps_record_carbs', 'aaps_bolus', 'aaps_extended_bolus', 'aaps_cancel_extended_bolus',
  'aaps_temp_basal_absolute', 'aaps_temp_basal_percent', 'aaps_cancel_temp_basal', 'aaps_temp_target', 'aaps_update_safety_limits', 'aaps_update_profile',
]);
const receiptLabel = {pending: '中转站已接收', succeeded: '指令回执成功', failed: '指令返回失败', unverified: '结果未核实'};
const sourceLabel = {user: '用户消息', monitor: '监测唤醒', schedule: '定时复盘', compact: '上下文压缩', assistant: '助手回复'};
const SVG_NS = 'http://www.w3.org/2000/svg';
const MINUTE = 60_000;
const node = (tag, cls, label) => {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (label) element.textContent = label;
  return element;
};
const svgEl = (tag, attrs = {}, text) => {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) element.setAttribute(k, String(v));
  if (text != null) element.textContent = String(text);
  return element;
};
const excerpt = value => String(value ?? '').replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
const fmtNum = v => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
};
const toMs = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsedMs = Date.parse(value);
  return Number.isFinite(parsedMs) ? parsedMs : null;
};
const fmtClockHm = ms => {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 8 * 3_600_000);
  return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
};
const fmtCompactStamp = ms => {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 8 * 3_600_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}/${dd} ${fmtClockHm(ms)}`;
};

function parsed(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function messageExcerpt(item) {
  const text = String(item.text ?? '');
  const lines = text.split('\n');
  if (item.type === 'schedule') {
    const batch = lines.find(line => line.startsWith('reminders_json:'));
    if (batch || text.startsWith('[SCHEDULE REMINDER')) {
      const tasks = parsed(batch?.slice('reminders_json:'.length));
      return Array.isArray(tasks) ? tasks.map(task => task.reminder_prompt).filter(Boolean).join('\n') : '';
    }
  }
  if (item.type === 'monitor') {
    return lines.filter(line => line.trim() && !/^(血糖监测事件 ·|后台目标唤醒。|复查 hook |如需进一步判断|")/.test(line))
      .join('\n').replace(/\bcmd_[A-Za-z0-9_-]+\b/g, '指令');
  }
  return text;
}

function receiptState(value) {
  if (value?.errorCode === 'execution_status_unknown') return '结果未核实';
  if (value?.data?.source === 'relay_audit_receipt' && value.status === 'succeeded') return '设备执行回执成功';
  return receiptLabel[value?.status] ?? '执行结果未核实';
}

export function deviceCommandStatus(item) {
  if (item.type !== 'tool' || !writeTools.has(item.name)) return null;
  if (item.error) return '调用失败';
  return item.output == null ? '等待结果' : receiptState(parsed(item.output));
}

function commandStateKind(item, opReceipts) {
  if (item.error) return 'fail';
  const out = parsed(item.output);
  if (!out) return item.output == null ? 'pending' : 'info';
  if (out.blocked || /^blocked_|^error$|^failed$|^rejected$/.test(String(out.status ?? ''))) return 'fail';
  const receipt = out.operationId && opReceipts.get(out.operationId);
  const status = receipt?.status ?? out.status;
  if (status === 'succeeded') return 'ok';
  if (status === 'failed' || status === 'rejected') return 'fail';
  if (status === 'pending' || status === 'accepted' || status === 'queued') return 'pending';
  return 'info';
}

export function extractTurnActions(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const opReceipts = new Map();
  for (const item of items) {
    if (item.type === 'tool' && item.name === 'aaps_get_operation_status' && item.output) {
      const out = parsed(item.output);
      if (out?.operationId && out.status) opReceipts.set(out.operationId, out);
    }
  }
  const actions = [];
  let wakeChip = null;
  for (const item of items) {
    if (item.type !== 'tool') continue;
    const args = parsed(item.input) ?? {};
    const state = writeTools.has(item.name) ? commandStateKind(item, opReceipts) : (item.error ? 'fail' : 'info');
    if (item.name === 'aaps_bolus') {
      actions.push({tone: 'bolus', icon: '💉', text: `${fmtNum(args.insulinU) || '?'}U`, state});
    } else if (item.name === 'aaps_extended_bolus') {
      const dur = Number.isFinite(Number(args.durationMinutes)) ? `/${Math.round(Number(args.durationMinutes))}m` : '';
      actions.push({tone: 'bolus', icon: '💉', text: `方波 ${fmtNum(args.insulinU) || '?'}U${dur}`, state});
    } else if (item.name === 'aaps_cancel_extended_bolus') {
      actions.push({tone: 'basal-down', icon: '⏹', text: '停方波', state});
    } else if (item.name === 'aaps_temp_basal_percent') {
      const pct = Number(args.percent);
      const dur = Number.isFinite(Number(args.durationMinutes)) ? `${Math.round(Number(args.durationMinutes))}m` : '';
      if (pct === 0) actions.push({tone: 'basal-down', icon: '⏸', text: `停基础${dur ? ' ' + dur : ''}`, state});
      else if (Number.isFinite(pct) && pct < 100) actions.push({tone: 'basal-down', icon: '↘', text: `基础 ${pct}%${dur ? '·' + dur : ''}`, state});
      else actions.push({tone: 'basal-up', icon: '↗', text: `基础 ${Number.isFinite(pct) ? pct + '%' : ''}${dur ? '·' + dur : ''}`, state});
    } else if (item.name === 'aaps_temp_basal_absolute') {
      const rate = fmtNum(args.rateUph ?? args.rate);
      const dur = Number.isFinite(Number(args.durationMinutes)) ? `${Math.round(Number(args.durationMinutes))}m` : '';
      actions.push({tone: 'basal-up', icon: '〰', text: `${rate || '?'}U/h${dur ? '·' + dur : ''}`, state});
    } else if (item.name === 'aaps_cancel_temp_basal') {
      actions.push({tone: 'basal-resume', icon: '▶', text: '恢复基础', state});
    } else if (item.name === 'aaps_temp_target') {
      const low = fmtNum(args.lowMmolL ?? args.targetMmolL ?? args.low);
      const high = fmtNum(args.highMmolL ?? args.high);
      const label = low && high && high !== low ? `${low}–${high}` : (low || high || '');
      actions.push({tone: 'target', icon: '🎯', text: `目标${label ? ' ' + label : ''}`, state});
    } else if (item.name === 'aaps_record_carbs') {
      const g = fmtNum(args.carbsG ?? args.carbs);
      const food = String(args.food ?? '').trim().replace(/\s+/g, '').slice(0, 5);
      actions.push({tone: 'carb', icon: '🍎', text: `${g || '?'}g${food ? ' ' + food : ''}`, state});
    } else if (item.name === 'send_user_alarm') {
      const crit = args.severity === 'critical';
      actions.push({tone: 'alarm', icon: crit ? '🚨' : '🔔', text: crit ? '危急告警' : '告警', state: item.error ? 'fail' : 'info'});
    } else if (item.name === 'reconcile_glucose_balance' && args.action === 'record') {
      actions.push({tone: 'device', icon: args.kind === 'site_change' ? '🔄' : '⚖', text: args.kind === 'site_change' ? '换贴片' : '平账', state: item.error ? 'fail' : 'info'});
    } else if (item.name === 'manage_prediction_model' && args.action && args.action !== 'inspect') {
      actions.push({tone: 'device', icon: '⚙', text: '校准', state: item.error ? 'fail' : 'info'});
    } else if (item.name === 'manage_therapy_skills' && args.action === 'save') {
      actions.push({tone: 'device', icon: '📘', text: '存疗法', state: item.error ? 'fail' : 'info'});
    } else if (item.name === 'set_next_wake' && !item.error && !args.cancel) {
      const conds = Array.isArray(args.conditions) ? args.conditions : [];
      const timeCond = conds.find(c => c?.type === 'time' && Number.isFinite(Number(c.afterMinutes)));
      const mins = Number.isFinite(Number(timeCond?.afterMinutes))
        ? Math.round(Number(timeCond.afterMinutes))
        : (Number.isFinite(Number(args.afterMinutes)) ? Math.round(Number(args.afterMinutes)) : null);
      if (mins != null) wakeChip = {tone: 'wake', icon: '⏱', text: `${mins}m`, state: 'info'};
    }
  }
  const hasCompact = items.some(i => i.type === 'compact');
  if (!actions.length) {
    actions.push(hasCompact
      ? {tone: 'observe', icon: '🗜', text: '压缩', state: 'info'}
      : {tone: 'observe', icon: '○', text: '观察', state: 'info'});
  }
  if (wakeChip) actions.push(wakeChip);
  return actions.slice(0, 5);
}

export function extractTurnGlucoseFallback(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const obsItem = items.findLast(i => i.type === 'tool' && i.name === 'read_goal_observation' && typeof i.output === 'string' && !i.error);
  if (!obsItem) return null;
  const raw = obsItem.output;
  const points = [];
  for (const m of raw.matchAll(/"at"\s*:\s*(\d{10,14})\s*,\s*"mmolL"\s*:\s*(\d+(?:\.\d+)?)/g)) {
    const at = Number(m[1]), mmolL = Number(m[2]);
    if (Number.isFinite(at) && Number.isFinite(mmolL) && mmolL > 0.5 && mmolL < 40) points.push({at, mmolL});
  }
  const bgMatch = /"currentMmolL"\s*:\s*(\d+(?:\.\d+)?)/.exec(raw);
  const slopeMatch = /"slopeMmolPerHour"\s*:\s*(-?\d+(?:\.\d+)?)/.exec(raw);
  const currentMmolL = bgMatch ? Number(bgMatch[1]) : (points.at(-1)?.mmolL ?? null);
  const slopePerHr = slopeMatch ? Number(slopeMatch[1]) : null;
  if (!points.length && currentMmolL == null) return null;
  points.sort((a, b) => a.at - b.at);
  return {points, currentMmolL, slopePerHr};
}

export function sliceTurnGlucoseWindow(turnAt, entry, glucoseCtx) {
  const atMs = toMs(turnAt);
  const rawRange = glucoseCtx?.range;
  const low = Number.isFinite(Number(rawRange?.minMmolL ?? rawRange?.low)) ? Number(rawRange?.minMmolL ?? rawRange?.low) : 4.0;
  const high = Number.isFinite(Number(rawRange?.maxMmolL ?? rawRange?.high)) ? Number(rawRange?.maxMmolL ?? rawRange?.high) : 8.0;
  const targetLow = low > 0 ? low : 4.0;
  const targetHigh = high > targetLow ? high : 8.0;
  if (!Number.isFinite(atMs)) return {points: [], currentBg: null, anchorAt: null, slopePerHr: null, zone: 'none', low: targetLow, high: targetHigh, start: 0, end: 0};

  const start = atMs - 60 * MINUTE;
  const end = atMs + 20 * MINUTE;
  const livePts = Array.isArray(glucoseCtx?.points) ? glucoseCtx.points : [];
  let windowPts = livePts
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL) && p.at >= start && p.at <= end)
    .map(p => ({at: p.at, mmolL: Number(p.mmolL)}));

  const fb = entry?.obsFallback ?? null;
  if (!windowPts.length && fb?.points?.length) {
    windowPts = fb.points.filter(p => p.at >= start && p.at <= end);
  }
  windowPts.sort((a, b) => a.at - b.at);

  let anchor = null;
  for (const p of windowPts) {
    if (Math.abs(p.at - atMs) <= 15 * MINUTE && (!anchor || Math.abs(p.at - atMs) < Math.abs(anchor.at - atMs))) {
      anchor = p;
    }
  }
  const currentBg = anchor?.mmolL ?? (Number.isFinite(fb?.currentMmolL) ? fb.currentMmolL : null);
  const anchorAt = anchor?.at ?? (currentBg != null ? atMs : null);
  if (!windowPts.length && currentBg != null) {
    if (Number.isFinite(fb?.slopePerHr)) {
      const prevBg = Math.max(1.5, Math.min(28, Math.round((currentBg - fb.slopePerHr * 0.5) * 10) / 10));
      windowPts = [{at: atMs - 30 * MINUTE, mmolL: prevBg}, {at: atMs, mmolL: currentBg}];
    } else {
      windowPts = [{at: atMs, mmolL: currentBg}];
    }
  }

  let slopePerHr = Number.isFinite(fb?.slopePerHr) ? fb.slopePerHr : null;
  if (slopePerHr == null && anchor && windowPts.length >= 2) {
    const earlier = windowPts.filter(p => p.at <= anchor.at - 8 * MINUTE && p.at >= anchor.at - 35 * MINUTE);
    const ref = earlier.at(-1);
    if (ref) {
      const dtH = (anchor.at - ref.at) / 3_600_000;
      if (dtH > 0) slopePerHr = Math.round(((anchor.mmolL - ref.mmolL) / dtH) * 10) / 10;
    }
  }
  const zone = currentBg == null ? 'none' : (currentBg < targetLow ? 'low' : (currentBg > targetHigh ? 'high' : 'in'));
  return {points: windowPts, currentBg, anchorAt, slopePerHr, zone, low: targetLow, high: targetHigh, start, end};
}

function trendArrow(slopePerHr) {
  if (!Number.isFinite(slopePerHr)) return '';
  if (slopePerHr >= 2.5) return '↑';
  if (slopePerHr >= 0.8) return '↗';
  if (slopePerHr <= -2.5) return '↓';
  if (slopePerHr <= -0.8) return '↘';
  return '→';
}

function zoneColor(v, low, high) {
  if (v < low) return '#dc2626';
  if (v > high) return '#d97706';
  return '#1f7a5c';
}

function buildSparklineSvg(win, turnAtMs) {
  const W = 252, H = 68;
  const padL = 4, padR = 24, padT = 7, padB = 16;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const vals = win.points.map(p => p.mmolL);
  const yMin = Math.max(1.5, Math.floor(Math.min(win.low - 0.8, ...vals) * 2) / 2);
  const yMax = Math.min(26, Math.ceil(Math.max(win.high + 1.0, ...vals) * 2) / 2);
  const ySpan = Math.max(2.5, yMax - yMin);
  const xSpan = Math.max(1, win.end - win.start);
  const xOf = at => padL + ((at - win.start) / xSpan) * plotW;
  const yOf = v => padT + (1 - (v - yMin) / ySpan) * plotH;

  const svg = svgEl('svg', {class: 'tlp-svg', viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true'});
  const yHigh = yOf(win.high), yLow = yOf(win.low);
  // Target range band
  svg.append(svgEl('rect', {
    x: padL, y: Math.min(yHigh, yLow), width: plotW, height: Math.max(1, Math.abs(yLow - yHigh)),
    rx: 2, fill: 'rgba(31, 122, 92, 0.09)',
  }));
  for (const [val, y] of [[win.high, yHigh], [win.low, yLow]]) {
    svg.append(svgEl('line', {
      x1: padL, y1: y.toFixed(1), x2: padL + plotW, y2: y.toFixed(1),
      stroke: val === win.low ? 'rgba(220,38,38,0.28)' : 'rgba(217,119,6,0.28)',
      'stroke-width': '0.8', 'stroke-dasharray': '2.5 2.5',
    }));
    svg.append(svgEl('text', {
      x: padL + plotW + 3, y: (y + 3).toFixed(1),
      fill: '#7e8e86', 'font-size': '8.5', 'font-family': 'ui-monospace, monospace',
    }, fmtNum(val)));
  }

  // Vertical hairline at turn timestamp T
  const tx = xOf(turnAtMs);
  svg.append(svgEl('line', {
    x1: tx.toFixed(1), y1: padT - 2, x2: tx.toFixed(1), y2: padT + plotH,
    stroke: 'rgba(28, 43, 37, 0.28)', 'stroke-width': '1', 'stroke-dasharray': '2 2',
  }));

  // Draw segmented curve colored by clinical zone (break on >20m gaps)
  const pts = win.points;
  const bottomY = padT + plotH;
  if (pts.length >= 2) {
    let segStart = 0;
    for (let i = 1; i <= pts.length; i++) {
      const gap = i === pts.length || pts[i].at - pts[i - 1].at > 20 * MINUTE;
      if (gap) {
        if (i - segStart >= 2) {
          const areaPts = [`${xOf(pts[segStart].at).toFixed(1)},${bottomY.toFixed(1)}`];
          for (let k = segStart; k < i; k++) areaPts.push(`${xOf(pts[k].at).toFixed(1)},${yOf(pts[k].mmolL).toFixed(1)}`);
          areaPts.push(`${xOf(pts[i - 1].at).toFixed(1)},${bottomY.toFixed(1)}`);
          svg.append(svgEl('polygon', {points: areaPts.join(' '), fill: 'rgba(31, 122, 92, 0.06)'}));
          for (let k = segStart + 1; k < i; k++) {
            const p0 = pts[k - 1], p1 = pts[k];
            const mid = (p0.mmolL + p1.mmolL) / 2;
            svg.append(svgEl('line', {
              x1: xOf(p0.at).toFixed(1), y1: yOf(p0.mmolL).toFixed(1),
              x2: xOf(p1.at).toFixed(1), y2: yOf(p1.mmolL).toFixed(1),
              stroke: zoneColor(mid, win.low, win.high), 'stroke-width': '2', 'stroke-linecap': 'round',
            }));
          }
        }
        segStart = i;
      }
    }
  }

  // Highlight anchor dot at turn timestamp
  if (win.currentBg != null && win.anchorAt != null) {
    const ax = xOf(win.anchorAt), ay = yOf(win.currentBg);
    const col = zoneColor(win.currentBg, win.low, win.high);
    svg.append(svgEl('circle', {cx: ax.toFixed(1), cy: ay.toFixed(1), r: '5.5', fill: col, opacity: '0.18'}));
    svg.append(svgEl('circle', {cx: ax.toFixed(1), cy: ay.toFixed(1), r: '3.2', fill: col, stroke: '#fff', 'stroke-width': '1.4'}));
  }

  // Minimal x-axis clock labels
  svg.append(svgEl('text', {x: padL, y: H - 3, fill: '#8a9991', 'font-size': '8.5'}, '-1h'));
  svg.append(svgEl('text', {
    x: tx.toFixed(1), y: H - 3, 'text-anchor': 'middle', fill: '#354940', 'font-size': '8.5', 'font-weight': '600',
  }, fmtClockHm(turnAtMs)));
  if (pts.some(p => p.at > turnAtMs + 5 * MINUTE)) {
    svg.append(svgEl('text', {x: padL + plotW, y: H - 3, 'text-anchor': 'end', fill: '#8a9991', 'font-size': '8.5'}, '+20m'));
  }
  return svg;
}

// A session turn has one position on the rail, even as its tools and replies arrive.
export function turnEntry(turn, toolName) {
  const prompt = turn.items.find(item => ['user', 'monitor', 'schedule'].includes(item.type));
  const reply = turn.items.findLast(item => item.type === 'assistant');
  const source = prompt ?? reply;
  const content = source ? messageExcerpt(source).replace(/[*#`]/g, '').trim() : '';
  const first = content.split(/[\n。！？!?]/, 1)[0].trim();
  const label = sourceLabel[source?.type] ?? '会话';
  const title = first.length > 36 ? first.slice(0, 35) + '…' : first || (source ? label : '第 ' + turn.id + ' 轮');
  const rest = first.length > 36 ? content.slice(35) : content.slice(first.length).replace(/^[\s。！？!?]+/, '');
  const actionSummary = turn.items.flatMap(item => {
    const outcome = deviceCommandStatus(item);
    return outcome ? [toolName(item.name) + ' · ' + outcome] : [];
  });
  const text = actionSummary.length ? actionSummary.join('、') : rest || (prompt && reply ? '回复 · ' + reply.text : '');
  const userBrief = prompt?.type === 'user' ? first.slice(0, 14) : '';
  return {
    kind: actionSummary.length ? 'decision' : 'turn',
    label: actionSummary.length ? '设备指令' : label,
    sourceType: source?.type ?? 'turn',
    userBrief,
    title,
    text: excerpt(text),
    actions: extractTurnActions(turn),
    obsFallback: extractTurnGlucoseFallback(turn),
    at: turn.at,
    until: turn.finishedAt ?? turn.items.at(-1)?.at ?? turn.at,
  };
}

export const anchorId = (turn, item) => 'event-' + turn.id + '-' + item.id;

// History pages can split a turn, while live snapshots can omit its earlier items.
// Prefer the most recent live representation of any repeated tool call (including its receipt).
export function mergeTurns(stored, batch, live) {
  for (const turn of batch) {
    const previous = stored.get(turn.id);
    if (!previous) {
      stored.set(turn.id, turn);
      continue;
    }
    const items = new Map(previous.items.map(item => [item.id, item]));
    let changed = false;
    for (const item of turn.items) {
      const old = items.get(item.id);
      if (!old || (live && JSON.stringify(old) !== JSON.stringify(item)) ||
          (!live && old.output == null && item.output != null)) {
        changed = true;
        items.set(item.id, item);
      }
    }
    const meta = live || (previous.status === 'running' && turn.status !== 'running') ? turn : previous;
    if (changed || meta.status !== previous.status || meta.finishedAt !== previous.finishedAt) {
      stored.set(turn.id, {...meta, items: [...items.values()].sort((a, b) => a.id - b.id)});
    }
  }
}

export function alignChildren(parent, desired) {
  let cursor = parent.firstChild;
  for (const element of desired) {
    if (element === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(element, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

export function createSessionTimeline({root, thread, dateTime, toolName, loadOlder, loadUntil, getGlucoseContext}) {
  const older = node('button', 'timeline-older', '↑');
  older.type = 'button';
  older.onclick = loadOlder;
  const dateToggle = node('button', 'timeline-date-toggle', '◷');
  dateToggle.type = 'button';
  dateToggle.title = '按时间定位';
  dateToggle.setAttribute('aria-label', dateToggle.title);
  dateToggle.setAttribute('aria-expanded', 'false');
  const dateForm = node('form', 'timeline-date-form');
  dateForm.id = 'timeline-date-form';
  dateToggle.setAttribute('aria-controls', dateForm.id);
  dateForm.hidden = true;
  const dateLabel = node('label', '', '跳到指定时间（北京时间）');
  const dateInput = node('input', '');
  dateInput.type = 'datetime-local';
  dateInput.step = '1';
  dateInput.required = true;
  dateInput.id = 'timeline-date-input';
  dateLabel.htmlFor = dateInput.id;
  const locate = node('button', 'btn-chip', '定位');
  locate.type = 'submit';
  const cancel = node('button', 'btn-chip', '取消');
  cancel.type = 'button';
  const dateStatus = node('small', '');
  dateStatus.setAttribute('role', 'status');
  dateForm.append(dateLabel, dateInput, locate, cancel, dateStatus);
  const rail = node('div', 'timeline-rail');
  const preview = node('div', 'timeline-preview');
  preview.id = 'session-timeline-preview';
  preview.setAttribute('role', 'tooltip');
  preview.hidden = true;
  const head = node('div', 'tlp-head');
  const meta = node('time', 'tlp-time');
  const bgHero = node('span', 'tlp-bg');
  head.append(meta, bgHero);
  const chartSlot = node('div', 'tlp-chart');
  const actionsRow = node('div', 'tlp-actions');
  preview.append(head, chartSlot, actionsRow);
  root.replaceChildren(dateToggle, older, rail, preview, dateForm);
  const marks = new Map();
  let order = [], active, previewId, frame, pinned, flash, seeking;
  const visibleTop = () => thread.getBoundingClientRect().top + 12;

  function hidePreview() {
    marks.get(previewId)?.button.removeAttribute('aria-describedby');
    previewId = undefined;
    preview.hidden = true;
  }
  function previewAt(id) {
    if (!dateForm.hidden) return;
    const mark = marks.get(id);
    if (!mark) return hidePreview();
    if (previewId !== id) hidePreview();
    previewId = id;
    mark.button.setAttribute('aria-describedby', preview.id);
    const box = mark.button.getBoundingClientRect(), railBox = rail.getBoundingClientRect();
    if (box.bottom <= railBox.top || box.top >= railBox.bottom) return hidePreview();
    const entry = mark.entry;
    const atMs = toMs(entry.at);
    const srcDot = entry.sourceType === 'user' ? '👤 ' : entry.sourceType === 'schedule' ? '⏰ ' : '';
    meta.textContent = srcDot + (Number.isFinite(atMs) ? fmtCompactStamp(atMs) : dateTime(entry.at));

    const win = sliceTurnGlucoseWindow(entry.at, entry, typeof getGlucoseContext === 'function' ? getGlucoseContext() : null);
    bgHero.className = `tlp-bg is-${win.zone}`;
    if (win.currentBg != null) {
      const arrow = trendArrow(win.slopePerHr);
      bgHero.textContent = `${win.currentBg.toFixed(1)}${arrow ? ' ' + arrow : ''}`;
    } else {
      bgHero.textContent = '—';
    }

    if (win.points.length >= 1 && Number.isFinite(atMs)) {
      chartSlot.replaceChildren(buildSparklineSvg(win, atMs));
      chartSlot.classList.remove('is-empty');
    } else {
      chartSlot.replaceChildren(node('span', 'tlp-empty', '暂无该时段血糖曲线'));
      chartSlot.classList.add('is-empty');
    }

    const chips = [];
    if (entry.userBrief) {
      chips.push(node('span', 'tlp-chip is-user', `💬 ${entry.userBrief}${entry.userBrief.length >= 14 ? '…' : ''}`));
    }
    for (const act of entry.actions ?? []) {
      const chip = node('span', `tlp-chip is-${act.tone} st-${act.state}`);
      chip.append(node('span', 'tlp-ic', act.icon), node('span', 'tlp-tx', act.text));
      if (act.state === 'ok' || act.state === 'pending' || act.state === 'fail') {
        const markTxt = act.state === 'ok' ? '✓' : act.state === 'fail' ? '✕' : '•';
        chip.append(node('span', `tlp-st st-${act.state}`, markTxt));
      }
      chips.push(chip);
    }
    actionsRow.replaceChildren(...chips);
    actionsRow.hidden = !chips.length;
    preview.hidden = false;
    const rootBox = root.getBoundingClientRect();
    preview.style.top = Math.max(0, Math.min(rootBox.height - preview.offsetHeight, box.top - rootBox.top)) + 'px';
  }
  function activate(id, reveal = true) {
    if (!id || !marks.has(id)) return;
    const changed = id !== active;
    if (changed) {
      const old = marks.get(active)?.button;
      if (old) { old.removeAttribute('aria-current'); old.tabIndex = -1; }
      active = id;
    }
    const button = marks.get(id).button;
    button.tabIndex = 0;
    button.setAttribute('aria-current', 'location');
    if (!changed || !reveal || previewId || rail.contains(document.activeElement)) return;
    const box = button.getBoundingClientRect(), area = rail.getBoundingClientRect();
    if (box.top < area.top) rail.scrollTop += box.top - area.top;
    else if (box.bottom > area.bottom) rail.scrollTop += box.bottom - area.bottom;
  }
  // Find the conversation turn crossing the top of the transcript.
  function nearby() {
    if (!order.length || !thread.clientHeight) return;
    const top = visibleTop();
    let left = 0, right = order.length - 1;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (document.getElementById(order[middle]).getBoundingClientRect().bottom <= top) left = middle + 1;
      else right = middle;
    }
    return order[left];
  }
  function updateActive() {
    frame = undefined;
    if (root.hidden || !order.length) return;
    if (pinned && Math.abs(pinned.top - thread.scrollTop) <= 1) return;
    pinned = undefined;
    if (flash) {
      document.getElementById(flash)?.classList.remove('timeline-target');
      flash = undefined;
    }
    const atBottom = thread.scrollHeight - thread.clientHeight - thread.scrollTop < 2;
    activate(atBottom ? order.at(-1) : nearby());
  }
  function sync() {
    if (frame === undefined && !root.hidden) frame = requestAnimationFrame(updateActive);
  }
  thread.addEventListener('scroll', sync, {passive: true});
  new ResizeObserver(sync).observe(thread);
  rail.addEventListener('scroll', () => { if (previewId) previewAt(previewId); }, {passive: true});

  function jump(id) {
    const target = document.getElementById(id);
    if (!target) return;
    thread.scrollTop += target.getBoundingClientRect().top - visibleTop();
    pinned = {id, top: thread.scrollTop};
    activate(id, false);
    document.getElementById(flash)?.classList.remove('timeline-target');
    flash = id;
    target.classList.add('timeline-target');
    previewAt(id);
  }
  function closeDate() {
    if (seeking) seeking.abort();
    seeking = undefined;
    dateForm.hidden = true;
    dateToggle.setAttribute('aria-expanded', 'false');
    dateStatus.textContent = '';
    locate.disabled = false;
  }
  dateToggle.onclick = () => {
    if (!dateForm.hidden) { closeDate(); return; }
    hidePreview();
    const displayedTime = marks.get(active)?.entry.at ?? marks.get(order.at(-1))?.entry.at;
    const at = new Date(displayedTime ?? Date.now()).getTime();
    dateInput.value = new Date(at + 8 * 3_600_000).toISOString().slice(0, 19);
    dateForm.hidden = false;
    dateToggle.setAttribute('aria-expanded', 'true');
    dateInput.focus();
  };
  cancel.onclick = () => { closeDate(); dateToggle.focus(); };
  dateForm.onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); cancel.click(); }
  };
  dateForm.onsubmit = async event => {
    event.preventDefault();
    const at = Date.parse(dateInput.value + '+08:00');
    if (!Number.isFinite(at) || seeking) return;
    const request = new AbortController();
    seeking = request;
    locate.disabled = true;
    dateStatus.textContent = '正在查找会话…';
    try {
      await loadUntil(at, request.signal);
      if (request.signal.aborted) return;
      let closest, distance = Infinity;
      for (const id of order) {
        const entry = marks.get(id).entry;
        const delta = Math.max(0, new Date(entry.at).getTime() - at, at - new Date(entry.until).getTime());
        if (delta < distance) { closest = id; distance = delta; }
      }
      if (!closest) { dateStatus.textContent = '该会话还没有记录'; return; }
      closeDate();
      marks.get(closest).button.focus({preventScroll: true});
      const button = marks.get(closest).button;
      rail.scrollTop += button.getBoundingClientRect().top - rail.getBoundingClientRect().top - rail.clientHeight / 2;
      jump(closest);
    } catch (error) {
      if (!request.signal.aborted) dateStatus.textContent = error.message;
    } finally {
      if (seeking === request) { seeking = undefined; locate.disabled = false; }
    }
  };
  const markerFrom = event => event.target.closest('button.timeline-mark');
  rail.addEventListener('pointerover', event => {
    const marker = markerFrom(event);
    if (marker && event.pointerType !== 'touch') previewAt(marker.getAttribute('aria-controls'));
  });
  rail.addEventListener('pointerleave', hidePreview);
  rail.addEventListener('focusin', event => {
    const marker = markerFrom(event);
    if (marker) previewAt(marker.getAttribute('aria-controls'));
  });
  rail.addEventListener('focusout', hidePreview);
  rail.addEventListener('click', event => {
    const marker = markerFrom(event);
    if (marker) jump(marker.getAttribute('aria-controls'));
  });
  rail.addEventListener('keydown', event => {
    if (event.key === 'Escape') { hidePreview(); return; }
    const marker = markerFrom(event);
    if (!marker || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const i = order.indexOf(marker.getAttribute('aria-controls'));
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 :
      Math.max(0, Math.min(order.length - 1, i + (event.key === 'ArrowDown' ? 1 : -1)));
    event.preventDefault();
    marks.get(order[index]).button.focus();
  });
  document.addEventListener('pointerdown', event => {
    if (!root.contains(event.target)) { hidePreview(); closeDate(); }
  });

  function update(turns, pagination) {
    older.hidden = !pagination.more;
    older.disabled = pagination.loading;
    const olderLabel = pagination.error || (pagination.loading ? '正在读取较早的会话记录' : '载入更早的会话记录');
    older.setAttribute('aria-label', olderLabel);
    older.title = olderLabel;
    older.textContent = pagination.error ? '↻' : pagination.loading ? '…' : '↑';
    const ordered = [];
    const retained = new Set();
    for (const turn of turns) {
      const id = 'turn-' + turn.id;
      let mark = marks.get(id);
      if (!mark) {
        const button = node('button', 'timeline-mark');
        button.type = 'button';
        button.tabIndex = -1;
        button.setAttribute('aria-controls', id);
        button.append(node('i', ''));
        marks.set(id, mark = {button});
      }
      if (mark.turn !== turn) {
        mark.turn = turn;
        mark.entry = turnEntry(turn, toolName);
        mark.button.dataset.kind = mark.entry.kind;
        mark.button.setAttribute('aria-label', [dateTime(mark.entry.at), mark.entry.label, mark.entry.title,
          mark.entry.text].filter(Boolean).join(' · '));
      }
      ordered.push(mark.button);
      retained.add(id);
    }
    for (const key of marks.keys()) if (!retained.has(key)) marks.delete(key);
    alignChildren(rail, ordered);
    order = [...retained];
    root.hidden = !order.length && !pagination.more;
    dateToggle.disabled = !order.length;
    if (active && !retained.has(active)) active = undefined;
    if (previewId) previewAt(previewId);
    sync();
  }
  function location() {
    if (root.hidden) return;
    const id = pinned?.id ?? nearby();
    const turn = id && document.getElementById(id);
    if (!turn) return;
    // Older pages can prepend messages inside the same turn. Keep the visible
    // message stationary even though navigation now jumps to the whole turn.
    let element = turn;
    if (!pinned) {
      const top = visibleTop();
      for (const item of turn.children) {
        if (item.id && item.getBoundingClientRect().bottom > top) {
          element = item;
          break;
        }
      }
    }
    return {id: element.id, offset: element.getBoundingClientRect().top - thread.getBoundingClientRect().top};
  }
  function restore(saved) {
    const element = saved && document.getElementById(saved.id);
    if (element) {
      thread.scrollTop += element.getBoundingClientRect().top - thread.getBoundingClientRect().top - saved.offset;
      if (pinned?.id === saved.id) pinned.top = thread.scrollTop;
    }
    sync();
  }
  function clear() {
    hidePreview();
    closeDate();
    if (flash) document.getElementById(flash)?.classList.remove('timeline-target');
    marks.clear();
    rail.replaceChildren();
    active = pinned = flash = undefined;
    order = [];
    root.hidden = true;
  }
  return {update, clear, location, restore, sync, hidePreview, closeDate, isPinned: () =>
    Boolean(pinned && Math.abs(pinned.top - thread.scrollTop) <= 1)};
}

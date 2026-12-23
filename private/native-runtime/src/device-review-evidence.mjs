// Project only identity-bound, timestamped audit events. The relay reports a
// command outcome; even a successful command is not a measured insulin dose.
export function recentDeviceCommands(envelope, deviceId, from, now, limit) {
  const audit = envelope?.data;
  if (envelope?.status !== 'ok' || audit?.device_id !== deviceId || !Array.isArray(audit.logs) ||
      audit.logs.some(row => !row || typeof row !== 'object' || Array.isArray(row) || (row.device_id != null && row.device_id !== deviceId))) {
    return {status:'unavailable'};
  }
  const commands = new Map();
  let incomplete = audit.logs.length >= limit;
  for (const row of audit.logs) {
    if (!/^cmd_[a-zA-Z0-9_-]{1,100}$/.test(row.command_id ?? '') ||
        !['created','executed','success','failed','error','rejected'].includes(row.action)) continue;
    const at = typeof row.timestamp === 'string' && /(Z|[+-]\d\d:\d\d)$/i.test(row.timestamp) ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(at)) { incomplete = true; continue; }
    if (at < from || at > now) continue;
    const item = commands.get(row.command_id) ?? {operationId:row.command_id, at, createdAt:at, command:null, amountU:null, ok:false, failed:false};
    if (at < item.createdAt) item.createdAt = at;
    if (row.action === 'created') {
      item.createdAt = at;
      if (typeof row.detail === 'string') {
        const match = /^(?:AI 创建命令\s+)?(BASAL|BOLUS|EXTENDED|TARGET|CARBS)\b(?:\s+(\d+(?:\.\d+)?))?/i.exec(row.detail.trim());
        if (match) {
          item.command ??= match[1].toUpperCase();
          if ((item.command === 'BOLUS' || item.command === 'EXTENDED') && match[2] != null) {
            const parsedAmount = Number(match[2]);
            if (Number.isFinite(parsedAmount) && parsedAmount > 0) item.amountU ??= parsedAmount;
          }
        }
      }
    }
    if (['executed','success'].includes(row.action)) item.ok = true;
    if (['failed','error','rejected'].includes(row.action)) {
      item.failed = true;
      if (typeof row.detail === 'string' && row.detail.trim()) {
        item.failureDetail = row.detail.trim().slice(0, 120);
        if (/^expired:/i.test(row.detail) && row.detail.includes('未被设备拉取')) {
          item.expiredBeforePickup = true;
        }
      }
    }
    item.at = Math.max(at,item.at);
    commands.set(row.command_id,item);
  }
  const items = [...commands.values()].sort((a,b) => b.at-a.at);
  return {status:'available', from, limited:incomplete || items.length > 12,
    evidence:'command_audit_not_measured_delivery',
    items:items.slice(0,12).map(({operationId,at,createdAt,command,amountU,ok,failed,expiredBeforePickup,failureDetail}) => ({operationId,at,createdAt,command,
      ...(Number.isFinite(amountU) && {amountU}),
      ...(expiredBeforePickup && !ok && {failureReason:'expired_before_device_pickup'}),
      ...(failed && !ok && failureDetail && {failureDetail}),
      status:ok && failed ? 'conflict' : ok ? 'succeeded' : failed ? 'failed' : 'unverified'}))};
}

/**
 * Reconciles relay 180s callback timeouts on BOLUS/EXTENDED commands against real
 * Nightscout pump bolus treatments. Physical pumps (e.g. EOPatch 2 / Medtronic)
 * take 200-400s to infuse >= 3.5U boluses, routinely exceeding the 180s relay
 * callback timeout even though 100% of the insulin is actually delivered.
 */
export function reconcileTimedOutCommands(recentCmdsResult, realBoluses = []) {
  if (!recentCmdsResult || recentCmdsResult.status !== 'available' || !Array.isArray(recentCmdsResult.items)) {
    return recentCmdsResult;
  }
  const boluses = (Array.isArray(realBoluses) ? realBoluses : [])
    .filter(b => b && Number.isFinite(b.at) && Number.isFinite(b.insulinU) && b.insulinU > 0);
  const usedIdx = new Set();
  let reconciledCount = 0;

  const items = recentCmdsResult.items.map(item => {
    if (!item || item.status !== 'failed') return item;
    if (!['BOLUS', 'EXTENDED'].includes(item.command)) return item;
    if (!/超时|timeout/i.test(String(item.failureDetail || ''))) return item;

    const baseAt = Number.isFinite(item.createdAt) ? item.createdAt : (item.at - 190_000);
    const windowStart = baseAt - 60_000;
    const windowEnd = baseAt + 9 * 60_000;
    const targetU = Number.isFinite(item.amountU) && item.amountU > 0 ? item.amountU : null;

    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < boluses.length; i++) {
      if (usedIdx.has(i)) continue;
      const b = boluses[i];
      if (b.at < windowStart || b.at > windowEnd) continue;
      if (targetU !== null) {
        const tol = Math.max(0.1, targetU * 0.05);
        if (Math.abs(b.insulinU - targetU) > tol) continue;
      } else if (b.insulinU < 0.5) {
        continue;
      }
      const dist = Math.abs(b.at - baseAt);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      usedIdx.add(bestIdx);
      reconciledCount += 1;
      const matched = boluses[bestIdx];
      return {
        ...item,
        status: 'succeeded',
        reconciledViaNightscout: true,
        originalStatus: 'failed',
        deliveredAt: new Date(matched.at).toISOString(),
        deliveredU: matched.insulinU,
        note: '中转站 180s 回调超时，但 Nightscout 实测确认药液已完整注入，切勿重复补针',
      };
    }

    return {
      ...item,
      timeoutUnverified: true,
      note: '大剂量中转站 180s 回调超时且暂未见入账（>=3.5U 物理推注常需 3–6 分钟），严禁盲目重打，请等 5–8 分钟复查 Nightscout 或核对泵屏幕',
    };
  });

  return {
    ...recentCmdsResult,
    ...(reconciledCount > 0 ? {reconciledTimeoutCount: reconciledCount} : {}),
    items,
  };
}

// Points are ordered, distinct sensor times from deviceTrend or simulation replay.
export function currentExcursion(points, range, basis) {
  if (!['sampled','simulation'].includes(basis) || !range || !['mg/dL','mmol/L'].includes(range.unit) ||
      !Number.isFinite(range.min) || !Number.isFinite(range.max) || !(range.min > 0 && range.min < range.max)) return null;
  const scale = range.unit === 'mg/dL' ? 18 : 1;
  const side = p => p.mmolL > range.max/scale ? 'above' : p.mmolL < range.min/scale ? 'below' : 'within';
  const latest = points.at(-1);
  if (!latest || side(latest) === 'within') return null;
  let i = points.length-1;
  const direction = side(latest);
  while (i > 0 && points[i].at - points[i-1].at <= 15*60_000 && side(points[i-1]) === direction) i--;
  return {side:direction, firstSampleAt:points[i].at, lastSampleAt:latest.at,
    observedMinutes:Math.floor((latest.at-points[i].at)/60_000), sampleCount:points.length-i};
}

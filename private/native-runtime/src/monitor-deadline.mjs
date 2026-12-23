const minute = 60_000;

export const defaultMonitorIntervalMinutes = 120;

export function validateMonitorInterval(value = defaultMonitorIntervalMinutes) {
  if (value != null && (!Number.isInteger(value) || value < 1 || value > 7 * 24 * 60)) {
    throw Object.assign(Error('最长复查间隔须为 1 至 10080 的整数分钟'), {status: 400});
  }
  return value ?? null;
}

export function sampleEvidence(observation, at) {
  const latest = observation?.glucoseHistory?.latest;
  if (observation?.glucoseHistory?.status !== 'available' || !Number.isFinite(latest?.at) ||
      !Number.isFinite(latest.mmolL) || latest.mmolL <= 0) return {at, status: 'unavailable'};
  if (observation.glucoseHistory.timeBasis === 'reported') return {at, status: 'reported'};
  if (!['sampled','simulation'].includes(observation.glucoseHistory.timeBasis)) return {at, status:'unavailable'};
  const readingClock = observation.glucoseHistory.timeBasis === 'simulation' ? Date.parse(observation.asOf) : at;
  const age = readingClock - latest.at;
  return {at, status: age >= 0 && age <= 15 * minute ? 'fresh' : 'stale',
    sampleAt: latest.at, mmolL: latest.mmolL};
}

export function lastSessionCheck(session, now) {
  const results = new Map();
  for (let i = session.seq - 1; i >= 0; i--) {
    const {type, data, time} = session.eventAt(i);
    if (type === 'tool/result' && !data.message.isError) results.set(data.message.toolCallId, {time, message: data.message});
    if (type !== 'tool/call') continue;
    const row = results.get(data.callId);
    results.delete(data.callId);
    if (!row || data.name !== 'read_goal_observation') continue;
    try {
      const observation = JSON.parse(row.message.content.find(p => p.type === 'text').text);
      const patientAt = observation.glucoseHistory?.timeBasis === 'simulation' ? Date.parse(observation.asOf) : NaN;
      const at = patientAt <= now ? patientAt : row.time;
      if (at <= now && sampleEvidence(observation, at).status === 'fresh') return at;
    } catch { /* Older sessions may contain abbreviated receipts. */ }
  }
  return null;
}

export function restoreMonitor(previous, intervalMinutes, now, readLastCheck, scheduledAt) {
  if (!intervalMinutes) return null;
  if (previous?.intervalMinutes === intervalMinutes && Number.isFinite(previous.nextAt)) return previous;
  const lastCheckedAt = previous?.lastCheckedAt ?? readLastCheck();
  const intervalMs = intervalMinutes * minute;
  let nextAt = lastCheckedAt == null ? now : lastCheckedAt + intervalMs;
  // On first enrollment an existing timed review can serve as the first check.
  // Its deadline then survives cancellation or a failed turn.
  if (!previous && nextAt <= now && scheduledAt > now && scheduledAt <= now + intervalMs) nextAt = scheduledAt;
  return {intervalMinutes, lastCheckedAt, nextAt};
}

export function recordMonitorCheck(monitor, evidence) {
  if (evidence.status === 'fresh') {
    if (Number.isFinite(monitor.lastSampleAt) && evidence.sampleAt <= monitor.lastSampleAt) return monitor;
    return {intervalMinutes: monitor.intervalMinutes, lastCheckedAt: evidence.at, lastSampleAt: evidence.sampleAt,
      nextAt: evidence.at + monitor.intervalMinutes * minute};
  }
  const updated = {...monitor, lastReadStatus: evidence.status};
  if ((evidence.status === 'unavailable' || evidence.status === 'stale') &&
      (monitor.retryAt != null || evidence.at >= monitor.nextAt)) {
    const streak = (Number.isInteger(monitor.offlineStreak) ? monitor.offlineStreak : 0) + 1;
    const steps = [15, 30, 45, 60, 120];
    const targetMin = steps[Math.min(streak - 1, steps.length - 1)];
    const backoffMin = Math.max(Math.min(5, monitor.intervalMinutes), Math.min(monitor.intervalMinutes, targetMin));
    updated.offlineStreak = streak;
    updated.retryAt = evidence.at + backoffMin * minute;
  }
  return updated;
}

export function monitorAlarm(monitor) {
  return monitor ? (monitor.retryAt ?? monitor.nextAt) : Infinity;
}

export function markMonitorDue(monitor, now, noticeId) {
  return {...monitor, noticeId, retryAt: now + Math.min(5, monitor.intervalMinutes) * minute};
}

export function hasOutstandingNotice(agent, id) {
  if (!id) return false;
  if (agent.inbox.nextTurn.some(message => message.id === id)) return true;
  if (agent.status !== 'running') return false;
  for (let i = agent.session.seq - 1; i >= 0; i--) {
    const event = agent.session.eventAt(i);
    if (event.type === 'turn/end' || event.type === 'turn/start') break;
    if (event.type === 'user/message' && event.data.id === id) return true;
  }
  return false;
}

const minute = 60000;
const timeOf = row => {
  const at = row?.date ?? row?.created_at ?? row?.dateString;
  return typeof at === 'number' ? at : Date.parse(at);
};
const round = value => Math.round(value * 10) / 10;

export function glucoseReadings(snapshot, since, until) {
  const points = new Map();
  for (const row of snapshot.entries ?? []) {
    const at = timeOf(row);
    if (at >= since && at <= until && Number.isFinite(row.sgv) && row.sgv > 0) points.set(at, row.sgv);
  }
  return [...points].sort(([a], [b]) => a - b);
}

// Observations from one NS snapshot only. No imputed event enters the simulator or action tools.
export function goalActivityEvidence(snapshot) {
  const anchor = Date.parse(snapshot.asOf);
  if (!Number.isFinite(anchor)) return {status: 'no_time_anchor'};
  const since = anchor - 120 * minute;
  const readings = glucoseReadings(snapshot, since, anchor);
  const latest = readings.at(-1);
  const recent = latest ? readings.filter(([at]) => at >= latest[0] - 30 * minute) : [];
  const low = recent.reduce((min, point) => !min || point[1] <= min[1] ? point : min, null);
  const treatments = (snapshot.treatments ?? []).filter(row => {
    const at = timeOf(row);
    return at >= since && at <= anchor;
  });
  const count = predicate => treatments.filter(predicate).length;
  const covered = Number.isFinite(Date.parse(snapshot.rangeStart)) && Date.parse(snapshot.rangeStart) <= since;
  const unavailable = snapshot.unavailableCollections?.includes('treatments');
  return {
    source: 'nightscout',
    since: new Date(since).toISOString(),
    asOf: snapshot.asOf,
    cgm: {points: readings.length, latestAt: latest ? new Date(latest[0]).toISOString() : null,
      latestAgeMinutes: latest ? round((anchor - latest[0]) / minute) : null,
      recentSpanMinutes: recent.length ? round((recent.at(-1)[0] - recent[0][0]) / minute) : null,
      ...(recent.length >= 2 ? {
        recentRiseFromMinimumMgdl: round(latest[1] - low[1]),
        minutesSinceRecentMinimum: round((latest[0] - low[0]) / minute),
      } : {}),
    },
    recordedEvents: {coverage: unavailable ? 'unavailable' : covered ? 'queried_not_complete_reporting' : 'partial_or_unknown',
      carbEntries: unavailable ? null : count(row => Number(row.carbs) > 0),
      insulinEntries: unavailable ? null : count(row => Number(row.insulin) > 0),
      activityEntries: unavailable ? null : count(row => /exercise|physical activity|运动/i.test(String(row.eventType ?? ''))),
    },
  };
}

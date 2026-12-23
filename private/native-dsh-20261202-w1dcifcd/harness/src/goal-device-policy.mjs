// The deployment address, device ID and transport internals are operational
// configuration, not evidence or instructions for the decision model.
import {relayHistoryRows} from './goal-history.mjs';

const select = (input, fields) => Object.fromEntries(fields.flatMap(name => {
  const value = input?.[name];
  return value === null || ['string', 'number', 'boolean'].includes(typeof value) ? [[name, value]] : [];
}));
const sourceLink = 'matched_by_user_configuration';
const timedRelayFields = ['bg', 'bg_mgdl', 'glucose', 'iob', 'cob', 'pump_connected'];
const freshness = (at, now) => {
  const time = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(time) || time > now + 60000) return 'unknown';
  return now - time > 300000 ? 'stale' : 'recent';
};
const nightscoutScope = {source: 'nightscout', evidenceScope: 'patient_observations_only'};

function projectNightscout(result) {
  const {deviceStatus, ...data} = result;
  return {...data, ...nightscoutScope,
    ...(deviceStatus ? {nightscoutDeviceStatusRecordedAt: deviceStatus.created_at ?? deviceStatus.timestamp ?? null} : {})};
}

const aapsDecisionFields = ['algorithm', 'runningDynamicIsf', 'timestamp', 'deliverAt',
  'bg', 'eventualBG', 'targetBG', 'insulinReq', 'COB', 'IOB', 'sensitivityRatio',
  'variable_sens', 'isfMgdlForCarbs', 'rate', 'duration', 'units', 'smb', 'received'];

function projectAapsDecision(row, now) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const prediction = Object.fromEntries(['IOB', 'COB', 'UAM', 'ZT'].flatMap(key => {
    const values = row.predBGs?.[key];
    if (!Array.isArray(values)) return [];
    const prefix = values.slice(0, 72);
    return [[key, {values: prefix.map(v => Number.isFinite(v) ? v : null),
      totalPoints: values.length, omittedTail: values.length > prefix.length}]];
  }));
  return {...select(row, aapsDecisionFields),
    freshness: freshness(row.timestamp, now),
    ...(typeof row.reason === 'string' ? {reason: row.reason.slice(0, 1200)} : {}),
    requested: row.requested && typeof row.requested === 'object'
      ? select(row.requested, ['rate', 'duration', 'temp', 'units', 'smb']) : null,
    predictions: prediction};
}

export function reportedAapsLoop(snapshot, now) {
  const status = snapshot?.deviceStatus;
  const openaps = status?.openaps;
  if (!openaps || typeof openaps !== 'object') {
    return {source: 'nightscout_openaps_upload', status: 'unavailable'};
  }
  return {
    source: 'nightscout_openaps_upload',
    evidenceScope: 'uploader_report_device_identity_unverified',
    recordedAt: status.created_at ?? status.timestamp ?? null,
    snapshotAsOf: snapshot.asOf ?? null,
    predictionUnit: 'mg/dL',
    suggested: projectAapsDecision(openaps.suggested, now),
    enacted: projectAapsDecision(openaps.enacted, now),
    reportedIob: openaps.iob && typeof openaps.iob === 'object'
      ? select(openaps.iob, ['iob', 'basaliob', 'activity', 'time']) : null,
  };
}

export function projectDeviceEvidence(name, result, now = Date.now()) {
  if (name === 'aaps_read_pump_status') {
    if (result?.status !== 'succeeded' || !result.data) {
      return {status: 'failed', source: 'aaps_relay', connection: 'unknown'};
    }
    const data = result.data;
    const heartbeatFreshness = freshness(data.last_seen, now);
    const connection = data.offline === true || data.online === false ? 'offline' :
      data.offline === false || data.online === true ? 'online' : 'unknown';
    const uploadAt = data.status_received_at ?? data.last_upload_at ?? data.timestamp ?? null;
    const sourceTimestamps = select(data.source_timestamps, timedRelayFields);
    const fieldFreshness = Object.fromEntries(timedRelayFields.map(field => [
      field, data[field] == null ? 'not_reported' : freshness(sourceTimestamps[field], now),
    ]));
    const basal = data.currentBasalUph;
    const basalFreshness = typeof basal === 'number' && Number.isFinite(basal) && basal >= 0
      ? freshness(data.currentBasalAt, now) : 'not_reported';
    return {status: 'succeeded', source: 'aaps_relay', identityLinkToNightscout: sourceLink,
      connection, heartbeatFreshness, uploadFreshness: freshness(uploadAt, now),
      sourceTimestamps, fieldFreshness: {...fieldFreshness, currentBasalUph: basalFreshness},
      timestampMeaning: {last_seen: 'server_contact_not_field_sampling',
        statusUploadAt: 'server_receipt_not_field_sampling', sourceTimestamps: 'reported_per_field_sampling_if_available',
        missingSamplingTime: 'retain_value_but_do_not_compute_rates_from_contact_or_query_times'},
      data: {...select(data, ['bg', 'bg_mgdl', 'glucose', 'units', 'direction', 'trend', 'bg_trend', 'last_seen',
        'loop_mode', 'battery', 'reservoir', ...timedRelayFields]),
        ...(data.safety_limits && typeof data.safety_limits === 'object' ? {safety_limits: select(data.safety_limits, [
          'max_single_bolus', 'max_daily_bolus', 'min_bg_for_bolus',
          'bolus_cooldown_minutes', 'carbs_cooldown_minutes', 'extended_cooldown_minutes',
        ])} : {}),
        statusUploadAt: uploadAt,
        currentBasalUph: connection !== 'offline' && basalFreshness === 'recent' ? basal : null,
        currentBasalAt: typeof data.currentBasalAt === 'string' ? data.currentBasalAt : null,
      }};
  }
  if (!result || typeof result !== 'object') return result;
  if (name === 'read_patient_snapshot' || name === 'analyze_state') return projectNightscout(result);
  if (name === 'run_simulation') return {...result, inputEvidenceScope: nightscoutScope.evidenceScope};
  if (name === 'aaps_read_state' || name === 'aaps_read_profile' ||
      (name === 'aaps_read_history' && result.data?.source === 'nightscout')) {
    return {...result, ...nightscoutScope, ...(result.data ? {data: projectNightscout(result.data)} : {})};
  }
  if (name !== 'aaps_read_history' || result.data?.source !== 'aaps_relay') return result;
  const treatments = Array.isArray(result.data.treatments) ? result.data.treatments : [];
  return {status: result.status, source: 'aaps_relay', identityLinkToNightscout: sourceLink,
    data: {...select(result.data, ['source', 'fetchedAt', 'requestedHistoryMinutes', 'queriedHours',
      'possiblyTruncated', 'coverage', 'fallbackReason', 'nightscoutUnavailable']),
      executionEvidence: 'not_verified', valueMeaning: 'requested_command_not_measured_delivery',
      treatments: relayHistoryRows(treatments)}};
}

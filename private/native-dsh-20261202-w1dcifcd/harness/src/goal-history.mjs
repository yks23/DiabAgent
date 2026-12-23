import {createHash} from 'node:crypto';

const scalar = value => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const fields = ['id', '_id', 'commandId', 'command_id', 'operationId', 'created_at', 'createdAt',
  'eventType', 'timestamp', 'date', 'insulin', 'carbs', 'duration', 'rate', 'absolute', 'percent', 'cmd',
  'type', 'value', 'time', 'note', 'unit', 'units', 'status'];

// Preserve relay schema values without interpreting a requested amount as delivered therapy.
export function relayHistoryRows(rows) {
  return rows.map((input, index) => {
    const row = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const kept = Object.fromEntries(fields.filter(key => Object.hasOwn(row, key) && scalar(row[key]))
      .map(key => [key, row[key]]));
    const type = row.type ?? row.eventType ?? row.cmd ?? null;
    const rawAt = row.time ?? row.timestamp ?? row.created_at ?? row.createdAt ?? row.date;
    const at = typeof rawAt === 'number' ? (rawAt < 1e12 ? rawAt * 1000 : rawAt) : Date.parse(rawAt);
    const reference = row.command_id ?? row.commandId ?? row.operationId ?? row.id ?? row._id ??
      createHash('sha256').update(JSON.stringify(input) ?? 'null').digest('hex').slice(0, 20);
    const warnings = [];
    if (typeof type !== 'string') warnings.push('missing_event_type');
    if (!Number.isFinite(at)) warnings.push('missing_or_invalid_event_time');
    if (!Object.keys(kept).length) warnings.push('unrecognized_history_schema');
    if (Object.hasOwn(row, 'value') && !scalar(row.value)) warnings.push('unsupported_structured_value');
    return {...kept, evidenceId: 'aaps.history.' + reference, source: 'aaps_relay',
      kind: 'command_record', executionVerified: false, valueMeaning: 'requested_not_delivered',
      eventAt: Number.isFinite(at) ? new Date(at).toISOString() : null,
      // Unitless generic values stay unitless. Never infer U, U/h or percent from temp_basal alone.
      valueUnit: row.unit ?? row.units ?? null,
      ...(warnings.length ? {parseWarnings: warnings, recordIndex: index} : {})};
  });
}

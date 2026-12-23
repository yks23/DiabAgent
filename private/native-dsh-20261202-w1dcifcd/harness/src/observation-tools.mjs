const merged = new Set(['aaps_read_state', 'aaps_read_pump_status', 'aaps_read_profile']);
const snapshotTools = new Set(['read_patient_snapshot', 'analyze_state', 'review_safety', 'run_simulation']);
export function observationToolAvailable(name, monitoring) {
  return !merged.has(name) && (!snapshotTools.has(name) || Boolean(monitoring?.nightscout?.url));
}

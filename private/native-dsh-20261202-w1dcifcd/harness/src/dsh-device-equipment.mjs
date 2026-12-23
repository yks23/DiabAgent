const label = value => typeof value === 'string' ? value.trim().slice(0, 96) || null : null;

export function deviceEquipment(snapshot, relayStatus, bindingMode, pumpReport, simulationModel = false) {
  const data = relayStatus?.status === 'succeeded' ? relayStatus.data : null;
  const status = snapshot?.deviceStatus;
  const config = status?.configuration;
  const sensor = snapshot?.entries?.findLast(row => row?.isValid !== false &&
    (row.type == null || row.type === 'sgv') && Number.isFinite(row.sgv) && row.sgv > 0);
  const cgmModel = label(data?.cgm_model) ?? label(sensor?.sensorModel);
  const cgmSource = label(data?.cgm_source) ?? label(sensor?.device);
  const relayTrend = [data?.bg, data?.bg_mgdl, data?.glucose].some(v => Number.isFinite(v) && v > 0) &&
    Boolean(label(data?.bg_trend) ?? label(data?.direction) ?? label(data?.trend));
  const offline = data?.offline === true || data?.online === false;
  const connected = typeof data?.pump_connected === 'boolean' && !offline ? data.pump_connected : null;
  const pumpModel = label(data?.pump_model) ?? label(status?.pump?.model);
  const driver = label(data?.pump_driver) ?? label(config?.pump) ?? label(pumpReport?.configuration?.pump);
  const driverAt = data?.pump_driver ? data.status_received_at : config?.pump ? status.created_at : pumpReport?.created_at;
  const hasPump = typeof data?.pump_connected === 'boolean' || Boolean(pumpModel || driver ||
    status?.pump?.status || Number.isFinite(status?.pump?.reservoir));
  const app = label(status?.app);
  const system = label(data?.loop_system) ?? (
    /^(?:AAPS|AndroidAPS)$/i.test(app ?? '') ? 'AndroidAPS' :
    /^(?:OpenAPS|Loop)$/i.test(app ?? '') ? app : null);
  const technique = label(data?.loop_algorithm) ?? label(config?.aps) ?? label(pumpReport?.configuration?.aps);
  const mode = offline ? null : label(data?.loop_mode);
  const environment = simulationModel || data?.model === 'DiabetSim' ? 'simulation' : bindingMode === 'bench-write' ? 'bench' : null;
  return {
    environment,
    cgm: sensor || cgmModel || cgmSource || relayTrend ? {model: cgmModel, source: cgmSource} : null,
    pump: hasPump ? {model: pumpModel, driver, driverAt: driver ? driverAt ?? null : null, connected} : null,
    loop: system || mode || technique ? {system, mode, algorithm: technique} : null,
  };
}

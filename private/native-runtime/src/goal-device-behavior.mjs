const MINUTE = 60_000;

export const DEVICE_PRESETS = {
  aaps_closed_loop_smb: {
    id: 'aaps_closed_loop_smb',
    label: 'AAPS 动态闭环（自动基础率 + SMB 微大剂量）',
    kind: 'cgm-pump',
    pumpFormFactor: 'patch',
    loopBehavior: 'closed_smb',
    tempBasalOverrideMinutes: 10,
    bolusStepU: 0.05,
    insulinDiaHours: 5,
    supportsExtendedBolus: true,
    supportsTempTarget: true,
    summary: '动态闭环活跃（自动调基础率 + 自动 SMB 微大剂量）',
  },
  patch_pump_eopatch: {
    id: 'patch_pump_eopatch',
    label: '贴片泵（Eopatch2 / Omnipod Dash）+ 动态闭环',
    kind: 'cgm-pump',
    pumpFormFactor: 'patch',
    loopBehavior: 'closed_smb',
    tempBasalOverrideMinutes: 10,
    bolusStepU: 0.05,
    insulinDiaHours: 5,
    supportsExtendedBolus: true,
    supportsTempTarget: true,
    summary: '无管路贴片泵 + 动态闭环（自动基础率与 SMB）',
  },
  aaps_closed_loop_basal: {
    id: 'aaps_closed_loop_basal',
    label: 'AAPS / OpenAPS 动态闭环（仅自动基础率，无 SMB）',
    kind: 'cgm-pump',
    pumpFormFactor: 'tubed',
    loopBehavior: 'closed_basal',
    tempBasalOverrideMinutes: 10,
    bolusStepU: 0.05,
    insulinDiaHours: 5,
    supportsExtendedBolus: true,
    supportsTempTarget: true,
    summary: '动态闭环活跃（自动调基础率，无自动 SMB 大剂量）',
  },
  tubed_pump_classic: {
    id: 'tubed_pump_classic',
    label: '管路泵（Dana-i / 美敦力 M712）· 开环',
    kind: 'cgm-pump',
    pumpFormFactor: 'tubed',
    loopBehavior: 'open',
    tempBasalOverrideMinutes: null,
    bolusStepU: 0.05,
    insulinDiaHours: 4,
    supportsExtendedBolus: true,
    supportsTempTarget: false,
    summary: '管路胰岛素泵（开环，按计划基础率输注，无自动闭环）',
  },
  open_loop_pump: {
    id: 'open_loop_pump',
    label: '开环胰岛素泵 / 闭环已关闭',
    kind: 'cgm-pump',
    pumpFormFactor: 'patch',
    loopBehavior: 'open',
    tempBasalOverrideMinutes: null,
    bolusStepU: 0.05,
    insulinDiaHours: 4,
    supportsExtendedBolus: true,
    supportsTempTarget: false,
    summary: '开环泵（不自动调基础率或打 SMB，完全由 Agent 与用户控制）',
  },
  cgm_mdi: {
    id: 'cgm_mdi',
    label: '仅 CGM + 胰岛素笔（无泵自动输注）',
    kind: 'cgm',
    pumpFormFactor: 'none',
    loopBehavior: 'none',
    tempBasalOverrideMinutes: null,
    bolusStepU: 0.5,
    insulinDiaHours: 4,
    supportsExtendedBolus: false,
    supportsTempTarget: false,
    summary: '仅 CGM 监测（无胰岛素泵自动输注，仅文字建议与告警）',
  },
  sim_diabetsim: {
    id: 'sim_diabetsim',
    label: 'DiabetSim 仿真虚拟泵（开环生理模型）',
    kind: 'cgm-pump',
    pumpFormFactor: 'simulation',
    loopBehavior: 'open',
    tempBasalOverrideMinutes: null,
    bolusStepU: 0.05,
    insulinDiaHours: 5,
    supportsExtendedBolus: true,
    supportsTempTarget: true,
    summary: 'DiabetSim 虚拟患者模型（开环执行，支持快进与完整读写验证）',
  },
};

export const VALID_DEVICE_PRESETS = new Set(Object.keys(DEVICE_PRESETS));
export const VALID_PUMP_FORM_FACTORS = new Set(['patch', 'tubed', 'simulation', 'none']);
export const VALID_LOOP_BEHAVIORS = new Set(['auto', 'closed_smb', 'closed_basal', 'open', 'none']);

function inferFormFactor(deviceProfile, equipment) {
  if (VALID_PUMP_FORM_FACTORS.has(deviceProfile?.pumpFormFactor)) return deviceProfile.pumpFormFactor;
  if (equipment?.environment === 'simulation') return 'simulation';
  const preset = DEVICE_PRESETS[deviceProfile?.devicePreset];
  if (preset?.pumpFormFactor) return preset.pumpFormFactor;
  const text = [deviceProfile?.pumpModel, deviceProfile?.displayName, equipment?.pump?.model, equipment?.pump?.driver]
    .filter(Boolean).join(' ').toLowerCase();
  if (/eopatch|omnipod|dash|equil|medtrum|patch|贴片/.test(text)) return 'patch';
  if (/dana|medtronic|m712|712|722|780|tandem|tslim|accu-?chek|combo|insight|管路/.test(text)) return 'tubed';
  if (deviceProfile?.kind === 'cgm' || (!equipment?.pump && equipment?.cgm)) return 'none';
  return 'unknown';
}

function detectObservedLoopActivity(loopUpload, now) {
  const enacted = loopUpload?.enacted;
  if (!enacted || typeof enacted !== 'object') return {active: false, hasSmb: false, ageMinutes: null};
  const at = Date.parse(enacted.timestamp || enacted.deliverAt || loopUpload.recordedAt || '');
  if (!Number.isFinite(at) || at > now + 2 * MINUTE) return {active: false, hasSmb: false, ageMinutes: null};
  const ageMinutes = Math.max(0, Math.round((now - at) / MINUTE));
  const recent = ageMinutes <= 35;
  const enactedRate = Number.isFinite(enacted.rate) || Number.isFinite(enacted.requested?.rate);
  const hasSmb = Boolean(
    (Number.isFinite(enacted.units) && enacted.units > 0) ||
    (Number.isFinite(enacted.smb) && enacted.smb > 0) ||
    (Number.isFinite(enacted.requested?.units) && enacted.requested.units > 0) ||
    (Number.isFinite(enacted.requested?.smb) && enacted.requested.smb > 0)
  );
  return {active: recent && (enactedRate || hasSmb || enacted.received === true), hasSmb: recent && hasSmb, ageMinutes};
}

function parsePositiveNumber(value, min, max) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

export function resolveDeviceBehavior({deviceProfile = {}, equipment = null, deviceStatus = null, loopUpload = null, profile = null, now = Date.now()} = {}) {
  const preset = DEVICE_PRESETS[deviceProfile?.devicePreset] ?? null;
  const formFactor = inferFormFactor(deviceProfile, equipment);
  const hasTubing = formFactor === 'tubed' ? true : formFactor === 'patch' || formFactor === 'none' ? false : null;

  const relayModeRaw = deviceStatus?.data?.loop_mode ?? equipment?.loop?.mode ?? null;
  const relayMode = typeof relayModeRaw === 'string' ? relayModeRaw.trim().toLowerCase() : null;
  const algoText = [equipment?.loop?.algorithm, deviceProfile?.loopSystem, loopUpload?.enacted?.algorithm, loopUpload?.suggested?.algorithm]
    .filter(Boolean).join(' ').toLowerCase();
  const observed = detectObservedLoopActivity(loopUpload, now);

  let configuredLoop = VALID_LOOP_BEHAVIORS.has(deviceProfile?.loopBehavior) ? deviceProfile.loopBehavior : null;
  if (!configuredLoop || configuredLoop === 'auto') {
    configuredLoop = preset?.loopBehavior ?? 'auto';
  }

  let loopControlMode = 'open';
  let loopModeConflict = false;
  if (formFactor === 'none') {
    loopControlMode = 'none';
  } else if (configuredLoop === 'closed_smb' || configuredLoop === 'closed_basal' || configuredLoop === 'open' || configuredLoop === 'none') {
    loopControlMode = configuredLoop;
    if (configuredLoop === 'open' && observed.active) {
      loopModeConflict = true;
    }
  } else {
    // Auto-detect from live telemetry + equipment metadata
    if (observed.active) {
      loopControlMode = (observed.hasSmb || /smb|uam|auto.?bolus/.test(algoText)) ? 'closed_smb' : 'closed_basal';
      if (relayMode === 'disabled' || relayMode === 'open' || relayMode === 'off') {
        loopModeConflict = true;
      }
    } else if (relayMode === 'closed' || relayMode === 'enacted' || relayMode === 'auto') {
      loopControlMode = /smb|uam/.test(algoText) ? 'closed_smb' : 'closed_basal';
    } else if (relayMode === 'open' || relayMode === 'disabled' || relayMode === 'off') {
      loopControlMode = 'open';
    } else if (/androidaps|aaps|openaps|loop/.test(algoText) && equipment?.environment !== 'simulation') {
      loopControlMode = /smb/.test(algoText) ? 'closed_smb' : 'closed_basal';
    } else {
      loopControlMode = 'open';
    }
  }

  const autoInfusionEnabled = loopControlMode === 'closed_smb' || loopControlMode === 'closed_basal' || observed.active;
  const autoSmbEnabled = loopControlMode === 'closed_smb' || observed.hasSmb;

  const tempBasalOverrideMinutes = autoInfusionEnabled
    ? (parsePositiveNumber(deviceProfile?.tempBasalOverrideMinutes, 1, 120) ?? preset?.tempBasalOverrideMinutes ?? 10)
    : null;
  const bolusStepU = parsePositiveNumber(deviceProfile?.bolusStepU, 0.01, 2) ?? preset?.bolusStepU ?? (formFactor === 'none' ? 0.5 : 0.05);
  const insulinDiaHours = parsePositiveNumber(deviceProfile?.insulinDiaHours, 2, 10)
    ?? parsePositiveNumber(profile?.diaHours ?? profile?.dia, 2, 10)
    ?? preset?.insulinDiaHours ?? null;

  const supportsTempTarget = formFactor !== 'none' && (autoInfusionEnabled || preset?.supportsTempTarget === true || equipment?.environment === 'simulation');
  const supportsExtendedBolus = formFactor !== 'none' && (preset?.supportsExtendedBolus !== false);

  const operatingRules = [
    formFactor === 'none'
      ? '无自动输注泵：仅文字指导与告警。'
      : autoInfusionEnabled
        ? `动态闭环活跃（${autoSmbEnabled ? '自动基础率+SMB' : '自动基础率'}，${tempBasalOverrideMinutes}分重算）：防低糖用临时目标，详见对应 Skill。`
        : '开环静态基础率：Agent 自主控大剂量与临时基础率。',
    ...(loopModeConflict ? [`闭环状态冲突：上报 "${relayMode ?? 'open'}" 但近 ${observed.ageMinutes} 分有闭环记录，按闭环处理。`] : []),
    ...(formFactor === 'patch' ? ['贴片泵（无外露管路）：排查渗液/松动/到期，禁提折管。'] : formFactor === 'tubed' ? ['管路泵：排查折管/气泡/堵管。'] : []),
    ...(bolusStepU ? [`大剂量步长 ${bolusStepU}U。`] : []),
  ];

  const customNotes = typeof deviceProfile?.customNotes === 'string' && deviceProfile.customNotes.trim()
    ? deviceProfile.customNotes.trim().slice(0, 300)
    : null;

  const formLabel = {patch: '贴片泵（无管路）', tubed: '管路泵', simulation: '仿真虚拟泵', none: '仅 CGM（无泵）', unknown: '胰岛素泵'}[formFactor] ?? '设备';
  const loopLabel = {
    closed_smb: '动态闭环（自动基础率 + SMB）',
    closed_basal: '动态闭环（仅自动基础率）',
    open: '开环静态基础率',
    none: '无闭环',
  }[loopControlMode] ?? loopControlMode;

  return {
    preset: preset?.id ?? null,
    summary: `${formLabel} · ${loopLabel}`,
    displayName: deviceProfile?.displayName || null,
    cgmModel: deviceProfile?.cgmModel || equipment?.cgm?.model || equipment?.cgm?.source || null,
    pumpModel: deviceProfile?.pumpModel || equipment?.pump?.model || equipment?.pump?.driver || null,
    loopSystem: deviceProfile?.loopSystem || equipment?.loop?.system || null,
    pumpFormFactor: formFactor,
    hasTubing,
    loopControlMode,
    relayReportedLoopMode: relayMode,
    observedLoopActive: observed.active,
    observedLoopAgeMinutes: observed.ageMinutes,
    loopModeConflict,
    autoInfusionEnabled,
    autoSmbEnabled,
    tempBasalOverrideMinutes,
    bolusStepU,
    insulinDiaHours,
    capabilities: {
      canAutoInfuse: formFactor !== 'none',
      bolus: formFactor !== 'none',
      extendedBolus: supportsExtendedBolus,
      tempBasal: formFactor !== 'none',
      tempTarget: supportsTempTarget,
    },
    operatingRules,
    ...(customNotes ? {customNotes} : {}),
  };
}

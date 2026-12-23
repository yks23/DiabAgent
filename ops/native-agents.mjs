import {defaultMonitorIntervalMinutes, validateMonitorInterval} from '../private/native-runtime/src/monitor-deadline.mjs';
import {workspaceMeals} from './workspace-meals.mjs';
import {workspaceEvents} from './workspace-events.mjs';
import {workspaceTherapySkills} from './workspace-therapy-skills.mjs';
import {runWorkspaceQuickAction} from './workspace-quick-action.mjs';
import {simulationRuns} from './simulation-run.mjs';
import {dshWorkspaceClient} from '../harness/src/dsh-workspace-link.mjs';
import {observationToolAvailable} from '../private/native-runtime/src/observation-tools.mjs';
import {request as httpRequest} from 'node:http';
import {createHash, randomBytes} from 'node:crypto';
import {appendFile, lstat, mkdir, readFile, readdir, rename, unlink} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {parseRelayIdentity, validateName} from '../harness/src/goal-instance-config.mjs';
import {atomicWrite} from '../harness/src/goal-platform.mjs';
import {ProcessUnits} from './process-units.mjs';
import {createTurnReader} from './chart-turns.mjs';
import {readDeviceWriteHistory} from './device-write-history.mjs';
import {diagnoseWorkspace} from '../harness/src/workspace-diagnostics.mjs';
import {resolveDeviceBehavior, VALID_DEVICE_PRESETS, VALID_LOOP_BEHAVIORS, VALID_PUMP_FORM_FACTORS} from '../private/native-runtime/src/goal-device-behavior.mjs';
import {writeAlarmPolicy} from '../private/native-runtime/src/goal-alarm-policy.mjs';
import {
  applyPredictProfileProposal,
  checkPredictProfileProposalStatus,
  clearPredictSession,
  dismissPredictProfileProposal,
  readPredictionModel,
  readPredictSession,
  recordForecast30mSnapshot,
  runPredictReviewTurn,
  savePredictionModel,
  summarizeForecastTelemetry,
} from './prediction-model.mjs';
import {fitPredictionParams} from '../harness/goal-console/glucose-prediction.js';
import {simulateActionScenarios} from '../private/native-runtime/src/goal-action-simulator.mjs';
import {postWorkspaceNote, syncAndResolvePatchLifecycle, workspaceCoordDir} from '../private/native-runtime/src/goal-workspace-coordination.mjs';

const badWorkspace = message => Object.assign(Error(message), {status: 400});
const conflict = message => Object.assign(Error(message), {status: 409});
const sameDevice = (a, b) => Boolean(a?.baseUrl && b?.baseUrl && a?.deviceId && b?.deviceId) &&
  a.baseUrl.replace(/\/+$/, '') === b.baseUrl.replace(/\/+$/, '') && a.deviceId === b.deviceId;
const PLATFORM_RELAY_URL = () => (process.env.SWEET_PLATFORM_RELAY_URL || 'https://diabagent.example.com/aapsserver').replace(/\/+$/, '');

function parseGlucoseRange(input) {
  if (!input || typeof input !== 'object') return null;
  const min = Number(input.minMmolL);
  const max = Number(input.maxMmolL);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 2.5 || max > 22.0 || max - min < 0.8) {
    throw badWorkspace('目标血糖监测范围须在 2.5–22.0 mmol/L 之间，且上限高于下限至少 0.8');
  }
  return {unit: 'mg/dL', min: Math.round(min * 18), max: Math.round(max * 18)};
}

function glucoseRangeToMmol(glucose) {
  if (!glucose || !Number.isFinite(glucose.min) || !Number.isFinite(glucose.max)) return {minMmolL: 4.0, maxMmolL: 8.0};
  const isMmol = String(glucose.unit || '').toLowerCase().includes('mmol');
  const minMmolL = isMmol ? glucose.min : Math.round((glucose.min / 18) * 10) / 10;
  const maxMmolL = isMmol ? glucose.max : Math.round((glucose.max / 18) * 10) / 10;
  return {minMmolL, maxMmolL};
}
const profileTextFields = new Set(['displayName', 'cgmModel', 'pumpModel', 'loopSystem', 'kind', 'devicePreset', 'pumpFormFactor', 'loopBehavior']);
const profileNumberFields = {
  tempBasalOverrideMinutes: {label: '闭环覆盖临时基础率时间', min: 1, max: 120, int: true},
  bolusStepU: {label: '大剂量最小步长', min: 0.01, max: 2, int: false},
  insulinDiaHours: {label: '胰岛素作用时长 DIA', min: 2, max: 10, int: false},
};
const deviceKinds = new Set(['cgm', 'pump', 'cgm-pump', 'other']);

function editDeviceProfile(previous, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw badWorkspace('设备资料格式无效');
  const profile = {...previous};
  for (const [field, value] of Object.entries(changes)) {
    if (field === 'customNotes') {
      if (value === null || value === '') { delete profile.customNotes; continue; }
      if (typeof value !== 'string' || value.length > 300 || /[\u0000-\u0008\u000b-\u001f]/.test(value)) {
        throw badWorkspace('设备补充说明最多 300 字');
      }
      const trimmed = value.trim();
      if (trimmed) profile.customNotes = trimmed;
      else delete profile.customNotes;
      continue;
    }
    if (Object.hasOwn(profileNumberFields, field)) {
      if (value === null || value === '') { delete profile[field]; continue; }
      const spec = profileNumberFields[field];
      const n = Number(value);
      if (!Number.isFinite(n) || (spec.int && !Number.isInteger(n)) || n < spec.min || n > spec.max) {
        throw badWorkspace(`${spec.label}须在 ${spec.min}–${spec.max} 之间`);
      }
      profile[field] = spec.int ? Math.round(n) : Math.round(n * 100) / 100;
      continue;
    }
    if (!profileTextFields.has(field) || typeof value !== 'string' || value.length > 80 || /[\u0000-\u001f]/.test(value)) {
      throw badWorkspace('设备资料须使用支持的字段，每项最多 80 字');
    }
    const label = value.trim();
    if (field === 'kind' && label && !deviceKinds.has(label)) throw badWorkspace('请选择有效的设备种类');
    if (field === 'devicePreset' && label && !VALID_DEVICE_PRESETS.has(label)) throw badWorkspace('请选择有效的设备模板');
    if (field === 'pumpFormFactor' && label && !VALID_PUMP_FORM_FACTORS.has(label)) throw badWorkspace('请选择有效的泵形态');
    if (field === 'loopBehavior' && label && !VALID_LOOP_BEHAVIORS.has(label)) throw badWorkspace('请选择有效的闭环运行模式');
    if (label) profile[field] = label;
    else delete profile[field];
  }
  return profile;
}

function parseNightscout(input, previous) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badWorkspace('Nightscout 配置格式无效');
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
  if (!rawUrl) return null;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw badWorkspace('Nightscout 地址格式无效，请填写有效的 https:// 地址'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw badWorkspace('Nightscout 地址须为不含查询参数或凭据的 https:// 地址');
  }
  const url = parsed.href.replace(/\/+$/, '');
  const authType = input.authType ?? previous?.authType ?? 'api_secret';
  if (!['api_secret', 'access_token'].includes(authType)) throw badWorkspace('Nightscout 鉴权方式无效');
  const rawToken = typeof input.apiToken === 'string' ? input.apiToken.trim() : '';
  if (rawToken.length > 4096 || /[\u0000-\u001f]/.test(rawToken)) throw badWorkspace('Nightscout 密钥格式无效');
  let apiToken;
  if (input.clearToken === true) apiToken = undefined;
  else if (rawToken) apiToken = rawToken;
  else if (previous?.apiToken && url === previous.url?.replace(/\/+$/, '')) apiToken = previous.apiToken;
  return {url, authType, ...(apiToken ? {apiToken} : {})};
}


const safetyLimitSpecs = {
  max_single_bolus: {label: '单次大剂量上限', min: 0.1, max: 30, int: false},
  max_daily_bolus: {label: '每日大剂量上限', min: 1, max: 200, int: false},
  min_bg_for_bolus: {label: '大剂量最低血糖', min: 40, max: 150, int: false},
  bolus_cooldown_minutes: {label: '大剂量冷却时间', min: 0, max: 30, int: true},
  carbs_cooldown_minutes: {label: '碳水冷却时间', min: 0, max: 10, int: true},
  extended_cooldown_minutes: {label: '方波冷却时间', min: 0, max: 30, int: true},
};

function pickSafetyLimits(source) {
  const out = {};
  for (const key of Object.keys(safetyLimitSpecs)) {
    if (source && typeof source[key] === 'number' && Number.isFinite(source[key])) out[key] = source[key];
  }
  return out;
}

function parseSafetyLimitsUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badWorkspace('安全参数格式无效');
  const out = {};
  for (const [key, raw] of Object.entries(body)) {
    const spec = safetyLimitSpecs[key];
    if (!spec) throw badWorkspace('不支持的安全参数：' + key);
    const val = Number(raw);
    if (!Number.isFinite(val) || (spec.int && !Number.isInteger(val)) || val < spec.min || val > spec.max) {
      throw badWorkspace(`${spec.label}须在 ${spec.min}–${spec.max} 之间`);
    }
    out[key] = val;
  }
  if (!Object.keys(out).length) throw badWorkspace('请至少修改一项安全参数');
  return out;
}

async function probeNightscout(ns) {
  const {NightscoutReader} = await import('../harness/skill-source/skills/blood-glucose-management/runtime/dist/index.js');
  const reader = new NightscoutReader(ns, async (url, options) => {
    const headers = new Headers(options.headers);
    if (ns.authType === 'access_token' && ns.apiToken) headers.set('api-secret', ns.apiToken);
    const response = await fetch(url, {...options, headers, method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000)});
    if (response.status === 401 || response.status === 403) {
      throw badWorkspace('Nightscout 认证失败（HTTP ' + response.status + '），请检查密钥或鉴权方式');
    }
    if (!response.ok) throw badWorkspace('无法连接 Nightscout（HTTP ' + response.status + '）');
    return response;
  });
  try {
    await reader.request('entries', {count: 1});
  } catch (error) {
    if (error.status) throw error;
    throw badWorkspace('无法连接 Nightscout：' + (error.name === 'TimeoutError' ? '连接超时' : '请检查地址与网络'));
  }
}

export async function openNativeAgents(root, liveHome, runtime, probeRelay, deployment = {}) {
  const directory = path.join(root, 'private', 'managed-native');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const workspaceDirectory = path.join(directory, 'workspaces');
  const archiveDirectory = path.join(root, 'private', 'deleted-native');
  await mkdir(workspaceDirectory, {recursive: true, mode: 0o700});
  const {goalToolSpecs, isGoalAction} = await import(pathToFileURL(path.join(runtime, 'src', 'goal-tool-specs.mjs')));
  const {grantedDeviceTools, managedDeviceWriteMode, validateGoalConfig} =
    await import(pathToFileURL(path.join(runtime, 'src', 'dsh-goal-config.mjs')));
  const readTools = [...goalToolSpecs.filter(spec => !isGoalAction(spec.name) ||
    spec.name === 'aaps_get_operation_status').filter(spec => ![
    'compute_therapy_candidates', 'schedule_goal_wake', 'check_goal_conditions',
  ].includes(spec.name)).map(spec => spec.name), 'read_goal_observation','read_workspace_meal_photo'];
  const writeTools = goalToolSpecs.filter(spec => isGoalAction(spec.name) &&
    !['aaps_get_operation_status', 'aaps_record_carbs'].includes(spec.name)).map(spec => spec.name);
  const carbTool = 'aaps_record_carbs';
  function permissions(config, workspace) {
    const mode = config.relay?.mode;
    // Older simulation sessions had implicit full access, including carb records.
    const legacyCarbMode = config.legacyCarbMode ?? (mode === 'record-only' ||
      (mode === 'virtual-write' && (config.deviceTools === undefined || config.deviceTools.includes(carbTool))) ? mode : null);
    const writeMode = managedDeviceWriteMode(config.relay) ??
      (sameDevice(workspace?.relay, config.relay) ? managedDeviceWriteMode(workspace.relay) : null);
    const available = [...(writeMode ? [...writeTools, carbTool] : []), ...(!writeMode && legacyCarbMode ? [carbTool] : [])];
    return {available, granted: grantedDeviceTools(config), writeMode, legacyCarbMode};
  }
  function validateTools(input, supported) {
    if (!Array.isArray(input) || new Set(input).size !== input.length || input.some(name => !supported.includes(name))) {
      throw Object.assign(Error('请逐项选择支持的设备操作'), {status: 400});
    }
    return supported.filter(tool => input.includes(tool));
  }
  const desiredFile = path.join(directory, 'desired.json');
  if (!await lstat(desiredFile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) await atomicWrite(desiredFile, '{}');
  const units = new ProcessUnits({root, desiredFile, logDirectory: path.join(directory, 'logs'),
    command: id => ({
      cwd: runtime,
      args: [process.execPath, 'scripts/dsh-native-launch.mjs', '--port', '0'],
      env: {DSH_HOME: path.join(directory, id), SWEET_DSH_CONFIG: path.join(directory, id, 'glucose.json'),
        SWEET_DSH_MODEL_PATCH: 'profiles/dsh-native-model.cordis.yml', DSH_BIND: '127.0.0.1'},
    })});
  const fixed = new Map((deployment.agents ?? []).map(agent => [agent.id, {...agent, home: path.join(root, agent.home)}]));
  const configuredWorkspaces = new Map((deployment.workspaces ?? []).map(workspace => [
    workspace.id, {...workspace, home: path.join(root, workspace.home)},
  ]));
  const read = async file => JSON.parse(await readFile(file, 'utf8'));
  const namesFile = path.join(directory, 'names.json');
  let names = await read(namesFile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  const missing = () => Object.assign(Error('Agent 不存在'), {status: 404});
  function home(id) {
    if (fixed.has(id)) return fixed.get(id).home;
    if (!/^[a-f0-9]{32}$/.test(id)) throw missing();
    return path.join(directory, id);
  }
  const lifecycleFile = id => path.join(home(id), 'agent-lifecycle.json');
  const lifecycle = id => read(lifecycleFile(id)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const socketReady = id => lstat(path.join(home(id), 'workspace.sock')).then(info => info.isSocket(), error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  async function waitForStop(id) {
    for (let i = 0; i < 48 && await socketReady(id); i++) await delay(250);
    if (await socketReady(id)) throw Object.assign(Error('Agent 尚未完成停止，请稍后重试'), {status: 409});
  }
  // A console restart between stopping an external worker and releasing it
  // must not leave a previously running agent paused.
  for (const id of fixed.keys()) {
    if ((await lifecycle(id))?.action === 'reload-permissions') await unlink(lifecycleFile(id));
  }
  async function replacePermissions(id, agent, file, config) {
    const persist = async () => {
      await atomicWrite(file, JSON.stringify(config));
      if (config.autoCgmWake !== true) {
        const wakeFile = path.join(home(id), 'glucose', 'wake.json');
        const wake = await readOptional(wakeFile);
        if (wake?.pendingCgmTriggers?.length) {
          const {pendingCgmTriggers: _drop, ...rest} = wake;
          await atomicWrite(wakeFile, JSON.stringify(rest));
        }
      }
    };
    if (!agent.enabled) {
      if (fixed.has(id)) await waitForStop(id);
      return persist();
    }
    if (!fixed.has(id)) {
      // stop() preserves the persisted desired state across a console restart.
      await units.stop(id);
      try { await persist(); }
      finally { units.launch(id); }
      return;
    }
    // Wait for an identifiable socket before asking an external worker to
    // stop. A worker that is still booting may already have loaded the old tools.
    if (!agent.ready) throw Object.assign(Error('Agent 正在启动，请就绪后再修改权限'), {status: 409});
    await atomicWrite(lifecycleFile(id), JSON.stringify({action: 'reload-permissions'}));
    try {
      await waitForStop(id);
      await persist();
    } finally {
      await unlink(lifecycleFile(id));
    }
  }
  const workspaceMissing = () => Object.assign(Error('Workspace 不存在'), {status: 404});
  const workspaceFile = id => path.join(workspaceDirectory, id + '.json');
  const readOptional = file => read(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  async function getWorkspace(id, {includeProfile = false} = {}) {
    const builtIn = configuredWorkspaces.get(id);
    if (!builtIn && !/^[a-f0-9]{32}$/.test(id)) throw workspaceMissing();
    const saved = await readOptional(workspaceFile(id));
    if (saved?.deleted || (!saved && !builtIn)) throw workspaceMissing();
    let relay = saved?.relay, monitoring = saved?.monitoring;
    if (builtIn) {
      const defaults = await read(path.join(builtIn.home, 'glucose.json'));
      relay ??= defaults.relay;
      if (sameDevice(relay, defaults.relay)) {
        const {nightscout, dailyReview, scanSeconds, timeZone, glucose} = defaults;
        monitoring ??= {nightscout, dailyReview, scanSeconds, timeZone, glucose};
        if (monitoring.nightscout === null) {
          const {nightscout: _dropped, ...rest} = monitoring;
          monitoring = rest;
        }
        if (includeProfile && defaults.profile && !monitoring.profile) monitoring = {...monitoring, profile: defaults.profile};
      }
    } else if (monitoring?.nightscout === null) {
      const {nightscout: _dropped, ...rest} = monitoring;
      monitoring = rest;
    }
    const name = saved?.version === 2 ? saved.name : names.workspaces?.[id] ?? saved?.name ?? builtIn?.name;
    return {id, name, relay, monitoring, manualToolNames: saved?.manualToolNames, deviceProfile: saved?.deviceProfile ?? {}, ownerId: saved?.ownerId ?? null};
  }
  const bindingFor = ({id, relay}) => createHash('sha256')
    .update(JSON.stringify(relay?.baseUrl ? [id, relay.baseUrl.replace(/\/+$/, ''), relay.deviceId] : [id, 'nightscout-only'])).digest('hex');
  const manualHome = workspace => path.join(directory, 'workspace-operations', workspace.id, bindingFor(workspace));
  const pendingReceipts = new Map();
  function workspaceReceipts(workspace) {
    const dir = path.join(manualHome(workspace), 'receipts');
    return {
      async reconcile(commandId, observed) {
        const file = path.join(dir, createHash('sha256').update(commandId).digest('hex') + '.json');
        if (!observed) return readOptional(file);
        const prior = pendingReceipts.get(file) ?? Promise.resolve();
        const save = prior.catch(() => {}).then(async () => {
          const saved = await readOptional(file);
          // Conflicting terminal evidence remains visible across reads and restarts.
          const result = saved?.code === 'audit_conflict' || (saved && observed.status !== saved.status)
            ? {status: 'unverified', code: 'audit_conflict'} : {...saved, ...observed};
          if (JSON.stringify(saved) !== JSON.stringify(result)) {
            await mkdir(dir, {recursive: true, mode: 0o700});
            await atomicWrite(file, JSON.stringify(result));
          }
          return result;
        });
        pendingReceipts.set(file, save);
        try { return await save; }
        finally { if (pendingReceipts.get(file) === save) pendingReceipts.delete(file); }
      },
    };
  }
  const clockFor = relay => deployment.simulationClocks?.find(clock =>
    managedDeviceWriteMode(relay) === 'virtual-write' && sameDevice(clock, relay));
  function publicWorkspace({id, name, relay, monitoring, manualToolNames, deviceProfile = {}, ownerId = null}) {
    const writeMode = relay ? managedDeviceWriteMode(relay) : null;
    const ns = monitoring?.nightscout?.url ? {
      url: monitoring.nightscout.url,
      authType: monitoring.nightscout.authType ?? 'api_secret',
      hasToken: Boolean(monitoring.nightscout.apiToken),
    } : null;
    const supported = writeMode ? [...writeTools, carbTool] : [];
    const manualAvailable = supported.filter(name => name !== 'aaps_update_safety_limits' && name !== 'aaps_update_profile');
    const manualTools = goalToolSpecs.filter(spec => manualAvailable.includes(spec.name) &&
      (manualToolNames === undefined || manualToolNames.includes(spec.name))).map(({name, parameters}) => ({name, parameters}));
    return {id, name, binding: bindingFor({id, relay}), manualAvailable, manualTools, ownerId: ownerId ?? null, defaultMonitorIntervalMinutes, deviceProfile, nightscout: ns, glucoseRange: glucoseRangeToMmol(monitoring?.glucose), simulationClock: Boolean(relay && clockFor(relay)), hasRelay: Boolean(relay?.baseUrl), deviceId: relay?.deviceId ?? null, baseUrl: relay?.baseUrl ?? null, mode: relay?.mode ?? 'nightscout-only',
      writeMode, readTools: readTools.filter(tool => observationToolAvailable(tool, monitoring)), writeTools: supported};
  }
  async function listWorkspaces() {
    const ids = (await readdir(workspaceDirectory)).filter(file => /^[a-f0-9]{32}\.json$/.test(file))
      .map(file => file.slice(0, -5));
    const rows = await Promise.all([...new Set([...configuredWorkspaces.keys(), ...ids])].map(id =>
      getWorkspace(id).catch(error => { if (error.status !== 404) throw error; })));
    return rows.filter(Boolean);
  }
  // Preserve existing managed agents when upgrading from per-agent connections.
  for (const id of (await readdir(directory)).filter(id => /^[a-f0-9]{32}$/.test(id))) {
    const metaPath = path.join(home(id), 'agent.json');
    const meta = await read(metaPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!meta || meta.workspaceId) continue;
    const {relay} = await read(path.join(home(id), 'glucose.json'));
    let workspace = (await listWorkspaces()).find(row => sameDevice(row.relay, relay));
    if (!workspace) {
      workspace = {id, name: meta.name, relay};
      await atomicWrite(path.join(workspaceDirectory, id + '.json'), JSON.stringify({name: meta.name, relay}));
    }
    await atomicWrite(metaPath, JSON.stringify({...meta, workspaceId: workspace.id}));
  }
  const meals = workspaceMeals(directory);
  const customEvents = workspaceEvents(directory);
  const therapySkills = workspaceTherapySkills(directory);
  for (const [id,agent] of fixed) {
    if (await lstat(home(id)).catch(()=>null)) await meals.attach(agent.workspaceId,home(id));
  }
  for (const id of (await readdir(directory)).filter(id=>/^[a-f0-9]{32}$/.test(id))) {
    const meta=await readOptional(path.join(home(id),'agent.json'));
    if(meta?.workspaceId) await meals.attach(meta.workspaceId,home(id));
  }
  async function describe(id) {
    const dir = home(id);
    try {
      const externalState = fixed.has(id) ? await lifecycle(id) : null;
      if (externalState?.action === 'delete') throw missing();
      const config = await read(path.join(dir, 'glucose.json'));
      const {name, workspaceId} = fixed.has(id) ? fixed.get(id)
        : await read(path.join(dir, 'agent.json'));
      const processState = fixed.has(id) ? null : await units.status(id);
      const ready = !externalState && (!processState || processState.state === 'active') && await socketReady(id);
      const {available, granted} = permissions(config, await getWorkspace(workspaceId));
      return {id, name: names.agents?.[id] ?? name, workspaceId, mode: config.relay?.mode, deviceId: config.relay?.deviceId,
        deviceTools: granted, availableDeviceTools: available, permissionsEditable: Boolean(config.relay),
        autoCgmWake: Boolean(config.nightscout && config.autoCgmWake === true),
        dailyReview: Boolean(config.dailyReview),
        monitorIntervalMinutes: validateMonitorInterval(config.monitorIntervalMinutes),
        ready, wakeSources: {
          cgm: (config.nightscout && config.autoCgmWake === true) ? {
            min: config.glucose?.min ?? (config.glucose?.unit === 'mg/dL' ? 72 : 4),
            max: config.glucose?.max ?? (config.glucose?.unit === 'mg/dL' ? 144 : 8),
            unit: config.glucose?.unit ?? 'mmol/L',
          } : null,
          relay: Boolean(config.relay),
        },
        managed: true, enabled: processState?.enabled ?? (!externalState || externalState.action === 'reload-permissions')};
    } catch (error) {
      if (error.code === 'ENOENT') throw missing();
      throw error;
    }
  }
  let changes = Promise.resolve();
  function exclusive(fn) {
    const next = changes.then(fn);
    changes = next.catch(() => {});
    return next;
  }
  async function updateName(group, id, input) {
    const name = validateName(input);
    const next = {...names, [group]: {...names[group], [id]: name}};
    await atomicWrite(namesFile, JSON.stringify(next));
    names = next;
  }
  async function listAgents() {
    const ids = (await readdir(directory)).filter(id => /^[a-f0-9]{32}$/.test(id));
    const rows = await Promise.all([...fixed.keys(), ...ids].map(id => describe(id).catch(error => {
      if (error.status !== 404) throw error;
    })));
    return rows.filter(Boolean);
  }
  function parseConnection(input, previous) {
    const identity = parseRelayIdentity(input);
    const same = previous && sameDevice(identity, previous);
    const aiKey = (same && (input.aiKey === '' || input.aiKey === undefined)) ? previous.aiKey : input.aiKey;
    if (typeof aiKey !== 'string' || !aiKey.trim() || aiKey.length > 8192 || /[\u0000-\u001f]/.test(aiKey)) {
      throw badWorkspace('请输入该设备的 AAPS AI Key');
    }
    let mode;
    if (input.writeEnabled === true || input.mode === 'virtual-write') mode = 'virtual-write';
    else if (input.writeEnabled === false || input.mode === 'read') mode = 'read';
    else mode = same ? previous.mode : managedDeviceWriteMode(identity) ?? 'read';
    return {...(same ? previous : {}), ...identity, aiKey: aiKey.trim(), mode};
  }
  async function markArchivedConnections(workspace) {
    if (!workspace?.relay?.baseUrl) return;
    const archived = await readdir(archiveDirectory, {withFileTypes: true}).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    const {baseUrl, deviceId} = workspace.relay;
    for (const entry of archived.filter(entry => entry.isDirectory())) {
      const file = path.join(archiveDirectory, entry.name, 'agent.json');
      const meta = await readOptional(file);
      if (meta?.workspaceId === workspace.id && !meta.connection) {
        await atomicWrite(file, JSON.stringify({...meta, connection: {baseUrl, deviceId}}));
      }
    }
  }
  async function syncWorkspaceMonitoring(workspaceId, monitoring) {
    const attached = (await listAgents()).filter(agent => agent.workspaceId === workspaceId);
    for (const agent of attached) {
      const file = path.join(home(agent.id), 'glucose.json');
      const config = await readOptional(file);
      if (!config) continue;
      const next = {...config};
      if (monitoring?.nightscout?.url) {
        next.nightscout = monitoring.nightscout;
        next.scanSeconds ??= monitoring.scanSeconds ?? 15;
        next.timeZone ??= monitoring.timeZone ?? 'Asia/Shanghai';
      } else if (monitoring === null || monitoring?.nightscout === null) {
        delete next.nightscout;
        delete next.autoCgmWake;
      }
      if (monitoring?.glucose && Number.isFinite(monitoring.glucose.min) && Number.isFinite(monitoring.glucose.max)) {
        next.glucose = {...monitoring.glucose};
      } else if (monitoring?.nightscout?.url) {
        next.glucose ??= {unit: 'mg/dL', min: 72, max: 144};
      }

      const nsChanged = JSON.stringify(config.nightscout ?? null) !== JSON.stringify(next.nightscout ?? null);
      const nsUrlChanged = (config.nightscout?.url ?? null) !== (next.nightscout?.url ?? null);
      const glucoseChanged = JSON.stringify(config.glucose ?? null) !== JSON.stringify(next.glucose ?? null);
      if (!nsChanged && !glucoseChanged) continue;

      const persist = async () => {
        await atomicWrite(file, JSON.stringify(next));
        const wakeFile = path.join(home(agent.id), 'glucose', 'wake.json');
        const wake = await readOptional(wakeFile);
        if (wake) {
          const binding = (next.nightscout || next.relay) ? createHash('sha256').update(JSON.stringify([
            next.nightscout?.url, next.relay?.baseUrl, next.relay?.deviceId,
          ])).digest('hex') : undefined;
          const nextWake = {...wake, ...(binding ? {binding} : {})};
          if (!binding) delete nextWake.binding;
          if (nsUrlChanged) {
            delete nextWake.cgmWake;
            delete nextWake.pendingCgmTriggers;
          } else if (glucoseChanged) {
            if (nextWake.cgmWake && typeof nextWake.cgmWake === 'object') {
              nextWake.cgmWake = {...nextWake.cgmWake, episode: null, episodeId: null, recoverySamples: 0};
            }
            delete nextWake.pendingCgmTriggers;
          }
          await atomicWrite(wakeFile, JSON.stringify(nextWake));
        }
      };

      if (!agent.enabled) {
        if (fixed.has(agent.id)) await waitForStop(agent.id).catch(() => {});
        await persist();
        continue;
      }
      if (!fixed.has(agent.id)) {
        await units.stop(agent.id);
        try { await persist(); }
        finally { units.launch(agent.id); }
        continue;
      }
      if (agent.ready) {
        await atomicWrite(lifecycleFile(agent.id), JSON.stringify({action: 'reload-permissions'}));
        try {
          await waitForStop(agent.id);
          await persist();
        } finally {
          await unlink(lifecycleFile(agent.id)).catch(() => {});
        }
      } else {
        await persist();
      }
    }
  }
  async function saveWorkspace(id, body) {
    const current = await getWorkspace(id);
    if (!body || !Object.keys(body).length || Object.keys(body).some(key => !['name', 'deviceProfile', 'relay', 'nightscout', 'glucoseRange', 'ownerId', 'manualToolNames'].includes(key))) {
      throw badWorkspace('请选择要修改的工作区设置');
    }
    const saved = {...await readOptional(workspaceFile(id)), version: 2,
      name: body.name === undefined ? current.name : validateName(body.name, '工作区名称'),
      deviceProfile: body.deviceProfile === undefined ? current.deviceProfile : editDeviceProfile(current.deviceProfile, body.deviceProfile),
      ownerId: body.ownerId === undefined ? (current.ownerId ?? null) : (body.ownerId || null)};
    if (body.relay !== undefined) {
      if (body.relay === null) {
        if (!current.monitoring?.nightscout?.url && !body.nightscout?.url) {
          throw badWorkspace('移除中转站前请先保留有效的 Nightscout 数据源');
        }
        saved.relay = null;
      } else {
        const relay = parseConnection(body.relay, current.relay);
        const rebind = !sameDevice(relay, current.relay);
        const keyChanged = !current.relay || relay.aiKey !== current.relay.aiKey;
        const modeChanged = current.relay && relay.mode !== current.relay.mode;
        if (rebind || keyChanged) {
          const attached = (await listAgents()).filter(agent => agent.workspaceId === id);
          if (rebind && attached.length) throw conflict('此工作区仍有关联 Agent。请新建连接或先删除关联 Agent，再更换设备地址或 ID。');
          if (attached.some(agent => agent.enabled) || (await Promise.all(attached.map(agent => socketReady(agent.id)))).some(Boolean)) {
            throw conflict('请先暂停此工作区的全部 Agent，再更换设备密钥');
          }
          if (rebind && (await listWorkspaces()).some(other => other.id !== id && sameDevice(other.relay, relay))) {
            throw conflict('该设备已连接到其他工作区');
          }
          await probeRelay(relay);
          if (rebind) {
            await markArchivedConnections(current);
            delete saved.monitoring;
            delete saved.manualToolNames;
          }
          saved.relay = relay;
          saved.credentialUpdated = true;
        } else if (modeChanged) {
          saved.relay = relay;
        }
      }
    }
    if (body.manualToolNames !== undefined) {
      saved.manualToolNames = validateTools(body.manualToolNames, publicWorkspace({...current, relay: saved.relay !== undefined ? saved.relay : current.relay}).manualAvailable);
    }
    let nsChanged = false;
    if (body.nightscout !== undefined) {
      const nextNs = parseNightscout(body.nightscout, current.monitoring?.nightscout);
      if (nextNs) {
        await probeNightscout(nextNs);
        saved.monitoring = {
          scanSeconds: 15, timeZone: 'Asia/Shanghai',
          glucose: {unit: 'mg/dL', min: 72, max: 144},
          ...(current.monitoring ?? {}), ...(saved.monitoring ?? {}),
          nightscout: nextNs,
        };
      } else {
        saved.monitoring = {...(current.monitoring ?? {}), ...(saved.monitoring ?? {}), nightscout: null};
      }
      nsChanged = true;
    }
    if (body.glucoseRange !== undefined) {
      const range = parseGlucoseRange(body.glucoseRange);
      saved.monitoring = {
        scanSeconds: 15, timeZone: 'Asia/Shanghai',
        ...(current.monitoring ?? {}), ...(saved.monitoring ?? {}),
        glucose: range,
      };
      nsChanged = true;
    }
    await atomicWrite(workspaceFile(id), JSON.stringify(saved));
    deviceReads.delete(id);
    if (nsChanged) await syncWorkspaceMonitoring(id, saved.monitoring ?? null);
    return publicWorkspace(await getWorkspace(id));
  }
  async function applyWorkspaceCredential(agent) {
    const saved = await readOptional(workspaceFile(agent.workspaceId));
    if (!saved?.credentialUpdated || !saved?.relay) return;
    const file = path.join(home(agent.id), 'glucose.json');
    const config = await read(file);
    if (!sameDevice(config.relay, saved.relay)) throw conflict('Agent 绑定的设备与工作区不一致');
    if (config.relay.aiKey !== saved.relay.aiKey) {
      await atomicWrite(file, JSON.stringify({...config, relay: {...config.relay, aiKey: saved.relay.aiKey}}));
    }
  }
  const readTurns = createTurnReader();
  async function historyFor(workspace, before, summarizeSince, actor) {
    const homes = [];
    for (const [id, agent] of fixed) {
      if (agent.workspaceId === workspace.id && (await lifecycle(id))?.action !== 'delete') {
        homes.push({id, name: names.agents?.[id] ?? agent.name, home: home(id)});
      }
    }
    for (const id of (await readdir(directory)).filter(id => /^[a-f0-9]{32}$/.test(id))) {
      const meta = await readOptional(path.join(home(id), 'agent.json'));
      if (meta?.workspaceId === workspace.id) homes.push({id, name: names.agents?.[id] ?? meta.name, home: home(id)});
    }
    if (!workspace.relay?.baseUrl) {
      return readDeviceWriteHistory({homes, actor, manualHome: manualHome(workspace), receipts: workspaceReceipts(workspace), archive: archiveDirectory, workspaceId: workspace.id,
        deviceId: '', baseUrl: '', before, summarizeSince, readTurns: Number.isFinite(summarizeSince) ? readTurns : undefined, readAudit: async () => null});
    }
    return readDeviceWriteHistory({homes, actor, manualHome: manualHome(workspace), receipts: workspaceReceipts(workspace), archive: archiveDirectory, workspaceId: workspace.id,
      deviceId: workspace.relay.deviceId, baseUrl: workspace.relay.baseUrl, before, summarizeSince, readTurns: Number.isFinite(summarizeSince) ? readTurns : undefined, readAudit:async()=>{
        const r=await fetch(workspace.relay.baseUrl.replace(/\/+$/,'')+'/api/v1/device/'+encodeURIComponent(workspace.relay.deviceId)+'/audit?hours=72&limit=1500',{headers:{'X-AI-Key':workspace.relay.aiKey},redirect:'error',signal:AbortSignal.timeout(8000)});
        if(!r.ok)return null;const j=await r.json();return j.status==='ok'?j.data:null;
      }});
  }
  const diagnoses = new Map();
  const deviceReads = new Map();
  const DEVICE_FRESH_MS = 30_000;
  const DEVICE_STALE_MS = 5 * 60_000;
  const sourceKey = workspace => createHash('sha256').update(JSON.stringify([workspace.relay, workspace.monitoring, workspace.deviceProfile])).digest('hex');
  async function deviceOverview(id, {fresh = false} = {}) {
    const workspace = await getWorkspace(id, {includeProfile: true});
    const key = sourceKey(workspace);
    const now = Date.now();
    const previous = deviceReads.get(id);

    const fetchLive = () => {
      const inflight = (async () => {
        const {readWorkspaceDeviceOverview} = await import(pathToFileURL(path.join(runtime, 'src/workspace-device-overview.mjs')));
        const predictionDir = path.join(directory, 'prediction-models');
        const [result, history, predictionModel, recentMeals, recentCustomEvents] = await Promise.all([readWorkspaceDeviceOverview(workspace),
          historyFor(workspace, undefined, Date.now() - 72 * 3_600_000).catch(() => null),
          readPredictionModel(predictionDir, workspace.id).catch(() => null),
          meals.list(id).catch(() => []),
          customEvents.list(id, {sinceMs: Date.now() - 72 * 3_600_000}).catch(() => [])]);
        if (result?.trend) {
          result.trend.customEvents = Array.isArray(recentCustomEvents) ? recentCustomEvents : [];
        }
        // Enrich trend.carbs with local recorded meals via canonical event-ledger deduplication
        if (result?.trend && Array.isArray(recentMeals) && recentMeals.length) {
          const {mergeCarbSources} = await import(pathToFileURL(path.join(runtime, 'src/event-ledger.mjs')));
          result.trend.carbs = mergeCarbSources(result.trend.carbs, recentMeals, {cutoffMs: Date.now() - 72 * 3_600_000});
        }
        await recordForecast30mSnapshot(predictionDir, workspace.id, {...result, deviceProfile: workspace.deviceProfile}, predictionModel).catch(() => {});
        const coordinationDir = process.env.SWEET_COORDINATION_DIR || path.join(directory, 'coordination');
        const predictionTelemetry = await summarizeForecastTelemetry(predictionDir, workspace.id, {days: 7}).catch(() => null);
        result.agentDose = history?.dose ?? null;
        result.agentActivity = history?.activity ?? null;
        result.predictionModel = predictionModel;
        result.predictionTelemetry = predictionTelemetry;
        result.deviceBehavior = resolveDeviceBehavior({deviceProfile: workspace.deviceProfile, equipment: result.equipment, loopUpload: result.loopUpload, profile: result.profile});
        result.patchLifecycle = await syncAndResolvePatchLifecycle({
          baseDir: coordinationDir,
          workspaceId: workspace.id,
          pumpIdentity: result.pumpIdentity ?? null,
          nightscoutSiteChangeAt: result.nightscoutSiteChangeAt ?? null,
          customEvents: await customEvents.list(id, {sinceMs: Date.now() - 7 * 24 * 3_600_000}).catch(() => []),
          pumpFormFactor: result.deviceBehavior?.pumpFormFactor ?? null,
          now: Date.now(),
        }).catch(() => null);
        if (sourceKey(await getWorkspace(id, {includeProfile: true})) !== key) throw conflict('工作区连接已更新，请重新读取设备数据');
        const doneAt = Date.now();
        deviceReads.set(id, {
          key,
          value: result,
          freshUntil: doneAt + DEVICE_FRESH_MS,
          staleUntil: doneAt + DEVICE_STALE_MS,
          inflight: null,
        });
        return result;
      })().catch(error => {
        const cur = deviceReads.get(id);
        if (cur?.inflight === inflight) {
          if (cur.value) cur.inflight = null;
          else deviceReads.delete(id);
        }
        throw error;
      });
      return inflight;
    };

    if (!fresh && previous?.key === key) {
      // 1. Hot cache hit: instant return
      if (previous.value && previous.freshUntil > now) return previous.value;
      // 2. Stale-While-Revalidate: return last good data in ~1ms, refresh silently in background
      if (previous.value && previous.staleUntil > now) {
        if (!previous.inflight) {
          previous.inflight = fetchLive();
          previous.inflight.catch(() => {});
        }
        return previous.value;
      }
      // 3. Cold request already in flight: coalesce concurrent viewers
      if (previous.inflight) return previous.inflight;
    }

    const inflight = fetchLive();
    deviceReads.set(id, {
      key,
      value: previous?.key === key ? previous.value : null,
      freshUntil: 0,
      staleUntil: previous?.key === key ? previous.staleUntil : 0,
      inflight,
    });
    return inflight;
  }
  async function workspaceManual(id, input, actor, queryReceipt = false) {
    const workspace = await getWorkspace(id);
    const {binding, manualTools, writeMode} = publicWorkspace(workspace);
    if (input?.binding !== binding) throw conflict('设备连接已更改，请刷新工作台');
    let spec;
    if (queryReceipt) {
      if (!/^cmd_[a-zA-Z0-9_-]{1,100}$/.test(input.operationId ?? '')) throw badWorkspace('无效的指令编号');
    } else {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.requestId ?? '')) throw badWorkspace('无效的请求编号');
      spec = manualTools.find(item => item.name === input.tool);
      if (!spec) throw Object.assign(Error('工作区未授权此手动操作'), {status: 403});
      const args = input.args;
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key => !Object.hasOwn(spec.parameters, key)) ||
          Object.entries(spec.parameters).some(([key, field]) => field.type === 'number'
            ? !Number.isFinite(args[key]) : !field.enum?.includes(args[key])) ||
          (spec.name === carbTool && args.carbsG <= 0)) throw badWorkspace('请填写有效的操作参数');
    }
    const config = validateGoalConfig({relay: {...workspace.relay, mode: queryReceipt ? 'read' : writeMode},
      deviceTools: spec ? [spec.name] : []});
    const dir = path.join(manualHome(workspace), 'glucose');
    await mkdir(dir, {mode: 0o700, recursive: true});
    const {openGoalData} = await import(pathToFileURL(path.join(runtime, 'src/dsh-goal-data.mjs')));
    const signal = AbortSignal.timeout(60000);
    const data = openGoalData(config, dir, 'workspace:' + id + ':' + actor.id, signal);
    try {
      if (queryReceipt) {
        const receipt = await data.operation(input.operationId);
        const terminal = receipt?.data?.source === 'relay_audit_receipt' && ['succeeded', 'failed'].includes(receipt.status);
        const code = receipt?.diagnostics?.code;
        const at = Date.parse(receipt?.data?.auditAt);
        const observed = terminal ? {status: receipt.status, ...(Number.isFinite(at) && {receiptAt: at})} :
          code === 'audit_conflict' ? {status: 'unverified', code} : undefined;
        const stored = await workspaceReceipts(workspace).reconcile(input.operationId, observed);
        return {operationId: input.operationId, ...(stored ?? {status: 'unverified', code})};
      }
      const result = await data.submitDeviceAction(spec.name, {...input.args, reason: '工作区手动操作'},
        {signal, callId: 'manual:' + input.requestId, operator: {id: actor.id, name: actor.displayName || actor.username}});
      deviceReads.delete(id);
      return result;
    } finally { data.close(); }
  }
  async function getSafetyLimits(id) {
    const {relay} = await getWorkspace(id);
    if (!relay?.baseUrl) return {editable: false, deviceId: null, limits: {}, note: '此工作区未连接 AAPS 中转站（仅 Nightscout 监测）'};
    const base = relay.baseUrl.replace(/\/+$/, '');
    const dev = encodeURIComponent(relay.deviceId);
    const headers = {'X-AI-Key': relay.aiKey, Accept: 'application/json'};
    let response;
    try {
      response = await fetch(`${base}/api/v1/device/${dev}/config`, {method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(10000)});
    } catch (error) {
      throw Object.assign(Error('无法连接中转站读取安全参数：' + (error.name === 'TimeoutError' ? '连接超时' : '网络错误')), {status: 502});
    }
    if (response.ok) {
      const json = await response.json().catch(() => null);
      const data = json?.data ?? json;
      return {editable: true, deviceId: relay.deviceId, limits: pickSafetyLimits(data)};
    }
    if (response.status === 404 || response.status === 405) {
      const st = await fetch(`${base}/api/v1/device/${dev}/status`, {method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(10000)}).catch(() => null);
      if (st?.ok) {
        const json = await st.json().catch(() => null);
        const limits = pickSafetyLimits(json?.data?.safety_limits);
        return {editable: false, deviceId: relay.deviceId, limits, note: '该中转站暂不支持远程修改接口，仅支持查看'};
      }
    }
    if (response.status === 401 || response.status === 403) {
      throw Object.assign(Error('中转站拒绝读取安全参数（HTTP ' + response.status + '），请确认中转站已升级支持 AI Key 访问 /config'), {status: 502});
    }
    throw Object.assign(Error('读取中转站安全参数失败（HTTP ' + response.status + '）'), {status: 502});
  }
  async function updateSafetyLimits(id, body) {
    const patch = parseSafetyLimitsUpdate(body);
    const {relay} = await getWorkspace(id);
    if (!relay?.baseUrl) throw badWorkspace('此工作区未连接 AAPS 中转站，无法设置泵安全上限');
    const base = relay.baseUrl.replace(/\/+$/, '');
    const dev = encodeURIComponent(relay.deviceId);
    let response;
    try {
      response = await fetch(`${base}/api/v1/device/${dev}/config`, {
        method: 'PUT',
        headers: {'X-AI-Key': relay.aiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(patch),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    } catch (error) {
      throw Object.assign(Error('无法连接中转站保存安全参数：' + (error.name === 'TimeoutError' ? '连接超时' : '网络错误')), {status: 502});
    }
    const json = await response.json().catch(() => null);
    if (!response.ok) {
      if ([401, 403, 404, 405].includes(response.status)) {
        throw Object.assign(Error('该中转站不支持通过 AI Key 修改安全参数（HTTP ' + response.status + '），请先升级中转站'), {status: 502});
      }
      const detail = typeof json?.detail === 'string' ? json.detail : json?.detail?.message;
      throw Object.assign(Error(detail ?? '保存中转站安全参数失败（HTTP ' + response.status + '）'), {status: response.status === 422 ? 400 : 502});
    }
    deviceReads.delete(id);
    return {editable: true, deviceId: relay.deviceId, limits: pickSafetyLimits(json?.data ?? json)};
  }

  async function diagnose(id, body) {
    const keys = body && typeof body === 'object' ? Object.keys(body) : [];
    if (id && keys.some(k => k !== 'nightscout')) throw badWorkspace('已保存连接的诊断使用工作区当前凭证');
    let workspace;
    if (id) {
      const current = await getWorkspace(id);
      if (body?.nightscout !== undefined) {
        const ns = parseNightscout(body.nightscout, current.monitoring?.nightscout);
        workspace = {...current, monitoring: ns ? {...(current.monitoring ?? {}), nightscout: ns} : undefined};
      } else {
        workspace = current;
      }
    } else {
      const ns = body?.nightscout ? parseNightscout(body.nightscout) : null;
      workspace = {relay: parseConnection(body?.relay), ...(ns ? {monitoring: {nightscout: ns}} : {})};
    }
    const agents = id ? (await listAgents()).filter(agent => agent.workspaceId === id) : [];
    const report = await diagnoseWorkspace({workspace, agents, allowedTools: publicWorkspace(workspace).writeTools,
      writeTools: [...new Set([...writeTools, ...agents.flatMap(agent => agent.availableDeviceTools)])],
      history: () => id ? historyFor(workspace) : Promise.resolve({items: []})});
    if (id) {
      const current = await getWorkspace(id);
      if (!sameDevice(current.relay, workspace.relay) || current.relay.aiKey !== workspace.relay.aiKey) {
        throw conflict('工作区连接已更改，请重新测试');
      }
    }
    return report;
  }
  async function advancePart(id,input) {
      const {relay} = await getWorkspace(id);
      const clock = clockFor(relay);
      if (!clock) throw badWorkspace('此设备没有仿真时钟');
      if (!Number.isFinite(input?.hours) || input.hours <= 0 || input.hours > 24 ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.requestId)) throw badWorkspace('无效的快进参数');
      const key = (await readFile(path.join(root, clock.keyFile), 'utf8')).trim();
      const body = JSON.stringify({deviceId: relay.deviceId, hours: input.hours, requestId: input.requestId, conditions:input.conditions});
      const run = await new Promise((resolve, reject) => {
        const req = httpRequest(clock.endpoint, {method: 'POST', agent: false, signal: AbortSignal.timeout(45000),
          headers: {authorization: 'Bearer ' + key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body)}},
        async res => {
          try {
            if (res.statusCode !== 200) { res.resume(); throw Error('仿真时钟暂时不可用'); }
            let json = '';
            for await (const chunk of res) json += chunk;
            resolve(JSON.parse(json));
          } catch (error) { reject(error); }
        });
        req.once('error', reject);
        req.end(body);
      });
      const agents = (await listAgents()).filter(agent => agent.workspaceId === id && agent.enabled && agent.deviceId === relay.deviceId);
      const deliveries = await Promise.all(agents.map(async agent => {
        const client = dshWorkspaceClient(path.join(home(agent.id), 'workspace.sock'));
        const result = await client.advance({...run, deviceId:relay.deviceId, baseUrl:relay.baseUrl.replace(/\/+$/, '')});
        return {agentId:agent.id, ...result};
      }));
      return {...run, deliveries};
  }
  const runClock=simulationRuns(path.join(directory,'simulation-runs'),async id=>{
    const {relay}=await getWorkspace(id);
    if(!clockFor(relay))throw badWorkspace('此设备没有仿真时钟');
    const agents=(await listAgents()).filter(a=>a.workspaceId===id&&a.enabled&&a.deviceId===relay.deviceId);
    return Promise.all(agents.map(async a=>{
      const snapshot=await dshWorkspaceClient(path.join(home(a.id),'workspace.sock')).snapshot();
      return {busy:snapshot.status==='running'||snapshot.queued>0||snapshot.simulationReviewPending,
        conditions:snapshot.simulationConditions??snapshot.conditions??[]};
    }));
  },advancePart);
  async function provisionRelay(body = {}) {
    const savedPlatform = await readOptional(path.join(root, 'private', 'platform-relay.json'));
    const baseUrl = String(savedPlatform?.baseUrl || PLATFORM_RELAY_URL()).replace(/\/+$/, '');
    const deviceId = 'diab_' + randomBytes(6).toString('hex');
    const label = typeof body?.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 64) : '我的 AAPS 设备';
    const safety = body?.safetyLimits && typeof body.safetyLimits === 'object' ? parseSafetyLimitsUpdate(body.safetyLimits) : {};
    let response;
    try {
      response = await fetch(`${baseUrl}/api/v1/device/register`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({device_id: deviceId, name: label, ...safety}),
      });
    } catch (error) {
      throw Object.assign(Error('无法连接平台中转站签发设备：' + (error.name === 'TimeoutError' ? '连接超时' : '网络异常')), {status: 502});
    }
    const json = await response.json().catch(() => null);
    const data = json?.data ?? json;
    if (!response.ok || !data?.device_id || !data?.ai_key) {
      throw Object.assign(Error('平台中转站签发设备失败（HTTP ' + response.status + '）'), {status: 502});
    }
    return {
      baseUrl,
      deviceId: data.device_id,
      apiKey: data.api_key ?? '',
      aiKey: data.ai_key,
    };
  }
  async function createAgentUnlocked(body) {
    const name = validateName(body?.name);
    const workspace = await getWorkspace(body?.workspaceId);
    const {writeMode, writeTools: supported} = publicWorkspace(workspace);
    const deviceTools = validateTools(body.deviceTools === undefined ? [] : body.deviceTools, supported);
    if ('deviceOperations' in body && body.deviceOperations !== false) {
      throw Object.assign(Error('请逐项选择此 Workspace 支持的设备操作'), {status: 400});
    }
    const interval = validateMonitorInterval(body.monitorIntervalMinutes);
    const autoCgmWake = body?.autoCgmWake === undefined ? false : body.autoCgmWake;
    const dailyReview = body?.dailyReview === undefined ? false : body.dailyReview;
    if (typeof autoCgmWake !== 'boolean' || typeof dailyReview !== 'boolean') {
      throw Object.assign(Error('共享唤醒选项格式无效'), {status: 400});
    }
    if (autoCgmWake && !workspace.monitoring?.nightscout?.url) {
      throw Object.assign(Error('请先在工作区配置 Nightscout，再开启 CGM 自动唤醒'), {status: 400});
    }
    const relay = workspace.relay ? {...workspace.relay, mode: deviceTools.length ? writeMode : 'read'} : undefined;
    const ids = (await readdir(directory)).filter(id => /^[a-f0-9]{32}$/.test(id));
    if (ids.length >= 32) throw Object.assign(Error('已达到 32 个 Agent 的管理上限'), {status: 409});
    const id = randomBytes(16).toString('hex');
    const dir = home(id);
    await mkdir(dir, {mode: 0o700});
    const {dailyReview: workspaceDailyReview, autoCgmWake: _skipAutoCgm, monitorIntervalMinutes: _skipInterval, ...sharedMonitoring} = workspace.monitoring ?? {};
    await atomicWrite(path.join(dir, 'glucose.json'), JSON.stringify({
      ...sharedMonitoring,
      monitorIntervalMinutes: interval,
      ...(autoCgmWake ? {autoCgmWake: true} : {}),
      ...(dailyReview ? {dailyReview: workspaceDailyReview ?? '21:00', timeZone: sharedMonitoring.timeZone ?? 'Asia/Shanghai'} : {}),
      ...(relay ? {relay} : {}),
      deviceTools, workspace: runtime, consoleLink: true,
    }));
    for (const file of ['model.json', 'network.json']) {
      await atomicWrite(path.join(dir, file), await readFile(path.join(liveHome, file), 'utf8'));
    }
    await atomicWrite(path.join(dir, 'agent.json'), JSON.stringify({name, workspaceId: workspace.id}));
    await meals.attach(workspace.id, dir);
    await units.control(id, 'start');
    return describe(id);
  }
  async function runSimulateAction(id, input = {}) {
    const workspace = await getWorkspace(id, {includeProfile: true});
    const predictionDir = path.join(directory, 'prediction-models');
    const now = Date.now();
    const [model, overview, limitsRes, recentMeals] = await Promise.all([
      readPredictionModel(predictionDir, workspace.id),
      deviceOverview(id),
      getSafetyLimits(id).catch(() => null),
      meals.list(id).catch(() => []),
    ]);
    const trend = overview?.trend ?? {};
    const mergedCarbs = (Array.isArray(trend.carbs) ? trend.carbs : []).map(c => ({...c}));
    const sevenHoursAgo = now - 7 * 3_600_000;
    for (const m of Array.isArray(recentMeals) ? recentMeals : []) {
      const carbsG = Number(m?.carbsG) || 0;
      const fatG = Number(m?.fatG) || 0;
      const proteinG = Number(m?.proteinG) || 0;
      const at = Date.parse(m?.eatenAt || '');
      if ((carbsG <= 0 && fatG <= 0 && proteinG <= 0) || !Number.isFinite(at) || at < sevenHoursAgo) continue;
      const existing = mergedCarbs.find(c => Math.abs(c.at - at) <= 5 * 60_000 && Math.abs((c.carbsG ?? 0) - carbsG) <= Math.max(3, carbsG * 0.15));
      if (existing) {
        if (!existing.food && m.food) existing.food = m.food;
        if (!existing.absorptionType && m.absorptionType) existing.absorptionType = m.absorptionType;
        if (!existing.fatG && fatG > 0) existing.fatG = fatG;
        if (!existing.proteinG && proteinG > 0) existing.proteinG = proteinG;
      } else {
        mergedCarbs.push({
          at, carbsG,
          ...(m.food ? {food: m.food} : {}),
          ...(m.absorptionType ? {absorptionType: m.absorptionType} : {}),
          ...(fatG > 0 ? {fatG} : {}),
          ...(proteinG > 0 ? {proteinG} : {}),
        });
      }
    }
    mergedCarbs.sort((a, b) => a.at - b.at);
    const deviceBehavior = resolveDeviceBehavior({
      deviceProfile: workspace.deviceProfile ?? {},
      equipment: overview?.equipment,
      deviceStatus: overview?.deviceStatus,
      loopUpload: overview?.loopUpload,
      profile: overview?.profile,
    });
    return simulateActionScenarios({
      points: trend.points ?? [],
      insulin: trend.insulin ?? [],
      basal: trend.basal ?? [],
      carbs: mergedCarbs,
      profile: overview?.profile ?? null,
      deviceProfile: workspace.deviceProfile ?? null,
      predictionModel: model,
      deviceBehavior,
      safetyLimits: limitsRes?.limits ?? limitsRes ?? null,
      targetRange: trend.target ?? workspace.monitoring?.glucose ?? null,
      now,
      input,
    });
  }
  async function runManagePredictionModel(id, args = {}, actor = null) {
    const PARAM_KEYS = ['isfMultiplier', 'crMultiplier', 'basalDriftMmolPerHour', 'carbAbsorptionMinutes', 'insulinPeakMinutes', 'varianceScale'];
    const hasPatch = PARAM_KEYS.some(k => args?.[k] !== undefined && args?.[k] !== null && args?.[k] !== '');
    const action = typeof args?.action === 'string' && args.action.trim()
      ? args.action.trim().toLowerCase()
      : (hasPatch ? 'update' : 'inspect');
    const workspace = await getWorkspace(id, {includeProfile: true});
    const predictionDir = path.join(directory, 'prediction-models');
    const current = await readPredictionModel(predictionDir, workspace.id);
    if (action === 'reset') {
      const saved = await savePredictionModel(predictionDir, workspace.id, {
        isfMultiplier: 1, crMultiplier: 1, basalDriftMmolPerHour: 0,
        carbAbsorptionMinutes: 180, insulinPeakMinutes: 65, varianceScale: 1,
      }, {by: actor?.displayName || actor?.username || '快捷指令', reason: args?.reason || '恢复默认预测参数'});
      deviceReads.delete(id);
      return {action: 'reset', applied: true, after: saved};
    }
    if (action === 'update') {
      const patch = {};
      for (const k of PARAM_KEYS) {
        if (args?.[k] !== undefined && args?.[k] !== null && args?.[k] !== '') patch[k] = Number(args[k]);
      }
      const saved = await savePredictionModel(predictionDir, workspace.id, patch, {
        by: actor?.displayName || actor?.username || '快捷指令',
        reason: args?.reason || '快捷指令校准预测参数',
      });
      deviceReads.delete(id);
      return {action: 'update', applied: true, before: current, after: saved};
    }
    const readMultiDayOverview = async (hours = 168) => {
      const {readWorkspaceDeviceOverview} = await import(pathToFileURL(path.join(runtime, 'src/workspace-device-overview.mjs')));
      return readWorkspaceDeviceOverview(workspace, {historyHours: hours, treatmentHours: hours});
    };
    const overview = action === 'auto_fit'
      ? await readMultiDayOverview(168).catch(() => deviceOverview(id, {fresh: true}))
      : await deviceOverview(id, {fresh: false});
    const trend = overview?.trend ?? {};
    const fit = fitPredictionParams({
      points: trend.points ?? [], insulin: trend.insulin ?? [], basal: trend.basal ?? [], carbs: trend.carbs ?? [],
      profile: overview?.profile ?? null, deviceProfile: workspace.deviceProfile ?? null, currentParams: current,
      causal: true,
    });
    if (action === 'auto_fit' && (fit.improved || args?.force === true)) {
      const maeBefore = fit.currentMetrics?.mae ?? null;
      const maeAfter = fit.recommendedMetrics?.mae ?? null;
      const saved = await savePredictionModel(predictionDir, workspace.id, fit.recommendedParams, {
        by: actor?.displayName || actor?.username || '快捷指令',
        reason: args?.reason || `7天因果 NLL 自动拟合（MAE ${maeBefore ?? '—'}→${maeAfter ?? '—'}）`,
        maeBefore, maeAfter,
      });
      deviceReads.delete(id);
      return {action: 'auto_fit', applied: true, before: current, after: saved, maeBefore, maeAfter};
    }
    return {action, applied: false, currentParams: current, fit};
  }
  return {
    listMeals: async id => (await meals.list(id)).slice(-50).reverse(),
    mealImage: meals.image,
    saveMeal: (id,body,photo) => exclusive(()=>meals.save(id,body,photo)),
    provisionRelay,
    async quickAction(id, input, actor) {
      const workspace = await getWorkspace(id);
      const goalCfg = await readOptional(path.join(root, 'private', 'goal.json'));
      const modelConfig = {
        baseUrl: process.env.SWEET_QUICK_ACTION_BASE_URL || goalCfg?.model?.baseUrl || '',
        apiKey: process.env.SWEET_QUICK_ACTION_API_KEY || goalCfg?.model?.apiKey || '',
        model: process.env.SWEET_QUICK_ACTION_MODEL || 'deepseek-v4.1-flash-1017',
      };
      let writeMode = workspace.relay ? managedDeviceWriteMode(workspace.relay) : null;
      if (!writeMode && workspace.relay) {
        const attached = (await listAgents()).filter(agent => agent.workspaceId === id);
        writeMode = attached.find(agent => agent.writeMode === 'virtual-write')?.writeMode
          ?? attached.find(agent => agent.writeMode === 'bench-write')?.writeMode
          ?? null;
      }
      const coordinationDir = process.env.SWEET_COORDINATION_DIR || path.join(directory, 'coordination');
      const {readWorkspaceDeviceOverview} = await import(pathToFileURL(path.join(runtime, 'src/workspace-device-overview.mjs')));
      const result = await runWorkspaceQuickAction({
        workspace,
        messages: input?.messages ?? (input?.text ? [{role: 'user', content: String(input.text)}] : []),
        modelConfig,
        coordinationDir,
        writeMode,
        readOverview: readWorkspaceDeviceOverview,
        simulateAction: null,
        managePredictionModel: null,
        actor: {id: actor?.id || 'user', name: actor?.displayName || actor?.username || '用户'},
        appendMeal: async meal => {
          const mealFile = path.join(directory, 'meals', id + '.jsonl');
          await mkdir(path.join(directory, 'meals'), {recursive: true, mode: 0o700});
          const row = {
            id: meal.id, eventType: 'Meal', source: 'quick_action_carb_record',
            food: meal.food, carbsG: meal.carbsG,
            ...(meal.absorptionType ? {absorptionType: meal.absorptionType} : {}),
            ...(Number(meal.fatG) > 0 ? {fatG: Number(meal.fatG)} : {}),
            ...(Number(meal.proteinG) > 0 ? {proteinG: Number(meal.proteinG)} : {}),
            eatenAt: meal.eatenAt,
          };
          await appendFile(mealFile, JSON.stringify(row) + '\n', {mode: 0o600});
        },
      });
      if (result.actions?.some(a => a.tool?.startsWith('aaps_') && a.status !== 'failed' && a.status !== 'rejected')) {
        deviceReads.delete(id);
      }
      return result;
    },
    async getPredictionModel(id) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const [model, overview, telemetry] = await Promise.all([
        readPredictionModel(predictionDir, workspace.id),
        deviceOverview(id).catch(() => null),
        summarizeForecastTelemetry(predictionDir, workspace.id, {days: 7}).catch(() => null),
      ]);
      const trend = overview?.trend ?? {};
      const fit = fitPredictionParams({
        points: trend.points ?? [],
        insulin: trend.insulin ?? [],
        basal: trend.basal ?? [],
        carbs: trend.carbs ?? [],
        profile: overview?.profile ?? null,
        deviceProfile: workspace.deviceProfile ?? null,
        currentParams: model,
      });
      return {
        model,
        fit,
        telemetry,
        wakeChain: {stats: null, recent: []},
      };
    },
    async simulateAction(id, input = {}) {
      return runSimulateAction(id, input);
    },
    async updatePredictionModel(id, patch, actor) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const saved = await savePredictionModel(predictionDir, workspace.id, patch, {
        by: actor?.displayName || actor?.username || '用户',
        reason: patch?.note || patch?.reason || '手动校准预测曲线系数',
        maeBefore: patch?.maeBefore,
        maeAfter: patch?.maeAfter,
      });
      deviceReads.delete(id);
      const coordinationDir = process.env.SWEET_COORDINATION_DIR || path.join(directory, 'coordination');
      await postWorkspaceNote(coordinationDir, workspace.id, {
        kind: 'patient_fact',
        text: `预测曲线系数已更新：ISF ${saved.isfMultiplier}×、CR ${saved.crMultiplier}×、基础率漂移 ${saved.basalDriftMmolPerHour >= 0 ? '+' : ''}${saved.basalDriftMmolPerHour}/h、碳水吸收 ${saved.carbAbsorptionMinutes}分。`,
        ttlMinutes: 720,
        agentId: 'predict-review',
        agentName: '曲线复盘',
      }).catch(() => {});
      return {model: saved};
    },
    async fitPredictionModel(id) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const {readWorkspaceDeviceOverview} = await import(pathToFileURL(path.join(runtime, 'src/workspace-device-overview.mjs')));
      const [model, overview] = await Promise.all([
        readPredictionModel(predictionDir, workspace.id),
        readWorkspaceDeviceOverview(workspace, {historyHours: 168, treatmentHours: 168}).catch(() => deviceOverview(id, {fresh: true})),
      ]);
      const trend = overview?.trend ?? {};
      const fit = fitPredictionParams({
        points: trend.points ?? [],
        insulin: trend.insulin ?? [],
        basal: trend.basal ?? [],
        carbs: trend.carbs ?? [],
        profile: overview?.profile ?? null,
        deviceProfile: workspace.deviceProfile ?? null,
        currentParams: model,
        causal: true,
      });
      return {model, fit};
    },
    async getPredictSession(id) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const writeMode = workspace.relay ? managedDeviceWriteMode(workspace.relay) : null;
      const [session, model] = await Promise.all([
        readPredictSession(predictionDir, workspace.id),
        readPredictionModel(predictionDir, workspace.id),
      ]);
      return {
        ...session,
        model,
        deviceProfileControl: {
          hasRelay: Boolean(workspace.relay?.baseUrl && workspace.relay?.deviceId && workspace.relay?.aiKey),
          writable: Boolean(writeMode && workspace.relay?.baseUrl && workspace.relay?.aiKey),
          writeMode,
          deviceId: workspace.relay?.deviceId ?? null,
        },
      };
    },
    async sendPredictSession(id, input, actor) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const coordinationDir = process.env.SWEET_COORDINATION_DIR || path.join(directory, 'coordination');
      const goalCfg = await readOptional(path.join(root, 'private', 'goal.json'));
      const overview = await deviceOverview(id);
      const writeMode = workspace.relay ? managedDeviceWriteMode(workspace.relay) : null;
      const canUpdateDeviceProfile = Boolean(writeMode && workspace.relay?.baseUrl && workspace.relay?.aiKey);
      const res = await runPredictReviewTurn({
        workspace,
        overview,
        modelDir: predictionDir,
        coordinationDir,
        canUpdateDeviceProfile,
        message: input?.message ?? input?.text ?? '',
        actor,
        baseUrl: (process.env.SWEET_QUICK_ACTION_BASE_URL || goalCfg?.model?.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
        apiKey: process.env.SWEET_QUICK_ACTION_API_KEY || goalCfg?.model?.apiKey || '',
        model: process.env.SWEET_QUICK_ACTION_MODEL || 'deepseek-v4.1-flash-1017',
      });
      if (res.updatedModel) deviceReads.delete(id);
      return {
        ...res,
        deviceProfileControl: {
          hasRelay: Boolean(workspace.relay?.baseUrl && workspace.relay?.deviceId && workspace.relay?.aiKey),
          writable: canUpdateDeviceProfile,
          writeMode,
          deviceId: workspace.relay?.deviceId ?? null,
        },
      };
    },
    async applyPredictProfileProposal(id, body, actor) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const coordinationDir = process.env.SWEET_COORDINATION_DIR || path.join(directory, 'coordination');
      const writeMode = workspace.relay ? managedDeviceWriteMode(workspace.relay) : null;
      const res = await applyPredictProfileProposal({
        workspace,
        writeMode,
        modelDir: predictionDir,
        coordinationDir,
        proposalId: body?.proposalId,
        actor,
      });
      deviceReads.delete(id);
      return res;
    },
    async checkPredictProfileStatus(id, body, actor) {
      const workspace = await getWorkspace(id, {includeProfile: true});
      const predictionDir = path.join(directory, 'prediction-models');
      const coordinationDir = process.env.SWEET_COORDINATION_DIR || path.join(directory, 'coordination');
      const res = await checkPredictProfileProposalStatus({
        workspace,
        modelDir: predictionDir,
        coordinationDir,
        proposalId: body?.proposalId,
        actor,
      });
      if (res.status === 'succeeded' || res.updatedModel) deviceReads.delete(id);
      return res;
    },
    async dismissPredictProfileProposal(id, body) {
      const workspace = await getWorkspace(id);
      const predictionDir = path.join(directory, 'prediction-models');
      return dismissPredictProfileProposal({
        workspace,
        modelDir: predictionDir,
        proposalId: body?.proposalId,
      });
    },
    async clearPredictSession(id) {
      const workspace = await getWorkspace(id);
      const predictionDir = path.join(directory, 'prediction-models');
      return clearPredictSession(predictionDir, workspace.id);
    },
    async listWorkspaceEvents(id) {
      await getWorkspace(id);
      return {events: await customEvents.list(id, {sinceMs: Date.now() - 72 * 3_600_000})};
    },
    async addWorkspaceEvent(id, input) {
      await getWorkspace(id);
      const created = await customEvents.add(id, input);
      deviceReads.delete(id);
      return {event: created};
    },
    async deleteWorkspaceEvent(id, eventId) {
      await getWorkspace(id);
      const removed = await customEvents.remove(id, eventId);
      deviceReads.delete(id);
      return removed;
    },
    async listTherapySkills(id) {
      await getWorkspace(id);
      return {skills: await therapySkills.list(id)};
    },
    async saveTherapySkill(id, input, actor = '用户') {
      await getWorkspace(id);
      const skill = await therapySkills.save(id, input, {actor, source: 'console'});
      return {skill, skills: await therapySkills.list(id)};
    },
    async toggleTherapySkill(id, skillId, enabled, actor = '用户') {
      await getWorkspace(id);
      const skill = await therapySkills.toggle(id, skillId, enabled, {actor});
      return {skill, skills: await therapySkills.list(id)};
    },
    async deleteTherapySkill(id, skillId) {
      await getWorkspace(id);
      const removed = await therapySkills.remove(id, skillId);
      return {...removed, skills: await therapySkills.list(id)};
    },
    async confirmWorkspaceEvent(id, eventId) {
      await getWorkspace(id);
      const confirmed = await customEvents.confirm(id, eventId);
      deviceReads.delete(id);
      return {event: confirmed};
    },
    home, describe, deviceOverview, workspaceManual, getSafetyLimits, updateSafetyLimits,
    advanceClock(id,input){return input?.interactive===true?runClock(id,input):advancePart(id,input)},
    diagnose(id, body) {
      if (!id || body && Object.keys(body).length) return diagnose(id, body);
      if (!diagnoses.has(id)) diagnoses.set(id, diagnose(id, body).finally(() => diagnoses.delete(id)));
      return diagnoses.get(id);
    },
    async workspaces() { return (await listWorkspaces()).map(publicWorkspace); },
    async workspace(id) { return publicWorkspace(await getWorkspace(id)); },
    renameWorkspace(id, body) {
      return exclusive(() => saveWorkspace(id, {name: validateName(body?.name, '工作区名称')}));
    },
    updateWorkspace(id, body) { return exclusive(() => saveWorkspace(id, body)); },
    deleteWorkspace(id) {
      return exclusive(async () => {
        await getWorkspace(id);
        if ((await listAgents()).some(agent => agent.workspaceId === id)) throw conflict('请先删除此工作区内的 Agent');
        if (configuredWorkspaces.has(id)) await atomicWrite(workspaceFile(id), JSON.stringify({deleted: true}));
        else await unlink(workspaceFile(id));
        deviceReads.delete(id);
        return {id, deleted: true};
      });
    },
    setPermissions(id, body) {
      return exclusive(async () => {
        const agent = await describe(id);
        if (!agent.permissionsEditable) throw Object.assign(Error('此 Agent 尚未连接设备'), {status: 409});
        const file = path.join(home(id), 'glucose.json');
        const config = await read(file);
        const workspace = await getWorkspace(agent.workspaceId);
        const {available, granted, writeMode, legacyCarbMode} = permissions(config, workspace);
        const selected = validateTools(body?.deviceTools, available);
        const currentAutoCgmWake = Boolean(config.nightscout && config.autoCgmWake === true);
        const currentDailyReview = Boolean(config.dailyReview);
        const nextAutoCgmWake = body?.autoCgmWake === undefined ? currentAutoCgmWake : body.autoCgmWake;
        const interval = body.monitorIntervalMinutes === undefined ? agent.monitorIntervalMinutes : validateMonitorInterval(body.monitorIntervalMinutes);
        const nextDailyReview = body?.dailyReview === undefined ? currentDailyReview : body.dailyReview;
        if (typeof nextAutoCgmWake !== 'boolean' || typeof nextDailyReview !== 'boolean') {
          throw Object.assign(Error('共享唤醒选项格式无效'), {status: 400});
        }
        if (nextAutoCgmWake && !config.nightscout?.url) {
          throw Object.assign(Error('请先在工作区配置 Nightscout，再开启 CGM 自动唤醒'), {status: 400});
        }
        const toolsUnchanged = selected.length === granted.length && selected.every(tool => granted.includes(tool));
        if (toolsUnchanged && nextAutoCgmWake === currentAutoCgmWake && nextDailyReview === currentDailyReview &&
            interval === agent.monitorIntervalMinutes) return agent;
        if (Object.hasOwn(body, 'expectedDeviceTools')) {
          const previous = validateTools(body.expectedDeviceTools, available);
          if (previous.length !== granted.length || previous.some(tool => !granted.includes(tool))) {
            throw Object.assign(Error('权限已在其他页面修改，请重新打开权限面板'), {status: 409});
          }
        }
        const keepRecordOnly = legacyCarbMode === 'record-only' && selected.includes(carbTool);
        if (keepRecordOnly && selected.length > 1) {
          throw Object.assign(Error('仅记录模式只能授权记录碳水；启用其他操作前请取消该项'), {status: 400});
        }
        const mode = keepRecordOnly ? 'record-only' : selected.length ? writeMode :
          config.relay.mode === 'virtual-write' ? 'virtual-write' : 'read';
        const next = toolsUnchanged ? {...config} : {...config, relay: {...config.relay, mode}, deviceTools: keepRecordOnly ? [] : selected};
        next.monitorIntervalMinutes = interval;
        if (nextAutoCgmWake) next.autoCgmWake = true;
        else delete next.autoCgmWake;
        if (nextDailyReview) {
          next.dailyReview = config.dailyReview ?? workspace.monitoring?.dailyReview ?? '21:00';
          next.timeZone ??= workspace.monitoring?.timeZone ?? 'Asia/Shanghai';
        } else {
          delete next.dailyReview;
        }
        if (legacyCarbMode) next.legacyCarbMode = legacyCarbMode;
        if (mode !== 'read' && next.shadowActions) next.shadowActions = false;
        validateGoalConfig(next);
        await replacePermissions(id, agent, file, next);
        return describe(id);
      });
    },
    renameAgent(id, body) {
      return exclusive(async () => {
        await describe(id);
        await updateName('agents', id, body?.name);
        return describe(id);
      });
    },
    async writeHistory(workspaceId, before, actor) {
      return historyFor(await getWorkspace(workspaceId), before, undefined, actor);
    },
    list: listAgents,
    connect(body) {
      return exclusive(async () => {
        const name = validateName(body?.name, '工作区名称');
        const deviceProfile = editDeviceProfile({}, body?.deviceProfile === undefined ? {} : body.deviceProfile);
        const hasRelayInput = Boolean(body?.relay && (body.relay.baseUrl || body.relay.deviceId || body.relay.aiKey));
        const relay = hasRelayInput ? parseConnection(body.relay) : null;
        const existing = await listWorkspaces();
        if (relay && existing.some(row => sameDevice(row.relay, relay))) {
          throw Object.assign(Error('该设备已有 Workspace，请从侧栏进入'), {status: 409});
        }
        if (existing.length >= 32) throw Object.assign(Error('已达到 32 个 Workspace 的管理上限'), {status: 409});
        const ns = body?.nightscout !== undefined ? parseNightscout(body.nightscout) : null;
        if (!relay && !ns) {
          throw badWorkspace('请至少连接 AAPS 中转站或 Nightscout 数据源');
        }
        if (relay) await probeRelay(relay);
        let monitoring;
        const glucose = body?.glucoseRange ? parseGlucoseRange(body.glucoseRange) : {unit: 'mg/dL', min: 72, max: 144};
        if (ns) {
          await probeNightscout(ns);
          monitoring = {scanSeconds: 15, timeZone: 'Asia/Shanghai', glucose, nightscout: ns};
        } else if (body?.glucoseRange) {
          monitoring = {scanSeconds: 15, timeZone: 'Asia/Shanghai', glucose};
        }
        const ownerId = typeof body?.ownerId === 'string' && body.ownerId.trim() ? body.ownerId.trim() : null;
        const id = randomBytes(16).toString('hex');
        await atomicWrite(workspaceFile(id), JSON.stringify({
          version: 2, name, ownerId, deviceProfile,
          ...(relay ? {relay} : {relay: null}),
          ...(monitoring ? {monitoring} : {}),
        }));

        // Optional: apply initial safety limits to relay right away
        if (relay && body?.safetyLimits && typeof body.safetyLimits === 'object' && Object.keys(body.safetyLimits).length) {
          await updateSafetyLimits(id, body.safetyLimits).catch(() => {});
        }
        // Optional: save initial alarm policy right away
        if (body?.alarmPolicy && typeof body.alarmPolicy === 'object') {
          const alarmsDir = process.env.SWEET_ALARMS_DIR || path.join(directory, 'alarms');
          await writeAlarmPolicy(alarmsDir, id, body.alarmPolicy).catch(() => {});
        }

        const ws = publicWorkspace({id, name, ownerId, deviceProfile, relay, monitoring});

        // Optional: auto-create and start the user's first default agent in the same atomic setup flow!
        let defaultAgent = null;
        if (body?.defaultAgent?.enabled) {
          const mode = body.defaultAgent.permissionMode || 'auto';
          const supported = ws.writeTools ?? [];
          const tools = mode === 'readonly' ? []
            : mode === 'safe' ? supported.filter(t => t === 'aaps_record_carbs' || t === 'aaps_temp_target')
            : mode === 'turbo' ? supported
            : supported.filter(t => t !== 'aaps_update_safety_limits' && t !== 'aaps_update_profile');
          defaultAgent = await createAgentUnlocked({
            workspaceId: id,
            name: body.defaultAgent.name || '日常监控',
            deviceTools: tools,
            monitorIntervalMinutes: body.defaultAgent.monitorIntervalMinutes ?? 30,
            autoCgmWake: Boolean(ns && body.defaultAgent.autoCgmWake !== false),
            dailyReview: Boolean(body.defaultAgent.dailyReview),
          });
        }
        return {...ws, ...(defaultAgent ? {defaultAgent} : {})};
      });
    },
    create(body) {
      return exclusive(() => createAgentUnlocked(body));
    },
    control(id, action) {
      return exclusive(async () => {
        const agent = await describe(id);
        if (action === 'start' && !agent.enabled) await applyWorkspaceCredential(agent);
        if (fixed.has(id)) {
          if (action === 'start') {
            await unlink(lifecycleFile(id)).catch(error => { if (error.code !== 'ENOENT') throw error; });
            return describe(id);
          }
          await atomicWrite(lifecycleFile(id), JSON.stringify({action}));
          for (let i = 0; i < 48 && await socketReady(id); i++) await delay(250);
          if (await socketReady(id)) {
            await atomicWrite(lifecycleFile(id), JSON.stringify({action: 'stop'}));
            throw Object.assign(Error('Agent 尚未停止，请稍后重试删除'), {status: 409});
          }
          if (action !== 'delete') return describe(id);
          const archive = path.join(archiveDirectory, id + '-' + Date.now());
          await mkdir(archive, {recursive: true, mode: 0o700});
          await atomicWrite(path.join(archive, 'agent.json'), JSON.stringify({name: agent.name, agentId: id, workspaceId: agent.workspaceId}));
          for (const file of ['sessions', 'glucose', 'profiles', 'storages', '.credentials.yaml']) {
            await rename(path.join(home(id), file), path.join(archive, file)).catch(error => {
              if (error.code !== 'ENOENT') throw error;
            });
          }
          return {id, deleted: true};
        }
        if (action === 'delete') {
          await mkdir(archiveDirectory, {recursive: true, mode: 0o700});
          await units.control(id, 'stop');
          await atomicWrite(path.join(home(id), 'agent.json'), JSON.stringify({name: agent.name, agentId: id, workspaceId: agent.workspaceId}));
          units.forget(id);
          await rename(home(id), path.join(archiveDirectory, id));
          return {id, deleted: true};
        }
        await units.control(id, action);
        return describe(id);
      });
    },
    refresh(id) {
      return exclusive(async () => {
        const agent = await describe(id);
        deviceReads.delete(agent.workspaceId);
        if (!agent.enabled) {
          await applyWorkspaceCredential(agent);
          return {refreshed: true, restarted: false, agent: await describe(id)};
        }
        if (!fixed.has(id)) {
          await units.stop(id);
          try { await applyWorkspaceCredential(agent); }
          finally { units.launch(id); }
          return {refreshed: true, restarted: true, agent: await describe(id)};
        }
        if (agent.ready) {
          await atomicWrite(lifecycleFile(id), JSON.stringify({action: 'reload-permissions'}));
          try { await waitForStop(id); }
          finally { await unlink(lifecycleFile(id)).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
        }
        return {refreshed: true, restarted: true, agent: await describe(id)};
      });
    },
    clearSession(id) {
      return exclusive(async () => {
        const agent = await describe(id);
        deviceReads.delete(agent.workspaceId);
        const dir = home(id);
        const configPath = path.join(dir, 'glucose.json');
        const wakePath = path.join(dir, 'glucose', 'wake.json');
        const archiveListPath = path.join(dir, 'glucose', 'archived-sessions.json');
        const newSessionId = 'session-' + randomBytes(16).toString('hex');
        const resetFiles = async () => {
          const cfg = await read(configPath);
          const wake = await readOptional(wakePath);
          const previousId = wake?.sessionId ?? cfg.sessionId ?? null;
          if (previousId) {
            const history = (await readOptional(archiveListPath)) ?? [];
            history.push({sessionId: previousId, archivedAt: new Date().toISOString()});
            await mkdir(path.join(dir, 'glucose'), {recursive: true, mode: 0o700});
            await atomicWrite(archiveListPath, JSON.stringify(history.slice(-50), null, 2));
          }
          const nextCfg = {...cfg, sessionId: newSessionId};
          await atomicWrite(configPath, JSON.stringify(nextCfg));
          const nextWake = {
            sessionId: newSessionId,
            ...(wake?.binding ? {binding: wake.binding} : {}),
            ...(wake?.simulation ? {simulation: wake.simulation} : {}),
          };
          await mkdir(path.join(dir, 'glucose'), {recursive: true, mode: 0o700});
          await atomicWrite(wakePath, JSON.stringify(nextWake));
          return previousId;
        };
        let previousSessionId = null;
        if (!agent.enabled) {
          previousSessionId = await resetFiles();
          return {cleared: true, previousSessionId, sessionId: newSessionId, restarted: false};
        }
        if (!fixed.has(id)) {
          await units.stop(id);
          try { previousSessionId = await resetFiles(); }
          finally { units.launch(id); }
          return {cleared: true, previousSessionId, sessionId: newSessionId, restarted: true};
        }
        if (agent.ready) {
          await atomicWrite(lifecycleFile(id), JSON.stringify({action: 'reload-permissions'}));
          try {
            await waitForStop(id);
            previousSessionId = await resetFiles();
          } finally {
            await unlink(lifecycleFile(id)).catch(e => { if (e.code !== 'ENOENT') throw e; });
          }
        } else {
          previousSessionId = await resetFiles();
        }
        return {cleared: true, previousSessionId, sessionId: newSessionId, restarted: true};
      });
    },
    start: () => units.startEnabled(),
    close: () => units.close(),
  };
}

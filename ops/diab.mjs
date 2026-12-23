import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {setGlobalProxyFromEnv} from 'node:http';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {getCACertificates, setDefaultCACertificates} from 'node:tls';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ops = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(ops);
const localConfig = path.join(ops, 'diab.toml');
const configPath = process.env.DIAB_CONFIG ??
  (existsSync(localConfig) ? localConfig : path.join(ops, 'diab.default.toml'));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const help = () => console.log([
  'diab              按 defaultProfile 启动',
  'diab live-read    连接配置为只读的正式实例',
  'diab live-record  正式监测与台架碳水写入',
  'diab bench-write  台架 AAPS 写入及回执测试',
  'diab bench-status CMD_ID  查询台架写入回执',
  'diab sim-read     从 Sim 中转站读取虚拟泵',
  'diab sim-write    向 Sim 虚拟泵写入并核对回执',
  'diab sim-status CMD_ID  查询 Sim 命令回执',
  'diab sim          跑原生 DSH 事件仿真并生成回放',
  'diab live         启动或复用正式实例',
  'diab live resume  续聊正式会话',
  'diab live list    列出正式会话',
  'diab shadow       查看最近的本地影子决策',
  '配置文件  ' + configPath,
].join('\n'));

function run(command, args, options) {
  const result = spawnSync(command, args, {stdio: 'inherit', ...options});
  if (result.error) throw result.error;
  return result;
}

function readConfig(file) {
  if (path.extname(file) === '.json') return json(file);
  const parsed = run('python3', ['-c', `
import json, sys, tomllib
try:
    with open(sys.argv[1], 'rb') as source:
        print(json.dumps(tomllib.load(source)))
except (OSError, ValueError, TypeError) as error:
    sys.exit(str(error))
`, file], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  if (parsed.status !== 0) throw Error(file + ' · ' + parsed.stderr.trim());
  return JSON.parse(parsed.stdout);
}

function inspect(container) {
  if (typeof container !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
    throw Error('live.container 需要有效的 Docker 容器名');
  }
  const result = run('docker', ['inspect', '-f', '{"running":{{.State.Running}},"mounts":{{json .Mounts}}}', container],
    {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']});
  if (result.status !== 0) throw Error('找不到正式 DSH 容器');
  return JSON.parse(result.stdout);
}

function mount(container, destination) {
  const source = container.mounts.find(entry => entry.Destination === destination)?.Source;
  if (!source) throw Error('正式容器缺少 ' + destination + ' 挂载');
  return source;
}

function showShadow(container) {
  const journal = path.join(mount(container, '/state'), 'glucose', 'shadow-actions');
  const records = existsSync(journal) ? readdirSync(journal)
    .filter(name => /^session-[a-f0-9]{32}-\d{12}\.json$/.test(name)).sort().slice(-20) : [];
  if (!records.length) console.log('还没有影子决策，下一轮复查结束后可查看。');
  for (const name of records) console.log(JSON.stringify(json(path.join(journal, name))));
}

async function benchWrite(container, existingOperationId) {
  const state = mount(container, '/state');
  const {relay: config} = json(path.join(state, 'glucose.json'));
  if (!config || new URL(config.baseUrl).protocol !== 'https:') {
    throw Error('台架需要 HTTPS AAPS 中转配置');
  }
  const network = path.join(state, 'network.json');
  if (existsSync(network)) setGlobalProxyFromEnv({...process.env, ...json(network)});
  const ca = container.mounts.find(entry => entry.Destination === '/etc/ssl/certs/ca-certificates.crt');
  if (ca) {
    const certificates = readFileSync(ca.Source, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (certificates?.length) setDefaultCACertificates([...getCACertificates(), ...certificates]);
  }
  const shared = path.join(mount(container, '/service/harness'), 'dist', 'goal-shared.mjs');
  const {AapsRelayClient} = await import(pathToFileURL(shared));
  async function request(address, {params, headers, timeout}, body) {
    const url = new URL(address);
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value);
    const response = await fetch(url, {headers, redirect: 'error', signal: AbortSignal.timeout(timeout),
      ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)})});
    const result = {status: response.status, headers: Object.fromEntries(response.headers),
      data: await response.json().catch(() => null)};
    if (!response.ok) throw Object.assign(Error('AAPS HTTP ' + response.status), {response: result});
    return result;
  }
  const relay = new AapsRelayClient({...config, mode: 'write'}, {
    get: (url, options) => request(url, options),
    post: (url, body, options) => request(url, options, body),
  });
  const report = (receipt, operationId = receipt.operationId) => console.log(JSON.stringify({
    status: receipt.data?.source === 'relay_audit_receipt' ? receipt.status :
      receipt.diagnostics?.stage === 'query' ? 'unverified' : receipt.status,
    operationId, code: receipt.diagnostics?.code ?? receipt.errorCode,
    httpStatus: receipt.diagnostics?.httpStatus,
  }));
  if (existingOperationId) {
    const receipt = await relay.readOperationStatus(existingOperationId);
    report(receipt, existingOperationId);
    return receipt.data?.source === 'relay_audit_receipt' && receipt.status === 'succeeded' ? 0 : 1;
  }
  await relay.invoke({name: 'aaps_read_pump_status'});
  const {protocolVersion} = await relay.prepareSubmission();
  const id = randomUUID();
  const call = {id, name: 'aaps_record_carbs', arguments: {carbsG: 1, reason: 'DSH 台架写入验证',
    expectedDeviceId: config.deviceId, clientRequestId: id, recoveryProtocolVersion: protocolVersion}};
  const submittedAt = new Date().toISOString();
  console.log('台架请求 ' + id);
  let receipt = await relay.invoke(call);
  if (!receipt.operationId && protocolVersion === 2 && receipt.errorCode !== 'not_submitted') {
    receipt = await relay.recoverSubmission(id, call);
  }
  const operationId = receipt.operationId;
  report(receipt);
  if (!operationId) return 1;
  for (let attempt = 0; attempt < 10; attempt++) {
    receipt = await relay.readOperationStatus(operationId, submittedAt);
    if (receipt.data?.source === 'relay_audit_receipt' && ['succeeded', 'failed'].includes(receipt.status)) {
      report(receipt, operationId);
      return receipt.status === 'succeeded' ? 0 : 1;
    }
    if (attempt < 9) await sleep(3000);
  }
  report(receipt, operationId);
  return 1;
}

async function live(config, action, container, device) {
  const name = config.live.container;
  const state = mount(container, '/state');
  if (existsSync(path.join(state, 'agent-lifecycle.json'))) {
    throw Error('此 Agent 已从运行中移除，请在工作台管理其状态');
  }
  if ((json(path.join(state, 'glucose.json')).relay?.mode ?? 'read') !== device) {
    throw Error('正式实例的设备模式与所选配置不一致');
  }
  if (!container.running && run('docker', ['start', name]).status !== 0) {
    throw Error('正式 DSH 启动失败');
  }
  const socket = path.join(state, 'workspace.sock');
  for (let attempt = 0; attempt < 30; attempt++) {
    const snapshot = run('curl', ['-fsS', '--max-time', '1', '--unix-socket', socket,
      'http://localhost/snapshot'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
    if (snapshot.status === 0) {
      const {sessionId} = JSON.parse(snapshot.stdout);
      if (!sessionId) throw Error('正式实例未返回会话 ID');
      if (action) return run(path.join(ops, 'native-session'), [action],
        {env: {...process.env, DIAB_LIVE_CONTAINER: name}}).status ?? 1;
      console.log('正式会话 ' + sessionId + ' · ' + (device === 'record-only' ? '台架碳水写入' : '只读'));
      return 0;
    }
    await sleep(500);
  }
  throw Error('正式 DSH 会话未在等待时间内就绪');
}

function simulate(config, container, device) {
  const {workspace, reportDirectory} = config.simulation;
  const worktree = path.resolve(root, workspace);
  const source = mount(container, '/service/harness');
  const outputRoot = path.resolve(worktree, reportDirectory);
  mkdirSync(outputRoot, {recursive: true, mode: 0o700});
  const output = mkdtempSync(path.join(outputRoot, 'diab.'));
  console.log('原生 DSH 事件仿真 · ' + device + ' · ' + output);
  const test = run(process.execPath, ['--test', 'harness/tests/dsh-native-recovery.test.mjs'], {
    cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env,
      GOAL_SIMULATION_OUTPUT: output, DSH_SIMULATION_HARNESS: source,
      DSH_SIM_DEVICE_PERMISSION: device, DSH_EVENT_MODEL_CONFIG: '',
    },
  });
  writeFileSync(path.join(output, 'test.log'), test.stdout + test.stderr);
  process.stdout.write(test.stdout);
  process.stderr.write(test.stderr);
  if (test.status !== 0) return test.status ?? 1;
  const records = readdirSync(output).filter(name => name.startsWith('dsh-native-events-'))
    .map(name => path.join(output, name, 'report.json'));
  if (records.length !== 1) throw Error('仿真没有产生一份完整回放');
  return run(process.execPath, ['harness/scripts/export-goal-replay.mjs', path.join(output, 'replay.html'), ...records],
    {cwd: worktree}).status ?? 1;
}

function checkSimRelay(config, {write = false, operationId} = {}) {
  const relay = json(path.resolve(root, config.simulation.relayConfig));
  const script = readFileSync(path.join(ops, 'sim-relay-check.mjs'), 'utf8');
  return run('docker', ['exec', '-i', config.simulation.container ?? config.live.container,
    'node', '--input-type=module', '-e', script], {
    input: JSON.stringify({relay, write, operationId}),
    stdio: ['pipe', 'inherit', 'inherit'],
  }).status ?? 1;
}

async function main() {
  const args = process.argv.slice(2);
  if (['help', '--help', '-h'].includes(args[0])) return help();
  const config = readConfig(configPath);
  if (args.length === 2 && args[0] === 'sim-status' && /^cmd_[a-zA-Z0-9_-]{1,100}$/.test(args[1])) {
    if (!config.simulation?.relayConfig) throw Error('缺少 simulation.relayConfig');
    return checkSimRelay(config, {operationId: args[1]});
  }
  if (args.length === 1 && args[0] === 'shadow') return showShadow(inspect(config.live?.container));
  if (args.length === 1 && args[0] === 'bench-write') return benchWrite(inspect(config.live?.container));
  if (args.length === 2 && args[0] === 'bench-status' && /^cmd_[a-zA-Z0-9_-]{1,100}$/.test(args[1])) {
    return benchWrite(inspect(config.live?.container), args[1]);
  }
  const [selection = config.defaultProfile ?? config.mode, action, ...rest] = args;
  const profiles = config.profiles ?? {};
  const profile = Object.hasOwn(profiles, selection) ? profiles[selection] : null;
  const mode = profile?.mode ?? selection;
  if (!['live', 'sim'].includes(mode) || rest.length || (action && !(mode === 'live' && ['resume', 'list'].includes(action)))) {
    help();
    return 2;
  }
  const defaultPermission = config.permissions?.device;
  const livePermission = config.live?.permissions?.device ?? defaultPermission;
  const simPermission = config.simulation?.permissions?.device ?? defaultPermission;
  const device = profile ? profile.device : (mode === 'live' ? livePermission : simPermission);
  const livePermissions = ['read', 'record-only'];
  if (!livePermissions.includes(livePermission) || (mode === 'live' && !livePermissions.includes(device))) {
    throw Error('正式实例的设备权限可设为 read 或 record-only');
  }
  const simulationPermissions = ['read', 'virtual-write'];
  if (!simulationPermissions.includes(simPermission) || (mode === 'sim' && !simulationPermissions.includes(device))) {
    throw Error('仿真实例的 permissions.device 可设为 read 或 virtual-write');
  }
  const container = inspect(config.live?.container);
  if (['sim-read', 'sim-write'].includes(selection) && mode === 'sim' && config.simulation.relayConfig) {
    return checkSimRelay(config, {write: device === 'virtual-write'});
  }
  return mode === 'live' ? live(config, action, container, device) : simulate(config, container, device);
}

process.umask(0o077);
try {process.exitCode = await main() ?? 0;}
catch (error) {
  console.error('diab: ' + error.message + (error.cause?.code ? ' (' + error.cause.code + ')' : ''));
  process.exitCode = 1;
}

import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {setGlobalProxyFromEnv} from 'node:http';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {openGoalData} from '/service/harness/src/dsh-goal-data.mjs';
import {validateGoalConfig} from '/service/harness/src/dsh-goal-config.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const {relay, write, operationId} = JSON.parse(input);
if (!relay.deviceId?.startsWith('virtual-simulation-')) {
  throw Error('Sim 配置需要虚拟设备 ID');
}
const networkFile = path.join(process.env.DSH_HOME, 'network.json');
const network = await readFile(networkFile, 'utf8').then(JSON.parse).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return {};
});
setGlobalProxyFromEnv({...process.env, ...network});

const directory = await mkdtemp('/tmp/diab-sim-relay-');
const signal = new AbortController().signal;
const sessionId = 'session-' + randomUUID();
const execution = {callId: randomUUID(), agent: {id: sessionId}, signal};
const config = validateGoalConfig({relay: {...relay, mode: write ? 'virtual-write' : 'read'}});
const data = openGoalData(config, directory, sessionId, signal);

async function checkReceipt(id, attempts) {
  let receipt;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(3000);
    receipt = await data.operation(id);
    if (receipt?.data?.source === 'relay_audit_receipt' &&
        ['succeeded', 'failed'].includes(receipt.status)) {
      console.log(JSON.stringify({operationId: id, execution: receipt.status}));
      return receipt.status === 'succeeded' ? 0 : 1;
    }
  }
  console.log(JSON.stringify({operationId: id, execution: 'unverified', code: receipt?.diagnostics?.code}));
  return 1;
}

async function check() {
  if (operationId) return checkReceipt(operationId, 1);
  const result = await data.tools.get('aaps_read_pump_status').execute({}, execution);
  if (result.status !== 'succeeded' || result.data?.device_id !== relay.deviceId) {
    throw Error('无法验证 Sim 设备状态');
  }
  console.log(JSON.stringify({deviceId: relay.deviceId, read: result.status, offline: result.data.offline}));
  if (!write) return 0;

  const submission = await data.submitDeviceAction('aaps_record_carbs',
    {carbsG: 1, reason: 'DSH Sim 中转集成测试'}, execution);
  console.log(JSON.stringify(submission));
  if (!submission.operationId) return 1;
  return checkReceipt(submission.operationId, 20);
}

try {
  process.exitCode = await check();
} finally {
  await data.close();
  await rm(directory, {recursive: true, force: true});
}

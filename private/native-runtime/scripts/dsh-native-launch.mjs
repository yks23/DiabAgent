import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';

const home = process.env.DSH_HOME;
if (!home) throw Error('Set DSH_HOME to the runtime state directory');
while (existsSync(path.join(home, 'agent-lifecycle.json'))) await delay(1000);

const {values} = parseArgs({options: {
  host: {type: 'string', default: process.env.DSH_BIND ?? '127.0.0.1'},
  port: {type: 'string', default: '18450'},
  patch: {type: 'string', multiple: true, default: []},
}});
const model = JSON.parse(readFileSync(path.join(home, 'model.json'), 'utf8'));
const modelCatalog = [{id: model.model, input: ['text', 'image'], contextWindow: model.contextWindow,
  maxTokens: model.maxTokens, ...model.models?.find(item => item.id === model.model)},
  ...(model.models ?? []).filter(item => item.id !== model.model)];
const networkFile = path.join(home, 'network.json');
const network = existsSync(networkFile) ? JSON.parse(readFileSync(networkFile, 'utf8')) : {};
const modelPatch = process.env.SWEET_DSH_MODEL_PATCH ?? 'profiles/dsh-native-model.cordis.yml';
const patches = ['profiles/dsh-native.cordis.yml', modelPatch, ...values.patch];
process.execve(process.execPath, [
  process.execPath, ...process.execArgv, 'node_modules/@deepseek-ai/dsh/lib/bin.js',
  '--profile', 'web', ...patches.flatMap(patch => ['--patch', patch]),
  '--host', values.host, '--port', values.port, '--no-open',
], {...process.env, ...network, SWEET_MODEL_BASE_URL: model.baseUrl, SWEET_MODEL_NAME: model.model,
  SWEET_MODEL_CATALOG: JSON.stringify(modelCatalog), SWEET_MODEL_API_KEY: model.apiKey, SWEET_MODEL_CONTEXT_WINDOW: String(model.contextWindow),
  SWEET_MODEL_MAX_TOKENS: String(model.maxTokens), NO_COLOR: '1'});

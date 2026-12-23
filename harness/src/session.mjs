import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export const HARNESS_VERSION = '0.1.7-rc.2';
const root = fileURLToPath(new URL('../', import.meta.url));

export function createSweetSession({model, skillRoot, home, runtimeModule, toolsConfig = {},resumeSessionId, goalSocket, goalWrite = true}) {
  const url = new URL(model.baseUrl);
  if (url.protocol !== 'https:' && !(['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol === 'http:')) {
    throw Error('Model endpoint must use HTTPS');
  }
  if (url.username || url.password || url.search || url.hash) throw Error('Invalid model endpoint');
  if (!model.apiKey?.trim() || !model.model?.trim()) throw Error('Model credentials and name are required');
  const contextWindow = model.contextWindow ?? 32768;
  const maxTokens = model.maxTokens ?? Math.min(8192, Math.floor(contextWindow / 4));
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 8192 || contextWindow > 2097152 ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1024 || maxTokens > Math.min(32768, Math.floor(contextWindow / 4))) {
    throw Error('Invalid model context/output budget');
  }
  return new DeepSeekHarness({
    profile: 'sdk-minimal', patches: [path.join(root, 'profiles/sweet.cordis.yml'),
      ...(goalSocket ? [path.join(root, 'profiles/sweet-goal.cordis.yml')] : [])],
    dshHome: home, processCwd: root, cwd: root,
    provider: 'sweet-gateway', model: model.model, maxTokens,
    initializeTimeoutMs: 60000, requestTimeoutMs: 180000,
    // Do not inherit unrelated model credentials from the developer's environment.
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      SWEET_MODEL_BASE_URL: url.href.replace(/\/$/, ''),
      SWEET_MODEL_NAME: model.model, SWEET_MODEL_API_KEY: model.apiKey,
      SWEET_MODEL_CONTEXT_WINDOW: String(contextWindow), SWEET_MODEL_MAX_TOKENS: String(maxTokens),
      SWEET_SKILL_ROOT: skillRoot,
      SWEET_RUNTIME_MODULE: runtimeModule,
      SWEET_RESUME_SESSION: resumeSessionId,
      SWEET_GOAL_SOCKET: goalSocket,
      SWEET_GOAL_WRITE: goalSocket && goalWrite ? '1' : '0',
      SWEET_RUNTIME_CONFIG: JSON.stringify({nightscout:toolsConfig.nightscout,relay:toolsConfig.relay}),
      NO_COLOR: '1',
      ...(process.env.SWEET_MODEL_CA_CERT?{NODE_EXTRA_CA_CERTS:process.env.SWEET_MODEL_CA_CERT}:{}),
    },
  });
}

import {open, readFile, lstat, unlink} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import path from 'node:path';
import {atomicWrite} from './goal-platform.mjs';
import {parseRelayIdentity} from './goal-instance-config.mjs';

export const allowlistFile = process.env.SWEET_GOAL_RELAY_ALLOWLIST ??
  fileURLToPath(new URL('../../private/relay-write-bindings.json', import.meta.url));
export const permitsBinding = (bindings, relay) => Boolean(relay && bindings.some(row =>
  row.baseUrl === relay.baseUrl && row.deviceId === relay.deviceId));

export async function readWriteBindings(file) {
  let info;
  try { info = await lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!info.isFile() || (info.mode & 0o077) || info.size > 128 * 1024) throw Error('Invalid write allowlist file');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  if (saved.version !== 1 || !Array.isArray(saved.bindings) || saved.bindings.length > 128) throw Error('Invalid write allowlist');
  const bindings = [];
  for (const row of saved.bindings) {
    const binding = parseRelayIdentity(row);
    if (row.baseUrl !== binding.baseUrl || row.deviceId !== binding.deviceId || !Number.isFinite(Date.parse(row.approvedAt)) ||
        permitsBinding(bindings, binding)) throw Error('Invalid or duplicate write binding');
    bindings.push({...binding, approvedAt: row.approvedAt});
  }
  return bindings;
}

export async function updateWriteBinding(file, action, candidate) {
  if (!['approve', 'revoke'].includes(action)) throw Error('Invalid allowlist action');
  const binding = parseRelayIdentity(candidate);
  const lockPath = file + '.lock';
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    const bindings = await readWriteBindings(file);
    if (action === 'approve' && !permitsBinding(bindings, binding)) {
      if (bindings.length === 128) throw Error('Write allowlist is full');
      bindings.push({...binding, approvedAt: new Date().toISOString()});
    } else if (action === 'revoke') {
      const index = bindings.findIndex(row => permitsBinding([row], binding));
      if (index < 0) throw Error('Binding not found');
      bindings.splice(index, 1);
    }
    await atomicWrite(file, JSON.stringify({version: 1, bindings}, null, 2) + '\n');
    return bindings;
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.umask(0o077);
  const [action, baseUrl, deviceId, attestation, ...rest] = process.argv.slice(2);
  try {
    if (action === 'list' && !baseUrl) {
      console.log(JSON.stringify(await readWriteBindings(allowlistFile), null, 2));
    } else if (!rest.length && (action === 'approve' && attestation === '--verified-record-only' || action === 'revoke' && !attestation)) {
      await updateWriteBinding(allowlistFile, action, {baseUrl, deviceId});
      console.log(action === 'approve' ? 'Write binding approved.' : 'Write binding revoked.');
    } else throw Error('Use list, approve URL DEVICE --verified-record-only, or revoke URL DEVICE');
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Another allowlist update is running; retry later.' : error.message);
    process.exitCode = 1;
  }
}

import {createHash} from 'node:crypto';
import {readFile, mkdir, open, rename, readdir} from 'node:fs/promises';
import path from 'node:path';

export async function atomicWrite(file, value) {
  const tmp = file + '.tmp';
  const handle = await open(tmp, 'w', 0o600);
  try { await handle.writeFile(value); await handle.sync(); }
  finally { await handle.close(); }
  await rename(tmp, file);
  const directory = await open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

let current;
export function bindGoalPlatform(bindings) {
  if (current) throw Error('Goal platform already active');
  current = bindings;
  return () => { if (current === bindings) current = undefined; };
}
const entry = (directory, key) => path.join(directory, createHash('sha256').update(key).digest('hex'));

// Standalone replacements for the two platform dependencies of the shared goal code.
export default {
  async getItem(key) {
    if (!current) throw Error('Goal platform is not active');
    try { return await readFile(entry(current.journal, key), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  },
  async setItem(key, value) {
    if (!current) throw Error('Goal platform is not active');
    const directory = current.journal;
    await mkdir(directory, {recursive: true, mode: 0o700});
    await atomicWrite(entry(directory, key) + '.key', key);
    await atomicWrite(entry(directory, key), value);
  },
  async getAllKeys() {
    if (!current) throw Error('Goal platform is not active');
    const directory = current.journal;
    try {
      const files = (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.key$/.test(name));
      return Promise.all(files.map(name => readFile(path.join(directory, name), 'utf8')));
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  },
};
export function goalNative() {
  if (!current) throw Error('Goal platform is not active');
  return {simulationRequest: current.request};
}

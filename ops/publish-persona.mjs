import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {atomicWrite} from '../harness/src/goal-platform.mjs';
import {validatePersonaEdit} from './code-edits.mjs';
const {parseDocument} = createRequire(new URL('../harness/package.json', import.meta.url))('yaml');
function prefix(source) {
  const doc = parseDocument(source);
  const scalar = doc.contents.items.find(p => p.get('id') === 'preset-standard')
    .getIn(['config','plugins'], true).items.find(p => p.get('id') === 'persona').getIn(['config','prefix'], true);
  if (doc.errors.length || typeof scalar.value !== 'string' || !scalar.range) throw Error('无法定位运行提示词');
  return scalar;
}
let pending = Promise.resolve();
export function publishPersona(file, before, after) {
  const task = pending.then(async () => {
    validatePersonaEdit(before, after);
    const current = await readFile(file, 'utf8');
    const active = prefix(current), base = prefix(before), next = prefix(after);
    if (active.value === next.value) return '提示词已生效';
    if (active.value !== base.value) return '当前提示词已有其他修改，此补丁尚未发布';
    const updated = current.slice(0, active.range[0]) + after.slice(...next.range.slice(0, 2)) + current.slice(active.range[1]);
    validatePersonaEdit(current, updated);
    await atomicWrite(file, updated);
    return '提示词已发布，下一轮使用新版本';
  });
  pending = task.catch(() => {});
  return task;
}

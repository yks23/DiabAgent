import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseDocument} from 'yaml';
import {Config, PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION} from '@deepseek-ai/dsh-persona';

export {Config};
export const name = 'live-persona';
export const inject = ['systemPrompt'];
const profile = new URL('../profiles/dsh-native.cordis.yml', import.meta.url);
let cachedSource, cached;
export function currentPersona() {
  const source = readFileSync(profile, 'utf8');
  if (source === cachedSource) return cached;
  const doc = parseDocument(source);
  const text = doc.contents?.items?.find(p => p.get('id') === 'preset-standard')
    ?.getIn(['config', 'plugins'], true)?.items?.find(p => p.get('id') === 'persona')?.getIn(['config', 'prefix']);
  if (doc.errors.length || typeof text !== 'string' || !text.trim()) throw Error('无法读取血糖助手提示词');
  cached = {text, version: createHash('sha256').update(text).digest('hex').slice(0, 12)};
  cachedSource = source;
  return cached;
}
export function apply(ctx, config) {
  ctx.effect(() => ctx.systemPrompt.section({name: PERSONA_PREFIX_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'), text: () => currentPersona().text,
    ...(config.complete && {complete: true})}));
  ctx.effect(() => ctx.systemPrompt.section({name: PERSONA_SUFFIX_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'), text: config.suffix ?? ''}));
  if (config.includeRuntimeContext === false) ctx.systemPrompt.suppressRuntimeContext();
}

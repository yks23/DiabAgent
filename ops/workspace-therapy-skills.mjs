import {createHash} from 'node:crypto';
import {mkdir, readFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from '../harness/src/goal-platform.mjs';

export const THERAPY_SKILL_CATEGORIES = Object.freeze(['meal', 'food', 'basal', 'dosing', 'exercise', 'night', 'special', 'other']);
const MAX_SKILLS_PER_WORKSPACE = 40;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export function normalizeTherapySkillId(rawId, title = '') {
  const cleaned = String(rawId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  if (ID_RE.test(cleaned)) return cleaned;
  const hash = createHash('sha1').update(String(title || rawId || Date.now())).digest('hex').slice(0, 8);
  return `therapy-${hash}`;
}

function renderSkillMarkdown(skill) {
  const esc = v => JSON.stringify(String(v ?? ''));
  return [
    '---',
    `name: ${skill.id}`,
    `title: ${esc(skill.title)}`,
    `category: ${skill.category}`,
    `description: ${esc(skill.trigger || skill.title)}`,
    `enabled: ${skill.enabled !== false}`,
    `updatedAt: ${esc(skill.updatedAt)}`,
    '---',
    '',
    `# ${skill.title}`,
    '',
    skill.trigger ? `> 适用场景：${skill.trigger}\n` : '',
    skill.protocol,
    '',
  ].filter(line => line !== null).join('\n');
}

export function workspaceTherapySkills(directory) {
  const root = path.join(directory, 'therapy-skills');
  const jsonFile = workspaceId => path.join(root, `${workspaceId}.json`);
  const skillDir = (workspaceId, id) => path.join(root, workspaceId, id);

  async function readAll(workspaceId) {
    try {
      const raw = await readFile(jsonFile(workspaceId), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function writeAll(workspaceId, rows) {
    await mkdir(root, {recursive: true, mode: 0o700});
    await atomicWrite(jsonFile(workspaceId), JSON.stringify(rows, null, 2) + '\n');
    return rows;
  }

  async function syncMarkdown(workspaceId, skill) {
    const dir = skillDir(workspaceId, skill.id);
    await mkdir(dir, {recursive: true, mode: 0o700});
    await atomicWrite(path.join(dir, 'SKILL.md'), renderSkillMarkdown(skill));
  }

  return {
    file: jsonFile,
    dir: workspaceId => path.join(root, workspaceId),
    async list(workspaceId, {enabledOnly = false} = {}) {
      const rows = await readAll(workspaceId);
      const filtered = enabledOnly ? rows.filter(r => r && r.enabled !== false) : rows;
      return filtered.slice().sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
    },
    async save(workspaceId, input = {}, {actor = '用户', source = 'console', now = Date.now()} = {}) {
      const title = String(input?.title ?? input?.name ?? '').trim().slice(0, 60);
      const protocol = String(input?.protocol ?? input?.body ?? '').trim().slice(0, 6000);
      const trigger = String(input?.trigger ?? input?.description ?? '').trim().slice(0, 240);
      if (!title) throw Object.assign(Error('请填写疗法名称（如：每日三餐补针疗法）'), {status: 400});
      if (!protocol) throw Object.assign(Error('请填写具体疗法内容/补针规则'), {status: 400});
      const rawCat = String(input?.category ?? 'meal').trim().toLowerCase();
      const category = THERAPY_SKILL_CATEGORIES.includes(rawCat) ? rawCat : 'other';

      const rows = await readAll(workspaceId);
      const requestedId = typeof input?.id === 'string' && input.id.trim() ? normalizeTherapySkillId(input.id, title) : null;
      const existing = requestedId
        ? rows.find(r => r.id === requestedId)
        : rows.find(r => r.title === title);

      if (!existing && rows.length >= MAX_SKILLS_PER_WORKSPACE) {
        throw Object.assign(Error(`单个工作区最多保存 ${MAX_SKILLS_PER_WORKSPACE} 条个人疗法`), {status: 400});
      }

      const id = existing ? existing.id : (requestedId || normalizeTherapySkillId('', title));
      const nowIso = new Date(now).toISOString();
      const next = {
        id,
        title,
        category,
        trigger: trigger || `当涉及「${title}」相关场景时自动参考执行`,
        protocol,
        enabled: input?.enabled !== undefined ? Boolean(input.enabled) : (existing ? existing.enabled !== false : true),
        source: String(input?.source || source || existing?.source || 'console').slice(0, 24),
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
        updatedBy: String(actor || '用户').slice(0, 40),
      };

      const nextRows = existing
        ? rows.map(r => (r.id === id ? next : r))
        : [next, ...rows];
      await writeAll(workspaceId, nextRows);
      await syncMarkdown(workspaceId, next).catch(() => {});
      return next;
    },
    async toggle(workspaceId, skillId, enabled, {actor = '用户', now = Date.now()} = {}) {
      const id = String(skillId ?? '').trim();
      const rows = await readAll(workspaceId);
      const target = rows.find(r => r.id === id);
      if (!target) throw Object.assign(Error('未找到该个人疗法'), {status: 404});
      const updated = {
        ...target,
        enabled: Boolean(enabled),
        updatedAt: new Date(now).toISOString(),
        updatedBy: String(actor || '用户').slice(0, 40),
      };
      await writeAll(workspaceId, rows.map(r => (r.id === id ? updated : r)));
      await syncMarkdown(workspaceId, updated).catch(() => {});
      return updated;
    },
    async remove(workspaceId, skillId) {
      const id = String(skillId ?? '').trim();
      const rows = await readAll(workspaceId);
      const next = rows.filter(r => r.id !== id);
      if (next.length === rows.length) throw Object.assign(Error('未找到该个人疗法'), {status: 404});
      await writeAll(workspaceId, next);
      await rm(skillDir(workspaceId, id), {recursive: true, force: true}).catch(() => {});
      return {removed: true, id};
    },
  };
}

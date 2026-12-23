import path from 'node:path';
import {mkdir, readdir, readFile, rename, rm, stat} from 'node:fs/promises';
import {atomicWrite} from '../harness/src/goal-platform.mjs';

const CORE_SKILL_IDS = new Set([
  'mpc-controller',
  'meal-and-exercise',
  'daily-review',
  'device-troubleshoot',
  'scheduled-goal',
  'wake-hooks',
]);

const VALID_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const fail = (status, message) => Object.assign(Error(message), {status});

function parseFrontmatter(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return {meta: {}, body: text.trim()};
  const meta = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key) meta[key] = val;
  }
  return {meta, body: match[2].trim()};
}

function serializeSkill({name, description, body}) {
  const safeName = String(name || '').replace(/[\r\n:]+/g, ' ').trim();
  const safeDesc = String(description || '').replace(/[\r\n]+/g, ' ').trim();
  const cleanBody = String(body || '').trim();
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${cleanBody}\n`;
}

async function fileExists(file) {
  try { await stat(file); return true; } catch { return false; }
}

async function readSkillEntry(rootDir, id, {editable, category}) {
  const dir = path.join(rootDir, id);
  const activeFile = path.join(dir, 'SKILL.md');
  const disabledFile = path.join(dir, 'SKILL.md.disabled');
  const isEnabled = await fileExists(activeFile);
  const isDisabled = !isEnabled && await fileExists(disabledFile);
  if (!isEnabled && !isDisabled) return null;
  const filePath = isEnabled ? activeFile : disabledFile;
  const [raw, st] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
  const {meta, body} = parseFrontmatter(raw);
  return {
    id,
    name: meta.name || id,
    description: meta.description || '暂无说明',
    body,
    enabled: isEnabled,
    editable,
    deletable: editable && !CORE_SKILL_IDS.has(id),
    category: category ?? (CORE_SKILL_IDS.has(id) ? 'core' : 'custom'),
    updatedAt: st.mtime.toISOString(),
  };
}

export function createSkillManager({
  skillsDir,
  bundledSkillsDir = null,
  mirrorSkillsDir = null,
}) {
  async function mirrorToSim(id, action, content = null) {
    if (!mirrorSkillsDir) return;
    const targetDir = path.join(mirrorSkillsDir, id);
    const active = path.join(targetDir, 'SKILL.md');
    const disabled = path.join(targetDir, 'SKILL.md.disabled');
    try {
      if (action === 'delete') {
        await rm(targetDir, {recursive: true, force: true});
      } else if (action === 'write') {
        await mkdir(targetDir, {recursive: true, mode: 0o700});
        if (content.enabled) {
          await atomicWrite(active, content.raw);
          await rm(disabled, {force: true}).catch(() => {});
        } else {
          await atomicWrite(disabled, content.raw);
          await rm(active, {force: true}).catch(() => {});
        }
      }
    } catch {}
  }

  return {
    async list() {
      const items = [];
      const seen = new Set();

      // 1. Primary editable skills (core + custom)
      try {
        const entries = await readdir(skillsDir, {withFileTypes: true});
        for (const e of entries) {
          if (!e.isDirectory() || e.name.startsWith('.')) continue;
          const skill = await readSkillEntry(skillsDir, e.name, {editable: true});
          if (skill) { items.push(skill); seen.add(skill.id); }
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }

      // 2. Bundled read-only knowledge skills (e.g. blood-glucose-management)
      if (bundledSkillsDir) {
        try {
          const entries = await readdir(bundledSkillsDir, {withFileTypes: true});
          for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.') || seen.has(e.name)) continue;
            const skill = await readSkillEntry(bundledSkillsDir, e.name, {editable: false, category: 'knowledge'});
            if (skill) { items.push(skill); seen.add(skill.id); }
          }
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }

      const order = {core: 0, custom: 1, knowledge: 2};
      items.sort((a, b) => (order[a.category] ?? 9) - (order[b.category] ?? 9) || a.id.localeCompare(b.id));
      return {skills: items};
    },

    async save(id, input = {}) {
      const slug = String(id || input?.id || '').trim().toLowerCase();
      if (!VALID_ID.test(slug)) {
        throw fail(400, 'Skill 标识须为 2–48 位小写字母、数字或短横线（如 football-day）');
      }
      const description = String(input?.description ?? '').trim();
      const body = String(input?.body ?? '').trim();
      if (!description || description.length > 400) {
        throw fail(400, '请填写 1–400 字的触发条件与简介（description）');
      }
      if (!body || body.length > 20_000) {
        throw fail(400, '请填写 1–20000 字的 Skill 正文说明');
      }
      const dir = path.join(skillsDir, slug);
      const activeFile = path.join(dir, 'SKILL.md');
      const disabledFile = path.join(dir, 'SKILL.md.disabled');
      const currentlyDisabled = !(await fileExists(activeFile)) && (await fileExists(disabledFile));
      const enabled = typeof input?.enabled === 'boolean' ? input.enabled : !currentlyDisabled;

      const raw = serializeSkill({name: slug, description, body});
      await mkdir(dir, {recursive: true, mode: 0o700});
      if (enabled) {
        await atomicWrite(activeFile, raw);
        await rm(disabledFile, {force: true}).catch(() => {});
      } else {
        await atomicWrite(disabledFile, raw);
        await rm(activeFile, {force: true}).catch(() => {});
      }
      await mirrorToSim(slug, 'write', {enabled, raw});
      const saved = await readSkillEntry(skillsDir, slug, {editable: true});
      return {skill: saved};
    },

    async toggle(id, enabled) {
      const slug = String(id || '').trim().toLowerCase();
      if (!VALID_ID.test(slug)) throw fail(400, '无效的 Skill 标识');
      if (typeof enabled !== 'boolean') throw fail(400, 'enabled 须为布尔值');
      const dir = path.join(skillsDir, slug);
      const activeFile = path.join(dir, 'SKILL.md');
      const disabledFile = path.join(dir, 'SKILL.md.disabled');
      const hasActive = await fileExists(activeFile);
      const hasDisabled = await fileExists(disabledFile);
      if (!hasActive && !hasDisabled) throw fail(404, '未找到可开关的 Skill（内置知识库不可禁用）');
      if (enabled && hasDisabled && !hasActive) {
        await rename(disabledFile, activeFile);
      } else if (!enabled && hasActive) {
        await rename(activeFile, disabledFile);
      }
      const targetFile = enabled ? activeFile : disabledFile;
      const raw = await readFile(targetFile, 'utf8');
      await mirrorToSim(slug, 'write', {enabled, raw});
      const updated = await readSkillEntry(skillsDir, slug, {editable: true});
      return {skill: updated};
    },

    async remove(id) {
      const slug = String(id || '').trim().toLowerCase();
      if (!VALID_ID.test(slug)) throw fail(400, '无效的 Skill 标识');
      if (CORE_SKILL_IDS.has(slug)) throw fail(403, '核心内置 Skill 不可删除（可直接关闭开关）');
      const dir = path.join(skillsDir, slug);
      if (!(await fileExists(dir))) throw fail(404, 'Skill 不存在');
      await rm(dir, {recursive: true, force: true});
      await mirrorToSim(slug, 'delete');
      return {deleted: slug};
    },
  };
}

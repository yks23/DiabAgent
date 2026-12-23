import {randomUUID} from 'node:crypto';
import {mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from '../harness/src/goal-platform.mjs';

export const VALID_CUSTOM_EVENT_KINDS = Object.freeze(['meal', 'exercise', 'hypo_rescue', 'site_change', 'stress']);
const VALID_ABSORPTION = new Set(['fast', 'medium', 'slow', 'high_fat']);
const VALID_INTENSITY = new Set(['light', 'moderate', 'vigorous']);
const MAX_EVENTS = 500;

const num = (v, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null;
};

export function workspaceEvents(directory) {
  const root = path.join(directory, 'events');
  const file = id => path.join(root, `${id}.json`);

  async function readAll(id) {
    try {
      const raw = await readFile(file(id), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function writeAll(id, rows) {
    await mkdir(root, {recursive: true, mode: 0o700});
    const trimmed = rows.slice(-MAX_EVENTS);
    await atomicWrite(file(id), JSON.stringify(trimmed));
    return trimmed;
  }

  return {
    file,
    async list(id, {sinceMs = null} = {}) {
      const rows = await readAll(id);
      const filtered = Number.isFinite(sinceMs) ? rows.filter(r => Number.isFinite(r?.at) && r.at >= sinceMs) : rows;
      return filtered.slice().sort((a, b) => a.at - b.at);
    },
    async add(id, input = {}, now = Date.now()) {
      const kind = String(input?.kind ?? '').trim().toLowerCase();
      if (!VALID_CUSTOM_EVENT_KINDS.includes(kind)) {
        throw Object.assign(Error('事件类型无效，仅支持饮食、运动、急救糖、换针、压力'), {status: 400});
      }
      const rawAt = input?.at;
      const at = typeof rawAt === 'number' ? rawAt : (typeof rawAt === 'string' && rawAt.trim() ? Date.parse(rawAt) : now);
      if (!Number.isFinite(at) || at > now + 2 * 3_600_000 || at < now - 30 * 86_400_000) {
        throw Object.assign(Error('事件时间无效（支持过去 30 天至未来 2 小时内）'), {status: 400});
      }
      const label = String(input?.label ?? input?.food ?? '').trim().slice(0, 80);
      const note = String(input?.note ?? '').trim().slice(0, 180);

      const event = {
        id: randomUUID(),
        kind,
        at: Math.round(at),
        label,
        ...(note ? {note} : {}),
        ...(input?.inferred ? {
          inferred: true,
          confidence: ['low', 'medium', 'high'].includes(String(input?.confidence || '').toLowerCase())
            ? String(input.confidence).toLowerCase()
            : 'medium',
          ...(input?.reason ? {reason: String(input.reason).trim().slice(0, 180)} : {}),
          ...(input?.agentName ? {agentName: String(input.agentName).trim().slice(0, 40)} : {}),
        } : {}),
        source: String(input?.source || (input?.inferred ? 'agent_reconcile' : 'console')).slice(0, 32),
        createdAt: new Date(now).toISOString(),
      };

      if (kind === 'meal' || kind === 'hypo_rescue') {
        const carbsG = num(input?.carbsG, 0, 250) ?? (kind === 'hypo_rescue' ? 15 : 0);
        const fatG = num(input?.fatG, 0, 150) ?? 0;
        const proteinG = num(input?.proteinG, 0, 200) ?? 0;
        if (carbsG <= 0 && fatG <= 0 && proteinG <= 0) {
          throw Object.assign(Error('请填写碳水克数（例如 15g 或 45g）'), {status: 400});
        }
        event.carbsG = Math.round(carbsG * 10) / 10;
        if (fatG > 0) event.fatG = Math.round(fatG * 10) / 10;
        if (proteinG > 0) event.proteinG = Math.round(proteinG * 10) / 10;
        const absRaw = String(input?.absorptionType ?? '').trim().toLowerCase();
        event.absorptionType = kind === 'hypo_rescue' ? 'fast' : (VALID_ABSORPTION.has(absRaw) ? absRaw : 'medium');
        if (!event.label) event.label = kind === 'hypo_rescue' ? `急救糖 ${event.carbsG}g` : `饮食 ${event.carbsG}g`;
      } else if (kind === 'exercise' || kind === 'stress') {
        const dur = num(input?.durationMin, 10, kind === 'exercise' ? 180 : 480) ?? (kind === 'exercise' ? 30 : 180);
        const intensityRaw = String(input?.intensity ?? 'moderate').trim().toLowerCase();
        event.durationMin = Math.round(dur);
        event.intensity = VALID_INTENSITY.has(intensityRaw) ? intensityRaw : 'moderate';
        if (!event.label) {
          const levelName = {light: '轻度', moderate: '中度', vigorous: '高强度'}[event.intensity];
          event.label = kind === 'exercise' ? `${levelName}运动 ${event.durationMin}分` : `${levelName}压力/升糖`;
        }
      } else if (kind === 'site_change') {
        const lt = num(input?.lifetimeHours, 12, 240);
        if (lt != null) event.lifetimeHours = Math.round(lt * 10) / 10;
        const expRaw = input?.expiresAt != null
          ? (typeof input.expiresAt === 'number' ? input.expiresAt : Date.parse(input.expiresAt))
          : (num(input?.remainingHours, 1, 240) != null ? now + Number(input.remainingHours) * 3_600_000 : NaN);
        if (Number.isFinite(expRaw) && expRaw > event.at) event.expiresAt = Math.round(expRaw);
        if (!event.label) event.label = '更换贴片/输注部位';
      }

      const rows = await readAll(id);
      // If recording an AI-inferred hypothesis, supersede any earlier unconfirmed AI hypothesis of the same kind within ±60m
      const filtered = event.inferred
        ? rows.filter(r => !(r?.inferred && r.kind === event.kind && Math.abs(r.at - event.at) <= 60 * 60_000))
        : rows;
      filtered.push(event);
      filtered.sort((a, b) => a.at - b.at);
      await writeAll(id, filtered);
      return event;
    },
    async confirm(id, eventId, now = Date.now()) {
      const target = String(eventId ?? '').trim();
      if (!target) throw Object.assign(Error('缺少事件编号'), {status: 400});
      const rows = await readAll(id);
      let updated = null;
      const next = rows.map(r => {
        if (r?.id !== target) return r;
        const {inferred: _drop, ...rest} = r;
        updated = {...rest, inferred: false, confirmedAt: new Date(now).toISOString(), source: 'patient_confirmed'};
        return updated;
      });
      if (!updated) throw Object.assign(Error('事件不存在'), {status: 404});
      await writeAll(id, next);
      return updated;
    },
    async remove(id, eventId) {
      const target = String(eventId ?? '').trim();
      if (!target) throw Object.assign(Error('缺少事件编号'), {status: 400});
      const rows = await readAll(id);
      const next = rows.filter(r => r?.id !== target);
      if (next.length === rows.length) throw Object.assign(Error('事件不存在'), {status: 404});
      await writeAll(id, next);
      return {deleted: target};
    },
  };
}

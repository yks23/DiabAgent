import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildClinicalCompactionInstruction,
  buildDeterministicSummary,
  installClinicalCompaction,
  trimSummaryText,
} from '../private/native-runtime/src/goal-compaction.mjs';

test('buildClinicalCompactionInstruction enforces Chinese 3-section layout, 2h expiry, blacklist, and daily_cleanup mode', () => {
  const now = Date.parse('2026-12-20T13:00:00Z'); // 21:00 CST
  const routine = buildClinicalCompactionInstruction({mode: 'routine', now, timeZone: 'Asia/Shanghai'});
  assert.ok(routine.includes('2026/12/20 21:00'));
  assert.ok(routine.includes('## 近期有效态势（近 6 小时）'));
  assert.ok(routine.includes('## 当前有效约束与待办（严防过期指令）'));
  assert.ok(routine.includes('## 复盘有效信号与近期教训（最多 5 条）'));
  assert.ok(routine.includes('超过 2 小时'));
  assert.ok(routine.includes('严禁抄录黑名单'));
  assert.ok(!routine.includes('【日终净洗模式】'));

  const cleanup = buildClinicalCompactionInstruction({mode: 'daily_cleanup', now, timeZone: 'Asia/Shanghai'});
  assert.ok(cleanup.includes('【日终净洗模式】'));
  assert.ok(cleanup.includes('必须完整保留'));
  assert.ok(cleanup.includes('basal-drift-tracker'));
});

test('installClinicalCompaction streams via ctx.llm with bounded summary, supports mode switch, and falls back on error', async () => {
  let capturedPrompt = '';
  const longOutput = '## 近期有效态势（近 6 小时）\n' + '有效内容记录一行。\n'.repeat(300);

  const ctx = {
    llm: {
      async *stream(opts) {
        capturedPrompt = opts.messages.at(-1).content[0].text;
        yield {type: 'text-delta', text: longOutput};
        yield {type: 'finish', reason: 'stop', usage: {inputTokens: 100, outputTokens: 200}};
      },
    },
  };
  const compaction = {
    summarize: async () => { throw Error('should not call default coding summarizer'); },
  };
  let mode = 'routine';
  installClinicalCompaction(ctx, compaction, {getMode: () => mode, getTimeZone: () => 'Asia/Shanghai'});

  const agent = {
    session: {
      id: 'sess-1',
      requestHeader: () => ({config: {provider: 'deepseek', model: 'deepseek-test'}}),
      toolHistory: () => [],
    },
  };
  const res = await compaction.summarize({messages: [{role: 'user', content: [{type: 'text', text: 'hi'}]}]}, agent);
  assert.equal(res.llmStreamCall, true);
  assert.equal(res.maxTokens, 1400);
  assert.ok(res.summary[0].text.length <= 2400);
  assert.ok(res.summary[0].text.includes('超长部分已自动截断'));
  assert.ok(!capturedPrompt.includes('【日终净洗模式】'));

  // Daily cleanup mode switches instruction dynamically
  mode = 'daily_cleanup';
  await compaction.summarize({messages: []}, agent);
  assert.ok(capturedPrompt.includes('【日终净洗模式】'));

  // Error fallback strips bloat and enforces 1200 char bound
  const failingCtx = {
    llm: {
      async *stream() {
        throw Error('upstream 503');
      },
    },
  };
  const compaction2 = {summarize: async () => { throw Error('unreachable'); }};
  installClinicalCompaction(failingCtx, compaction2);
  const fb = await compaction2.summarize({
    messages: [
      {role: 'user', content: [{type: 'text', text: '## Primary Request\nold coding summary'}]},
      {role: 'user', source: {kind: 'skill-invocation', name: 'hypo-protection'}, content: [{type: 'text', text: '<skill_content name="hypo-protection">SOP</skill_content>'}]},
      {role: 'user', source: {kind: 'sweet-empty-reply-retry'}, content: [{type: 'text', text: '补发可见正文'}]},
      {role: 'user', content: [{type: 'text', text: '刚吃了牛肉面 60g'}]},
    ],
  }, agent);
  assert.equal(fb.provider, 'sweet-fallback');
  assert.ok(fb.summary[0].text.includes('严禁执行超过 2 小时'));
  assert.ok(!fb.summary[0].text.includes('Primary Request'));
  assert.ok(!fb.summary[0].text.includes('skill_content'));
  assert.ok(!fb.summary[0].text.includes('补发可见正文'));
  assert.ok(fb.summary[0].text.includes('牛肉面'));

  // trimSummaryText & deterministic fallback sanity
  assert.equal(trimSummaryText('short text', 100), 'short text');
  assert.ok(buildDeterministicSummary({messages: []}, Error('boom')).includes('boom'));
});

test('daily-review SKILL.md is effect-first without rigid multi-day promotion gates', () => {
  const skillPath = path.resolve(import.meta.dirname, '../private/native-runtime/skills/daily-review/SKILL.md');
  const raw = fs.readFileSync(skillPath, 'utf8');
  assert.ok(raw.includes('basal-drift-tracker'));
  assert.ok(raw.includes('dosing-adequacy-log'));
  assert.ok(raw.includes('food-<slug>'));
  assert.ok(raw.includes('效果优先'));
  assert.ok(!raw.includes('连续 ≥ 3 天'));
});

test('dsh-native.cordis.yml disables tool-result-pruner to preserve append-only KV-cache prefix consistency', () => {
  const cfgPath = path.resolve(import.meta.dirname, '../private/native-runtime/profiles/dsh-native.cordis.yml');
  const raw = fs.readFileSync(cfgPath, 'utf8');
  assert.match(raw, /- id:\s*tool-result-pruner\s*\n\s*disabled:\s*true/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {normalizeTherapySkillId, workspaceTherapySkills} from './workspace-therapy-skills.mjs';

test('workspaceTherapySkills creates, toggles, mirrors SKILL.md, isolates workspaces, and deletes cleanly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sweet-therapy-skills-'));
  try {
    const store = workspaceTherapySkills(dir);

    assert.equal(normalizeTherapySkillId('Daily_Meals!!'), 'daily-meals');
    assert.match(normalizeTherapySkillId('', '每日三餐补针疗法'), /^therapy-[a-f0-9]{8}$/);

    const s1 = await store.save('ws-a', {
      title: '每日三餐补针疗法',
      category: 'meal',
      trigger: '每天早午晚餐前或发餐照时',
      protocol: '早餐提前 15 分钟打，按 1U:8g；晚餐油大拆 60% 即时 + 40% 两小时方波。',
    }, {actor: '患者A', source: 'console'});

    assert.equal(s1.title, '每日三餐补针疗法');
    assert.equal(s1.category, 'meal');
    assert.equal(s1.enabled, true);

    // Mirror SKILL.md is written for standard skill interoperability
    const md = await readFile(path.join(store.dir('ws-a'), s1.id, 'SKILL.md'), 'utf8');
    assert.ok(md.includes('每日三餐补针疗法'));
    assert.ok(md.includes('早餐提前 15 分钟打'));

    // Per-workspace isolation: ws-b does NOT see ws-a's personal therapy skill
    assert.deepEqual(await store.list('ws-b'), []);
    assert.equal((await store.list('ws-a')).length, 1);

    // Updating by same title updates in place without duplicating
    const s1Updated = await store.save('ws-a', {
      title: '每日三餐补针疗法',
      category: 'meal',
      trigger: '早午晚餐前',
      protocol: '早餐提前 20 分钟打，按 1U:7.5g。',
    }, {actor: '驯龙助手', source: 'agent'});
    assert.equal(s1Updated.id, s1.id);
    assert.equal((await store.list('ws-a')).length, 1);

    // Toggle off hides from enabledOnly
    const off = await store.toggle('ws-a', s1.id, false);
    assert.equal(off.enabled, false);
    assert.equal((await store.list('ws-a', {enabledOnly: true})).length, 0);
    assert.equal((await store.list('ws-a')).length, 1);

    // Delete removes both JSON entry and SKILL.md dir
    const del = await store.remove('ws-a', s1.id);
    assert.equal(del.removed, true);
    assert.deepEqual(await store.list('ws-a'), []);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

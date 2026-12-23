import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createSkillManager} from './agent-skills.mjs';

test('createSkillManager lists, saves, hot-toggles, mirrors to sim, and protects core skills from deletion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'diab-skills-'));
  try {
    const skillsDir = path.join(root, 'skills');
    const bundledDir = path.join(root, 'bundled');
    const mirrorDir = path.join(root, 'sim-skills');
    await mkdir(path.join(skillsDir, 'mpc-controller'), {recursive: true});
    await mkdir(path.join(bundledDir, 'blood-glucose-management'), {recursive: true});
    await writeFile(
      path.join(skillsDir, 'mpc-controller', 'SKILL.md'),
      '---\nname: mpc-controller\ndescription: 高斯试算\n---\n\n# MPC\n',
    );
    await writeFile(
      path.join(bundledDir, 'blood-glucose-management', 'SKILL.md'),
      '---\nname: blood-glucose-management\ndescription: 知识库\n---\n\n# Book\n',
    );

    const mgr = createSkillManager({skillsDir, bundledSkillsDir: bundledDir, mirrorSkillsDir: mirrorDir});

    const initial = await mgr.list();
    assert.equal(initial.skills.length, 2);
    assert.equal(initial.skills[0].id, 'mpc-controller');
    assert.equal(initial.skills[0].category, 'core');
    assert.equal(initial.skills[0].deletable, false);
    assert.equal(initial.skills[1].id, 'blood-glucose-management');
    assert.equal(initial.skills[1].editable, false);

    // Create custom skill
    const created = await mgr.save('football-day', {
      description: '踢球日防低糖策略',
      body: '# 踢球日\n提前 45 分钟设运动临时目标。',
    });
    assert.equal(created.skill.id, 'football-day');
    assert.equal(created.skill.enabled, true);
    assert.equal(created.skill.deletable, true);
    assert.equal(created.skill.category, 'custom');

    // Mirrored to sim
    const mirrored = await readFile(path.join(mirrorDir, 'football-day', 'SKILL.md'), 'utf8');
    assert.ok(mirrored.includes('踢球日防低糖策略'));

    // Toggle off & back on
    const off = await mgr.toggle('football-day', false);
    assert.equal(off.skill.enabled, false);
    const on = await mgr.toggle('football-day', true);
    assert.equal(on.skill.enabled, true);

    // Core skill cannot be deleted (403)
    await assert.rejects(() => mgr.remove('mpc-controller'), err => err.status === 403);

    // Custom skill can be deleted cleanly
    const del = await mgr.remove('football-day');
    assert.equal(del.deleted, 'football-day');
    const after = await mgr.list();
    assert.equal(after.skills.some(s => s.id === 'football-day'), false);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

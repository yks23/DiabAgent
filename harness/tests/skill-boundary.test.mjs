import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, mkdir, symlink, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {readSkillFile} from '../src/tools-plugin.mjs';

test('skill reads stay inside the package, including symlinks', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'sweet-skill-'));
  try {
    const root = path.join(base, 'skill');
    await mkdir(path.join(root, 'references'), {recursive: true});
    await writeFile(path.join(root, 'SKILL.md'), 'test skill');
    await writeFile(path.join(base, 'private.md'), 'not a skill resource');
    let leakPath = 'references/leak.md';
    if (process.platform === 'win32') {
      // Directory junctions exercise the same realpath boundary without requiring
      // the Windows privilege needed to create file symlinks.
      const outside = path.join(base, 'outside');
      await mkdir(outside);
      await writeFile(path.join(outside, 'private.md'), 'not a skill resource');
      await symlink(outside, path.join(root, 'references/leak'), 'junction');
      leakPath = 'references/leak/private.md';
    } else {
      await symlink(path.join(base, 'private.md'), path.join(root, leakPath));
    }
    assert.equal(await readSkillFile(root, 'SKILL.md'), 'test skill');
    await writeFile(path.join(root,'references/large.md'),'a'.repeat(250000));
    const page=await readSkillFile(root,'references/large.md',{offset:240000,limit:10000});
    assert.equal(page.length,10000);
    await assert.rejects(readSkillFile(root,'SKILL.md',{offset:-1}));
    await assert.rejects(readSkillFile(root, '../private.md'));
    await assert.rejects(readSkillFile(root, leakPath));
  } finally {await rm(base, {recursive: true, force: true});}
});

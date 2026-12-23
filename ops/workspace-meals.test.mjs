import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFile, mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {workspaceMeals} from './workspace-meals.mjs';
import {openGoalData} from '../private/native-runtime/src/dsh-goal-data.mjs';

test('confirmed meal and photo are shared with existing and new workspace agents only',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'workspace-meals-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=workspaceMeals(root);
  async function attach(name,workspace){
    const dir=path.join(root,name);
    await mkdir(path.join(dir,'glucose'),{recursive:true});
    await store.attach(workspace,dir);
    return openGoalData({},path.join(dir,'glucose'),name,new AbortController().signal);
  }
  const first=await attach('first','one'), other=await attach('other','two');
  const body={requestId:randomUUID(),food:'米饭和炒青菜',eatenAt:new Date().toISOString()};
  const bytes=Buffer.from('fixture photo bytes');
  await store.save('one',body,bytes);
  await store.save('one',body,bytes);
  const second=await attach('second','one');
  for(const agent of [first,second]){
    const {mealHistory}=await agent.observation(60);
    assert.equal(mealHistory.length,1);
    assert.equal(mealHistory[0].food,body.food);
    assert.deepEqual((await agent.mealPhoto(body.requestId)).buffer,bytes);
  }
  assert.deepEqual((await other.observation(60)).mealHistory,[]);
  await assert.rejects(other.mealPhoto(body.requestId));
  await assert.rejects(store.image('two',body.requestId),{status:404});
  assert.deepEqual(await store.image('one',body.requestId),bytes);
});

test('readWorkspaceMeals and mealPhoto read the final line even without a trailing newline and tolerate blank/malformed lines', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workspace-meals-no-nl-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const dir = path.join(root, 'agent-1');
  await mkdir(path.join(dir, 'glucose'), {recursive: true});

  const photoBytes = Buffer.from('final-meal-photo-bytes');
  const photosFile = path.join(dir, 'workspace-meals.jsonl.photos');
  await writeFile(photosFile, photoBytes);

  const mealId = randomUUID();
  const mealRow = {
    id: mealId,
    eventType: 'Meal',
    source: 'patient_confirmed_photo',
    food: '鸡胸肉沙拉',
    carbsG: 25,
    eatenAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    photo: {offset: 0, bytes: photoBytes.length},
  };
  // Blank line + corrupt line + final valid line WITHOUT trailing newline
  const content = `\n{not-valid-json\n${JSON.stringify(mealRow)}`;
  await writeFile(path.join(dir, 'workspace-meals.jsonl'), content);

  const agent = openGoalData({}, path.join(dir, 'glucose'), 'agent-1', new AbortController().signal);
  t.after(() => agent.close());
  const {mealHistory} = await agent.observation(60);
  assert.equal(mealHistory.length, 1);
  assert.equal(mealHistory[0].id, mealId);
  assert.equal(mealHistory[0].food, '鸡胸肉沙拉');

  const photo = await agent.mealPhoto(mealId);
  assert.deepEqual(photo.buffer, photoBytes);
  assert.equal(photo.food, '鸡胸肉沙拉');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {glucoseScore} from '../private/native-runtime/src/glucose-score.mjs';
import {summarizeDose} from './device-write-history.mjs';
const score=values=>glucoseScore(values.flatMap((g,i)=>g==null?[]:[[(i+1)*300000,g]]),288*300000);
test('paper range boundaries, score limits, sparse coverage and distinct low events',()=>{
  assert.equal(score([72.064,144.128,108]).tir,100);
  assert.equal(score([100,100,100]).score,100);
  assert.equal(score([50,50,null,50]).episodes,0);
  assert.equal(score([50,50,50,50,60,60,60,50,50,50]).episodes,2);
  assert.equal(score([100]).score,null);
  const m=score([50,100,150]);assert.ok(Math.abs(m.tir-100/3)<1e-8);assert.ok(Math.abs(m.cv-40.82483)<.0001);
});
test('only confirmed agent bolus requests contribute units, rates counted separately',()=>{
 const row={source:'agent',status:'succeeded',at:50,operationId:'a',tool:'aaps_bolus',parameters:{insulinU:1.5}};
 const totals=summarizeDose([row,row,{...row,source:'manual',operationId:'b'},{...row,status:'pending',operationId:'c'},
 {...row,operationId:'d',tool:'aaps_temp_basal_absolute'},{...row,operationId:'e',tool:'aaps_extended_bolus'}],0);
 assert.deepEqual(totals,{bolusU:1.5,extendedU:1.5,basalChanges:1,pending:1});
});

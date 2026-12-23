import assert from 'node:assert/strict';
import {test} from 'node:test';
import {observeHighReview, checkHighReview} from '../private/native-runtime/src/high-glucose-review.mjs';
import {recentDeviceCommands} from '../private/native-runtime/src/device-review-evidence.mjs';
import {recordMonitorCheck} from '../private/native-runtime/src/monitor-deadline.mjs';

const start=Date.UTC(2026,11,1);
const at=m=>start+m*60_000;
const range={unit:'mmol/L',min:4,max:8};
const observe=(prior,m,mmolL)=>observeHighReview(prior,{status:'fresh',sampleAt:at(m),mmolL},range);
const rows=values=>values.map(([m,v])=>({date:at(m),sgv:v,units:'mmol/L'}));
const watch=observe(null,0,12).watch;

test('reassessment needs distinct, recent, contiguous measurements and a flat or worsening trend',()=>{
  const rising=rows([[5,12],[10,13],[15,13],[20,14]]);
  const signal=checkHighReview(watch,rising,at(20));
  assert.equal(signal.notifiedAt,at(20));
  assert.equal(checkHighReview(watch,rising,at(36)),null);
  assert.equal(checkHighReview(watch,rising,at(20),at(24)),null);
  assert.ok(checkHighReview(watch,rising,at(20),at(20)));
  assert.equal(checkHighReview(watch,rows([[5,12],[10,11.4],[15,11.2],[20,11]]),at(20)),null);
  assert.equal(checkHighReview(watch,rows([[4,12],[18,13],[20,12]]),at(20)),null);
  assert.equal(checkHighReview(watch,rows([[20,12],[20,12],[20,12]]),at(20)),null);
  assert.equal(checkHighReview(watch,rows([[20,99],[20,12],[25,0]]),at(25)),null);
  assert.deepEqual(checkHighReview(watch,rows([[5,7],[10,11],[15,13],[20,14]]),at(20)),{exitedHighAt:at(5)});
  assert.equal(checkHighReview(watch,rising.map(r=>({...r,isValid:false})),at(20)),null);
  assert.equal(checkHighReview(watch,rising.map(r=>({...r,units:'?' })),at(20)),null);
  assert.equal(checkHighReview(watch,rising.map(r=>({...r,sgv:r.sgv*18,units:'mg/dL'})),at(20)).notifiedAt,at(20));
});

test('same high episode emits once across later reviews and resumes after a measured exit',()=>{
  const notified={...watch,notifiedAt:at(20)};
  const review=observe(notified,25,13);
  assert.equal(review.comparison.result,'same_or_higher_above');
  assert.equal(review.comparison.reviewSignalAt,at(20));
  assert.equal(review.watch.notifiedAt,at(20));
  assert.equal(checkHighReview(review.watch,rows([[30,13],[35,13],[40,14],[45,14]]),at(45)),null);
  const closed=checkHighReview(review.watch,rows([[30,7]]),at(30));
  const next=observe({...review.watch,...closed},40,12);
  assert.equal(next.watch.notifiedAt,undefined);
  for(const [v,result] of [[3,'below_range'],[7,'within_range'],[10,'lower_but_above']]) {
    assert.equal(observe(watch,25,v).comparison.result,result);
  }
  assert.equal(observe(watch,0,13).watch,watch);
  assert.equal(observeHighReview(watch,{status:'reported',sampleAt:at(1),mmolL:14},range).watch,watch);
  assert.equal(observeHighReview(watch,{status:'fresh',sampleAt:at(2),mmolL:13},null).watch,null);
});

test('re-reading one CGM sample cannot push the ordinary monitoring deadline forward',()=>{
  const monitor={intervalMinutes:120};
  const fresh={at:start,sampleAt:start,status:'fresh'};
  const confirmed=recordMonitorCheck(monitor,fresh);
  assert.equal(recordMonitorCheck(confirmed,{...fresh,at:at(9)}),confirmed);
  assert.equal(recordMonitorCheck(confirmed,{...fresh,at:at(9),sampleAt:at(-1)}),confirmed);
});

test('an authenticated expiry before pickup has a specific reason; unrelated raw text stays private',()=>{
  const row={command_id:'cmd_test',action:'failed',timestamp:new Date(start).toISOString()};
  const audit=items=>recentDeviceCommands({status:'ok',data:{device_id:'d',logs:items}},'d',at(-1),start,6).items[0];
  const expired={...row,detail:'expired: 指令超过 10 分钟 未被设备拉取，已自动过期作废 (TTL=600s)'};
  assert.equal(audit([expired]).failureReason,'expired_before_device_pickup');
  assert.equal(audit([expired,{...row,action:'executed'}]).failureReason,undefined);
  assert.equal(audit([{...row,detail:'unspecified'}]).failureReason,undefined);
});

test('outcome comparison splits intervals at deployment and excludes gaps, conflicts and unobserved periods', async()=>{
  const {compareGlucoseOutcomes}=await import('./compare-glucose-outcomes.mjs');
  const samples=[[-10,3],[0,10],[-5,3.9],[5,11],[10,2.9],[15,6],[60,8],
    [0,10],[7,3],[7,19]].map(([m,v])=>[at(m),v]);
  const {before,after}=compareGlucoseOutcomes(samples,at(2),1);
  assert.equal(before.observedMinutes,12); assert.equal(before.TBR,41.7);
  assert.equal(after.observedMinutes,13); assert.equal(after.TAR,38.5);
  assert.equal(after.below3Pct,38.5);
  assert.equal(compareGlucoseOutcomes(samples,at(240)).after.TIR,null);
});

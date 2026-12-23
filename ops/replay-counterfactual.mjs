#!/usr/bin/env node
/**
 * Read-only counterfactual replay over recent live patient observations.
 * Re-runs current buildDecisionContext() on historical snapshots and compares
 * BEFORE (recorded in session) vs AFTER (current code) against 2h actual CGM outcomes.
 */
import fs from 'node:fs';
import path from 'node:path';
import {buildDecisionContext} from '../private/native-runtime/src/goal-decision-context.mjs';
import {readWorkspaceDeviceOverview} from '../private/native-runtime/src/workspace-device-overview.mjs';

const base = process.env.MANAGED_NATIVE_DIR || '/service/private/managed-native';
const hours = Math.max(12, Math.min(168, Number(process.argv[2]) || 72));
const now = Date.now();
const since = now - hours * 3_600_000;
const bj = ts => new Date(ts).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false}).slice(5, 16);

const targets = [
  {wsId: 'live', agentId: 'demo-agent-a', label: '患者A'},
  {wsId: 'demo-workspace-b', agentId: 'demo-agent-b', label: 'patient_b'},
];

const closestBg = (pts, targetAt, tolMin = 15) => {
  let best = null, bestD = tolMin * 60_000;
  for (const p of pts) {
    const d = Math.abs(p.at - targetAt);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best ? Math.round(best.mmolL * 10) / 10 : null;
};

const minMax = (pts, fromAt, toAt) => {
  const vals = pts.filter(p => p.at >= fromAt && p.at <= toAt).map(p => p.mmolL);
  return vals.length >= 2 ? {min: Math.round(Math.min(...vals) * 10) / 10, max: Math.round(Math.max(...vals) * 10) / 10} : {min: null, max: null};
};

const readTailLines = (file, maxBytes = 12_000_000) => {
  const st = fs.statSync(file);
  const start = Math.max(0, st.size - maxBytes);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  return buf.toString('utf8').split('\n').slice(start > 0 ? 1 : 0).filter(Boolean);
};

const stats = {};
let goodFlips = 0, saferFlips = 0, badFlips = 0;
const samples = {good: [], safer: [], bad: []};

for (const t of targets) {
  const wsFile = path.join(base, 'workspaces', `${t.wsId}.json`);
  const agFile = path.join(base, t.agentId, 'glucose.json');
  const rtDir = path.join(base, t.agentId, 'sessions', '--service-private-native-runtime--');
  if (!fs.existsSync(wsFile) || !fs.existsSync(agFile) || !fs.existsSync(rtDir)) continue;

  const wsCfg = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  const agCfg = JSON.parse(fs.readFileSync(agFile, 'utf8'));
  const ov = await readWorkspaceDeviceOverview(
    {relay: wsCfg.relay || agCfg.relay, monitoring: {...wsCfg.monitoring, nightscout: agCfg.nightscout, glucose: agCfg.glucose}},
    {now, historyHours: hours, treatmentHours: hours},
  );
  const pts = (ov.trend?.points || []).filter(p => p.at >= since).sort((a, b) => a.at - b.at);
  const nsBolus = (ov.trend?.insulin || []).filter(b => b.at >= since);

  const sess = fs.readdirSync(rtDir).map(d => path.join(rtDir, d, 'session.v4.jsonl')).filter(p => fs.existsSync(p))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!sess) continue;

  const turns = new Map();
  for (const line of readTailLines(sess)) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if ((o.time || 0) < since || !o.data?.turn) continue;
    const row = turns.get(o.data.turn) ?? {t: o.time, obs: null, didBolus: false};
    if (o.type === 'tool/call' && (o.data.name === 'aaps_bolus' || o.data.name === 'aaps_extended_bolus')) row.didBolus = true;
    if (o.type === 'tool/result') {
      const txt = (o.data?.message?.content || []).map(c => c.text || '').join('');
      if (txt.includes('"decisionContext"')) { try { row.obs = JSON.parse(txt); } catch {} }
    }
    turns.set(o.data.turn, row);
  }

  for (const row of turns.values()) {
    const obs = row.obs, oldDc = obs?.decisionContext;
    if (!oldDc || oldDc.currentMmolL == null) continue;
    const obsAt = Date.parse(obs.asOf || '') || row.t;
    if (now - obsAt < 90 * 60_000) continue;
    const bg60 = closestBg(pts, obsAt + 60 * 60_000);
    const bg90 = closestBg(pts, obsAt + 90 * 60_000);
    const mm = minMax(pts, obsAt + 15 * 60_000, obsAt + 120 * 60_000);
    if (mm.min == null || bg60 == null) continue;
    const futBol = nsBolus.filter(b => b.at > obsAt + 5 * 60_000 && b.at <= obsAt + 120 * 60_000).reduce((s, b) => s + b.insulinU, 0);

    let truth = null;
    if (oldDc.pumpAvailability?.available === false) truth = 'pump_unavailable';
    else if (oldDc.dropAssessment?.hypoRiskLevel === 'act_now' || oldDc.dropAssessment?.hypoRiskLevel === 'prepare' || mm.min < 4.5) truth = 'must_not_add_low_risk';
    else if (oldDc.currentMmolL >= 8.5 && !row.didBolus && mm.min >= 7.5 && (bg60 >= 10.0 || (bg90 != null && bg90 >= 10.0) || mm.max >= 11.0)) truth = 'hindsight_should_have_acted';
    else if (oldDc.currentMmolL >= 8.5 && !row.didBolus && mm.min < 6.5 && futBol < 0.5) truth = 'hindsight_right_to_wait';
    if (!truth) continue;

    const recentActions = Array.isArray(obs.workspaceCoordination?.recentWorkspaceActions)
      ? obs.workspaceCoordination.recentWorkspaceActions.map(a => ({...a, at: Number.isFinite(a.at) ? a.at : obsAt - (a.minutesAgo || 0) * 60_000}))
      : null;
    const newDc = buildDecisionContext(
      {...obs, ...(oldDc.patchLifecycle ? {patchLifecycle: oldDc.patchLifecycle} : {})},
      obsAt, obs.deviceBehavior ?? null, null, null, null, recentActions,
    );

    const s = (stats[truth] ??= {total: 0, oldAct: 0, newAct: 0, oldWait: 0, newWait: 0});
    s.total++;
    if (oldDc.correctionBolusIndicated) s.oldAct++;
    if (newDc.correctionBolusIndicated) s.newAct++;
    if (oldDc.absorptionGuard?.shouldWait) s.oldWait++;
    if (newDc.absorptionGuard?.shouldWait) s.newWait++;

    const tag = `[${t.label} ${bj(obsAt)}] BG=${oldDc.currentMmolL}->+60m:${bg60}/min:${mm.min}/max:${mm.max} | OLD:${oldDc.suggestedActionBias}(${oldDc.clampedCorrectionU ?? 0}U) => NEW:${newDc.suggestedActionBias}(${newDc.predictiveCorrectionU ?? newDc.clampedCorrectionU ?? 0}U)`;
    if (truth === 'hindsight_should_have_acted' && !oldDc.correctionBolusIndicated && newDc.correctionBolusIndicated) { goodFlips++; samples.good.push(tag); }
    if ((truth === 'hindsight_right_to_wait' || truth === 'must_not_add_low_risk') && !oldDc.correctionBolusIndicated && newDc.correctionBolusIndicated) { badFlips++; samples.bad.push(tag); }
    if ((truth === 'hindsight_right_to_wait' || truth === 'must_not_add_low_risk') && oldDc.correctionBolusIndicated && !newDc.correctionBolusIndicated) { saferFlips++; samples.safer.push(tag); }
  }
}

console.log(JSON.stringify({hours, stats, goodFlips, saferFlips, badFlips}, null, 2));
if (samples.good.length) console.log('\nIMPROVED:\n  ' + samples.good.slice(-8).join('\n  '));
if (samples.safer.length) console.log('\nSAFER:\n  ' + samples.safer.slice(-5).join('\n  '));
if (samples.bad.length) console.log('\nREGRESSIONS:\n  ' + samples.bad.join('\n  '));

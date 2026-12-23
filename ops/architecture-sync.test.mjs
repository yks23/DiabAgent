import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanFoodLabel,
  matchBolusRowToImpactEvent,
  mergeCarbSources,
  mergeMissingExtendedBoluses,
  reconcileActionAndPumpEvents,
} from '../private/native-runtime/src/event-ledger.mjs';
import {evaluateDeviceWriteGuards} from '../private/native-runtime/src/goal-workspace-coordination.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNTIME = path.join(ROOT, 'private/native-runtime');
const UI = path.join(ROOT, 'harness/goal-console');
const SIM = path.join(ROOT, 'private/native-dsh-20261202-w1dcifcd/harness');

test('isomorphic core modules stay byte-identical across runtime, browser UI, and sim', () => {
  const uiPairs = [
    [path.join(RUNTIME, 'src/event-ledger.mjs'), path.join(UI, 'event-ledger.js')],
    [path.join(RUNTIME, 'src/glucose-prediction-core.mjs'), path.join(UI, 'glucose-prediction.js')],
    [path.join(RUNTIME, 'src/trend-forecast.mjs'), path.join(UI, 'trend-forecast.js')],
  ];
  for (const [a, b] of uiPairs) {
    assert.equal(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8'), `drift detected: ${a} != ${b}`);
  }

  if (fs.existsSync(SIM)) {
    const simFiles = [
      'src/event-ledger.mjs',
      'src/glucose-prediction-core.mjs',
      'src/trend-forecast.mjs',
      'src/device-review-evidence.mjs',
      'src/dsh-device-trend.mjs',
      'src/workspace-device-overview.mjs',
      'src/goal-workspace-coordination.mjs',
      'src/goal-decision-context.mjs',
      'src/goal-action-simulator.mjs',
      'src/goal-device-policy.mjs',
      'src/goal-insulin-effect.mjs',
      'src/dsh-goal-data.mjs',
      'src/dsh-goal-plugin.mjs',
      'profiles/dsh-native.cordis.yml',
    ];
    for (const rel of simFiles) {
      assert.equal(
        fs.readFileSync(path.join(RUNTIME, rel), 'utf8'),
        fs.readFileSync(path.join(SIM, rel), 'utf8'),
        `sim drift detected: ${rel}`,
      );
    }
  }
});

test('event-ledger canonical carb merging, extended-bolus supplement, and 1-to-1 reconciliation', () => {
  const now = Date.parse('2026-12-18T11:30:00Z');
  assert.equal(cleanFoodLabel('米饭+烤鱼（60g 碳水）'), '米饭+烤鱼');

  const merged = mergeCarbSources(
    [{at: now - 300_000, carbsG: 60}],
    [{eatenAt: new Date(now - 310_000).toISOString(), carbsG: 60, food: '米饭+烤鱼', absorptionType: 'medium', fatG: 20, proteinG: 25}],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].food, '米饭+烤鱼');
  assert.equal(merged[0].fatG, 20);

  const reconciled = reconcileActionAndPumpEvents([
    {kind: 'action', at: now - 300_000, tool: 'aaps_bolus', parameters: {insulinU: 4.3}, status: 'failed', operationId: 'cmd_1'},
    {kind: 'insulin', at: now - 60_000, insulinU: 4.3},
  ]);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].status, 'succeeded');
  assert.equal(reconciled[0].reconciledViaNightscout, true);
  assert.equal(reconciled[0].deliveredAt, now - 60_000);

  const extMerged = mergeMissingExtendedBoluses(
    [{at: now - 60_000, insulinU: 2.5}],
    [{at: now - 7_200_000, tool: 'aaps_extended_bolus', parameters: {insulinU: 6, durationMinutes: 120}, status: 'succeeded'}],
  );
  assert.equal(extMerged.length, 2);
  assert.equal(extMerged[0].isExtended, true);
  assert.equal(extMerged[0].duration, 120);

  const hit = matchBolusRowToImpactEvent(
    {at: now - 300_000, deliveredAt: now - 60_000, insulinU: 4.3},
    [{id: 'ev_43', kind: 'bolus', at: now - 60_000, insulinU: 4.3}],
  );
  assert.equal(hit?.id, 'ev_43');
});

test('evaluateDeviceWriteGuards enforces strict gate priority and meal bolus exemption', () => {
  const now = Date.parse('2026-12-18T11:30:00Z');
  // 1. Pump unavailable blocks autonomous bolus first
  const g1 = evaluateDeviceWriteGuards({
    tool: 'aaps_bolus',
    parameters: {insulinU: 2.0},
    pumpStatus: {data: {offline: true}},
    now,
  });
  assert.equal(g1.allowed, false);
  assert.equal(g1.block.status, 'blocked_by_pump_unavailable');

  // 2. Bolus infusion busy blocks same-turn temp basal right after bolus
  const g2 = evaluateDeviceWriteGuards({
    tool: 'aaps_temp_basal_absolute',
    parameters: {rateUph: 1.2, durationMinutes: 60},
    lastSubmittedBolus: {at: now - 10_000, insulinU: 4.0},
    patientOverride: true,
    now,
  });
  assert.equal(g2.allowed, false);
  assert.equal(g2.block.status, 'blocked_by_bolus_infusion_busy');

  // 3. Meal bolus (within 10m of recorded carbs) passes autonomous 5 mmol/L/h cap
  const g3 = evaluateDeviceWriteGuards({
    tool: 'aaps_bolus',
    parameters: {insulinU: 7.0},
    recentActions: [{at: now - 30_000, tool: 'aaps_record_carbs', status: 'pending', parameters: {carbsG: 80}}],
    isfMmolPerU: 1.2,
    now,
  });
  assert.equal(g3.allowed, true);
  assert.equal(g3.isMealBolus, true);

  // 4. Silent monitor wake must NOT fabricate aaps_record_carbs; user/manual turns pass cleanly
  const g4Blocked = evaluateDeviceWriteGuards({
    tool: 'aaps_record_carbs',
    parameters: {carbsG: 15},
    patientOverride: false,
    monitorWake: true,
    manual: false,
    now,
  });
  assert.equal(g4Blocked.allowed, false);
  assert.equal(g4Blocked.block.status, 'blocked_unconfirmed_carbs_on_monitor_wake');
  const g4User = evaluateDeviceWriteGuards({
    tool: 'aaps_record_carbs',
    parameters: {carbsG: 15},
    patientOverride: true,
    now,
  });
  assert.equal(g4User.allowed, true);
});

test('all relative JS imports in goal-console modules are registered in workspaceResource allowlist', () => {
  const consoleSrv = fs.readFileSync(path.join(ROOT, 'harness/src/goal-console.mjs'), 'utf8');
  const jsFiles = fs.readdirSync(UI).filter(f => f.endsWith('.js'));
  for (const f of jsFiles) {
    const src = fs.readFileSync(path.join(UI, f), 'utf8');
    for (const m of src.matchAll(/(?:from\s+|import\()\s*['"]\.\/([a-z0-9._-]+\.js)(?:\?[^'"]*)?['"]/gi)) {
      const target = '/' + m[1];
      assert.ok(consoleSrv.includes(`'${target}':`), `${f} imports ./${m[1]} which is missing from workspaceResource in harness/src/goal-console.mjs`);
    }
  }
});

test('anti-bloat ratchet: zero unreachable runtime modules, zero ad-hoc ops backups, and runtime LOC under ceiling', () => {
  const rtSrcDir = path.join(RUNTIME, 'src');
  const rtFiles = fs.readdirSync(rtSrcDir).filter(f => f.endsWith('.mjs'));
  const totalLines = rtFiles.reduce((s, f) => s + fs.readFileSync(path.join(rtSrcDir, f), 'utf8').split('\n').length, 0);
  const RUNTIME_LOC_CEILING = 13_550;
  assert.ok(totalLines <= RUNTIME_LOC_CEILING, `private/native-runtime/src LOC (${totalLines}) exceeded ratchet ceiling (${RUNTIME_LOC_CEILING}); remove dead/redundant code before adding more`);

  const cssText = fs.readFileSync(path.join(UI, 'workspace.css'), 'utf8');
  const cssLines = cssText.split('\n').length;
  assert.ok(cssLines <= 4_650, `workspace.css LOC (${cssLines}) exceeded ratchet ceiling (4650)`);
  const cssNoComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\{/g) || []).length, (cssNoComments.match(/\}/g) || []).length, 'workspace.css has unbalanced braces');

  const pmLines = fs.readFileSync(path.join(ROOT, 'ops/prediction-model.mjs'), 'utf8').split('\n').length;
  assert.ok(pmLines <= 1_600, `ops/prediction-model.mjs LOC (${pmLines}) exceeded ratchet ceiling (1600)`);

  const imps = new Map(rtFiles.map(f => {
    const txt = fs.readFileSync(path.join(rtSrcDir, f), 'utf8');
    return [f, [...txt.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map(m => m[1])];
  }));
  const liveSources = [
    path.join(RUNTIME, 'profiles/dsh-native.cordis.yml'),
    path.join(RUNTIME, 'profiles/dsh-native-model.cordis.yml'),
    path.join(ROOT, 'harness/src/goal-console.mjs'),
    ...fs.readdirSync(path.join(ROOT, 'ops')).filter(f => f.endsWith('.mjs')).map(f => path.join(ROOT, 'ops', f)),
    ...fs.readdirSync(path.join(RUNTIME, 'scripts')).filter(f => f.endsWith('.mjs')).map(f => path.join(RUNTIME, 'scripts', f)),
  ].filter(p => fs.existsSync(p));
  const roots = new Set();
  for (const p of liveSources) {
    const txt = fs.readFileSync(p, 'utf8');
    for (const f of rtFiles) {
      if (txt.includes(`native-runtime/src/${f}`) || (p.startsWith(RUNTIME) && txt.includes(`/${f}`))) roots.add(f);
    }
  }
  const reachable = new Set(roots);
  const q = [...roots];
  while (q.length) {
    const cur = q.shift();
    for (const nxt of imps.get(cur) || []) {
      if (!reachable.has(nxt) && imps.has(nxt)) { reachable.add(nxt); q.push(nxt); }
    }
  }
  const dead = rtFiles.filter(f => !reachable.has(f));
  assert.deepEqual(dead, [], `Unreachable dead files in private/native-runtime/src: ${dead.join(', ')}`);

  const staleBackupDirs = fs.readdirSync(path.join(ROOT, 'ops'), {withFileTypes: true})
    .filter(e => e.isDirectory() && /^(backup-|ui-backup-|ttl-awareness-|evidence-hotfix-|proactive-therapy-|tbr-overlap-)/.test(e.name))
    .map(e => e.name);
  assert.deepEqual(staleBackupDirs, [], `Stale backup/hotfix dirs must not accumulate in ops/: ${staleBackupDirs.join(', ')}`);
});

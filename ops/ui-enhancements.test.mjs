import test from 'node:test';
import assert from 'node:assert/strict';
import {extractMessageHighlights} from '../harness/goal-console/message-enhancer.js';
import {classifyPermissionMode, toolsForPreset} from '../harness/goal-console/permission-control.js';

test('extractMessageHighlights pulls key clinical chips from assistant replies', () => {
  const sample = '一句话结论：正在好转，不需要你做什么。\n\n现在 9.1，从刚才 10.6 的高点持续往下走，体内还有约 2.85 单位胰岛素在起效。暂不发新指令，15 分钟后复查（8d01951b）。';
  const res = extractMessageHighlights(sample);
  assert.equal(res.status?.tone, 'calm');
  assert.equal(res.status?.label, '暂无需介入');
  assert.ok(res.chips.some(c => c.kind === 'bg' && c.label === '9.1 mmol/L'));
  assert.ok(res.chips.some(c => c.kind === 'iob' && c.label === '在效 2.85 U'));
  assert.ok(res.chips.some(c => c.kind === 'wake' && c.label === '15分钟后复查'));

  const withTool = extractMessageHighlights('已帮你打 1U，刚喝的杨枝甘露 30 克碳水已录入，20 分钟后复查。', [
    {kind: 'device', name: 'aaps_bolus', label: '已执行大剂量'},
  ]);
  assert.equal(withTool.status?.tone, 'action');
  assert.equal(withTool.status?.label, '已执行大剂量');
  assert.ok(withTool.chips.some(c => c.kind === 'carbs' && c.label === '碳水 30g'));

  // Regression: never misparse "2.25U" insulin doses as a red "2.2 mmol/L" hypoglycemia chip!
  const bolusOnly = extractMessageHighlights('3U 方波已提交，但安全上限只允许 2.25U，因此这轮先按 2.25U、分 120 分钟方波输注；剩下 0.75U 视血糖回升情况再补。20 分钟后我会复查回执与血糖走向。');
  assert.equal(bolusOnly.chips.some(c => c.kind === 'bg'), false, 'must not extract 2.25U as a BG chip');

  const bolusAndBg = extractMessageHighlights('2.25U 方波已确认执行，现在在效胰岛素 5.3U、碳水 88g 正在吸收；血糖 4.9 已趋稳，基础率我暂时停到 13:33，约 20 分钟后看餐后走势，再决定是否补剩余 0.75U。');
  const bgChip = bolusAndBg.chips.find(c => c.kind === 'bg');
  assert.equal(bgChip?.label, '4.9 mmol/L');
  assert.equal(bgChip?.tone, 'neutral');
  assert.ok(bolusAndBg.chips.some(c => c.kind === 'iob' && c.label === '在效 5.3 U'));
  assert.ok(bolusAndBg.chips.some(c => c.kind === 'carbs' && c.label === '碳水 88g'));
});

test('permission presets classify and compute tool sets cleanly', () => {
  const avail = [
    'aaps_bolus',
    'aaps_extended_bolus',
    'aaps_temp_basal_absolute',
    'aaps_temp_basal_percent',
    'aaps_temp_target',
    'aaps_record_carbs',
    'aaps_update_safety_limits',
  ];

  assert.deepEqual(toolsForPreset('readonly', avail), []);
  assert.deepEqual(toolsForPreset('safe', avail), ['aaps_temp_target', 'aaps_record_carbs']);
  assert.equal(toolsForPreset('auto', avail).includes('aaps_update_safety_limits'), false);
  assert.equal(toolsForPreset('auto', avail).length, 6);
  assert.equal(toolsForPreset('turbo', avail).length, 7);

  assert.equal(classifyPermissionMode([], avail).id, 'readonly');
  assert.equal(classifyPermissionMode(['aaps_record_carbs', 'aaps_temp_target'], avail).id, 'safe');
  assert.equal(classifyPermissionMode(toolsForPreset('auto', avail), avail).id, 'auto');
  assert.equal(classifyPermissionMode(avail, avail).id, 'turbo');
  assert.equal(classifyPermissionMode(['aaps_bolus'], avail).id, 'custom');
});

test('workspaceDayIndex & workspaceDayTurns index full multi-day context and periods without truncation', async () => {
  const {readFileSync} = await import('node:fs');
  const {workspaceDayIndex, workspaceDayTurns} = await import('../private/native-runtime/src/dsh-workspace-view.mjs');

  const events = [
    // Day 1: 2026-12-14 02:10 BJ (night) — monitor + compact
    {seq: 0, type: 'turn/start', time: '2026-12-13T18:10:00Z', data: {turn: 1}},
    {seq: 1, type: 'user/message', time: '2026-12-13T18:10:01Z', data: {source: {kind: 'sweet-glucose'}, content: [{type: 'text', text: '后台目标唤醒。'}]}},
    {seq: 2, type: 'compaction/end', time: '2026-12-13T18:10:02Z', data: {}},
    {seq: 3, type: 'assistant/message', time: '2026-12-13T18:10:05Z', data: {message: {content: [{type: 'text', text: '凌晨平稳。'}]}}},
    {seq: 4, type: 'turn/end', time: '2026-12-13T18:10:06Z', data: {reason: {kind: 'completed'}}},
    // Day 2: 2026-12-15 09:30 BJ (morning) — user + bolus tool
    {seq: 5, type: 'turn/start', time: '2026-12-15T01:30:00Z', data: {turn: 2}},
    {seq: 6, type: 'user/message', time: '2026-12-15T01:30:01Z', data: {source: {kind: 'user'}, content: [{type: 'text', text: '吃早饭帮我打1U'}]}},
    {seq: 7, type: 'tool/call', time: '2026-12-15T01:30:02Z', data: {name: 'aaps_bolus', callId: 'c1', arguments: '{"insulin":1}'}},
    {seq: 8, type: 'tool/result', time: '2026-12-15T01:30:03Z', data: {message: {toolCallId: 'c1', content: [{type: 'text', text: '{"status":"succeeded"}'}]}}},
    {seq: 9, type: 'assistant/message', time: '2026-12-15T01:30:04Z', data: {message: {content: [{type: 'text', text: '已打 1U'}]}}},
    {seq: 10, type: 'turn/end', time: '2026-12-15T01:30:05Z', data: {reason: {kind: 'completed'}}},
    // Day 2: 2026-12-15 20:15 BJ (evening) — monitor
    {seq: 11, type: 'turn/start', time: '2026-12-15T12:15:00Z', data: {turn: 3}},
    {seq: 12, type: 'assistant/message', time: '2026-12-15T12:15:02Z', data: {message: {content: [{type: 'text', text: '晚间正常'}]}}},
    {seq: 13, type: 'turn/end', time: '2026-12-15T12:15:03Z', data: {reason: {kind: 'completed'}}},
  ];
  const fakeSession = {
    seq: events.length,
    snapshotEvents: (from, to) => events.slice(from, to),
    eventAt: i => events[i],
  };

  const idx = workspaceDayIndex(fakeSession);
  assert.equal(idx.totalDays, 2);
  assert.equal(idx.totalTurns, 3);
  assert.equal(idx.days[0].date, '2026-12-15');
  assert.equal(idx.days[0].turnCount, 2);
  assert.equal(idx.days[0].userCount, 1);
  assert.equal(idx.days[0].actionCount, 1);
  assert.deepEqual(idx.days[0].periods.map(p => p.id), ['morning', 'evening']);
  assert.equal(idx.days[1].date, '2026-12-14');
  assert.equal(idx.days[1].compactCount, 1);
  assert.deepEqual(idx.days[1].periods.map(p => p.id), ['night']);

  const day15 = workspaceDayTurns(fakeSession, '2026-12-15');
  assert.equal(day15.turns.length, 2);
  assert.equal(day15.prevDate, '2026-12-14');
  assert.equal(day15.nextDate, null);

  const day14 = workspaceDayTurns(fakeSession, '2026-12-14');
  assert.equal(day14.turns.length, 1);
  assert.equal(day14.prevDate, null);
  assert.equal(day14.nextDate, '2026-12-15');

  const liveProfile = readFileSync(new URL('../private/native-runtime/profiles/dsh-native.cordis.yml', import.meta.url), 'utf8');
  const simProfile = readFileSync(new URL('../private/native-dsh-20261202-w1dcifcd/harness/profiles/dsh-native.cordis.yml', import.meta.url), 'utf8');
  assert.match(liveProfile, /thresholdRatio:\s*0\.75/);
  assert.match(simProfile, /thresholdRatio:\s*0\.75/);
});

test('computeOperationAnalytics separates AI vs manual vs loop operations, doses, and post-action correctness scores', async () => {
  const {computeOperationAnalytics} = await import('../harness/goal-console/chart-activity.js');
  const MIN = 60_000;
  const now = Date.UTC(2026, 11, 16, 16, 0, 0);

  // Build synthetic CGM trajectory:
  // - Around now-180m: high BG 10.5 -> AI gives 1.5U -> smoothly lands at 6.5 (100 score!)
  // - Around now-120m: BG 6.2 -> Manual gives 3.0U -> drops to 3.5 hypo! (35 score!)
  // - Around now-60m: Loop SMB 0.2U at BG 7.8 -> stays 7.2
  const points = [];
  for (let m = 210; m >= 0; m -= 5) {
    const at = now - m * MIN;
    let bg = 7.0;
    if (m >= 180) bg = 10.5;
    else if (m >= 120) bg = 10.5 - ((180 - m) / 60) * 4.3; // 10.5 -> 6.2
    else if (m >= 80) bg = 6.2 - ((120 - m) / 40) * 2.7;   // 6.2 -> 3.5 (hypo!)
    else if (m >= 60) bg = 3.5 + ((80 - m) / 20) * 4.3;    // recovery -> 7.8
    else bg = 7.8 - ((60 - m) / 60) * 0.6;                 // 7.8 -> 7.2
    points.push({at, mmolL: Math.round(bg * 10) / 10});
  }

  const data = {
    actions: [
      {at: now - 180 * MIN, tool: 'aaps_bolus', parameters: {insulinU: 1.5}, status: 'succeeded', agent: '驯龙助手', operationId: 'cmd_1'},
      {at: now - 10 * MIN, tool: 'aaps_temp_target', parameters: {preset: 'HYPO'}, status: 'succeeded', agent: '驯龙助手', operationId: 'cmd_2'},
    ],
    otherActions: [],
  };
  const trend = {
    endAt: now,
    points,
    carbs: [],
    insulin: [
      // Duplicate mirror of AI bolus (must be deduplicated!)
      {at: now - 180 * MIN + 15_000, insulinU: 1.5, type: 'Bolus', operationId: 'cmd_1'},
      // Manual bolus
      {at: now - 120 * MIN, insulinU: 3.0, type: 'Bolus', actor: 'manual'},
      // Closed-loop SMB
      {at: now - 60 * MIN, insulinU: 0.2, type: 'SMB', actor: 'loop'},
    ],
    basal: [],
  };

  const res = computeOperationAnalytics(data, trend, null, {
    startAt: now - 4 * 3_600_000,
    endAt: now,
    targetLow: 4.0,
    targetHigh: 8.0,
  });

  assert.equal(res.actors.agent.ops, 2);
  assert.equal(res.actors.agent.doseU, 1.5);
  assert.equal(res.actors.manual.ops, 1);
  assert.equal(res.actors.manual.doseU, 3.0);
  assert.equal(res.actors.loop.ops, 1);
  assert.equal(res.actors.loop.doseU, 0.2);
  assert.equal(res.totalOps, 4);
  assert.equal(res.totalDoseU, 4.7);
  assert.equal(res.humanVsAi.agentOps, 2);
  assert.equal(res.humanVsAi.manualOps, 1);
  assert.equal(res.humanVsAi.agentOpPct, 67);
  assert.equal(res.humanVsAi.manualOpPct, 33);

  // AI high-BG bolus dropped 10.5 -> ~6.2 without hypo => high score (>= 88)
  assert.ok(res.scores.agent.score >= 88, `expected AI score >= 88, got ${res.scores.agent.score}`);
  assert.equal(res.scores.agent.pending, 1);
  // Manual bolus caused 3.5 hypo => low score (<= 40)
  assert.ok(res.scores.manual.score <= 40, `expected manual score <= 40, got ${res.scores.manual.score}`);
  assert.ok(res.scores.overall.score > 40 && res.scores.overall.score < 95);
});

test('renderRangeStatsCard surfaces CV % and IOB/COB summary pills cleanly', async () => {
  const makeNode = (tag, isText = false) => ({
    tagName: tag,
    isText,
    className: '',
    textContent: '',
    title: '',
    hidden: false,
    children: [],
    classList: {add(...cls) { this._set ??= new Set(); cls.forEach(c => this._set.add(c)); }},
    setAttribute() {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
  });
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: text => { const n = makeNode('#text', true); n.textContent = String(text); return n; },
  };
  try {
    const {renderRangeStatsCard} = await import('../harness/goal-console/device-panels.js');
    const host = makeNode('section');
    renderRangeStatsCard(host, {
      points: [{mmolL: 5.0}, {mmolL: 7.0}, {mmolL: 9.0}],
      hours: 8,
      rangeLow: 4.0,
      rangeHigh: 8.0,
      estimates: {iob: {value: 2.35}, cob: {value: 32}},
    });
    assert.equal(host.hidden, false);
    const flattenText = node => [node.textContent || '', ...(node.children || []).map(flattenText)].join(' ');
    const txt = flattenText(host);
    // Mean = 7.0, SD = sqrt((4+0+4)/3) = 1.633, CV = 23.3%
    assert.match(txt, /变异 CV\s+23\.3%/);
    assert.match(txt, /在效 IOB\s+2\.35 U/);
    assert.match(txt, /待吸收 COB\s+32 g/);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('frontend modules eliminate duplicate ?v= fetches, remove dead impact-* assets, and support mobile touch scrub', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(import.meta.dirname, '..');
  const uiDir = path.join(root, 'harness/goal-console');

  // 1. Dead files & AppleDouble junk removed
  assert.equal(fs.existsSync(path.join(uiDir, 'impact-panel.js')), false);
  for (const junk of ['._workspace.css', '._workspace.html', '._workspace.js']) {
    assert.equal(fs.existsSync(path.join(uiDir, junk)), false);
  }
  assert.equal(fs.existsSync(path.join(root, 'harness/src/._goal-instance-config.mjs')), false);
  const srv = fs.readFileSync(path.join(root, 'harness/src/goal-console.mjs'), 'utf8');
  assert.equal(srv.includes('/impact-panel.js'), false);

  // 2. Dead .impact-* CSS removed while .op-analytics-card & .btn-chip.primary-chip preserved
  const css = fs.readFileSync(path.join(uiDir, 'workspace.css'), 'utf8');
  assert.equal(css.includes('.event-impact-track'), false);
  assert.equal(css.includes('.impact-balance-bar'), false);
  assert.ok(css.includes('.op-analytics-card'));
  assert.ok(css.includes('.btn-chip.primary-chip'));
  assert.ok(css.includes('prefers-reduced-motion'));

  // 3. Zero duplicate versioned ES module fetches across HTML + JS
  const byModule = new Map();
  const record = (mod, ref) => {
    const clean = mod.replace(/^\.\//, '');
    if (!byModule.has(clean)) byModule.set(clean, new Set());
    byModule.get(clean).add(ref);
  };
  const html = fs.readFileSync(path.join(uiDir, 'workspace.html'), 'utf8');
  for (const m of html.matchAll(/(?:href|src)="(\.\/[^"?]+\.(?:js|css))(\?[^"]*)?"/g)) {
    record(m[1], m[1] + (m[2] || ''));
  }
  for (const f of fs.readdirSync(uiDir).filter(x => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(uiDir, f), 'utf8');
    for (const m of src.matchAll(/(?:from\s+|import\()\s*['"](\.\/[^'"?]+\.js)(\?[^'"]*)?['"]/g)) {
      record(m[1], m[1] + (m[2] || ''));
    }
  }
  for (const [mod, refs] of byModule.entries()) {
    assert.equal(refs.size, 1, `duplicate versioned fetches for ${mod}: ${[...refs].join(', ')}`);
  }

  // 4. Touch scrub enabled + offscreen base-layer cache + docked readout bar
  const chartJs = fs.readFileSync(path.join(uiDir, 'device-chart.js'), 'utf8');
  assert.equal(chartJs.includes("event.pointerType !== 'mouse') return;"), false);
  assert.ok(chartJs.includes('ottai-scrub-bar'));
  assert.ok(chartJs.includes('rebuildBaseLayer'));

  // 5. Mobile keyboard-open blur guard (prevent mid-tap composer shift when tapping #send) + stats pill dedup
  const wsJs = fs.readFileSync(path.join(uiDir, 'workspace.js'), 'utf8');
  assert.ok(wsJs.includes('composerPointerActive'));
  assert.ok(wsJs.includes('syncKeyboardOpenState'));
  assert.equal(
    /\$\('message'\)\?\.addEventListener\('blur',\s*\(\)\s*=>\s*\{\s*\$\('workspace'\)\?\.classList\.remove\('keyboard-open'\)/.test(wsJs),
    false,
    'must not synchronously remove keyboard-open on #message blur before tap/click completes',
  );
  assert.ok(css.includes('.ottai-hero:has(.ottai-hero-pills:not([hidden])) ~ .ottai-stats-card .ottai-stats-pills'));
  assert.ok(css.includes('.tlp-svg') && css.includes('.tlp-chip'));
});

test('session-timeline graphical preview extracts compact actions, receipt upgrades, and local CGM curve windows', async () => {
  const {
    extractTurnActions,
    extractTurnGlucoseFallback,
    sliceTurnGlucoseWindow,
    turnEntry,
  } = await import('../harness/goal-console/session-timeline.js');

  const at = Date.parse('2026-12-22T12:51:50Z');
  const turn = {
    id: 42,
    at,
    finishedAt: at + 25_000,
    items: [
      {id: 1, type: 'user', text: '再试一次', at},
      {id: 2, type: 'tool', name: 'read_goal_observation', at: at + 2000,
        output: '{"asOf":"2026-12-22T12:51:52Z","decisionContext":{"currentMmolL":10.4,"slopeMmolPerHour":2.1}}…'},
      {id: 3, type: 'tool', name: 'aaps_bolus', at: at + 5000, input: '{"insulinU":1.5}',
        output: '{"status":"pending","operationId":"cmd_abc"}'},
      {id: 4, type: 'tool', name: 'aaps_get_operation_status', at: at + 12000, input: '{"operationId":"cmd_abc"}',
        output: '{"status":"succeeded","operationId":"cmd_abc"}'},
      {id: 5, type: 'tool', name: 'aaps_temp_basal_percent', at: at + 14000, input: '{"percent":0,"durationMinutes":30}',
        output: '{"status":"blocked_by_bolus_infusion_busy","blocked":true}'},
      {id: 6, type: 'tool', name: 'set_next_wake', at: at + 18000,
        input: '{"conditions":[{"type":"time","afterMinutes":20}]}', output: '{"scheduled":true}'},
      {id: 7, type: 'assistant', text: '已补 1.5U', at: at + 24000},
    ],
  };

  const actions = extractTurnActions(turn);
  assert.deepEqual(
    actions.map(a => `${a.tone}:${a.text}:${a.state}`),
    ['bolus:1.5U:ok', 'basal-down:停基础 30m:fail', 'wake:20m:info'],
  );

  const quiet = extractTurnActions({id: 43, at, items: [
    {id: 1, type: 'monitor', text: '唤醒'},
    {id: 2, type: 'tool', name: 'set_next_wake', input: '{"conditions":[{"type":"time","afterMinutes":35}]}', output: '{"scheduled":true}'},
  ]});
  assert.deepEqual(quiet.map(a => `${a.tone}:${a.text}`), ['observe:观察', 'wake:35m']);

  const entry = turnEntry(turn, n => n);
  assert.equal(entry.kind, 'decision');
  assert.equal(entry.userBrief, '再试一次');
  assert.equal(entry.obsFallback?.currentMmolL, 10.4);
  assert.equal(entry.obsFallback?.slopePerHr, 2.1);

  // Live trend points take priority over fallback and slice [-60m, +20m]
  const livePts = [
    {at: at - 90 * 60_000, mmolL: 7.0},
    {at: at - 45 * 60_000, mmolL: 8.8},
    {at: at - 15 * 60_000, mmolL: 9.8},
    {at: at - 2 * 60_000, mmolL: 10.4},
    {at: at + 15 * 60_000, mmolL: 9.6},
    {at: at + 45 * 60_000, mmolL: 7.5},
  ];
  const winLive = sliceTurnGlucoseWindow(at, entry, {points: livePts, range: {minMmolL: 4, maxMmolL: 8}});
  assert.equal(winLive.points.length, 4);
  assert.equal(winLive.currentBg, 10.4);
  assert.equal(winLive.zone, 'high');

  // Outside live window -> synthesizes local curve from read_goal_observation fallback
  const winFallback = sliceTurnGlucoseWindow(at, entry, {points: [], range: {minMmolL: 4, maxMmolL: 8}});
  assert.equal(winFallback.currentBg, 10.4);
  assert.equal(winFallback.points.length, 2);
  assert.equal(extractTurnGlucoseFallback({items: []}), null);
});

import {
  DEFAULT_PREDICTION_PARAMS,
  computePredictedCurve,
  evaluateRollingWindows,
  extractBaseProfile,
  fitPredictionParams,
  normalizePredictionParams,
} from './glucose-prediction.js?v=21';

const HOUR = 3_600_000;
const MINUTE = 60_000;

const el = (tag, className, text) => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
};

const fmtSigned = (v, d = 2) => {
  if (!Number.isFinite(v)) return '—';
  const r = Number(v.toFixed(d));
  return (r > 0 ? '+' : '') + r.toFixed(d);
};

const QUICK_PROMPTS = [
  {label: '🔍 复盘今日偏差', text: '请结合近 24 小时预测与实测偏差，帮我复盘今天哪几个时段偏离最大、可能原因是什么；若偏差明显建议调参，请顺手读取手机 Profile 附上待确认修改提案。'},
  {label: '🎛️ 拟合最优系数并应用', text: '请运行自动拟合，看看怎么调整 ISF / CR / 基础率漂移最贴合今日曲线；若误差明显改善请应用本地系数，并读取手机 Profile 生成保守阻尼的配置修改提案供我确认。'},
  {label: '🍽️ 餐后偏高怎么调', text: '今天餐后实际血糖和预测不一致，帮我分析该调碳水比（CR）还是碳水吸收时长？若需微调手机 CR 请附上确认提案。'},
  {label: '🌙 夜间/空腹漂移检查', text: '帮我看下空腹/夜间无餐时段，预期曲线和实测有没有持续漂移，基础率需要微调吗？若需微调手机基础率请附上确认提案。'},
];

export function mountPredictPanel({root, api, apiMethod, formatTime, formatDateTime, onModelSaved}) {
  let currentWorkspaceId = null;
  let currentOverview = null;
  let currentDeviceProfile = null;
  let savedModel = {...DEFAULT_PREDICTION_PARAMS, history: []};
  let draftParams = {...DEFAULT_PREDICTION_PARAMS};
  let rangeHours = 8;
  let sessionMessages = [];
  let deviceProfileControl = {hasRelay: false, writable: false, writeMode: null, deviceId: null};
  let busyChat = false;
  let drawRaf = 0;
  const busyProposals = new Set();
  const pollTimers = new Map();

  function clearAllPollTimers() {
    for (const timer of pollTimers.values()) clearTimeout(timer);
    pollTimers.clear();
  }

  root.replaceChildren();
  const wrap = el('div', 'predict-studio');

  // 1. Live Comparison Chart Card
  const chartCard = el('section', 'predict-card');
  const chartHead = el('div', 'predict-card-head');
  const chartTitle = el('div', 'predict-title-group');
  chartTitle.append(el('strong', null, '预期 vs 实测血糖曲线'), el('small', 'predict-sub', '含未来 90 分钟推演'));
  const rangeSelect = el('select', 'predict-range-select');
  rangeSelect.setAttribute('aria-label', '预测对比时段');
  for (const [val, label] of [[3, '近 3 小时'], [8, '近 8 小时'], [24, '近 24 小时']]) {
    rangeSelect.add(new Option(label, String(val)));
  }
  rangeSelect.value = '8';
  chartHead.append(chartTitle, rangeSelect);

  const metricsBar = el('div', 'predict-metrics-bar');
  const canvas = el('canvas', 'predict-canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '实测血糖与预期计算曲线对比图');
  const chartLegend = el('div', 'predict-chart-legend');
  chartLegend.innerHTML =
    '<span class="pl-actual">实测曲线</span>' +
    '<span class="pl-saved">当前预期</span>' +
    '<span class="pl-draft" hidden>调参预览</span>' +
    '<span class="pl-future">未来 90 分</span>';
  const findingsBox = el('div', 'predict-findings');
  chartCard.append(chartHead, metricsBar, canvas, chartLegend, findingsBox);

  // 2. Interactive Calibration Sliders Card
  const tuneCard = el('section', 'predict-card');
  const tuneHead = el('div', 'predict-card-head');
  tuneHead.append(el('strong', null, '系数校准（拖动实时预览）'), el('span', 'predict-dirty-pill', '已修改未保存'));
  const dirtyPill = tuneHead.querySelector('.predict-dirty-pill');
  dirtyPill.hidden = true;

  const slidersGrid = el('div', 'predict-sliders');
  const sliderSpecs = [
    {key: 'isfMultiplier', label: '胰岛素效力', min: 0.5, max: 1.8, step: 0.05},
    {key: 'crMultiplier', label: '碳水比', min: 0.5, max: 1.8, step: 0.05},
    {key: 'basalDriftMmolPerHour', label: '基础漂移', min: -1.2, max: 1.2, step: 0.05},
    {key: 'carbAbsorptionMinutes', label: '碳水吸收', min: 90, max: 300, step: 15},
    {key: 'varianceScale', label: '置信带宽', min: 0.5, max: 2.0, step: 0.05},
  ];
  const sliderEls = {};
  for (const spec of sliderSpecs) {
    const row = el('label', 'predict-slider-row');
    const top = el('div', 'predict-slider-top');
    const nameEl = el('span', null, spec.label);
    const valEl = el('output', 'predict-slider-val', '');
    top.append(nameEl, valEl);
    const input = el('input');
    input.type = 'range';
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    input.oninput = () => {
      draftParams = normalizePredictionParams({...draftParams, [spec.key]: Number(input.value)});
      updateSliderOutputs();
      scheduleDraw();
    };
    row.append(top, input);
    slidersGrid.append(row);
    sliderEls[spec.key] = {input, valEl};
  }

  const tuneActions = el('div', 'predict-tune-actions');
  const fitBtn = el('button', 'btn-chip primary-chip', '✨ 一键自动拟合');
  fitBtn.type = 'button';
  const saveBtn = el('button', 'btn-chip', '保存并同步助手');
  saveBtn.type = 'button';
  const resetBtn = el('button', 'btn-chip', '恢复默认');
  resetBtn.type = 'button';
  tuneActions.append(fitBtn, saveBtn, resetBtn);
  const tuneStatus = el('p', 'predict-status muted-note');

  const historyDetails = el('details', 'predict-history');
  historyDetails.append(el('summary', null, '系数调整记录'));
  const historyList = el('ul', 'predict-history-list');
  historyDetails.append(historyList);

  tuneCard.append(tuneHead, slidersGrid, tuneActions, tuneStatus, historyDetails);

  // 3. Dedicated Predict Review Conversation Card ("predict 曲线的会话")
  const chatCard = el('section', 'predict-card predict-chat-card');
  const chatHead = el('div', 'predict-card-head');
  const chatTitle = el('div', 'predict-title-group');
  chatTitle.append(el('strong', null, '💬 曲线复盘会话'), el('small', 'predict-sub', '探讨偏差原因 · AI 模拟并应用系数'));
  const clearChatBtn = el('button', 'btn-chip', '清空对话');
  clearChatBtn.type = 'button';
  chatHead.append(chatTitle, clearChatBtn);

  const chatThread = el('div', 'predict-chat-thread');
  chatThread.setAttribute('aria-live', 'polite');

  const chipsWrap = el('div', 'predict-chat-chips');
  for (const item of QUICK_PROMPTS) {
    const chip = el('button', 'predict-chip', item.label);
    chip.type = 'button';
    chip.onclick = () => void sendChatMessage(item.text);
    chipsWrap.append(chip);
  }

  const chatForm = el('form', 'predict-chat-form');
  const chatInput = el('textarea', 'predict-chat-input');
  chatInput.rows = 2;
  chatInput.maxLength = 1500;
  chatInput.placeholder = '输入今日复盘问题（例如：中午吃了火锅延迟升糖，帮我调一下吸收时长和 ISF）…';
  const chatBar = el('div', 'predict-chat-bar');
  const chatStatus = el('span', 'predict-chat-status muted-note');
  const chatSend = el('button', 'btn-chip primary-chip', '发送');
  chatSend.type = 'submit';
  chatBar.append(chatStatus, chatSend);
  chatForm.append(chatInput, chatBar);

  chatCard.append(chatHead, chatThread, chipsWrap, chatForm);
  wrap.append(chartCard, tuneCard, chatCard);
  root.append(wrap);

  function isDraftDirty() {
    const s = normalizePredictionParams(savedModel);
    const d = normalizePredictionParams(draftParams);
    return s.isfMultiplier !== d.isfMultiplier ||
      s.crMultiplier !== d.crMultiplier ||
      s.basalDriftMmolPerHour !== d.basalDriftMmolPerHour ||
      s.carbAbsorptionMinutes !== d.carbAbsorptionMinutes ||
      s.varianceScale !== d.varianceScale;
  }

  function updateSliderOutputs() {
    const base = extractBaseProfile(currentOverview?.profile, currentDeviceProfile);
    const d = normalizePredictionParams(draftParams);
    sliderEls.isfMultiplier.input.value = String(d.isfMultiplier);
    sliderEls.isfMultiplier.valEl.textContent = `${d.isfMultiplier.toFixed(2)}×（约 ${(base.isfMmolPerU * d.isfMultiplier).toFixed(2)} mmol/L/U）`;
    sliderEls.crMultiplier.input.value = String(d.crMultiplier);
    sliderEls.crMultiplier.valEl.textContent = `${d.crMultiplier.toFixed(2)}×（约 ${(base.crGPerU * d.crMultiplier).toFixed(1)} g/U）`;
    sliderEls.basalDriftMmolPerHour.input.value = String(d.basalDriftMmolPerHour);
    sliderEls.basalDriftMmolPerHour.valEl.textContent = `${fmtSigned(d.basalDriftMmolPerHour, 2)} /h`;
    sliderEls.carbAbsorptionMinutes.input.value = String(d.carbAbsorptionMinutes);
    sliderEls.carbAbsorptionMinutes.valEl.textContent = `${d.carbAbsorptionMinutes} 分钟`;
    sliderEls.varianceScale.input.value = String(d.varianceScale);
    sliderEls.varianceScale.valEl.textContent = `${d.varianceScale.toFixed(2)}×`;

    const dirty = isDraftDirty();
    dirtyPill.hidden = !dirty;
    saveBtn.classList.toggle('primary-chip', dirty);
    const draftLegend = chartLegend.querySelector('.pl-draft');
    if (draftLegend) draftLegend.hidden = !dirty;
  }

  function renderHistory() {
    const rows = Array.isArray(savedModel?.history) ? [...savedModel.history].reverse().slice(0, 8) : [];
    historyDetails.hidden = !rows.length;
    historyList.replaceChildren(...rows.map(item => {
      const p = item.params ?? {};
      const maeNote = item.maeBefore != null && item.maeAfter != null
        ? ` · MAE ${item.maeBefore}→${item.maeAfter}`
        : '';
      const timeStr = item.at ? formatDateTime(Date.parse(item.at)) : '';
      return el('li', null, `${timeStr} · ISF ${p.isfMultiplier ?? 1}× / CR ${p.crMultiplier ?? 1}× / 基础 ${fmtSigned(p.basalDriftMmolPerHour ?? 0, 2)}${maeNote}（${item.reason || item.by || '校准'}）`);
    }));
  }

  function syncModelFromResponse(nextModel, statusMsg) {
    if (!nextModel) return;
    savedModel = nextModel;
    draftParams = normalizePredictionParams(savedModel);
    updateSliderOutputs();
    renderHistory();
    scheduleDraw();
    onModelSaved?.(savedModel);
    if (statusMsg) chatStatus.textContent = statusMsg;
  }

  async function pollProposalStatus(proposalId, attempt = 0) {
    if (!currentWorkspaceId || !proposalId) return;
    const wsId = currentWorkspaceId;
    if (pollTimers.has(proposalId)) {
      clearTimeout(pollTimers.get(proposalId));
      pollTimers.delete(proposalId);
    }
    try {
      const res = await api(`native-workspaces/${encodeURIComponent(wsId)}/predict-session/profile-status`, {proposalId});
      if (currentWorkspaceId !== wsId) return;
      if (Array.isArray(res.messages)) sessionMessages = res.messages;
      if (res.updatedModel) {
        syncModelFromResponse(res.updatedModel, '✓ 手机配置已生效并同步倍率');
      } else if (res.status === 'succeeded') {
        chatStatus.textContent = '✓ 手机 Profile 已生效';
      } else if (res.status === 'failed') {
        chatStatus.textContent = '手机配置执行未成功：' + (res.proposal?.receipt || '请检查手机连接');
      }
      renderChat();
      if (res.status === 'submitted' && attempt < 14) {
        const t = setTimeout(() => void pollProposalStatus(proposalId, attempt + 1), 2500);
        pollTimers.set(proposalId, t);
      }
    } catch {
      if (currentWorkspaceId === wsId && attempt < 6) {
        const t = setTimeout(() => void pollProposalStatus(proposalId, attempt + 1), 3500);
        pollTimers.set(proposalId, t);
      }
    }
  }

  function resumePendingProposalPolls() {
    for (const m of sessionMessages) {
      if (!Array.isArray(m.actions)) continue;
      for (const a of m.actions) {
        const p = a?.proposal;
        if (p?.id && p.status === 'submitted' && !pollTimers.has(p.id)) {
          void pollProposalStatus(p.id, 0);
        }
      }
    }
  }

  async function handleApplyProposal(proposalId) {
    if (!currentWorkspaceId || !proposalId || busyProposals.has(proposalId)) return;
    const wsId = currentWorkspaceId;
    busyProposals.add(proposalId);
    chatStatus.textContent = '正在提交配置修改到中转站…';
    renderChat();
    try {
      const res = await api(`native-workspaces/${encodeURIComponent(wsId)}/predict-session/apply-profile`, {proposalId});
      if (currentWorkspaceId !== wsId) return;
      if (Array.isArray(res.messages)) sessionMessages = res.messages;
      chatStatus.textContent = '已提交，等待手机回执…';
      renderChat();
      if (res.status === 'submitted') {
        const t = setTimeout(() => void pollProposalStatus(proposalId, 0), 1800);
        pollTimers.set(proposalId, t);
      }
    } catch (err) {
      chatStatus.textContent = '下发失败：' + (err?.message || '未知错误');
      renderChat();
    } finally {
      busyProposals.delete(proposalId);
      renderChat();
    }
  }

  async function handleDismissProposal(proposalId) {
    if (!currentWorkspaceId || !proposalId || busyProposals.has(proposalId)) return;
    const wsId = currentWorkspaceId;
    busyProposals.add(proposalId);
    try {
      const res = await api(`native-workspaces/${encodeURIComponent(wsId)}/predict-session/dismiss-profile`, {proposalId});
      if (currentWorkspaceId !== wsId) return;
      if (Array.isArray(res.messages)) sessionMessages = res.messages;
      chatStatus.textContent = '已忽略本次手机配置修改建议。';
    } catch (err) {
      chatStatus.textContent = '操作失败：' + (err?.message || '未知错误');
    } finally {
      busyProposals.delete(proposalId);
      renderChat();
    }
  }

  function renderProposalCard(proposal) {
    const status = proposal.status || 'pending_confirmation';
    const card = el('div', 'predict-proposal-card is-' + status);

    const head = el('div', 'predict-proposal-head');
    const titleWrap = el('div', 'predict-proposal-title-wrap');
    titleWrap.append(el('strong', 'predict-proposal-title', '手机 Profile 变更提案'));
    const metaParts = [proposal.profileName, proposal.platform && proposal.platform !== 'unknown' ? proposal.platform : null].filter(Boolean);
    if (metaParts.length) {
      titleWrap.append(el('span', 'predict-proposal-meta', metaParts.join(' · ')));
    }
    const statusMap = {
      pending_confirmation: '待确认下发',
      submitted: '等待手机执行…',
      succeeded: '✓ 手机已生效',
      failed: '执行失败',
      dismissed: '已忽略',
    };
    const badge = el('span', 'predict-proposal-badge is-' + status, statusMap[status] || status);
    head.append(titleWrap, badge);
    card.append(head);

    if (proposal.reason) {
      card.append(el('p', 'predict-proposal-reason', proposal.reason));
    }

    if (Array.isArray(proposal.diffs) && proposal.diffs.length) {
      const groups = el('div', 'predict-proposal-groups');
      const shortNames = {isf: 'ISF 敏感度', ic: 'CR 碳水比', basal: '基础率'};
      for (const diff of proposal.diffs) {
        const segs = Array.isArray(diff.segments) ? diff.segments : [];
        if (!segs.length) continue;
        const group = el('div', 'predict-proposal-group');
        const name = shortNames[diff.field] || diff.label.split(' ')[0];

        if (segs.length === 1 && !diff.scheduleChanged) {
          const seg = segs[0];
          const row = el('div', 'pp-row is-single');
          const left = el('span', 'pp-label', `${name}`);
          const right = el('span', 'pp-val-wrap');
          right.append(
            el('span', 'pp-old', seg.beforeDisplay),
            el('span', 'pp-arrow', '→'),
            el('strong', 'pp-new', seg.afterDisplay),
            el('span', 'pp-unit', diff.unit),
            el('span', 'pp-delta ' + (seg.deltaPct > 0 ? 'is-up' : seg.deltaPct < 0 ? 'is-down' : ''), `${seg.deltaPct > 0 ? '+' : ''}${seg.deltaPct}%`),
          );
          row.append(left, right);
          group.append(row);
        } else {
          const allSamePct = !diff.scheduleChanged && segs.every(s => Math.abs(s.deltaPct - segs[0].deltaPct) < 0.2 && s.segmentChange !== 'unchanged');
          const gHead = el('div', 'pp-group-head');
          const titleWrap = el('span', 'pp-head-left');
          const titleSpan = el('span', 'pp-label', `${name} `);
          titleSpan.append(el('span', 'pp-unit', `(${diff.unit})`));
          titleWrap.append(titleSpan);
          if (diff.scheduleChanged) {
            titleWrap.append(el('span', 'pp-seg-tag is-split', '调整分段'));
          }
          gHead.append(titleWrap);
          if (allSamePct) {
            const pct = segs[0].deltaPct;
            gHead.append(el('span', 'pp-delta ' + (pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : ''), `${pct > 0 ? '+' : ''}${pct}%`));
          }
          group.append(gHead);
          for (const seg of segs) {
            const row = el('div', 'pp-row is-seg' + (seg.segmentChange === 'unchanged' ? ' is-unchanged' : ''));
            const timeWrap = el('span', 'pp-time-wrap');
            timeWrap.append(el('span', 'pp-time', seg.time));
            if (seg.segmentChange === 'added') {
              timeWrap.append(el('span', 'pp-seg-tag is-added', '新段'));
            }
            const right = el('span', 'pp-val-wrap');
            if (seg.segmentChange === 'unchanged') {
              right.append(
                el('span', 'pp-old', seg.afterDisplay),
                el('span', 'pp-unchanged-lbl', '不变'),
              );
            } else {
              right.append(
                el('span', 'pp-old', seg.beforeDisplay),
                el('span', 'pp-arrow', '→'),
                el('strong', 'pp-new', seg.afterDisplay),
              );
              if (!allSamePct && Math.abs(seg.deltaPct) >= 0.5) {
                right.append(el('span', 'pp-delta ' + (seg.deltaPct > 0 ? 'is-up' : seg.deltaPct < 0 ? 'is-down' : ''), `${seg.deltaPct > 0 ? '+' : ''}${seg.deltaPct}%`));
              }
            }
            row.append(timeWrap, right);
            group.append(row);
          }
          if (Array.isArray(diff.removedTimes) && diff.removedTimes.length) {
            group.append(el('div', 'pp-removed-note', `合并移除原分段：${diff.removedTimes.join('、')}`));
          }
        }
        groups.append(group);
      }
      card.append(groups);
    }

    if (Array.isArray(proposal.warnings) && proposal.warnings.length && status !== 'dismissed') {
      const warnList = el('div', 'predict-proposal-warns');
      for (const w of proposal.warnings) {
        warnList.append(el('div', 'predict-proposal-warn', '· ' + w));
      }
      card.append(warnList);
    }

    if (proposal.receipt && status !== 'pending_confirmation' && status !== 'dismissed') {
      const rec = el('div', 'predict-proposal-receipt is-' + status);
      const cmdNote = proposal.commandId ? `（${proposal.commandId}）` : '';
      rec.textContent = proposal.receipt + cmdNote;
      card.append(rec);
    }

    if (proposal.modelSynced && proposal.modelAfterSync) {
      const m = proposal.modelAfterSync;
      card.append(el(
        'div',
        'predict-proposal-sync',
        `✓ 已自动复位本地预测倍率（ISF ${Number(m.isfMultiplier).toFixed(2)}× · CR ${Number(m.crMultiplier).toFixed(2)}× · 基础漂移 ${fmtSigned(m.basalDriftMmolPerHour, 2)}/h），避免重复叠加`,
      ));
    }

    if (status === 'pending_confirmation' || status === 'failed') {
      const foot = el('div', 'predict-proposal-foot');
      if (deviceProfileControl.writable) {
        const isBusy = busyProposals.has(proposal.id);
        const applyBtn = el('button', 'btn-chip primary-chip', isBusy ? '正在下发…' : (status === 'failed' ? '重试下发到手机' : '确认下发到手机'));
        applyBtn.type = 'button';
        applyBtn.disabled = isBusy;
        applyBtn.onclick = () => void handleApplyProposal(proposal.id);

        const ignoreBtn = el('button', 'btn-chip', '忽略');
        ignoreBtn.type = 'button';
        ignoreBtn.disabled = isBusy;
        ignoreBtn.onclick = () => void handleDismissProposal(proposal.id);

        foot.append(applyBtn, ignoreBtn);
      } else {
        foot.append(el('span', 'predict-proposal-readonly', '当前工作区未开放手机写入权限（只读模式），请手动在手机 App 参照上述数值调整。'));
      }
      card.append(foot);
    } else if (status === 'submitted') {
      const foot = el('div', 'predict-proposal-foot');
      const refreshBtn = el('button', 'btn-chip', '刷新执行回执');
      refreshBtn.type = 'button';
      refreshBtn.onclick = () => void pollProposalStatus(proposal.id, 0);
      foot.append(refreshBtn);
      card.append(foot);
    }

    return card;
  }

  function renderChat() {
    if (!sessionMessages.length) {
      chatThread.replaceChildren(el('p', 'predict-chat-empty', '点下方快捷提问，或直接说偏差原因让 AI 调参。'));
      return;
    }
    chatThread.replaceChildren(...sessionMessages.map(m => {
      const bubble = el('div', 'predict-msg is-' + (m.role === 'user' ? 'user' : 'assistant'));
      bubble.append(el('div', 'predict-msg-body', m.content || ''));
      if (Array.isArray(m.actions) && m.actions.length) {
        const normalActions = m.actions.filter(a => !a?.proposal);
        const proposalActions = m.actions.filter(a => a?.proposal);
        if (normalActions.length) {
          const pills = el('div', 'predict-msg-actions');
          for (const a of normalActions) {
            pills.append(el('span', 'predict-action-pill', '✓ ' + (a.summary || a.tool)));
          }
          bubble.append(pills);
        }
        for (const a of proposalActions) {
          bubble.append(renderProposalCard(a.proposal));
        }
      }
      return bubble;
    }));
    chatThread.scrollTop = chatThread.scrollHeight;
  }

  function drawChart() {
    const trend = currentOverview?.trend;
    const pts = Array.isArray(trend?.points) ? trend.points : [];
    const endAt = trend?.endAt ?? Date.now();
    const startAt = endAt - rangeHours * HOUR;
    const futureMin = 90;
    const futureEndAt = endAt + futureMin * MINUTE;
    const visiblePts = pts.filter(p => p.at >= startAt && p.at <= endAt);

    const common = {
      points: pts,
      insulin: trend?.insulin ?? [],
      basal: trend?.basal ?? [],
      carbs: trend?.carbs ?? [],
      profile: currentOverview?.profile ?? null,
      deviceProfile: currentDeviceProfile,
      windowStartAt: startAt,
      endAt,
      futureMinutes: futureMin,
    };

    const savedCurve = computePredictedCurve({...common, params: savedModel});
    const dirty = isDraftDirty();
    const draftCurve = dirty ? computePredictedCurve({...common, params: draftParams}) : savedCurve;

    const rolling24 = evaluateRollingWindows({
      points: pts,
      insulin: trend?.insulin ?? [],
      basal: trend?.basal ?? [],
      carbs: trend?.carbs ?? [],
      profile: currentOverview?.profile ?? null,
      deviceProfile: currentDeviceProfile,
      params: dirty ? draftParams : savedModel,
    });

    const f60 = draftCurve.futurePoints.find(p => p.at >= endAt + 55 * MINUTE) ?? draftCurve.futurePoints.at(-1);
    const biasText = rolling24.bias != null
      ? (rolling24.bias > 0.25 ? `偏高 ${fmtSigned(rolling24.bias, 1)}` : rolling24.bias < -0.25 ? `偏低 ${fmtSigned(rolling24.bias, 1)}` : `贴合 ${fmtSigned(rolling24.bias, 1)}`)
      : '—';
    const cats = rolling24.categories ?? {};
    const subParts = [];
    if (cats.fasting) subParts.push(`基础/空腹 ${fmtSigned(cats.fasting.bias, 1)}`);
    if (cats.correction) subParts.push(`校正后 ${fmtSigned(cats.correction.bias, 1)}`);
    if (cats.postMeal) subParts.push(`餐后 ${fmtSigned(cats.postMeal.bias, 1)}`);

    metricsBar.replaceChildren(
      el('div', 'predict-kpi', ''),
      el('div', 'predict-kpi', ''),
      el('div', 'predict-kpi', ''),
    );
    metricsBar.replaceChildren(
      el('div', 'predict-kpi', ''),
      el('div', 'predict-kpi', ''),
      el('div', 'predict-kpi', ''),
    );
    metricsBar.children[0].append(el('small', null, '误差 MAE'), el('b', null, rolling24.mae != null ? `±${rolling24.mae.toFixed(1)}` : '—'));
    metricsBar.children[1].append(el('small', null, '90% 覆盖'), el('b', null, rolling24.coverage90 != null ? `${Math.round(rolling24.coverage90 * 100)}%` : '—'));
    metricsBar.children[2].append(el('small', null, '+1h 预期'), el('b', null, f60 ? `${f60.mmolL.toFixed(1)}±${(f60.stdMmolL ?? 0.8).toFixed(1)}` : '—'));

    // Visual-first diagnostics: Calibration Gauge Bars + 4-Period Bias Mini Bar Chart (minimal text!)
    const vizWrap = el('div', 'predict-viz-grid');

    // Left: Calibration coverage visual gauge (68% & 90% target ticks)
    const covCard = el('div', 'predict-mini-card');
    covCard.append(el('span', 'predict-mini-title', '置信带准确度'));
    const mkGauge = (label, actualFrac, targetPct) => {
      const pct = actualFrac != null ? Math.round(actualFrac * 100) : 0;
      const diff = Math.abs(pct - targetPct);
      const cls = actualFrac == null ? 'is-muted' : diff <= 12 ? 'is-good' : diff <= 24 ? 'is-warn' : 'is-bad';
      const row = el('div', 'pgauge-row');
      const head = el('div', 'pgauge-head');
      head.append(el('span', null, label), el('b', null, actualFrac != null ? `${pct}%` : '—'));
      const bar = el('div', 'pgauge-track');
      const fill = el('div', 'pgauge-fill ' + cls);
      fill.style.width = `${Math.min(100, pct)}%`;
      const mark = el('i', 'pgauge-target');
      mark.style.left = `${targetPct}%`;
      mark.title = `理想 ${targetPct}%`;
      bar.append(fill, mark);
      row.append(head, bar);
      return row;
    };
    covCard.append(
      mkGauge('90% 区间', rolling24.coverage90, 90),
      mkGauge('68% 区间', rolling24.coverage68, 68),
    );
    const tele = currentOverview?.predictionTelemetry;
    if (tele && tele.totalRecorded > 0) {
      const tag = el('small', 'predict-mini-foot', `留存 ${tele.totalRecorded} · 已核验 ${tele.resolved30m}`);
      covCard.append(tag);
    }

    // Right: 4-period circadian diverging mini bar chart (up=actual higher, down=actual lower)
    const perCard = el('div', 'predict-mini-card');
    perCard.append(el('span', 'predict-mini-title', '分时段偏差（高↑ / 低↓）'));
    const per = rolling24.byPeriod ?? {};
    const barsWrap = el('div', 'pperiod-bars');
    for (const [label, bucket] of [['夜', per.night], ['早', per.morning], ['午', per.afternoon], ['晚', per.evening]]) {
      const col = el('div', 'pperiod-col');
      const bias = bucket?.bias ?? null;
      const clamped = bias != null ? Math.max(-2.5, Math.min(2.5, bias)) : 0;
      const hPct = Math.round((Math.abs(clamped) / 2.5) * 46);
      const track = el('div', 'pperiod-track');
      const bar = el('div', 'pperiod-bar ' + (clamped >= 0 ? 'is-high' : 'is-low'));
      bar.style.height = bias != null ? `${Math.max(4, hPct)}%` : '0%';
      if (clamped >= 0) bar.style.bottom = '50%';
      else bar.style.top = '50%';
      track.append(bar);
      col.title = bias != null ? `${label}：${fmtSigned(bias, 1)} mmol/L` : `${label}：无数据`;
      col.append(
        el('small', 'pperiod-val', bias != null ? fmtSigned(bias, 1) : '—'),
        track,
        el('span', 'pperiod-lbl', label),
      );
      barsWrap.append(col);
    }
    perCard.append(barsWrap);
    vizWrap.append(covCard, perCard);
    findingsBox.replaceChildren(vizWrap);

    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.font = '11px "Sweet Kai", KaiTi, serif';
    ctx.textBaseline = 'middle';

    const left = 36, right = rect.width - 14, top = 12, bottom = rect.height - 22;
    const totalMs = futureEndAt - startAt;
    const x = at => left + ((at - startAt) / totalMs) * (right - left);

    const allVals = [
      ...visiblePts.map(p => p.mmolL),
      ...savedCurve.replayPoints.map(p => p.mmolL),
      ...savedCurve.futurePoints.map(p => p.mmolL),
      ...(dirty ? draftCurve.replayPoints.map(p => p.mmolL) : []),
      ...(dirty ? draftCurve.futurePoints.map(p => p.mmolL) : []),
    ];
    const upper = Math.max(10, Math.ceil(Math.max(...allVals, 10) / 5) * 5);
    const y = v => bottom - (v / upper) * (bottom - top);

    // Future shaded region
    const nowX = x(endAt);
    ctx.fillStyle = 'rgba(217, 119, 6, 0.05)';
    ctx.fillRect(nowX, top, right - nowX, bottom - top);

    // Target band 4–8
    ctx.fillStyle = '#edf5ef';
    ctx.fillRect(left, y(8), nowX - left, y(4) - y(8));

    // Grid
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const tick = (upper * i) / 4;
      const ly = y(tick);
      ctx.strokeStyle = '#e3ebe5';
      ctx.beginPath(); ctx.moveTo(left, ly); ctx.lineTo(right, ly); ctx.stroke();
      ctx.fillStyle = '#53675d';
      ctx.fillText(String(Math.round(tick * 10) / 10), left - 4, ly);
    }

    // "Now" divider
    ctx.save();
    ctx.strokeStyle = '#9aaea3';
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(nowX, top); ctx.lineTo(nowX, bottom); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#5c7267';
    ctx.textAlign = 'center';
    ctx.fillText('现在', nowX, top + 6);
    ctx.restore();

    const drawSeries = (arr, stroke, dash, lineWidth = 1.8) => {
      if (!arr || arr.length < 2) return;
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.setLineDash(dash);
      ctx.beginPath();
      for (let i = 0; i < arr.length; i++) {
        if (i === 0 || arr[i].at - arr[i - 1].at > 20 * MINUTE) ctx.moveTo(x(arr[i].at), y(arr[i].mmolL));
        else ctx.lineTo(x(arr[i].at), y(arr[i].mmolL));
      }
      ctx.stroke();
      ctx.restore();
    };

    const drawBand = (arr, lowKey, highKey, fill) => {
      if (!arr || arr.length < 2) return;
      ctx.save();
      ctx.fillStyle = fill;
      ctx.beginPath();
      for (let i = 0; i < arr.length; i++) {
        const hi = Math.min(upper, arr[i][highKey] ?? arr[i].mmolL);
        if (i === 0) ctx.moveTo(x(arr[i].at), y(hi));
        else ctx.lineTo(x(arr[i].at), y(hi));
      }
      for (let i = arr.length - 1; i >= 0; i--) {
        const lo = Math.max(2.0, arr[i][lowKey] ?? arr[i].mmolL);
        ctx.lineTo(x(arr[i].at), y(lo));
      }
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };

    const activeCurve = dirty ? draftCurve : savedCurve;
    const bandColor = dirty ? '37, 99, 235' : '217, 119, 6';
    const fArr = activeCurve.futurePoints;
    if (fArr && fArr.length >= 2) {
      const fEndX = x(fArr.at(-1).at);
      const grad = ctx.createLinearGradient(nowX, 0, Math.max(nowX + 1, fEndX), 0);
      grad.addColorStop(0, `rgba(${bandColor}, 0.22)`);
      grad.addColorStop(1, `rgba(${bandColor}, 0.06)`);
      drawBand(fArr, 'low68', 'high68', grad);
      ctx.save();
      ctx.strokeStyle = `rgba(${bandColor}, 0.55)`;
      ctx.lineWidth = 1.05;
      ctx.setLineDash([2.5, 2.5]);
      for (const boundKey of ['high68', 'low68']) {
        ctx.beginPath();
        for (let i = 0; i < fArr.length; i++) {
          const val = Math.max(2.0, Math.min(upper, fArr[i][boundKey] ?? fArr[i].mmolL));
          if (i === 0) ctx.moveTo(x(fArr[i].at), y(val));
          else ctx.lineTo(x(fArr[i].at), y(val));
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // Actual CGM
    drawSeries(visiblePts, '#217361', [], 2.1);
    // Saved predicted replay + future
    drawSeries(savedCurve.replayPoints, '#d97706', [5, 4], 1.65);
    drawSeries(savedCurve.futurePoints, '#d97706', [3, 3], 1.75);
    // Draft preview curve (when tweaking sliders or after auto-fit preview)
    if (dirty) {
      drawSeries(draftCurve.replayPoints, '#2563eb', [6, 3], 1.9);
      drawSeries(draftCurve.futurePoints, '#2563eb', [3, 3], 2.0);
    }

    // Endpoint label on future curve
    const activeFutureEnd = (dirty ? draftCurve : savedCurve).futurePoints.at(-1);
    if (activeFutureEnd) {
      const ex = x(activeFutureEnd.at);
      const ey = y(activeFutureEnd.mmolL);
      const col = dirty ? '#2563eb' : '#d97706';
      ctx.save();
      ctx.beginPath(); ctx.arc(ex, ey, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = '#fff'; ctx.fill(); ctx.strokeStyle = col; ctx.lineWidth = 1.8; ctx.stroke();
      ctx.fillStyle = col;
      ctx.textAlign = 'right';
      ctx.fillText(activeFutureEnd.mmolL.toFixed(1), ex - 5, Math.max(top + 8, ey - 8));
      ctx.restore();
    }

    // X-axis ticks
    ctx.fillStyle = '#53675d';
    const xTicks = [startAt, startAt + (endAt - startAt) / 2, endAt, futureEndAt];
    for (let i = 0; i < xTicks.length; i++) {
      ctx.textAlign = i === 0 ? 'left' : i === xTicks.length - 1 ? 'right' : 'center';
      ctx.fillText(formatTime(xTicks[i]), x(xTicks[i]), rect.height - 9);
    }
  }

  function scheduleDraw() {
    if (drawRaf) return;
    drawRaf = requestAnimationFrame(() => { drawRaf = 0; drawChart(); });
  }

  rangeSelect.onchange = () => {
    rangeHours = Number(rangeSelect.value) || 8;
    scheduleDraw();
  };

  fitBtn.onclick = () => {
    const trend = currentOverview?.trend;
    if (!trend?.points?.length) {
      tuneStatus.textContent = '暂无足够血糖数据用于拟合。';
      return;
    }
    const fit = fitPredictionParams({
      points: trend.points,
      insulin: trend.insulin ?? [],
      basal: trend.basal ?? [],
      carbs: trend.carbs ?? [],
      profile: currentOverview?.profile ?? null,
      deviceProfile: currentDeviceProfile,
      currentParams: savedModel,
    });
    draftParams = {...fit.recommendedParams};
    updateSliderOutputs();
    scheduleDraw();
    tuneStatus.textContent = fit.summary + (fit.improved ? '（蓝线为预览效果，点「保存并同步助手」即可生效）' : '');
  };

  resetBtn.onclick = () => {
    draftParams = {...DEFAULT_PREDICTION_PARAMS};
    updateSliderOutputs();
    scheduleDraw();
    tuneStatus.textContent = '已重置为默认基准系数（1.0×），点「保存并同步助手」即可应用。';
  };

  saveBtn.onclick = async () => {
    if (!currentWorkspaceId) return;
    saveBtn.disabled = true;
    tuneStatus.textContent = '正在保存系数并同步给工作区助手…';
    try {
      const trend = currentOverview?.trend;
      const before = trend?.points?.length ? evaluateRollingWindows({
        points: trend.points, insulin: trend.insulin ?? [], basal: trend.basal ?? [], carbs: trend.carbs ?? [],
        profile: currentOverview?.profile ?? null, deviceProfile: currentDeviceProfile, params: savedModel,
      }) : null;
      const after = trend?.points?.length ? evaluateRollingWindows({
        points: trend.points, insulin: trend.insulin ?? [], basal: trend.basal ?? [], carbs: trend.carbs ?? [],
        profile: currentOverview?.profile ?? null, deviceProfile: currentDeviceProfile, params: draftParams,
      }) : null;
      const res = await apiMethod('PUT', `native-workspaces/${encodeURIComponent(currentWorkspaceId)}/prediction-model`, {
        ...draftParams,
        maeBefore: before?.mae ?? undefined,
        maeAfter: after?.mae ?? undefined,
        reason: '曲线复盘面板手动校准',
      });
      savedModel = res.model;
      draftParams = normalizePredictionParams(savedModel);
      updateSliderOutputs();
      renderHistory();
      scheduleDraw();
      tuneStatus.textContent = '✓ 已保存并同步至主图表与守护助手。';
      onModelSaved?.(savedModel);
    } catch (err) {
      tuneStatus.textContent = '保存失败：' + (err?.message || '未知错误');
    } finally {
      saveBtn.disabled = false;
    }
  };

  async function sendChatMessage(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text || !currentWorkspaceId || busyChat) return;
    busyChat = true;
    chatSend.disabled = true;
    chatStatus.textContent = 'AI 正在分析今日预测偏差与操作历史…';
    const optimistic = [...sessionMessages, {role: 'user', content: text, at: Date.now()}];
    sessionMessages = optimistic;
    renderChat();
    try {
      const res = await api(`native-workspaces/${encodeURIComponent(currentWorkspaceId)}/predict-session`, {message: text});
      sessionMessages = res.messages ?? sessionMessages;
      if (res.deviceProfileControl) deviceProfileControl = res.deviceProfileControl;
      if (res.updatedModel) {
        syncModelFromResponse(res.updatedModel);
      }
      const hasNewProposal = Array.isArray(res.actions) && res.actions.some(a => a?.proposal);
      renderChat();
      chatStatus.textContent = hasNewProposal
        ? '✓ 已生成手机调参确认卡'
        : (res.updatedModel ? '✓ AI 已更新预测系数并重绘曲线' : '');
    } catch (err) {
      chatStatus.textContent = '复盘失败：' + (err?.message || '模型暂时不可用');
    } finally {
      busyChat = false;
      chatSend.disabled = false;
    }
  }

  chatForm.onsubmit = event => {
    event.preventDefault();
    const text = chatInput.value.trim();
    if (!text) return;
    chatInput.value = '';
    void sendChatMessage(text);
  };
  chatInput.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      chatForm.requestSubmit();
    }
  };
  clearChatBtn.onclick = async () => {
    if (!currentWorkspaceId || busyChat) return;
    try {
      clearAllPollTimers();
      await apiMethod('DELETE', `native-workspaces/${encodeURIComponent(currentWorkspaceId)}/predict-session`);
      sessionMessages = [];
      renderChat();
      chatStatus.textContent = '已开启新的曲线复盘会话。';
    } catch (err) {
      chatStatus.textContent = err?.message || '清空失败';
    }
  };

  const observer = new ResizeObserver(scheduleDraw);
  observer.observe(canvas);

  async function loadWorkspace(workspaceId, overview, deviceProfile) {
    const changedWs = workspaceId !== currentWorkspaceId;
    currentWorkspaceId = workspaceId;
    currentOverview = overview;
    currentDeviceProfile = deviceProfile ?? null;
    if (overview?.predictionModel) {
      savedModel = overview.predictionModel;
      if (changedWs || !isDraftDirty()) draftParams = normalizePredictionParams(savedModel);
    } else if (changedWs) {
      savedModel = {...DEFAULT_PREDICTION_PARAMS, history: []};
      draftParams = {...DEFAULT_PREDICTION_PARAMS};
    }
    updateSliderOutputs();
    renderHistory();
    scheduleDraw();

    if (changedWs && workspaceId) {
      clearAllPollTimers();
      sessionMessages = [];
      deviceProfileControl = {hasRelay: false, writable: false, writeMode: null, deviceId: null};
      renderChat();
      tuneStatus.textContent = '';
      chatStatus.textContent = '正在加载复盘会话…';
      try {
        const res = await api(`native-workspaces/${encodeURIComponent(workspaceId)}/predict-session`);
        if (currentWorkspaceId !== workspaceId) return;
        sessionMessages = res.messages ?? [];
        if (res.deviceProfileControl) deviceProfileControl = res.deviceProfileControl;
        if (res.model) {
          savedModel = res.model;
          if (!isDraftDirty()) draftParams = normalizePredictionParams(savedModel);
          updateSliderOutputs();
          renderHistory();
          scheduleDraw();
        }
        renderChat();
        resumePendingProposalPolls();
        chatStatus.textContent = '';
      } catch {
        if (currentWorkspaceId === workspaceId) chatStatus.textContent = '';
      }
    }
  }

  return {
    update(workspaceId, overview, deviceProfile) {
      return loadWorkspace(workspaceId, overview, deviceProfile);
    },
    redraw: scheduleDraw,
    destroy() {
      clearAllPollTimers();
      cancelAnimationFrame(drawRaf);
      observer.disconnect();
    },
  };
}

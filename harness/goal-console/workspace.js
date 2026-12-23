import {createModelPicker} from './model-picker.js?v=2';
import {createAlarmController} from './alarm-client.js?v=2';
import {SLASH_COMMANDS, parseSlashCommand, mountSlashPalette} from './slash-commands.js?v=1';
import {enhanceAssistantBody} from './message-enhancer.js?v=2';
import {mountPermissionControl} from './permission-control.js?v=1';
import {renderMarkdown} from './message-markdown.js?v=1';
import {alignChildren, anchorId, createSessionTimeline, deviceCommandStatus, mergeTurns} from './session-timeline.js?v=6';
import {watchWorkspaceDevice} from './device-watch.js?v=3';

let deviceChartModPromise = null;
const loadDeviceChartMod = () => (deviceChartModPromise ??= import('./device-chart.js?v=59'));

const $ = id => document.getElementById(id);
const el = (tag, cls, value) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (value != null) node.textContent = value;
  return node;
};

const modelPicker = createModelPicker($('model-settings'));
function syncModelPicker() {
  const curFilesKey = imageFiles.map(x => x.id).join(',');
  const retry = draft && lockedRequests.has(draft) && draft.filesKey === curFilesKey && draft.text === $('message').value.trim();
  modelPicker.update(agentId + '/' + view?.sessionId, view?.modelCatalog,
    (retry && draft.selection) || view?.selection, sending || retry || view?.status === 'running' || view?.queued > 0);
}

const timeZone = 'Asia/Shanghai';
const date = new Intl.DateTimeFormat('zh-CN', {timeZone, month: 'long', day: 'numeric'});
const clock = new Intl.DateTimeFormat('zh-CN', {timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit'});
const eventClock = new Intl.DateTimeFormat('zh-CN', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});
const fmt = (format, value) => value != null && Number.isFinite(+new Date(value)) ? format.format(new Date(value)) : '—';
const time = value => fmt(clock, value);
const dateTime = value => value == null ? '—' : fmt(date, value) + ' ' + time(value);

const author = {user: '你', assistant: 'Sweet Agent', monitor: '监测事件', schedule: '定时复盘'};
const status = {completed: '已完成', running: '处理中', interrupted: '已中断', aborted: '已取消'};
const tools = {
  search_knowledge: '检索血糖管理资料',
  read_goal_observation: '读取血糖历史和设备状态',
  read_patient_snapshot: '读取患者快照',
  analyze_state: '分析血糖状态',
  compute_insulin_effect: '计算胰岛素余效',
  compute_therapy_candidates: '计算治疗候选项',
  simulate_action: '高斯预测动作试算',
  reconcile_glucose_balance: '血糖平账归因',
  manage_prediction_model: '校准预测控制器参数',
  manage_therapy_skills: '记录个人疗法 Skill',
  review_safety: '检查安全信息',
  set_next_wake: '设置下一次复查',
  aaps_read_state: '读取 AAPS 状态',
  aaps_read_history: '读取设备历史',
  aaps_read_profile: '读取设备配置',
  aaps_read_pump_status: '读取泵状态',
  aaps_get_operation_status: '查询操作状态',
  aaps_record_carbs: '补充碳水化合物',
  read_workspace_meal_photo: '读取餐照',
  post_workspace_note: '同步工作区约束/备注',
  send_user_alarm: '告警用户',
  aaps_bolus: '大剂量',
  aaps_extended_bolus: '方波大剂量',
  aaps_cancel_extended_bolus: '取消方波大剂量',
  aaps_temp_basal_absolute: '设置绝对临时基础率',
  aaps_temp_basal_percent: '设置百分比临时基础率',
  aaps_cancel_temp_basal: '取消临时基础率',
  aaps_temp_target: '设置或取消临时目标',
  aaps_get_profile: '读取治疗配置文件',
  aaps_update_profile: '修改治疗配置文件',
  aaps_update_safety_limits: '修改中转站安全参数',
  run_simulation: '运行血糖仿真',
  run_scenario: '运行合成场景',
  record_shadow_decision: '记录模拟决策',
  preview_shadow_actions: '查看模拟候选方案',
  schedule_create: '新建定时任务',
  schedule_update: '调整定时任务',
  schedule_cancel: '取消定时任务',
  schedule_delete: '删除定时任务',
  schedule_list: '查看定时任务',
  schedule_goal_wake: '安排下次复查',
};

let view = null;
let stream;
let activeTab = 'chat';
const MAX_DRAFT_IMAGES = 6;
let imageFiles = [];
function setDraftImages(items) {
  imageFiles = Array.isArray(items) ? items.slice(0, MAX_DRAFT_IMAGES) : [];
  const host = $('image-draft');
  host.hidden = !imageFiles.length;
  host.replaceChildren(...imageFiles.map((entry, idx) => {
    const chip = el('div', 'image-draft-chip');
    chip.title = entry.file?.name ?? '图片';
    const icon = el('i', 'attachment-glyph');
    icon.setAttribute('aria-hidden', 'true');
    const name = el('span', null, entry.file?.name || `图片 ${idx + 1}`);
    const btn = el('button', 'image-draft-remove', '×');
    btn.type = 'button';
    btn.setAttribute('aria-label', '移除图片 ' + (entry.file?.name || idx + 1));
    btn.onclick = () => {
      setDraftImages(imageFiles.filter(x => x.id !== entry.id));
      $('message').dispatchEvent(new Event('input'));
      $('message').focus();
    };
    chip.append(icon, name, btn);
    return chip;
  }));
  syncModelPicker();
  syncComposerState();
}
function safeStoreGet(store, key) {
  try { return store?.getItem(key) ?? null; } catch { return null; }
}
function safeStoreSet(store, key, value) {
  try { store?.setItem(key, value); } catch {}
}
function safeStoreRemove(store, key) {
  try { store?.removeItem(key); } catch {}
}
let panelTab = 'device';
let prefersFocus = safeStoreGet(sessionStorage, 'sweet-focus') === 'on';
let online = false;
let navigation = 0;
let fetching;
let startupRetry;
let retryAttempts = 0;
let lastHiddenAt = 0;
let lastLiveEventAt = 0;
let sending = false;
let sendingToken = 0;
let draft;
const lockedRequests = new WeakSet();
const pending = new Map();
const unsent = new Map();
const selection = new URLSearchParams(location.search);
let preferredWorkspace = selection.get('workspace') ?? (selection.has('agent') ? null : safeStoreGet(sessionStorage, 'sweet-workspace'));
let preferredAgent = selection.get('agent') ?? (selection.has('workspace') ? null : safeStoreGet(sessionStorage, 'sweet-agent'));
let workspaces = [];
let agents = [];
let currentUser = null;
let managedUsers = [];
let nativeCatalog = true;
let agentId;
let selectedWorkspace;
let selectedAgent;
const isAdminUser = () => currentUser?.role === 'admin';
let agentEditor;
let workspaceEditor;
let connectionDiagnostics;
let agentFeedback;
let reportedEquipment;
let developerSessions;
async function getDeveloperSessions() {
  if (!document.querySelector('link[data-dev-sessions-css]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = './developer-sessions.css?v=5';
    link.dataset.devSessionsCss = '1';
    document.head.append(link);
  }
  const {mountDeveloperSessions} = await import('./developer-sessions.js?handoff=1&v=12');
  return developerSessions ??= mountDeveloperSessions({api, onSignedOut: showLogin});
}
$('open-developer-sessions').onclick = async () => {
  setNavOpen(false);
  try {
    const sessions = await getDeveloperSessions();
    if (!$('workspace').hidden) sessions.open();
  } catch (error) { composerStatus(error.message, true); }
};
const expandedWorkspaces = new Set();

let deviceRoute;
const deviceFeed = watchWorkspaceDevice({
  read: (route, signal, options) => {
    const target = options?.fresh ? route + (route.includes('?') ? '&fresh=1' : '?fresh=1') : route;
    return api(target, undefined, agentId, signal);
  },
  render: (data, meta) => renderDeviceData(data, meta),
  fail(error, meta) {
    console.error('[deviceFeed]', error);
    if (error.status === 401) showLogin();
    else if (meta?.hasCached) {
      $('device-data-status').textContent = '当前显示缓存 · 后台更新失败，稍后重试';
    } else {
      renderControlStats();
      $('device-data-status').textContent = error.message;
    }
  },
  busy(active, meta) {
    $('refresh-device-data').disabled = active;
    if (active) {
      $('device-data-status').textContent = meta?.hasCached
        ? (meta?.force ? '正在刷新…' : '')
        : ($('device-chart').childElementCount ? '' : '正在读取…');
    } else if (
      meta?.succeeded ||
      $('device-data-status').textContent === '正在刷新…' ||
      $('device-data-status').textContent === '正在读取…'
    ) {
      $('device-data-status').textContent = '';
    }
  },
});
const agentQuery = (route = '', id = agentId) => (route.includes('?') ? '&agent=' : '?agent=') + encodeURIComponent(id);

async function apiMethod(method, route, data) {
  const response = await fetch('./api/' + route, {
    method,
    headers: {'X-Sweet-Console': '1', ...(data !== undefined ? {'Content-Type': 'application/json'} : {})},
    ...(data !== undefined ? {body: JSON.stringify(data)} : {}),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(value.error ?? '请求失败，请稍后重试'), {status: response.status});
  return value;
}

async function api(route, data, id = agentId, signal, options = {}) {
  const isImageOrMessagePost = data !== undefined && (route === 'dsh/message' || route.endsWith('/meals') || Boolean(data?.image || data?.images?.length));
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : (isImageOrMessagePost ? 60000 : 20000);
  const bodyStr = data === undefined ? undefined : JSON.stringify(data);
  const timeoutSignal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
  const effectiveSignal = signal && timeoutSignal && typeof AbortSignal?.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : (signal ?? timeoutSignal);
  let response;
  try {
    response = await fetch('./api/' + route + (route === 'dsh' || route.startsWith('dsh/') ? agentQuery(route, id) : ''), data === undefined ? {signal: effectiveSignal} : {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-Sweet-Console': '1'}, body: bodyStr, signal: effectiveSignal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    const isAbort = err?.name === 'AbortError' || err?.name === 'TimeoutError' || /abort/i.test(String(err?.message ?? ''));
    if (isAbort) {
      const friendly = Object.assign(Error(isImageOrMessagePost ? '发送超时或网络中断，请点击发送重试' : '网络请求超时，请稍后重试'), {name: 'TimeoutError', cause: err});
      throw friendly;
    }
    throw err;
  }
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(value.error ?? '工作台暂不可用，请稍后重试'), {status: response.status});
  return value;
}

function applyLoadedCatalog(user, wsList, agentList, isNative = true) {
  nativeCatalog = isNative;
  currentUser = user ?? {id: 'admin', username: 'admin', displayName: '管理员', role: 'admin'};
  const roleLabel = currentUser.role === 'admin' ? '管理员' : currentUser.username;
  $('account-identity').textContent = currentUser.displayName && currentUser.displayName !== roleLabel
    ? `${currentUser.displayName} (${roleLabel})` : (currentUser.displayName || roleLabel);
  $('open-users').hidden = !isAdminUser();
  workspaces = Array.isArray(wsList) ? wsList : [];
  agents = Array.isArray(agentList) ? agentList : [];
  if (nativeCatalog && isAdminUser()) {
    setTimeout(() => {
      api('users').then(res => { managedUsers = res.users ?? []; }).catch(() => {});
    }, 600);
  } else {
    managedUsers = [];
  }
  $('new-workspace').hidden = !nativeCatalog;
  const showAdminTools = Boolean(nativeCatalog && isAdminUser());
  $('workspace-tools').hidden = !showAdminTools;
  const adminDrawer = $('admin-tools-drawer');
  if (adminDrawer) {
    adminDrawer.hidden = !showAdminTools;
    if (showAdminTools && !adminDrawer.dataset.bound) {
      adminDrawer.dataset.bound = '1';
      try { adminDrawer.open = localStorage.getItem('sweet:adminToolsOpen') === '1'; } catch {}
      adminDrawer.addEventListener('toggle', () => {
        try { localStorage.setItem('sweet:adminToolsOpen', adminDrawer.open ? '1' : '0'); } catch {}
      });
    }
  }
}

async function loadAgents() {
  let isNative = true;
  // Parallelize /api/me + /api/native-workspaces + /api/native-agents into a single mobile RTT!
  const [meRes, catalogRes] = await Promise.all([
    api('me').catch(error => {
      if (error.status === 404) return {user: {id: 'admin', username: 'admin', displayName: '管理员', role: 'admin'}};
      throw error;
    }),
    Promise.all([api('native-workspaces'), api('native-agents')]).catch(error => {
      if (error.status === 404) {
        isNative = false;
        return [[{id: 'default', name: '工作区'}], [{id: 'default', workspaceId: 'default', name: '助手', enabled: true}]];
      }
      if (error.status === 401) throw error;
      throw error;
    }),
  ]);
  applyLoadedCatalog(meRes?.user, catalogRes[0], catalogRes[1], isNative);
}

const isTouch = matchMedia('(pointer: coarse)').matches;
const defaultComposerHint = () => isTouch ? '点击右侧 ↑ 发送' : 'Enter 发送 · Shift + Enter 换行';
const mobileDrawerQuery = matchMedia('(max-width: 768px)');
const tabletInspectorQuery = matchMedia('(max-width: 960px)');

function placeWorkspaceTools() {
  const focus = $('workspace').classList.contains('focus-view');
  const target = $(focus ? 'session-tools' : 'admin-tools-drawer') || $('rail-tools');
  if ($('workspace-tools').parentElement !== target) target.append($('workspace-tools'));
}

let mobileHistoryExpanded = false;
let mobileBackOverlayPushed = false;
let mobileView = 'chat'; // 'chat' | 'monitor' | 'stats' | 'settings'
function isMobileViewport() { return mobileDrawerQuery.matches; }
function renderMobileSettingsView() {
  const host = $('mobile-settings-view');
  if (!host) return;
  const wsName = selectedWorkspace?.name || '未选择工作区';
  const agentName = selectedAgent?.name || '未选择助手';
  const userLabel = currentUser?.displayName || currentUser?.username || '用户';
  const roleLabel = isAdminUser() ? '管理员' : '普通用户';
  const connText = $('connection-label')?.textContent || '连接中';
  const devName = selectedWorkspace?.deviceProfile?.displayName || selectedWorkspace?.deviceId || '未绑定设备';
  const permText = $('permission-trigger')?.querySelector('.perm-label')?.textContent?.trim() || (selectedAgent ? '只读' : '—');
  const rangeObj = selectedWorkspace?.glucoseRange;
  const targetRangeText = rangeObj && Number.isFinite(rangeObj.minMmolL) && Number.isFinite(rangeObj.maxMmolL)
    ? `${Number(rangeObj.minMmolL).toFixed(1)}–${Number(rangeObj.maxMmolL).toFixed(1)} mmol/L`
    : '4.0–8.0 mmol/L';

  const profileCard = el('section', 'msv-profile-card');
  const avatar = el('div', 'msv-avatar', (userLabel[0] || '糖').toUpperCase());
  const meta = el('div', 'msv-profile-meta');
  const titleRow = el('div', 'msv-profile-title');
  titleRow.append(el('strong', null, userLabel), el('span', 'msv-role-badge', roleLabel));
  const subRow = el('p', 'msv-profile-sub', `${wsName} · ${agentName} · ${connText}`);
  meta.append(titleRow, subRow);
  const switchBtn = el('button', 'msv-switch-btn', '切换 ⌄');
  switchBtn.type = 'button';
  switchBtn.onclick = () => setNavOpen(true);
  profileCard.append(avatar, meta, switchBtn);

  const quickGrid = el('section', 'msv-quick-grid');
  const quickItems = [
    {label: '个人疗法', sub: '三餐与场景规则', tone: 'green', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => void openSkillsDialog('personal')},
    {label: '血糖目标', sub: targetRangeText, tone: 'teal', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => openWorkspaceSettings(selectedWorkspace)},
    {label: '快捷指令', sub: '一句控糖/记碳水', tone: 'amber', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => { if ($('quick-action-trigger') && !$('quick-action-trigger').hidden) $('quick-action-trigger').click(); }},
    {label: '连接诊断', sub: '检查中转站与CGM', tone: 'indigo', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => $('test-device-connection')?.click()},
  ].filter(item => item.show);
  for (const item of quickItems) {
    const btn = el('button', `msv-quick-card is-${item.tone}`);
    btn.type = 'button';
    btn.append(el('strong', null, item.label), el('small', null, item.sub));
    btn.onclick = item.onClick;
    quickGrid.append(btn);
  }

  const mkGroup = (title, rows) => {
    const visible = rows.filter(r => r.show !== false);
    if (!visible.length) return null;
    const sec = el('section', 'msv-group');
    if (title) sec.append(el('h3', 'msv-group-title', title));
    const card = el('div', 'msv-list-card');
    for (const r of visible) {
      const btn = el('button', 'msv-row' + (r.danger ? ' is-danger' : ''));
      btn.type = 'button';
      const left = el('div', 'msv-row-main');
      left.append(el('span', 'msv-row-label', r.label));
      if (r.sub) left.append(el('small', 'msv-row-sub', r.sub));
      const right = el('div', 'msv-row-right');
      if (r.value) right.append(el('span', 'msv-row-val', r.value));
      right.append(el('span', 'msv-row-chevron', '›'));
      btn.append(left, right);
      btn.onclick = r.onClick;
      card.append(btn);
    }
    sec.append(card);
    return sec;
  };

  const g1 = mkGroup('控糖与设备配置', [
    {label: '血糖目标与工作区设置', sub: targetRangeText, value: devName, show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => openWorkspaceSettings(selectedWorkspace)},
    {label: '个人疗法 & 控糖 Skills', sub: '自定义每日餐前/运动/夜间规则', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => void openSkillsDialog('personal')},
    {label: '设备资料与连接设置', sub: '配置泵型、闭环策略与贴片周期', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => openWorkspaceSettings(selectedWorkspace, 'device')},
    {label: '连接诊断测试', sub: '实测 Nightscout 与 AAPS 中转站连通性', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => $('test-device-connection')?.click()},
    {label: '工作区餐照记录', sub: '查看与上传餐食照片', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => { setMobileView('stats'); if ($('workspace-meals')) { $('workspace-meals').hidden = false; $('workspace-meals').open = true; void loadWorkspaceMeals(); $('workspace-meals').scrollIntoView({behavior: 'smooth', block: 'start'}); } }},
  ]);

  const g2 = mkGroup('助手与会话控制', [
    {label: '助手权限与自动唤醒', sub: `当前模式：${permText}`, show: Boolean(nativeCatalog && selectedAgent), onClick: () => $('agent-permissions')?.click()},
    {label: '手动下发设备指令', sub: '查看可用手动控糖指令与回执', show: Boolean(selectedWorkspace), onClick: () => { setMobileView('stats'); if ($('unified-more-tools')) $('unified-more-tools').open = true; if ($('unified-commands-section')) { $('unified-commands-section').open = true; $('unified-commands-section').scrollIntoView({behavior: 'smooth', block: 'start'}); } }},
    {label: '运行记录', sub: '按时间顺序查看工具调用与消息事件', show: Boolean(selectedAgent), onClick: () => { setMobileView('chat'); selectTab('activity'); }},
    {label: '重载配置与刷新数据', sub: '平滑同步最新配置 (/refresh)', show: Boolean(nativeCatalog && selectedAgent), onClick: () => { setMobileView('chat'); $('refresh-native-agent')?.click(); }},
    {label: '压缩当前上下文', sub: '保留关键控糖记忆 (/compact)', show: Boolean(nativeCatalog && selectedAgent), onClick: () => { setMobileView('chat'); $('compact-native-agent')?.click(); }},
    {label: '开启全新会话', sub: '归档旧记录并新建对话 (/clear)', show: Boolean(nativeCatalog && selectedAgent), onClick: () => { setMobileView('chat'); $('clear-native-agent')?.click(); }},
    {label: '复制会话编号', sub: view?.sessionId ? view.sessionId.slice(0, 12) + '…' : '暂无会话', show: Boolean(view), onClick: () => $('session-copy')?.click()},
  ]);

  const g3 = mkGroup('管理与账号', [
    {label: '新建或连接工作区', show: Boolean(nativeCatalog), onClick: () => openWorkspaceSettings()},
    {label: '平台中转站管理', show: Boolean($('open-platform-relay') && !$('open-platform-relay').hidden), onClick: () => $('open-platform-relay')?.click()},
    {label: '助手提示词', show: Boolean($('open-persona') && !$('open-persona').hidden), onClick: () => $('open-persona')?.click()},
    {label: '用户管理', show: Boolean($('open-users') && !$('open-users').hidden), onClick: () => $('open-users')?.click()},
    {label: '退出登录', danger: true, onClick: () => $('logout')?.click()},
  ]);

  host.replaceChildren(...[profileCard, quickGrid.childElementCount ? quickGrid : null, g1, g2, g3].filter(Boolean));
}

function setMobileView(nextView) {
  const ws = $('workspace');
  const valid = ['chat', 'monitor', 'stats', 'settings'].includes(nextView) ? nextView : 'chat';
  mobileView = valid;
  if (!ws) return;
  ws.dataset.mobileView = valid;
  const mobile = isMobileViewport();
  const nav = $('mobile-bottom-nav');
  if (nav) {
    for (const btn of nav.querySelectorAll('.mobile-tab-btn')) {
      const active = btn.dataset.mobileView === valid;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  }
  const settingsHost = $('mobile-settings-view');
  if (settingsHost) {
    settingsHost.hidden = !(mobile && valid === 'settings');
    if (mobile && valid === 'settings') renderMobileSettingsView();
  }
  if ($('composer-wrap')) {
    $('composer-wrap').hidden = !selectedAgent || activeTab !== 'chat' || (mobile && valid !== 'chat');
  }
  if (mobile) {
    if (valid === 'monitor' || valid === 'stats') {
      ws.classList.remove('inspector-closed');
      if (valid === 'stats' && $('unified-more-tools')) {
        $('unified-more-tools').open = true;
        if (!$('write-rows')?.children.length) void loadWriteHistory();
      }
      if (valid !== 'chat') noteMobileOverlayOpen();
    } else if (!ws.classList.contains('workspace-home')) {
      ws.classList.add('inspector-closed');
    }
    if (valid !== 'chat') {
      ws.classList.remove('nav-open', 'keyboard-open');
      composerPointerActive = false;
      clearTimeout(composerBlurTimer);
      $('toggle-nav')?.setAttribute('aria-expanded', 'false');
      setMobileComposerSettings(false);
    }
    syncBackdrop();
    refreshVisibleDevice();
  }
}

function noteMobileOverlayOpen() {
  if (!tabletInspectorQuery.matches || mobileBackOverlayPushed) return;
  try {
    history.pushState({sweetMobileOverlay: true}, '');
    mobileBackOverlayPushed = true;
  } catch {}
}
function hasAnyMobileOverlay() {
  const ws = $('workspace');
  if (!ws || ws.hidden) return false;
  if (document.querySelector('dialog[open]')) return true;
  if ($('composer-wrap')?.classList.contains('mobile-settings-open')) return true;
  if ($('quick-drawer') && !$('quick-drawer').hidden) return true;
  if (ws.classList.contains('nav-open') && mobileDrawerQuery.matches) return true;
  if (mobileDrawerQuery.matches && mobileView !== 'chat' && !ws.classList.contains('workspace-home')) return true;
  if (!mobileDrawerQuery.matches && !ws.classList.contains('workspace-home') && !ws.classList.contains('inspector-closed') && tabletInspectorQuery.matches) return true;
  if (activeTab !== 'chat') return true;
  return false;
}
function closeTopMobileOverlay() {
  const openDialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  if (openDialog) { openDialog.close(); return true; }
  if ($('composer-wrap')?.classList.contains('mobile-settings-open')) {
    setMobileComposerSettings(false);
    return true;
  }
  if ($('quick-drawer') && !$('quick-drawer').hidden) {
    $('quick-drawer-close')?.click();
    return true;
  }
  const ws = $('workspace');
  if (ws.classList.contains('nav-open') && mobileDrawerQuery.matches) {
    setNavOpen(false);
    return true;
  }
  if (mobileDrawerQuery.matches && mobileView !== 'chat' && !ws.classList.contains('workspace-home')) {
    setMobileView('chat');
    return true;
  }
  if (!mobileDrawerQuery.matches && !ws.classList.contains('workspace-home') && !ws.classList.contains('inspector-closed') && tabletInspectorQuery.matches) {
    toggleInspector(false);
    return true;
  }
  if (activeTab !== 'chat') {
    selectTab('chat');
    return true;
  }
  return false;
}
function setMobileComposerSettings(open) {
  const wrap = $('composer-wrap');
  const btn = $('composer-more-toggle');
  if (!wrap || !btn) return;
  const next = Boolean(open);
  wrap.classList.toggle('mobile-settings-open', next);
  btn.setAttribute('aria-expanded', String(next));
  if (next) noteMobileOverlayOpen();
  else scheduleKeyboardStateSync(80);
}
function syncMobileMoreBadge() {
  const label = $('composer-more-label');
  const permLabel = $('permission-trigger')?.querySelector('.perm-label')?.textContent?.trim();
  if (!label) return;
  const shortMap = {'只读': '只读', '只读观察': '只读', '安全辅助': '安全', '自动调泵': '自动', '完全自主': '全权', '自定义': '自定义'};
  label.textContent = (permLabel && shortMap[permLabel]) || permLabel || '调参';
}

function syncBackdrop() {
  const ws = $('workspace');
  const navOpen = ws.classList.contains('nav-open') && mobileDrawerQuery.matches;
  const inspectorOpen = !mobileDrawerQuery.matches && !ws.classList.contains('workspace-home') && !ws.classList.contains('inspector-closed') && tabletInspectorQuery.matches;
  const drawer = navOpen ? $('sidebar') : inspectorOpen ? $('inspector') : null;
  const lastDrawer = document.querySelector('aside[data-overlay]');
  const center = ws.querySelector('.center');
  center.inert = Boolean(drawer);
  $('sidebar').inert = inspectorOpen;
  $('inspector').inert = navOpen;
  $('drawer-backdrop').hidden = !drawer;
  if (drawer !== lastDrawer) {
    if (lastDrawer) delete lastDrawer.dataset.overlay;
    if (drawer) {
      drawer.dataset.overlay = '';
      noteMobileOverlayOpen();
      $(navOpen ? 'close-nav' : 'close-inspector').focus({preventScroll: true});
    } else if (lastDrawer && !document.querySelector('dialog[open]')) {
      $(lastDrawer.id === 'sidebar' ? 'toggle-nav' : 'toggle-inspector').focus({preventScroll: true});
    }
  }
}

function setNavOpen(open) {
  const ws = $('workspace');
  if (open && tabletInspectorQuery.matches) {
    ws.classList.add('inspector-closed');
    $('toggle-inspector').setAttribute('aria-expanded', 'false');
  }
  ws.classList.toggle('nav-open', open);
  placeWorkspaceTools();
  $('toggle-nav').setAttribute('aria-expanded', String(open));
  syncBackdrop();
  refreshVisibleDevice();
}

let resizeComposerRaf = 0;
let lastComposerHeight = 0;
function autoResizeComposer(immediate = false) {
  const apply = () => {
    resizeComposerRaf = 0;
    const box = $('message');
    if (!box) return;
    if (!box.value) {
      if (lastComposerHeight !== 0) {
        box.style.height = '';
        lastComposerHeight = 0;
      }
      return;
    }
    box.style.height = 'auto';
    const next = Math.min(box.scrollHeight, 168);
    box.style.height = next + 'px';
    lastComposerHeight = next;
  };
  if (immediate) {
    if (resizeComposerRaf) { cancelAnimationFrame(resizeComposerRaf); resizeComposerRaf = 0; }
    apply();
    return;
  }
  if (!resizeComposerRaf) resizeComposerRaf = requestAnimationFrame(apply);
}

let removeDeviceChart;
let removeInsulinChart;
function renderFolders() {
  const tree = $('workspace-list');
  const rows = workspaces.map(workspace => {
    const selected = workspace.id === selectedWorkspace?.id;
    const group = el('div', 'workspace-folder');
    const row = el('div', 'folder-row');
    const children = el('div', 'folder-children');
    children.id = 'agents-' + workspace.id;
    children.setAttribute('role', 'group');
    children.setAttribute('aria-label', workspace.name + '的助手');
    const disclosure = el('button', 'folder-chevron');
    disclosure.type = 'button';
    disclosure.setAttribute('aria-controls', children.id);
    const showChildren = open => {
      children.hidden = !open;
      disclosure.setAttribute('aria-expanded', String(open));
      disclosure.setAttribute('aria-label', (open ? '收起 ' : '展开 ') + workspace.name);
      if (open) expandedWorkspaces.add(workspace.id);
      else expandedWorkspaces.delete(workspace.id);
    };
    showChildren(expandedWorkspaces.has(workspace.id));
    disclosure.onclick = () => showChildren(children.hidden);
    const folder = el('button', 'folder-name');
    folder.type = 'button';
    folder.dataset.workspace = workspace.id;
    folder.title = workspace.name;
    if (selected) folder.setAttribute('aria-current', selectedAgent ? 'true' : 'page');
    folder.append(el('i', 'folder-glyph'), el('span', null, workspace.name));
    const ownerLabel = (workspace.ownerDisplayName || workspace.ownerUsername || '').trim();
    if (isAdminUser() && ownerLabel && ownerLabel.toLowerCase() !== String(workspace.name || '').trim().toLowerCase()) {
      folder.append(el('small', 'folder-owner', ownerLabel));
    }
    folder.onclick = () => {
      if (selected && !selectedAgent) setNavOpen(false);
      else void switchAgent(workspace.id);
    };
    row.append(disclosure, folder);
    if (nativeCatalog) {
      const add = el('button', 'folder-add', '+');
      add.type = 'button';
      add.title = '在 ' + workspace.name + ' 新建助手';
      add.setAttribute('aria-label', add.title);
      add.onclick = () => openAgentEditor(workspace);
      const settings = el('button', 'folder-add folder-settings', '···');
      settings.type = 'button';
      settings.dataset.settingsWorkspace = workspace.id;
      settings.title = workspace.name + ' 的设置';
      settings.setAttribute('aria-label', settings.title);
      settings.onclick = () => openWorkspaceSettings(workspace);
      row.append(add, settings);
    }
    for (const agent of agents.filter(agent => agent.workspaceId === workspace.id)) {
      const link = el('button', 'tree-agent');
      link.type = 'button';
      link.dataset.agent = agent.id;
      link.title = agent.name;
      link.append(el('i', 'chat-icon nav-icon'), el('span', null, agent.name));
      if (agent.enabled === false) {
        link.classList.add('is-paused');
        link.append(el('small', null, '已暂停'));
      }
      if (agent.id === agentId) link.setAttribute('aria-current', 'page');
      link.onclick = () => {
        if (agent.id !== agentId) void switchAgent(workspace.id, agent.id);
        else selectTab('chat');
      };
      children.append(link);
    }
    if (!children.childElementCount) children.append(el('p', 'folder-empty', '暂无助手'));
    group.append(row, children);
    return group;
  });
  if (!rows.length && nativeCatalog) {
    tree.replaceChildren(el('p', 'muted-note', isAdminUser() ? '暂无工作区，点击右上角 ＋ 连接设备。' : '暂无归属的工作区，请联系管理员分配，或点击 ＋ 连接新工作区。'));
  } else {
    tree.replaceChildren(...rows);
  }
}

function selectAgent(workspaceId, id, {autoPickAgent = false} = {}) {
  agentFeedback?.close();
  connectionDiagnostics?.close();
  if (agentId) {
    const text = $('message').value;
    if (text || imageFiles.length) unsent.set(agentId, {text, files: imageFiles.slice(), request: draft});
    else unsent.delete(agentId);
  }
  navigation++;
  clearTimeout(startupRetry);
  stream?.close();
  stream = null;
  view = null;
  resetConversation();
  pending.clear();
  draft = undefined;
  sending = false;
  sendingToken++;
  const requested = agents.find(agent => agent.id === id);
  workspaceId = workspaceId ?? requested?.workspaceId ?? workspaces[0]?.id;

  selectedWorkspace = workspaces.find(workspace => workspace.id === workspaceId) ?? workspaces[0];
  $('image-picker').open = false;
  const available = agents.filter(agent => agent.workspaceId === selectedWorkspace?.id);
  const defaultAgent = autoPickAgent
    ? (available.find(agent => agent.enabled !== false && agent.ready) ?? available.find(agent => agent.enabled !== false))
    : undefined;
  selectedAgent = available.find(agent => agent.id === requested?.id) ?? (nativeCatalog ? defaultAgent : available[0]);
  agentId = selectedAgent?.id;
  syncModelPicker();
  if (selectedWorkspace) expandedWorkspaces.add(selectedWorkspace.id);
  const ws = $('workspace');
  const atHome = Boolean(nativeCatalog && selectedWorkspace && !selectedAgent);
  ws.classList.toggle('workspace-home', atHome);
  const panel = $('inspector');
  if (atHome) ws.querySelector('.center').append(panel);
  else if (panel.parentElement !== ws) ws.append(panel);
  $('create-workspace-agent').hidden = !atHome;
  $('workspace-meals').hidden = true;
  $('open-persona').hidden = !selectedAgent;
  $('nav-chat').disabled = atHome;
  $('crumb-workspace').disabled = !selectedWorkspace || !nativeCatalog || atHome;
  applyFocusView();
  syncBackdrop();
  const nextDeviceRoute = nativeCatalog && selectedWorkspace ? 'native-workspaces/' + encodeURIComponent(selectedWorkspace.id) + '/device' :
    !nativeCatalog && selectedAgent ? 'dsh/device' : undefined;
  const previousDeviceRoute = deviceRoute;
  setDeviceRoute(nextDeviceRoute);
  // On mobile, defer non-blocking alarm polling slightly so chat snapshot gets 100% bandwidth first
  const alarmWsId = selectedWorkspace?.id;
  if (mobileDrawerQuery.matches) {
    setTimeout(() => { if (selectedWorkspace?.id === alarmWsId) void refreshWorkspaceAlarms(alarmWsId); }, 450);
  } else {
    void refreshWorkspaceAlarms(alarmWsId);
  }
  $('session-options').open = false;
  preferredWorkspace = selectedWorkspace?.id;
  preferredAgent = agentId;
  if (preferredWorkspace) safeStoreSet(sessionStorage, 'sweet-workspace', preferredWorkspace);
  else safeStoreRemove(sessionStorage, 'sweet-workspace');
  if (preferredAgent) safeStoreSet(sessionStorage, 'sweet-agent', preferredAgent);
  else safeStoreRemove(sessionStorage, 'sweet-agent');
  const saved = unsent.get(agentId);
  const storedDraftText = agentId ? safeStoreGet(sessionStorage, 'sweet-draft:' + agentId) : null;
  setMobileView(atHome ? 'monitor' : 'chat');
  $('composer-wrap').hidden = !selectedAgent || activeTab !== 'chat' || (isMobileViewport() && mobileView !== 'chat');
  $('message').value = saved?.text ?? storedDraftText ?? '';
  setDraftImages(saved?.files ?? (saved?.file ? [{id: crypto.randomUUID(), file: saved.file}] : []));
  draft = saved?.request;
  unsent.delete(agentId);
  autoResizeComposer();
  renderEquipment(reportedEquipment);
  composerStatus(defaultComposerHint());
  renderFolders();
  $('crumb-workspace').textContent = selectedWorkspace?.name ?? '工作区';
  $('thread-title').textContent = selectedAgent?.name ?? (selectedWorkspace ? '工作区概览' : '会话');
  const control = $('toggle-native-agent');
  control.hidden = !selectedAgent?.managed;
  control.textContent = selectedAgent?.enabled ? '暂停助手' : '启动助手';
  $('kill-native-agent').hidden = !(selectedAgent?.managed && selectedAgent.enabled);
  $('delete-native-agent').hidden = !selectedAgent?.managed;
  $('rename-workspace').hidden = !nativeCatalog || !selectedWorkspace;
  $('rename-agent').hidden = !nativeCatalog || !selectedAgent;
  $('agent-permissions').hidden = !nativeCatalog || !selectedAgent;
  const hasNativeAgent = Boolean(nativeCatalog && selectedAgent);
  $('refresh-native-agent').hidden = !hasNativeAgent;
  $('compact-native-agent').hidden = !hasNativeAgent;
  $('clear-native-agent').hidden = !hasNativeAgent;
  $('quick-refresh-agent').hidden = !selectedWorkspace;
  if ($('open-therapy-skills')) $('open-therapy-skills').hidden = !(nativeCatalog && selectedWorkspace);
  if ($('menu-therapy-skills')) $('menu-therapy-skills').hidden = !(nativeCatalog && selectedWorkspace);
  permissionControl?.sync(nativeCatalog ? selectedAgent : null);
  syncMobileMoreBadge();
  setMobileComposerSettings(false);
  if ($('quick-action-trigger')) $('quick-action-trigger').hidden = !(nativeCatalog && selectedWorkspace);
  quickDrawer?.setWorkspace(nativeCatalog ? selectedWorkspace : null);
  renderGoalBar(null);
  $('open-agent-feedback').hidden = !nativeCatalog || !isAdminUser() || !selectedAgent;
  $('edit-device-profile').hidden = !nativeCatalog || !selectedWorkspace;
  $('open-clock').hidden = !selectedWorkspace?.simulationClock;
  $('test-device-connection').hidden = !nativeCatalog || !selectedWorkspace;
  setConnection('waiting');
  render(true);
  if (nextDeviceRoute !== previousDeviceRoute) $('device-scroll').scrollTop = 0;
  if (panelTab === 'history' && (atHome || !ws.classList.contains('inspector-closed')) && !$('write-rows').children.length) void loadWriteHistory();
}

async function switchAgent(workspaceId, id, reloadCatalog = false) {
  if (reloadCatalog) await loadAgents();
  selectAgent(workspaceId, id);
  if (activeTab !== 'chat') selectTab('chat');
  setNavOpen(false);
  if (selectedAgent && tabletInspectorQuery.matches) toggleInspector(false);
  await refresh(false);
}

function syncComposerState() {
  const msg = $('message');
  const sendBtn = $('send');
  const voiceBtn = $('voice-trigger');
  if (!msg || !sendBtn) return;
  const networkDown = typeof navigator !== 'undefined' && navigator.onLine === false;
  const agentReady = Boolean(selectedAgent && selectedAgent.enabled !== false && view);
  // Do NOT disable textarea or send button on transient SSE EventSource drops (common when iOS Safari
  // opens camera/photo picker or briefly backgrounds): HTTP POST /api/dsh/message works independently.
  msg.disabled = !agentReady;
  if (voiceBtn) voiceBtn.disabled = !agentReady || sending;
  const hasContent = Boolean(imageFiles.length || msg.value.trim());
  sendBtn.disabled = !agentReady || sending || networkDown || !hasContent;
  sendBtn.classList.toggle('is-sending', sending);
  sendBtn.setAttribute('aria-busy', String(sending));
}

function setConnection(next) {
  online = next === 'online';
  $('connection').dataset.state = next;
  $('connection-label').textContent = {online: '实时连接', waiting: '正在连接', offline: '连接中断'}[next];
  $('connection').title = $('connection-label').textContent;
  syncComposerState();
}

let voiceInput = null;
let permissionControl = null;
let quickDrawer = null;
function showLogin() {
  voiceInput?.stop(true);
  permissionControl?.sync(null);
  if ($('quick-action-trigger')) $('quick-action-trigger').hidden = true;
  quickDrawer?.setWorkspace(null);
  modelPicker.reset();
  agentFeedback?.reset();
  connectionDiagnostics?.close();
  if ($('workspace-settings-dialog').open) $('workspace-settings-dialog').close();
  if ($('users-dialog').open) $('users-dialog').close();
  selectedWorkspace = selectedAgent = agentId = null;
  currentUser = null;
  managedUsers = [];
  $('account-identity').textContent = '';
  $('open-users').hidden = true;
  if (developerSessions) developerSessions.reset();
  else {
    safeStoreRemove(sessionStorage, 'sweet-developer-drafts');
    safeStoreRemove(sessionStorage, 'sweet-developer-session');
  }
  navigation++;
  clearTimeout(startupRetry);
  retryAttempts = 0;
  stream?.close();
  stream = null;
  view = null;
  resetConversation();
  draft = undefined;
  pending.clear();
  unsent.clear();
  setDraftImages([]);
  $('image-picker').open = false;
  $('message').value = '';
  $('workspace').hidden = true;
  $('boot-state').hidden = true;
  setDeviceRoute(undefined);
  $('login').hidden = false;
  setLoginMode(safeStoreGet(localStorage, 'sweet-login-mode') === 'key' ? 'key' : 'password', !isTouch);
  setConnection('waiting');
  render(true);
}

function scheduleReconnect(baseMs = 1500) {
  clearTimeout(startupRetry);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setConnection('offline');
    $('connection-label').textContent = '网络已断开';
    $('connection').title = '当前无网络连接，恢复后自动重连';
    return;
  }
  if (!selectedAgent || selectedAgent.enabled === false) return;
  const delay = Math.min(20000, Math.round(baseMs * Math.pow(1.7, Math.min(retryAttempts, 5)) + Math.random() * 500));
  retryAttempts++;
  startupRetry = setTimeout(() => void refresh(false), delay);
}

function connectStream() {
  stream?.close();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setConnection('offline');
    $('connection-label').textContent = '网络已断开';
    return;
  }
  const source = new EventSource('./api/dsh/live' + agentQuery());
  stream = source;
  source.addEventListener('workspace', event => {
    if (stream !== source) return;
    try { accept(JSON.parse(event.data)); }
    catch { setConnection('offline'); }
  });
  source.addEventListener('signed-out', () => { if (stream === source) showLogin(); });
  source.addEventListener('delayed', () => { if (stream === source) setConnection('offline'); });
  source.onerror = () => {
    if (stream !== source) return;
    if (source.readyState === EventSource.CLOSED) {
      source.close();
      stream = undefined;
    }
    setConnection('offline');
    scheduleReconnect(1500);
  };
}

async function refresh(initial) {
  let revision = navigation;
  if (fetching === revision) return;
  fetching = revision;
  try {
    if (initial) {
      await loadAgents();
      if (revision !== navigation) return;
      selectAgent(preferredWorkspace, preferredAgent, {autoPickAgent: !preferredAgent});
      revision = navigation;
      fetching = revision;
      if (selection.has('agent') || selection.has('workspace')) {
        const url = new URL(location.href);
        url.searchParams.delete('agent');
        url.searchParams.delete('workspace');
        history.replaceState(null, '', url);
      }
    }
    $('login').hidden = true;
    $('workspace').hidden = false;
    $('boot-state').hidden = true;
    const thread=/^#developer=([a-f0-9-]{36})$/.exec(location.hash)?.[1];
    if(thread){
      history.replaceState(null,'',location.pathname+location.search);
      const sessions=await getDeveloperSessions();
      sessions.open({thread:{id:thread,title:'开发会话'}});
    }
    refreshVisibleDevice();
    if (!selectedAgent) {
      setConnection('waiting');
      $('connection-label').textContent = selectedWorkspace ? '工作区' : '暂无工作区';
      $('connection').title = $('connection-label').textContent;
      render(true);
      return;
    }
    const value = await api('dsh');
    if (revision !== navigation) return;
    clearTimeout(startupRetry);
    accept(value);
    if (!stream || stream.readyState === EventSource.CLOSED) connectStream();
  } catch (error) {
    if (revision !== navigation) return;
    if (error.status === 401) showLogin();
    else {
      if (initial && $('workspace').hidden && $('login').hidden) {
        $('boot-status').textContent = error?.name === 'TimeoutError' ? '网络连接超时，请点击重试' : '工作台暂时无法连接';
        $('boot-retry').hidden = false;
        return;
      }
      if (selectedAgent) {
        $('login').hidden = true;
        $('workspace').hidden = false;
      }
      if (selectedAgent?.enabled && error.status === 503) {
        setConnection('waiting');
        $('connection-label').textContent = view ? '助手正在重载' : '助手正在启动';
        scheduleReconnect(1500);
      } else {
        setConnection('offline');
        if (selectedAgent?.enabled === false) $('connection-label').textContent = '助手已暂停';
        else if (typeof navigator !== 'undefined' && navigator.onLine === false) $('connection-label').textContent = '网络已断开';
        else $('connection-label').textContent = '连接中断（点此重连）';
        if (selectedAgent?.enabled) scheduleReconnect(2500);
      }
      if (!view) render(true);
    }
  } finally { if (fetching === revision) fetching = undefined; }
}

const alarmController = createAlarmController({
  bannerEl: $('alarm-banner'),
  onAck: async (workspaceId, alarmId) => {
    if (!workspaceId) return;
    await api('native-workspaces/' + encodeURIComponent(workspaceId) + '/alarms/' + encodeURIComponent(alarmId) + '/ack', {});
  },
  onAckAll: async workspaceId => {
    if (!workspaceId) return;
    await api('native-workspaces/' + encodeURIComponent(workspaceId) + '/alarms/ack-all', {});
  },
});

async function refreshWorkspaceAlarms(workspaceId) {
  if (!workspaceId) { alarmController.clear(); return; }
  try {
    const data = await api('native-workspaces/' + encodeURIComponent(workspaceId) + '/alarms');
    if (selectedWorkspace?.id === workspaceId) {
      alarmController.update(workspaceId, data.active ?? [], data.policy?.sound === true);
    }
  } catch {}
}

async function loadWorkspaceAlarmPolicy(workspace) {
  const statusEl = $('workspace-alarm-status');
  if (!workspace || !statusEl) return;
  statusEl.textContent = '正在读取告警策略…';
  try {
    const data = await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/alarms');
    const p = data.policy || {};
    $('alarm-enabled').checked = p.enabled !== false;
    $('alarm-sound').checked = p.sound !== false;
    $('alarm-low-mmol').value = p.lowMmolL ?? 3.9;
    $('alarm-critical-low-mmol').value = p.criticalLowMmolL ?? 3.0;
    $('alarm-high-mmol').value = p.highMmolL ?? 13.9;
    $('alarm-sustained-min').value = p.sustainedHighMinutes ?? 60;
    $('alarm-webhook-url').value = p.webhookUrl ?? '';
    statusEl.textContent = data.active?.length ? `当前有 ${data.active.length} 条未确认告警。` : '已加载当前告警策略。';
  } catch (err) {
    statusEl.textContent = err.message || '无法读取告警策略';
  }
}

$('save-workspace-alarm')?.addEventListener('click', async () => {
  const workspace = workspaceEditor?.workspace;
  const statusEl = $('workspace-alarm-status');
  if (!workspace || !statusEl) return;
  statusEl.textContent = '正在保存…';
  try {
    await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/alarm-policy', {
      enabled: $('alarm-enabled').checked,
      sound: $('alarm-sound').checked,
      lowMmolL: Number($('alarm-low-mmol').value),
      criticalLowMmolL: Number($('alarm-critical-low-mmol').value),
      highMmolL: Number($('alarm-high-mmol').value),
      sustainedHighMinutes: Number($('alarm-sustained-min').value),
      webhookUrl: $('alarm-webhook-url').value.trim(),
    });
    statusEl.textContent = '告警策略已保存并生效。';
    void refreshWorkspaceAlarms(workspace.id);
  } catch (err) {
    statusEl.textContent = err.message || '保存失败';
  }
});

$('enable-browser-notify')?.addEventListener('click', async () => {
  const statusEl = $('workspace-alarm-status');
  const perm = await alarmController.requestNotificationPermission();
  if (statusEl) {
    statusEl.textContent = perm === 'granted' ? '浏览器桌面/手机通知已开启。'
      : perm === 'denied' ? '浏览器已拒绝通知权限，请在浏览器设置中放行。'
      : '当前浏览器不支持系统通知，网页内横幅与提示音仍可用。';
  }
});

$('test-workspace-alarm')?.addEventListener('click', async () => {
  const workspace = workspaceEditor?.workspace;
  const statusEl = $('workspace-alarm-status');
  if (!workspace || !statusEl) return;
  statusEl.textContent = '正在发送测试告警…';
  try {
    const res = await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/alarm-policy/test', {});
    statusEl.textContent = res.channels?.includes('webhook') ? '测试告警已触发（工作台横幅 + Webhook 已送达）。' : '测试告警已触发，请查看页面顶部横幅。';
    void refreshWorkspaceAlarms(workspace.id);
  } catch (err) {
    statusEl.textContent = err.message || '测试告警失败';
  }
});

function renderGoalBar(goal) {
  const bar = $('goal-bar');
  if (!bar) return;
  if (!goal?.text) {
    bar.hidden = true;
    $('goal-bar-text').textContent = '';
    return;
  }
  bar.hidden = false;
  $('goal-bar-text').textContent = goal.text;
  $('goal-bar-text').title = goal.text;
}

function appendLocalCard(text) {
  const host = $('thread-content');
  if (!host) return;
  const card = el('div', 'local-command-card', text);
  host.append(card);
  $('thread').scrollTop = $('thread').scrollHeight;
}

async function runSlashCommand(command, args) {
  if (!selectedAgent && !['help', 'refresh', 'alarm'].includes(command)) {
    composerStatus('请先选择一个血糖助手再执行该命令', true);
    return;
  }
  if (command === 'help') {
    const lines = ['可用斜杠命令：', ...SLASH_COMMANDS.map(c => `• ${c.usage} — ${c.desc}`)];
    appendLocalCard(lines.join('\n'));
    composerStatus('已显示命令说明');
    return;
  }
  if (command === 'status') {
    const bg = view?.cgm?.mmolL != null ? `${view.cgm.mmolL} mmol/L` : '暂无最新读数';
    const goal = view?.activeGoal?.text || '未设置（可用 /goal <目标> 设定）';
    const ver = view?.personaVersion || '—';
    const grantCount = selectedAgent?.deviceTools?.length ?? 0;
    const nextAt = view?.conditions?.[0]?.at ? dateTime(view.conditions[0].at) : (view?.monitor?.nextAt ? dateTime(view.monitor.nextAt) : '无');
    const summary = [
      `助手：${selectedAgent?.name || '—'}（状态：${view?.status === 'running' ? '运行中' : '空闲'}）`,
      `当前血糖：${bg}｜提示词版本：${ver}`,
      `已授权设备操作：${grantCount} 项｜下次复查：${nextAt}`,
      `当前阶段目标：${goal}`,
    ].join('\n');
    appendLocalCard(summary);
    composerStatus('已展示当前状态（未消耗模型额度）');
    return;
  }
  if (command === 'refresh') {
    composerStatus('正在平滑重载配置并刷新设备数据…');
    try {
      deviceFeed?.refresh?.(true);
      if (selectedAgent && nativeCatalog) {
        await api('native-agents/' + encodeURIComponent(selectedAgent.id) + '/refresh', {});
        await loadAgents();
        void refresh(false);
        composerStatus('已重载助手配置并刷新设备数据');
      } else {
        composerStatus('已刷新设备数据');
      }
    } catch (err) { composerStatus(err.message || '重载失败', true); }
    return;
  }
  if (command === 'compact') {
    composerStatus('正在压缩上下文…');
    try {
      await api('dsh/compact', {});
      composerStatus('上下文压缩完成');
      void refresh(false);
    } catch (err) { composerStatus(err.message || '压缩失败', true); }
    return;
  }
  if (command === 'clear') {
    if (!confirm('确认清空当前助手上下文并开启全新会话？\n（原会话记录会自动归档保留，设备权限和监测设置保持不变）')) return;
    composerStatus('正在归档旧会话并开启全新上下文…');
    try {
      await api('native-agents/' + encodeURIComponent(selectedAgent.id) + '/clear', {});
      pending.clear();
      draft = undefined;
      renderGoalBar(null);
      await loadAgents();
      void refresh(false);
      composerStatus('已开启全新干净会话（旧历史已归档）');
    } catch (err) { composerStatus(err.message || '清空失败', true); }
    return;
  }
  if (command === 'goal') {
    const raw = args.trim();
    if (!raw) {
      appendLocalCard(view?.activeGoal?.text
        ? `🎯 当前阶段目标：${view.activeGoal.text}\n（输入 /goal clear 可清除，或输入 /goal <新目标> 替换）`
        : '当前未设置阶段目标。示例：/goal 今晚 23:00 前平稳控在 5.0–8.0，重点防运动后迟发低血糖');
      return;
    }
    const clearing = ['clear', 'off', 'none', '清除', '取消'].includes(raw.toLowerCase());
    composerStatus(clearing ? '正在清除阶段目标…' : '正在设定阶段目标…');
    try {
      const res = await api('dsh/goal', {goal: clearing ? '' : raw});
      renderGoalBar(res.activeGoal);
      composerStatus(clearing ? '已清除阶段目标' : '阶段目标已生效并通知助手执行');
      void refresh(false);
    } catch (err) { composerStatus(err.message || '设定目标失败', true); }
    return;
  }
  if (command === 'alarm') {
    if (!selectedWorkspace) return;
    const sub = args.trim().toLowerCase();
    try {
      if (sub === 'ack' || sub === 'clear' || sub === '确认') {
        const data = await api('native-workspaces/' + encodeURIComponent(selectedWorkspace.id) + '/alarms');
        for (const a of data.active ?? []) {
          await api('native-workspaces/' + encodeURIComponent(selectedWorkspace.id) + '/alarms/' + encodeURIComponent(a.id) + '/ack', {});
        }
        await refreshWorkspaceAlarms(selectedWorkspace.id);
        composerStatus(data.active?.length ? `已确认 ${data.active.length} 条告警` : '当前没有未确认告警');
      } else {
        await api('native-workspaces/' + encodeURIComponent(selectedWorkspace.id) + '/alarm-policy/test', {});
        await refreshWorkspaceAlarms(selectedWorkspace.id);
        composerStatus('已发送测试告警');
      }
    } catch (err) { composerStatus(err.message || '告警操作失败', true); }
  }
}

$('goal-bar-clear')?.addEventListener('click', () => void runSlashCommand('goal', 'clear'));
$('refresh-native-agent')?.addEventListener('click', () => { $('session-options').open = false; void runSlashCommand('refresh', ''); });
$('compact-native-agent')?.addEventListener('click', () => { $('session-options').open = false; void runSlashCommand('compact', ''); });
$('clear-native-agent')?.addEventListener('click', () => { $('session-options').open = false; void runSlashCommand('clear', ''); });
$('quick-refresh-agent')?.addEventListener('click', () => void runSlashCommand('refresh', ''));

function accept(value) {
  retryAttempts = 0;
  lastLiveEventAt = Date.now();
  const fresh = !view || value.sessionId !== view.sessionId;
  const newGlucose = !fresh && value.cgm?.at && value.cgm.at !== view?.cgm?.at;
  view = value;
  renderGoalBar(value.activeGoal ?? null);
  $('connection')?.classList.toggle('agent-busy', value.status === 'running');
  if (selectedWorkspace?.id && Array.isArray(value.activeAlarms)) {
    alarmController.update(selectedWorkspace.id, value.activeAlarms, value.alarmSound !== false);
  }
  syncModelPicker();
  if (fresh) resetConversation(value.sessionId);
  for (const turn of value.turns) {
    for (const item of turn.items) if (item.requestId) pending.delete(item.requestId);
  }
  setConnection('online');
  render(fresh);
  if (newGlucose) void deviceFeed.refresh();
}

// A standalone bold label can share a CommonMark paragraph with the following
// line. Check its immediate line boundaries without searching inside quotes or code.
function labelEdge(label, side) {
  const after = side === 'nextSibling';
  const adjacent = label[side];
  if (!adjacent || adjacent.nodeName === 'BR') return true;
  if (adjacent.nodeType !== Node.TEXT_NODE) return false;
  const lines = adjacent.data.split('\n');
  const edge = after ? lines[0] : lines.at(-1);
  if (!(after ? /^[ \t]*[:：]?[ \t]*$/ : /^[ \t]*$/).test(edge)) return false;
  return lines.length > 1 || !adjacent[side] || adjacent[side].nodeName === 'BR';
}

function labelBlock(label) {
  if (label.tagName !== 'STRONG') return label;
  const paragraph = label.parentElement;
  if (paragraph.childNodes.length === 1) return paragraph;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  range.setEndBefore(label);
  const before = range.extractContents();
  if (before.textContent.trim() || before.querySelector('*:not(br)')) {
    const first = el('p');
    first.append(before);
    paragraph.before(first);
  }
  const block = el('p');
  block.append(label);
  const tail = paragraph.firstChild;
  if (tail?.nodeType === Node.TEXT_NODE) {
    const suffix = /^[ \t]*[:：][ \t]*/.exec(tail.data)?.[0];
    if (suffix) {
      block.append(suffix);
      tail.deleteData(0, suffix.length);
      if (!tail.length) tail.remove();
    }
  }
  if (paragraph.firstChild?.nodeName === 'BR') paragraph.firstChild.remove();
  paragraph.before(block);
  if (!paragraph.textContent.trim() && !paragraph.querySelector('*:not(br)')) paragraph.remove();
  return block;
}

function foldOperationLog(body, open) {
  const sections = [...body.querySelectorAll(':scope > :is(h1,h2,h3,h4,h5,h6), :scope > p > strong')].filter(label =>
    label.tagName !== 'STRONG' || (labelEdge(label, 'previousSibling') && labelEdge(label, 'nextSibling')));
  const named = name => sections.filter(label => label.textContent.trim().replace(/[：:]$/, '') === name);
  const operations = named('本轮操作'), patients = named('给患者');
  if (operations.length !== 1 || patients.length !== 1) return;
  const operation = operations[0], patient = patients[0];
  const level = label => label.tagName === 'STRONG' ? 7 : Number(label.tagName[1]);
  const next = sections.slice(sections.indexOf(operation) + 1).find(label =>
    label === patient || level(label) <= level(operation));
  const heading = labelBlock(operation);
  const end = next && labelBlock(next);
  const details = el('details', 'assistant-operation-log');
  const summary = el('summary');
  summary.append(...heading.childNodes);
  details.append(summary);
  details.open = open;
  heading.replaceWith(details);
  while (details.nextSibling && details.nextSibling !== end) details.append(details.nextSibling);
}

function messageBody(item, open, toolHints = []) {
  const body = el('div', 'body');
  if (item.type === 'assistant' || item.type === 'user') {
    body.classList.add('message-markdown');
    body.append(renderMarkdown(item.text));
    if (item.type === 'assistant') {
      foldOperationLog(body, open);
      enhanceAssistantBody(body, item.text, toolHints);
    }
  } else body.append(el('p', null, item.text));
  return body;
}

async function openFeedback(context, opener) {
  const revision = navigation;
  try {
    const {mountAgentFeedback} = await import('./workspace-feedback.js?v=7');
    if (revision !== navigation || (context.turnId != null && context.sessionId !== view?.sessionId)) return;
    agentFeedback ??= mountAgentFeedback({api, getDeveloperSessions, dateTime: at => fmt(eventClock, at), shortDateTime: dateTime, tools, signedOut: showLogin});
    agentFeedback.open(context, opener);
  } catch (error) { if (revision === navigation) composerStatus(error.message, true); }
}

function openAgentFeedback(opener, turn, item) {
  const agent = selectedAgent, sessionId = view?.sessionId;
  if (!nativeCatalog || !agent || (turn && !sessionId)) return;
  $('session-options').open = false;
  return openFeedback({agentId: agent.id, agentName: agent.name, workspaceName: selectedWorkspace.name,
    ...(turn && {sessionId, turnId: turn.id, at: item?.at ?? turn.at}),
    ...(item && {itemId: item.id, toolName: item.name})}, opener);
}

let clockWorkspace, clockRun, clockRequest, clockBusy = false;
function drawClock() {
  const points = clockRun.points, index = Number($('clock-cursor').value);
  const [seconds, value] = points[index];
  const values = points.map(p => p[1]);
  const min = Math.floor(Math.min(...values) * 2) / 2 - 0.25;
  const max = Math.ceil(Math.max(...values) * 2) / 2 + 0.25;
  const ctx = $('clock-chart').getContext('2d');
  const x = t => 64 + t / (clockRun.hours * 3600) * 555;
  const y = v => 184 - (v - min) / (max - min) * 150;
  ctx.clearRect(0, 0, 640, 220);
  ctx.font = '18px sans-serif';
  ctx.fillStyle = '#525a57';
  ctx.fillText('mmol/L', 2, 20);
  for (const v of [min, (min + max) / 2, max]) {
    ctx.fillText(v.toFixed(1), 6, y(v) + 5);
    ctx.fillStyle = '#dee5e1'; ctx.fillRect(64, y(v), 555, 1); ctx.fillStyle = '#525a57';
  }
  ctx.fillText('0 h', 64, 212); ctx.fillText(clockRun.hours + ' h', 575, 212);
  ctx.strokeStyle = '#217361'; ctx.lineWidth = 3; ctx.beginPath();
  points.forEach(([t, v], i) => i ? ctx.lineTo(x(t), y(v)) : ctx.moveTo(x(t), y(v)));
  ctx.stroke(); ctx.beginPath(); ctx.arc(x(seconds), y(value), 5, 0, Math.PI * 2); ctx.fillStyle = '#217361'; ctx.fill();
  $('clock-reading').textContent = '快进后 ' + Math.round(seconds / 60) + ' 分钟 · ' + value.toFixed(1) + ' mmol/L';
}
$('clock-cursor').oninput = drawClock;
$('open-clock').onclick = () => {
  if (clockWorkspace !== selectedWorkspace.id) {
    clockWorkspace = selectedWorkspace.id; clockRun = clockRequest = undefined; clockBusy = false;
    $('clock-status').textContent = ''; $('clock-result').hidden = true; $('clock-submit').disabled = false;
  }
  $('clock-dialog').showModal();
  const saved = safeStoreGet(sessionStorage, 'simulation-clock/' + clockWorkspace);
  if (saved && !clockBusy) {
    clockRequest = JSON.parse(saved);
    $('clock-hours').value = clockRequest.hours;
    $('clock-form').requestSubmit();
  }
};
$('clock-form').onsubmit = async event => {
  event.preventDefault();
  if (clockBusy) return;
  const hours = $('clock-hours').valueAsNumber, id = clockWorkspace;
  if (clockRequest?.hours !== hours) clockRequest = {hours, requestId: crypto.randomUUID()};
  const request = clockRequest;
  safeStoreSet(sessionStorage, 'simulation-clock/' + id, JSON.stringify(request));
  clockBusy = $('clock-submit').disabled = true;
  $('clock-status').textContent = '正在推进仿真时间…';
  try {
    const route='native-workspaces/' + encodeURIComponent(id) + '/advance';
    let run;
    let retry = true;
    do {
      run=await api(route,{...request,interactive:true,retry});
      retry = false;
      if (clockWorkspace!==id || clockRequest!==request) return;
      if(run.pending){
        $('clock-status').textContent='已快进 '+Math.round(run.elapsed/60000)+' 分钟 · '+(run.phase==='waiting'?'等待助手完成本轮':'正在推进');
        await new Promise(resolve=>setTimeout(resolve,1500));
      }
    } while(run.pending);
    if (clockWorkspace !== id || clockRequest !== request) return;
    safeStoreRemove(sessionStorage, 'simulation-clock/' + id);
    clockRun = run; clockRequest = undefined;
    $('clock-cursor').max = String(run.points.length - 1);
    $('clock-cursor').value = $('clock-cursor').max;
    $('clock-result').hidden = !run.points.length;
    if (run.points.length) drawClock();
    $('clock-status').textContent = run.deliveries?.length ? '已通知 ' + run.deliveries.length + ' 个助手复查，请在原会话查看操作。' : '时间已推进，当前没有运行中的助手。';
  } catch (error) { if (clockWorkspace === id) $('clock-status').textContent = error.message; }
  finally { if (clockWorkspace === id) clockBusy = $('clock-submit').disabled = false; }
};
let skillsPanel;
let skillsPanelPromise;
async function openSkillsDialog(initialMode = 'personal') {
  try {
    setNavOpen(false);
    $('session-options').open = false;
    if (!skillsPanel) {
      const {mountSkillsPanel} = await (skillsPanelPromise ??= import('./skills-panel.js?v=4'));
      skillsPanel ??= mountSkillsPanel({
        dialog: $('skills-dialog'),
        api,
        isAdmin: isAdminUser,
        getWorkspace: () => selectedWorkspace,
      });
    }
    void skillsPanel.open(initialMode);
    noteMobileOverlayOpen();
  } catch (err) { composerStatus(err?.message || '技能面板加载失败', true); }
}
$('open-skills')?.addEventListener('click', () => void openSkillsDialog('global'));
$('open-therapy-skills')?.addEventListener('click', () => void openSkillsDialog('personal'));
$('menu-therapy-skills')?.addEventListener('click', () => void openSkillsDialog('personal'));
$('open-persona').onclick = async () => {
  const dialog = $('persona-dialog');
  $('persona-version').textContent = '';
  $('persona-text').textContent = '正在读取…';
  dialog.showModal();
  try {
    if (!agentId) throw Error('请先选择正在运行的助手');
    const persona = await api('dsh/persona');
    $('persona-version').textContent = '当前版本 ' + persona.version;
    $('persona-text').textContent = persona.text;
  } catch (error) { $('persona-text').textContent = error.message; }
};
$('open-workspace-feedback').onclick = event => {
  setNavOpen(false);
  return openFeedback({workspaces, agents, workspaceId: selectedWorkspace?.id}, event.currentTarget);
};
$('open-agent-feedback').onclick = () => openAgentFeedback($('session-options').querySelector('summary'));

function feedbackButton(turn, item) {
  const button = el('button', 'turn-feedback', '反馈');
  button.type = 'button';
  button.title = item ? '反馈此操作' : '反馈这一轮会话';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-haspopup', 'dialog');
  button.onclick = () => openAgentFeedback(button, turn, item);
  return button;
}

function renderItem(item, open = false, toolHints = []) {
  if (item.type === 'compact') return el('p', 'compact', '已整理会话记录 · ' + time(item.at));
  if (item.type === 'tool' || item.type === 'monitor' || item.type === 'schedule') {
    const details = el('details', 'item fold ' + item.type);
    details.dataset.item = item.id;
    details.open = open;
    const summary = el('summary', null, item.type === 'tool' ? tools[item.name] ?? '工具调用' : author[item.type]);
    if (item.type === 'tool') {
      const commandStatus = deviceCommandStatus(item);
      if (commandStatus) {
        details.classList.add('device-command');
        summary.prepend(el('span', 'sr-only', '设备指令，'));
      }
      summary.append(el('span', item.error ? 'tool-status error' : 'tool-status',
        commandStatus ?? (item.error ? '失败' : item.output != null ? '已返回' : '运行中')));
    }
    summary.append(el('time', 'time', time(item.at)));
    const body = el('div', 'detail-body');
    if (item.type === 'tool') {
      if (!tools[item.name] && item.name) body.append(el('p', 'label', item.name));
      if (item.input) body.append(el('p', 'label', '输入'), el('pre', null, item.input));
      if (item.output) body.append(el('p', 'label', '结果'), el('pre', null, item.output));
      if (!item.input && !item.output) body.append(el('p', null, '等待工具返回'));
    } else body.textContent = item.text;
    details.append(summary, body);
    return details;
  }
  const node = el('article', 'item ' + item.type + (item.pending ? ' pending' : ''));
  const head = el('div', 'item-head');
  const name = item.type === 'assistant' ? selectedAgent?.name || '助手' : author[item.type];
  head.append(
    el('strong', item.type === 'user' || item.type === 'assistant' ? 'sr-only' : 'author', name),
    el('time', 'time', item.pending ? (item.uploading ? '正在发送…' : '等待回复') : time(item.at)),
  );
  const body = messageBody(item, open, item.type === 'assistant' ? toolHints : []);
  if (item.type === 'assistant') {
    const strip = body.querySelector(':scope > .assistant-highlights');
    if (strip) {
      strip.append(head.querySelector('time'));
      node.append(head.querySelector('strong'), body);
    } else {
      node.append(head, body);
    }
  } else {
    node.append(head, body);
  }
  return node;
}

function sourceName(turn) {
  return author[turn.items.find(item => ['user', 'monitor', 'schedule'].includes(item.type))?.type] ?? '会话活动';
}

function activityButton(turn, full = false) {
  const button = el('button', 'activity-row');
  button.type = 'button';
  button.dataset.status = turn.status;
  const label = el('span', 'item-label');
  label.append(el('strong', null, sourceName(turn)), el('small', null, status[turn.status] ?? '已结束'));
  const dot = el('i');
  dot.setAttribute('aria-hidden', 'true');
  button.append(dot, label, el('time', 'time', full ? dateTime(turn.at) : time(turn.at)));
  button.onclick = () => selectTab('chat', turn.id);
  return button;
}

let conversation;
let timeline;
const dayRows = new Map();
const chatRows = new Map();
const CTX_BJ_OFFSET_MS = 8 * 3_600_000;
const CTX_ACTION_TOOLS = new Set([
  'aaps_bolus', 'aaps_extended_bolus', 'aaps_cancel_extended_bolus',
  'aaps_temp_basal_absolute', 'aaps_temp_basal_percent', 'aaps_cancel_temp_basal',
  'aaps_temp_target', 'aaps_record_carbs', 'aaps_update_safety_limits', 'aaps_update_profile',
]);
let contextNav = {
  selectedDate: null,
  selectedPeriod: null,
  filter: 'all',
  query: '',
  subOpen: false,
  loadedDays: new Set(),
  loadingDate: null,
  error: '',
  dayStripKey: '',
};

function ctxDateKey(at) {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + CTX_BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function ctxPeriodId(at) {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) return 'morning';
  const h = new Date(ms + CTX_BJ_OFFSET_MS).getUTCHours();
  if (h < 6) return 'night';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

function ctxDayShortLabel(day) {
  const today = ctxDateKey(Date.now());
  const yesterday = ctxDateKey(Date.now() - 86_400_000);
  if (day.date === today) return '今天';
  if (day.date === yesterday) return '昨天';
  const parts = String(day.date || '').split('-');
  return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : (day.label || day.date);
}

function turnMatchesContextFilter(turn, filter, query) {
  if (filter === 'user' && !turn.items.some(i => i.type === 'user')) return false;
  if (filter === 'action' && !turn.items.some(i => i.type === 'tool' && CTX_ACTION_TOOLS.has(i.name))) return false;
  if (filter === 'compact' && !turn.items.some(i => i.type === 'compact')) return false;
  if (query) {
    const q = query.toLowerCase();
    const hit = turn.items.some(i => {
      if (typeof i.text === 'string' && i.text.toLowerCase().includes(q)) return true;
      if (typeof i.name === 'string' && (i.name.toLowerCase().includes(q) || (tools[i.name] ?? '').toLowerCase().includes(q))) return true;
      if (typeof i.input === 'string' && i.input.toLowerCase().includes(q)) return true;
      if (typeof i.output === 'string' && i.output.toLowerCase().includes(q)) return true;
      return false;
    });
    if (!hit) return false;
  }
  return true;
}

function resetConversation(sessionId) {
  timeline?.clear();
  conversation = {sessionId, turns: new Map(), before: undefined, oldest: Infinity, error: ''};
  contextNav = {
    selectedDate: null,
    selectedPeriod: null,
    filter: 'all',
    query: '',
    subOpen: false,
    loadedDays: new Set(),
    loadingDate: null,
    error: '',
    dayStripKey: '',
  };
  const searchEl = $('ctx-search');
  if (searchEl) searchEl.value = '';
  chatRows.clear();
  dayRows.clear();
  $('thread-content').replaceChildren();
  renderContextNav();
}

async function selectContextDate(dateKey) {
  const target = dateKey || null;
  contextNav.selectedDate = target;
  contextNav.selectedPeriod = null;
  contextNav.error = '';
  if (target) contextNav.subOpen = true;
  renderContextNav();
  if (!target) {
    renderThread(false);
    return;
  }
  const state = conversation;
  if (state?.sessionId && !contextNav.loadedDays.has(target)) {
    contextNav.loadingDate = target;
    renderContextNav();
    try {
      const res = await api('dsh/day?date=' + encodeURIComponent(target));
      if (state !== conversation) return;
      if (Array.isArray(res?.turns)) {
        mergeTurns(state.turns, res.turns, false);
        for (const turn of res.turns) for (const item of turn.items) {
          const at = Number(new Date(item.at));
          if (Number.isFinite(at)) state.oldest = Math.min(state.oldest, at);
        }
      }
      contextNav.loadedDays.add(target);
    } catch (err) {
      if (state === conversation) contextNav.error = err.message || '加载失败';
    } finally {
      if (contextNav.loadingDate === target) contextNav.loadingDate = null;
    }
  }
  if (state !== conversation) return;
  renderContextNav();
  const isToday = target === ctxDateKey(Date.now());
  renderThread(isToday);
  if (!isToday) {
    $('thread').scrollTop = 0;
    syncLatestButton();
  }
}

function jumpToContextPeriod(periodId) {
  contextNav.selectedPeriod = periodId;
  renderContextNav();
  const turns = getVisibleContextTurns();
  const match = turns.find(t => ctxPeriodId(t.at) === periodId);
  if (!match) return;
  const node = $('turn-' + match.id);
  if (!node) return;
  node.scrollIntoView({behavior: 'smooth', block: 'start'});
  node.classList.remove('ctx-jump-flash');
  void node.offsetWidth;
  node.classList.add('ctx-jump-flash');
}

function getVisibleContextTurns() {
  const allTurns = [...(conversation?.turns.values() ?? [])].sort((a, b) => a.id - b.id);
  const {selectedDate, filter, query} = contextNav;
  const trimmedQuery = query.trim();
  if (!selectedDate && filter === 'all' && !trimmedQuery) return allTurns;
  return allTurns.filter(turn => {
    if (selectedDate && ctxDateKey(turn.at) !== selectedDate) return false;
    return turnMatchesContextFilter(turn, filter, trimmedQuery);
  });
}

function renderContextNav(visibleCount = null, totalInScope = null) {
  const nav = $('context-nav');
  const mobBtn = $('mobile-history-toggle');
  if (!nav) return;
  const dayIndex = view?.dayIndex;
  const days = Array.isArray(dayIndex?.days) ? dayIndex.days : [];
  const show = activeTab === 'chat' && Boolean(selectedAgent) && Boolean(view) && days.length > 0;
  nav.hidden = !show;
  const hasActiveCtx = Boolean(contextNav.selectedDate || contextNav.filter !== 'all' || contextNav.query.trim());
  if (mobBtn) {
    mobBtn.hidden = !show;
    const expanded = mobileHistoryExpanded || hasActiveCtx;
    mobBtn.setAttribute('aria-expanded', String(expanded));
    mobBtn.classList.toggle('is-active', hasActiveCtx);
    const activeDayObj = contextNav.selectedDate ? days.find(d => d.date === contextNav.selectedDate) : null;
    mobBtn.textContent = activeDayObj
      ? `${ctxDayShortLabel(activeDayObj)} ${expanded ? '▴' : '▾'}`
      : hasActiveCtx
        ? `已筛选 ${expanded ? '▴' : '▾'}`
        : `历史 ${expanded ? '▴' : '▾'}`;
  }
  nav.classList.toggle('mobile-collapsed', !mobileHistoryExpanded && !hasActiveCtx);
  if (!show) return;

  const strip = $('ctx-day-strip');
  const dayStripKey = `${contextNav.selectedDate ?? ''}|${dayIndex.totalDays}|${dayIndex.totalTurns}|` +
    days.map(d => `${d.date}:${d.turnCount}:${d.actionCount}`).join(',');
  if (contextNav.dayStripKey !== dayStripKey) {
    contextNav.dayStripKey = dayStripKey;
    const prevScrollLeft = strip.scrollLeft;
    const pills = [];
    const allBtn = el('button', 'ctx-day-pill');
    allBtn.type = 'button';
    allBtn.setAttribute('role', 'tab');
    allBtn.setAttribute('aria-selected', String(!contextNav.selectedDate));
    allBtn.title = `连续查看全部 ${dayIndex.totalDays} 天共 ${dayIndex.totalTurns} 轮上下文（上滑自动载入更早历史）`;
    allBtn.append(
      document.createTextNode('全部'),
      el('span', 'ctx-day-count', `${dayIndex.totalDays}天·${dayIndex.totalTurns}`),
    );
    allBtn.onclick = () => void selectContextDate(null);
    pills.push(allBtn);

    for (const day of days) {
      const btn = el('button', 'ctx-day-pill');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      const active = contextNav.selectedDate === day.date;
      btn.setAttribute('aria-selected', String(active));
      btn.title = `${day.label} · 共 ${day.turnCount} 轮` +
        (day.userCount ? ` · ${day.userCount} 次对话` : '') +
        (day.actionCount ? ` · ${day.actionCount} 次设备指令` : '') +
        (day.compactCount ? ` · ${day.compactCount} 次压缩` : '');
      if (day.actionCount > 0) {
        const dot = el('i', 'ctx-action-dot');
        dot.setAttribute('aria-hidden', 'true');
        btn.append(dot);
      }
      btn.append(
        document.createTextNode(ctxDayShortLabel(day)),
        el('span', 'ctx-day-count', String(day.turnCount)),
      );
      btn.onclick = () => void selectContextDate(day.date);
      pills.push(btn);
    }
    strip.replaceChildren(...pills);
    strip.scrollLeft = prevScrollLeft;
  }

  const loadingPill = $('ctx-loading-pill');
  loadingPill.hidden = !contextNav.loadingDate;
  if (contextNav.loadingDate) loadingPill.textContent = `载入 ${contextNav.loadingDate.slice(5)}…`;

  const hasSubFilter = contextNav.filter !== 'all' || Boolean(contextNav.query.trim());
  const subOpen = contextNav.subOpen || hasSubFilter;
  const subToggle = $('ctx-sub-toggle');
  subToggle.setAttribute('aria-expanded', String(subOpen));
  subToggle.classList.toggle('has-active', hasSubFilter);
  subToggle.textContent = subOpen ? '时段/筛选 ▴' : '时段/筛选 ▾';
  $('ctx-sub-bar').hidden = !subOpen;

  const periodRow = $('ctx-period-row');
  const activeDay = contextNav.selectedDate ? days.find(d => d.date === contextNav.selectedDate) : null;
  if (activeDay && Array.isArray(activeDay.periods) && activeDay.periods.length) {
    periodRow.hidden = false;
    const periodButtons = activeDay.periods.map(p => {
      const btn = el('button', 'ctx-period-pill' + (contextNav.selectedPeriod === p.id ? ' active' : ''));
      btn.type = 'button';
      btn.title = `跳到 ${activeDay.label} ${p.label}（${p.count} 轮${p.actionCount ? ` · ${p.actionCount} 次给药` : ''}）`;
      btn.append(document.createTextNode(p.label), el('small', null, String(p.count)));
      btn.onclick = () => jumpToContextPeriod(p.id);
      return btn;
    });
    $('ctx-period-strip').replaceChildren(...periodButtons);
    const idx = days.findIndex(d => d.date === activeDay.date);
    const prevDay = idx >= 0 && idx + 1 < days.length ? days[idx + 1] : null;
    const nextDay = idx > 0 ? days[idx - 1] : null;
    const prevBtn = $('ctx-prev-day');
    const nextBtn = $('ctx-next-day');
    prevBtn.disabled = !prevDay;
    prevBtn.onclick = prevDay ? () => void selectContextDate(prevDay.date) : null;
    nextBtn.disabled = !nextDay;
    nextBtn.onclick = nextDay ? () => void selectContextDate(nextDay.date) : null;
  } else {
    periodRow.hidden = true;
  }

  for (const btn of $('ctx-filter-strip').querySelectorAll('[data-ctx-filter]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.ctxFilter === contextNav.filter));
  }
  $('ctx-search-clear').hidden = !contextNav.query;

  const metaEl = $('ctx-match-meta');
  if (contextNav.error) {
    metaEl.textContent = '载入失败：' + contextNav.error;
  } else if (visibleCount != null && totalInScope != null) {
    if (contextNav.selectedDate) {
      const expected = activeDay?.turnCount ?? totalInScope;
      metaEl.textContent = hasSubFilter
        ? `筛选命中 ${visibleCount} / ${expected} 轮`
        : `${activeDay?.label ?? contextNav.selectedDate} 完整 ${visibleCount} 轮`;
    } else {
      const loaded = conversation?.turns?.size ?? totalInScope;
      metaEl.textContent = hasSubFilter
        ? `已载入 ${loaded} 轮中命中 ${visibleCount} 轮`
        : `已载入 ${loaded} / ${dayIndex.totalTurns} 轮`;
    }
  }

  const loadMoreBtn = $('ctx-load-more-days');
  const canLoadMore = !contextNav.selectedDate && conversation?.before !== null;
  loadMoreBtn.hidden = !canLoadMore;
  loadMoreBtn.disabled = Boolean(conversation?.fetching);
  loadMoreBtn.textContent = conversation?.fetching ? '载入中…' : '载入更早历史';
}

$('ctx-sub-toggle')?.addEventListener('click', () => {
  contextNav.subOpen = !contextNav.subOpen;
  renderContextNav();
});
$('ctx-filter-strip')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-ctx-filter]');
  if (!btn) return;
  contextNav.filter = btn.dataset.ctxFilter || 'all';
  renderThread(false);
});
$('ctx-search')?.addEventListener('input', event => {
  contextNav.query = event.target.value || '';
  renderThread(false);
});
$('ctx-search-clear')?.addEventListener('click', () => {
  contextNav.query = '';
  const input = $('ctx-search');
  if (input) { input.value = ''; input.focus(); }
  renderThread(false);
});
$('ctx-load-more-days')?.addEventListener('click', () => {
  if (conversation) void loadConversationPage(conversation);
});

function getTimeline() {
  return timeline ??= createSessionTimeline({
    root: $('session-timeline'), thread: $('thread'), dateTime: at => fmt(eventClock, at), toolName: name => tools[name] ?? name,
    getGlucoseContext: () => ({
      points: latestDeviceData?.trend?.points ?? [],
      range: selectedWorkspace?.glucoseRange ?? latestDeviceData?.trend?.target ?? null,
    }),
    loadOlder: () => void loadConversationPage(conversation),
    async loadUntil(at, signal) {
      const state = conversation;
      while (!signal.aborted && state === conversation && state.before !== null && state.oldest > at) {
        await readConversationPage(state);
        if (state.error) throw Error(state.error);
      }
      if (!signal.aborted && state === conversation) renderThread();
    },
  });
}

function readConversationPage(state) {
  if (state.fetching) return state.fetching;
  state.error = '';
  const previous = state.before;
  const route = 'dsh/history' + (previous == null ? '' : '?before=' + encodeURIComponent(previous));
  state.fetching = (async () => {
    try {
      const page = await api(route);
      if (state !== conversation) return;
      if (state.sessionId !== page.sessionId) throw Error('会话已切换，请刷新后重试');
      if (page.nextBefore != null && page.nextBefore === previous) throw Error('历史游标没有前移，请重试');
      mergeTurns(state.turns, page.turns, false);
      for (const turn of page.turns) for (const item of turn.items) {
        const at = Number(new Date(item.at));
        if (Number.isFinite(at)) state.oldest = Math.min(state.oldest, at);
      }
      state.before = page.nextBefore ?? null;
    } catch (error) {
      if (state === conversation) state.error = error.message;
    } finally {
      state.fetching = undefined;
    }
  })();
  return state.fetching;
}

async function loadConversationPage(state) {
  if (!state?.sessionId || state.before === null || state.fetching) return;
  const request = readConversationPage(state);
  renderThread();
  await request;
  if (state === conversation && activeTab === 'chat') renderThread();
}

// Retain each disclosure while new steps arrive or an older page prepends to the run.
function groupTurnSteps(nodes, row) {
  const children = [];
  const previous = row.stepGroups;
  row.stepGroups = new Map();
  const reused = new Set();
  for (let i = 0; i < nodes.length;) {
    const start = i;
    while (i < nodes.length && nodes[i].matches('.tool:not(.device-command), .compact')) i++;
    if (i === start) {
      children.push(nodes[i++]);
      continue;
    }
    const steps = nodes.slice(start, i);
    const prior = steps.map(step => previous.get(step.id)).find(group => group && !reused.has(group));
    const group = prior ?? el('details', 'turn-steps');
    if (!prior) group.append(el('summary', null, '处理过程'), el('div', 'turn-steps-list'));
    const summaryEl = group.firstElementChild;
    if (summaryEl) summaryEl.textContent = steps.length > 1 ? `处理过程 · ${steps.length} 步` : '处理过程';
    reused.add(group);
    for (const step of steps) row.stepGroups.set(step.id, group);
    alignChildren(group.lastElementChild, steps);
    children.push(group);
  }
  return children;
}

function chatGroup(turn) {
  let row = chatRows.get(turn.id);
  if (row?.turn === turn) return row.group;
  if (!row) {
    const group = el('section', 'turn');
    group.id = 'turn-' + turn.id;
    group.setAttribute('aria-label', '第 ' + turn.id + ' 轮');
    row = {group, items: new Map(), stepGroups: new Map()};
    chatRows.set(turn.id, row);
  }
  const nodes = [];
  let lastVisibleMinute;
  let focused = row.group.contains(document.activeElement) ? document.activeElement : null;
  const turnToolHints = turn.items
    .filter(item => item.type === 'tool' && !item.error && deviceCommandStatus(item))
    .map(item => ({kind: 'device', name: item.name, label: '已执行' + (tools[item.name] ?? item.name)}));
  for (const item of turn.items) {
    let cached = row.items.get(item.id);
    if (!cached || item !== cached.item) {
      const open = cached?.node.open ?? cached?.node.querySelector('.assistant-operation-log')?.open;
      const node = renderItem(item, open, turnToolHints);
      if (nativeCatalog && isAdminUser() && item.type === 'tool') node.querySelector('.detail-body').prepend(feedbackButton(turn, item));
      node.id = anchorId(turn, item);
      if (focused && cached?.node.contains(focused)) {
        const target = focused.matches('.turn-feedback') ? '.turn-feedback' : focused.matches('a[href]') ? 'a[href="' + CSS.escape(focused.getAttribute('href')) + '"]' : 'summary';
        focused = node.querySelector(target);
      }
      row.items.set(item.id, cached = {item, node});
    }
    if (['user', 'assistant', 'monitor', 'schedule'].includes(item.type) || cached.node.classList.contains('device-command')) {
      const minute = Math.floor(new Date(item.at).getTime() / 60000);
      cached.node.classList.toggle('repeated-time', !item.pending && Number.isFinite(minute) && minute === lastVisibleMinute);
      lastVisibleMinute = minute;
    }
    nodes.push(cached.node);
  }
  const children = groupTurnSteps(nodes, row);
  if (turn.status !== 'completed') {
    const marker = el('p', 'turn-status', status[turn.status] ?? '已结束');
    marker.dataset.status = turn.status;
    children.push(marker);
  }
  if (nativeCatalog && isAdminUser()) {
    row.feedback ??= (() => {
      const bar = el('div', 'turn-footer');
      bar.append(feedbackButton(turn));
      return bar;
    })();
    children.push(row.feedback);
  }
  alignChildren(row.group, children);
  if (focused?.isConnected && focused !== document.activeElement) focused.focus({preventScroll: true});
  row.turn = turn;
  return row.group;
}

let progressiveRenderCap = Infinity;
let progressiveExpandTimer = 0;
function clearProgressiveExpand() {
  if (progressiveExpandTimer) { clearTimeout(progressiveExpandTimer); progressiveExpandTimer = 0; }
}

function renderThread(reset = false) {
  const thread = $('thread'), list = $('thread-content');
  const chat = activeTab === 'chat';
  const axis = getTimeline();
  const atEnd = !axis.isPinned() && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 64;
  const location = chat && !reset ? axis.location() : null;
  const rows = [];
  if (view && conversation.snapshot !== view.turns) {
    mergeTurns(conversation.turns, view.turns, true);
    conversation.snapshot = view.turns;
  }
  const allTurns = [...(conversation?.turns.values() ?? [])].sort((a, b) => a.id - b.id);
  const visibleAll = chat ? getVisibleContextTurns() : allTurns;
  const hasCtxFilter = Boolean(contextNav.selectedDate || contextNav.filter !== 'all' || contextNav.query.trim());
  if (reset && chat && !hasCtxFilter && visibleAll.length > 22) {
    progressiveRenderCap = 18;
    clearProgressiveExpand();
    const targetSession = conversation?.sessionId;
    const expand = () => {
      progressiveExpandTimer = 0;
      if (conversation?.sessionId !== targetSession || progressiveRenderCap === Infinity) return;
      progressiveRenderCap = Infinity;
      if (activeTab === 'chat') renderThread(false);
    };
    progressiveExpandTimer = setTimeout(() => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(expand, {timeout: 350});
      else requestAnimationFrame(expand);
    }, 90);
  } else if (hasCtxFilter || !chat) {
    progressiveRenderCap = Infinity;
    clearProgressiveExpand();
  }
  const turns = (chat && !hasCtxFilter && Number.isFinite(progressiveRenderCap) && visibleAll.length > progressiveRenderCap)
    ? visibleAll.slice(-progressiveRenderCap)
    : visibleAll;
  const dayMetaByKey = new Map((view?.dayIndex?.days ?? []).map(d => [d.date, d]));
  if (!allTurns.length && !pending.size) {
    if (selectedAgent && view && chat) {
      const welcome = el('div', 'chat-welcome');
      const emblem = el('div', 'chat-welcome-emblem');
      emblem.append(el('span', 'brand-icon'));
      welcome.append(
        emblem,
        el('h2', 'chat-welcome-title', selectedAgent.name || '控糖助手'),
        el('p', 'chat-welcome-sub', '陪你轻松记录餐食、查看血糖走势与安全控糖～'),
      );
      const grid = el('div', 'chat-welcome-grid');
      const fillOrSend = promptText => {
        const box = $('message');
        if (!box || box.disabled) return;
        box.value = promptText;
        autoResizeComposer(true);
        syncComposerState();
        $('composer').requestSubmit();
      };
      const cards = [
        {label: '今日血糖', tone: 'rose', icon: '🩸', onClick: () => fillOrSend('帮我总结一下今天的血糖走势、达标率和波动情况')},
        {label: '拍照记餐', tone: 'teal', icon: '📷', onClick: () => { const pk = $('image-picker'); if (pk) pk.open = true; $('pick-image')?.click(); }},
        {label: '快捷指令', tone: 'amber', icon: '✦', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => $('quick-action-trigger')?.click()},
        {label: '个人疗法', tone: 'indigo', icon: '📘', show: Boolean(nativeCatalog && selectedWorkspace), onClick: () => void openSkillsDialog('personal')},
        {label: '实时监测', tone: 'green', icon: '📈', onClick: () => { if (isMobileViewport()) setMobileView('monitor'); else toggleInspector(true); }},
        {label: '控糖统计', tone: 'slate', icon: '◔', onClick: () => { if (isMobileViewport()) setMobileView('stats'); else toggleInspector(true); }},
      ].filter(c => c.show !== false);
      for (const c of cards) {
        const cardBtn = el('button', `chat-welcome-card is-${c.tone}`);
        cardBtn.type = 'button';
        cardBtn.append(el('span', 'chat-welcome-icon', c.icon), el('span', 'chat-welcome-lbl', c.label));
        cardBtn.onclick = c.onClick;
        grid.append(cardBtn);
      }
      welcome.append(grid);
      rows.push(welcome);
    } else {
      const message = !selectedWorkspace ? '还没有工作区' : !selectedAgent ? '此工作区还没有助手' :
        view ? '此会话还没有消息。' : selectedAgent.enabled ? '正在连接 ' + selectedAgent.name + '。' : selectedAgent.name + ' 已暂停。';
      const intro = el('div', 'empty');
      intro.append(el('p', null, message));
      if (nativeCatalog && !selectedAgent && !$('workspace').hidden) {
        const create = el('button', 'btn-chip', selectedWorkspace ? '新建助手' : '连接工作区');
        create.type = 'button';
        create.onclick = () => selectedWorkspace ? openAgentEditor(selectedWorkspace) : openWorkspaceSettings();
        intro.append(create);
      }
      rows.push(intro);
    }
  } else if (!chat) {
    const feed = el('div', 'activity-page');
    for (const turn of [...allTurns].reverse()) feed.append(activityButton(turn, true));
    rows.push(feed);
  } else if (!turns.length && hasCtxFilter && !contextNav.loadingDate) {
    const emptyFilter = el('div', 'empty');
    emptyFilter.append(el('p', null, '当前日期或筛选条件下没有匹配的记录。'));
    const resetBtn = el('button', 'btn-chip', '清空筛选查看全部');
    resetBtn.type = 'button';
    resetBtn.onclick = () => {
      contextNav.filter = 'all';
      contextNav.query = '';
      if ($('ctx-search')) $('ctx-search').value = '';
      void selectContextDate(null);
    };
    emptyFilter.append(resetBtn);
    rows.push(emptyFilter);
  } else {
    let day;
    for (const turn of turns) {
      const nextDay = fmt(date, turn.at);
      if (nextDay !== day) {
        day = nextDay;
        const dKey = ctxDateKey(turn.at);
        const meta = dKey ? dayMetaByKey.get(dKey) : null;
        const dayText = meta ? `${day} · ${meta.turnCount} 轮` : day;
        let row = dayRows.get(turn.id);
        if (!row) {
          row = el('p', 'day', dayText);
          dayRows.set(turn.id, row);
        } else if (row.textContent !== dayText) {
          row.textContent = dayText;
        }
        rows.push(row);
      }
      rows.push(chatGroup(turn));
    }
    if (!contextNav.selectedDate || contextNav.selectedDate === ctxDateKey(Date.now())) {
      for (const item of pending.values()) {
        if (!item._node) item._node = renderItem(item);
        else {
          const t = item._node.querySelector('time.time');
          const wanted = item.uploading ? '正在发送…' : '等待回复';
          if (t && t.textContent !== wanted) t.textContent = wanted;
        }
        rows.push(item._node);
      }
    }
  }
  alignChildren(list, rows);
  if (chat) {
    renderContextNav(visibleAll.length, allTurns.length);
    axis.update(turns, {more: Boolean(view) && !contextNav.selectedDate && conversation.before !== null,
      error: conversation?.error && '重试载入历史 · ' + conversation.error, loading: Boolean(conversation?.fetching)});
    if (reset || (atEnd && (!contextNav.selectedDate || contextNav.selectedDate === ctxDateKey(Date.now())))) thread.scrollTop = thread.scrollHeight;
    else axis.restore(location);
    axis.sync();
  } else {
    renderContextNav();
    if (reset) thread.scrollTop = 0;
    axis.clear();
  }
  syncLatestButton();
}

function maybeAutoLoadOlderOnScroll() {
  if (activeTab !== 'chat') return;
  if (Number.isFinite(progressiveRenderCap)) {
    const thread = $('thread');
    if (thread.scrollTop < 260) {
      progressiveRenderCap = Infinity;
      clearProgressiveExpand();
      renderThread(false);
      return;
    }
  }
  if (contextNav.selectedDate || contextNav.filter !== 'all' || contextNav.query.trim()) return;
  if (!view || !conversation?.sessionId || conversation.before === null) return;
  if (conversation.fetching || conversation.error) return;
  const thread = $('thread');
  if (thread.scrollHeight <= thread.clientHeight + 80) return;
  if (thread.scrollTop < 140) void loadConversationPage(conversation);
}

function syncLatestButton() {
  const thread = $('thread');
  $('jump-latest').hidden = activeTab !== 'chat' || thread.scrollHeight - thread.clientHeight - thread.scrollTop < 96;
}
$('thread').addEventListener('scroll', () => {
  syncLatestButton();
  maybeAutoLoadOlderOnScroll();
}, {passive: true});
new ResizeObserver(syncLatestButton).observe($('thread'));
$('jump-latest').onclick = () => {
  const thread = $('thread');
  thread.scrollTop = thread.scrollHeight;
  thread.focus({preventScroll: true});
  syncLatestButton();
};

let lastChartNextWakeAt = null;
function activeNextWakeAt() {
  if (selectedAgent?.enabled === false) return null;
  const times = (view?.conditions ?? [])
    .filter(c => c?.type === 'time' && Number.isFinite(c.at))
    .map(c => c.at);
  return times.length ? Math.min(...times) : null;
}

function wakeDescription(conditions) {
  if (!conditions.length) return '未登记';
  const signed = v => `${v >= 0 ? '+' : ''}${v}`;
  return conditions.map(condition => {
    const prefix = condition.label ? `[${condition.label}] ` : '';
    let text = '等待条件';
    if (condition.type === 'time') text = dateTime(condition.at) + ' 到点';
    else if (condition.type === 'glucose_threshold') {
      const parts = [];
      if (Number.isFinite(condition.below)) parts.push(`跌破 ≤ ${condition.below} mmol/L`);
      if (Number.isFinite(condition.above)) parts.push(`突破 ≥ ${condition.above} mmol/L`);
      text = parts.join(' / ') || '绝对阈值';
    } else if (condition.type === 'glucose_hold') {
      const parts = [];
      if (Number.isFinite(condition.above)) parts.push(`持续 ≥ ${condition.above}`);
      if (Number.isFinite(condition.below)) parts.push(`持续 ≤ ${condition.below}`);
      text = `${parts.join(' / ') || '滞留'}（${condition.holdMinutes ?? 20}m，${condition.waitMinutes ?? 15}m后生效）`;
    } else if (condition.type === 'slope_threshold') {
      const parts = [];
      if (Number.isFinite(condition.abovePerHr)) parts.push(`斜率 ≥ ${signed(condition.abovePerHr)}/h`);
      if (Number.isFinite(condition.belowPerHr)) parts.push(`斜率 ≤ ${signed(condition.belowPerHr)}/h`);
      const bgGate = [];
      if (Number.isFinite(condition.minBg)) bgGate.push(`≥${condition.minBg}`);
      if (Number.isFinite(condition.maxBg)) bgGate.push(`≤${condition.maxBg}`);
      text = `${parts.join(' / ') || '斜率阈值'}${bgGate.length ? `（BG ${bgGate.join('且')}）` : ''}`;
    } else if (condition.type === 'slope_inflection') {
      const dir = condition.direction === 'up' ? '上翘拐点' : '下拐拐点';
      const bgGate = Number.isFinite(condition.minBg) ? `（BG≥${condition.minBg}）` : Number.isFinite(condition.maxBg) ? `（BG≤${condition.maxBg}）` : '';
      text = `${dir} |Δv|≥${condition.minDeltaPerHr ?? 2.0}/h${bgGate}`;
    } else if (condition.type === 'forecast_deviation') {
      const parts = [];
      if (Number.isFinite(condition.aboveMmolL)) parts.push(`高于预期 ≥ +${condition.aboveMmolL}`);
      if (Number.isFinite(condition.belowMmolL)) parts.push(`低于预期 ≥ -${condition.belowMmolL}`);
      if (!parts.length) parts.push(`偏离预期 ≥ ±${condition.deviationMmolL ?? 1.0}`);
      text = `${parts.join(' / ')} mmol/L`;
    } else if (condition.type === 'glucose_change') {
      text = '较登记时血糖' + ({up: '升高', down: '下降', either: '变化'}[condition.direction] ?? '变化') + ' ≥ ' + condition.changeMmolL + ' mmol/L';
    } else if (condition.type === 'operation_terminal') {
      text = (condition.operationId ?? '指定设备操作') + ' 收到成功或失败回执';
    }
    return prefix + text;
  }).join(' 或 ');
}

function renderWakeOverview() {
  const sources = selectedAgent?.wakeSources;
  const conditions = view?.conditions ?? [];
  const schedules = view?.schedules ?? [];
  const automated = Boolean(sources?.cgm || conditions.length || schedules.length || view?.monitor || view?.nextReviewAt);
  const paused = selectedAgent?.enabled === false;
  const summary = !selectedAgent ? '未选择助手' : paused ? '已暂停' :
    !view ? '正在读取' : automated ? '' : '发送消息后触发';
  $('wake-summary').textContent = summary;
  $('wake-summary').hidden = !summary;
  if (!view || paused) {
    $('wake-sources').replaceChildren();
    updateWakeAlarmBar([]);
    return;
  }
  const rows = [];
  if (conditions.length) rows.push('复查 · ' + wakeDescription(conditions));
  const wakeAtNow = activeNextWakeAt();
  if (latestDeviceData && wakeAtNow !== lastChartNextWakeAt) {
    lastChartNextWakeAt = wakeAtNow;
    void mountChartsAsync(latestDeviceData);
  }
  if (view.monitor) {
    const {intervalMinutes, nextAt, lastCheckedAt, retryAt, probe, lastReadStatus} = view.monitor;
    const interval = intervalMinutes % 60 === 0 ? intervalMinutes / 60 + ' 小时' : intervalMinutes + ' 分钟';
    rows.push('最迟复查 · ' + dateTime(nextAt) + '（' + interval + '）');
    if (lastCheckedAt) rows.push('助手上次查看血糖 · ' + dateTime(lastCheckedAt));
    if (retryAt) rows.push('等待助手复查 · ' + dateTime(retryAt) + ' 再检查');
    if (probe) rows.push('后台读取 · ' + dateTime(probe.at) + ' · ' +
      (probe.status === 'fresh' ? probe.mmolL + ' mmol/L' : probe.status === 'stale' ? '读数已过时' : probe.status === 'reported' ? '仅有上报时间' : '暂无读数'));
    else if (lastReadStatus) rows.push(lastReadStatus === 'stale' ? '最近一次读数已过时' : lastReadStatus === 'reported' ? '最近读数缺少采样时间' : '最近一次未取得读数');
  }
  if (view.nextReviewAt) rows.push('定时复盘 · ' + dateTime(view.nextReviewAt));
  for (const schedule of schedules) rows.push('定时 · ' + dateTime(schedule.at) + (schedule.title ? ' · ' + schedule.title : ''));
  if (sources?.cgm) {
    const {min, max, unit} = sources.cgm;
    const toMmol = value => unit === 'mg/dL' ? Math.round(value / 1.8) / 10 : value;
    rows.push('血糖 · 新读数越过 ' + toMmol(min) + '–' + toMmol(max) +
      ' mmol/L，或一小时内波动超过 4 mmol/L');
  }
  $('wake-sources').replaceChildren(...rows.map(row => el('li', null, row)));
  updateWakeAlarmBar(rows);
}

let wakeAlarmState = null;
let wakeAlarmTimer = null;
const wakeAlarmObservedStart = new Map();

function formatWakeCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  if (totalSec <= 0) return '即将唤醒';
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function resolveNextWakeAlarm() {
  if (!view || !selectedAgent || selectedAgent.enabled === false) return null;
  if (view.status === 'running') {
    return {running: true, label: '助手状态', clockText: '巡检中', tag: view.queued ? `队列 ${view.queued}` : ''};
  }
  const now = Date.now();
  const candidates = [];
  const lastTurnEnd = view.turns?.at(-1)?.finishedAt ?? view.monitor?.lastCheckedAt ?? null;

  for (const c of view.conditions ?? []) {
    if (!Number.isFinite(c?.at)) continue;
    const startAt = Number.isFinite(view.nextWakeMeta?.createdAt) && view.nextWakeMeta.createdAt < c.at
      ? view.nextWakeMeta.createdAt
      : (Number.isFinite(lastTurnEnd) && lastTurnEnd < c.at ? lastTurnEnd : null);
    candidates.push({
      targetAt: c.at,
      startAt,
      label: '下次唤醒',
      reason: view.nextWakeMeta?.reason || (c.type === 'estimated_drop' ? '预计余效复查' : ''),
      kind: 'condition',
    });
  }
  if (Number.isFinite(view.monitor?.retryAt)) {
    candidates.push({
      targetAt: view.monitor.retryAt,
      startAt: Number.isFinite(view.monitor.lastCheckedAt) && view.monitor.lastCheckedAt < view.monitor.retryAt
        ? view.monitor.lastCheckedAt : null,
      label: '复查重试',
      reason: '等待助手复查重试',
      kind: 'retry',
    });
  }
  if (Number.isFinite(view.monitor?.nextAt)) {
    const intervalMs = Math.max(60_000, (view.monitor.intervalMinutes || 30) * 60_000);
    const startAt = Number.isFinite(view.monitor.lastCheckedAt) && view.monitor.lastCheckedAt < view.monitor.nextAt
      ? view.monitor.lastCheckedAt
      : view.monitor.nextAt - intervalMs;
    candidates.push({
      targetAt: view.monitor.nextAt,
      startAt,
      label: '下次唤醒',
      reason: `最长复查间隔（${view.monitor.intervalMinutes || 30} 分钟）`,
      kind: 'monitor',
    });
  }
  for (const s of view.schedules ?? []) {
    if (!Number.isFinite(s?.at)) continue;
    candidates.push({targetAt: s.at, startAt: null, label: '定时唤醒', reason: s.title || '', kind: 'schedule'});
  }
  if (Number.isFinite(view.nextReviewAt)) {
    candidates.push({targetAt: view.nextReviewAt, startAt: null, label: '每日复盘', reason: '每日血糖复盘', kind: 'review'});
  }
  if (!candidates.length) return null;
  const upcoming = candidates.filter(c => c.targetAt > now - 30_000);
  const pool = upcoming.length ? upcoming : candidates;
  pool.sort((a, b) => a.targetAt - b.targetAt);
  const next = pool[0];
  const key = `${selectedAgent.id}:${next.targetAt}`;
  let startAt = next.startAt;
  if (!Number.isFinite(startAt) || startAt >= next.targetAt) {
    if (!wakeAlarmObservedStart.has(key)) {
      wakeAlarmObservedStart.set(key, Math.min(now, next.targetAt - 60_000));
      if (wakeAlarmObservedStart.size > 40) {
        const firstKey = wakeAlarmObservedStart.keys().next().value;
        wakeAlarmObservedStart.delete(firstKey);
      }
    }
    startAt = wakeAlarmObservedStart.get(key);
  }
  // Handle fast-forwarded simulation clocks cleanly (startAt in the future vs real wall clock)
  const isSimClock = Number.isFinite(startAt) && startAt > now + 5 * 60_000;
  const hasDynamicTrigger = (view.conditions ?? []).some(c => c.type === 'glucose_change' || c.type === 'operation_terminal')
    || Boolean(selectedAgent?.wakeSources?.cgm);
  const tag = next.reason
    ? next.reason.slice(0, 18) + (next.reason.length > 18 ? '…' : '')
    : (hasDynamicTrigger ? '或血糖波动提前唤醒' : '');
  return {
    running: false,
    isSimClock,
    targetAt: next.targetAt,
    startAt,
    label: isSimClock ? '仿真唤醒' : next.label,
    reason: next.reason,
    tag,
  };
}

function tickWakeAlarmBar() {
  const bar = $('wake-alarm-bar');
  if (!bar) return;
  const st = wakeAlarmState;
  if (!st) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  if (st.running) {
    bar.dataset.state = 'running';
    $('wake-alarm-label').textContent = st.label;
    $('wake-alarm-time').textContent = st.clockText;
    $('wake-alarm-countdown').textContent = '执行中…';
    const tagEl = $('wake-alarm-tag');
    tagEl.textContent = st.tag || '';
    tagEl.hidden = !st.tag;
    return;
  }
  if (st.isSimClock) {
    const spanMin = Math.max(1, Math.round((st.targetAt - st.startAt) / 60_000));
    bar.dataset.state = 'counting';
    $('wake-alarm-label').textContent = st.label;
    $('wake-alarm-time').textContent = time(st.targetAt).slice(0, 5);
    $('wake-alarm-fill').style.width = '18%';
    $('wake-alarm-countdown').textContent = `+${spanMin}分`;
    const tagEl = $('wake-alarm-tag');
    tagEl.textContent = st.tag || '';
    tagEl.hidden = !st.tag;
    return;
  }
  const now = Date.now();
  const remMs = st.targetAt - now;
  const totalMs = Math.max(60_000, st.targetAt - st.startAt);
  const elapsedMs = Math.max(0, Math.min(totalMs, now - st.startAt));
  const pct = remMs <= 0 ? 100 : Math.max(2, Math.min(100, (elapsedMs / totalMs) * 100));

  bar.dataset.state = remMs <= 0 ? 'due' : remMs <= 120_000 ? 'soon' : 'counting';
  $('wake-alarm-label').textContent = st.label;
  $('wake-alarm-time').textContent = time(st.targetAt).slice(0, 5);
  $('wake-alarm-fill').style.width = pct.toFixed(1) + '%';
  $('wake-alarm-countdown').textContent = formatWakeCountdown(remMs);
  const tagEl = $('wake-alarm-tag');
  tagEl.textContent = st.tag || '';
  tagEl.hidden = !st.tag;
}

function syncWakeAlarmTimer() {
  const shouldTick = Boolean(wakeAlarmState && !wakeAlarmState.running && !document.hidden);
  if (shouldTick && !wakeAlarmTimer) {
    wakeAlarmTimer = setInterval(tickWakeAlarmBar, 1000);
  } else if (!shouldTick && wakeAlarmTimer) {
    clearInterval(wakeAlarmTimer);
    wakeAlarmTimer = null;
  }
}

function updateWakeAlarmBar(rows = []) {
  const bar = $('wake-alarm-bar');
  if (!bar) return;
  wakeAlarmState = resolveNextWakeAlarm();
  if (!wakeAlarmState) {
    bar.hidden = true;
    $('wake-alarm-details').hidden = true;
    $('wake-alarm-toggle').setAttribute('aria-expanded', 'false');
    syncWakeAlarmTimer();
    return;
  }
  const reasonEl = $('wake-alarm-reason');
  const reasonText = wakeAlarmState.reason || '';
  reasonEl.textContent = reasonText ? '唤醒原因：' + reasonText : '';
  reasonEl.hidden = !reasonText;
  $('wake-alarm-list').replaceChildren(...rows.map(row => el('li', null, row)));
  tickWakeAlarmBar();
  syncWakeAlarmTimer();
}

$('wake-alarm-toggle')?.addEventListener('click', () => {
  const details = $('wake-alarm-details');
  const open = details.hidden;
  details.hidden = !open;
  $('wake-alarm-toggle').setAttribute('aria-expanded', String(open));
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && wakeAlarmState) tickWakeAlarmBar();
  syncWakeAlarmTimer();
});

function render(reset = false) {
  renderManualTools();
  if ($('workspace').classList.contains('workspace-home')) return;
  $('session-id').textContent = view?.sessionId ?? '';
  $('session-copy').disabled = !view;
  renderWakeOverview();
  renderThread(reset);
}

function selectTab(tab, jump) {
  activeTab = tab;
  const chat = tab === 'chat';
  if (!chat) { timeline?.hidePreview(); timeline?.closeDate(); noteMobileOverlayOpen(); }
  $('session-options').open = false;
  $('activity-label').hidden = chat;
  $('composer-wrap').hidden = !chat || !selectedAgent || (isMobileViewport() && mobileView !== 'chat');
  for (const name of ['chat', 'activity']) {
    if (name === tab) $('nav-' + name).setAttribute('aria-current', 'page');
    else $('nav-' + name).removeAttribute('aria-current');
  }
  setNavOpen(false);
  if (isMobileViewport()) {
    if (mobileView !== 'chat') setMobileView('chat');
  } else if (tabletInspectorQuery.matches) {
    toggleInspector(false);
  }
  if (jump != null && chat) {
    const targetTurn = conversation?.turns?.get(jump);
    if (targetTurn && (contextNav.selectedDate && ctxDateKey(targetTurn.at) !== contextNav.selectedDate || contextNav.filter !== 'all' || contextNav.query.trim())) {
      contextNav.selectedDate = null;
      contextNav.filter = 'all';
      contextNav.query = '';
      if ($('ctx-search')) $('ctx-search').value = '';
    }
  }
  render(true);
  if (jump != null) $('turn-' + jump)?.scrollIntoView({block: 'start'});
}

function toggleInspector(open) {
  const ws = $('workspace');
  if (mobileDrawerQuery.matches) {
    setMobileView(open ? (mobileView === 'stats' ? 'stats' : 'monitor') : 'chat');
    return;
  }
  ws.classList.toggle('inspector-closed', !open);
  $('toggle-inspector').setAttribute('aria-expanded', String(open && !ws.classList.contains('focus-view')));
  syncBackdrop();
  refreshVisibleDevice();
  if (open && panelTab === 'history' && !$('write-rows').children.length) void loadWriteHistory();
}

$('unified-history-section')?.addEventListener('toggle', () => {
  if ($('unified-history-section').open && !$('write-rows').children.length) void loadWriteHistory();
});

$('chart-picker').onchange = event => {
  const selected = event.target.value;
  for (const panel of $('unified-extra-charts').querySelectorAll('[data-extra-chart]')) {
    panel.hidden = panel.dataset.extraChart !== selected;
  }
};

function composerStatus(value, error = false) {
  const hint = defaultComposerHint();
  $('message').title = hint;
  $('composer-status').hidden = !value || value === hint;
  $('composer-status').textContent = value === hint ? '' : value;
  $('composer-status').classList.toggle('error', error);
}

let loginMode = 'password';
function setLoginMode(mode, focusInput = false) {
  loginMode = mode === 'key' ? 'key' : 'password';
  safeStoreSet(localStorage, 'sweet-login-mode', loginMode);
  const byPassword = loginMode === 'password';
  $('login-mode-password').setAttribute('aria-selected', String(byPassword));
  $('login-mode-key').setAttribute('aria-selected', String(!byPassword));
  $('login-password-fields').hidden = !byPassword;
  $('login-key-fields').hidden = byPassword;
  $('login-username').disabled = !byPassword;
  $('login-password').disabled = !byPassword;
  $('access-key').disabled = byPassword;
  $('login-username').required = byPassword;
  $('login-password').required = byPassword;
  $('access-key').required = !byPassword;
  $('login-error').textContent = '';
  if (focusInput && !isTouch) (byPassword ? $('login-username') : $('access-key')).focus();
}
$('login-mode-password').onclick = () => setLoginMode('password', true);
$('login-mode-key').onclick = () => setLoginMode('key', true);
for (const id of ['login-username', 'login-password', 'access-key']) {
  $(id)?.addEventListener('input', () => { if ($('login-error').textContent) $('login-error').textContent = ''; });
}

$('login-form').onsubmit = async event => {
  event.preventDefault();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    $('login-error').textContent = '当前无网络连接，请检查网络后重试';
    return;
  }
  const button = event.currentTarget.querySelector('button[type=submit]');
  const origLabel = button.textContent;
  button.disabled = true;
  button.textContent = '正在登录…';
  $('login-error').textContent = '';
  try {
    const body = loginMode === 'password'
      ? {username: $('login-username').value.trim(), password: $('login-password').value, preferredWorkspace, preferredAgent}
      : {key: $('access-key').value.trim(), preferredWorkspace, preferredAgent};
    const res = await api('login', body);
    currentUser = res?.user ?? null;
    $('login-password').value = '';
    $('access-key').value = '';
    if ($('login')) delete $('login').dataset.initialAuth;
    button.textContent = '正在进入…';
    if (res && (Array.isArray(res.workspaces) || res.nativeCatalog === false)) {
      const wsList = res.nativeCatalog === false ? [{id: 'default', name: '工作区'}] : res.workspaces;
      const agList = res.nativeCatalog === false ? [{id: 'default', workspaceId: 'default', name: '助手', enabled: true}] : res.agents;
      applyLoadedCatalog(res.user, wsList, agList, res.nativeCatalog !== false);
      selectAgent(preferredWorkspace, preferredAgent, {autoPickAgent: !preferredAgent});
      $('login').hidden = true;
      $('workspace').hidden = false;
      $('boot-state').hidden = true;
      if (selection.has('agent') || selection.has('workspace')) {
        const url = new URL(location.href);
        url.searchParams.delete('agent');
        url.searchParams.delete('workspace');
        history.replaceState(null, '', url);
      }
      refreshVisibleDevice();
      if (res.initialSnapshot && agentId && res.initialAgentId === agentId) {
        clearTimeout(startupRetry);
        accept(res.initialSnapshot);
        if (!stream || stream.readyState === EventSource.CLOSED) connectStream();
      } else {
        await refresh(false);
      }
    } else {
      await refresh(true);
    }
  } catch (error) {
    $('login-error').textContent = error?.name === 'TimeoutError'
      ? '登录请求超时，请检查网络后重试'
      : (error?.message || '登录失败，请重试');
  } finally {
    button.disabled = false;
    button.textContent = origLabel;
  }
};

$('logout').onclick = async () => {
  try {
    await api('logout', {});
    $('message').value = '';
    showLogin();
  } catch (error) { composerStatus(error.message, true); }
};

const profileFields = {
  devicePreset: '设备运行模板（快速填充）',
  displayName: '设备名称',
  kind: '设备类型',
  pumpFormFactor: '泵形态 / 输注方式',
  loopBehavior: '闭环自动输注逻辑',
  tempBasalOverrideMinutes: '闭环覆盖临时基础率周期（分钟）',
  bolusStepU: '大剂量最小步长（U）',
  insulinDiaHours: '胰岛素作用时长 DIA（小时）',
  cgmModel: '血糖仪型号',
  pumpModel: '泵型号',
  loopSystem: '闭环系统',
  customNotes: '设备特性与个人运行说明（直接透传给 Agent）',
};
const deviceKinds = {cgm: '动态血糖仪', pump: '胰岛素泵', 'cgm-pump': '动态血糖仪 + 胰岛素泵', other: '其他设备'};
const pumpFormLabels = {patch: '贴片泵（无管路，如 Eopatch2 / Dash）', tubed: '管路泵（如 Dana / M712）', simulation: '仿真虚拟泵', none: '仅 CGM（无泵）'};
const loopBehaviorLabels = {
  auto: '按设备实测自动判断',
  closed_smb: '动态闭环（自动基础率 + SMB 微大剂量）',
  closed_basal: '动态闭环（仅自动临时基础率）',
  open: '开环（固定计划基础率，无自动闭环）',
  none: '无闭环（仅手动）',
};
const devicePresetCatalog = {
  aaps_closed_loop_smb: {
    label: 'AAPS 动态闭环（自动基础率 + SMB）',
    defaults: {kind: 'cgm-pump', pumpFormFactor: 'patch', loopBehavior: 'closed_smb', tempBasalOverrideMinutes: '10', bolusStepU: '0.05', insulinDiaHours: '5', loopSystem: 'AndroidAPS'},
    hint: '闭环每 5–10 分钟自动调率并可打 SMB：运动/防低糖优先用临时目标协同，不单靠临时基础率与闭环抢权。',
  },
  patch_pump_eopatch: {
    label: '贴片泵（Eopatch2 / Dash）+ 动态闭环',
    defaults: {kind: 'cgm-pump', pumpFormFactor: 'patch', loopBehavior: 'closed_smb', tempBasalOverrideMinutes: '10', bolusStepU: '0.05', insulinDiaHours: '5', pumpModel: 'Eoflow Eopatch2', loopSystem: 'AndroidAPS'},
    hint: '无外露管路贴片泵 + 动态闭环：吸收异常排查贴片松动/渗液/临期换泵，不提示折管。',
  },
  aaps_closed_loop_basal: {
    label: 'AAPS / OpenAPS 动态闭环（仅自动基础率）',
    defaults: {kind: 'cgm-pump', pumpFormFactor: 'tubed', loopBehavior: 'closed_basal', tempBasalOverrideMinutes: '10', bolusStepU: '0.05', insulinDiaHours: '5', loopSystem: 'AndroidAPS'},
    hint: '闭环仅自动调基础率、不自动打大剂量：持续高血糖由 Agent 主动补大剂量，基础率调整与临时目标协同。',
  },
  tubed_pump_classic: {
    label: '管路泵（Dana-i / M712）· 开环',
    defaults: {kind: 'cgm-pump', pumpFormFactor: 'tubed', loopBehavior: 'open', tempBasalOverrideMinutes: '', bolusStepU: '0.05', insulinDiaHours: '4'},
    hint: '管路开环泵：泵不自动调节，Agent 全权负责升降基础率、校正大剂量和低糖停泵；异常时排查折管/气泡/堵管。',
  },
  open_loop_pump: {
    label: '开环胰岛素泵 / 闭环已关闭',
    defaults: {kind: 'cgm-pump', pumpFormFactor: 'patch', loopBehavior: 'open', tempBasalOverrideMinutes: '', bolusStepU: '0.05', insulinDiaHours: '4'},
    hint: '开环执行固定计划基础率：Agent 是唯一主动控制者，不会与闭环冲突。',
  },
  cgm_mdi: {
    label: '仅 CGM + 胰岛素笔（无泵自动输注）',
    defaults: {kind: 'cgm', pumpFormFactor: 'none', loopBehavior: 'none', tempBasalOverrideMinutes: '', bolusStepU: '0.5', insulinDiaHours: '4'},
    hint: '无自动输注泵：Agent 通过极简打针/补碳指令和强告警引导人工处理。',
  },
  sim_diabetsim: {
    label: 'DiabetSim 仿真虚拟泵（开环模型）',
    defaults: {kind: 'cgm-pump', pumpFormFactor: 'simulation', loopBehavior: 'open', tempBasalOverrideMinutes: '', bolusStepU: '0.05', insulinDiaHours: '5', loopSystem: 'DiabetSim'},
    hint: 'DiabetSim 虚拟患者开环模型，支持快进与完整指令验证。',
  },
};
const profileNumberSpecs = {
  tempBasalOverrideMinutes: {min: '1', max: '120', step: '1', placeholder: '动态闭环建议填 10；开环留空'},
  bolusStepU: {min: '0.01', max: '2', step: '0.01', placeholder: '例如 0.05 或 0.1'},
  insulinDiaHours: {min: '2', max: '10', step: '0.5', placeholder: '例如 4 或 5'},
};

const behaviorPreviewEl = el('p', 'device-behavior-preview');
function updateDeviceBehaviorPreview() {
  const preset = devicePresetCatalog[$('device-profile-devicePreset')?.value];
  const loopVal = $('device-profile-loopBehavior')?.value || 'auto';
  const formVal = $('device-profile-pumpFormFactor')?.value || '';
  const overrideEl = $('device-profile-tempBasalOverrideMinutes');
  const isClosed = loopVal === 'closed_smb' || loopVal === 'closed_basal';
  if (overrideEl) overrideEl.closest('.form-field').hidden = loopVal === 'open' || loopVal === 'none';
  if (preset && !formVal) {
    behaviorPreviewEl.textContent = 'Agent 行为：' + preset.hint;
    return;
  }
  const parts = [];
  if (formVal && pumpFormLabels[formVal]) parts.push(pumpFormLabels[formVal]);
  if (loopVal === 'closed_smb') parts.push('动态闭环自动基础率 + SMB（临时基础率会被闭环覆盖，防低糖优先临时目标）');
  else if (loopVal === 'closed_basal') parts.push('动态闭环仅自动基础率（高血糖需 Agent 补大剂量）');
  else if (loopVal === 'open') parts.push('开环静态基础率（Agent 全权负责升降基础率与大剂量）');
  else if (loopVal === 'none') parts.push('仅 CGM 无泵（仅文字指导与告警）');
  else if (preset) parts.push(preset.hint);
  else parts.push('将结合中转站与 Nightscout 实测自动识别闭环活跃状态与泵形态');
  if (isClosed && overrideEl?.value) parts.push(`覆盖周期约 ${overrideEl.value} 分钟`);
  behaviorPreviewEl.textContent = 'Agent 设备理解：' + parts.join('；');
}

for (const [key, title] of Object.entries(profileFields)) {
  const field = el('div', 'form-field');
  const label = el('label', null, title);
  const isSelect = ['devicePreset', 'kind', 'pumpFormFactor', 'loopBehavior'].includes(key);
  const isTextarea = key === 'customNotes';
  const input = el(isSelect ? 'select' : isTextarea ? 'textarea' : 'input');
  input.id = 'device-profile-' + key;
  input.name = key;
  if (key === 'devicePreset') {
    input.add(new Option('自定义 / 按设备自动识别', ''));
    for (const [id, item] of Object.entries(devicePresetCatalog)) input.add(new Option(item.label, id));
    input.onchange = () => {
      const preset = devicePresetCatalog[input.value];
      if (preset) {
        for (const [dk, dv] of Object.entries(preset.defaults)) {
          const target = $('device-profile-' + dk);
          if (target) target.value = dv;
        }
      }
      updateDeviceBehaviorPreview();
    };
  } else if (key === 'kind') {
    for (const [value, text] of Object.entries({'': '按设备上报', ...deviceKinds})) input.add(new Option(text, value));
  } else if (key === 'pumpFormFactor') {
    for (const [value, text] of Object.entries({'': '按型号自动推断', ...pumpFormLabels})) input.add(new Option(text, value));
    input.onchange = updateDeviceBehaviorPreview;
  } else if (key === 'loopBehavior') {
    for (const [value, text] of Object.entries(loopBehaviorLabels)) input.add(new Option(text, value));
    input.onchange = updateDeviceBehaviorPreview;
  } else if (profileNumberSpecs[key]) {
    const spec = profileNumberSpecs[key];
    input.type = 'number';
    input.min = spec.min;
    input.max = spec.max;
    input.step = spec.step;
    input.placeholder = spec.placeholder;
    input.oninput = updateDeviceBehaviorPreview;
  } else if (isTextarea) {
    input.rows = 2;
    input.maxLength = 300;
    input.placeholder = '例如：白天开 AAPS SMB 闭环，运动前习惯用临时目标；贴片泵第 3 天吸收偏慢…';
  } else {
    input.maxLength = 80;
  }
  label.htmlFor = input.id;
  field.append(label, input);
  $('workspace-profile-fields').append(field);
  if (key === 'devicePreset') $('workspace-profile-fields').append(behaviorPreviewEl);
}

function refreshWorkspaceAccess(workspace) {
  const members = agents.filter(agent => agent.workspaceId === workspace.id);
  const writes = workspace.writeTools ?? [];
  $('workspace-capabilities').textContent = writes.length ? '此连接支持 ' + writes.map(name => tools[name] ?? name).join('、') : '此连接提供只读工具';
  $('workspace-agent-access').replaceChildren(...members.map(agent => {
    const button = el('button', 'access-entry');
    button.type = 'button';
    button.dataset.permissionsAgent = agent.id;
    const count = agent.deviceTools?.length;
    const status = [agent.enabled === false ? '已暂停' : '', Number.isInteger(count) ? (count ? count + ' 项操作' : '只读') : '查看权限'];
    button.append(el('strong', null, agent.name), el('small', null, status.filter(Boolean).join(' · ')), el('span', null, '›'));
    button.onclick = () => openAgentEditor(workspace, agent);
    return button;
  }));
  if (!members.length) $('workspace-agent-access').append(el('p', 'muted-note', '此工作区暂无助手'));
}

const safetyInputs = {
  max_single_bolus: 'safety-max-single-bolus',
  max_daily_bolus: 'safety-max-daily-bolus',
  min_bg_for_bolus: 'safety-min-bg-for-bolus',
  bolus_cooldown_minutes: 'safety-bolus-cooldown',
  extended_cooldown_minutes: 'safety-extended-cooldown',
  carbs_cooldown_minutes: 'safety-carbs-cooldown',
};

function updateMinBgHint() {
  const val = Number($('safety-min-bg-for-bolus').value);
  $('safety-min-bg-mmol').textContent = Number.isFinite(val) && val > 0 ? '（约 ' + (val / 18).toFixed(1) + ' mmol/L）' : '';
}
$('safety-min-bg-for-bolus').oninput = updateMinBgHint;

function setSafetyInputsDisabled(disabled) {
  for (const id of Object.values(safetyInputs)) $(id).disabled = disabled;
  $('save-workspace-safety').disabled = disabled;
}

function applySafetyLimits(limits, editable, note) {
  if (workspaceEditor) {
    workspaceEditor.safetyOriginal = {...limits};
    workspaceEditor.safetyEditable = Boolean(editable);
  }
  for (const [key, id] of Object.entries(safetyInputs)) {
    $(id).value = limits?.[key] ?? '';
  }
  updateMinBgHint();
  setSafetyInputsDisabled(!editable);
  $('workspace-safety-status').textContent = note ?? (editable ? '修改后将通过中转站接口即时生效（按设备独立配置）。' : '当前仅支持只读查看。');
}

function readSafetyChanges() {
  if (!workspaceEditor?.safetyEditable || !workspaceEditor.safetyOriginal) return null;
  const patch = {};
  for (const [key, id] of Object.entries(safetyInputs)) {
    const raw = $(id).value.trim();
    if (!raw) continue;
    const val = Number(raw);
    if (!Number.isFinite(val)) throw Error('安全参数必须为有效数字');
    if (val !== workspaceEditor.safetyOriginal[key]) patch[key] = val;
  }
  return Object.keys(patch).length ? patch : null;
}

async function loadWorkspaceSafetyLimits(workspace) {
  const editor = workspaceEditor;
  if (!workspace || !editor || editor.workspace?.id !== workspace.id) return;
  $('workspace-safety-status').textContent = '正在从中转站读取安全参数…';
  setSafetyInputsDisabled(true);
  try {
    const res = await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/safety-limits');
    if (workspaceEditor !== editor) return;
    applySafetyLimits(res.limits ?? {}, res.editable !== false, res.note);
  } catch (error) {
    if (workspaceEditor !== editor) return;
    workspaceEditor.safetyOriginal = null;
    workspaceEditor.safetyEditable = false;
    $('workspace-safety-status').textContent = '读取失败：' + error.message;
  }
}

$('reload-workspace-safety').onclick = () => {
  if (workspaceEditor?.workspace) void loadWorkspaceSafetyLimits(workspaceEditor.workspace);
};

$('save-workspace-safety').onclick = async () => {
  const editor = workspaceEditor;
  const workspace = editor?.workspace;
  if (!workspace || editor.busy) return;
  for (const id of Object.values(safetyInputs)) {
    if (!$(id).reportValidity()) return;
  }
  let patch;
  try { patch = readSafetyChanges(); }
  catch (error) { $('workspace-settings-error').textContent = error.message; return; }
  if (!patch) { $('workspace-safety-status').textContent = '未检测到参数变化。'; return; }
  const btn = $('save-workspace-safety');
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在保存…';
  $('workspace-settings-error').textContent = '';
  try {
    const res = await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/safety-limits', patch);
    if (workspaceEditor === editor) {
      applySafetyLimits(res.limits ?? {}, res.editable !== false, '已保存到中转站并即时生效。');
    }
  } catch (error) {
    $('workspace-settings-error').textContent = error.message;
  } finally {
    btn.textContent = prevLabel;
    btn.disabled = !workspaceEditor?.safetyEditable;
  }
};

let wizardStep = 1;
let wizardConnectMode = 'platform';
let lastProvisionedPairing = null;
let wizardSafetyPresetKey = 'standard';

const wizardSafetyPresets = {
  standard: {
    label: '稳健标准',
    rangeMin: 4.0, rangeMax: 8.0,
    max_single_bolus: 5, max_daily_bolus: 40, min_bg_for_bolus: 80,
    bolus_cooldown_minutes: 5, extended_cooldown_minutes: 5, carbs_cooldown_minutes: 2,
    lowMmolL: 3.9, criticalLowMmolL: 3.0, highMmolL: 13.9, sustainedHighMinutes: 60,
  },
  adult_relaxed: {
    label: '宽松成人',
    rangeMin: 4.0, rangeMax: 9.0,
    max_single_bolus: 8, max_daily_bolus: 60, min_bg_for_bolus: 75,
    bolus_cooldown_minutes: 5, extended_cooldown_minutes: 5, carbs_cooldown_minutes: 2,
    lowMmolL: 3.9, criticalLowMmolL: 3.0, highMmolL: 15.0, sustainedHighMinutes: 60,
  },
  conservative: {
    label: '保守 / 儿童',
    rangeMin: 4.5, rangeMax: 8.5,
    max_single_bolus: 2.5, max_daily_bolus: 20, min_bg_for_bolus: 90,
    bolus_cooldown_minutes: 10, extended_cooldown_minutes: 10, carbs_cooldown_minutes: 2,
    lowMmolL: 4.2, criticalLowMmolL: 3.3, highMmolL: 13.0, sustainedHighMinutes: 45,
  },
};

function initWizardQuickPreset() {
  const sel = $('wizard-quick-preset');
  if (!sel || sel.options.length) return;
  sel.add(new Option('按设备实测自动识别', ''));
  for (const [id, item] of Object.entries(devicePresetCatalog)) sel.add(new Option(item.label, id));
  sel.onchange = () => {
    const target = $('device-profile-devicePreset');
    if (target) {
      target.value = sel.value;
      target.onchange?.();
    }
    syncWizardQuickPresetHint();
  };
  const origProfileChange = $('device-profile-devicePreset')?.onchange;
  if ($('device-profile-devicePreset')) {
    $('device-profile-devicePreset').onchange = () => {
      origProfileChange?.();
      sel.value = $('device-profile-devicePreset').value;
      syncWizardQuickPresetHint();
    };
  }
}

function syncWizardQuickPresetHint() {
  const val = $('device-profile-devicePreset')?.value || '';
  const sel = $('wizard-quick-preset');
  if (sel && sel.value !== val) sel.value = val;
  const preset = devicePresetCatalog[val];
  $('wizard-quick-preset-hint').textContent = preset
    ? '助手理解：' + preset.hint
    : '将结合中转站与 Nightscout 上报自动识别闭环状态与泵形态。';
  if (!workspaceEditor?.workspace) {
    $('workspace-profile-summary').textContent = preset
      ? `设备高级参数（已套用「${preset.label}」，一般无需修改）`
      : '设备高级参数（自动识别，一般无需修改）';
  }
}

function applyWizardSafetyPreset(key, {note} = {}) {
  const preset = wizardSafetyPresets[key] ?? wizardSafetyPresets.standard;
  wizardSafetyPresetKey = key in wizardSafetyPresets ? key : 'standard';
  for (const btn of $('wizard-safety-presets').querySelectorAll('.safety-preset-btn')) {
    btn.classList.toggle('is-selected', btn.dataset.safetyPreset === wizardSafetyPresetKey);
  }
  $('workspace-range-min').value = String(preset.rangeMin);
  $('workspace-range-max').value = String(preset.rangeMax);
  $('safety-max-single-bolus').value = String(preset.max_single_bolus);
  $('safety-max-daily-bolus').value = String(preset.max_daily_bolus);
  $('safety-min-bg-for-bolus').value = String(preset.min_bg_for_bolus);
  $('safety-bolus-cooldown').value = String(preset.bolus_cooldown_minutes);
  $('safety-extended-cooldown').value = String(preset.extended_cooldown_minutes);
  $('safety-carbs-cooldown').value = String(preset.carbs_cooldown_minutes);
  $('alarm-low-mmol').value = String(preset.lowMmolL);
  $('alarm-critical-low-mmol').value = String(preset.criticalLowMmolL);
  $('alarm-high-mmol').value = String(preset.highMmolL);
  $('alarm-sustained-min').value = String(preset.sustainedHighMinutes);
  updateMinBgHint();
  if (note) $('wizard-safety-preset-note').textContent = note;
  else $('wizard-safety-preset-note').textContent = `已套用「${preset.label}」推荐方案，下方细节无需逐项填写；想改随时可展开微调。`;
  updateWizardStep2Summaries();
}

function updateWizardStep2Summaries() {
  if (workspaceEditor?.workspace) return;
  const maxS = $('safety-max-single-bolus').value || '5';
  const maxD = $('safety-max-daily-bolus').value || '40';
  const cd = $('safety-bolus-cooldown').value || '5';
  $('workspace-safety-summary').textContent = `中转站安全上限（单次 ≤${maxS}U · 每日 ≤${maxD}U · 冷却 ${cd}分，点击微调）`;
  const low = $('alarm-low-mmol').value || '3.9';
  const crit = $('alarm-critical-low-mmol').value || '3.0';
  const high = $('alarm-high-mmol').value || '13.9';
  const hook = $('alarm-webhook-url').value.trim() ? ' · 已配推送' : '';
  $('workspace-alarm-summary').textContent = `告警与强提醒（低 <${low} · 急低 <${crit} · 持续高 >${high}${hook}，点击微调）`;
}

for (const id of [
  'safety-max-single-bolus', 'safety-max-daily-bolus', 'safety-bolus-cooldown',
  'alarm-low-mmol', 'alarm-critical-low-mmol', 'alarm-high-mmol', 'alarm-webhook-url',
]) {
  $(id)?.addEventListener('input', updateWizardStep2Summaries);
}
for (const btn of $('wizard-safety-presets').querySelectorAll('.safety-preset-btn')) {
  btn.onclick = () => applyWizardSafetyPreset(btn.dataset.safetyPreset);
}

function renderWizardReviewSummary() {
  const box = $('wizard-review-summary');
  if (!box || workspaceEditor?.workspace) return;
  const wsName = $('workspace-name').value.trim() || '未命名工作区';
  const modeLabel = wizardConnectMode === 'nightscout'
    ? `仅接 Nightscout（${$('new-ns-url').value.trim() || '未填'}）`
    : `${wizardConnectMode === 'platform' ? '平台中转站' : '自建中转站'}（设备：${$('new-device-id').value.trim() || '未填'}）` +
      ($('new-ns-url').value.trim() ? ' + Nightscout' : '');
  const preset = devicePresetCatalog[$('device-profile-devicePreset')?.value];
  const presetLabel = preset ? preset.label : '按设备实测自动识别';
  const rMin = $('workspace-range-min').value || '4.0';
  const rMax = $('workspace-range-max').value || '8.0';
  const guardLabel = wizardConnectMode === 'nightscout'
    ? `目标 ${rMin}–${rMax} mmol/L · 低糖 <${$('alarm-low-mmol').value || '3.9'} 告警`
    : `目标 ${rMin}–${rMax} mmol/L · 单次 ≤${$('safety-max-single-bolus').value || '5'}U · 每日 ≤${$('safety-max-daily-bolus').value || '40'}U · 低糖 <${$('alarm-low-mmol').value || '3.9'}`;
  const dl = el('dl', 'wizard-review-dl');
  dl.append(
    el('dt', null, '工作区名称'), el('dd', null, wsName),
    el('dt', null, '连接方式'), el('dd', null, modeLabel),
    el('dt', null, '设备运行模板'), el('dd', null, presetLabel),
    el('dt', null, '安全与告警'), el('dd', null, guardLabel),
  );
  box.replaceChildren(el('strong', null, '✓ 已配置摘要（无需重复填写）'), dl);
}

function setWizardConnectMode(mode) {
  wizardConnectMode = ['platform', 'custom', 'nightscout'].includes(mode) ? mode : 'platform';
  for (const card of $('workspace-connect-modes').querySelectorAll('.connect-mode-card')) {
    card.classList.toggle('is-selected', card.dataset.connectMode === wizardConnectMode);
  }
  const kbTopic = wizardConnectMode === 'nightscout' ? 'nightscout' : 'platform';
  for (const kbCard of $('wizard-novice-kb')?.querySelectorAll('.novice-kb-card') ?? []) {
    kbCard.classList.toggle('is-highlighted', kbCard.dataset.kbTopic === kbTopic);
  }
  const useRelay = wizardConnectMode !== 'nightscout';
  $('platform-provision-box').hidden = wizardConnectMode !== 'platform';
  $('workspace-relay-section').hidden = !useRelay;
  const hasAutoFilled = Boolean(lastProvisionedPairing && $('new-device-id').value.trim());
  $('workspace-relay-section').open = wizardConnectMode === 'custom';
  $('workspace-relay-summary').textContent = hasAutoFilled
    ? `AAPS 中转站连接（已自动填入：${$('new-device-id').value.trim()}，展开可查看或测试）`
    : wizardConnectMode === 'platform'
      ? 'AAPS 中转站连接（点上方按钮自动填充，无需手动输入）'
      : 'AAPS 中转站连接（必填）';
  $('new-relay-url').required = useRelay;
  $('new-device-id').required = useRelay;
  $('new-device-key').required = useRelay;
  $('workspace-nightscout-section').open = !useRelay;
  $('new-ns-url').required = !useRelay;
  $('workspace-ns-summary').textContent = useRelay
    ? 'Nightscout 数据源（可选，后续随时可补；填后支持越界唤醒）'
    : 'Nightscout 数据源（必填）';
  const presetEl = $('device-profile-devicePreset');
  if (presetEl) {
    if (!useRelay && (!presetEl.value || presetEl.value === 'aaps_closed_loop_smb')) {
      presetEl.value = 'cgm_mdi';
      presetEl.onchange?.();
    } else if (useRelay && (!presetEl.value || presetEl.value === 'cgm_mdi')) {
      presetEl.value = 'aaps_closed_loop_smb';
      presetEl.onchange?.();
    }
    syncWizardQuickPresetHint();
  }
  syncWizardAgentModeOptions();
}

function syncWizardAgentModeOptions() {
  const canWrite = wizardConnectMode !== 'nightscout' && $('workspace-write-enabled').checked;
  const sel = $('wizard-agent-perm');
  if (!sel) return;
  for (const opt of sel.options) {
    if (opt.value !== 'readonly') opt.disabled = !canWrite;
  }
  if (!canWrite) sel.value = 'readonly';
  else if (sel.value === 'readonly' && wizardConnectMode !== 'nightscout') sel.value = 'auto';
}

function renderWizardStep(step) {
  wizardStep = Math.max(1, Math.min(3, step));
  const creating = !workspaceEditor?.workspace;
  const panes = $('workspace-settings-form').querySelectorAll('.wizard-pane');
  for (const pane of panes) {
    pane.hidden = creating ? Number(pane.dataset.wizardPane) !== wizardStep : false;
  }
  if (!creating) return;
  for (const tab of $('workspace-wizard-steps').querySelectorAll('.wizard-step-tab')) {
    const n = Number(tab.dataset.step);
    tab.classList.toggle('is-active', n === wizardStep);
    tab.classList.toggle('is-done', n < wizardStep);
  }
  $('workspace-safety-section').hidden = wizardConnectMode === 'nightscout';
  $('workspace-safety-section').open = false;
  $('workspace-alarm-section').hidden = false;
  $('workspace-alarm-section').open = false;
  updateWizardStep2Summaries();
  if (wizardStep === 3) renderWizardReviewSummary();
  $('wizard-prev-step').hidden = wizardStep === 1;
  $('wizard-quick-finish').hidden = wizardStep === 3;
  $('wizard-next-step').hidden = wizardStep === 3;
  $('wizard-next-step').textContent = wizardStep === 1 ? '下一步（查看护栏）' : '下一步（确认启动）';
  $('save-workspace-settings').hidden = wizardStep !== 3;
  $('save-workspace-settings').textContent = $('wizard-create-agent').checked ? '完成并进入助手' : '完成并创建工作区';
  const hasNs = Boolean($('new-ns-url').value.trim());
  $('wizard-agent-cgm-wake').disabled = !hasNs;
  if (!hasNs) $('wizard-agent-cgm-wake').checked = false;
  syncWizardAgentModeOptions();
}

function validateWizardStep1() {
  $('workspace-settings-error').textContent = '';
  if (!$('workspace-name').value.trim()) {
    $('workspace-settings-error').textContent = '请先填写工作区名称';
    $('workspace-name').focus();
    return false;
  }
  if (wizardConnectMode === 'nightscout') {
    if (!$('new-ns-url').value.trim()) {
      $('workspace-nightscout-section').open = true;
      $('workspace-settings-error').textContent = '仅接 Nightscout 模式需要填写 Nightscout 地址';
      $('new-ns-url').focus();
      return false;
    }
    return $('new-ns-url').reportValidity();
  }
  if (!$('new-relay-url').value.trim() || !$('new-device-id').value.trim() || !$('new-device-key').value.trim()) {
    if (wizardConnectMode === 'custom') $('workspace-relay-section').open = true;
    $('workspace-settings-error').textContent = wizardConnectMode === 'platform'
      ? '请先点上方「一键生成新设备」或选用已有设备（也可切到「自建中转站」/「仅接 Nightscout」）'
      : '请完整填写中转站地址、设备编号和 AI Key';
    return false;
  }
  for (const id of ['new-relay-url', 'new-device-id', 'new-device-key']) {
    if (!$(id).reportValidity()) return false;
  }
  if ($('new-ns-url').value.trim() && !$('new-ns-url').reportValidity()) return false;
  return true;
}

for (const card of $('workspace-connect-modes').querySelectorAll('.connect-mode-card')) {
  card.onclick = () => setWizardConnectMode(card.dataset.connectMode);
}
for (const tab of $('workspace-wizard-steps').querySelectorAll('.wizard-step-tab')) {
  tab.onclick = () => {
    const target = Number(tab.dataset.step);
    if (target > 1 && wizardStep === 1 && !validateWizardStep1()) return;
    renderWizardStep(target);
  };
}
$('wizard-prev-step').onclick = () => renderWizardStep(wizardStep - 1);
$('wizard-next-step').onclick = () => {
  if (wizardStep === 1 && !validateWizardStep1()) return;
  renderWizardStep(wizardStep + 1);
};
$('wizard-quick-finish').onclick = () => {
  if (!validateWizardStep1()) return;
  const hasNs = Boolean($('new-ns-url').value.trim());
  $('wizard-agent-cgm-wake').disabled = !hasNs;
  if (!hasNs) $('wizard-agent-cgm-wake').checked = false;
  syncWizardAgentModeOptions();
  $('workspace-settings-form').requestSubmit();
};
$('workspace-write-enabled').onchange = syncWizardAgentModeOptions;
$('wizard-create-agent').onchange = () => {
  $('wizard-agent-fields').hidden = !$('wizard-create-agent').checked;
  if (!workspaceEditor?.workspace) renderWizardStep(wizardStep);
};
function showWizardPairingCard(res) {
  lastProvisionedPairing = res;
  $('new-relay-url').value = res.baseUrl || '';
  $('new-device-id').value = res.deviceId || '';
  $('new-device-key').value = res.aiKey || '';
  if (!$('workspace-name').value.trim()) $('workspace-name').value = res.name || '我的控糖工作区';
  $('workspace-relay-section').open = false;
  $('workspace-relay-summary').textContent = `AAPS 中转站连接（已自动填入：${res.deviceId || '已就绪'}，展开可查看或测试）`;
  const dl = $('provision-pairing-details');
  dl.replaceChildren(
    el('dt', null, '中转站地址'), el('dd', null, res.baseUrl || ''),
    el('dt', null, '设备编号'), el('dd', null, res.deviceId || ''),
    el('dt', null, '手机 AAPS API Key'), el('dd', null, res.apiKey || '已签发'),
  );
  $('provision-pairing-card').hidden = false;
  // Inherit existing relay safety limits automatically so user never re-enters them
  if (res.limits && typeof res.limits === 'object') {
    let inherited = false;
    for (const [key, id] of Object.entries(safetyInputs)) {
      if (res.limits[key] != null && res.limits[key] !== '') {
        $(id).value = String(res.limits[key]);
        inherited = true;
      }
    }
    if (inherited) {
      updateMinBgHint();
      $('wizard-safety-preset-note').textContent = `已自动继承设备「${res.deviceId}」在中转站现有的安全上限，无需重复填写（也可点下方档位覆盖）。`;
      for (const btn of $('wizard-safety-presets').querySelectorAll('.safety-preset-btn')) btn.classList.remove('is-selected');
      updateWizardStep2Summaries();
    }
  }
}

$('provision-platform-relay').onclick = async () => {
  const btn = $('provision-platform-relay');
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '正在签发…';
  $('workspace-settings-error').textContent = '';
  try {
    const label = $('workspace-name').value.trim() || '我的控糖设备';
    const res = await api('native-workspaces/provision-relay', {name: label});
    showWizardPairingCard(res);
    btn.textContent = '已生成（重新生成）';
  } catch (error) {
    $('workspace-settings-error').textContent = error.message || '签发设备连接失败';
    btn.textContent = orig;
  } finally {
    btn.disabled = false;
  }
};
$('wizard-open-relay-mgr').onclick = () => {
  $('workspace-settings-dialog').close();
  void openPlatformRelayManager();
};
$('wizard-use-existing-relay').onclick = async () => {
  const devId = $('wizard-existing-relay-select').value;
  if (!devId) return;
  const btn = $('wizard-use-existing-relay');
  btn.disabled = true;
  $('workspace-settings-error').textContent = '';
  try {
    const detail = await api('platform-relay/devices/' + encodeURIComponent(devId));
    showWizardPairingCard(detail);
  } catch (error) {
    $('workspace-settings-error').textContent = error.message || '读取设备密钥失败';
  } finally {
    btn.disabled = false;
  }
};

let lastRelayMgrPairing = null;
function showRelayMgrPairing(info) {
  lastRelayMgrPairing = info;
  const dl = $('relay-mgr-pairing-dl');
  dl.replaceChildren(
    el('dt', null, '中转站地址'), el('dd', null, info.baseUrl || ''),
    el('dt', null, '设备编号'), el('dd', null, info.deviceId || ''),
    ...(info.apiKey ? [el('dt', null, '手机 AAPS API Key'), el('dd', null, info.apiKey)] : []),
    ...(info.aiKey ? [el('dt', null, 'Agent AI Key'), el('dd', null, info.aiKey)] : []),
  );
  $('relay-mgr-pairing-card').hidden = false;
}

async function copyRelayPairingText(info, btnEl) {
  const text = [
    `中转站地址: ${info.baseUrl}`,
    `设备编号: ${info.deviceId}`,
    info.apiKey && `AAPS API Key: ${info.apiKey}`,
  ].filter(Boolean).join('\n');
  await navigator.clipboard.writeText(text);
  if (btnEl) {
    const prev = btnEl.textContent;
    btnEl.textContent = '已复制 ✓';
    setTimeout(() => { btnEl.textContent = prev; }, 1600);
  }
}

async function refreshPlatformRelayManager() {
  $('platform-relay-error').textContent = '';
  $('platform-relay-status').textContent = '正在读取平台中转站状态…';
  try {
    const data = await api('platform-relay/dashboard');
    $('platform-relay-url').value = data.baseUrl || '';
    $('platform-relay-external').href = (data.baseUrl || '').replace(/\/+$/, '') + '/admin';
    $('platform-relay-admin-key').value = '';
    $('platform-relay-admin-key').placeholder = data.hasAdminKey
      ? '已保存 Admin Key（留空保持不变，填新值可更新）'
      : '填写中转站 Admin Key 以管理全部设备与密钥';
    $('platform-relay-config-details').open = !data.hasAdminKey;

    if (!data.hasAdminKey) {
      $('platform-relay-summary').textContent = '请先在下方填写平台中转站 Admin Key（也可直接注册新设备）。';
      $('platform-relay-status').textContent = '';
      $('platform-relay-devices').replaceChildren();
      return;
    }

    const s = data.summary ?? {};
    $('platform-relay-summary').textContent =
      `已连接 · ${s.online_devices ?? 0} / ${s.total_devices ?? data.devices.length} 台设备在线 · 今日指令 ${s.commands_today ?? 0} 条（成功 ${s.commands_success ?? 0}）`;
    $('platform-relay-status').textContent = '';

    const list = $('platform-relay-devices');
    if (!data.devices.length) {
      list.replaceChildren(el('p', 'muted-note', '中转站暂无已注册设备，可在上方一键注册。'));
      return;
    }
    list.replaceChildren(...data.devices.map(dev => {
      const card = el('div', 'relay-device-card');
      const top = el('div', 'relay-device-top');
      const dot = el('span', 'relay-dot' + (dev.online ? ' is-online' : ''));
      dot.title = dev.online ? '在线' : '离线';
      top.append(dot, el('strong', null, dev.name), el('span', 'relay-device-id', dev.deviceId));
      if (dev.boundWorkspace) {
        const pill = el('button', 'relay-bound-pill', `已绑定：${dev.boundWorkspace.name}`);
        pill.type = 'button';
        pill.onclick = () => {
          $('platform-relay-dialog').close();
          void switchAgent(dev.boundWorkspace.id);
        };
        top.append(pill);
      } else {
        top.append(el('span', 'relay-unbound-pill', '未绑定工作区'));
      }

      const meta = el('div', 'relay-device-meta');
      meta.append(
        el('span', null, dev.online ? '状态：在线' : (dev.offlineMinutes != null ? `离线 ${Math.round(dev.offlineMinutes)} 分钟` : '离线')),
        ...(dev.bgMmolL != null ? [el('span', null, `血糖 ${dev.bgMmolL} mmol/L`)] : []),
        ...(dev.iob != null ? [el('span', null, `IOB ${dev.iob}U`)] : []),
        ...(dev.loopMode ? [el('span', null, `闭环：${dev.loopMode}`)] : []),
      );

      const actions = el('div', 'relay-device-actions');
      if (!dev.boundWorkspace) {
        const bindBtn = el('button', 'btn-chip primary-chip', '一键建工作区');
        bindBtn.type = 'button';
        bindBtn.onclick = async () => {
          bindBtn.disabled = true;
          try {
            const detail = await api('platform-relay/devices/' + encodeURIComponent(dev.deviceId));
            $('platform-relay-dialog').close();
            openWorkspaceSettings(null, '', detail);
          } catch (err) {
            $('platform-relay-error').textContent = err.message;
          } finally { bindBtn.disabled = false; }
        };
        actions.append(bindBtn);
      }

      const copyBtn = el('button', 'btn-chip', '复制 AAPS 配对');
      copyBtn.type = 'button';
      copyBtn.onclick = async () => {
        copyBtn.disabled = true;
        try {
          const detail = await api('platform-relay/devices/' + encodeURIComponent(dev.deviceId));
          showRelayMgrPairing(detail);
          await copyRelayPairingText(detail, copyBtn);
        } catch (err) {
          $('platform-relay-error').textContent = err.message;
        } finally { copyBtn.disabled = false; }
      };
      actions.append(copyBtn);

      const resetApiBtn = el('button', 'btn-chip', '重置 API Key');
      resetApiBtn.type = 'button';
      resetApiBtn.onclick = async () => {
        if (!confirm(`重置「${dev.name}」的手机端 API Key？重置后需更新手机 AAPS 伴侣。`)) return;
        resetApiBtn.disabled = true;
        try {
          const res = await api(`platform-relay/devices/${encodeURIComponent(dev.deviceId)}/reset-key`, {});
          showRelayMgrPairing({...res, name: dev.name});
          $('platform-relay-status').textContent = `已重置「${dev.name}」的手机端 API Key`;
        } catch (err) { $('platform-relay-error').textContent = err.message; }
        finally { resetApiBtn.disabled = false; }
      };
      actions.append(resetApiBtn);

      const resetAiBtn = el('button', 'btn-chip', '重置 AI Key');
      resetAiBtn.type = 'button';
      resetAiBtn.onclick = async () => {
        if (!confirm(`重置「${dev.name}」的 AI Key？若已绑定工作区，请在工作区设置中更新密钥。`)) return;
        resetAiBtn.disabled = true;
        try {
          const res = await api(`platform-relay/devices/${encodeURIComponent(dev.deviceId)}/reset-ai-key`, {});
          showRelayMgrPairing({...res, name: dev.name});
          $('platform-relay-status').textContent = `已重置「${dev.name}」的 AI Key`;
        } catch (err) { $('platform-relay-error').textContent = err.message; }
        finally { resetAiBtn.disabled = false; }
      };
      actions.append(resetAiBtn);

      const delBtn = el('button', 'btn-chip danger-action', '删除');
      delBtn.type = 'button';
      delBtn.disabled = Boolean(dev.boundWorkspace);
      if (dev.boundWorkspace) delBtn.title = '请先删除或解绑对应的工作区';
      delBtn.onclick = async () => {
        if (!confirm(`确定从中转站永久删除设备「${dev.name}」（${dev.deviceId}）？`)) return;
        delBtn.disabled = true;
        try {
          await apiMethod('DELETE', `platform-relay/devices/${encodeURIComponent(dev.deviceId)}`);
          await refreshPlatformRelayManager();
        } catch (err) { $('platform-relay-error').textContent = err.message; delBtn.disabled = false; }
      };
      actions.append(delBtn);

      card.append(top, meta, actions);
      return card;
    }));
  } catch (error) {
    $('platform-relay-status').textContent = '';
    $('platform-relay-error').textContent = error.message || '读取平台中转站失败';
  }
}

async function openPlatformRelayManager() {
  setNavOpen(false);
  $('relay-mgr-pairing-card').hidden = true;
  $('platform-relay-error').textContent = '';
  $('platform-relay-dialog').showModal();
  await refreshPlatformRelayManager();
}

$('open-platform-relay').onclick = () => void openPlatformRelayManager();
$('close-platform-relay').onclick = () => $('platform-relay-dialog').close();
$('refresh-platform-relay').onclick = () => void refreshPlatformRelayManager();
$('platform-relay-config-form').onsubmit = async event => {
  event.preventDefault();
  const btn = $('save-platform-relay-config');
  btn.disabled = true;
  $('platform-relay-error').textContent = '';
  $('platform-relay-status').textContent = '正在验证中转站连接…';
  try {
    const baseUrl = $('platform-relay-url').value.trim();
    const adminKey = $('platform-relay-admin-key').value.trim();
    await apiMethod('PUT', 'platform-relay/config', {baseUrl, ...(adminKey ? {adminKey} : {})});
    $('platform-relay-status').textContent = '平台中转站配置已保存并验证通过';
    await refreshPlatformRelayManager();
  } catch (err) {
    $('platform-relay-status').textContent = '';
    $('platform-relay-error').textContent = err.message;
  } finally { btn.disabled = false; }
};
$('platform-relay-register-form').onsubmit = async event => {
  event.preventDefault();
  const btn = $('relay-register-btn');
  btn.disabled = true;
  $('platform-relay-error').textContent = '';
  try {
    const name = $('relay-new-dev-name').value.trim();
    const deviceId = $('relay-new-dev-id').value.trim();
    const res = await api('platform-relay/devices', {name, ...(deviceId ? {deviceId} : {})});
    $('relay-new-dev-name').value = '';
    $('relay-new-dev-id').value = '';
    showRelayMgrPairing(res);
    $('platform-relay-status').textContent = `已注册设备「${res.name}」（${res.deviceId}）`;
    await refreshPlatformRelayManager();
  } catch (err) {
    $('platform-relay-error').textContent = err.message;
  } finally { btn.disabled = false; }
};
$('relay-mgr-copy-pairing').onclick = () => {
  if (lastRelayMgrPairing) void copyRelayPairingText(lastRelayMgrPairing, $('relay-mgr-copy-pairing'));
};
$('relay-mgr-create-ws').onclick = () => {
  if (!lastRelayMgrPairing) return;
  const info = lastRelayMgrPairing;
  $('platform-relay-dialog').close();
  openWorkspaceSettings(null, '', info);
};
$('copy-pairing-info').onclick = async () => {
  if (!lastProvisionedPairing) return;
  const text = `中转站地址: ${lastProvisionedPairing.baseUrl}\n设备编号: ${lastProvisionedPairing.deviceId}\nAAPS API Key: ${lastProvisionedPairing.apiKey}`;
  try {
    await navigator.clipboard.writeText(text);
    $('copy-pairing-info').textContent = '已复制 ✓';
    setTimeout(() => { $('copy-pairing-info').textContent = '一键复制给手机'; }, 1800);
  } catch {
    $('workspace-settings-error').textContent = '浏览器拒绝写入剪贴板，请手动复制上方字段';
  }
};

const WIZARD_GUIDE_STORAGE_KEY = 'sweet-wizard-guide-dismissed';
function shouldShowWizardGuideByDefault() {
  try {
    const saved = safeStoreGet(localStorage, WIZARD_GUIDE_STORAGE_KEY);
    if (saved === '1') return false;
    if (saved === '0') return true;
  } catch {}
  return workspaces.length === 0;
}
function setWizardGuideExpanded(expanded, {persist = false} = {}) {
  const creating = !workspaceEditor?.workspace;
  const showFull = creating && Boolean(expanded);
  $('wizard-logic-guide').hidden = !showFull;
  $('wizard-guide-collapsed-bar').hidden = !creating || showFull;
  if ($('wizard-ns-novice-tip')) $('wizard-ns-novice-tip').hidden = !showFull;
  if ($('wizard-pairing-howto')) $('wizard-pairing-howto').hidden = !showFull;
  if ($('wizard-safety-mini-explain')) $('wizard-safety-mini-explain').hidden = !showFull;
  if (persist) {
    try { localStorage.setItem(WIZARD_GUIDE_STORAGE_KEY, expanded ? '0' : '1'); } catch {}
  }
}
$('wizard-dismiss-guide').onclick = () => setWizardGuideExpanded(false, {persist: true});
$('wizard-show-guide').onclick = () => setWizardGuideExpanded(true, {persist: true});

function openWorkspaceSettings(workspace, section = '', prefillRelay = null) {
  initWizardQuickPreset();
  workspaceEditor = {workspace, busy: false, opener: document.activeElement};
  const creating = !workspace;
  lastProvisionedPairing = null;
  const members = creating ? [] : agents.filter(agent => agent.workspaceId === workspace.id);
  const bound = members.length > 0;
  const running = members.some(agent => agent.enabled);
  $('workspace-settings-form').reset();
  $('workspace-settings-title').textContent = creating ? '新建控糖工作区' : '工作区设置';
  $('workspace-wizard-subtitle').hidden = !creating;
  $('workspace-wizard-steps').hidden = !creating;
  if ($('wizard-novice-kb')) $('wizard-novice-kb').open = false;
  setWizardGuideExpanded(creating && shouldShowWizardGuideByDefault());
  $('workspace-connect-modes').hidden = !creating;
  $('wizard-quick-preset-bar').hidden = !creating;
  $('wizard-safety-presets').hidden = !creating;
  $('wizard-review-summary').hidden = !creating;
  $('provision-pairing-card').hidden = true;
  $('provision-platform-relay').textContent = '一键生成新设备';
  $('wizard-open-relay-mgr').hidden = !creating || !isAdminUser();
  $('wizard-existing-relay-row').hidden = true;
  $('workspace-default-agent-section').hidden = !creating;
  $('wizard-agent-fields').hidden = false;
  $('wizard-create-agent').checked = true;
  $('wizard-agent-name').value = '日常监控';
  $('wizard-agent-interval').value = '30';
  $('wizard-agent-cgm-wake').checked = true;
  $('workspace-safety-edit-actions').hidden = creating;
  $('workspace-alarm-edit-actions').hidden = creating;
  const displayNameField = $('device-profile-displayName')?.closest('.form-field');
  if (displayNameField) displayNameField.hidden = creating;
  const presetField = $('device-profile-devicePreset')?.closest('.form-field');
  if (presetField) presetField.hidden = creating;

  $('workspace-name').value = workspace?.name ?? '';
  const ownerField = $('workspace-owner-field');
  ownerField.hidden = !isAdminUser();
  if (isAdminUser()) {
    populateOwnerSelect(workspace?.ownerId ?? '');
    api('users').then(res => {
      managedUsers = res.users ?? [];
      if (workspaceEditor?.workspace === workspace && $('workspace-settings-dialog').open) {
        populateOwnerSelect($('workspace-owner').value || (workspace?.ownerId ?? ''));
      }
    }).catch(() => {});
  }
  $('new-relay-url').value = workspace?.baseUrl ?? '';
  $('new-device-id').value = workspace?.deviceId ?? '';
  $('new-relay-url').readOnly = $('new-device-id').readOnly = bound;
  $('new-device-key').disabled = running;
  $('new-device-key').required = creating;
  $('new-device-key').placeholder = creating ? '' : running ? '已保存' : '留空沿用已保存的密钥';
  $('workspace-write-enabled').checked = creating ? true : Boolean(workspace?.writeMode);
  $('workspace-relay-note').textContent = running ? '请先暂停该工作区的助手，再更换密钥。' :
    bound ? '这个连接已绑定助手。' : '';
  for (const key of Object.keys(profileFields)) {
    const raw = workspace?.deviceProfile?.[key];
    $('device-profile-' + key).value = raw == null ? (key === 'loopBehavior' ? 'auto' : '') : String(raw);
  }
  updateDeviceBehaviorPreview();
  const range = workspace?.glucoseRange ?? {minMmolL: 4.0, maxMmolL: 8.0};
  $('workspace-range-min').value = String(range.minMmolL ?? 4.0);
  $('workspace-range-max').value = String(range.maxMmolL ?? 8.0);
  const ns = workspace?.nightscout;
  $('new-ns-url').value = ns?.url ?? '';
  $('new-ns-auth').value = ns?.authType ?? 'api_secret';
  $('new-ns-token').value = '';
  $('new-ns-token').placeholder = ns?.hasToken ? '留空沿用已保存的密钥' : '公开站点可留空';
  $('workspace-ns-note').textContent = ns
    ? '已配置 Nightscout（清空地址并保存可移除）；修改后会自动刷新本工作区运行中的助手。'
    : '配置后可自动补齐 Profile、血糖/治疗历史、深度分析工具及 CGM 越界唤醒。';

  if (creating) {
    applyWizardSafetyPreset('standard');
    $('workspace-safety-status').textContent = '创建工作区时自动下发到中转站作为硬件级安全上限（后续随时可改）。';
    $('workspace-profile-section').open = false;
    $('workspace-access-section').hidden = true;
    $('workspace-remove-section').hidden = true;
    setWizardConnectMode('platform');
    if (prefillRelay) showWizardPairingCard(prefillRelay);
    if (isAdminUser()) {
      api('platform-relay/dashboard').then(dash => {
        if (!workspaceEditor || workspaceEditor.workspace || !$('workspace-settings-dialog').open) return;
        const unbound = (dash.devices ?? []).filter(d => !d.boundWorkspace);
        if (!unbound.length) return;
        const sel = $('wizard-existing-relay-select');
        sel.replaceChildren(...unbound.map(d => new Option(
          `${d.name} (${d.deviceId})${d.online ? ' · 在线' : ' · 离线'}`,
          d.deviceId,
        )));
        $('wizard-existing-relay-row').hidden = false;
      }).catch(() => {});
    }
    renderWizardStep(1);
  } else {
    $('platform-provision-box').hidden = true;
    $('workspace-relay-section').hidden = false;
    $('workspace-relay-section').open = false;
    $('workspace-relay-summary').textContent = 'AAPS 中转站连接';
    $('workspace-profile-summary').textContent = '设备类型与运行逻辑（让助手准确理解你的泵）';
    $('workspace-safety-summary').textContent = '中转站安全上限（防误操作硬护栏）';
    $('workspace-alarm-summary').textContent = '告警与强提醒策略';
    $('new-relay-url').required = Boolean(workspace?.hasRelay);
    $('new-device-id').required = Boolean(workspace?.hasRelay);
    $('new-device-key').required = false;
    $('new-ns-url').required = false;
    $('workspace-ns-summary').textContent = 'Nightscout 数据源';
    $('workspace-nightscout-section').open = section === 'nightscout';
    $('workspace-safety-section').hidden = !workspace?.hasRelay;
    $('workspace-safety-section').open = section === 'safety';
    if (workspace?.hasRelay) void loadWorkspaceSafetyLimits(workspace);
    $('workspace-alarm-section').hidden = false;
    $('workspace-alarm-section').open = section === 'alarm';
    void loadWorkspaceAlarmPolicy(workspace);
    $('workspace-profile-section').open = section === 'device';
    $('workspace-access-section').open = false;
    $('workspace-access-section').hidden = false;
    refreshWorkspaceAccess(workspace);
    const grants = $('workspace-manual-grants');
    const enabled = new Set((workspace.manualTools ?? []).map(spec => spec.name));
    grants.replaceChildren(el('legend', null, '用户手动操作'), ...(workspace.manualAvailable ?? []).map(name => {
      const label = el('label');
      const input = el('input');
      input.type = 'checkbox';
      input.name = 'manualTool';
      input.value = name;
      input.checked = enabled.has(name);
      label.append(input, tools[name] ?? name);
      return label;
    }));
    grants.hidden = !workspace.manualAvailable?.length;
    $('workspace-remove-section').hidden = false;
    $('delete-workspace').disabled = bound;
    $('workspace-delete-note').textContent = bound ? '请先移除工作区内的助手' : '';
    $('wizard-prev-step').hidden = true;
    $('wizard-quick-finish').hidden = true;
    $('wizard-next-step').hidden = true;
    $('save-workspace-settings').hidden = false;
    $('save-workspace-settings').textContent = '保存';
    renderWizardStep(1);
  }
  $('workspace-settings-error').textContent = '';
  $('workspace-settings-dialog').showModal();
  (section === 'device' ? $('device-profile-displayName') : $('workspace-name')).focus();
}

function normalizedRelayUrl(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  try { return new URL(s).href.replace(/\/+$/, ''); } catch { return s; }
}
function updateKeyRequirement() {
  const workspace = workspaceEditor?.workspace;
  if (!workspace && wizardConnectMode === 'nightscout') {
    $('new-device-key').required = false;
    return;
  }
  $('new-device-key').required = !workspace || normalizedRelayUrl($('new-relay-url').value) !== normalizedRelayUrl(workspace.baseUrl) ||
    $('new-device-id').value.trim() !== (workspace.deviceId ?? '');
}
$('new-relay-url').oninput = $('new-device-id').oninput = updateKeyRequirement;

async function openConnectionTest(workspace, editor) {
  const revision = navigation;
  let payload = {};
  let route = workspace && 'native-workspaces/' + encodeURIComponent(workspace.id) + '/diagnostics';
  let deviceId = workspace?.deviceId;
  const name = editor ? $('workspace-name').value.trim() : workspace?.name;
  if (editor) {
    updateKeyRequirement();
    for (const field of ['new-relay-url', 'new-device-id', 'new-device-key']) {
      if (!$(field).reportValidity()) return;
    }
    const baseUrl = normalizedRelayUrl($('new-relay-url').value);
    deviceId = $('new-device-id').value.trim();
    const aiKey = $('new-device-key').value.trim();
    const nsUrl = $('new-ns-url').value.trim();
    const nsAuthType = $('new-ns-auth').value;
    const nsToken = $('new-ns-token').value.trim();
    if (nsUrl && !$('new-ns-url').reportValidity()) return;
    const prevNs = workspace?.nightscout;
    const nsDraft = nsUrl ? {url: nsUrl, authType: nsAuthType, ...(nsToken ? {apiToken: nsToken} : {})} : null;
    const nsChanged = (!nsUrl && Boolean(prevNs)) || (Boolean(nsUrl) && (!prevNs ||
      normalizedRelayUrl(nsUrl) !== normalizedRelayUrl(prevNs.url) || nsAuthType !== (prevNs.authType ?? 'api_secret') || Boolean(nsToken)));
    if (!workspace || baseUrl !== normalizedRelayUrl(workspace.baseUrl) || deviceId !== workspace.deviceId || aiKey) {
      route = 'native-workspaces/diagnostics';
      payload = {relay: {baseUrl, deviceId, aiKey}, ...(nsDraft ? {nightscout: nsDraft} : {})};
    } else if (nsChanged) {
      payload = {nightscout: nsDraft};
    }
  }
  if (!route) return;
  const opener = editor ? $('test-workspace-connection') : $('device-options').querySelector('summary');
  const target = [name, deviceId, payload.relay && '待保存连接'].filter(Boolean).join(' · ');
  try {
    const {mountConnectionDiagnostics} = await import('./workspace-diagnostics.js?v=2');
    if (revision !== navigation || $('workspace').hidden || (editor && (workspaceEditor !== editor || !$('workspace-settings-dialog').open))) return;
    connectionDiagnostics ??= mountConnectionDiagnostics({api, tools, timestamp: at => fmt(eventClock, at), signedOut: showLogin});
    connectionDiagnostics.open({route, payload, target, opener});
  } catch {
    const notice = editor ? $('workspace-settings-error') : $('device-data-status');
    notice.textContent = '无法打开连接诊断，请刷新页面后重试';
  }
}
$('test-device-connection').onclick = () => openConnectionTest(selectedWorkspace);
$('test-workspace-connection').onclick = $('test-workspace-ns').onclick = () => openConnectionTest(workspaceEditor?.workspace, workspaceEditor);

$('crumb-workspace').onclick = () => { if (selectedWorkspace) void switchAgent(selectedWorkspace.id); };
$('create-workspace-agent').onclick = () => openAgentEditor(selectedWorkspace);
$('new-workspace').onclick = () => openWorkspaceSettings();
$('rename-workspace').onclick = () => openWorkspaceSettings(selectedWorkspace);
$('edit-device-profile').onclick = () => openWorkspaceSettings(selectedWorkspace, 'device');
$('cancel-workspace-settings').onclick = () => $('workspace-settings-dialog').close();
$('workspace-settings-dialog').oncancel = event => { if (workspaceEditor?.busy) event.preventDefault(); };
$('workspace-settings-dialog').onclose = () => {
  if ($('workspace-settings-dialog').open) return;
  const previous = workspaceEditor;
  workspaceEditor = undefined;
  $('new-device-key').value = '';
  $('new-ns-token').value = '';
  if (previous?.opener?.dataset.settingsWorkspace && !previous.opener.isConnected) {
    const replacement = document.querySelector('[data-settings-workspace="' + CSS.escape(previous.workspace.id) + '"]');
    (replacement ?? $('new-workspace')).focus({preventScroll: true});
  }
};
$('workspace-settings-form').addEventListener('invalid', event => {
  const section = event.target.closest('details');
  if (section) section.open = true;
}, true);

function updateWorkspaceInView(workspace, changedConnection) {
  workspaces = workspaces.map(row => row.id === workspace.id ? workspace : row);
  if (selectedWorkspace?.id === workspace.id) {
    selectedWorkspace = workspace;
    $('crumb-workspace').textContent = workspace.name;
    if (changedConnection) {
      setDeviceRoute(deviceRoute, true);
      refreshVisibleDevice();
      if (panelTab === 'history') void loadWriteHistory();
    }
    renderEquipment(reportedEquipment);
    renderManualTools();
    renderManualTarget();
  }
  renderFolders();
}

$('workspace-settings-form').onsubmit = async event => {
  event.preventDefault();
  const editor = workspaceEditor;
  if (!editor || editor.busy) return;
  const workspace = editor.workspace;
  if (!workspace && !validateWizardStep1()) {
    if (wizardStep !== 1) renderWizardStep(1);
    return;
  }
  const form = event.currentTarget;
  const fields = new FormData(form);
  const name = String(fields.get('name') ?? '').trim();
  const baseUrl = $('new-relay-url').value.trim();
  const deviceId = $('new-device-id').value.trim();
  const aiKey = $('new-device-key').value.trim();
  const changes = {};
  if (workspace?.manualAvailable) {
    const selected = fields.getAll('manualTool');
    const previous = workspace.manualTools.map(item => item.name);
    if (previous.length !== selected.length || selected.some(name => !previous.includes(name))) changes.manualToolNames = selected;
  }
  if (name !== workspace?.name) changes.name = name;
  if (isAdminUser()) {
    const selectedOwner = $('workspace-owner').value || null;
    if ((!workspace && selectedOwner) || (workspace && selectedOwner !== (workspace.ownerId ?? null))) {
      changes.ownerId = selectedOwner;
    }
  }
  const profile = {};
  for (const key of Object.keys(profileFields)) {
    const rawVal = String(fields.get(key) ?? '').trim();
    const prevRaw = workspace?.deviceProfile?.[key];
    const prevStr = prevRaw == null ? (key === 'loopBehavior' ? 'auto' : '') : String(prevRaw);
    if (rawVal === prevStr) continue;
    if (profileNumberSpecs[key]) profile[key] = rawVal === '' ? '' : Number(rawVal);
    else profile[key] = rawVal;
  }
  if (Object.keys(profile).length) changes.deviceProfile = profile;
  const writeEnabled = $('workspace-write-enabled').checked;
  const prevWriteEnabled = Boolean(workspace?.writeMode);
  const useRelay = workspace ? Boolean(baseUrl || deviceId || aiKey) : wizardConnectMode !== 'nightscout';
  if (useRelay && (!workspace || aiKey || baseUrl !== (workspace.baseUrl ?? '') || deviceId !== (workspace.deviceId ?? '') || writeEnabled !== prevWriteEnabled)) {
    changes.relay = {baseUrl, deviceId, writeEnabled, ...(aiKey ? {aiKey} : {})};
  }
  const nsUrl = $('new-ns-url').value.trim();
  const nsAuthType = $('new-ns-auth').value;
  const nsToken = $('new-ns-token').value.trim();
  const prevNs = workspace?.nightscout;
  if (!nsUrl && prevNs) {
    changes.nightscout = null;
  } else if (nsUrl && (!prevNs || normalizedRelayUrl(nsUrl) !== normalizedRelayUrl(prevNs.url) ||
      nsAuthType !== (prevNs.authType ?? 'api_secret') || nsToken)) {
    changes.nightscout = {url: nsUrl, authType: nsAuthType, ...(nsToken ? {apiToken: nsToken} : {})};
  }
  const rangeMin = Number($('workspace-range-min').value);
  const rangeMax = Number($('workspace-range-max').value);
  const prevRange = workspace?.glucoseRange ?? {minMmolL: 4.0, maxMmolL: 8.0};
  if (Number.isFinite(rangeMin) && Number.isFinite(rangeMax) &&
      (!workspace || rangeMin !== prevRange.minMmolL || rangeMax !== prevRange.maxMmolL)) {
    changes.glucoseRange = {minMmolL: rangeMin, maxMmolL: rangeMax};
  }
  if (!workspace) {
    if (useRelay) {
      const sl = {};
      for (const [id, key] of [
        ['safety-max-single-bolus', 'max_single_bolus'],
        ['safety-max-daily-bolus', 'max_daily_bolus'],
        ['safety-min-bg-for-bolus', 'min_bg_for_bolus'],
        ['safety-bolus-cooldown', 'bolus_cooldown_minutes'],
        ['safety-extended-cooldown', 'extended_cooldown_minutes'],
        ['safety-carbs-cooldown', 'carbs_cooldown_minutes'],
      ]) {
        const v = Number($(id).value);
        if (Number.isFinite(v)) sl[key] = v;
      }
      if (Object.keys(sl).length) changes.safetyLimits = sl;
    }
    changes.alarmPolicy = {
      enabled: $('alarm-enabled').checked,
      sound: $('alarm-sound').checked,
      lowMmolL: Number($('alarm-low-mmol').value) || 3.9,
      criticalLowMmolL: Number($('alarm-critical-low-mmol').value) || 3.0,
      highMmolL: Number($('alarm-high-mmol').value) || 13.9,
      sustainedHighMinutes: Number($('alarm-sustained-min').value) || 60,
      webhookUrl: $('alarm-webhook-url').value.trim(),
    };
    if ($('wizard-create-agent').checked) {
      changes.defaultAgent = {
        enabled: true,
        name: $('wizard-agent-name').value.trim() || '日常监控',
        permissionMode: $('wizard-agent-perm').value || 'auto',
        monitorIntervalMinutes: Number($('wizard-agent-interval').value) || 30,
        autoCgmWake: Boolean(nsUrl && $('wizard-agent-cgm-wake').checked),
      };
    }
  }
  let safetyPatch = null;
  if (workspace && workspace.hasRelay) {
    try { safetyPatch = readSafetyChanges(); }
    catch (error) { $('workspace-settings-error').textContent = error.message; return; }
  }
  if (!Object.keys(changes).length && !safetyPatch) { $('workspace-settings-dialog').close(); return; }
  editor.busy = true;
  form.inert = true;
  const button = !workspace && !$('wizard-quick-finish').hidden ? $('wizard-quick-finish') : $('save-workspace-settings');
  const label = button.textContent;
  button.textContent = workspace ? '正在保存…' : '正在创建并启动…';
  $('workspace-settings-error').textContent = '';
  try {
    let row = workspace;
    if (Object.keys(changes).length) {
      row = await api(workspace ? 'native-workspaces/' + encodeURIComponent(workspace.id) + '/settings' : 'native-workspaces', changes);
    }
    if (workspace && safetyPatch) {
      await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/safety-limits', safetyPatch);
    }
    $('workspace-settings-dialog').close();
    if (workspace) {
      updateWorkspaceInView(row, Boolean(changes.relay || changes.nightscout !== undefined || changes.glucoseRange || safetyPatch));
      if (changes.nightscout !== undefined || changes.relay) { await loadAgents(); renderFolders(); }
    } else {
      try {
        if (safeStoreGet(localStorage, WIZARD_GUIDE_STORAGE_KEY) !== '0') {
          safeStoreSet(localStorage, WIZARD_GUIDE_STORAGE_KEY, '1');
        }
      } catch {}
      await switchAgent(row.id, row.defaultAgent?.id, true);
    }
  } catch (error) {
    if ($('workspace-settings-dialog').open) $('workspace-settings-error').textContent = error.message;
    else composerStatus(error.message, true);
  } finally { form.inert = false; editor.busy = false; button.textContent = label; }
};

$('delete-workspace').onclick = async () => {
  const editor = workspaceEditor;
  const workspace = editor?.workspace;
  if (!workspace || editor.busy || !confirm('删除工作区「' + workspace.name + '」及其连接资料？')) return;
  const form = $('workspace-settings-form');
  editor.busy = true;
  form.inert = true;
  $('workspace-settings-error').textContent = '';
  try {
    await api('native-workspaces/' + encodeURIComponent(workspace.id) + '/delete', {});
    $('workspace-settings-dialog').close();
    expandedWorkspaces.delete(workspace.id);
    if (workspace.id === selectedWorkspace?.id) await switchAgent(undefined, undefined, true);
    else { await loadAgents(); renderFolders(); }
  } catch (error) {
    if ($('workspace-settings-dialog').open) $('workspace-settings-error').textContent = error.message;
    else composerStatus(error.message, true);
  }
  finally { form.inert = false; editor.busy = false; }
};

function openAgentEditor(workspace, agent) {
  if (!workspace) return;
  const editable = !agent || agent.permissionsEditable === true;
  agentEditor = {workspace, agent, editable, busy: false};
  $('native-agent-form').reset();
  const supported = agent ? (agent.availableDeviceTools ?? agent.deviceTools ?? []) : workspace.writeTools ?? [];
  const current = new Set(agent?.deviceTools ?? []);
  $('native-agent-dialog-title').textContent = agent ? '助手设置与权限' : '新建助手';
  $('native-agent-workspace').textContent = [workspace.name, agent?.name].filter(Boolean).join(' / ');
  $('agent-name-field').hidden = Boolean(agent);
  $('new-agent-name').disabled = Boolean(agent);
  const allow = $('allow-device-operations');
  allow.checked = current.size > 0;
  allow.disabled = !editable || !supported.length;
  $('device-operations-unavailable').hidden = supported.length > 0;
  $('device-operations-unavailable').textContent = '此连接提供只读工具';
  $('agent-read-tools').replaceChildren(...(workspace.readTools ?? []).map(name => el('li', null, tools[name] ?? name)));
  $('agent-write-tools').replaceChildren(...supported.map(name => {
    const item = el('li');
    const label = el('label', 'device-operations-option');
    const input = el('input');
    input.type = 'checkbox';
    input.name = 'deviceTool';
    input.value = name;
    input.checked = current.has(name);
    input.disabled = !editable;
    input.onchange = syncWriteToolsSelection;
    label.append(input, document.createTextNode(tools[name] ?? name));
    item.append(label);
    return item;
  }));
  const hasNightscout = Boolean(workspace.nightscout?.url);
  const autoCgm = $('agent-auto-cgm-wake');
  autoCgm.checked = hasNightscout && Boolean(agent?.autoCgmWake);
  autoCgm.disabled = !editable || !hasNightscout;
  $('agent-auto-cgm-wake-note').hidden = hasNightscout;
  const dailyReview = $('agent-daily-review');
  dailyReview.checked = Boolean(agent?.dailyReview);
  dailyReview.disabled = !editable;
  $('agent-monitor-interval').value = (agent ? agent.monitorIntervalMinutes : workspace.defaultMonitorIntervalMinutes) ?? '';
  $('agent-monitor-interval').disabled = !editable;
  $('native-agent-form').querySelector('.tool-list-fold').open = false;
  $('permission-apply-note').hidden = !agent;
  $('permission-apply-note').textContent = agent ? (editable ? agent.enabled ?
    '保存后，助手会重新载入权限与唤醒设置。' : '设置将在下次启动时生效。' : '此助手的权限由后端管理。') : '';
  $('confirm-native-agent').textContent = agent ? '保存设置' : '创建并启动';
  $('confirm-native-agent').hidden = !editable;
  $('reload-agent-access').hidden = true;
  $('cancel-native-agent').textContent = editable ? '取消' : '关闭';
  $('native-agent-error').textContent = '';
  syncWriteToolsSelection();
  renderWriteNotice();
  if (!$('native-agent-dialog').open) $('native-agent-dialog').showModal();
}

function syncWriteToolsSelection() {
  const boxes = [...$('agent-write-tools').querySelectorAll('input[name="deviceTool"]')];
  const checked = boxes.filter(box => box.checked).length;
  $('write-tools-count').textContent = boxes.length ? `已选 ${checked} / ${boxes.length}` : '';
}
$('allow-device-operations').onchange = renderWriteNotice;
function renderWriteNotice() {
  const enabled = $('allow-device-operations').checked;
  $('device-operations-notice').hidden = !enabled;
  $('device-operations-notice').disabled = !enabled;
  if (enabled) $('device-operations-warning').textContent = '允许向设备 ' + agentEditor.workspace.deviceId + ' 下发勾选的命令。';
}
$('agent-permissions').onclick = () => openAgentEditor(selectedWorkspace, selectedAgent);
async function reloadAgentAccess() {
  const editor = agentEditor;
  if (!editor?.agent) return;
  $('reload-agent-access').disabled = true;
  $('confirm-native-agent').hidden = true;
  try {
    const rows = await api('native-agents');
    if (agentEditor !== editor || !$('native-agent-dialog').open) return;
    const current = rows.find(row => row.id === editor.agent.id);
    if (!current) throw Error('此助手已移除。');
    agents = rows;
    if (current.id === agentId) selectedAgent = current;
    if (workspaceEditor?.workspace?.id === current.workspaceId) refreshWorkspaceAccess(editor.workspace);
    openAgentEditor(editor.workspace, current);
    $('native-agent-error').textContent = '已读取当前权限，请核对后再保存。';
  } catch (error) {
    if (agentEditor !== editor || !$('native-agent-dialog').open) return;
    $('native-agent-error').textContent = error.message;
    $('reload-agent-access').hidden = false;
  } finally { $('reload-agent-access').disabled = false; }
}
$('reload-agent-access').onclick = reloadAgentAccess;
$('cancel-native-agent').onclick = () => $('native-agent-dialog').close();
$('native-agent-dialog').oncancel = event => { if (agentEditor?.busy) event.preventDefault(); };
$('native-agent-dialog').onclose = () => {
  const previous = agentEditor;
  agentEditor = undefined;
  if (previous?.agent && $('workspace-settings-dialog').open) {
    const button = $('workspace-agent-access').querySelector('[data-permissions-agent="' + CSS.escape(previous.agent.id) + '"]');
    button?.focus({preventScroll: true});
  }
};
$('native-agent-form').onsubmit = async event => {
  event.preventDefault();
  const editor = agentEditor;
  if (!editor || editor.busy || !editor.editable) return;
  const {agent, workspace} = editor;
  const form = event.currentTarget;
  const fields = new FormData(form);
  const deviceTools = fields.getAll('deviceTool');
  const autoCgmWake = $('agent-auto-cgm-wake').checked;
  const dailyReview = $('agent-daily-review').checked;
  const monitorIntervalMinutes = Number(fields.get('monitorIntervalMinutes')) || null;
  if (fields.has('deviceOperations') && !deviceTools.length) {
    $('native-agent-error').textContent = '请勾选需要的设备操作，或关闭操作设备权限。';
    return;
  }
  const toolsUnchanged = agent && deviceTools.length === agent.deviceTools.length && deviceTools.every(tool => agent.deviceTools.includes(tool));
  const wakesUnchanged = agent && autoCgmWake === Boolean(agent.autoCgmWake) && dailyReview === Boolean(agent.dailyReview) &&
    monitorIntervalMinutes === (agent.monitorIntervalMinutes ?? null);
  if (toolsUnchanged && wakesUnchanged) {
    $('native-agent-dialog').close();
    return;
  }
  form.inert = true;
  editor.busy = true;
  const button = $('confirm-native-agent');
  const label = button.textContent;
  button.textContent = agent ? '正在应用…' : '正在创建…';
  $('native-agent-error').textContent = '';
  try {
    if (agent) {
      const updated = await api('native-agents/' + encodeURIComponent(agent.id) + '/permissions', {
        deviceTools, expectedDeviceTools: agent.deviceTools, autoCgmWake, dailyReview, monitorIntervalMinutes,
      });
      agents = agents.map(row => row.id === updated.id ? updated : row);
      if (workspaceEditor?.workspace?.id === workspace.id) refreshWorkspaceAccess(workspace);
      $('native-agent-dialog').close();
      if (updated.id === agentId) { selectAgent(workspace.id, updated.id); await refresh(false); }
    } else {
      const {id} = await api('native-agents', {
        name: fields.get('name'), workspaceId: workspace.id, deviceTools, autoCgmWake, dailyReview, monitorIntervalMinutes,
      });
      $('native-agent-dialog').close();
      await switchAgent(workspace.id, id, true);
    }
  } catch (error) {
    if (agent && error.status === 409 && $('native-agent-dialog').open) await reloadAgentAccess();
    else if ($('native-agent-dialog').open) $('native-agent-error').textContent = error.message;
    else composerStatus(error.message, true);
  } finally { form.inert = false; editor.busy = false; button.textContent = label; }
};
$('toggle-native-agent').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  const workspaceId = selectedWorkspace.id;
  const id = agentId;
  try {
    await api('native-agents/' + id + '/' + (selectedAgent.enabled ? 'stop' : 'start'), {});
    if (agentId === id) await switchAgent(workspaceId, id, true);
  } catch (error) {
    composerStatus(error.message, true);
  } finally { button.disabled = false; }
};

let renameTarget;
function openRename(group, entry) {
  if (!entry) return;
  renameTarget = {group, id: entry.id};
  $('rename-title').textContent = group === 'native-workspaces' ? '重命名工作区' : '重命名助手';
  $('rename-input').value = entry.name;
  $('rename-error').textContent = '';
  $('rename-dialog').showModal();
  $('rename-input').select();
}
$('rename-agent').onclick = () => openRename('native-agents', selectedAgent);
$('cancel-rename').onclick = () => $('rename-dialog').close();
$('rename-form').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('[type="submit"]');
  const {group, id} = renameTarget;
  const workspaceId = selectedWorkspace?.id;
  const currentAgent = agentId;
  button.disabled = true;
  try {
    await api(group + '/' + encodeURIComponent(id) + '/name', {name: $('rename-input').value.trim()});
    $('rename-dialog').close();
    await switchAgent(workspaceId, currentAgent, true);
  } catch (error) { $('rename-error').textContent = error.message; }
  finally { button.disabled = false; }
};

$('kill-native-agent').onclick = async event => {
  const button = event.currentTarget;
  const id = agentId, workspaceId = selectedWorkspace.id;
  if (!confirm('强制停止「' + selectedAgent.name + '」？当前任务会中断，已经发出的设备命令仍由设备处理。')) return;
  button.disabled = true;
  try {
    await api('native-agents/' + id + '/kill', {});
    if (agentId === id) await switchAgent(workspaceId, id, true);
  } catch (error) { composerStatus(error.message, true); }
  finally { button.disabled = false; }
};

$('delete-native-agent').onclick = async event => {
  const button = event.currentTarget;
  const id = agentId, workspaceId = selectedWorkspace.id;
  if (!confirm('删除「' + selectedAgent.name + '」？助手将停止，会话将归档。')) return;
  button.disabled = true;
  try {
    await api('native-agents/' + id + '/delete', {});
    if (agentId === id) await switchAgent(workspaceId, undefined, true);
    else await switchAgent(selectedWorkspace.id, agentId, true);
  } catch (error) { composerStatus(error.message, true); }
  finally { button.disabled = false; }
};

function setDeviceRoute(route, force = false) {
  if (route === deviceRoute && route && !force) return;
  resetWriteHistory(true);
  $('workspace-meals').open = false;
  $('meal-list').replaceChildren();
  $('meal-status').textContent = '';
  deviceRoute = route;
  deviceFeed.select(route);
  const cached = !force && route ? deviceFeed.peek(route) : null;
  if (cached) {
    try {
      deviceFeed.markRendered(route, cached);
      renderDeviceData(cached, {fromCache: true});
      $('refresh-device-data').disabled = false;
      return;
    } catch (err) {
      console.error('[device-cache] cached render failed, invalidating:', err);
      deviceFeed.invalidate(route);
    }
  }
  renderControlStats();
  reportedEquipment = undefined;
  $('reported-settings').hidden = true;
  removeDeviceChart?.();
  removeDeviceChart = undefined;
  removeInsulinChart?.();
  removeInsulinChart = undefined;
  $('trend-range').disabled = true;
  for (const id of ['device-chart', 'insulin-effect-chart', 'body-estimates', 'glucose-distribution', 'device-data']) {
    $(id).replaceChildren();
  }
  $('device-data-status').textContent = route ? '' : '暂无设备数据连接';
  $('refresh-device-data').disabled = !route;
}

function refreshVisibleDevice() {
  const shell = $('workspace');
  const mobileInspectorVisible = mobileDrawerQuery.matches && (mobileView === 'monitor' || mobileView === 'stats');
  deviceFeed.setVisible(!document.hidden && !shell.hidden &&
    (shell.classList.contains('workspace-home') || mobileInspectorVisible || (!shell.classList.contains('focus-view') && !shell.classList.contains('inspector-closed'))));
}
document.addEventListener('visibilitychange', refreshVisibleDevice);

function renderDeviceHeading() {
  const name = selectedWorkspace?.deviceProfile?.displayName;
  const title = name && name !== selectedWorkspace.deviceId ? name : '设备';
  $('device-view-title').textContent = title;
  $('device-view-title').title = title;
}

function formatProfileValue(key, val) {
  if (key === 'kind') return deviceKinds[val] ?? val;
  if (key === 'devicePreset') return devicePresetCatalog[val]?.label ?? val;
  if (key === 'pumpFormFactor') return pumpFormLabels[val] ?? val;
  if (key === 'loopBehavior') return loopBehaviorLabels[val] ?? val;
  if (key === 'tempBasalOverrideMinutes') return `${val} 分钟`;
  if (key === 'bolusStepU') return `${val} U`;
  if (key === 'insulinDiaHours') return `${val} 小时`;
  return String(val);
}

function renderEquipment(equipment, deviceBehavior = null, dataSourceIntegrity = null, patchLifecycle = null) {
  const {cgm, pump, loop, environment} = equipment ?? {};
  const modeNames = {closed: '闭环', open: '开环', disabled: '已关闭'};
  const mode = modeNames[loop?.mode] ?? loop?.mode;
  const pumpType = deviceBehavior?.autoInfusionEnabled || loop?.mode === 'closed' ? '动态闭环泵' : '胰岛素泵';
  const kind = [cgm && '动态血糖仪', pump && pumpType].filter(Boolean);
  const origin = environment === 'simulation' ? '仿真' : environment === 'bench' ? '台架' : '';
  const profile = selectedWorkspace?.deviceProfile ?? {};
  const reportedType = kind.join(' + ') || (loop?.system ? '血糖管理系统' : '');
  const type = profile.kind === 'cgm-pump' ? '动态血糖仪 + ' + pumpType :
    profile.kind === 'pump' ? pumpType : deviceKinds[profile.kind] || reportedType;
  $('device-type').textContent = [origin, type || '设备资料'].filter(Boolean).join(' · ');
  renderDeviceHeading();
  $('dashboard-device').textContent = selectedWorkspace?.deviceId ?? '';
  $('device-identity').hidden = !selectedWorkspace?.deviceId;
  const configured = Object.entries(profileFields).filter(([key]) => profile[key] != null && profile[key] !== '' && !(key === 'loopBehavior' && profile[key] === 'auto'));
  $('device-registered').hidden = !configured.length;
  $('device-profile-values').replaceChildren(...configured.flatMap(([key, label]) =>
    [el('dt', null, label), el('dd', null, formatProfileValue(key, profile[key]))]));
  const rows = [];
  if (deviceBehavior?.summary) {
    rows.push(['Agent 理解', deviceBehavior.summary + (deviceBehavior.loopModeConflict ? '（实测闭环活跃，已覆盖中转站状态）' : '')]);
  }
  if (dataSourceIntegrity?.warning) {
    rows.push(['数据源隔离', dataSourceIntegrity.warning]);
  }
  if (patchLifecycle) {
    const remH = Number(patchLifecycle.remainingHours);
    const ageH = Number(patchLifecycle.ageHours);
    const lifeH = Number(patchLifecycle.lifetimeHours);
    let remTxt;
    if (patchLifecycle.status === 'no_hard_expiry' || !Number.isFinite(remH)) {
      remTxt = Number.isFinite(ageH)
        ? `已佩戴 ${ageH.toFixed(1)}h（可重复使用泵体，无固定 72h 限制）`
        : '可重复使用泵体（无固定 72h 限制）';
    } else if (patchLifecycle.status === 'expired') {
      remTxt = `已超期 ${Math.abs(remH).toFixed(1)}h（请换新贴片）`;
    } else {
      const agePart = Number.isFinite(ageH) ? ageH.toFixed(1) : '—';
      const lifePart = Number.isFinite(lifeH) ? lifeH : '—';
      remTxt = `剩余约 ${remH.toFixed(1)}h（已用 ${agePart}/${lifePart}h）`;
    }
    rows.push(['贴片/部位周期', `${patchLifecycle.pumpType ? patchLifecycle.pumpType + ' · ' : ''}${remTxt}`]);
  }
  if (profile.kind && reportedType) rows.push(['种类', reportedType]);
  if (cgm) rows.push(['传感器', [cgm.model, cgm.source && '数据源 ' + cgm.source].filter(Boolean).join(' · ') || '型号未上报']);
  if (pump) rows.push(['泵', [pump.model, pump.driver && '驱动 ' + pump.driver,
    pump.connected === true ? '已连接' : pump.connected === false ? '未连接' : ''].filter(Boolean).join(' · ') || '型号未上报',
    pump.driverAt ? '驱动上报于 ' + dateTime(pump.driverAt) : '']);
  if (loop) rows.push(['控制系统', [loop.system, mode || '模式未上报', loop.algorithm].filter(Boolean).join(' · ')]);
  $('device-reported').hidden = !rows.length;
  $('device-components').replaceChildren(...rows.flatMap(([label, value, hint]) => {
    const description = el('dd', null, value);
    if (hint) description.title = hint;
    return [el('dt', null, label), description];
  }));
}

function renderControlStats(data) {
  const score=data?.trend?.glucoseScore, dose=data?.agentDose;
  $('score-value').textContent=score?.score??'—';
  const fmt=(x,suffix)=>Number.isFinite(x)?Number(x.toFixed(2))+suffix:'—';
  const metrics=[['TIR（4–8）',fmt(score?.tir,'%')],['变异系数',fmt(score?.cv,'%')],
    ['极低血糖',fmt(score?.episodes,' 次')],['采样覆盖',fmt(score?.coverage*100,'%')],
    ['助手确认剂量',dose?fmt(dose.bolusU+dose.extendedU,' U'):'—'],['基础率调整',fmt(dose?.basalChanges,' 次')]];
  if(dose?.pending) metrics.push(['待核实指令',dose.pending+' 条']);
  $('score-metrics').replaceChildren(...metrics.map(([label,value])=>{
    const cell=el('div');cell.append(el('dt',null,label),el('dd',null,value));return cell;
  }));
}

let latestDeviceData = null;
let deviceRenderSeq = 0;

async function traceAgentAction(target) {
  if (!target) return;
  const targetAgentId = target.agentId ?? selectedAgent?.id ?? null;
  const targetTurn = Number.isSafeInteger(target.turn) ? target.turn : null;
  const targetCallId = target.toolCallId || null;
  const targetOpId = target.operationId || null;
  const targetAt = Number.isFinite(target.at) ? target.at : null;

  if (activeTab !== 'chat') selectTab('chat');
  if (targetAgentId && targetAgentId !== selectedAgent?.id && agents.some(a => a.id === targetAgentId)) {
    selectAgent(selectedWorkspace?.id, targetAgentId);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (!conversation?.sessionId || conversation.turns.size === 0)) {
      await new Promise(r => setTimeout(r, 80));
    }
  }

  const findTurn = () => {
    const turns = conversation?.turns;
    if (!turns || !turns.size) return null;
    if (targetTurn != null && turns.has(targetTurn)) return turns.get(targetTurn);
    const list = [...turns.values()];
    if (targetCallId || targetOpId) {
      const hit = list.find(t => (t.items ?? []).some(it =>
        (targetCallId && (it.callId === targetCallId || it.id === targetCallId)) ||
        (targetOpId && typeof it.output === 'string' && it.output.includes(targetOpId)) ||
        (targetOpId && JSON.stringify(it.output ?? it.result ?? '').includes(targetOpId)),
      ));
      if (hit) return hit;
    }
    if (targetAt != null) {
      let best = null;
      let bestDist = Infinity;
      for (const t of list) {
        const tAt = Number(new Date(t.at));
        if (!Number.isFinite(tAt)) continue;
        const dist = Math.abs(tAt - targetAt);
        if (dist <= 4 * 60_000) {
          const hasBolus = (t.items ?? []).some(it => it.type === 'tool' && /bolus|basal|target/i.test(String(it.name || '')));
          const score = hasBolus ? dist : dist + 60_000;
          if (score < bestDist) { bestDist = score; best = t; }
        }
      }
      if (best) return best;
    }
    return null;
  };

  let matched = findTurn();
  if (!matched && targetAt != null && conversation?.sessionId) {
    const dateKey = ctxDateKey(targetAt);
    if (dateKey && !contextNav.loadedDays.has(dateKey)) {
      await selectContextDate(dateKey);
      matched = findTurn();
    }
  }
  if (!matched) {
    setNotice('未在当前助手会话中找到该次注射的原始过程记录');
    return;
  }

  // Ensure filters & progressive cap don't hide the matched turn
  const matchedDate = ctxDateKey(matched.at);
  if ((contextNav.selectedDate && contextNav.selectedDate !== matchedDate) || contextNav.filter !== 'all' || contextNav.query.trim()) {
    contextNav.selectedDate = null;
    contextNav.selectedPeriod = null;
    contextNav.filter = 'all';
    contextNav.query = '';
    if ($('ctx-search')) $('ctx-search').value = '';
    renderContextNav();
  }
  progressiveRenderCap = Infinity;
  clearProgressiveExpand();
  renderThread(false);

  if (mobileDrawerQuery.matches) {
    setMobileView('chat');
  } else if (tabletInspectorQuery.matches) {
    toggleInspector(false);
  }

  const node = $('turn-' + matched.id);
  if (!node) return;
  // Auto-expand the Agent's process steps ("处理过程") & matching device command details so the user immediately sees WHY!
  for (const details of node.querySelectorAll('details.turn-steps')) details.open = true;
  for (const toolEl of node.querySelectorAll('details.tool.device-command, details.tool')) {
    const text = toolEl.textContent || '';
    if (
      toolEl.classList.contains('device-command') ||
      (targetOpId && text.includes(targetOpId)) ||
      (targetCallId && toolEl.id.includes(targetCallId))
    ) {
      toolEl.open = true;
    }
  }
  node.scrollIntoView({behavior: 'smooth', block: 'start'});
  node.classList.remove('ctx-jump-flash');
  void node.offsetWidth;
  node.classList.add('ctx-jump-flash');
}

async function mountChartsAsync(data) {
  const seq = ++deviceRenderSeq;
  try {
    const {mountDeviceChart, mountInsulinActivity, renderDeviceInsights} = await loadDeviceChartMod();
    if (seq !== deviceRenderSeq || latestDeviceData !== data) return;
    removeDeviceChart?.();
    removeInsulinChart?.();
    if (data.trend) {
      lastChartNextWakeAt = activeNextWakeAt();
      removeDeviceChart = mountDeviceChart($('device-chart'), data.trend, time, dateTime, $('trend-range'), {
        ...data,
        deviceProfile: selectedWorkspace?.deviceProfile ?? null,
        glucoseRange: selectedWorkspace?.glucoseRange ?? null,
        nextWakeAt: lastChartNextWakeAt,
        onTraceAgentAction: traceAgentAction,
      }, name => tools[name] ?? name ?? '设备指令');
    } else {
      removeDeviceChart = undefined;
      $('trend-range').disabled = true;
      $('device-chart').replaceChildren(el('p', 'effect-note', data.glucoseStatus === 'unavailable' ? '血糖数据暂不可用' : '暂无血糖读数'));
    }
    removeInsulinChart = mountInsulinActivity($('insulin-effect-chart'), data.trend?.insulinActivity, time);
    renderDeviceInsights($('body-estimates'), $('glucose-distribution'), data, dateTime);
  } catch (err) {
    if (seq === deviceRenderSeq) {
      $('device-chart').replaceChildren(el('p', 'effect-note', '图表模块加载失败：' + (err?.message || '请重试')));
    }
  }
}

function renderDeviceData(data) {
  latestDeviceData = data;
  renderControlStats(data);
  reportedEquipment = data.equipment;
  renderEquipment(reportedEquipment, data.deviceBehavior ?? null, data.dataSourceIntegrity ?? null, data.patchLifecycle ?? null);
  void mountChartsAsync(data);
  const rate = value => value == null ? '未上报' : value + ' U/h';
  const basal = data.basal ?? {};
  const reported = rate(basal.reportedUph) +
    (basal.reportedUph != null && basal.reportedAt ? ' · ' + dateTime(basal.reportedAt) : '');
  const rates = el('dl', 'basal-values');
  rates.append(el('dt', null, '设备上报'), el('dd', null, reported),
    el('dt', null, '计划基础率'), el('dd', null, rate(basal.scheduledUph)));
  $('device-data').replaceChildren(rates);
  const profile = data.profile;
  const settings = [];
  for (const [key, label] of [['basal','计划基础率'], ['carbratio','碳水系数'], ['sens','胰岛素敏感系数']]) {
    const field = profile?.values?.[key];
    if (field?.status === 'available') settings.push([label, field.value + ' ' + field.unit]);
  }
  const low = profile?.values?.target_low, high = profile?.values?.target_high;
  if (low?.status === 'available' && high?.status === 'available')
    settings.push(['目标血糖', (low.value === high.value ? low.value : low.value + '–' + high.value) + ' ' + low.unit]);
  if (Number(profile?.diaHours) > 0) settings.push(['胰岛素作用时间', profile.diaHours + ' 小时']);
  $('reported-settings').hidden = !settings.length;
  $('reported-settings-values').replaceChildren(...settings.flatMap(([label,value]) => [el('dt',null,label),el('dd',null,value)]));
  $('device-data-status').textContent = '';
}
$('refresh-device-data').onclick = () => deviceFeed.refresh(true);

let writeCursor;
let fetchingWrites;
let writeRevision = 0;
function resetWriteHistory(resetFilter = false) {
  writeRevision++;
  if (resetFilter) $('write-actor').replaceChildren(new Option('全部来源', ''));
  writeCursor = undefined;
  $('write-rows').replaceChildren();
  $('write-state').textContent = '';
  $('write-more').hidden = true;
  $('write-refresh').disabled = false;
}

async function loadWriteHistory(older = false) {
  const revision = writeRevision;
  if (!selectedWorkspace || fetchingWrites === revision) return;
  fetchingWrites = revision;
  const note = $('write-state'), refresh = $('write-refresh'), more = $('write-more');
  refresh.disabled = more.disabled = true;
  note.textContent = '正在读取…';
  try {
    const route = 'native-workspaces/' + encodeURIComponent(selectedWorkspace.id) + '/writes';
    const filter = $('write-actor');
    const value = filter.value;
    const query = new URLSearchParams();
    if (older && writeCursor) query.set('before', writeCursor);
    if (value) query.set('actor', value);
    const {items, next, actors = []} = await api(route + (query.size ? '?' + query : ''));
    if (revision !== writeRevision) return;
    if (!older) {
      const options = actors.map(agent => new Option(actorLabel(agent, actors), 'agent:' + agent.id));
      filter.replaceChildren(new Option('全部来源', ''), new Option('用户手动', 'manual'), ...options);
      filter.value = value;
    }
    if (!older) $('write-rows').replaceChildren();
    const statuses = {pending: '中转站已接收', succeeded: '设备确认执行', failed: '失败', unverified: '结果未核实'};
    for (const row of items) {
      const item = el('li');
      const details = el('details', 'write-entry');
      const heading = el('summary', null);
      const title = el('strong', null, tools[row.tool] ?? row.tool ?? '历史提交');
      const params = Object.entries(row.parameters ?? {}).map(([key, value]) =>
        (manualLabels[key] ?? key) + ' ' + (manualPresets[value] ?? value)).join(' · ');
      const by = row.source === 'manual' ? ['用户手动', row.operator?.name].filter(Boolean).join(' · ') :
        row.source === 'agent' ? '助手 · ' + actorLabel({id: row.agentId, name: row.agent}, actors) : '用户手动';
      heading.append(title, el('small', null, [by, fmt(eventClock, row.at)].join(' · ')));
      const body = el('div', 'write-detail');
      const status = el('p', null, statuses[row.status] ?? row.status);
      body.append(status);
      if (row.receiptAt) body.append(el('p', null, '设备回执 ' + fmt(eventClock, row.receiptAt)));
      if (params) body.append(el('p', null, params));
      if (Number.isInteger(row.turn)) body.append(el('p', null, '助手第 ' + row.turn + ' 回合'));
      if (row.code) body.append(el('p', null, '回执代码 ' + row.code));
      const trace = el('details', 'write-trace');
      trace.append(el('summary', null, '追溯信息'));
      for (const [label, value] of [['工作区', selectedWorkspace?.name], ['设备', row.deviceId],
        ['助手编号', row.agentId], ['操作账号', row.operator?.id], ['会话', row.sessionId],
        ['工具调用', row.toolCallId], ['请求编号', row.clientRequestId], ['指令编号', row.operationId]]) {
        if (value) trace.append(el('p', null, label + ' · ' + value));
      }
      body.append(trace);
      if (row.operationId) {
        const check = el('button', 'btn-chip', '核对设备回执');
        check.type = 'button';
        check.onclick = async () => {
          check.disabled = true;
          try {
            const receipt = await manualApi('manual-status', {operationId: row.operationId});
            status.textContent = statuses[receipt.status] ?? receipt.status;
          } catch (error) { status.textContent = error.message; }
          finally { check.disabled = false; }
        };
        body.append(check);
      }
      details.append(heading, body);
      item.append(details);
      $('write-rows').append(item);
    }
    writeCursor = next;
    more.hidden = !next;
    note.textContent = $('write-rows').children.length ? '' : '暂无操作记录';
  } catch (error) {
    if (revision === writeRevision) note.textContent = error.message;
  } finally {
    if (fetchingWrites === revision) fetchingWrites = undefined;
    if (revision === writeRevision) refresh.disabled = more.disabled = false;
  }
}
function actorLabel(agent, actors) {
  return actors.some(other => other.name === agent.name && other.id !== agent.id)
    ? agent.name + ' · ' + agent.id.slice(-6) : agent.name || '未命名助手';
}
$('write-actor').onchange = () => { resetWriteHistory(); void loadWriteHistory(); };
$('write-refresh').onclick = () => void loadWriteHistory();
$('write-more').onclick = () => void loadWriteHistory(true);

const manualLabels = {carbsG: '碳水化合物（克）', insulinU: '剂量（U）', durationMinutes: '时长（分钟）',
  rateUph: '绝对基础率（U/h）', percent: '基础率（%）', preset: '临时目标'};
const manualPresets = {MEAL: '餐前', ACTIVITY: '活动', HYPO: '低血糖保护', CANCEL: '取消临时目标'};
let manualContext;
let manualRequest;
let manualOperation;

function renderManualTarget() {
  const workspace = selectedWorkspace;
  const name = workspace?.deviceProfile?.displayName || workspace?.deviceId || selectedAgent?.deviceId;
  $('manual-target').textContent = [workspace?.name, name].filter(Boolean).join(' · ');
}

function currentManualTools() {
  return (nativeCatalog ? selectedWorkspace?.manualTools : view?.manualTools) ?? [];
}
function manualApi(action, body) {
  return nativeCatalog ? api('native-workspaces/' + encodeURIComponent(selectedWorkspace.id) + '/' + action, {...body, binding: selectedWorkspace.binding})
    : api('dsh/' + action, {...body, sessionId: view?.sessionId});
}
function renderManualTools() {
  const available = currentManualTools();
  const context = available.length ? (nativeCatalog ? selectedWorkspace.binding : view.sessionId) + ':' + available.map(item => item.name).join(',') : null;
  $('manual-overview').hidden = !context;
  $('manual-unavailable').hidden = Boolean(context);
  if (context === manualContext) return;
  manualContext = context;
  manualRequest = manualOperation = undefined;
  $('manual-status').textContent = '';
  $('manual-receipt').open = false;
  $('manual-receipt').hidden = true;
  $('manual-check').hidden = true;
  if (context) renderManualTarget();
  $('manual-tool').replaceChildren(...available.map(item => {
    const option = el('option', null, tools[item.name] ?? item.name);
    option.value = item.name;
    return option;
  }));
  renderManualParameters();
}

function renderManualParameters() {
  const spec = currentManualTools().find(item => item.name === $('manual-tool').value);
  $('manual-parameters').replaceChildren(...Object.entries(spec?.parameters ?? {}).map(([key, parameter]) => {
    const label = el('label', null, manualLabels[key] ?? key);
    const input = el(parameter.enum ? 'select' : 'input');
    input.name = key;
    input.required = true;
    if (parameter.enum) {
      const placeholder = el('option', null, '请选择');
      placeholder.value = '';
      input.append(placeholder, ...parameter.enum.map(value => {
        const option = el('option', null, manualPresets[value] ?? value);
        option.value = value;
        return option;
      }));
    } else {
      input.type = 'number';
      input.step = ['durationMinutes', 'percent'].includes(key) ? '1' : 'any';
      input.min = key === 'durationMinutes' ? '1' : '0';
    }
    label.append(input);
    return label;
  }));
}
$('manual-tool').onchange = renderManualParameters;

function showManualReceipt(result) {
  const states = {pending: '中转站已接收，等待执行回执', succeeded: '设备已确认执行',
    failed: '操作失败', unverified: '暂未确认设备执行'};
  $('manual-status').textContent = states[result.status] ?? '状态未确认';
  $('manual-receipt').hidden = !result.operationId;
  $('manual-receipt-id').textContent = result.operationId ?? '';
  manualOperation = result.operationId;
  $('manual-check').hidden = !manualOperation;
}

$('manual-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const spec = currentManualTools().find(item => item.name === $('manual-tool').value);
  if (!spec) return;
  const context = manualContext;
  const fields = new FormData(form);
  const args = Object.fromEntries(Object.entries(spec.parameters).map(([key, parameter]) =>
    [key, parameter.type === 'number' ? Number(fields.get(key)) : fields.get(key)]));
  const detail = Object.entries(args).map(([key, value]) => (manualLabels[key] ?? key) + ' ' +
    (manualPresets[value] ?? value)).join('，');
  const target = selectedWorkspace?.deviceId ?? selectedAgent?.deviceId ?? '';
  if (!confirm('确认目标设备可用于手动测试。向设备 ' + target +
      ' 提交「' + (tools[spec.name] ?? spec.name) + '」？' + (detail ? '\n' + detail : ''))) return;
  const payload = {tool: spec.name, args};
  const signature = JSON.stringify(payload);
  if (manualRequest?.signature !== signature) manualRequest = {signature, id: crypto.randomUUID()};
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  $('manual-status').textContent = '正在提交…';
  try {
    const result = await manualApi('manual', {...payload, requestId: manualRequest.id});
    if (context !== manualContext) return;
    if (result.status !== 'unverified' || result.operationId) manualRequest = undefined;
    showManualReceipt(result);
    if (panelTab === 'history') void loadWriteHistory();
  } catch (error) {
    if (context === manualContext) $('manual-status').textContent = '未确认提交结果 · ' + error.message;
  } finally { button.disabled = false; }
};

$('manual-check').onclick = async event => {
  if (!manualOperation) return;
  const context = manualContext;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const receipt = await manualApi('manual-status', {operationId: manualOperation});
    if (context === manualContext) showManualReceipt(receipt);
  } catch (error) {
    if (context === manualContext) $('manual-status').textContent = error.message;
  } finally { button.disabled = false; }
};

let pollingCodeEdit;
async function watchCodeEdit(id) {
  if (pollingCodeEdit === id) return;
  pollingCodeEdit = id;
  const notice = $('test-request-status');
  const files = $('code-edit-files');
  const preview = $('code-edit-preview');
  const button = $('test-request-form').querySelector('[type="submit"]');
  button.disabled = true;
  files.hidden = true;
  preview.hidden = true;
  notice.textContent = '正在修改测试代码…';
  try {
    let result;
    do {
      result = await api('code-edits/' + id);
      if (result.status === 'running') await new Promise(resolve => setTimeout(resolve, 2000));
    } while (result.status === 'running' && pollingCodeEdit === id);
    if (pollingCodeEdit !== id) return;
    const state = {completed: '已修改测试代码', unchanged: '没有修改文件', failed: '修改未完成'};
    notice.textContent = [state[result.status], result.summary].filter(Boolean).join('。');
    files.replaceChildren(...(result.files ?? []).map(name => {
      const item = el('li');
      const select = el('button', 'subtle', name);
      select.type = 'button';
      select.onclick = async () => {
        try {
          const {contents} = await api('code-edits/' + id + '/file?path=' + encodeURIComponent(name));
          if (safeStoreGet(sessionStorage, 'sweet-code-edit') !== id) return;
          preview.textContent = contents;
          preview.hidden = false;
        } catch (error) { notice.textContent = error.message; }
      };
      item.append(select);
      return item;
    }));
    files.hidden = !result.files?.length;
  } catch (error) { notice.textContent = error.message; }
  finally {
    if (pollingCodeEdit === id) {
      pollingCodeEdit = undefined;
      button.disabled = false;
    }
  }
}

$('open-test-request').onclick = () => {
  setNavOpen(false);
  $('test-request-dialog').showModal();
  const id = safeStoreGet(sessionStorage, 'sweet-code-edit');
  if (id) void watchCodeEdit(id);
};
$('close-test-request').onclick = () => $('test-request-dialog').close();
$('test-request-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const button = form.querySelector('[type="submit"]');
  const notice = $('test-request-status');
  button.disabled = true;
  notice.textContent = '';
  try {
    const {id} = await api('code-edits', {scope: fields.get('scope'), text: fields.get('text')});
    safeStoreSet(sessionStorage, 'sweet-code-edit', id);
    form.reset();
    await watchCodeEdit(id);
  } catch (error) { notice.textContent = error.message; }
  finally { button.disabled = false; }
};

async function compressImageIfNeeded(file) {
  const maxEdge = 1600;
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const isGif = file.type === 'image/gif';
  const needsConvert = !allowed.includes(file.type);
  const needsShrink = !isGif && (needsConvert || file.size > 450 * 1024);
  if (!needsShrink || typeof document === 'undefined') return null;
  let objectUrl = null;
  let bitmap = null;
  try {
    let source = null;
    let w = 0;
    let h = 0;
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        source = bitmap;
        w = bitmap.width;
        h = bitmap.height;
      } catch {}
    }
    if (!source) {
      const img = await new Promise((resolve, reject) => {
        const node = new Image();
        node.onload = () => resolve(node);
        node.onerror = () => reject(Error('image decode failed'));
        objectUrl = URL.createObjectURL(file);
        node.src = objectUrl;
      });
      source = img;
      w = img.naturalWidth || img.width;
      h = img.naturalHeight || img.height;
    }
    if (!w || !h) return null;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    if (!needsConvert && scale >= 1 && file.size <= 900 * 1024) return null;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    const base64 = dataUrl.split(',')[1];
    if (!base64 || base64.length * 0.75 > 12 * 1024 * 1024) return null;
    const baseName = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
    return {name: baseName, mediaType: 'image/jpeg', data: base64};
  } catch {
    return null;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') try { bitmap.close(); } catch {}
    if (objectUrl) try { URL.revokeObjectURL(objectUrl); } catch {}
  }
}

async function uploadImageBody(file) {
  if (file.size > 25 * 1024 * 1024) {
    throw Error('单张图片不能超过 25 MB');
  }
  const compressed = await compressImageIfNeeded(file);
  if (compressed) return compressed;
  const mediaType = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mediaType) || file.size > 12 * 1024 * 1024) {
    throw Error('请选择 12 MB 以内的 JPEG、PNG、WebP 或 GIF 图片');
  }
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
  return {name: file.name, mediaType, data};
}
let mealLoad = 0;
async function loadWorkspaceMeals() {
  const workspaceId = selectedWorkspace?.id, revision = ++mealLoad;
  if (!workspaceId || !$('workspace-meals').open) return;
  const route = 'native-workspaces/' + encodeURIComponent(workspaceId) + '/meals';
  try {
    const items = await api(route);
    if (revision !== mealLoad || selectedWorkspace?.id !== workspaceId) return;
    const absNames = {fast: '快碳', medium: '常规', slow: '慢碳', high_fat: '高脂'};
    $('meal-list').replaceChildren(...items.map(row => {
      const item = el('li');
      const rawFood = String(row.food || '').trim();
      const labelText = row.photo && (!rawFood || /^image\.(?:jpe?g|png|webp|heic)$/i.test(rawFood))
        ? '餐食照片'
        : rawFood.replace(/[（(]\s*\d+(?:\.\d+)?\s*(?:g|克)\s*碳水\s*[）)]/gi, '').trim() || '饮食记录';
      if (row.photo) {
        const link = el('a', null, labelText);
        link.href = './api/' + route + '/' + encodeURIComponent(row.id) + '/photo';
        link.target = '_blank';
        link.rel = 'noopener';
        item.append(link);
      } else {
        const metaParts = [];
        if (Number(row.carbsG) > 0) metaParts.push(`${Math.round(Number(row.carbsG))}g碳水`);
        if (row.absorptionType && absNames[row.absorptionType]) metaParts.push(absNames[row.absorptionType]);
        if (Number(row.fatG) > 0 || Number(row.proteinG) > 0) {
          metaParts.push(`脂${Math.round(Number(row.fatG) || 0)}/蛋${Math.round(Number(row.proteinG) || 0)}g`);
        }
        item.append(el('span', null, metaParts.length ? `${labelText}（${metaParts.join(' · ')}）` : labelText));
      }
      item.append(el('small', null, dateTime(row.eatenAt)));
      return item;
    }));
    $('meal-status').textContent = items.length ? '' : '暂无餐照';
  } catch (error) {
    if (selectedWorkspace?.id === workspaceId && revision === mealLoad) $('meal-status').textContent = error.message;
  }
}
$('workspace-meals').ontoggle = loadWorkspaceMeals;
for (const [button, picker] of [['meal-upload', 'meal-file'], ['meal-camera', 'meal-camera-file']]) {
  $(button).onclick = () => $(picker).click();
  $(picker).onchange = async () => {
    const files = Array.from($(picker).files ?? []), workspaceId = selectedWorkspace?.id;
    $(picker).value = '';
    if (!files.length || !workspaceId) return;
    let uploaded = 0;
    try {
      for (const file of files) {
        uploaded++;
        $('meal-status').textContent = files.length > 1 ? `正在上传 ${uploaded}/${files.length}…` : '正在上传…';
        const image = await uploadImageBody(file);
        await api('native-workspaces/' + encodeURIComponent(workspaceId) + '/meals',
          {requestId: crypto.randomUUID(), uploadedAt: new Date().toISOString(), image});
      }
      if (selectedWorkspace?.id === workspaceId) await loadWorkspaceMeals();
    } catch (error) { if (selectedWorkspace?.id === workspaceId) $('meal-status').textContent = error.message; }
  };
}
const slashPalette = mountSlashPalette({
  input: $('message'),
  paletteEl: $('slash-palette'),
  triggerBtn: $('slash-trigger'),
  onRunCommand: (cmd, args) => {
    $('message').value = '';
    autoResizeComposer();
    void runSlashCommand(cmd, args);
  },
});

let voiceInputPromise = null;
async function ensureVoiceInput() {
  if (voiceInput) return voiceInput;
  const {mountVoiceInput} = await (voiceInputPromise ??= import('./voice-input.js?v=2').catch(err => {
    voiceInputPromise = null;
    throw err;
  }));
  voiceInput ??= mountVoiceInput({
    button: $('voice-trigger'),
    textarea: $('message'),
    transcribeUrl: () => './api/transcribe',
    headers: () => ({'X-Sweet-Console': '1'}),
    onStatus: (msg, isError) => composerStatus(msg, isError),
  });
  return voiceInput;
}
$('voice-trigger')?.addEventListener('click', async function lazyVoiceOnce() {
  if (voiceInput) return;
  try {
    await ensureVoiceInput();
    $('voice-trigger')?.removeEventListener('click', lazyVoiceOnce);
    $('voice-trigger')?.click();
  } catch (err) { composerStatus(err?.message || '语音模块加载失败，请重试', true); }
});
// Warm voice module on idle so iOS Safari keeps the synchronous user-gesture token on first tap!
setTimeout(() => { if (!$('workspace').hidden && selectedAgent) void ensureVoiceInput().catch(() => {}); }, 1800);

permissionControl = mountPermissionControl({
  button: $('permission-trigger'),
  popover: $('permission-popover'),
  onSelectPreset: async (preset, deviceTools) => {
    const agent = selectedAgent;
    const workspace = selectedWorkspace;
    if (!agent || !workspace) return;
    composerStatus(`正在切换为「${preset.label}」权限…`);
    try {
      const updated = await api('native-agents/' + encodeURIComponent(agent.id) + '/permissions', {
        deviceTools,
        expectedDeviceTools: agent.deviceTools,
        autoCgmWake: agent.autoCgmWake,
        dailyReview: agent.dailyReview,
        monitorIntervalMinutes: agent.monitorIntervalMinutes,
      });
      agents = agents.map(row => row.id === updated.id ? updated : row);
      if (updated.id === agentId) {
        selectedAgent = updated;
        permissionControl.sync(selectedAgent);
        syncMobileMoreBadge();
        await refresh(false);
      }
      composerStatus(`已切换为「${preset.label}」模式（${deviceTools.length ? deviceTools.length + ' 项写入权限' : '只读'}）`);
    } catch (error) {
      composerStatus(error.message || '权限切换失败', true);
    }
  },
  onOpenAdvanced: agent => {
    if (selectedWorkspace && agent) openAgentEditor(selectedWorkspace, agent);
  },
});

let quickDrawerPromise = null;
async function ensureQuickDrawer() {
  if (quickDrawer) return quickDrawer;
  const {mountQuickDrawer} = await (quickDrawerPromise ??= import('./quick-drawer.js?v=4').catch(err => {
    quickDrawerPromise = null;
    throw err;
  }));
  quickDrawer ??= mountQuickDrawer({
    triggerBtn: $('quick-action-trigger'),
    drawer: $('quick-drawer'),
    backdrop: $('quick-drawer-backdrop'),
    closeBtn: $('quick-drawer-close'),
    clearBtn: $('quick-drawer-clear'),
    titleEl: $('quick-drawer-title'),
    expiryEl: $('quick-drawer-expiry'),
    glucoseEl: $('quick-drawer-glucose'),
    threadEl: $('quick-drawer-thread'),
    chipsEl: $('quick-drawer-chips'),
    form: $('quick-drawer-form'),
    input: $('quick-drawer-input'),
    voiceBtn: $('quick-drawer-voice'),
    sendBtn: $('quick-drawer-send'),
    statusEl: $('quick-drawer-status'),
    api,
    transcribeUrl: () => './api/transcribe',
    headers: () => ({'X-Sweet-Console': '1'}),
    onActionComplete: () => {
      void deviceFeed.refresh(true);
      if (panelTab === 'history') void loadWriteHistory();
    },
  });
  if (nativeCatalog && selectedWorkspace) quickDrawer.setWorkspace(selectedWorkspace);
  return quickDrawer;
}
$('quick-action-trigger')?.addEventListener('click', async function lazyQuickOnce() {
  if (quickDrawer) return;
  try {
    await ensureQuickDrawer();
    $('quick-action-trigger')?.removeEventListener('click', lazyQuickOnce);
    $('quick-action-trigger')?.click();
  } catch (err) { composerStatus(err?.message || '快捷指令加载失败，请重试', true); }
});
document.addEventListener('keydown', event => {
  if (!quickDrawer && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && nativeCatalog && selectedWorkspace) {
    event.preventDefault();
    void ensureQuickDrawer().then(() => $('quick-action-trigger')?.click());
  }
});

let draftSaveTimer = 0;
function flushDraftSave(id, val) {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = 0;
  if (!id) return;
  if (val) safeStoreSet(sessionStorage, 'sweet-draft:' + id, val);
  else safeStoreRemove(sessionStorage, 'sweet-draft:' + id);
}

$('composer').onsubmit = async event => {
  event.preventDefault();
  slashPalette.close();
  setMobileComposerSettings(false);
  if (voiceInput?.isActive()) {
    try { await voiceInput.stop(false); } catch {}
  }
  const text = $('message').value.trim();
  const parsedSlash = !imageFiles.length ? parseSlashCommand(text) : null;
  if (parsedSlash) {
    $('message').value = '';
    autoResizeComposer(true);
    syncComposerState();
    await runSlashCommand(parsedSlash.command, parsedSlash.args);
    return;
  }
  if (!selectedAgent || selectedAgent.enabled === false || (!text && !imageFiles.length) || !view || sending) {
    syncComposerState();
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    composerStatus('当前无网络连接，请恢复网络后重试', true);
    syncComposerState();
    return;
  }
  const selection = modelPicker.value();
  const token = ++sendingToken;
  sending = true;
  const filesSnapshot = imageFiles.slice();
  const filesKey = filesSnapshot.map(x => x.id).join(',');
  if (draft?.filesKey !== filesKey || draft?.text !== text || draft?.sessionId !== view.sessionId) {
    draft = {sessionId: view.sessionId, requestId: crypto.randomUUID(), text, files: filesSnapshot, filesKey, ...(selection && {selection}), uploadedAt: new Date().toISOString()};
  } else if (!lockedRequests.has(draft)) {
    draft.selection = selection;
  }
  const input = draft;
  lockedRequests.add(input);
  const recipient = agentId;
  const revision = navigation;

  // Instant optimistic UI: show the user's bubble & clear composer in <16ms without re-rendering all turns!
  const attachLines = (filesSnapshot ?? []).map(x => '📎 ' + (x.file?.name || '图片'));
  const pendingItem = {
    type: 'user',
    text: [...attachLines, text].filter(Boolean).join('\n'),
    pending: true,
    uploading: true,
  };
  pendingItem._node = renderItem(pendingItem);
  pending.set(input.requestId, pendingItem);

  $('message').value = '';
  setDraftImages([]);
  autoResizeComposer(true);
  flushDraftSave(recipient, '');
  syncModelPicker();
  syncComposerState();
  composerStatus(filesSnapshot.length ? `正在压缩并上传图片 (1/${filesSnapshot.length})…` : '正在发送…');

  if (activeTab === 'chat' && (!contextNav.selectedDate || contextNav.selectedDate === ctxDateKey(Date.now()))) {
    const list = $('thread-content');
    const thread = $('thread');
    if (list && list.firstElementChild?.classList.contains('empty')) list.replaceChildren();
    list?.append(pendingItem._node);
    if (thread) {
      thread.scrollTop = thread.scrollHeight;
      requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
    }
  }

  try {
    const {files, filesKey: _fk, ...message} = input;
    if (files?.length === 1) {
      message.image = await uploadImageBody(files[0].file);
      composerStatus('正在发送消息…');
    } else if (files?.length > 1) {
      message.images = [];
      for (let idx = 0; idx < files.length; idx++) {
        composerStatus(`正在压缩并上传图片 (${idx + 1}/${files.length})…`);
        const entry = files[idx];
        message.images.push({id: entry.id, ...(await uploadImageBody(entry.file))});
      }
      composerStatus('正在发送消息…');
    }
    if (revision !== navigation) return;
    const result = await api('dsh/message', message, recipient, undefined, {timeoutMs: files?.length ? 60000 : 30000});
    const parked = unsent.get(recipient);
    if (result.accepted && parked?.request === input) {
      if (parked.text.trim() === text) parked.text = '';
      if ((parked.files ?? []).map(x => x.id).join(',') === filesKey) parked.files = [];
      parked.request = undefined;
      if (!parked.text && !(parked.files?.length)) unsent.delete(recipient);
    }
    if ((revision === navigation || (agentId === recipient && draft === input)) && result.accepted && view?.sessionId === input.sessionId) {
      pendingItem.uploading = false;
      const t = pendingItem._node?.querySelector('time.time');
      if (t) t.textContent = '等待回复';
      if (view.turns.some(turn => turn.items.some(item => item.requestId === input.requestId))) {
        pending.delete(input.requestId);
        pendingItem._node?.remove();
      }
      if (input.selection) {
        view.selection = input.selection;
        modelPicker.clear(agentId + '/' + view.sessionId);
      }
      draft = undefined;
      composerStatus(defaultComposerHint());
      // Only trigger full HTTP /api/dsh refresh if SSE is not already open; otherwise SSE pushes the turn directly.
      if (!stream || stream.readyState !== EventSource.OPEN) void refresh(false);
    }
  } catch (error) {
    pending.delete(input.requestId);
    pendingItem._node?.remove();
    if (error.status >= 400 && error.status < 500) lockedRequests.delete(input);
    if (revision !== navigation) return;
    // Restore unsent draft so the user never loses text or attached photos on network failure
    if (!$('message').value.trim() && text) {
      $('message').value = text;
      autoResizeComposer(true);
      flushDraftSave(recipient, text);
    }
    if (!imageFiles.length && filesSnapshot.length) {
      setDraftImages(filesSnapshot);
    }
    composerStatus(error.message || '发送失败，请重试', true);
    if (error.status === 401) showLogin();
  } finally {
    if (sendingToken === token) {
      sending = false;
    }
    if (revision === navigation) {
      syncModelPicker();
      syncComposerState();
    }
  }
};

function handleComposerInput(clearStatus = false) {
  syncComposerState();
  if (draft && lockedRequests.has(draft)) syncModelPicker();
  autoResizeComposer(false);
  if (agentId) {
    const id = agentId;
    const val = $('message').value;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => flushDraftSave(id, val), 350);
  }
  if (clearStatus) composerStatus(defaultComposerHint());
}
$('message').oninput = () => handleComposerInput(true);
for (const evt of ['change', 'compositionend']) {
  $('message').addEventListener(evt, () => handleComposerInput(false));
}
$('message').addEventListener('focus', () => {
  syncComposerState();
  if (isTouch || mobileDrawerQuery.matches) {
    const thread = $('thread');
    if (thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 160) {
      setTimeout(() => { thread.scrollTop = thread.scrollHeight; }, 120);
    }
  }
});

// Keep optimistic bubbles & latest turns pinned cleanly above the mobile soft keyboard via visualViewport
if (window.visualViewport) {
  let vvRaf = 0;
  let lastVvHeight = window.visualViewport.height;
  const syncVisualViewport = () => {
    vvRaf = 0;
    const vv = window.visualViewport;
    if (!vv) return;
    const h = Math.max(240, Math.round(vv.height));
    document.documentElement.style.setProperty('--app-height', `${h}px`);
    const shrunk = h < lastVvHeight - 40;
    const expanded = h > lastVvHeight + 40;
    lastVvHeight = h;
    if (expanded) scheduleKeyboardStateSync(60);
    const active = document.activeElement;
    if (shrunk || active === $('message') || active === $('quick-drawer-input')) {
      const quickThread = $('quick-drawer-thread');
      if ($('quick-drawer') && !$('quick-drawer').hidden && quickThread) {
        quickThread.scrollTop = quickThread.scrollHeight;
      } else {
        const thread = $('thread');
        if (thread && activeTab === 'chat' && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 220) {
          thread.scrollTop = thread.scrollHeight;
        }
      }
    }
  };
  const onVvChange = () => {
    if (!vvRaf) vvRaf = requestAnimationFrame(syncVisualViewport);
  };
  window.visualViewport.addEventListener('resize', onVvChange, {passive: true});
  window.visualViewport.addEventListener('scroll', onVvChange, {passive: true});
}
$('message').onkeydown = event => {
  if (!isTouch && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
};
$('nav-chat').onclick = () => {
  if (isMobileViewport() && mobileView === 'chat' && activeTab === 'chat') {
    setNavOpen(!$('workspace').classList.contains('nav-open'));
    return;
  }
  if (isMobileViewport()) setMobileView('chat');
  selectTab('chat');
};
$('mobile-bottom-nav')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-mobile-view]');
  if (!btn) return;
  const targetView = btn.dataset.mobileView;
  if (targetView === 'chat' && activeTab !== 'chat') selectTab('chat');
  setMobileView(targetView);
});
let composerPointerActive = false;
let composerBlurTimer = 0;
function syncKeyboardOpenState() {
  clearTimeout(composerBlurTimer);
  composerBlurTimer = 0;
  const ws = $('workspace');
  if (!ws) return;
  if (!isMobileViewport()) {
    ws.classList.remove('keyboard-open');
    return;
  }
  const wrap = $('composer-wrap');
  const focusInsideComposer = Boolean(wrap && document.activeElement && wrap.contains(document.activeElement));
  const settingsOpen = Boolean(wrap?.classList.contains('mobile-settings-open'));
  const vvKeyboardOpen = Boolean(window.visualViewport && (window.innerHeight - window.visualViewport.height > 120));
  if (composerPointerActive || focusInsideComposer || settingsOpen || vvKeyboardOpen) {
    ws.classList.add('keyboard-open');
  } else {
    ws.classList.remove('keyboard-open');
  }
}
function scheduleKeyboardStateSync(delayMs = 200) {
  clearTimeout(composerBlurTimer);
  composerBlurTimer = setTimeout(syncKeyboardOpenState, delayMs);
}
$('composer-wrap')?.addEventListener('pointerdown', () => {
  if (!isMobileViewport()) return;
  composerPointerActive = true;
  clearTimeout(composerBlurTimer);
  $('workspace')?.classList.add('keyboard-open');
}, {passive: true});
$('composer-wrap')?.addEventListener('touchstart', () => {
  if (!isMobileViewport()) return;
  composerPointerActive = true;
  clearTimeout(composerBlurTimer);
  $('workspace')?.classList.add('keyboard-open');
}, {passive: true});
const releaseComposerPointer = () => {
  if (!composerPointerActive) return;
  composerPointerActive = false;
  scheduleKeyboardStateSync(220);
};
document.addEventListener('pointerup', releaseComposerPointer, {passive: true});
document.addEventListener('pointercancel', releaseComposerPointer, {passive: true});
document.addEventListener('touchend', releaseComposerPointer, {passive: true});
document.addEventListener('touchcancel', releaseComposerPointer, {passive: true});
$('message')?.addEventListener('focus', () => {
  if (isMobileViewport()) {
    clearTimeout(composerBlurTimer);
    $('workspace')?.classList.add('keyboard-open');
  }
});
$('message')?.addEventListener('blur', () => {
  if (composerPointerActive) return;
  scheduleKeyboardStateSync(200);
});
const actionMenus = [...document.querySelectorAll('details.action-menu, #image-picker')];
document.addEventListener('pointerdown', event => {
  for (const menu of actionMenus) if (menu.open && !menu.contains(event.target)) menu.open = false;
});
for (const menu of actionMenus) {
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
  });
  menu.addEventListener('click', event => {
    if (!event.target.closest('button')) return;
    menu.open = false;
    if (menu.contains(document.activeElement)) menu.querySelector('summary').focus({preventScroll: true});
  });
}

function applyFocusView() {
  const focused = prefersFocus && Boolean(selectedAgent) && !tabletInspectorQuery.matches;
  const ws = $('workspace');
  ws.classList.toggle('focus-view', focused);
  placeWorkspaceTools();
  $('exit-focus').hidden = !focused;
  $('focus-mode').hidden = focused;
  $('toggle-inspector').setAttribute('aria-expanded', String(!focused && !ws.classList.contains('inspector-closed')));
  refreshVisibleDevice();
}
function changeFocus(focused) {
  prefersFocus = focused;
  safeStoreSet(sessionStorage, 'sweet-focus', focused ? 'on' : 'off');
  applyFocusView();
  (focused ? $('exit-focus') : $('session-options').querySelector('summary')).focus({preventScroll: true});
}
$('focus-mode').onclick = () => { if (activeTab !== 'chat') selectTab('chat'); changeFocus(true); };
$('exit-focus').onclick = () => changeFocus(false);
$('nav-activity').onclick = () => selectTab('activity');
$('toggle-nav').onclick = () => setNavOpen(!$('workspace').classList.contains('nav-open'));
$('close-nav').onclick = () => setNavOpen(false);
$('close-inspector').onclick = () => toggleInspector(false);
$('toggle-inspector').onclick = () => toggleInspector($('workspace').classList.contains('inspector-closed'));
$('drawer-backdrop').onclick = () => {
  setNavOpen(false);
  if (tabletInspectorQuery.matches) toggleInspector(false);
};
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
  const menu = actionMenus.find(item => item.open);
  if (menu) { menu.open = false; menu.querySelector('summary').focus(); return; }
  if ($('workspace').classList.contains('focus-view')) { changeFocus(false); return; }
  if ($('workspace').classList.contains('nav-open')) setNavOpen(false);
  else if (tabletInspectorQuery.matches && !$('workspace').classList.contains('inspector-closed')) toggleInspector(false);
});
tabletInspectorQuery.addEventListener('change', event => {
  if (event.matches) toggleInspector(false);
  else syncBackdrop();
  applyFocusView();
});
mobileDrawerQuery.addEventListener('change', () => {
  placeWorkspaceTools();
  setMobileView(mobileView);
  syncBackdrop();
});
$('session-copy').onclick = async () => {
  if (!view) return;
  try {
    await navigator.clipboard.writeText(view.sessionId);
    composerStatus('已复制会话 ID');
  } catch { composerStatus('请选中标题下的会话 ID 后复制', true); }
};
if (tabletInspectorQuery.matches) toggleInspector(false);
else syncBackdrop();
applyFocusView();
composerStatus(defaultComposerHint());
$('boot-retry').onclick = () => {
  $('boot-retry').hidden = true;
  $('boot-status').textContent = '正在打开工作台…';
  void refresh(true);
};
function reportBootCrash(err) {
  if ($('boot-state') && !$('boot-state').hidden) {
    const msg = err?.message || String(err || '初始化失败');
    $('boot-status').textContent = '工作台加载异常：' + msg.slice(0, 80);
    $('boot-retry').hidden = false;
  }
}
window.addEventListener('error', event => reportBootCrash(event.error || event.message));
window.addEventListener('unhandledrejection', event => reportBootCrash(event.reason));

// Mobile & desktop resilience: instant reconnect on network return, iOS app resume, or manual status tap
$('connection')?.addEventListener('click', () => {
  if (!selectedAgent || selectedAgent.enabled === false) return;
  if ($('connection').dataset.state !== 'online') {
    retryAttempts = 0;
    setConnection('waiting');
    $('connection-label').textContent = '正在重连…';
    void refresh(false);
  }
});
window.addEventListener('offline', () => {
  clearTimeout(startupRetry);
  stream?.close();
  stream = null;
  if (!$('workspace').hidden && selectedAgent) {
    setConnection('offline');
    $('connection-label').textContent = '网络已断开';
    composerStatus('当前无网络，恢复后将自动重连', true);
  }
  syncComposerState();
});
window.addEventListener('online', () => {
  retryAttempts = 0;
  syncComposerState();
  if (!$('boot-state').hidden) {
    $('boot-retry').hidden = true;
    $('boot-status').textContent = '网络已恢复，正在连接…';
    void refresh(true);
    return;
  }
  if (!$('workspace').hidden && selectedAgent?.enabled !== false) {
    composerStatus('网络已恢复，正在同步…');
    void refresh(false);
  }
});
function resumeIfStale() {
  if (document.hidden || $('workspace').hidden || !selectedAgent || selectedAgent.enabled === false) return;
  syncComposerState();
  const hiddenFor = lastHiddenAt ? Date.now() - lastHiddenAt : 0;
  const staleLive = lastLiveEventAt ? Date.now() - lastLiveEventAt > 25_000 : true;
  if (!online || !stream || stream.readyState === EventSource.CLOSED || hiddenFor > 10_000 || staleLive) {
    retryAttempts = 0;
    void refresh(false);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) lastHiddenAt = Date.now();
  else resumeIfStale();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) resumeIfStale();
});
$('mobile-history-toggle')?.addEventListener('click', () => {
  mobileHistoryExpanded = !mobileHistoryExpanded;
  renderContextNav();
});
$('composer-more-toggle')?.addEventListener('click', event => {
  event.stopPropagation();
  const isOpen = $('composer-wrap')?.classList.contains('mobile-settings-open');
  setMobileComposerSettings(!isOpen);
});
document.addEventListener('pointerdown', event => {
  if ($('composer-wrap')?.classList.contains('mobile-settings-open')) {
    const insideSecondary = $('composer-secondary')?.contains(event.target);
    const insideToggle = $('composer-more-toggle')?.contains(event.target);
    const insidePop = $('permission-popover')?.contains(event.target) || $('slash-palette')?.contains(event.target);
    if (!insideSecondary && !insideToggle && !insidePop) setMobileComposerSettings(false);
  }
});

// Native mobile Back gesture / Android Back button closes drawers, dialogs, or activity tab instead of leaving the app
window.addEventListener('popstate', () => {
  mobileBackOverlayPushed = false;
  if (hasAnyMobileOverlay()) {
    closeTopMobileOverlay();
    if (hasAnyMobileOverlay()) noteMobileOverlayOpen();
  }
});

// Native mobile horizontal swipe navigation: Sidebar <-> Chat <-> Device Chart / Quick Drawer
(() => {
  let swipe = null;
  const hasHorizScrollAncestor = node => {
    let cur = node instanceof Element ? node : null;
    while (cur && cur !== document.body) {
      if (cur.matches('input, textarea, select, canvas, pre, table, .ctx-day-strip, .skills-tabs, .quick-chips, dialog[open]')) {
        return true;
      }
      if (cur.scrollWidth > cur.clientWidth + 8) {
        const ov = getComputedStyle(cur).overflowX;
        if (ov === 'auto' || ov === 'scroll') return true;
      }
      cur = cur.parentElement;
    }
    return false;
  };
  document.addEventListener('touchstart', event => {
    if (!tabletInspectorQuery.matches || event.touches.length !== 1 || $('workspace').hidden) {
      swipe = null;
      return;
    }
    const t = event.touches[0];
    if (hasHorizScrollAncestor(event.target)) { swipe = null; return; }
    swipe = {x: t.clientX, y: t.clientY, at: Date.now(), vw: window.innerWidth || 390};
  }, {passive: true});
  document.addEventListener('touchend', event => {
    if (!swipe || !event.changedTouches.length) return;
    const start = swipe;
    swipe = null;
    const dt = Date.now() - start.at;
    if (dt > 550) return;
    const t = event.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < 58 || Math.abs(dx) < Math.abs(dy) * 1.55) return;
    const ws = $('workspace');
    if (document.querySelector('dialog[open]')) return;
    if ($('quick-drawer') && !$('quick-drawer').hidden) {
      if (dx > 58) $('quick-drawer-close')?.click();
      return;
    }
    const navOpen = ws.classList.contains('nav-open') && mobileDrawerQuery.matches;
    const inspectorOpen = !mobileDrawerQuery.matches && !ws.classList.contains('workspace-home') && !ws.classList.contains('inspector-closed') && tabletInspectorQuery.matches;
    if (navOpen) {
      if (dx < -58) setNavOpen(false);
    } else if (inspectorOpen) {
      if (dx > 58) toggleInspector(false);
    } else if (!ws.classList.contains('workspace-home')) {
      if (mobileDrawerQuery.matches) {
        if (mobileView === 'chat') {
          if (dx > 64 && start.x < start.vw * 0.45) setNavOpen(true);
          else if (dx < -64 && start.x > start.vw * 0.45) setMobileView('monitor');
        } else if (mobileView === 'monitor') {
          if (dx > 64) setMobileView('chat');
          else if (dx < -64) setMobileView('stats');
        } else if (mobileView === 'stats') {
          if (dx > 64) setMobileView('monitor');
        }
      } else if (dx < -64 && start.x > start.vw * 0.35) {
        toggleInspector(true);
      }
    }
  }, {passive: true});
  document.addEventListener('touchcancel', () => { swipe = null; }, {passive: true});
})();

if ($('login')?.dataset?.initialAuth === 'guest') {
  // Server already detected unauthenticated first visit in HTML: show login immediately with zero 401 RTT!
  $('boot-state').hidden = true;
  $('workspace').hidden = true;
  $('login').hidden = false;
  setLoginMode(safeStoreGet(localStorage, 'sweet-login-mode') === 'key' ? 'key' : 'password', !isTouch);
  setConnection('waiting');
} else {
  void refresh(true);
}


function populateOwnerSelect(selectedId = '') {
  const select = $('workspace-owner');
  if (!select) return;
  const options = [el('option', null, '未分配（仅管理员可见）')];
  options[0].value = '';
  for (const user of managedUsers) {
    const label = (user.displayName && user.displayName !== user.username
      ? `${user.displayName} (@${user.username})` : `@${user.username}`) +
      (user.role === 'admin' ? ' · 管理员' : '') +
      (user.enabled === false ? ' · 已停用' : '');
    const opt = el('option', null, label);
    opt.value = user.id;
    options.push(opt);
  }
  select.replaceChildren(...options);
  select.value = selectedId || '';
}

function renderUsersList() {
  const list = $('users-list');
  if (!managedUsers.length) {
    list.replaceChildren(el('li', 'muted-note', '暂无测试用户，可在上方创建。'));
    return;
  }
  list.replaceChildren(...managedUsers.map(user => {
    const row = el('li', 'user-row' + (user.enabled === false ? ' disabled' : ''));
    const meta = el('div', 'user-meta');
    meta.append(
      el('strong', null, `${user.displayName || user.username} (@${user.username})`),
      el('small', null, [
        user.role === 'admin' ? '管理员' : '普通用户',
        user.enabled === false ? '已停用' : '正常',
        `关联 ${user.workspaceCount ?? 0} 个工作区`,
      ].join(' · '))
    );
    const actions = el('div', 'user-actions');
    const resetPwd = el('button', 'btn-chip', '改密码');
    resetPwd.type = 'button';
    resetPwd.onclick = async () => {
      const nextPwd = prompt(`为用户「${user.username}」设置新密码（至少 6 位）：`);
      if (nextPwd == null) return;
      if (nextPwd.length < 6) { $('users-error').textContent = '密码长度须至少 6 位'; return; }
      $('users-error').textContent = '';
      try {
        await api('users/' + encodeURIComponent(user.id) + '/update', {password: nextPwd});
        $('users-status').textContent = `已重置「${user.username}」的密码（旧登录态已失效）。`;
        await loadUsersDialog();
      } catch (error) { $('users-error').textContent = error.message; }
    };
    const toggleBtn = el('button', 'btn-chip', user.enabled === false ? '启用' : '停用');
    toggleBtn.type = 'button';
    toggleBtn.onclick = async () => {
      $('users-error').textContent = '';
      try {
        await api('users/' + encodeURIComponent(user.id) + '/update', {enabled: user.enabled === false});
        $('users-status').textContent = `已${user.enabled === false ? '启用' : '停用'}用户「${user.username}」。`;
        await loadUsersDialog();
      } catch (error) { $('users-error').textContent = error.message; }
    };
    const delBtn = el('button', 'btn-chip danger', '删除');
    delBtn.type = 'button';
    delBtn.disabled = (user.workspaceCount ?? 0) > 0;
    delBtn.title = delBtn.disabled ? '请先转移或清空该用户归属的工作区' : '删除该用户';
    delBtn.onclick = async () => {
      if (!confirm(`确定删除用户「${user.username}」？`)) return;
      $('users-error').textContent = '';
      try {
        await api('users/' + encodeURIComponent(user.id) + '/delete', {});
        $('users-status').textContent = `已删除用户「${user.username}」。`;
        await loadUsersDialog();
      } catch (error) { $('users-error').textContent = error.message; }
    };
    actions.append(resetPwd, toggleBtn, delBtn);
    row.append(meta, actions);
    return row;
  }));
}

async function loadUsersDialog() {
  $('users-error').textContent = '';
  try {
    const res = await api('users');
    managedUsers = res.users ?? [];
    renderUsersList();
  } catch (error) {
    $('users-error').textContent = error.message;
  }
}

$('open-users').onclick = async () => {
  if (!isAdminUser()) return;
  $('users-status').textContent = '';
  $('users-error').textContent = '';
  $('create-user-form').reset();
  if (!$('users-dialog').open) $('users-dialog').showModal();
  await loadUsersDialog();
};
$('close-users').onclick = () => $('users-dialog').close();
$('create-user-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = $('create-user-submit');
  submit.disabled = true;
  $('users-error').textContent = '';
  $('users-status').textContent = '';
  try {
    const fields = new FormData(form);
    const {user} = await api('users', {
      username: String(fields.get('username') ?? '').trim(),
      displayName: String(fields.get('displayName') ?? '').trim(),
      password: String(fields.get('password') ?? ''),
      role: String(fields.get('role') ?? 'user'),
    });
    form.reset();
    $('users-status').textContent = `已创建用户「${user.username}」，现在可在工作区设置中将其设为归属用户。`;
    await loadUsersDialog();
  } catch (error) {
    $('users-error').textContent = error.message;
  } finally {
    submit.disabled = false;
  }
};


function attachImages(fileList) {
  const incoming = Array.from(fileList ?? []).filter(Boolean);
  if (!incoming.length) return;
  const next = imageFiles.slice();
  let skipped = 0;
  for (const file of incoming) {
    const looksLikeImage = !file.type || file.type.startsWith('image/');
    if (!looksLikeImage || file.size > 25 * 1024 * 1024) {
      composerStatus('请选择 25 MB 以内的图片文件', true);
      return;
    }
    if (next.length >= MAX_DRAFT_IMAGES) { skipped++; continue; }
    next.push({id: crypto.randomUUID(), file});
  }
  setDraftImages(next);
  if (skipped > 0) composerStatus(`单条消息最多附加 ${MAX_DRAFT_IMAGES} 张图片，已保留前 ${MAX_DRAFT_IMAGES} 张`, true);
  else composerStatus(defaultComposerHint());
  $('image-picker').open = false;
  syncComposerState();
}
for (const [button, input] of [['pick-image', 'image-file'], ['take-image', 'camera-file']]) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = () => {
    attachImages($(input).files);
    $(input).value = '';
  };
}
$('message').addEventListener('paste', event => {
  const items = Array.from(event.clipboardData?.items ?? []).filter(it => it.kind === 'file' && it.type.startsWith('image/'));
  if (!items.length) return;
  if (!event.clipboardData.types.includes('text/plain')) event.preventDefault();
  attachImages(items.map(it => it.getAsFile()));
});

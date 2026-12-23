const $ = id => document.getElementById(id);
const form = $('config-view');
const field = name => form.elements.namedItem(name);
const icon = name => '<svg aria-hidden="true"><use href="#' + name + '"/></svg>';
const dateFormat = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const time = value => value ? dateFormat.format(value) : '—';
const runLabels = {running: '运行中', completed: '已完成', failed: '未完成', interrupted: '已中断'};
const processLabels = {active: '运行中', activating: '启动中', deactivating: '暂停中', failed: '异常退出', inactive: '已暂停', reloading: '更新中'};
const modes = {none: '不连接 AAPS', read: 'AAPS 只读', write: '隔离仿真写入'};
const running = system => ['active', 'activating', 'deactivating', 'reloading'].includes(system.state);
const editable = system => !running(system) && !system.enabled;
let list = [], item = null, creating = false, tab = 'runs', authenticated = false, working = false, generation = 0;
let pendingNavigation = false;
let liveStream, liveState = 'waiting', listVersion = 0, detailsVersion = 0;
let writeBindings = null;

function showLive(state) {
  liveState = state;
  $('live-status').dataset.state = state;
  $('live-status').textContent = {waiting: '连接中', live: '实时', delayed: '重连中'}[state];
}

function openLive() {
  if (liveStream || typeof EventSource !== 'function') return;
  const stream = new EventSource('./api/agents/live');
  liveStream = stream;
  const delayed = () => { if (liveStream === stream) showLive('delayed'); };
  stream.onopen = () => { if (liveStream === stream) showLive('waiting'); };
  stream.onerror = delayed;
  stream.addEventListener('delayed', delayed);
  stream.addEventListener('signed-out', () => { if (liveStream === stream) loggedIn(false); });
  stream.addEventListener('agents', event => {
    if (liveStream !== stream || !authenticated) return;
    try {
      const data = JSON.parse(event.data);
      if (!Array.isArray(data.agents)) throw Error('Invalid state update');
      showLive('live');
      if (!working) { listVersion++; void applyLiveList(data.agents); }
    } catch { delayed(); }
  });
}

function notice(message, error = false) {
  $('notice').hidden = !message;
  $('notice').classList.toggle('error', error);
  $('notice').textContent = message;
}
function loggedIn(value) {
  authenticated = value;
  $('login').hidden = value;
  $('workspace').hidden = !value;
  $('logout').hidden = !value;
  $('live-status').hidden = !value;
  if (value) openLive();
  if (!value) {
    generation++;
    pendingNavigation = false;
    liveStream?.close(); liveStream = undefined; showLive('waiting');
    item = null;
    list = [];
    creating = false;
    form.reset();
    $('runs-view').replaceChildren();
    $('title').textContent = '';
    $('agents').replaceChildren();
    $('rename-dialog').close();
  }
}
async function api(route, method = 'GET', value) {
  const response = await fetch('./api/' + route, {method,
    ...(method === 'GET' ? {} : {headers: {'Content-Type': 'application/json', 'X-Sweet-Console': '1'}, body: JSON.stringify(value ?? {})})});
  const data = await response.json();
  if (response.status === 401 && route !== 'login') loggedIn(false);
  if (!response.ok) throw Error(data.error ?? '请求未完成');
  return data;
}
const put = (name, value) => { field(name).value = value ?? ''; };
const number = name => field(name).value === '' ? null : Number(field(name).value);
const read = name => field(name).value.trim();
const keyField = (name, exists) => {
  put(name, '');
  field(name).type = 'password';
  field(name).placeholder = exists ? '已保存；留空保留' : '尚未填写';
};
function reveal(group, visible) {
  const model = group === 'model';
  const input = field(model ? 'modelKey' : 'relayKey');
  input.type = visible ? 'text' : 'password';
  const label = (visible ? '隐藏' : '显示') + (model ? '模型 API Key' : 'AAPS AI Key');
  const button = $('show-' + group + '-key');
  button.title = label; button.setAttribute('aria-label', label);
  button.innerHTML = icon(visible ? 'eye-off' : 'eye');
}
function settingResult(group, message, error = false) {
  const result = $(group + '-result');
  result.hidden = !message;
  result.classList.toggle('error', error);
  result.textContent = message;
}
function setModelOptions(models, selected = '') {
  const select = field('modelName');
  const placeholder = new Option(models.length ? '请选择模型' : '请先获取可用模型', '');
  placeholder.disabled = true;
  select.replaceChildren(placeholder, ...models.map(model => new Option(model, model)));
  select.value = models.includes(selected) ? selected : '';
  $('save-model').disabled = !select.value;
}
function fillModel(model) {
  put('modelUrl', model?.baseUrl);
  setModelOptions(model?.model ? [model.model] : [], model?.model);
  put('contextWindow', model?.contextWindow ?? 32768); put('maxTokens', model?.maxTokens ?? 8192);
  keyField('modelKey', model?.hasKey); reveal('model', false);
  settingResult('model', '');
}
function fillRelay(relay) {
  put('relayUrl', relay?.baseUrl); put('deviceId', relay?.deviceId);
  keyField('relayKey', relay?.hasKey); reveal('relay', false);
  settingResult('relay', '');
}

function drawList() {
  $('agent-count').textContent = list.length + ' 个进程';
  $('agents').replaceChildren(...list.map(agent => {
    const button = document.createElement('button');
    button.className = 'agent';
    button.setAttribute('aria-current', String(item?.id === agent.id && !creating));
    button.innerHTML = '<span class="dot"></span><span><strong></strong><small></small></span>' + icon('chevron');
    button.querySelector('.dot').classList.add(agent.system.state);
    button.querySelector('strong').textContent = agent.name;
    button.querySelector('small').textContent = (processLabels[agent.system.state] ?? '未知') + ' · ' + agent.intervalMinutes + ' 分钟';
    button.onclick = () => { if (!working) void openAgent(agent.id); };
    return button;
  }));
}
function profileRow(row = {}) {
  const tr = document.createElement('tr');
  const columns = [['time', '开始时间'], ['basal', '基础率'], ['sens', 'ISF'], ['ratio', '碳水比'], ['low', '目标下限'], ['high', '目标上限']];
  for (const [key, label] of columns) {
    const cell = tr.insertCell();
    const input = document.createElement('input');
    input.dataset.field = key;
    input.setAttribute('aria-label', label);
    input.type = key === 'time' ? 'time' : 'number';
    input.step = 'any';
    input.value = row[key] ?? '';
    cell.append(input);
  }
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'icon'; button.title = '移除此时间段';
  button.setAttribute('aria-label', '移除此时间段');
  button.innerHTML = icon('trash');
  button.onclick = () => tr.remove();
  tr.insertCell().append(button);
  return tr;
}
function renderMode() {
  $('profile-fields').hidden = read('profileMode') !== 'manual';
  $('clear-ns').hidden = creating || !item?.config.nightscout.hasToken;
  field('nsKey').disabled = field('clearNsKey').checked;
}
function fill(config) {
  form.reset();
  $('write-bindings-panel').hidden = true;
  $('show-write-bindings').setAttribute('aria-expanded', 'false');
  put('name', '');
  put('intervalMinutes', config?.intervalMinutes ?? 60);
  put('objective', config?.objective);
  fillModel(config?.model);
  put('nsUrl', config?.nightscout.url);
  put('nsAuth', config?.nightscout.authType ?? 'api_secret');
  keyField('nsKey', config?.nightscout.hasToken);
  fillRelay(config?.relay);
  put('age', config?.patient.ageYears);
  put('sex', config?.patient.sex);
  put('height', config?.patient.heightCm);
  put('weight', config?.patient.weightKg);
  put('unit', config?.glucose.unit ?? 'mg/dL');
  put('min', config?.glucose.min);
  put('max', config?.glucose.max);
  const profile = config?.profile;
  put('profileMode', profile ? 'manual' : 'ns');
  put('profileName', profile?.name);
  put('timezone', profile?.timezone ?? 'Asia/Shanghai');
  put('profileUnit', profile?.units ?? 'mg/dL');
  put('dia', profile?.dia);
  $('profile-schedule').replaceChildren(...(profile?.rows ?? [{time: '00:00'}]).map(profileRow));
  renderMode();
}
const modelDraft = () => ({baseUrl: read('modelUrl'), model: read('modelName'),
  contextWindow: number('contextWindow'), maxTokens: number('maxTokens'), apiKey: read('modelKey')});
const relayDraft = () => ({baseUrl: read('relayUrl'), deviceId: read('deviceId'), aiKey: read('relayKey')});
const hasRelayDraft = r => Object.values(r).some(Boolean);
function draftBinding() {
  const r = relayDraft();
  try {
    const url = new URL(r.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        /(?:\/docs|\/api\/v\d+(?:\/.*)?)$/.test(url.pathname.replace(/\/+$/, '')) ||
        !/^[a-zA-Z0-9_-]+$/.test(r.deviceId)) return null;
    return {baseUrl: url.href.replace(/\/+$/, ''), deviceId: r.deviceId};
  } catch { return null; }
}
function showBindingMatch() {
  const draft = draftBinding();
  const approved = draft && writeBindings?.some(row => row.baseUrl === draft.baseUrl && row.deviceId === draft.deviceId);
  $('copy-write-approval').disabled = !draft || !writeBindings || approved;
  $('write-binding-match').textContent = !draft ? '先填写中转站根地址和设备 ID。' :
    !writeBindings ? '正在读取白名单。' : approved ? '当前填写的组合已在白名单内。' : '当前填写的组合未登记，只能读取。';
}
async function loadWriteBindings() {
  const list = $('write-bindings-list'), result = $('write-binding-result');
  writeBindings = null;
  showBindingMatch();
  result.textContent = '';
  try {
    writeBindings = (await api('write-bindings')).bindings;
    list.replaceChildren(...writeBindings.map(row => {
      const li = document.createElement('li');
      li.textContent = row.baseUrl + ' · ' + row.deviceId;
      return li;
    }));
    if (!writeBindings.length) {
      const li = document.createElement('li'); li.textContent = '没有已登记的目标'; list.append(li);
    }
  } catch (error) {list.replaceChildren(); result.textContent = error.message;}
  showBindingMatch();
}
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function unsavedConnection() {
  if (creating || !item) return '';
  const {model: original, relay: saved} = item.config;
  const model = modelDraft(), relay = relayDraft();
  if (model.apiKey || ['baseUrl', 'model', 'contextWindow', 'maxTokens'].some(key => model[key] !== original[key])) return '模型';
  if (relay.aiKey || relay.baseUrl !== (saved.baseUrl ?? '') || relay.deviceId !== (saved.deviceId ?? '')) return '中转站';
  return '';
}
function currentConfig() {
  const rows = [...$('profile-schedule').rows].map(row => Object.fromEntries([...row.querySelectorAll('input')].map(el =>
    [el.dataset.field, el.type === 'time' ? el.value : el.value === '' ? null : Number(el.value)])));
  return {
    objective: read('objective'), intervalMinutes: number('intervalMinutes'),
    model: modelDraft(),
    nightscout: {url: read('nsUrl'), authType: read('nsAuth'), apiToken: read('nsKey'), clearToken: field('clearNsKey').checked},
    relay: hasRelayDraft(relayDraft()) ? relayDraft() : {mode: 'none'},
    patient: {ageYears: number('age'), sex: read('sex'), heightCm: number('height'), weightKg: number('weight')},
    glucose: {unit: read('unit'), min: number('min'), max: number('max')},
    profile: read('profileMode') === 'manual' ? {name: read('profileName'), timezone: read('timezone'),
      units: read('profileUnit'), dia: number('dia'), rows} : null,
  };
}
function drawRuns() {
  const view = $('runs-view');
  const opened = new Set([...view.querySelectorAll('details[open]')].map(el => el.dataset.id));
  if (!item?.runs.length) {
    view.innerHTML = '<div class="empty"><p>暂无运行记录。</p></div>';
    return;
  }
  const ul = document.createElement('ul');
  ul.className = 'run-list';
  for (const run of item.runs) {
    const details = document.createElement('details');
    details.dataset.id = run.id;
    details.open = opened.has(run.id);
    const summary = document.createElement('summary');
    const reason = run.reason === 'extra' ? '额外复查' : '例行检查';
    summary.textContent = time(run.startedAt) + ' · ' + reason + ' · ' + (runLabels[run.status] ?? '未知') +
      (run.finishedAt && run.startedAt ? ' · ' + Math.round((run.finishedAt - run.startedAt) / 1000) + ' 秒' : '');
    const body = document.createElement('div');
    body.className = 'run-body';
    for (const action of run.actions) {
      const code = document.createElement('code');
      code.textContent = [action.tool, action.status, action.operationId].filter(Boolean).join(' · ');
      body.append(code);
    }
    if (run.error) {
      const error = document.createElement('p');
      error.textContent = ['失败原因', run.error.stage, run.error.kind, run.error.message].filter(Boolean).join(' · ');
      body.append(error);
    }
    body.append(document.createTextNode(run.text || (run.stage ? '阶段：' + run.stage : '暂无结果')));
    details.append(summary, body);
    const li = document.createElement('li');
    li.append(details);
    ul.append(li);
  }
  view.replaceChildren(ul);
}
function drawDetail() {
  $('detail').hidden = !item && !creating;
  $('empty').hidden = Boolean(item || creating);
  if (!item && !creating) return;
  $('title').textContent = creating ? '新建 Agent' : item.name;
  $('process-label').textContent = creating ? '配置草稿' : modes[item.relayMode] + ' · ' + item.modelName;
  $('rename').hidden = creating;
  $('summary').hidden = creating;
  $('control').hidden = creating;
  $('tab-runs').hidden = creating;
  $('create-name').hidden = !creating;
  $('configuration').disabled = working;
  const locked = !creating && !editable(item.system);
  $('live-config-note').hidden = !locked;
  for (const input of form.querySelectorAll('.form-section:not([data-live-edit]) :is(input,textarea,select,button)')) input.disabled = locked;
  field('nsKey').disabled = locked || field('clearNsKey').checked;
  $('save-config').disabled = locked;
  const configured = creating ? null : item.config;
  $('model-saved').textContent = configured?.model.hasKey ? '已配置 · ' + configured.model.model : '尚未配置模型';
  const relayMode = configured?.relay.mode;
  $('relay-saved').textContent = relayMode && relayMode !== 'none' ? '已配置 · ' + modes[relayMode] : '尚未配置后台目标中转站';
  $('save-model').textContent = locked || creating ? '测试模型连接' : '保存并测试模型';
  $('save-relay').textContent = locked || creating ? '测试中转站连接' : '保存并测试中转站';
  $('clear-model').hidden = !configured?.model.hasKey || locked;
  $('clear-relay').hidden = !relayMode || relayMode === 'none' || locked;
  $('save-config').textContent = creating ? '创建 Agent' : '保存配置';
  $('tab-runs').setAttribute('aria-current', String(tab === 'runs'));
  $('tab-config').setAttribute('aria-current', String(tab === 'config'));
  $('runs-view').hidden = tab !== 'runs';
  form.hidden = tab !== 'config';
  if (!creating) {
    const isOn = running(item.system) || item.system.enabled;
    $('status').textContent = processLabels[item.system.state] ?? '未知';
    $('interval').textContent = item.intervalMinutes + ' 分钟';
    $('next').textContent = time(item.nextPeriodicAt);
    $('extra').textContent = time(item.extraWake?.at);
    $('extra').title = item.extraWake?.reason ?? '';
    $('control').innerHTML = isOn ? icon('pause') + '暂停 Agent' : icon('play') + '启动 Agent';
    $('control').classList.toggle('primary', !isOn);
    $('control').disabled = working;
    if (tab === 'runs') drawRuns();
  }
}
async function openAgent(id) {
  const ticket = ++generation;
  pendingNavigation = true;
  try {
    const data = await api('agents/' + id);
    if (ticket !== generation || !authenticated) return;
    item = data; creating = false; tab = 'runs';
    fill(item.config); drawList(); drawDetail(); notice('');
  } catch (error) { if (authenticated) notice(error.message, true); }
  finally { if (ticket === generation) pendingNavigation = false; }
}
async function applyLiveList(agents) {
  const previous = list.find(row => row.id === item?.id);
  list = agents;
  drawList();
  if (pendingNavigation || creating) return;
  if (!item && agents.length) return openAgent(agents[0].id);
  const selected = agents.find(row => row.id === item?.id);
  if (!selected || JSON.stringify(previous) === JSON.stringify(selected)) return;
  item = {...item, ...selected};
  drawDetail();
  const ticket = generation, detail = ++detailsVersion;
  try {
    const fresh = await api('agents/' + selected.id);
    if (ticket !== generation || detail !== detailsVersion || working || creating) return;
    item = fresh;
    drawDetail();
  } catch (error) { if (authenticated && ticket === generation) notice(error.message, true); }
}
async function refresh(initial = false) {
  if (working || pendingNavigation || (!initial && !authenticated)) return;
  const ticket = generation, revision = listVersion;
  try {
    const data = await api('agents');
    if (generation !== ticket || listVersion !== revision || working) return;
    list = data.agents;
    if (initial) loggedIn(true);
    if (!creating && !item && list.length) return openAgent(list[0].id);
    if (item && !creating) {
      const detail = ++detailsVersion;
      const fresh = await api('agents/' + item.id);
      if (generation !== ticket || detailsVersion !== detail || working || creating) return;
      item = fresh;
    }
    drawList(); drawDetail();
  } catch (error) {
    if (authenticated) notice(error.message, true);
  }
}
async function transact(action) {
  if (working) return;
  working = true; drawDetail(); notice('');
  try { await action(); }
  catch (error) { if (authenticated) notice(error.message, true); }
  finally { working = false; if (authenticated) {drawDetail(); void refresh();} }
}

$('new-agent').onclick = () => {
  if (working) return;
  generation++; pendingNavigation = false; creating = true; tab = 'config';
  fill(); drawList(); drawDetail(); notice('');
  field('name').focus();
};
$('cancel-config').onclick = () => {
  creating = false; tab = 'runs'; fill(item?.config);
  drawList(); drawDetail(); notice('');
};
$('tab-config').onclick = () => {
  if (tab !== 'config') {
    tab = 'config'; fill(item.config); drawDetail();
    notice(editable(item.system) ? '' : 'Agent 正在运行；暂停后可编辑。');
  }
};
$('tab-runs').onclick = () => { tab = 'runs'; drawDetail(); notice(''); };
$('add-row').onclick = () => $('profile-schedule').append(profileRow());
field('profileMode').onchange = field('clearNsKey').onchange = renderMode;
$('show-model-key').onclick = () => reveal('model', field('modelKey').type === 'password');
$('show-relay-key').onclick = () => reveal('relay', field('relayKey').type === 'password');
$('show-write-bindings').onclick = () => {
  const opening = $('write-bindings-panel').hidden;
  $('write-bindings-panel').hidden = !opening;
  $('show-write-bindings').setAttribute('aria-expanded', String(opening));
  if (opening) void loadWriteBindings();
};
$('refresh-write-bindings').onclick = () => void loadWriteBindings();
for (const name of ['relayUrl', 'deviceId']) field(name).addEventListener('input', showBindingMatch);
$('copy-write-approval').onclick = async () => {
  const entry = draftBinding();
  if (!entry || $('copy-write-approval').disabled) return;
  const remote = 'cd "$HOME/apps/sweet-goal-service/harness" && "$HOME/.local/bin/node" src/goal-relay-allowlist.mjs approve ' +
    shellQuote(entry.baseUrl) + ' ' + shellQuote(entry.deviceId) + ' --verified-record-only';
  const command = 'ssh rtx38 ' + shellQuote(remote);
  try {
    await navigator.clipboard.writeText(command);
    $('write-binding-result').textContent = '命令已复制。执行后点刷新，再保存并测试中转站。';
  } catch { $('write-binding-result').textContent = command; }
};
for (const name of ['modelUrl', 'modelKey']) field(name).addEventListener('input', () => {
  setModelOptions([]);
  settingResult('model', '');
});
field('modelName').onchange = () => { $('save-model').disabled = !read('modelName'); };

async function connectionTask(group, action) {
  if (working) return;
  working = true; drawDetail(); settingResult(group, '正在连接…');
  try {await action();}
  catch (error) { if (authenticated) settingResult(group, error.message, true); }
  finally {working = false; if (authenticated) {drawDetail(); void refresh();}}
}
function validateConnection(group, list = false) {
  const draft = group === 'model' ? modelDraft() : relayDraft();
  const save = !creating && editable(item.system) && !list;
  const route = creating ? group + '/' + (list ? 'list' : 'test') :
    'agents/' + item.id + '/' + group + (save ? '' : list ? '-list' : '-test');
  void connectionTask(group, async () => {
    if (list) {
      const reply = await api(route, 'POST', draft);
      if (!authenticated) return;
      setModelOptions(reply.models, draft.model);
      settingResult(group, '读取到 ' + reply.models.length + ' 个模型，请从下拉列表选择。');
      return;
    }
    const reply = await api(route, save ? 'PUT' : 'POST', draft);
    const conn = reply.connection;
    if (save) {
      const modelOptions = group === 'model' ? [...field('modelName').options].map(option => option.value).filter(Boolean) : [];
      item = reply;
      if (group === 'model') {
        fillModel(item.config.model);
        setModelOptions(modelOptions, item.config.model.model);
      } else fillRelay(item.config.relay);
    }
    const label = group === 'relay' && conn?.online === false ? '中转站可访问；设备当前离线。' : '连接测试通过。';
    settingResult(group, label + (save ? '已保存。' : creating ? '创建 Agent 时保存。' : '草稿未保存，请先暂停 Agent。'));
  });
}
$('list-models').onclick = () => validateConnection('model', true);
$('save-model').onclick = () => validateConnection('model');
$('save-relay').onclick = () => validateConnection('relay');
function clearConnection(group) {
  if (creating || !item || !editable(item.system)) return;
  if (!window.confirm(group === 'model' ? '清除模型配置后，重新启动前需要填写模型 Key。继续？' : '确认清除这个 Agent 的中转站配置？')) return;
  void connectionTask(group, async () => {
    item = await api('agents/' + item.id + '/' + group, 'DELETE');
    if (group === 'model') fillModel(item.config.model); else fillRelay(item.config.relay);
    settingResult(group, '配置已清除。');
  });
}
$('clear-model').onclick = () => clearConnection('model');
$('clear-relay').onclick = () => clearConnection('relay');
$('refresh').onclick = () => { void refresh(); };
$('control').onclick = () => { void transact(async () => {
  const stop = running(item.system) || item.system.enabled;
  if (!stop && tab === 'config' && unsavedConnection()) {
    notice('请先保存' + unsavedConnection() + '草稿，再启动 Agent。', true);
    return;
  }
  item = await api('agents/' + item.id + '/' + (stop ? 'stop' : 'start'), 'POST');
  notice(stop ? 'Agent 已暂停，并取消开机启动。' : 'Agent 已启动。');
}); };
form.onsubmit = event => {
  event.preventDefault();
  if (!creating && !editable(item.system)) return;
  if (unsavedConnection()) {
    notice('请使用本区的「保存并测试」保存' + unsavedConnection() + '配置。', true);
    return;
  }
  const config = currentConfig();
  const name = read('name');
  void transact(async () => {
    item = creating ? await api('agents', 'POST', {name, config}) : await api('agents/' + item.id + '/config', 'PUT', config);
    notice(creating ? 'Agent 已创建，尚未启动。' : '配置已保存；重新启动后使用新配置。');
    creating = false;
    fill(item.config); drawList();
  });
};
$('rename').onclick = () => {
  if (working || creating || !item) return;
  $('rename-form').elements.namedItem('name').value = item.name;
  $('rename-error').textContent = '';
  $('rename-dialog').showModal();
};
$('cancel-name').onclick = () => $('rename-dialog').close();
$('rename-form').onsubmit = async event => {
  event.preventDefault();
  if (working) return;
  working = true;
  try {
    item = await api('agents/' + item.id + '/name', 'PUT', {name: event.target.elements.namedItem('name').value});
    $('rename-dialog').close(); drawDetail(); notice('名称已更新。');
  } catch (error) { $('rename-error').textContent = error.message; }
  finally { working = false; if (authenticated) {drawDetail(); void refresh();} }
};
$('login-form').onsubmit = async event => {
  event.preventDefault();
  const submit = event.target.querySelector('button');
  submit.disabled = true;
  try {await api('login', 'POST', {key: event.target.elements.namedItem('key').value}); event.target.reset(); await refresh(true);}
  catch (error) {$('login-error').textContent = error.message;}
  finally {submit.disabled = false;}
};
$('logout').onclick = async () => {
  try { await api('logout', 'POST'); }
  catch (error) { if (authenticated) {notice(error.message, true); return;} }
  loggedIn(false);
};
void refresh(true);
setInterval(() => { if (liveState !== 'live' && !document.hidden) void refresh(); }, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });

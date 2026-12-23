import {createModelPicker} from './model-picker.js?v=2';
import {renderMarkdown} from './message-markdown.js?v=1';
import {alignChildren} from './session-timeline.js?v=6';

const listRoute = 'developer/sessions';
const storageKey = 'sweet-developer-drafts';
const lastSessionKey = 'sweet-developer-session';
const lastAgentKey = 'sweet-developer-agent';
const newDraft = {id: 'new', title: '新会话'};
const defaultAgents = [
  {id: 'codex', name: 'Codex', installed: true, available: true, signedIn: true, supportsFork: true, supportsSteer: true, supportsApproval: true, statusText: '已连接'},
];
const queueLabels = {queued: '等待发送', sending: '正在发送', delivered: '已送达', uncertain: '等待确认', failed: '发送失败'};
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const statuses = {active: '正在运行', awaitingApproval: '等待确认', awaitingInput: '等待输入', error: '运行出错'};
const node = (tag, cls, text) => {
  const result = document.createElement(tag);
  if (cls) result.className = cls;
  if (text != null) result.textContent = text;
  return result;
};
const withParams = (url, params) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== '') q.set(k, v);
  }
  const s = q.toString();
  return s ? url + '?' + s : url;
};
const sessionRoute = id => listRoute + '/' + encodeURIComponent(id);
function messageTitle(row) {
  const name = row.title?.trim();
  return (row.forkedFromId ? '分支 · ' : '') + (name && name !== row.id ? name : '未命名会话');
}
const activeLabel = row => row.status === 'awaitingApproval' ? '待确认' :
  row.status === 'awaitingInput' ? '待输入' : row.status === 'active' || row.busy ? '运行中' : '';
const button = (label, cls, onClick) => {
  const b = node('button', cls, label);
  b.type = 'button';
  b.onclick = onClick;
  return b;
};

function messageBody(item) {
  const body = node('div', 'developer-message-body');
  if (item.role === 'assistant' || item.role === 'user') {
    body.classList.add('message-markdown');
    body.append(renderMarkdown(item.text));
  } else body.append(node('p', '', item.text));
  return body;
}

export function mountDeveloperSessions({api, onSignedOut}) {
  const get = id => document.getElementById('developer-' + id);
  const dialog = get('dialog'), list = get('list'), input = get('input');
  const messages = get('messages'), scroll = get('scroll');
  const picker = createModelPicker(get('model-settings'));
  const agentTabsEl = get('agent-tabs');
  const agentHintEl = get('agent-hint');
  let agentList = [...defaultAgents];
  let currentAgent = 'codex';
  try {
    const savedAgent = sessionStorage.getItem(lastAgentKey);
    if (savedAgent) currentAgent = savedAgent;
  } catch {}
  const agentMeta = (id = currentAgent) => agentList.find(a => a.id === id) || {
    id, name: id === 'agy' ? 'Antigravity (agy)' : id === 'claude' ? 'Claude Code' : 'Codex',
    available: true, signedIn: true, supportsFork: id === 'codex', supportsSteer: id === 'codex', supportsApproval: id === 'codex',
  };
  const agentParam = () => currentAgent === 'codex' ? undefined : currentAgent;
  const draftKey = id => currentAgent + ':' + id;
  let modelCatalog;
  function renderAgentTabs() {
    if (!agentTabsEl) return;
    agentTabsEl.replaceChildren(...agentList.map(agent => {
      const btn = node('button', 'developer-agent-tab');
      btn.type = 'button';
      btn.role = 'tab';
      btn.dataset.agent = agent.id;
      btn.setAttribute('aria-selected', String(agent.id === currentAgent));
      btn.title = agent.statusText ? `${agent.name} · ${agent.statusText}` : agent.name;
      const dot = node('span', 'developer-agent-dot');
      dot.dataset.state = agent.available && agent.signedIn ? 'ready' : agent.installed ? 'auth' : 'off';
      btn.append(dot, node('span', '', agent.name));
      btn.onclick = () => switchAgent(agent.id);
      return btn;
    }));
    if (agentHintEl) {
      const meta = agentMeta();
      const hint = !meta.signedIn ? (meta.hint || `${meta.name}：${meta.statusText || '暂不可用'}`) : '';
      agentHintEl.textContent = hint;
      agentHintEl.hidden = !hint;
    }
  }
  async function loadAgents() {
    try {
      const data = await api(listRoute + '/agents');
      if (Array.isArray(data?.agents) && data.agents.length) {
        agentList = data.agents;
        if (!agentList.some(a => a.id === currentAgent)) currentAgent = data.defaultAgent || agentList[0].id;
      }
    } catch (error) { if (expired(error)) return; }
    renderAgentTabs();
  }
  async function loadModels() {
    modelCatalog = undefined;
    try { modelCatalog = await api(withParams(listRoute + '/models', {agent: agentParam()})); }
    catch (error) { if (expired(error)) return; }
    syncComposer();
  }
  function switchAgent(nextId) {
    if (!nextId || nextId === currentAgent) return;
    currentAgent = nextId;
    try { sessionStorage.setItem(lastAgentKey, currentAgent); } catch {}
    stopEvents();
    selected = null;
    catalog.clear();
    listCursor = null;
    listRevision++;
    picker.reset();
    get('input-panel').hidden = true;
    get('fork').hidden = true;
    messages.replaceChildren();
    get('title').textContent = '选择一个会话';
    note('turn-state');
    note('history-status');
    note('feedback');
    renderAgentTabs();
    void loadModels();
    void loadList();
  }
  let selected = null;
  let catalog = new Map(), listCursor = null, listRevision = 0, poll;
  const mobile = matchMedia('(max-width: 700px)');
  let mobileLibrary = false;
  let listRetry, retryDelay = 2000;
  let lastSessionId;
  try { lastSessionId = sessionStorage.getItem(lastSessionKey); } catch {}
  const viewingChat = () => !mobile.matches || !mobileLibrary;
  let drafts;
  try { drafts = new Map(JSON.parse(sessionStorage.getItem(storageKey) || '[]')); }
  catch { drafts = new Map(); }
  const sending = new Map();

  function saveDraft(id, draft) {
    if (draft?.text) drafts.set(id, draft);
    else drafts.delete(id);
    try { sessionStorage.setItem(storageKey, JSON.stringify([...drafts])); } catch {}
  }
  function note(target, message = '', error = false) {
    const elem = get(target);
    if (elem.textContent !== message) elem.textContent = message;
    elem.dataset.error = String(error);
  }
  function expired(error) {
    if (error.status !== 401) return false;
    onSignedOut();
    return true;
  }
  function syncComposer() {
    const id = selected?.id;
    const key = id ? draftKey(id) : '';
    const meta = agentMeta();
    const canSteer = Boolean(meta.supportsSteer);
    const steering = selected?.busy && id !== newDraft.id && canSteer;
    const blockedBusy = selected?.busy && id !== newDraft.id && !canSteer;
    get('send').disabled = !selected?.loaded || !input.value.trim() || input.value.trim().length > input.maxLength || sending.has(key) || blockedBusy;
    const retry = drafts.get(key);
    picker.update(key, modelCatalog, (retry?.requestId && retry.selection) || selected?.selection,
      steering || blockedBusy || sending.has(key) || Boolean(retry?.requestId));
    input.placeholder = steering ? '追加当前任务的要求…' : blockedBusy ? `${meta.name} 正在回复中…` : `给 ${meta.name} 发消息…`;
    get('send').title = steering ? '加入附加队列' : `发送给 ${meta.name}`;
    get('send').setAttribute('aria-label', get('send').title);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  function markSelection() {
    for (const b of list.children) {
      if (b.dataset.session === selected?.id) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
  }
  function paintCatalog() {
    const entries = [];
    for (const row of catalog.values()) {
      const title = messageTitle(row);
      const b = button('', '', () => select(row));
      b.dataset.session = row.id;
      b.title = title + '\n' + row.id;
      b.append(node('span', '', title));
      const meta = node('div', 'developer-session-meta');
      const d = new Date(typeof row.updatedAt === 'number' && row.updatedAt < 1e12 ? row.updatedAt * 1000 : row.updatedAt);
      if (row.updatedAt != null && Number.isFinite(+d)) {
        const time = node('time', '', dateFormatter.format(d));
        time.dateTime = d.toISOString();
        meta.append(time);
      }
      const badge = node('small', 'developer-session-state', activeLabel(row));
      meta.append(badge);
      b.append(meta);
      entries.push(b);
    }
    const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.session : null;
    list.replaceChildren(...entries);
    markSelection();
    if (focusedId) entries.find(b => b.dataset.session === focusedId)?.focus({preventScroll: true});
  }
  async function loadList(older = false) {
    if (!dialog.open) return;
    clearTimeout(listRetry);
    const revision = ++listRevision;
    get('reload').disabled = get('more').disabled = true;
    if (!catalog.size) note('list-status', '正在读取会话…');
    try {
      const data = await api(withParams(listRoute, {cursor: older ? listCursor : null, agent: agentParam()}));
      if (!dialog.open || revision !== listRevision) return;
      if (data.agentStatus) {
        const idx = agentList.findIndex(a => a.id === data.agentStatus.id);
        if (idx >= 0) { agentList[idx] = {...agentList[idx], ...data.agentStatus}; renderAgentTabs(); }
      }
      if (!older) catalog = new Map();
      for (const row of data.sessions) catalog.set(row.id, row);
      retryDelay = 2000;
      listCursor = data.nextCursor ?? null;
      get('more').hidden = listCursor == null;
      get('label').title = data.project || '';
      paintCatalog();
      note('list-status', catalog.size ? '' : `暂无 ${agentMeta().name} 会话，点右上角「＋」新建`);
      if (!selected && !older && lastSessionId && catalog.has(lastSessionId)) select(catalog.get(lastSessionId));
      else if (!selected && !older && lastSessionId === newDraft.id) select(newDraft);
    } catch (error) {
      if (revision !== listRevision || expired(error)) return;
      const transient = !error.status || [502, 503, 504].includes(error.status);
      note('list-status', transient ? '连接暂时中断，正在重试…' : error.message, true);
      if (transient && !document.hidden && dialog.open) {
        listRetry = setTimeout(() => void loadList(older), retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      }
    } finally {
      if (revision === listRevision) get('reload').disabled = get('more').disabled = false;
    }
  }

  function schedule(state) {
    clearTimeout(poll);
    if (!dialog.open || selected !== state || document.hidden || !viewingChat()) return;
    if (state.id === newDraft.id) return;
    poll = setTimeout(() => void readPage(state), state.stream && state.stream.readyState === EventSource.OPEN ? 25000 : state.busy ? 1800 : 9000);
  }
  let streamRetry;
  let streamRetryDelay = 1500;
  function stopEvents() {
    clearTimeout(poll);
    clearTimeout(streamRetry);
    streamRetry = undefined;
    if (selected?.stream) {
      selected.stream.close();
      selected.stream = null;
    }
  }
  function showQueue(state, entries) {
    const group = get('queue');
    const list = get('queue-items');
    const isPending = e => ['queued','sending','uncertain','failed'].includes(e.status);
    const count = entries.filter(isPending).length;
    if (count && !state.queueCount) group.open = true;
    else if (!count && state.queueCount) group.open = false;
    state.queueCount = count;
    group.hidden = !entries.length;
    get('queue-title').textContent = '附加队列' + (count ? ' · ' + count + ' 条待处理' : '');
    list.replaceChildren(...entries.map(entry => {
      const row = node('li', '');
      row.append(node('span', '', entry.text), node('small', '', queueLabels[entry.status] ?? entry.status));
      if (entry.error) row.append(node('p', '', entry.error));
      if (entry.status === 'failed') {
        const retry = button('重试', 'btn-chip', async () => {
          retry.disabled = true;
          try {
            await api(sessionRoute(state.id) + '/messages', {text: entry.text, requestId: entry.requestId, mode: 'steer', retryFailed: true});
          } catch (error) { if (selected === state && !expired(error)) note('feedback', error.message, true); }
          finally { retry.disabled = false; if (selected === state) void readPage(state); }
        });
        row.append(retry);
      }
      return row;
    }));
  }
  function ensureEvents(state) {
    if (typeof EventSource === 'undefined' || state.id === newDraft.id || document.hidden || !dialog.open || !viewingChat()) return;
    if (state.stream && state.stream.readyState !== EventSource.CLOSED) return;
    if (state.stream) { state.stream.close(); state.stream = null; }
    clearTimeout(streamRetry);
    streamRetry = undefined;
    const source = new EventSource('./api/' + withParams(sessionRoute(state.id) + '/events', {agent: agentParam()}));
    state.stream = source;
    source.onopen = () => {
      if (state !== selected || source !== state.stream) return;
      streamRetryDelay = 1500;
      schedule(state);
    };
    source.onmessage = event => {
      if (state !== selected || source !== state.stream) return;
      streamRetryDelay = 1500;
      let change;
      try { change = JSON.parse(event.data); } catch { return; }
      if (change.threadId !== state.id) return;
      if (change.type === 'message' && change.message?.id && typeof change.message.text === 'string') {
        state.liveRows.set(change.message.id, {revision: ++state.revision, message: change.message});
        showMessages(state, {messages: [change.message]}, false, true);
      } else if (change.type === 'queue' && Array.isArray(change.queue)) {
        state.queueRevision = ++state.revision;
        showQueue(state, change.queue);
      } else if (change.type === 'reset') void readPage(state);
    };
    source.addEventListener('signed-out', () => { if (state.stream === source) onSignedOut(); });
    source.onerror = () => {
      if (state.stream !== source) return;
      if (source.readyState === EventSource.CLOSED) {
        source.close();
        state.stream = null;
        if (!document.hidden && dialog.open && selected === state && viewingChat()) {
          clearTimeout(streamRetry);
          streamRetry = setTimeout(() => {
            if (selected === state) ensureEvents(state);
          }, streamRetryDelay);
          streamRetryDelay = Math.min(streamRetryDelay * 2, 15000);
        }
      }
      schedule(state);
    };
  }
  function select(row) {
    mobileLibrary = false;
    dialog.dataset.page = 'chat';
    if (mobile.matches) get('title').focus({preventScroll: true});
    lastSessionId = row.id;
    try { sessionStorage.setItem(lastSessionKey, row.id); } catch {}
    if (selected?.id === row.id) { void readPage(selected); return; }
    stopEvents();
    const fresh = row.id === newDraft.id;
    const state = selected = {id: row.id, agent: currentAgent, selection: row.selection, rows: new Map(), cursor: null, loaded: fresh, paged: false, busy: false,
      revision: 0, queueRevision: 0, liveRows: new Map()};
    get('title').textContent = fresh ? `新 ${agentMeta().name} 会话` : messageTitle(row);
    get('title').title = get('title').textContent;
    get('earlier').hidden = true;
    get('approvals').hidden = true;
    get('approvals').replaceChildren();
    get('queue').open = false;
    showQueue(state, []);
    get('fork').hidden = fresh || !agentMeta().supportsFork;
    get('fork').disabled = false;
    get('input-panel').hidden = false;
    messages.replaceChildren();
    input.value = drafts.get(draftKey(row.id))?.text || '';
    note('feedback');
    note('turn-state');
    note('history-status', fresh ? '' : '正在读取记录…');
    markSelection();
    syncComposer();
    if (fresh) input.focus();
    else void readPage(state);
  }

  function showMessages(state, data, older, partial = false) {
    const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 45;
    const previousHeight = scroll.scrollHeight, previousTop = scroll.scrollTop;
    const page = data.messages;
    const draft = drafts.get(draftKey(state.id));
    if (draft?.requestId && page.some(item => item.role === 'user' && item.requestId === draft.requestId)) {
      saveDraft(draftKey(state.id), null);
      input.value = '';
      note('feedback');
    }
    if (state.loaded && !older && page.length && data.nextCursor != null &&
        !page.some(item => state.rows.has(item.id))) {
      state.rows.clear();
      state.paged = false;
    }
    const additions = new Map();
    for (const item of page) {
      let record = state.rows.get(item.id);
      if (!record) {
        const el = node('article', 'developer-message');
        el.dataset.role = item.role;
        const conversational = item.role === 'user' || item.role === 'assistant';
        el.append(node('div', conversational ? 'sr-only' : 'developer-message-label',
          item.role === 'user' ? '你' : item.role === 'assistant' ? agentMeta(state.agent).name : '系统'));
        record = {el};
        additions.set(item.id, record);
      }
      if (item.text !== record.text) {
        record.text = item.text;
        const previous = record.el.querySelector('.developer-message-body');
        const link = previous?.contains(document.activeElement) && document.activeElement.closest('a[href]');
        const body = messageBody(item);
        if (previous) previous.replaceWith(body);
        else record.el.append(body);
        if (link) body.querySelector('a[href="' + CSS.escape(link.getAttribute('href')) + '"]')?.focus({preventScroll: true});
      }
    }
    if (older) state.rows = new Map([...additions, ...state.rows]);
    else for (const [key, value] of additions) state.rows.set(key, value);
    if (!partial && (older || !state.paged)) state.cursor = data.nextCursor ?? null;
    if (older) state.paged = true;
    get('earlier').hidden = state.cursor == null;
    alignChildren(messages, [...state.rows.values()].map(record => record.el));
    note('history-status', state.rows.size ? '' : '暂无消息');
    if (older) scroll.scrollTop = previousTop + scroll.scrollHeight - previousHeight;
    else if (atEnd || !state.loaded) scroll.scrollTop = scroll.scrollHeight;
  }

  async function answer(state, control, endpoint, data) {
    if (control.inert) return;
    control.inert = true;
    let applied = false;
    try {
      await api(sessionRoute(state.id) + '/' + endpoint, data);
      applied = true;
      if (selected === state && dialog.open) note('feedback');
    } catch (error) {
      if (selected !== state || !dialog.open || expired(error)) return;
      note('feedback', error.message, true);
    } finally {
      if (!applied) control.inert = false;
      if (selected === state && dialog.open) void readPage(state);
    }
  }
  function approval(state, req) {
    const item = node('section', 'developer-approval');
    item.append(node('strong', '', req.label || 'Codex 请求确认'));
    if (req.detail) item.append(node('pre', '', req.detail));
    const actions = node('div', 'developer-approval-actions');
    const decide = decision => answer(state, actions, 'approval', {requestId: req.id, decision});
    actions.append(button('允许这次', 'btn-chip', () => decide('approve')), button('拒绝', 'btn-chip', () => decide('decline')));
    item.append(actions);
    return item;
  }
  function questionForm(state, req) {
    const form = node('form', 'developer-approval developer-questions');
    const fields = [];
    for (const q of req.questions) {
      const field = node('fieldset', 'developer-question');
      field.append(node('legend', '', q.question || q.header));
      const choices = q.options || [];
      const choice = node('select'), description = node('small'), input = node('input');
      input.type = q.isSecret ? 'password' : 'text';
      input.maxLength = 4000;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', q.question || q.header);
      if (choices.length) {
        choice.setAttribute('aria-label', q.question || q.header);
        choice.required = true;
        choice.add(new Option('选择一项', ''));
        for (const [i, option] of choices.entries()) choice.add(new Option(option.label, String(i)));
        if (q.isOther) choice.add(new Option('自行填写', 'other'));
        choice.onchange = () => {
          const other = choice.value === 'other';
          input.disabled = input.hidden = !other;
          input.required = other;
          description.textContent = choices[choice.value]?.description || '';
          if (other) input.focus();
        };
        input.disabled = input.hidden = true;
        field.append(choice, description);
      } else input.required = true;
      field.append(input);
      form.append(field);
      fields.push({id: q.id, input, choice, choices});
    }
    const send = node('button', 'btn-chip', '提交回答');
    send.type = 'submit';
    form.append(send);
    form.onsubmit = event => {
      event.preventDefault();
      const answers = Object.create(null);
      for (const {id, input, choice, choices} of fields) {
        const text = input.disabled ? choices[choice.value]?.label : input.value;
        if (!text?.trim()) { note('feedback', '请填完问题再提交', true); return; }
        answers[id] = text;
      }
      void answer(state, form, 'input', {requestId: req.id, answers});
    };
    return form;
  }
  function showRequests(state, requests) {
    const group = get('approvals');
    const next = new Map();
    for (const req of requests) {
      const signature = JSON.stringify(req);
      let existing = state.requests?.get(req.id);
      if (existing?.signature !== signature) {
        const el = req.kind === 'question' ? questionForm(state, req) : approval(state, req);
        existing = {signature, el};
      }
      next.set(req.id, existing);
    }
    state.requests = next;
    alignChildren(group, [...next.values()].map(item => item.el));
    group.hidden = !next.size;
  }
  function activity(state, data) {
    state.busy = Boolean(data.busy);
    if (data.selection) state.selection = data.selection;
    const row = catalog.get(state.id);
    if (row && activeLabel(row) !== activeLabel(data)) {
      Object.assign(row, {busy: state.busy, status: data.status});
      const badge = [...list.children].find(b => b.dataset.session === state.id)?.querySelector('.developer-session-state');
      if (badge) badge.textContent = activeLabel(data);
    }
    const approvals = data.pendingRequests ?? [];
    showRequests(state, approvals);
    let status = statuses[data.status] || (state.busy ? '正在运行' : '');
    if (data.status === 'awaitingApproval' && !approvals.length) status = '等待 Codex 客户端确认';
    if (data.status === 'awaitingInput') status = approvals.some(req => req.kind === 'question') ? '等待你的回答' : '等待 Codex 客户端输入';
    note('turn-state', status);
  }

  async function readPage(state, older = false) {
    if (!dialog.open || selected !== state || state.id === newDraft.id) return;
    if (state.reading) {
      if (older) state.wantOlder = true;
      else state.refreshAgain = true;
      return;
    }
    if (older && state.cursor == null) return;
    clearTimeout(poll);
    state.reading = true;
    const revision = state.revision;
    get('earlier').disabled = older;
    try {
      const data = await api(withParams(sessionRoute(state.id), {cursor: older ? state.cursor : null, agent: agentParam()}));
      if (!dialog.open || selected !== state) return;
      if (data.title) { get('title').textContent = messageTitle(data); get('title').title = messageTitle(data); }
      if (!older) {
        const rows = new Map(data.messages.map(m => [m.id, m]));
        for (const [id, live] of state.liveRows) {
          if (live.revision > revision) rows.set(id, live.message);
          else state.liveRows.delete(id);
        }
        data.messages = [...rows.values()];
        if (state.queueRevision <= revision) showQueue(state, data.queue ?? []);
      }
      showMessages(state, data, older);
      state.loaded = true;
      if (!older) activity(state, data);
      if (data.error) note('history-status', data.error, true);
      syncComposer();
      ensureEvents(state);
    } catch (error) {
      if (selected === state && dialog.open && !expired(error)) {
        note('history-status', error.message || '暂时无法连接，正在重试', true);
        if (error.status === 404) state.loaded = false;
        syncComposer();
      }
    } finally {
      state.reading = false;
      if (selected === state && dialog.open) {
        get('earlier').disabled = false;
        if (state.wantOlder && state.cursor != null) { state.wantOlder = false; void readPage(state, true); }
        else if (state.refreshAgain) { state.refreshAgain = false; void readPage(state); }
        else schedule(state);
      }
    }
  }
  input.oninput = () => {
    if (!selected) return;
    const key = draftKey(selected.id);
    const old = drafts.get(key);
    saveDraft(key, old?.text.trim() === input.value.trim() ? {...old, text: input.value} : {text: input.value});
    note('feedback');
    syncComposer();
  };
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !matchMedia('(pointer: coarse)').matches) {
      event.preventDefault();
      if (!get('send').disabled) get('composer').requestSubmit();
    }
  };
  get('composer').onsubmit = async event => {
    event.preventDefault();
    const state = selected, text = input.value.trim();
    if (!state || get('send').disabled || !text) return;
    const id = state.id;
    const key = draftKey(id);
    const agent = agentParam();
    const prior = drafts.get(key);
    const requestId = prior?.requestId || crypto.randomUUID();
    const mode = prior?.requestId ? prior.mode : (state.busy && agentMeta().supportsSteer) ? 'steer' : undefined;
    const selection = prior?.requestId ? prior.selection : mode ? undefined : picker.value();
    const request = {text, requestId, ...(agent ? {agent} : {}), ...(selection && {selection}), ...(mode ? {mode} : {})};
    saveDraft(key, {...request, text: input.value});
    sending.set(key, request);
    note('feedback', '正在发送…');
    syncComposer();
    try {
      const endpoint = withParams(id === newDraft.id ? listRoute : sessionRoute(id) + '/messages', {agent});
      const result = await api(endpoint, request);
      if (sending.get(key) !== request) return;
      if (drafts.get(key)?.requestId === requestId) saveDraft(key, null);
      if (id === newDraft.id) {
        picker.clear(key);
        if (selection) result.session.selection = selection;
        catalog = new Map([[result.session.id, result.session], ...catalog]);
        paintCatalog();
        if (selected === state) {
          const unsent = drafts.get(key);
          if (unsent) { saveDraft(draftKey(result.session.id), unsent); saveDraft(key, null); }
          select(result.session);
        }
        return;
      }
      if (selected?.id === id) {
        input.value = drafts.get(key)?.text || '';
        note('feedback');
        if (selection) selected.selection = selection;
        picker.clear(key);
        selected.busy = true;
        note('turn-state', '正在运行');
      }
    } catch (error) {
      if (sending.get(key) !== request || expired(error)) return;
      if (selected?.id === id) {
        const definitive = error.status && error.status < 500;
        if (definitive && drafts.get(key)?.requestId === requestId) saveDraft(key, {text: input.value});
        note('feedback', definitive ? error.message : '发送结果待确认，可重试这条消息。', true);
      }
    } finally {
      if (sending.get(key) === request) sending.delete(key);
      if (selected?.id === id) { syncComposer(); void readPage(selected); }
    }
  };
  get('new').onclick = () => select(newDraft);
  get('fork').onclick = async () => {
    const state = selected;
    if (!state || state.id === newDraft.id || state.forking) return;
    const storage = 'sweet-developer-fork-' + state.id;
    const requestId = sessionStorage.getItem(storage) || crypto.randomUUID();
    sessionStorage.setItem(storage, requestId);
    state.forking = get('fork').disabled = true;
    note('feedback', '正在创建分支…');
    try {
      const {session} = await api(sessionRoute(state.id) + '/fork', {requestId});
      sessionStorage.removeItem(storage);
      catalog = new Map([[session.id, session], ...catalog]);
      paintCatalog();
      if (selected === state && dialog.open) select(session);
    } catch (error) {
      if (error.status && error.status < 500) sessionStorage.removeItem(storage);
      if (selected === state && !expired(error)) note('feedback', error.message, true);
    } finally {
      state.forking = false;
      if (selected === state) get('fork').disabled = false;
    }
  };
  get('more').onclick = () => void loadList(true);
  get('reload').onclick = () => void loadList();
  get('earlier').onclick = () => { if (selected) void readPage(selected, true); };
  get('back').onclick = () => {
    mobileLibrary = true;
    dialog.dataset.page = 'list';
    stopEvents();
    list.querySelector('[aria-current]')?.focus({preventScroll: true});
    void loadList();
  };
  get('close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    clearTimeout(listRetry);
    retryDelay = 2000;
    stopEvents();
    listRevision++;
  });
  function resumeConnection() {
    if (!dialog.open || document.hidden) return;
    retryDelay = 2000;
    streamRetryDelay = 1500;
    void loadList();
    if (selected && viewingChat()) {
      ensureEvents(selected);
      void readPage(selected);
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(listRetry);
      stopEvents();
    } else resumeConnection();
  });
  window.addEventListener('online', resumeConnection);
  function fitViewport() {
    if (dialog.open && mobile.matches && window.visualViewport) {
      dialog.style.setProperty('--developer-height', Math.round(window.visualViewport.height) + 'px');
    } else dialog.style.removeProperty('--developer-height');
  }
  window.visualViewport?.addEventListener('resize', fitViewport);
  mobile.addEventListener('change', () => {
    fitViewport();
    if (dialog.open && selected && viewingChat()) void readPage(selected);
  });
  return {
    open(append) {
      if (append && !append.thread && sending.has(draftKey(newDraft.id))) throw Error('新会话的首条消息正在发送，请稍后打开补丁');
      if (append?.thread?.agent && append.thread.agent !== currentAgent) {
        currentAgent = append.thread.agent;
      }
      if (!dialog.open) {
        dialog.showModal();
        renderAgentTabs();
        void loadAgents().then(() => { void loadModels(); void loadList(); });
        fitViewport();
      }
      if (append?.thread) { select(append.thread); return; }
      if (append) {
        const key = draftKey(newDraft.id);
        const previous = drafts.get(key)?.text ?? '';
        if (!previous.includes(append.reference)) {
          saveDraft(key, {text: (previous ? previous + '\n\n' : '') + append.text});
        }
        select(newDraft);
        input.value = drafts.get(key).text;
        syncComposer();
        note('feedback', input.value.trim().length > input.maxLength ? '草稿已保留，请将消息缩短至 16000 字以内后发送' : '');
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      } else if (selected && viewingChat()) void readPage(selected);
    },
    reset() {
      picker.reset();
      modelCatalog = undefined;
      stopEvents();
      dialog.close();
      clearTimeout(poll);
      listRevision++;
      mobileLibrary = false;
      selected = null;
      drafts.clear();
      lastSessionId = null;
      try { sessionStorage.removeItem(storageKey); sessionStorage.removeItem(lastSessionKey); } catch {}
      sending.clear();
      catalog.clear();
      listCursor = null;
      dialog.dataset.page = 'list';
      list.replaceChildren();
      messages.replaceChildren();
      input.value = '';
      get('label').removeAttribute('title');
      get('approvals').replaceChildren();
      get('approvals').hidden = true;
      get('input-panel').hidden = true;
      get('more').hidden = get('earlier').hidden = true;
      get('title').textContent = '选择一个会话';
      get('title').removeAttribute('title');
      for (const id of ['list-status', 'history-status', 'feedback', 'turn-state']) note(id);
    },
  };
}

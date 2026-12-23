import {mountVoiceInput} from './voice-input.js?v=2';

export const QUICK_SESSION_TTL_MS = 30 * 60_000;
const STORAGE_PREFIX = 'sweet-quick-session:';

const QUICK_CHIPS = [
  {label: '💉 打 1U', text: '帮我打 1U 大剂量'},
  {label: '🍽 记 30g 碳水', text: '刚吃了 30 克碳水，帮我录进 AAPS'},
  {label: '⚽ 运动目标', text: '我要去运动了，设个 60 分钟的运动临时目标，并通知后台助手运动期间别追加校正'},
  {label: '🩺 查一下现状', text: '现在血糖和在效胰岛素怎么样，需要处理吗？'},
];

export function loadEphemeralQuickSession(workspaceId, storage = typeof localStorage !== 'undefined' ? localStorage : null, now = Date.now()) {
  if (!workspaceId || !storage) return {messages: [], expiresAt: null};
  try {
    const raw = storage.getItem(STORAGE_PREFIX + workspaceId);
    if (!raw) return {messages: [], expiresAt: null};
    const parsed = JSON.parse(raw);
    if (!parsed || !Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= now) {
      storage.removeItem(STORAGE_PREFIX + workspaceId);
      return {messages: [], expiresAt: null};
    }
    const messages = Array.isArray(parsed.messages) ? parsed.messages.slice(-16) : [];
    return {messages, expiresAt: parsed.expiresAt};
  } catch {
    return {messages: [], expiresAt: null};
  }
}

export function saveEphemeralQuickSession(workspaceId, messages, storage = typeof localStorage !== 'undefined' ? localStorage : null, now = Date.now(), ttlMs = QUICK_SESSION_TTL_MS) {
  if (!workspaceId || !storage) return null;
  if (!Array.isArray(messages) || !messages.length) {
    try { storage.removeItem(STORAGE_PREFIX + workspaceId); } catch {}
    return null;
  }
  const expiresAt = now + ttlMs;
  try {
    storage.setItem(STORAGE_PREFIX + workspaceId, JSON.stringify({
      messages: messages.slice(-16),
      updatedAt: now,
      expiresAt,
    }));
  } catch {}
  return expiresAt;
}

export function mountQuickDrawer({
  triggerBtn,
  drawer,
  backdrop,
  closeBtn,
  clearBtn,
  titleEl,
  expiryEl,
  glucoseEl,
  threadEl,
  chipsEl,
  form,
  input,
  voiceBtn,
  sendBtn,
  statusEl,
  api,
  transcribeUrl,
  headers,
  onActionComplete,
}) {
  if (!drawer || !form || !input) return {setWorkspace: () => {}, open: () => {}, close: () => {}};

  let workspace = null;
  let messages = []; // {role: 'user'|'assistant', content, actions?, at}
  let expiresAt = null;
  let sending = false;
  let isOpen = false;
  let expiryTimer = 0;

  const setStatus = (msg, isError = false) => {
    if (!statusEl) return;
    statusEl.hidden = !msg;
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('error', isError);
  };

  const voice = mountVoiceInput({
    button: voiceBtn,
    textarea: input,
    transcribeUrl,
    headers,
    onStatus: (msg, err) => setStatus(msg, err),
  });

  function formatRemaining(ms) {
    const mins = Math.max(1, Math.ceil(ms / 60_000));
    return `临时会话 · ${mins} 分钟后自动清除`;
  }

  function checkExpiry() {
    if (!workspace) return;
    if (expiresAt && Date.now() >= expiresAt) {
      messages = [];
      expiresAt = null;
      saveEphemeralQuickSession(workspace.id, []);
      renderThread();
      setStatus('临时快捷会话已到期自动清除');
    }
    syncHeader();
  }

  function syncHeader() {
    if (titleEl) titleEl.textContent = workspace ? `${workspace.name} · 快捷指令` : '快捷指令';
    if (expiryEl) {
      if (expiresAt && messages.length) {
        expiryEl.textContent = formatRemaining(expiresAt - Date.now());
      } else {
        expiryEl.textContent = '临时会话 · 闲置 30 分钟自动清除';
      }
    }
    if (clearBtn) clearBtn.hidden = !messages.length;
    if (sendBtn) sendBtn.disabled = !workspace || sending || !input.value.trim();
    if (voiceBtn) voiceBtn.disabled = !workspace || sending;
    input.disabled = !workspace || sending;
  }

  function renderChips() {
    if (!chipsEl) return;
    chipsEl.replaceChildren();
    for (const chip of QUICK_CHIPS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-chip';
      btn.textContent = chip.label;
      btn.onclick = () => {
        if (!workspace || sending) return;
        input.value = chip.text;
        autoResize();
        input.focus();
        syncHeader();
      };
      chipsEl.append(btn);
    }
  }

  function renderThread() {
    if (!threadEl) return;
    threadEl.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement('div');
      empty.className = 'quick-empty';
      const p = document.createElement('p');
      p.textContent = '直接说出或输入你想做的事（打大剂量、记碳水、设临时目标、改安全参数、同步运动约束），办完自动同步给后台守护助手，临时对话 30 分钟后自动消失。';
      empty.append(p);
      threadEl.append(empty);
      if (chipsEl) chipsEl.hidden = false;
      syncHeader();
      return;
    }
    if (chipsEl) chipsEl.hidden = true;
    for (const msg of messages) {
      const card = document.createElement('div');
      card.className = `quick-msg quick-msg-${msg.role}`;
      if (msg.role === 'assistant' && Array.isArray(msg.actions) && msg.actions.length) {
        const list = document.createElement('div');
        list.className = 'quick-actions';
        for (const act of msg.actions) {
          const pill = document.createElement('span');
          const ok = !['failed', 'rejected', 'unverified', 'unknown'].includes(act.status);
          pill.className = `quick-action-pill ${ok ? 'is-ok' : 'is-err'}`;
          pill.textContent = `${ok ? '✓' : '✗'} ${act.summary}${act.error ? `（${act.error}）` : ''}`;
          list.append(pill);
        }
        card.append(list);
      }
      const text = document.createElement('p');
      text.className = 'quick-msg-text';
      text.textContent = msg.content;
      card.append(text);
      threadEl.append(card);
    }
    if (sending) {
      const loading = document.createElement('div');
      loading.className = 'quick-msg quick-msg-assistant is-loading';
      loading.textContent = '正在执行…';
      threadEl.append(loading);
    }
    threadEl.scrollTop = threadEl.scrollHeight;
    syncHeader();
  }

  function autoResize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }

  function open() {
    if (!workspace) return;
    checkExpiry();
    isOpen = true;
    drawer.hidden = false;
    if (backdrop) backdrop.hidden = false;
    requestAnimationFrame(() => drawer.classList.add('is-open'));
    triggerBtn?.setAttribute('aria-expanded', 'true');
    renderThread();
    setTimeout(() => input.focus(), 60);
  }

  function close() {
    voice.stop(true);
    isOpen = false;
    drawer.classList.remove('is-open');
    triggerBtn?.setAttribute('aria-expanded', 'false');
    setTimeout(() => {
      if (!isOpen) {
        drawer.hidden = true;
        if (backdrop) backdrop.hidden = true;
      }
    }, 180);
  }

  function clearNow() {
    if (!workspace) return;
    messages = [];
    expiresAt = null;
    saveEphemeralQuickSession(workspace.id, []);
    setStatus('已清空临时会话');
    renderThread();
  }

  function setWorkspace(ws) {
    const prevId = workspace?.id;
    workspace = ws ?? null;
    if (triggerBtn) triggerBtn.hidden = !workspace;
    if (!workspace) {
      close();
      messages = [];
      expiresAt = null;
      return;
    }
    if (prevId !== workspace.id) {
      const loaded = loadEphemeralQuickSession(workspace.id);
      messages = loaded.messages;
      expiresAt = loaded.expiresAt;
      if (glucoseEl) glucoseEl.hidden = true;
      setStatus('');
    }
    renderThread();
  }

  async function submitText(rawText) {
    const text = String(rawText || '').trim();
    if (!text || !workspace || sending) return;
    if (voice.isActive()) await voice.stop(false);

    const wsId = workspace.id;
    messages = [...messages, {role: 'user', content: text, at: Date.now()}];
    expiresAt = saveEphemeralQuickSession(wsId, messages);
    input.value = '';
    autoResize();
    sending = true;
    setStatus('正在执行快捷指令…');
    renderThread();

    try {
      const payloadMsgs = messages.map(m => ({role: m.role, content: m.content}));
      const res = await api('native-workspaces/' + encodeURIComponent(wsId) + '/quick-action', {messages: payloadMsgs});
      if (workspace?.id !== wsId) return;
      messages = [...messages, {
        role: 'assistant',
        content: res.reply || '已完成',
        actions: Array.isArray(res.actions) ? res.actions : [],
        at: res.at || Date.now(),
      }];
      expiresAt = saveEphemeralQuickSession(wsId, messages);
      if (glucoseEl && Number.isFinite(res.glucose?.mmolL)) {
        glucoseEl.textContent = `${res.glucose.mmolL.toFixed(1)} mmol/L${Number.isFinite(res.glucose.iobU) ? ` · 在效 ${res.glucose.iobU}U` : ''}`;
        glucoseEl.hidden = false;
      }
      const hadActions = Array.isArray(res.actions) && res.actions.some(a => a.status !== 'failed' && a.status !== 'rejected');
      setStatus(hadActions ? '已执行并同步至工作区共享黑板' : '');
      if (hadActions) onActionComplete?.(res);
    } catch (error) {
      if (workspace?.id !== wsId) return;
      setStatus(error?.message || '快捷执行失败，请重试', true);
    } finally {
      sending = false;
      renderThread();
      input.focus();
    }
  }

  triggerBtn?.addEventListener('click', () => (isOpen ? close() : open()));
  closeBtn?.addEventListener('click', close);
  backdrop?.addEventListener('click', close);
  clearBtn?.addEventListener('click', clearNow);

  const syncInput = () => {
    autoResize();
    syncHeader();
  };
  input.addEventListener('input', syncInput);
  for (const evt of ['change', 'compositionend', 'keyup', 'focus']) {
    input.addEventListener(evt, syncInput);
  }
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    void submitText(input.value);
  });

  // Global Cmd+K / Ctrl+K shortcut to open/close the unified quick drawer
  window.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      if (!workspace) return;
      event.preventDefault();
      if (isOpen) close();
      else open();
    } else if (event.key === 'Escape' && isOpen && !voice.isActive()) {
      event.preventDefault();
      close();
    }
  });

  renderChips();
  expiryTimer = setInterval(checkExpiry, 15_000);
  return {setWorkspace, open, close, clearNow, destroy: () => clearInterval(expiryTimer)};
}

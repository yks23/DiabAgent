const route = 'dsh/feedback';
const states = {saved: '待分派', assigned: '已转交开发会话', queued: '等待处理', running: '正在分析', completed: '历史候选修改', unchanged: '无需改动', failed: '处理失败'};
const pending = status => status === 'queued' || status === 'running';
const verificationFailures = {not_reproduced: '未复现问题', failed: '案例验证未通过', inconclusive: '验证证据不足'};

function legacyFailure({processing, goal}) {
  return processing?.status === 'failed' && processing.legacyFailure === true && !goal;
}

export function feedbackStatus({processing = {}, goal}, detail = Boolean(goal)) {
  if (processing.status === 'completed') {
    const check = goal?.verification;
    if (processing.verified === true && (!detail || (check?.status === 'verified' && check.before?.passed === false &&
      check.after?.passed === true && /^[a-f0-9]{64}$/.test(check.before.fixtureHash) &&
      check.before.fixtureHash === check.after.fixtureHash))) return '已验证修复';
    if (goal) return verificationFailures[check?.status] || '待验证的修改';
  }
  if (processing.status === 'failed' && verificationFailures[goal?.verification?.status]) {
    return verificationFailures[goal.verification.status];
  }
  if (legacyFailure({processing, goal})) return '旧修复任务未完成';
  if (pending(processing.status) && processing.stage) {
    return processing.stage === '修复子 Agent 正在处理' ? '正在修复' : processing.stage;
  }
  return states[processing.status] ?? '状态待确认';
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, run, className = 'btn-chip') {
  const node = element('button', className, label);
  node.type = 'button';
  node.onclick = run;
  return node;
}

// Saved feedback retains the submitting Agent's name when it leaves the workspace.
export function feedbackAgents(agents, workspaceId, items) {
  const names = new Map(agents.filter(agent => agent.workspaceId === workspaceId)
    .map(agent => [agent.id, agent.name || agent.id]));
  for (const item of items) {
    if (item.agentId && !names.has(item.agentId)) {
      names.set(item.agentId, (item.agentName || item.agentId) + '（历史）');
    }
  }
  return names;
}

function selectChoices(select, entries, value) {
  const counts = new Map();
  for (const [, name] of entries) counts.set(name, (counts.get(name) || 0) + 1);
  select.replaceChildren(...entries.map(([id, name]) => new Option(counts.get(name) > 1 ? name + ' · ' + id : name, id)));
  select.value = value ?? '';
}

export function mountAgentFeedback({api, dateTime, shortDateTime = dateTime, tools, signedOut, getDeveloperSessions}) {
  const get = name => document.getElementById('feedback-' + name);
  const dialog = get('dialog'), text = get('text'), results = get('results');
  const drafts = new Map();
  let scope, opener, page, timer;
  const active = current => dialog.open && current === page;
  const request = (current, suffix = '', payload) => api(route + suffix, payload, current.agentId);
  const at = data => data.itemId != null ? tools[data.toolName] || data.toolName || '工具操作' : '整轮会话';

  function notice(message = '', error = false) {
    const node = get('status');
    if (node.textContent !== message) node.textContent = message;
    node.classList.toggle('error', error);
  }
  function failure(current, error, reload) {
    if (!active(current)) return;
    if (error.status === 401) { signedOut(); return; }
    notice(error.message || '暂时无法加载，请稍后重试', true);
    if (reload) {
      get('reload').hidden = false;
      get('reload').onclick = reload;
    }
  }
  function switchPage(mode, id) {
    clearTimeout(timer);
    page = {scope, mode, id, agentId: scope.agentId};
    results.replaceChildren();
    results.hidden = mode === 'compose';
    get('reload').hidden = true;
    get('previous').hidden = true;
    get('back').hidden = mode !== 'detail';
    get('form').hidden = mode !== 'compose';
    const hub = Boolean(scope.workspaces);
    get('filters').hidden = mode !== 'list' || !hub || !scope.workspaces.length;
    get('title').textContent = {compose: '操作反馈', list: hub ? '反馈修复' : '反馈记录', detail: '反馈详情'}[mode];
    get('target').textContent = [scope.workspaceName, scope.agentName,
      ...(mode === 'compose' ? [at(scope), shortDateTime(scope.at)] : [])].filter(Boolean).join(' · ');
    dialog.scrollTop = 0;
    notice();
    return page;
  }
  function poll(current, refresh, delay = 3000) {
    clearTimeout(timer);
    if (active(current) && !document.hidden) timer = setTimeout(refresh, delay);
  }
  function openCompose() {
    const current = switchPage('compose');
    const key = JSON.stringify([scope.agentId, scope.sessionId, scope.turnId, scope.itemId]);
    current.key = key;
    text.value = drafts.get(key)?.text ?? '';
    text.disabled = false;
    syncSubmit();
    text.focus({preventScroll: true});
    void request(current).then(({items}) => {
      if (!active(current)) return;
      const previous = items.find(item => item.sessionId === scope.sessionId && item.turnId === scope.turnId &&
        (item.itemId ?? null) === (scope.itemId ?? null));
      if (!previous) return;
      const link = get('previous');
      link.hidden = false;
      link.textContent = '上次反馈 · ' + feedbackStatus(previous) + ' ›';
      link.onclick = () => openDetail(previous.id);
    }).catch(error => { if (active(current) && error.status === 401) signedOut(); });
  }
  function syncSubmit() {
    get('submit').disabled = !text.value.trim() || !!page?.sending;
  }
  text.oninput = () => {
    if (page?.mode !== 'compose') return;
    const before = drafts.get(page.key);
    if (text.value) drafts.set(page.key, before?.text === text.value ? before : {text: text.value});
    else drafts.delete(page.key);
    notice();
    syncSubmit();
  };
  get('form').onsubmit = async event => {
    event.preventDefault();
    const current = page;
    if (current?.mode !== 'compose' || !active(current) || get('submit').disabled) return;
    const {sessionId, turnId, itemId} = current.scope;
    const draft = drafts.get(current.key) ?? {text: text.value};
    draft.requestId ??= crypto.randomUUID();
    drafts.set(current.key, draft);
    current.sending = text.disabled = true;
    syncSubmit();
    notice('正在保存反馈…');
    try {
      const record = await request(current, '', {sessionId, turnId, ...(itemId != null && {itemId}),
        text: draft.text.trim(), requestId: draft.requestId});
      if (drafts.get(current.key) === draft) drafts.delete(current.key);
      if (active(current)) openDetail(record.id);
    } catch (error) {
      failure(current, error);
    } finally {
      if (active(current)) { current.sending = text.disabled = false; syncSubmit(); }
    }
  };

  function openList({focusTitle = true, restoreId} = {}) {
    const current = switchPage('list');
    const hub = Boolean(scope.workspaces);
    const workspaceId = scope.workspaceId;
    const agentSelect = get('agent');
    if (hub) {
      const workspaceSelect = get('workspace');
      selectChoices(workspaceSelect, scope.workspaces.map(w => [w.id, w.name || w.id]), workspaceId);
      workspaceSelect.onchange = () => {
        scope.workspaceId = workspaceSelect.value;
        scope.filterAgent = '';
        openList({focusTitle: false});
      };
      if (!workspaceId) { notice('还没有工作区。'); return; }
      agentSelect.disabled = true;
      selectChoices(agentSelect, [['', '全部助手']], '');
    }

    let items = [], names, agentSignature;
    function render() {
      let visible = items;
      if (hub) {
        names = feedbackAgents(scope.agents, workspaceId, items);
        const nameEntries = [...names];
        const next = JSON.stringify(nameEntries);
        if (agentSignature !== next) {
          agentSignature = next;
          if (!names.has(scope.filterAgent)) scope.filterAgent = '';
          selectChoices(agentSelect, [['', '全部助手'], ...nameEntries], scope.filterAgent);
          agentSelect.disabled = !names.size;
        }
        if (scope.filterAgent) visible = items.filter(item => item.agentId === scope.filterAgent);
      }
      notice(visible.length ? '' : (hub && !scope.filterAgent ? '此工作区还没有反馈。' : '这个助手还没有反馈。'));
      const signature = JSON.stringify(visible.map(item => [item.id, feedbackStatus(item), item.text, item.createdAt, names?.get(item.agentId)]));
      if (current.signature === signature) return;
      current.signature = signature;
      const focused = restoreId || (results.contains(document.activeElement) && document.activeElement.dataset.record);
      restoreId = undefined;
      const list = element('ul', 'feedback-records');
      for (const item of visible) {
        const row = element('li');
        const link = button('', () => openDetail(item.id, item), 'feedback-record');
        link.dataset.record = item.id;
        const meta = [hub && names.get(item.agentId), shortDateTime(item.createdAt), feedbackStatus(item)];
        const subtitle = element('small', '', meta.filter(Boolean).join(' · '));
        subtitle.title = dateTime(item.createdAt);
        link.append(element('span', 'feedback-record-text', item.text), subtitle);
        row.append(link);
        list.append(row);
      }
      results.replaceChildren(list);
      if (focused) results.querySelector('[data-record="' + CSS.escape(focused) + '"]')?.focus({preventScroll: true});
    }
    if (hub) agentSelect.onchange = () => { scope.filterAgent = agentSelect.value; render(); };
    async function load() {
      if (current.reading) return;
      current.reading = true;
      get('reload').hidden = true;
      try {
        const data = hub ? await api('native-workspaces/' + encodeURIComponent(workspaceId) + '/feedback') : await request(current);
        if (!active(current)) return;
        items = data.items;
        render();
        if (items.some(item => pending(item.processing?.status) || legacyFailure(item))) poll(current, load);
        else if (hub) poll(current, load, 15000);
      } catch (error) { failure(current, error, load); }
      finally { current.reading = false; }
    }
    current.refresh = load;
    notice('正在读取反馈…');
    if (focusTitle) get('title').focus({preventScroll: true});
    void load();
  }
  function captureSection(current, record) {
    const section = element('details', 'feedback-source');
    const completion = record.completion;
    const capture = completion?.capture ?? record.capture ?? {};
    section.append(element('summary', '', '原始会话'));
    const content = element('div', 'feedback-fold-body');
    const timestamps = element('div', 'feedback-source-times');
    const running = record.capture?.status === 'running';
    timestamps.append(element('small', '', '提交时截取 · ' + dateTime(record.createdAt) + (running ? ' · 本轮进行中' : '')));
    if (completion) {
      const label = completion.reason || (completion.status === 'partial' ? '保留可用的会话记录' : '已补录本轮后续过程');
      timestamps.append(element('small', '', label + ' · ' + dateTime(completion.at)));
    }
    content.append(timestamps);
    const counts = [];
    if (Number.isInteger(capture.events)) counts.push(capture.events + ' 条事件');
    if (Number.isInteger(capture.receipts)) counts.push(capture.receipts + ' 条关联回执');
    if (capture.hasPrompt) counts.push('已记录系统提示词');
    if (counts.length) content.append(element('small', '', counts.join(' · ')));
    const output = element('pre', '');
    const reload = button('重新读取原料', load);
    reload.hidden = true;
    content.append(output, reload);
    section.append(content);
    let loaded = false, reading = false;
    async function load() {
      if (!active(current) || !section.open || loaded || reading) return;
      reading = true;
      reload.hidden = true;
      output.textContent = '正在读取…';
      try {
        const source = await request(current, '/' + record.id + '/evidence');
        if (!active(current) || !section.isConnected) return;
        output.textContent = JSON.stringify(source.evidence ?? source, null, 2);
        if (source.originalEvidence) {
          const original = element('details', 'feedback-original');
          original.append(element('summary', '', '提交时的会话'), element('pre', '', JSON.stringify(source.originalEvidence, null, 2)));
          content.append(original);
        }
        loaded = true;
      } catch (error) {
        if (!active(current)) return;
        if (error.status === 401) { signedOut(); return; }
        output.textContent = error.message;
        reload.hidden = false;
      } finally { reading = false; }
    }
    section.ontoggle = load;
    return section;
  }
  function savePatch(record) {
    const patch = record.changes.map(change => change.diff.endsWith('\n') ? change.diff : change.diff + '\n').join('');
    const url = URL.createObjectURL(new Blob([patch], {type: 'text/x-diff;charset=utf-8'}));
    const link = element('a');
    link.href = url;
    link.download = 'feedback-' + record.id + '.patch';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function renderVerification(verification, check, summary) {
    const table = element('dl', 'feedback-checks');
    for (const [label, sample] of [['修改前', check.before], ['修改后', check.after]]) {
      const result = element('dd');
      const name = sample?.passed === true ? '通过' : sample?.passed === false ? '未通过' : '未验证';
      const outcome = element('strong', 'feedback-check-state', name);
      if (typeof sample?.passed === 'boolean') outcome.dataset.passed = String(sample.passed);
      result.append(outcome);
      if (sample?.detail) result.append(element('p', 'feedback-check-detail', sample.detail));
      table.append(element('dt', '', label), result);
    }
    if (check.criterion) verification.append(element('p', 'feedback-criterion', check.criterion));
    verification.append(table);
    if (check.summary && check.summary !== summary) {
      verification.append(element('p', 'feedback-summary', check.summary));
    }
  }
  function mountRepairProcess() {
    const node = element('section', 'feedback-repair');
    const objective = element('p', 'feedback-objective');
    const history = element('details', 'feedback-process');
    const task = element('details', 'feedback-task');
    const thread = element('small', 'feedback-thread-id');
    const timeline = element('ol', 'feedback-events');
    const verification = element('details', 'feedback-verification');
    const comparison = element('div', 'feedback-comparison');
    verification.append(element('summary', '', '修改前后对照'), comparison);
    task.append(element('summary', '', '任务信息'), objective, thread);
    history.append(element('summary', '', '修复过程'), timeline, task);
    node.append(history, verification);
    let previousEvents = [], previousCheck;
    return {node, update(goal, job) {
      objective.textContent = goal.objective || '';
      objective.hidden = !goal.objective;
      const events = goal.events || [];
      task.hidden = !goal.threadId && !goal.objective;
      history.hidden = !events.length && task.hidden;
      const threadLabel = goal.threadId ? '会话编号 · ' + goal.threadId : '';
      if (thread.textContent !== threadLabel) thread.textContent = threadLabel;
      thread.hidden = !threadLabel;

      // Keep earlier timeline entries and the reader's position as the worker publishes updates.
      const signatures = events.map(e => JSON.stringify([e.at, e.phase, e.message, e.attempt, e.verification]));
      let keep = 0;
      while (keep < signatures.length && signatures[keep] === previousEvents[keep]) keep++;
      while (timeline.children.length > keep) timeline.lastElementChild.remove();
      for (let i = keep; i < events.length; i++) {
        const event = events[i];
        const item = element('li');
        const time = element('time', '', dateTime(event.at));
        if (event.at && Number.isFinite(+new Date(event.at))) time.dateTime = new Date(event.at).toISOString();
        if (event.attempt && event.attempt !== events[i - 1]?.attempt) {
          item.append(element('strong', 'feedback-attempt', '第 ' + event.attempt + ' 次处理'));
        }
        item.append(time, element('p', '', event.message || event.phase));
        if (event.verification) {
          const report = element('details', 'feedback-event-proof');
          report.append(element('summary', '', '查看本次验收'));
          renderVerification(report, event.verification, event.message);
          item.append(report);
        }
        timeline.append(item);
      }
      previousEvents = signatures;

      const check = goal.verification;
      const signature = JSON.stringify(check);
      verification.hidden = !check;
      if (signature === previousCheck) return;
      previousCheck = signature;
      comparison.replaceChildren();
      if (!check) return;
      renderVerification(comparison, check, job.summary);
    }};
  }
  function patchFiles(record) {
    const files = document.createDocumentFragment();
    for (const change of record.changes) {
      const part = element('details', 'feedback-file');
      part.append(element('summary', '', change.path), element('pre', '', change.diff));
      files.append(part);
    }
    return files;
  }
  function handoffPanel(current, record) {
    const panel = element('div', 'feedback-fold-body');
    const receipts = element('div', 'feedback-patch-actions');
    async function openThread(row) {
      try {
        const sessions = await getDeveloperSessions();
        if (!active(current)) return;
        dialog.close();
        sessions.open({thread: {id: row.threadId, title: row.title}});
      } catch (error) { failure(current, error); }
    }
    for (const row of record.deliveries ?? []) receipts.append(button('查看会话 · ' + row.title, () => openThread(row)));
    const picker = element('select');
    picker.setAttribute('aria-label', '接收反馈的开发会话');
    picker.append(new Option('选择开发会话', ''));
    const form = element('div', 'feedback-fold-body');
    const send = button('发送反馈引用', async () => {
      if (!picker.value) return;
      send.disabled = picker.disabled = true;
      try {
        await request(current, '/' + record.id + '/send', {threadId: picker.value});
        if (active(current)) openDetail(record.id, {agentId:current.agentId});
      } catch (error) { failure(current, error); }
      finally { send.disabled = !picker.value; picker.disabled = false; }
    });
    send.disabled = true;
    picker.onchange = () => { send.disabled = !picker.value; };
    let cursor;
    const more = button('更多会话', () => loadSessions(cursor));
    async function loadSessions(next) {
      more.disabled = true;
      try {
        const data = await api('developer/sessions' + (next ? '?' + new URLSearchParams({cursor:next}) : ''));
        if (!active(current)) return;
        for (const row of data.sessions) picker.append(new Option((row.busy ? '运行中 · ' : '') +
          row.title + ' · ' + shortDateTime(row.updatedAt), row.id));
        cursor = data.nextCursor;
        more.hidden = !cursor;
        if (picker.options.length === 1 && !cursor) notice('此项目还没有开发会话');
      } catch (error) { failure(current, error); more.hidden = false; more.textContent = '重新加载会话'; }
      finally { more.disabled = false; }
    }
    more.hidden = true;
    const choose = button('选择接收会话', () => {
      choose.hidden = true; form.hidden = false; void loadSessions(); picker.focus();
    });
    form.append(picker, more, send); form.hidden = true;
    panel.append(receipts, choose, form);
    return panel;
  }
  function openDetail(id, item) {
    const current = switchPage('detail', id);
    if (item?.agentId) current.agentId = item.agentId;
    let section, repair, sourcePanel, version, legacyPanel, legacySignature;
    async function load() {
      if (current.reading) return;
      current.reading = true;
      get('reload').hidden = true;
      try {
        const record = await request(current, '/' + encodeURIComponent(id));
        if (!active(current)) return;
        const job = record.processing ?? {};
        notice(feedbackStatus(record, true), job.status === 'failed');
        if (!section) {
          const workspaceName = scope.workspaces?.find(w => w.id === scope.workspaceId)?.name ?? scope.workspaceName;
          const agentName = scope.agents?.find(a => a.id === current.agentId && a.workspaceId === scope.workspaceId)?.name ??
            scope.agentName ?? item?.agentName ?? record.agentName ?? current.agentId;
          get('target').textContent = [workspaceName, agentName, at({...record, toolName: record.capture?.toolName}),
            shortDateTime(record.createdAt)].filter(Boolean).join(' · ');
          section = element('div', 'feedback-job');
          results.replaceChildren(element('blockquote', 'feedback-text', record.text), section);
        }
        if (!current.handoff) { current.handoff = handoffPanel(current, record); section.before(current.handoff); }
        if (record.goal) {
          if (!repair) { repair = mountRepairProcess(); section.after(repair.node); }
          repair.update(record.goal, job);
        } else if (repair) {
          repair.node.remove();
          repair = undefined;
        }
        const captureVersion = record.completion?.at ?? null;
        if (!sourcePanel || captureVersion !== version) {
          const next = captureSection(current, record);
          if (sourcePanel) {
            const wasOpen = sourcePanel.open, focus = sourcePanel.contains(document.activeElement);
            sourcePanel.replaceWith(next);
            next.open = wasOpen;
            if (focus) next.querySelector('summary').focus({preventScroll: true});
          } else results.append(next);
          sourcePanel = next;
          version = captureVersion;
        }
        const historic = record.legacyCandidate;
        if (historic?.changes?.length) {
          const updated = JSON.stringify(historic);
          if (updated !== legacySignature) {
            legacySignature = updated;
            if (!legacyPanel) {
              legacyPanel = element('details', 'feedback-legacy');
              section.after(legacyPanel);
            }
            const contents = element('div', 'feedback-fold-body');
            if (historic.processing?.summary) contents.append(element('p', 'feedback-summary', historic.processing.summary));
            contents.append(patchFiles(historic), button('下载历史补丁', () => savePatch({...historic, id: record.id + '-legacy'})));
            legacyPanel.replaceChildren(element('summary', '', '历史候选补丁'), contents);
          }
        } else if (legacyPanel) {
          legacyPanel.remove();
          legacyPanel = legacySignature = undefined;
        }
        const signature = JSON.stringify([job, Boolean(record.goal), record.patchPath, record.changes]);
        if (signature !== current.signature) {
          current.signature = signature;
          section.replaceChildren();
          if (job.summary && job.summary !== feedbackStatus(record)) section.append(element('p', 'feedback-summary', job.summary));
          if (record.changes?.length) {
            const files = element('details', 'feedback-changes');
            files.append(element('summary', '', '修改的文件（' + record.changes.length + '）'), patchFiles(record));
            const actions = element('div', 'feedback-patch-actions');
            actions.append(button('下载补丁', () => savePatch(record)));
            if (record.patchPath) {
              actions.append(button('在开发会话中打开', async () => {
                try {
                  const sessions = await getDeveloperSessions();
                  if (!active(current)) return;
                  sessions.open({reference: record.patchPath, text:
                    '请核对反馈 ' + record.id + ' 的候选改动。补丁文件位于本项目的 ' + record.patchPath +
                    '。请对照当前源码，测试后合入适用的修改。'});
                  opener = undefined;
                  dialog.close();
                } catch (error) { failure(current, error); }
              }));
            }
            files.append(actions);
            section.append(files);
          }
        }
        if (pending(job.status) || legacyFailure(record) || (!record.completion && record.capture?.status === 'running')) poll(current, load);
      } catch (error) { failure(current, error, load); }
      finally { current.reading = false; }
    }
    current.refresh = load;
    notice('正在读取反馈…');
    get('title').focus({preventScroll: true});
    void load();
  }

  function clearPage() {
    clearTimeout(timer);
    page = scope = undefined;
    results.replaceChildren();
    get('target').textContent = '';
    text.value = '';
  }
  get('history').onclick = () => openList();
  get('back').onclick = () => openList({restoreId: page?.id});
  get('close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearPage();
    if (opener?.isConnected && opener.checkVisibility()) opener.focus({preventScroll: true});
    opener = undefined;
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden && dialog.open) void page?.refresh?.();
  });
  function close() {
    if (dialog.open) dialog.close();
    clearPage();
  }
  return {
    open(context, source) {
      scope = context;
      opener = source;
      if (!dialog.open) dialog.showModal();
      if (context.turnId != null) openCompose();
      else openList();
    },
    close,
    reset() { close(); drafts.clear(); },
  };
}

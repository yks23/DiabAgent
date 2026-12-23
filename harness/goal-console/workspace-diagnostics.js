function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = value;
  return node;
}

const checkState = {ok: '正常', warning: '需留意', error: '异常', unknown: '未知'};
const receiptState = {succeeded: '成功回执', failed: '失败回执', pending: '回执待定', unknown: '回执状态未知'};

export function mountConnectionDiagnostics({api, tools, timestamp, signedOut}) {
  const get = name => document.getElementById('diagnostic-' + name);
  const dialog = document.getElementById('connection-diagnostic');
  const results = get('results'), status = get('status');
  const retry = get('retry'), copy = get('copy');
  let current;

  function checksView(checks, lines) {
    const list = element('ul', 'diagnostic-checks');
    for (const check of checks) {
      const item = element('li');
      const title = element('div', 'diagnostic-check-title');
      const state = element('span', 'diagnostic-state', checkState[check.status] ?? checkState.unknown);
      state.dataset.state = check.status;
      title.append(element('strong', '', check.label), state);
      item.append(title);
      lines.push(check.label + ' · ' + state.textContent);
      if (check.reading && Number.isFinite(check.reading.value)) {
        const reading = [check.reading.value, check.reading.unit].filter(v => v != null).join(' ');
        item.append(element('p', 'diagnostic-reading', reading));
        lines.push(reading);
      }
      const description = [check.detail, check.at && timestamp(check.at)].filter(Boolean).join(' · ');
      if (description) {
        item.append(element('p', 'diagnostic-detail', description));
        lines.push(description);
      }
      list.append(item);
    }
    return list;
  }

  function operationsView(operations, lines, receiptsAvailable) {
    const group = element('div', 'diagnostic-operations');
    for (const operation of operations) {
      const name = tools[operation.tool] ?? operation.tool;
      const authorized = operation.authorizedAgents ?? [];
      const grant = authorized.some(agent => agent.enabled !== false) ? '助手已授权' :
        authorized.length ? '已授权的助手已暂停' : operation.allowed ? '可授权' : '未开放';
      const receipt = operation.receipt;
      const evidence = receipt ? (receiptState[receipt.status] ?? receiptState.unknown) :
        receiptsAvailable ? '未见近期回执' : '回执未查证';
      const row = element('details');
      const toggle = element('summary');
      toggle.append(element('strong', '', name), element('span', '', grant + ' · ' + evidence));
      row.append(toggle);
      lines.push(name + ' · ' + grant + ' · ' + evidence);
      const names = authorized.map(agent => agent.name + (agent.enabled === false ? '（已暂停）' : ''));
      const detail = [
        names.length ? '已授权助手　' + names.join('、') : '还没有已授权的助手',
        receipt?.at && (receipt.timeKind === 'submitted' ? '工作区提交时间　' : '回执时间　') + timestamp(receipt.at),
        operation.lastSuccessAt && (receipt?.status !== 'succeeded' || receipt.at !== operation.lastSuccessAt) && '上次成功回执　' + timestamp(operation.lastSuccessAt),
        operation.receiptScope,
      ].filter(Boolean);
      for (const line of detail) row.append(element('p', 'diagnostic-detail', line));
      lines.push(...detail);
      group.append(row);
    }
    return group;
  }

  async function run() {
    const context = current;
    if (!context || context.busy) return;
    context.busy = true;
    context.report = '';
    retry.disabled = true;
    copy.hidden = true;
    copy.textContent = '复制报告';
    results.replaceChildren();
    results.hidden = true;
    status.classList.remove('error');
    status.textContent = '正在读取设备状态和回执…';
    try {
      const response = await api(context.route, context.payload);
      if (current !== context || !dialog.open) return;
      const checked = '检测时间　' + timestamp(response.checkedAt) + '（北京时间）';
      const lines = [get('target').textContent, checked, response.summary, '读取检查'];
      const content = [
        element('p', 'diagnostic-time', checked),
        element('h3', '', '读取检查'), checksView(response.checks, lines),
      ];
      if (response.operations.length) {
        lines.push('设备操作');
        const readable = response.checks.some(check => check.id === 'receipts' && check.status === 'ok');
        content.push(element('h3', '', '设备操作'), operationsView(response.operations, lines, readable));
      }
      status.textContent = response.summary;
      results.replaceChildren(...content);
      results.hidden = false;
      context.report = lines.filter(Boolean).join('\n');
      copy.hidden = false;
    } catch (error) {
      if (current !== context || !dialog.open) return;
      if (error.status === 401) { signedOut(); return; }
      status.classList.add('error');
      status.textContent = error.message || '诊断失败，请重试';
    } finally {
      context.busy = false;
      if (current === context) retry.disabled = false;
    }
  }

  function reset() {
    current = undefined;
    results.replaceChildren();
    results.hidden = true;
    status.textContent = '';
    get('target').textContent = '';
    copy.hidden = true;
  }
  retry.onclick = run;
  get('close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    const opener = current?.opener;
    reset();
    if (opener?.isConnected && opener.checkVisibility()) opener.focus({preventScroll: true});
  });
  copy.onclick = async () => {
    const context = current;
    if (!context?.report) return;
    try {
      await navigator.clipboard.writeText(context.report);
      if (current === context) copy.textContent = '已复制';
    } catch {
      if (current !== context) return;
      const text = element('textarea', 'diagnostic-copy-text');
      text.readOnly = true;
      text.setAttribute('aria-label', '可复制的诊断报告');
      text.rows = 5;
      text.value = context.report;
      results.append(text);
      copy.hidden = true;
      text.focus();
      text.select();
    }
  };
  return {
    open(context) {
      current = context;
      get('target').textContent = context.target;
      if (!dialog.open) dialog.showModal();
      dialog.scrollTop = 0;
      void run();
    },
    close() {
      if (dialog.open) dialog.close();
      reset();
    },
  };
}

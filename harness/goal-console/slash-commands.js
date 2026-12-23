export const SLASH_COMMANDS = [
  {name: 'goal', usage: '/goal <目标内容 | clear>', desc: '设定持续控糖阶段目标（立即生效并常驻顶部）', icon: '🎯', takesArg: true},
  {name: 'clear', usage: '/clear', desc: '清空上下文开启全新会话（原历史自动归档保留）', icon: '✨', takesArg: false},
  {name: 'compact', usage: '/compact', desc: '立即压缩当前上下文，释放空间并保留关键记忆', icon: '🗜️', takesArg: false},
  {name: 'refresh', usage: '/refresh', desc: '平滑重载当前助手配置、权限并刷新设备数据', icon: '↻', takesArg: false},
  {name: 'status', usage: '/status', desc: '即时查看血糖、设备行为画像、提示词版本与复查', icon: '📊', takesArg: false},
  {name: 'alarm', usage: '/alarm [test | ack]', desc: '发送测试告警或确认当前工作区未读告警', icon: '🔔', takesArg: true},
  {name: 'help', usage: '/help', desc: '显示全部斜杠命令说明', icon: '？', takesArg: false},
];

export function parseSlashCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-z][a-z0-9_-]{0,24})(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!SLASH_COMMANDS.some(c => c.name === name)) return null;
  return {command: name, args: (match[2] ?? '').trim()};
}

export function mountSlashPalette({input, paletteEl, triggerBtn, onRunCommand}) {
  if (!input || !paletteEl) return {close() {}, isOpen: () => false};
  let items = [];
  let activeIndex = 0;
  let open = false;

  function close() {
    open = false;
    paletteEl.hidden = true;
    paletteEl.replaceChildren();
    items = [];
    activeIndex = 0;
  }

  function pick(cmd) {
    close();
    if (cmd.takesArg) {
      input.value = '/' + cmd.name + ' ';
      input.focus();
      input.dispatchEvent(new Event('input', {bubbles: true}));
    } else {
      input.value = '/' + cmd.name;
      input.dispatchEvent(new Event('input', {bubbles: true}));
      onRunCommand?.(cmd.name, '');
    }
  }

  function render() {
    if (!items.length) { close(); return; }
    open = true;
    paletteEl.hidden = false;
    paletteEl.replaceChildren(...items.map((cmd, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slash-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === activeIndex));
      const icon = document.createElement('span');
      icon.className = 'slash-icon';
      icon.textContent = cmd.icon;
      const main = document.createElement('span');
      main.className = 'slash-main';
      const usage = document.createElement('strong');
      usage.textContent = cmd.usage;
      const desc = document.createElement('small');
      desc.textContent = cmd.desc;
      main.append(usage, desc);
      btn.append(icon, main);
      btn.onmousedown = e => { e.preventDefault(); pick(cmd); };
      return btn;
    }));
  }

  function updateFromInput() {
    const val = input.value;
    if (!val.startsWith('/') || /\s/.test(val)) { close(); return; }
    const query = val.slice(1).toLowerCase();
    items = SLASH_COMMANDS.filter(c => c.name.startsWith(query) || c.desc.toLowerCase().includes(query));
    activeIndex = Math.min(activeIndex, Math.max(0, items.length - 1));
    render();
  }

  input.addEventListener('input', updateFromInput);
  input.addEventListener('keydown', e => {
    if (!open) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % items.length;
      render();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + items.length) % items.length;
      render();
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) {
      if (items[activeIndex]) {
        e.preventDefault();
        e.stopImmediatePropagation();
        pick(items[activeIndex]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  triggerBtn?.addEventListener('click', () => {
    if (open) { close(); return; }
    items = [...SLASH_COMMANDS];
    activeIndex = 0;
    render();
    input.focus();
  });

  document.addEventListener('click', e => {
    if (!open) return;
    if (!paletteEl.contains(e.target) && e.target !== input && e.target !== triggerBtn) close();
  });

  return {close, isOpen: () => open};
}

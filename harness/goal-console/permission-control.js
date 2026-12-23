// Coding-agent-style bottom-right permission mode switcher (Read-only / Safe / Auto / Turbo).

const SAFE_TOOLS = new Set(['aaps_record_carbs', 'aaps_temp_target']);
const RESTRICTED_TOOLS = new Set(['aaps_update_safety_limits', 'aaps_update_profile']);

export const PERMISSION_MODES = Object.freeze([
  {
    id: 'readonly',
    shortLabel: '只读',
    label: '只读观察',
    badge: 'Plan',
    desc: '仅分析与提醒，绝不下发任何设备指令',
  },
  {
    id: 'safe',
    shortLabel: '记碳/目标',
    label: '安全辅助',
    badge: 'Safe',
    desc: '仅可记录碳水与临时目标，不动胰岛素剂量',
  },
  {
    id: 'auto',
    shortLabel: '自动调泵',
    label: '自动调泵',
    badge: 'Auto',
    desc: '允许大剂量、临时基础率、临时目标与记碳水',
  },
  {
    id: 'turbo',
    shortLabel: '完全托管',
    label: '完全托管',
    badge: 'Turbo',
    desc: '开放该工作区全部设备操作（含安全参数与配置文件）',
  },
]);

function sameToolSet(a, b) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every(item => set.has(item));
}

export function toolsForPreset(presetId, availableTools = []) {
  const avail = [...new Set(availableTools || [])];
  if (presetId === 'readonly') return [];
  if (presetId === 'safe') return avail.filter(t => SAFE_TOOLS.has(t));
  if (presetId === 'auto') return avail.filter(t => !RESTRICTED_TOOLS.has(t));
  if (presetId === 'turbo') return avail;
  return avail;
}

export function classifyPermissionMode(currentTools = [], availableTools = []) {
  const cur = [...new Set(currentTools || [])];
  const avail = [...new Set(availableTools || [])];
  if (!cur.length) return {...PERMISSION_MODES[0], count: 0};

  const hasSafetyLimitOption = avail.some(t => RESTRICTED_TOOLS.has(t));
  const turboTools = toolsForPreset('turbo', avail);
  const autoTools = toolsForPreset('auto', avail);
  const safeTools = toolsForPreset('safe', avail);

  if (hasSafetyLimitOption && sameToolSet(cur, turboTools)) {
    return {...PERMISSION_MODES[3], count: cur.length};
  }
  if (autoTools.length && sameToolSet(cur, autoTools)) {
    return {...PERMISSION_MODES[2], count: cur.length};
  }
  if (!hasSafetyLimitOption && turboTools.length && sameToolSet(cur, turboTools)) {
    return {...PERMISSION_MODES[2], count: cur.length};
  }
  if (safeTools.length && sameToolSet(cur, safeTools)) {
    return {...PERMISSION_MODES[1], count: cur.length};
  }
  return {
    id: 'custom',
    shortLabel: `自定义(${cur.length})`,
    label: `自定义权限（${cur.length} 项）`,
    badge: 'Custom',
    desc: '已按自定义工具列表授权',
    count: cur.length,
  };
}

export function mountPermissionControl({button, popover, onSelectPreset, onOpenAdvanced}) {
  if (!button || !popover) return {sync: () => {}, close: () => {}};

  let currentAgent = null;
  let busy = false;
  let open = false;

  const labelEl = button.querySelector('.perm-label');

  function close() {
    open = false;
    popover.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  }

  function availablePresets(agent) {
    const avail = agent?.availableDeviceTools ?? agent?.deviceTools ?? [];
    const hasSafety = avail.includes(SAFETY_LIMIT_TOOL);
    const hasSafe = avail.some(t => SAFE_TOOLS.has(t));
    const hasAuto = avail.some(t => t !== SAFETY_LIMIT_TOOL);
    const list = [PERMISSION_MODES[0]];
    if (hasSafe && avail.length > toolsForPreset('safe', avail).length) list.push(PERMISSION_MODES[1]);
    if (hasAuto) list.push(PERMISSION_MODES[2]);
    if (hasSafety) list.push(PERMISSION_MODES[3]);
    return list;
  }

  function renderPopover() {
    popover.replaceChildren();
    if (!currentAgent) return;
    const avail = currentAgent.availableDeviceTools ?? currentAgent.deviceTools ?? [];
    const active = classifyPermissionMode(currentAgent.deviceTools ?? [], avail);
    const editable = currentAgent.permissionsEditable === true;

    const head = document.createElement('div');
    head.className = 'perm-pop-head';
    head.textContent = editable ? '助手操作权限' : '当前工作区为只读模式';
    popover.append(head);

    if (editable && avail.length) {
      for (const preset of availablePresets(currentAgent)) {
        const tools = toolsForPreset(preset.id, avail);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'perm-pop-item';
        item.dataset.mode = preset.id;
        item.setAttribute('role', 'menuitemradio');
        const isSelected = active.id === preset.id;
        item.setAttribute('aria-checked', String(isSelected));
        if (isSelected) item.classList.add('is-active');

        const titleRow = document.createElement('span');
        titleRow.className = 'perm-pop-title';
        const name = document.createElement('strong');
        name.textContent = preset.label;
        const tag = document.createElement('span');
        tag.className = 'perm-pop-tag';
        tag.textContent = tools.length ? `${tools.length} 项` : '0 写入';
        const check = document.createElement('span');
        check.className = 'perm-pop-check';
        check.textContent = isSelected ? '✓' : '';
        titleRow.append(name, tag, check);

        const desc = document.createElement('small');
        desc.textContent = preset.desc;

        item.append(titleRow, desc);
        item.onclick = async () => {
          if (busy) return;
          close();
          if (isSelected) return;
          busy = true;
          button.disabled = true;
          try {
            await onSelectPreset?.(preset, tools);
          } finally {
            busy = false;
            sync(currentAgent);
          }
        };
        popover.append(item);
      }
    } else {
      const note = document.createElement('p');
      note.className = 'perm-pop-note';
      note.textContent = avail.length
        ? '该助手的设备权限由固定配置管理，无法在此切换。'
        : '该工作区未开通可写设备中转站，仅支持只读监测。';
      popover.append(note);
    }

    if (onOpenAdvanced) {
      const hr = document.createElement('hr');
      hr.className = 'perm-pop-sep';
      const adv = document.createElement('button');
      adv.type = 'button';
      adv.className = 'perm-pop-advanced';
      adv.textContent = '自定义细项与巡检周期…';
      adv.onclick = () => {
        close();
        onOpenAdvanced(currentAgent);
      };
      popover.append(hr, adv);
    }
  }

  function sync(agent) {
    currentAgent = agent ?? null;
    if (!currentAgent) {
      button.hidden = true;
      close();
      return;
    }
    button.hidden = false;
    const avail = currentAgent.availableDeviceTools ?? currentAgent.deviceTools ?? [];
    const active = classifyPermissionMode(currentAgent.deviceTools ?? [], avail);
    button.dataset.permMode = active.id;
    button.disabled = busy;
    if (labelEl) labelEl.textContent = active.shortLabel;
    button.title = `权限模式：${active.label}（${active.count} 项写入权限）· 点击切换`;
    button.setAttribute('aria-label', `权限模式：${active.label}`);
    if (open) renderPopover();
  }

  button.addEventListener('click', event => {
    event.stopPropagation();
    if (!currentAgent || busy) return;
    if (open) {
      close();
    } else {
      open = true;
      renderPopover();
      popover.hidden = false;
      button.setAttribute('aria-expanded', 'true');
    }
  });

  document.addEventListener('click', event => {
    if (open && !popover.contains(event.target) && !button.contains(event.target)) close();
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      close();
    }
  });

  return {sync, close};
}

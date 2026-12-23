const PERSONAL_TEMPLATES = [
  {
    label: '🍚 每日三餐补针',
    category: 'meal',
    title: '每日三餐补针疗法',
    trigger: '每天早餐、午餐、晚餐进食前、发餐照或报告饮食碳水时',
    protocol: `- **早餐**：提前 15 分钟注射，通常 1U 对应约 8g 碳水（稀饭/包子/面条升糖快，尽量提前打）。
- **午餐**：提前 10 分钟注射，按 1U 对应约 10g 碳水；若饭前血糖 > 8.5 顺带补校正。
- **晚餐**：高油高蛋白（炒菜/肉类多）时按「即时 60% + 方波 40% / 120 分钟」拆分，防餐后 3 小时二次反弹。
- **餐后复查**：餐后 60 分钟和 120 分钟复查，前 50 分钟正常餐峰不叠针。`,
  },
  {
    label: '🍜 常见单品打法',
    category: 'food',
    title: '常见主食与饮品专属打法',
    trigger: '吃面条、米粉、奶茶、水果或外卖固定餐品时',
    protocol: `- **一碗牛肉面/米粉（约 70g 碳水）**：提前 15 分钟即时打 60%，余下 40% 走 60–90 分钟方波。
- **半糖奶茶/含糖饮品（约 30–35g 碳水）**：吸收很快，先录碳水并即时全量覆盖，30 分钟复查。
- **水果加餐（15–20g 碳水）**：若当时血糖 < 6.0 且在效胰岛素充足可先不补；> 7.5 则按碳水比微补。`,
  },
  {
    label: '🍲 火锅/高脂大餐',
    category: 'food',
    title: '火锅/烧烤/高脂聚餐拆方波',
    trigger: '吃火锅、烧烤、披萨、炸鸡或大餐等高脂高蛋白慢吸收餐时',
    protocol: `1. 先用 \`aaps_record_carbs\` 录入估算主食/蘸料/饮品碳水（absorptionType 选 \`high_fat\`）。
2. 先打即时 50–60% 覆盖即刻碳水，其余 40–50% 拆 120–180 分钟方波。
3. 餐后 90 分钟、180 分钟重点复查，若 2–4 小时出现脂肪蛋白尾波再小剂量补针。`,
  },
  {
    label: '⚽ 踢球/运动日',
    category: 'exercise',
    title: '踢球 / 高强度运动防低糖疗法',
    trigger: '准备踢球、跑步、健身或剧烈有氧运动前中后',
    protocol: `1. **运动前 45 分钟**：同步约束到黑板，未来 3 小时不自动追加校正大剂量；闭环设 \`ACTIVITY\` 临时目标，开环基础率降至 40%。
2. **上场前血糖**：理想起跑线 7.5–9.5 mmol/L；若 < 6.5 且仍有在效胰岛素，先补 120–150ml 含糖饮料。
3. **运动后 4–8 小时**：敏感度上升，防夜间延迟低血糖，夜间基础率/纠偏偏保守。`,
  },
  {
    label: '🌙 夜间/黎明现象',
    category: 'night',
    title: '夜间控糖与黎明现象处理',
    trigger: '22:00 后睡前、夜间巡检或清晨 04:00–07:30 血糖上飘时',
    protocol: `- **睡前安全线**：睡前血糖 < 5.5 且 IOB > 1U 时重点加密复查，防夜间低糖。
- **黎明上飘**：清晨 05:00 后若无进食仍稳步升破 8.0，优先微幅上调基础率或小剂量纠偏，不叫醒患者。`,
  },
  {
    label: '📝 空白自定义',
    category: 'other',
    title: '',
    trigger: '',
    protocol: `- 适用场景：\n- 提前打针/拆分规则：\n- 复查与注意事项：`,
  },
];

const GLOBAL_TEMPLATES = [
  {
    label: '⚽ 踢球/运动日',
    id: 'football-day',
    description: '患者踢球或剧烈运动前、中、后的个性化控糖策略。当患者提及踢球或高强度有氧运动时使用。',
    body: `# 踢球 / 高强度运动日策略

1. **赛前 45 分钟**：同步约束到黑板（未来 3 小时不自动追加校正大剂量）；闭环模式设 \`activity\` 临时目标 120–180 分钟，开环模式降基础率至 40%。
2. **赛前起跑线**：理想上场血糖 \`7.5–9.5 mmol/L\`；若 \`< 6.5\` 且仍有 IOB，先建议喝 120–150ml 含糖饮料再上场。
3. **赛后 4–8 小时**：胰岛素敏感度明显升高，需保守追加并设好低阈值唤醒防延迟低血糖。`,
  },
  {
    label: '🍲 火锅/高脂聚餐',
    id: 'high-fat-meal',
    description: '火锅、烧烤、披萨等高脂高蛋白慢吸收聚餐的延迟控糖策略。当患者提及吃火锅、烧烤、炸鸡或大餐时使用。',
    body: `# 高脂高蛋白聚餐策略

1. **先记碳水**：立刻调用 \`aaps_record_carbs\` 录入估算主食/蘸料/饮品碳水。
2. **防二段高糖**：优先采用即时 50–60% + 方波 40–50%/120–180 分钟拆分给药，避免前低后高。
3. **复查节奏**：餐后 90 分钟与 180 分钟重点复查，若后段持续抬头及时跟进小步校正或临时基础率。`,
  },
  {
    label: '📝 空白自定义',
    id: '',
    description: '',
    body: `# 自定义场景策略\n\n- 适用场景：\n- 推荐动作：\n- 注意事项：`,
  },
];

const CATEGORY_LABELS = {
  meal: '三餐补针',
  food: '单品外食',
  basal: '基础率时段',
  dosing: '用量校准',
  exercise: '运动日',
  night: '夜间/黎明',
  special: '特殊日',
  other: '其他疗法',
  core: '核心技能',
  custom: '全局自定义',
  knowledge: '知识库',
};

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

export function mountSkillsPanel({dialog, api, isAdmin, getWorkspace}) {
  const titleEl = dialog.querySelector('#skills-dialog-title');
  const subtitleEl = dialog.querySelector('#skills-dialog-subtitle');
  const tabPersonal = dialog.querySelector('#skills-tab-personal');
  const tabGlobal = dialog.querySelector('#skills-tab-global');
  const listEl = dialog.querySelector('#skills-list');
  const statusEl = dialog.querySelector('#skills-status');
  const errorEl = dialog.querySelector('#skills-error');
  const editorWrap = dialog.querySelector('#skills-editor-wrap');
  const form = dialog.querySelector('#skills-editor-form');
  const idField = dialog.querySelector('#skill-edit-id-field');
  const idLabel = dialog.querySelector('#skill-edit-id-label');
  const idInput = dialog.querySelector('#skill-edit-id');
  const catField = dialog.querySelector('#skill-edit-category-field');
  const catSelect = dialog.querySelector('#skill-edit-category');
  const descLabel = dialog.querySelector('#skill-edit-desc-label');
  const descInput = dialog.querySelector('#skill-edit-desc');
  const bodyLabel = dialog.querySelector('#skill-edit-body-label');
  const bodyInput = dialog.querySelector('#skill-edit-body');
  const saveBtn = dialog.querySelector('#skill-edit-save');
  const cancelBtn = dialog.querySelector('#skill-edit-cancel');
  const newBtn = dialog.querySelector('#skills-new-btn');
  const templatesEl = dialog.querySelector('#skills-templates');
  const closeBtn = dialog.querySelector('#close-skills');

  let mode = 'personal'; // 'personal' | 'global'
  let personalSkills = [];
  let globalSkills = [];
  let editingId = null;

  const setError = msg => { errorEl.textContent = msg || ''; };
  const setStatus = msg => { statusEl.textContent = msg || ''; };
  const currentWs = () => (typeof getWorkspace === 'function' ? getWorkspace() : null);

  function closeEditor() {
    editingId = null;
    editorWrap.hidden = true;
    setError('');
  }

  function renderTemplates() {
    const list = mode === 'personal' ? PERSONAL_TEMPLATES : GLOBAL_TEMPLATES;
    templatesEl.replaceChildren(
      el('span', 'skills-tpl-label', '快速模板：'),
      ...list.map(tpl => {
        const btn = el('button', 'btn-chip', tpl.label);
        btn.type = 'button';
        btn.onclick = () => {
          if (mode === 'personal') {
            idInput.value = tpl.title;
            if (catSelect) catSelect.value = tpl.category || 'meal';
            descInput.value = tpl.trigger;
            bodyInput.value = tpl.protocol;
          } else {
            idInput.value = tpl.id;
            descInput.value = tpl.description;
            bodyInput.value = tpl.body;
          }
        };
        return btn;
      }),
    );
  }

  function openEditor(skill = null) {
    renderTemplates();
    if (mode === 'personal') {
      editingId = skill ? skill.id : '';
      if (idLabel) idLabel.textContent = '疗法名称（中文即可，如：每日三餐补针疗法）';
      idInput.placeholder = '例如：每日三餐补针疗法、早饭包子打法、火锅拆方波';
      idInput.readOnly = false;
      idInput.maxLength = 60;
      idInput.value = skill?.title || '';
      if (catField) catField.hidden = false;
      if (catSelect) catSelect.value = skill?.category || 'meal';
      if (descLabel) descLabel.textContent = '什么时候使用这条疗法（触发时机）';
      descInput.placeholder = '例如：每天早/午/晚餐前、发餐照或报碳水时';
      descInput.value = skill?.trigger || '';
      if (bodyLabel) bodyLabel.textContent = '具体执行规则（提前多久打、碳水比、拆分比例、复查节奏）';
      bodyInput.placeholder = '例如：早餐提前 15 分钟按 1U:8g 打；晚餐油大先打 60% 即时 + 40% 两小时方波…';
      bodyInput.value = skill?.protocol || '';
      saveBtn.textContent = '保存个人疗法';
    } else {
      editingId = skill ? skill.id : '';
      if (idLabel) idLabel.textContent = 'Skill 标识（小写字母/数字/短横线）';
      idInput.placeholder = '例如：football-day 或 high-fat-meal';
      idInput.readOnly = Boolean(skill);
      idInput.maxLength = 48;
      idInput.value = skill?.id || '';
      if (catField) catField.hidden = true;
      if (descLabel) descLabel.textContent = '触发场景与简介（供助手决定何时加载）';
      descInput.placeholder = '例如：患者踢球或剧烈运动前中后的防低糖策略';
      descInput.value = skill?.description || '';
      if (bodyLabel) bodyLabel.textContent = 'SOP 策略正文（Markdown）';
      bodyInput.placeholder = '写明判断条件、推荐动作与注意事项…';
      bodyInput.value = skill?.body || '';
      saveBtn.textContent = '保存并热加载';
    }
    templatesEl.hidden = Boolean(skill);
    editorWrap.hidden = false;
    setError('');
    (skill && mode === 'global' ? descInput : idInput).focus();
  }

  function syncModeChrome() {
    const ws = currentWs();
    const isPersonal = mode === 'personal';
    if (tabPersonal) {
      tabPersonal.setAttribute('aria-selected', String(isPersonal));
      tabPersonal.classList.toggle('is-active', isPersonal);
      tabPersonal.hidden = !ws;
    }
    if (tabGlobal) {
      tabGlobal.setAttribute('aria-selected', String(!isPersonal));
      tabGlobal.classList.toggle('is-active', !isPersonal);
    }
    if (titleEl) {
      titleEl.textContent = isPersonal
        ? `个人疗法（${ws?.name || '当前工作区'} 专属 Skill）`
        : '系统与全局技能（Skills）';
    }
    if (subtitleEl) {
      subtitleEl.textContent = isPersonal
        ? '记下你每天三餐怎么补针、常见食物或运动打法，助手每次决策都会自动遵循；也可直接在对话里让助手帮你记。'
        : '所有工作区共享的系统内置 SOP 与全局扩展 Skill。';
    }
    const canManage = isPersonal ? Boolean(ws) : isAdmin();
    newBtn.hidden = !canManage;
    newBtn.textContent = isPersonal ? '＋ 记录新疗法' : '＋ 新建全局 Skill';
  }

  function renderPersonalList() {
    const ws = currentWs();
    if (!ws) {
      listEl.replaceChildren(el('p', 'muted-note', '请先选择一个工作区后再管理个人疗法。'));
      return;
    }
    if (!personalSkills.length) {
      const empty = el('div', 'skills-empty-box');
      empty.append(
        el('p', 'skills-empty-title', '还没有记录个人疗法'),
        el('p', 'muted-note', '点右上角「＋ 记录新疗法」选一个三餐/食物模板，或直接在对话里对助手说：“以后我每天早饭提前 15 分钟打 3.5U，记成我的疗法”。'),
      );
      listEl.replaceChildren(empty);
      return;
    }
    const cards = personalSkills.map(s => {
      const card = el('article', 'skill-card' + (s.enabled !== false ? '' : ' is-disabled'));
      const head = el('div', 'skill-card-head');
      const titleWrap = el('div', 'skill-card-titles');
      titleWrap.append(
        el('strong', 'skill-card-name is-personal', s.title),
        el('span', `skill-badge is-${s.category || 'other'}`, CATEGORY_LABELS[s.category] || '个人疗法'),
      );
      if (s.source === 'agent') {
        titleWrap.append(el('span', 'skill-badge is-agent-saved', '助手已记录'));
      }
      const controls = el('div', 'skill-card-controls');
      const toggleLabel = el('label', 'skill-switch');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = s.enabled !== false;
      cb.setAttribute('aria-label', `启用或停用 ${s.title}`);
      cb.onchange = async () => {
        cb.disabled = true;
        setError('');
        try {
          const res = await api(`native-workspaces/${encodeURIComponent(ws.id)}/therapy-skills/${encodeURIComponent(s.id)}/toggle`, {enabled: cb.checked});
          personalSkills = Array.isArray(res?.skills) ? res.skills : personalSkills;
          setStatus(`已${cb.checked ? '启用' : '停用'}「${s.title}」，助手下轮立即生效`);
          renderPersonalList();
        } catch (err) {
          cb.checked = !cb.checked;
          setError(err.message);
        } finally {
          cb.disabled = false;
        }
      };
      toggleLabel.append(cb, el('span', 'skill-switch-track'));
      controls.append(toggleLabel);

      const editBtn = el('button', 'btn-chip', '编辑');
      editBtn.type = 'button';
      editBtn.onclick = () => openEditor(s);
      controls.append(editBtn);

      const delBtn = el('button', 'btn-chip danger-chip', '删除');
      delBtn.type = 'button';
      delBtn.onclick = async () => {
        if (!confirm(`确定删除个人疗法「${s.title}」吗？`)) return;
        setError('');
        try {
          const res = await api(`native-workspaces/${encodeURIComponent(ws.id)}/therapy-skills/${encodeURIComponent(s.id)}/delete`, {});
          personalSkills = Array.isArray(res?.skills) ? res.skills : personalSkills.filter(x => x.id !== s.id);
          setStatus(`已删除「${s.title}」`);
          if (editingId === s.id) closeEditor();
          renderPersonalList();
        } catch (err) { setError(err.message); }
      };
      controls.append(delBtn);

      head.append(titleWrap, controls);
      const triggerEl = el('p', 'skill-card-desc', s.trigger ? `触发时机：${s.trigger}` : '');
      const bodyPreview = el('pre', 'skill-preview', s.protocol);
      card.append(head, ...(s.trigger ? [triggerEl] : []), bodyPreview);
      return card;
    });
    listEl.replaceChildren(...cards);
  }

  function renderGlobalList() {
    const canManage = isAdmin();
    if (!globalSkills.length) {
      listEl.replaceChildren(el('p', 'muted-note', '暂无可用全局 Skill。'));
      return;
    }
    const cards = globalSkills.map(s => {
      const card = el('article', 'skill-card' + (s.enabled ? '' : ' is-disabled'));
      const head = el('div', 'skill-card-head');
      const titleWrap = el('div', 'skill-card-titles');
      titleWrap.append(
        el('strong', 'skill-card-name', s.name),
        el('span', `skill-badge is-${s.category}`, CATEGORY_LABELS[s.category] || s.category),
      );
      const controls = el('div', 'skill-card-controls');
      if (s.editable && canManage) {
        const toggleLabel = el('label', 'skill-switch');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = s.enabled;
        cb.setAttribute('aria-label', `启用或停用 ${s.name}`);
        cb.onchange = async () => {
          cb.disabled = true;
          setError('');
          try {
            await api(`skills/${encodeURIComponent(s.id)}/toggle`, {enabled: cb.checked});
            setStatus(`已${cb.checked ? '启用' : '停用'} ${s.name}（运行中助手已自动热加载）`);
            await refresh();
          } catch (err) {
            cb.checked = !cb.checked;
            setError(err.message);
          } finally {
            cb.disabled = false;
          }
        };
        toggleLabel.append(cb, el('span', 'skill-switch-track'));
        controls.append(toggleLabel);

        const editBtn = el('button', 'btn-chip', '编辑');
        editBtn.type = 'button';
        editBtn.onclick = () => openEditor(s);
        controls.append(editBtn);

        if (s.deletable) {
          const delBtn = el('button', 'btn-chip danger-chip', '删除');
          delBtn.type = 'button';
          delBtn.onclick = async () => {
            if (!confirm(`确定删除全局 Skill「${s.name}」吗？`)) return;
            setError('');
            try {
              await api(`skills/${encodeURIComponent(s.id)}/delete`, {});
              setStatus(`已删除 ${s.name}`);
              if (editingId === s.id) closeEditor();
              await refresh();
            } catch (err) { setError(err.message); }
          };
          controls.append(delBtn);
        }
      } else {
        const viewBtn = el('button', 'btn-chip', '查看');
        viewBtn.type = 'button';
        viewBtn.onclick = () => {
          const pre = card.querySelector('.skill-preview');
          if (pre) { pre.hidden = !pre.hidden; return; }
          const bodyEl = el('pre', 'skill-preview', s.body);
          card.append(bodyEl);
        };
        controls.append(viewBtn);
      }
      head.append(titleWrap, controls);
      card.append(head, el('p', 'skill-card-desc', s.description));
      return card;
    });
    listEl.replaceChildren(...cards);
  }

  async function refresh() {
    setError('');
    syncModeChrome();
    try {
      if (mode === 'personal') {
        const ws = currentWs();
        if (!ws) { personalSkills = []; renderPersonalList(); return; }
        const data = await api(`native-workspaces/${encodeURIComponent(ws.id)}/therapy-skills`);
        personalSkills = Array.isArray(data?.skills) ? data.skills : [];
        renderPersonalList();
      } else {
        const data = await api('skills');
        globalSkills = Array.isArray(data?.skills) ? data.skills : [];
        renderGlobalList();
      }
    } catch (err) {
      setError(err.message);
    }
  }

  function switchMode(nextMode) {
    mode = nextMode === 'global' || !currentWs() ? 'global' : 'personal';
    closeEditor();
    setStatus(mode === 'personal'
      ? '本工作区独享，保存后助手每次唤醒/餐前判断都会自动遵循。'
      : '保存或开关后，所有运行中的助手会自动热加载，无需重启。');
    void refresh();
  }

  tabPersonal?.addEventListener('click', () => switchMode('personal'));
  tabGlobal?.addEventListener('click', () => switchMode('global'));
  newBtn.onclick = () => openEditor(null);
  cancelBtn.onclick = () => closeEditor();
  closeBtn.onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    saveBtn.disabled = true;
    setError('');
    try {
      if (mode === 'personal') {
        const ws = currentWs();
        if (!ws) throw Error('未选择工作区');
        const title = idInput.value.trim();
        const category = catSelect?.value || 'meal';
        const trigger = descInput.value.trim();
        const protocol = bodyInput.value.trim();
        const res = await api(`native-workspaces/${encodeURIComponent(ws.id)}/therapy-skills`, {
          ...(editingId ? {id: editingId} : {}),
          title,
          category,
          trigger,
          protocol,
        });
        personalSkills = Array.isArray(res?.skills) ? res.skills : personalSkills;
        setStatus(`已保存个人疗法「${title}」，助手下轮立即按此执行`);
        closeEditor();
        renderPersonalList();
      } else {
        const id = idInput.value.trim().toLowerCase();
        const description = descInput.value.trim();
        const body = bodyInput.value.trim();
        await api('skills', {id, description, body});
        setStatus(`已保存 Skill「${id}」，运行中的助手已自动热加载`);
        closeEditor();
        await refresh();
      }
    } catch (err) {
      setError(err.message);
    } finally {
      saveBtn.disabled = false;
    }
  };

  return {
    async open(initialMode = 'personal') {
      mode = initialMode === 'global' || !currentWs() ? 'global' : 'personal';
      closeEditor();
      setStatus(mode === 'personal'
        ? '本工作区独享，保存后助手每次唤醒/餐前判断都会自动遵循。'
        : '保存或开关后，所有运行中的助手会自动热加载，无需重启。');
      if (!dialog.open) dialog.showModal();
      await refresh();
    },
  };
}

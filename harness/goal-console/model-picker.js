// The provider and model form a pair. Different APIs may publish the same model ID.
const levels = {none: '无', off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高'};
const pair = (provider, model) => JSON.stringify([provider, model]);

export function createModelPicker(root) {
  const modelInput = document.createElement('select');
  const effortInput = document.createElement('select');
  for (const [input, label] of [[modelInput, 'API 和模型'], [effortInput, '思考强度']]) {
    input.setAttribute('aria-label', label);
    root.append(input);
  }
  const choices = new Map();
  let scope, catalog, current, locked, signature;

  function render() {
    const groups = catalog?.groups?.filter(group => group.models.length) ?? [];
    const signatureNow = JSON.stringify([scope, groups, current, choices.get(scope), locked]);
    if (signatureNow === signature) return;
    signature = signatureNow;
    modelInput.replaceChildren();
    for (const group of groups) {
      const options = document.createElement('optgroup');
      options.label = group.name || group.id;
      for (const model of group.models) options.append(new Option((groups.length > 1 ? options.label + ' / ' : '') + (model.name || model.id), pair(group.id, model.id)));
      modelInput.append(options);
    }
    function locate(value) {
      const group = groups.find(item => item.id === value?.provider);
      const model = group?.models.find(item => item.id === value.model);
      if (model) return {group, model};
    }
    const wanted = choices.get(scope);
    const stored = locate(wanted);
    const chosen = locked ? null : stored;
    if (wanted && !stored && groups.length) choices.delete(scope);
    const active = chosen || locate(current);
    const missingCurrent = !active && current?.model && !locate(current);
    const group = active?.group ?? groups.find(item => item.id === catalog?.defaultProvider) ?? groups[0];
    const model = active?.model ?? group?.models.find(item => item.default) ?? group?.models[0];
    effortInput.replaceChildren();
    if (!model || missingCurrent) {
      const existing = new Option(current?.model || '默认模型', '', true, true);
      existing.disabled = true;
      modelInput.prepend(existing);
      modelInput.value = '';
      effortInput.append(new Option(levels[current?.effort] || current?.effort || '默认强度', ''));
    } else {
      modelInput.value = pair(group.id, model.id);
      const effort = chosen ? wanted.effort : active ? current.effort : model.defaultEffort;
      effortInput.append(new Option('默认强度', ''));
      for (const level of model.efforts ?? []) effortInput.append(new Option(levels[level] || level, level));
      effortInput.value = model.efforts?.includes(effort) ? effort : '';
    }
    modelInput.disabled = locked || !model;
    effortInput.disabled = locked || missingCurrent || !model?.efforts?.length;
    modelInput.title = locked ? '当前回合沿用已选模型' : group ? (group.name || group.id) + ' · 选择 API 和模型' : '模型目录暂不可用';
    effortInput.title = locked ? '当前回合沿用已选强度' : '选择思考强度';
  }
  modelInput.onchange = () => {
    const [provider, model] = JSON.parse(modelInput.value);
    const target = catalog.groups.find(group => group.id === provider).models.find(item => item.id === model);
    choices.set(scope, {provider, model, effort: target.defaultEffort ?? null});
    render();
  };
  effortInput.onchange = () => {
    const [provider, model] = JSON.parse(modelInput.value);
    choices.set(scope, {provider, model, effort: effortInput.value || null});
    render();
  };
  return {
    update(id, available, selection, busy = false) {
      scope = id; catalog = available; current = selection; locked = Boolean(busy); render();
    },
    value: () => locked || !catalog?.groups?.length ? undefined : choices.get(scope),
    clear(id) { choices.delete(id); },
    reset() { choices.clear(); },
  };
}

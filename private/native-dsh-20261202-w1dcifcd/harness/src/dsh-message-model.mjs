const fail = (status, message) => Object.assign(Error(message), {status});

export function openMessageModels(ctx, agent) {
  let cached, expires = 0;
  async function catalog() {
    if (cached && Date.now() < expires) return cached;
    const lookup = ctx.sessionController.modelCatalog().then(({groups, default: fallback}) => ({
      defaultProvider: fallback.provider, fallback,
      groups: groups.map(group => ({
        id: group.id, name: group.name,
        models: group.models.map(model => ({
          id: model.id, name: model.name, default: group.id === fallback.provider && model.id === fallback.model,
          efforts: model.reasoning?.efforts.map(effort => effort.id) ?? [],
          defaultEffort: model.reasoning?.defaultEffort ?? null,
        })),
      })),
    }));
    cached = lookup;
    expires = Date.now() + 60000;
    try { return await lookup; }
    catch (error) { if (cached === lookup) cached = null; throw error; }
  }
  function current(fallback) {
    const pending = ctx.sessionProjections.stateOf(agent.session, 'modelSelection')?.pending;
    const header = agent.session.requestHeader();
    const route = pending ?? header?.config ?? fallback;
    if (!route?.model) return null;
    return {provider: route.provider, model: route.model, effort:
      (!pending && header?.adapterDefaults?.reasoningEffort ? null : route.reasoningEffort) ?? null};
  }
  return {
    async snapshot() {
      const available = await catalog().catch(() => null);
      return {modelCatalog: available && {groups: available.groups, defaultProvider: available.defaultProvider},
        selection: current(available?.fallback)};
    },
    async apply(selection, hasImage) {
      const {groups, fallback} = await catalog();
      const model = groups.find(group => group.id === selection.provider)?.models.find(item => item.id === selection.model);
      if (!model || (selection.effort != null && !model.efforts.includes(selection.effort))) {
        throw fail(400, '所选模型或思考强度不可用，请重新选择');
      }
      const old = current(fallback);
      if (hasImage) {
        const info = await ctx.get('llm').resolveModelInfo(selection.provider, selection.model);
        if (info.inputModalities && !info.inputModalities.includes('image')) throw fail(400, '所选模型不支持图片，请切换模型');
      }
      if (old?.provider === selection.provider && old.model === selection.model && old.effort === selection.effort) return;
      if (agent.status !== 'idle' || agent.inbox.nextTurn.length) throw fail(409, '已有回合正在处理，请在回合结束后切换模型');
      await ctx.sessionController.selectModel({sessionId: agent.id, provider: selection.provider, model: selection.model,
        ...(selection.effort != null && {reasoningEffort: selection.effort})});
    },
  };
}

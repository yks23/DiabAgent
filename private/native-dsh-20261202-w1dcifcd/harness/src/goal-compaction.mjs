import {BlockAssembler} from '@deepseek-ai/dsh-llm';

const MAX_SUMMARY_CHARS = 2400;
const SUMMARY_MAX_TOKENS = 1400;

function formatLocalClock(now, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(now));
  } catch {
    return new Date(now).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function trimSummaryText(raw, limit = MAX_SUMMARY_CHARS) {
  const text = String(raw ?? '').trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 20);
  const lastNl = cut.lastIndexOf('\n');
  const head = lastNl > limit * 0.6 ? cut.slice(0, lastNl) : cut;
  return head.trimEnd() + '\n…（超长部分已自动截断）';
}

export function buildClinicalCompactionInstruction({
  mode = 'routine',
  now = Date.now(),
  timeZone = 'Asia/Shanghai',
} = {}) {
  const clock = formatLocalClock(now, timeZone);
  const isCleanup = mode === 'daily_cleanup';
  const lengthBudget = isCleanup ? '600 字以内' : '1000 字以内';
  const extraCleanup = isCleanup
    ? '\n- 【日终净洗模式】今日复盘已完成：清空已过期的普通餐食流水与旧告警 ID，但【必须完整保留】今日复盘沉淀的有效信号——包括：① 基础率漂移时段及已下发/待执行的调整方案（含具体时段与 U/h 或百分比）；② 胰岛素用量缺口结论；③ 饮食复盘关键结论与已更新的个人疗法 Skill ID（basal-drift-tracker / dosing-adequacy-log / food-*），连同今晚睡前 6 小时态势与当前泵/贴片状态控制在 750 字以内。'
    : '';

  return [
    `你现在是血糖控糖助手的专用上下文压缩器。当前本地时间：${clock}（${timeZone}）。`,
    `请把以上对话压缩为极简中文检查点（严格控制在 ${lengthBudget}），只保留接下来数小时控糖真正需要的工作记忆与复盘有效信号。`,
    '',
    '严格按以下 3 个中文小节输出（空节写「无」），不要新增其他标题：',
    '',
    '## 近期有效态势（近 6 小时）',
    '- 仅保留近 6 小时内的进食（时间、食物、碳水、是否高脂）、近 4 小时内未终结/超时泵指令 ID、当前贴片寿命与设备断联/故障状态。',
    '- 超过 6 小时的旧餐食流水、单次血糖读数、已关闭的旧告警 ID 一律丢弃（实测数据每轮都会重新读取）。',
    '',
    '## 当前有效约束与待办（严防过期指令）',
    '- 保留进行中的运动/生病/临时目标约束、已预约的时段基础率执行计划、以及【近 2 小时内】患者明确提出但尚未执行的一次性操作。',
    '- 【硬规则】任何超过 2 小时的一次性打针、补针、停基础率请求均已失效，严禁带入下一版摘要！（注：每日复盘提出的长期基础率/参数调整方案不属于过期一次性补针，可留在第 3 节）。',
    '',
    '## 复盘有效信号与近期教训（最多 5 条）',
    '- 必须保留来自每日复盘或近期实测的高价值有效信号：各时段基础率漂移及调整值、餐次用量偏低结论、特定食物提前打/后升教训、以及已更新的个人疗法 Skill ID（如 `basal-drift-tracker`、`dosing-adequacy-log`、`food-*`）。',
    '- 个人疗法全文已在系统持久化，此处用 1 句核心结论 + ID 锚定即可，确保跨压缩不丢失且不冗长。',
    '',
    '硬约束（必须遵守）：',
    '- 【严禁抄录黑名单】绝对不要抄写系统提示词规则、回复格式要求、工具名称清单、skill-catalog 列表、已注入的 Skill 正文（<skill_content>）、Profile 参数表或 decisionContext 字段名（这些每轮都会由系统动态注入）。',
    '- 禁止使用英文编程模板标题（如 Primary Request / Key Technical Concepts / Files and Code / Pending Jobs）。',
    '- 若前文已有旧版压缩检查点，只合并仍然有效的新事实，坚决丢弃过期信息与旧版模板内容。' + extraCleanup,
    '- 只输出压缩正文，不要调用工具，不要解释压缩行为。',
  ].join('\n');
}

export function buildDeterministicSummary(input, error) {
  const msgs = Array.isArray(input?.messages) ? input.messages : [];
  const snippets = [];
  for (let i = msgs.length - 1; i >= 0 && snippets.length < 6; i--) {
    const m = msgs[i];
    const role = m?.role ?? 'msg';
    if (role === 'system' || m?.source?.kind === 'skill-invocation' || m?.source?.kind === 'sweet-empty-reply-retry') continue;
    const blocks = Array.isArray(m?.content) ? m.content : [];
    const text = blocks
      .filter(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
      .map(b => b.text.trim().replace(/\s+/g, ' '))
      .join(' ')
      .slice(0, 140);
    if (!text || text.includes('<available_skills>') || text.includes('<skill_content') || text.includes('## Primary Request')) continue;
    snippets.push(`- [${role}] ${text}`);
  }
  snippets.reverse();
  const reason = error?.message ? String(error.message).slice(0, 100) : 'summarizer error';
  return trimSummaryText([
    `[自动兜底压缩摘要] 模型总结压缩失败（${reason}），已折叠早期 ${msgs.length} 条历史消息。`,
    '请以本轮最新观测与回执查询结果为准，严禁执行超过 2 小时的历史一次性指令。',
    snippets.length ? '最近消息摘录：\n' + snippets.join('\n') : '',
  ].filter(Boolean).join('\n\n'), 1200);
}

function resolveTarget(agent) {
  const latest = agent?.session?.requestHeader?.()?.config;
  if (latest?.provider && latest?.model) return {provider: latest.provider, model: latest.model};
  const opt = agent?.options;
  if (opt?.provider && opt?.model) return {provider: opt.provider, model: opt.model};
  return null;
}

export function installClinicalCompaction(ctx, compaction, {getMode = () => 'routine', getTimeZone = () => 'Asia/Shanghai'} = {}) {
  if (!compaction || typeof compaction.summarize !== 'function' || compaction.__sweetClinicalWrapped) return;
  const origSummarize = compaction.summarize.bind(compaction);
  compaction.summarize = async function(input, agent, signal) {
    const llm = ctx?.get?.('llm') ?? ctx?.llm ?? compaction.ctx?.llm;
    const target = resolveTarget(agent);
    try {
      if (llm && typeof llm.stream === 'function' && target) {
        const instruction = buildClinicalCompactionInstruction({
          mode: getMode(),
          now: Date.now(),
          timeZone: getTimeZone(),
        });
        const messages = [
          ...(Array.isArray(input?.messages) ? input.messages : []),
          {role: 'user', content: [{type: 'text', text: instruction}]},
        ];
        const options = {
          provider: target.provider,
          model: target.model,
          messages,
          ...(typeof agent?.session?.toolHistory === 'function' ? {toolHistory: agent.session.toolHistory()} : {}),
          ...(input?.tools !== undefined ? {tools: [...input.tools]} : {}),
          maxTokens: SUMMARY_MAX_TOKENS,
          ...(agent?.session?.id ? {sessionId: agent.session.id} : {}),
          purpose: 'compaction',
          ...(signal !== undefined ? {signal} : {}),
        };
        const assembler = new BlockAssembler();
        for await (const chunk of llm.stream(options)) assembler.push(chunk);
        if (assembler.finish && assembler.finish.kind === 'error') {
          throw assembler.finish.error ?? Error('clinical compaction stream failed');
        }
        const rawOutput = assembler.blocks();
        const combined = rawOutput
          .filter(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
          .map(b => b.text.trim())
          .join('\n\n');
        if (!combined) throw Error('clinical compaction returned empty summary');
        const bounded = trimSummaryText(combined, MAX_SUMMARY_CHARS);
        return {
          summary: [{type: 'text', text: bounded}],
          rawOutput,
          llmStreamCall: true,
          provider: target.provider,
          model: target.model,
          maxTokens: SUMMARY_MAX_TOKENS,
          ...(assembler.usage !== undefined ? {usage: assembler.usage} : {}),
        };
      }
      return await origSummarize(input, agent, signal);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      const text = buildDeterministicSummary(input, error);
      console.warn('DSH clinical compaction failed, using deterministic fallback:', error?.message ?? error);
      return {
        summary: [{type: 'text', text}],
        provider: 'sweet-fallback',
        model: 'deterministic-fallback',
        maxTokens: 1200,
      };
    }
  };
  compaction.__sweetClinicalWrapped = true;
}

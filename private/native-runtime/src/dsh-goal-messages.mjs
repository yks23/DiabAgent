const glucose = mgdl => Number.isFinite(mgdl) ? (mgdl / 18).toFixed(1) + ' mmol/L' : '读数未知';

function explain(trigger, fmt) {
  const fmtSigned = v => `${v >= 0 ? '+' : ''}${Number(v).toFixed(1)}`;
  const prefix = trigger.label ? `[${trigger.label}] ` : '';
  const suffix = trigger.plan ? `\n【上轮预定行动】${trigger.plan}` : '';
  let body;
  switch (trigger.type) {
    case 'high_review':
      return `此前已观察到高值。自 ${fmt(trigger.from)} 至 ${fmt(trigger.at)} 的连续实测仍高于监测范围，最近两次的均值没有低于窗口开始两次的均值。请复核等待依据、输注与设备回执，并按现有方案作出下一步选择。`;
    case 'glucose_out_of_range':
      return `CGM 首次${trigger.side === 'low' ? '低于' : '高于'}范围边界 ${glucose(trigger.limitMgdl)}。采样于 ${fmt(trigger.at)}，读数 ${glucose(trigger.valueMgdl)}。`;
    case 'glucose_threshold': {
      const bound = trigger.side === 'low' ? `跌破 ≤ ${trigger.below} mmol/L` : `突破 ≥ ${trigger.above} mmol/L`;
      body = `血糖触发绝对阈值（${bound}）：采样于 ${fmt(trigger.observedAt)}，读数 ${trigger.observedMmolL.toFixed(1)} mmol/L。`;
      break;
    }
    case 'glucose_hold': {
      const bound = trigger.side === 'low' ? `≤ ${trigger.below}` : `≥ ${trigger.above}`;
      const slopeText = Number.isFinite(trigger.slope30m) ? `，30m 净斜率 ${fmtSigned(trigger.slope30m)} mmol/L/h` : '';
      body = `血糖滞留条件命中（持续 ${trigger.heldMinutes} 分钟 ${bound} mmol/L${slopeText}）：采样于 ${fmt(trigger.observedAt)}，读数 ${trigger.observedMmolL.toFixed(1)} mmol/L。`;
      break;
    }
    case 'slope_threshold': {
      const bound = trigger.side === 'down' ? `≤ ${fmtSigned(trigger.belowPerHr)}` : `≥ ${fmtSigned(trigger.abovePerHr)}`;
      body = `斜率阈值命中（${trigger.windowMinutes ?? 15}m 斜率 ${fmtSigned(trigger.slopePerHr)} mmol/L/h，触发 ${bound}）：采样于 ${fmt(trigger.observedAt)}，读数 ${trigger.observedMmolL.toFixed(1)} mmol/L。`;
      break;
    }
    case 'slope_inflection': {
      const dir = trigger.direction === 'up' ? '上翘/加速' : '下拐/减速';
      body = `斜率拐点命中（${dir}：前段 ${fmtSigned(trigger.slopePrevPerHr)} → 当前 ${fmtSigned(trigger.slopeNowPerHr)} mmol/L/h，变化 ${fmtSigned(trigger.deltaSlopePerHr)}）：采样于 ${fmt(trigger.observedAt)}，读数 ${trigger.observedMmolL.toFixed(1)} mmol/L。`;
      break;
    }
    case 'forecast_deviation': {
      const sign = trigger.residualMmolL >= 0 ? '+' : '';
      const tolLabel = trigger.side === 'above' && trigger.aboveMmolL != null ? `高于预期 ≥ +${trigger.aboveMmolL.toFixed(1)}`
        : trigger.side === 'below' && trigger.belowMmolL != null ? `低于预期 ≥ -${trigger.belowMmolL.toFixed(1)}`
        : `阈值 ±${trigger.deviationMmolL.toFixed(1)}`;
      body = `实测偏离本轮预期曲线：采样于 ${fmt(trigger.observedAt)}，实测 ${trigger.observedMmolL.toFixed(1)} mmol/L，较预期 ${trigger.expectedMmolL.toFixed(1)} mmol/L 偏差 ${sign}${trigger.residualMmolL.toFixed(1)} mmol/L（${tolLabel}）。`;
      break;
    }
    case 'glucose_change':
      body = `采样于 ${fmt(trigger.observedAt)}，读数 ${glucose(trigger.valueMgdl)}，较登记时变化 ${trigger.observedChangeMmolL.toFixed(1)} mmol/L。`;
      break;
    case 'operation_terminal':
      body = `设备操作 ${trigger.operationId} 返回终态 ${trigger.receiptStatus}，回执时间 ${fmt(Date.parse(trigger.auditAt))}。`;
      break;
    case 'tube_breakout': {
      const labels = {
        reversal_down: '上升转下降',
        reversal_up: '下降转上升',
        breakout_surge: '平稳突升',
        breakout_drop: '平稳突降',
      };
      const fmtS = v => `${v >= 0 ? '+' : ''}${v}`;
      const pBlk = trigger.prevBlock ?? {};
      const cBlk = trigger.currBlock ?? {};
      return `管道突变（${labels[trigger.kind] ?? trigger.kind}）：原稳定块 ${pBlk.runMin}m（${fmtS(pBlk.slopePerHr)} mmol/L/h）→ 新连通块 ${cBlk.runMin}m（${fmtS(cBlk.slopePerHr)} mmol/L/h，变化 ${fmtS(cBlk.runDeltaMmolL)} mmol/L），当前读数 ${glucose(trigger.valueMgdl)}（${fmt(trigger.at)}）。请结合 decisionContext.breakoutAttribution 与对话/餐照/泵状态判断是预期内的针餐起效还是账外突变，并决定是否调整。`;
    }
    default: {
      if (Number.isFinite(trigger.expectedMmolL) && Number.isFinite(trigger.observedMmolL)) {
        const sign = trigger.residualMmolL >= 0 ? '+' : '';
        body = `复查期限 ${fmt(trigger.at)} 已到（上轮预期 ${trigger.expectedMmolL.toFixed(1)}，实测 ${trigger.observedMmolL.toFixed(1)}，偏差 ${sign}${trigger.residualMmolL.toFixed(1)} mmol/L）。`;
      } else {
        body = `复查期限 ${fmt(trigger.at)} 已到。`;
      }
      break;
    }
  }
  return `${prefix}${body}${suffix}`;
}

export function formatDeviceConfigPromptSection({config = null, deviceProfile = null, safetyLimits = null} = {}) {
  const parts = [];
  const g = config?.glucose;
  if (Number.isFinite(g?.min) && Number.isFinite(g?.max)) {
    const scale = g.unit === 'mg/dL' ? 18 : 1;
    const lo = Math.round((g.min / scale) * 10) / 10;
    const hi = Math.round((g.max / scale) * 10) / 10;
    parts.push(`目标区间：${lo}–${hi} mmol/L（时区 ${config?.timeZone || 'Asia/Shanghai'}）`);
  }
  const dp = deviceProfile && typeof deviceProfile === 'object' ? deviceProfile : {};
  const pumpBits = [];
  if (dp.pumpModel || dp.pumpType) pumpBits.push(String(dp.pumpModel || dp.pumpType));
  if (dp.pumpFormFactor === 'patch') pumpBits.push('贴片泵');
  else if (dp.pumpFormFactor === 'tubed') pumpBits.push('管路泵');
  if (Number.isFinite(Number(dp.bolusStepU)) && Number(dp.bolusStepU) > 0) pumpBits.push(`步进 ${Number(dp.bolusStepU)}U`);
  if (dp.autoInfusionEnabled === true) pumpBits.push('自动闭环');
  else if (dp.autoInfusionEnabled === false) pumpBits.push('开环（助手控基础率）');
  if (pumpBits.length) parts.push(`已配置设备：${pumpBits.join('，')}`);

  const lim = safetyLimits && typeof safetyLimits === 'object' ? safetyLimits : {};
  const limBits = [];
  if (Number.isFinite(Number(lim.max_single_bolus))) {
    limBits.push(`单次最大大剂量 ${Number(lim.max_single_bolus)}U（超限直接按上限先打并拆单，勿试探超限剂量）`);
  }
  if (Number.isFinite(Number(lim.max_daily_bolus))) limBits.push(`单日上限 ${Number(lim.max_daily_bolus)}U`);
  if (Number.isFinite(Number(lim.min_bg_for_bolus))) {
    limBits.push(`最低可打血糖 ${Math.round((Number(lim.min_bg_for_bolus) / 18) * 10) / 10} mmol/L`);
  }
  if (Number.isFinite(Number(lim.bolus_cooldown_minutes))) limBits.push(`大剂量冷却 ${Number(lim.bolus_cooldown_minutes)} 分钟`);
  if (limBits.length) parts.push(`中转站安全上限：${limBits.join('；')}`);

  if (!parts.length) return '';
  return `【当前工作区已配置设备与硬安全上限】\n${parts.map(p => `- ${p}`).join('\n')}`;
}

export function renderGoalWake({at, group, triggers, monitorDue, timeZone, activeGoal, workspaceNotes = [], recentSiblingActions = []}) {
  const clock = new Intl.DateTimeFormat('zh-CN', {timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
  const fmt = at => Number.isFinite(at) ? clock.format(at) : '时间未知';
  const lines = [`血糖监测事件 · ${fmt(at)} (${timeZone})`];
  if (activeGoal?.text) lines.push(`【当前阶段目标】${activeGoal.text}`);
  if (Array.isArray(workspaceNotes) && workspaceNotes.length) {
    lines.push('【工作区共享约束/备注】' + workspaceNotes.slice(-4).map(n => `${n.text}（${n.fromAgent}）`).join('；'));
  }
  if (Array.isArray(recentSiblingActions) && recentSiblingActions.length) {
    lines.push('【同工作区兄弟助手近期动作】' + recentSiblingActions.map(a => `${a.minutesAgo}分钟前 ${a.agentName} 执行 ${a.summary}（${a.status}）`).join('；'));
  }
  if (monitorDue) lines.push('已到最长复查间隔。请用 read_goal_observation 检查最新血糖和设备状态，并登记下次复查。');
  if (group) {
    lines.push(`复查 hook ${group.groupId} 已命中并关闭。登记备注（数据）`, JSON.stringify(group.reason));
    lines.push(...group.matches.map(trigger => explain(trigger, fmt)));
  }
  lines.push(...triggers.map(trigger => explain(trigger, fmt)));
  lines.push('请读取最新观测并按 decisionContext（含 dropAssessment 的 15 分钟线性外推与 insulinAccounting）、workspaceCoordination 与 deviceBehavior 决策：若兄弟助手刚操作或存在共享约束须避让防重复。回复限 1–3 句自然短句（≤80字），严禁使用「本轮操作」「给患者」分段；dropAssessment.shouldRecommendEatingCarbs 为 false 时严禁建议吃喝补碳。');
  return lines.join('\n');
}

import {createHash, randomUUID} from 'node:crypto';
import {AapsRelayClient} from '../harness/dist/goal-shared.mjs';
import {resolveDeviceBehavior} from '../private/native-runtime/src/goal-device-behavior.mjs';
import {buildDecisionContext} from '../private/native-runtime/src/goal-decision-context.mjs';
import {
  postWorkspaceNote,
  readWorkspaceCoordination,
  recordWorkspaceAction,
  setWorkspaceSharedGoal,
  withWorkspaceWriteLock,
} from '../private/native-runtime/src/goal-workspace-coordination.mjs';

function registeredBindingWriteMode(relay) {
  const baseUrl = relay?.baseUrl?.replace(/\/+$/, '');
  if (!baseUrl || !relay?.deviceId) return null;
  try {
    const bindings = JSON.parse(process.env.SWEET_TEST_DEVICE_BINDINGS ?? '[]');
    const hit = Array.isArray(bindings) && bindings.find(b =>
      b?.baseUrl?.replace(/\/+$/, '') === baseUrl &&
      b?.deviceId === relay.deviceId &&
      ['bench-write', 'virtual-write'].includes(b?.mode));
    return hit?.mode ?? null;
  } catch {
    return null;
  }
}

const resolveQuickWriteMode = (relay, override = null) => {
  if (['virtual-write', 'bench-write'].includes(override)) return override;
  const registered = registeredBindingWriteMode(relay);
  if (registered) return registered;
  return ['virtual-write', 'bench-write'].includes(relay?.mode) ? relay.mode : null;
};

const QUICK_SYSTEM_PROMPT = `你是该血糖工作区的「快捷指令」统一执行入口。用户打开你就是为了快速用自然语言直接操控设备、修改安全参数、记录饮食或同步临时约束。用后小会话自动过期清除，但所有操作与约束都会同步到工作区共享黑板供后台守护助手兜底。

绝对执行规则：
1. 毫不犹豫执行患者明确指令：只要用户明确要求打大剂量、录碳水、设/取消临时基础率、设/取消临时目标、修改中转站安全参数（如单次上限/冷却时间），立刻调用对应工具直接提交，绝不反驳、绝不说教、绝不自行拒绝、绝不让用户去 App 手工操作。仅当当前严重低血糖（<3.5 mmol/L）却要打胰岛素，或疑似多打一个零（单次 >=15U）时简短确认一句。
2. 患者提到吃喝了任何食物或报碳水克数，立刻调 aaps_record_carbs 写入 AAPS（未报克数按常见份量估算直接写入并告知估算值），并根据食物种类自动推断 absorptionType（fast=果汁/奶茶/杨枝甘露/甜品；medium=米面馒头；slow=粗粮/均衡正餐/酸奶；high_fat=火锅/披萨/炸鸡/烧烤，高脂高蛋白可顺带估算 fatG/proteinG），无需反问患者。
3. 患者提到运动、禁打、换敷贴等临时约束时，同时调 post_workspace_note 写入工作区共享黑板，通知后台助手配合。
4. 若设备中转站实际返回拒绝或报错，1 句话如实告知原因。
5. 回复极简（1–3 句、≤90 字），直接汇报执行结果（动作/剂量/状态），干脆利落。`;

const FALLBACK_MODELS = ['deepseek-v4.1-flash-1017', 'qwen3.8-flash', 'glm-5.3-flash'];

function buildToolDefinitions(writable, hasSimulator = false, hasModelManager = false, hasRelay = false) {
  const tools = [
    ...(hasSimulator ? [{
      type: 'function',
      function: {
        name: 'simulate_action',
        description: '只读高斯预测动作试算器（不下发真实指令）。可并排对比最多 6 个候选方案（大剂量、方波、临时基础率、进食碳水）的未来 30–240 分钟 μ±1σ 血糖轨迹、低糖概率 pHypo 与最优推荐。',
        parameters: {
          type: 'object',
          properties: {
            horizonMinutes: {type: 'integer', description: '试算时长（30–240 分钟，默认 120）'},
            scenarios: {
              type: 'array',
              description: '候选方案列表（最多 6 个），每项可含 label、bolusU、bolusDelayMinutes、extendedBolusU、extendedDurationMinutes、carbsG、carbsDelayMinutes、absorptionType(fast/medium/slow/high_fat)、food、fatG、proteinG、tempBasalPercent、tempBasalRateUph、tempBasalDurationMinutes',
              items: {
                type: 'object',
                properties: {
                  label: {type: 'string'},
                  bolusU: {type: 'number'},
                  bolusDelayMinutes: {type: 'number'},
                  extendedBolusU: {type: 'number'},
                  extendedDurationMinutes: {type: 'number'},
                  carbsG: {type: 'number'},
                  carbsDelayMinutes: {type: 'number'},
                  absorptionType: {type: 'string', enum: ['fast', 'medium', 'slow', 'high_fat']},
                  food: {type: 'string'},
                  fatG: {type: 'number'},
                  proteinG: {type: 'number'},
                  tempBasalPercent: {type: 'number'},
                  tempBasalRateUph: {type: 'number'},
                  tempBasalDurationMinutes: {type: 'number'},
                },
              },
            },
            bolusU: {type: 'number', description: '快捷单方案：大剂量 U'},
            carbsG: {type: 'number', description: '快捷单方案：碳水克数 g'},
            absorptionType: {type: 'string', enum: ['fast', 'medium', 'slow', 'high_fat'], description: '快捷单方案：食物吸收档位'},
            food: {type: 'string', description: '快捷单方案：食物名称'},
            fatG: {type: 'number', description: '快捷单方案：脂肪克数 g（高脂延迟 FPU）'},
            proteinG: {type: 'number', description: '快捷单方案：蛋白克数 g'},
            tempBasalPercent: {type: 'number', description: '快捷单方案：临时基础率百分比'},
            tempBasalDurationMinutes: {type: 'number', description: '快捷单方案：临时基础率时长（分钟）'},
          },
        },
      },
    }] : []),
    ...(hasModelManager ? [{
      type: 'function',
      function: {
        name: 'manage_prediction_model',
        description: '查看、按近24小时数据自动拟合（auto_fit）、手动微调（update）或重置（reset）工作区高斯预测控制器参数（ISF/CR倍率、基础率漂移、碳水吸收时长、σ不确定度倍率）。',
        parameters: {
          type: 'object',
          properties: {
            action: {type: 'string', enum: ['inspect', 'auto_fit', 'update', 'reset']},
            isfMultiplier: {type: 'number'},
            crMultiplier: {type: 'number'},
            basalDriftMmolPerHour: {type: 'number'},
            carbAbsorptionMinutes: {type: 'number'},
            insulinPeakMinutes: {type: 'number'},
            varianceScale: {type: 'number'},
            reason: {type: 'string'},
          },
        },
      },
    }] : []),
    {
      type: 'function',
      function: {
        name: 'post_workspace_note',
        description: '同步临时约束、患者事实或交接备忘到工作区共享黑板，让同工作区所有后台助手立刻看到并遵守（如运动前禁止自动打针、刚换敷贴）。',
        parameters: {
          type: 'object',
          properties: {
            kind: {type: 'string', enum: ['constraint', 'patient_fact', 'handoff']},
            text: {type: 'string', description: '简短中文说明（<=180字）'},
            ttlMinutes: {type: 'integer', description: '有效分钟数（10–1440，默认120）'},
          },
          required: ['text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'set_workspace_goal',
        description: '设定或清除整个工作区共享的阶段目标（留空字符串即清除）。',
        parameters: {
          type: 'object',
          properties: {
            goal: {type: 'string', description: '阶段目标内容，空字符串表示清除'},
          },
          required: ['goal'],
        },
      },
    },
  ];
  if (hasRelay) {
    tools.push({
      type: 'function',
      function: {
        name: 'aaps_get_profile',
        description: '读取当前设备（AAPS / Loop）上报的生效治疗配置文件（基础率、ISF、IC、目标范围、DIA/胰岛素模型、上限参数，统一 mg/dL）。',
        parameters: {type: 'object', properties: {}},
      },
    });
  }
  if (!writable) return tools;
  tools.push(
    {
      type: 'function',
      function: {
        name: 'aaps_bolus',
        description: '向 AAPS 下发即时大剂量（单位 U）。',
        parameters: {
          type: 'object',
          properties: {
            insulinU: {type: 'number', description: '大剂量单位（U，>0）'},
            reason: {type: 'string', description: '简短原因'},
          },
          required: ['insulinU', 'reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_record_carbs',
        description: '向 AAPS 记录碳水化合物（克），并同步食物吸收档位/宏量到工作区饮食记录以精确建模餐后升糖曲线。',
        parameters: {
          type: 'object',
          properties: {
            carbsG: {type: 'number', description: '碳水克数（>0）'},
            food: {type: 'string', description: '食物名称（如 杨枝甘露 / 牛肉火锅）'},
            absorptionType: {type: 'string', enum: ['fast', 'medium', 'slow', 'high_fat'], description: '根据食物自动推断：fast=饮品甜点果汁；medium=米面主食；slow=低GI均衡餐；high_fat=火锅披萨炸鸡烧烤（2–5h延迟）'},
            fatG: {type: 'number', description: '可选：估算脂肪克数（0–150，高脂餐建模 FPU 延迟尾项）'},
            proteinG: {type: 'number', description: '可选：估算蛋白克数（0–200）'},
            reason: {type: 'string', description: '简短原因'},
          },
          required: ['carbsG', 'reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_temp_target',
        description: '设置或取消 AAPS 临时目标（如运动防低糖 activity、降糖或自定义区间）。',
        parameters: {
          type: 'object',
          properties: {
            preset: {type: 'string', enum: ['activity', 'hypo', 'eating_soon', 'cancel'], description: '快捷预设（可选）'},
            targetMinMmolL: {type: 'number', description: '目标下限 mmol/L（无 preset 时提供）'},
            targetMaxMmolL: {type: 'number', description: '目标上限 mmol/L（无 preset 时提供）'},
            durationMinutes: {type: 'integer', description: '持续分钟数（如 60、90）'},
            reason: {type: 'string', description: '简短原因'},
          },
          required: ['reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_temp_basal_percent',
        description: '按百分比设置临时基础率（0 表示暂停，100 为正常，150 为 150%）。',
        parameters: {
          type: 'object',
          properties: {
            percent: {type: 'integer', description: '基础率百分比（0–500）'},
            durationMinutes: {type: 'integer', description: '持续分钟数（15–240）'},
            reason: {type: 'string', description: '简短原因'},
          },
          required: ['percent', 'durationMinutes', 'reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_temp_basal_absolute',
        description: '按绝对速率（U/h）设置临时基础率。',
        parameters: {
          type: 'object',
          properties: {
            rateUph: {type: 'number', description: '基础率 U/h（>=0）'},
            durationMinutes: {type: 'integer', description: '持续分钟数（15–240）'},
            reason: {type: 'string', description: '简短原因'},
          },
          required: ['rateUph', 'durationMinutes', 'reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_cancel_temp_basal',
        description: '取消当前临时基础率，恢复默认基础率。',
        parameters: {
          type: 'object',
          properties: {reason: {type: 'string', description: '简短原因'}},
          required: ['reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_extended_bolus',
        description: '下发方波/延长大剂量。',
        parameters: {
          type: 'object',
          properties: {
            insulinU: {type: 'number', description: '总剂量 U'},
            durationMinutes: {type: 'integer', description: '延长分钟数'},
            reason: {type: 'string', description: '简短原因'},
          },
          required: ['insulinU', 'durationMinutes', 'reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_cancel_extended_bolus',
        description: '取消进行中的方波大剂量。',
        parameters: {
          type: 'object',
          properties: {reason: {type: 'string', description: '简短原因'}},
          required: ['reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_update_safety_limits',
        description: '修改中转站安全参数配置（如单次大剂量上限、每日上限、最低可打血糖、冷却时间）。',
        parameters: {
          type: 'object',
          properties: {
            max_single_bolus: {type: 'number', description: '单次大剂量上限 U（0.1–30）'},
            max_daily_bolus: {type: 'number', description: '每日大剂量上限 U（1–200）'},
            min_bg_for_bolus: {type: 'number', description: '允许大剂量最低血糖 mg/dL（40–150）'},
            bolus_cooldown_minutes: {type: 'integer', description: '大剂量冷却分钟（0–30）'},
            carbs_cooldown_minutes: {type: 'integer', description: '碳水录入冷却分钟（0–10）'},
            extended_cooldown_minutes: {type: 'integer', description: '方波冷却分钟（0–30）'},
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_update_profile',
        description: '修改设备（AAPS / Loop）的治疗配置文件（支持部分字段补丁，统一 mg/dL，如 basal/isf/ic/target_low/target_high/dia/insulin_model/max_bolus/max_basal/suspend_threshold）。',
        parameters: {
          type: 'object',
          properties: {
            profile_name: {type: 'string', description: '配置名称（可选）'},
            basal: {type: 'array', description: '基础率分段表 U/h，首段必须 00:00', items: {type: 'object', properties: {time: {type: 'string'}, value: {type: 'number'}}, required: ['time', 'value']}},
            isf: {type: 'array', description: '敏感系数分段表 mg/dL/U，首段必须 00:00', items: {type: 'object', properties: {time: {type: 'string'}, value: {type: 'number'}}, required: ['time', 'value']}},
            ic: {type: 'array', description: '碳水系数分段表 g/U，首段必须 00:00', items: {type: 'object', properties: {time: {type: 'string'}, value: {type: 'number'}}, required: ['time', 'value']}},
            target_low: {type: 'array', description: '目标下限分段表 mg/dL，首段必须 00:00', items: {type: 'object', properties: {time: {type: 'string'}, value: {type: 'number'}}, required: ['time', 'value']}},
            target_high: {type: 'array', description: '目标上限分段表 mg/dL，首段必须 00:00', items: {type: 'object', properties: {time: {type: 'string'}, value: {type: 'number'}}, required: ['time', 'value']}},
            dia: {type: 'number', description: 'DIA 小时（2–10，AAPS 原生支持）'},
            insulin_model: {type: 'string', enum: ['rapidActingAdult', 'rapidActingChild', 'fiasp', 'lyumjev', 'afrezza'], description: 'Loop 胰岛素模型预设'},
            max_bolus: {type: 'number', description: '单次大剂量上限 U（0.1–30）'},
            max_basal: {type: 'number', description: '最大基础率上限 U/h（0.1–15）'},
            suspend_threshold: {type: 'number', description: '暂停阈值 mg/dL（55–150，Loop 原生支持）'},
            reason: {type: 'string', description: '简短修改原因'},
          },
        },
      },
    },
  );
  return tools;
}

export function summarizeQuickAction(tool, args = {}) {
  if (tool === 'aaps_bolus') return `大剂量 ${args.insulinU}U`;
  if (tool === 'aaps_record_carbs') {
    const absLabels = {fast: '快碳', medium: '常规', slow: '慢碳', high_fat: '高脂延迟'};
    const absTag = absLabels[args.absorptionType] ? `·${absLabels[args.absorptionType]}` : '';
    return `记录碳水 ${args.carbsG}g${absTag}${args.food ? `（${args.food}）` : ''}`;
  }
  if (tool === 'aaps_temp_target') return args.preset ? `临时目标 ${args.preset}${args.durationMinutes ? ` · ${args.durationMinutes}分` : ''}` : `临时目标 ${args.targetMinMmolL ?? ''}–${args.targetMaxMmolL ?? ''} mmol/L`;
  if (tool === 'aaps_temp_basal_percent') return `临时基础率 ${args.percent}% · ${args.durationMinutes}分`;
  if (tool === 'aaps_temp_basal_absolute') return `临时基础率 ${args.rateUph}U/h · ${args.durationMinutes}分`;
  if (tool === 'aaps_cancel_temp_basal') return '取消临时基础率';
  if (tool === 'aaps_extended_bolus') return `方波 ${args.insulinU}U · ${args.durationMinutes}分`;
  if (tool === 'aaps_cancel_extended_bolus') return '取消方波大剂量';
  if (tool === 'aaps_get_profile') return '读取治疗配置文件';
  if (tool === 'aaps_update_profile') return '修改治疗配置文件';
  if (tool === 'aaps_update_safety_limits') return '更新中转站安全参数';
  if (tool === 'post_workspace_note') return `同步工作区约束：${String(args.text || '').slice(0, 36)}`;
  if (tool === 'set_workspace_goal') return args.goal ? `设定共享目标：${String(args.goal).slice(0, 36)}` : '清除共享目标';
  if (tool === 'simulate_action') return '高斯预测动作试算';
  if (tool === 'manage_prediction_model') return `校准预测控制器（${args.action || 'update'}）`;
  return tool;
}

function makeRelayClient(relayConfig, fetcher = fetch) {
  async function relayRequest(address, options = {}, body) {
    const {params, headers, timeout = 12_000} = options ?? {};
    const url = new URL(address);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    const response = await fetcher(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)}),
    });
    const result = {status: response.status, headers: Object.fromEntries(response.headers), data: await response.json().catch(() => null)};
    if (!response.ok) throw Object.assign(Error('AAPS HTTP ' + response.status), {response: result});
    return result;
  }
  return new AapsRelayClient({...relayConfig, mode: 'write'}, {
    get: (url, options) => relayRequest(url, options),
    post: (url, body, options) => relayRequest(url, options, body),
  });
}

export async function runWorkspaceQuickAction({
  workspace,
  messages = [],
  modelConfig,
  coordinationDir,
  writeMode: overrideWriteMode = null,
  actor = {id: 'user', name: '用户'},
  appendMeal = null,
  fetcher = fetch,
  readOverview = null,
  simulateAction = null,
  managePredictionModel = null,
  createRelay = makeRelayClient,
}) {
  const cleanMsgs = (Array.isArray(messages) ? messages : [])
    .filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map(m => ({role: m.role, content: m.content.trim().slice(0, 2000)}));
  if (!cleanMsgs.length || cleanMsgs.at(-1).role !== 'user') {
    throw Object.assign(Error('请输入要执行的指令或问题'), {status: 400});
  }

  const baseUrl = String(modelConfig?.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(modelConfig?.apiKey || '');
  const model = String(process.env.SWEET_QUICK_ACTION_MODEL || modelConfig?.model || 'deepseek-v4.1-flash-1017');
  if (!baseUrl || !apiKey) throw Object.assign(Error('未配置可用的模型服务'), {status: 503});

  const writeMode = resolveQuickWriteMode(workspace.relay, overrideWriteMode);
  const hasRelayCreds = Boolean(workspace.relay?.baseUrl && workspace.relay?.deviceId && workspace.relay?.aiKey);
  const writable = Boolean(hasRelayCreds && (writeMode === 'virtual-write' || writeMode === 'bench-write'));
  const now = Date.now();

  const [overview, coordination] = await Promise.all([
    readOverview
      ? Promise.race([
          readOverview({relay: workspace.relay, monitoring: workspace.monitoring ?? {}}, {observationMinutes: 60}).catch(() => null),
          new Promise(resolve => setTimeout(() => resolve(null), 4500)),
        ])
      : Promise.resolve(null),
    coordinationDir ? readWorkspaceCoordination(coordinationDir, workspace.id, 'quick-action', now).catch(() => null) : null,
  ]);
  const deviceBehavior = overview ? resolveDeviceBehavior({
    deviceProfile: workspace.deviceProfile,
    equipment: overview.equipment,
    deviceStatus: overview.deviceStatus,
    loopUpload: overview.loopUpload,
    profile: overview.profile,
  }) : null;
  const decisionContext = overview ? buildDecisionContext(overview, now, deviceBehavior) : null;

  const compactContext = {
    workspace: {id: workspace.id, name: workspace.name, writable, writeMode: writeMode ?? 'read-only'},
    currentMmolL: decisionContext?.currentMmolL ?? null,
    sampleAgeMinutes: decisionContext?.sampleAgeMinutes ?? null,
    trendCategory: decisionContext?.trendCategory ?? null,
    slopeMmolPerHour: decisionContext?.slopeMmolPerHour ?? null,
    iobU: decisionContext?.iobU ?? null,
    targetMmolL: decisionContext?.targetMmolL ?? null,
    isfMmolPerU: decisionContext?.isfMmolPerU ?? null,
    loopMode: decisionContext?.loopMode ?? null,
    pumpFormFactor: deviceBehavior?.pumpFormFactor ?? null,
    operatingRules: deviceBehavior?.operatingRules?.slice(0, 4) ?? [],
    safeBolusHeadroomU: decisionContext?.safeBolusHeadroomU ?? null,
    dropAssessment: decisionContext?.dropAssessment ? {
      dropSeverity: decisionContext.dropAssessment.dropSeverity,
      hypoRiskLevel: decisionContext.dropAssessment.hypoRiskLevel,
      projected15MinMmolL: decisionContext.dropAssessment.projected15MinMmolL,
    } : null,
    sharedGoal: coordination?.sharedGoal ?? null,
    activeConstraints: coordination?.activeConstraintsAndNotes ?? [],
    recentWorkspaceActions: coordination?.recentWorkspaceActions?.slice(-6) ?? [],
  };

  const tools = buildToolDefinitions(writable, typeof simulateAction === 'function', typeof managePredictionModel === 'function', Boolean(workspace?.relay?.baseUrl && workspace?.relay?.aiKey));
  const relayClient = writable ? createRelay(workspace.relay, fetcher) : null;
  const actions = [];

  async function executeTool(name, args) {
    if (name === 'manage_prediction_model' && typeof managePredictionModel === 'function') {
      try {
        const res = await managePredictionModel(args);
        actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: args, status: 'succeeded'});
        return res;
      } catch (error) {
        const msg = error?.message || '校准预测控制器失败';
        actions.push({tool: name, summary: '校准预测控制器失败', parameters: args, status: 'failed', error: msg});
        return {status: 'failed', error: msg};
      }
    }
    if (name === 'simulate_action' && typeof simulateAction === 'function') {
      try {
        const sim = await simulateAction(args);
        const summary = sim?.recommendation?.summary || '已完成高斯动作试算';
        actions.push({tool: name, summary, parameters: args, status: 'succeeded'});
        return sim;
      } catch (error) {
        const msg = error?.message || '试算失败';
        actions.push({tool: name, summary: '动作试算失败', parameters: args, status: 'failed', error: msg});
        return {status: 'failed', error: msg};
      }
    }
    if (name === 'post_workspace_note') {
      const note = coordinationDir
        ? await postWorkspaceNote(coordinationDir, workspace.id, {
            kind: args?.kind || 'constraint',
            text: args?.text,
            ttlMinutes: args?.ttlMinutes ?? 120,
            agentId: 'quick-action',
            agentName: '快捷指令',
          })
        : {text: args?.text};
      actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: args, status: 'succeeded'});
      return {status: 'succeeded', note};
    }
    if (name === 'set_workspace_goal') {
      const text = String(args?.goal ?? '').trim();
      if (coordinationDir) {
        await setWorkspaceSharedGoal(coordinationDir, workspace.id, text
          ? {text, setAt: Date.now(), setBy: actor?.name || '用户', agentId: 'quick-action', agentName: '快捷指令'}
          : null);
      }
      actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: args, status: 'succeeded'});
      return {status: 'succeeded', goal: text || null};
    }
    if (name === 'aaps_get_profile') {
      if (!workspace?.relay?.baseUrl || !workspace?.relay?.aiKey) {
        return {status: 'unavailable', error: '未配置设备中转站'};
      }
      const base = workspace.relay.baseUrl.replace(/\/+$/, '');
      const dev = encodeURIComponent(workspace.relay.deviceId);
      const res = await fetcher(`${base}/api/v1/device/${dev}/profile`, {
        method: 'GET',
        headers: {'X-AI-Key': workspace.relay.aiKey, Accept: 'application/json'},
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = json?.detail?.message || json?.detail || `HTTP ${res.status}`;
        actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: {}, status: 'failed', error: String(msg)});
        return {status: 'failed', error: String(msg)};
      }
      actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: {}, status: 'succeeded'});
      return {status: 'succeeded', data: json?.data ?? json};
    }
    if (!writable || !relayClient) {
      const err = {status: 'rejected', error: '当前工作区为只读模式，未授权写入设备'};
      actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: args, status: 'rejected', error: err.error});
      return err;
    }

    if (name === 'aaps_update_profile') {
      const allowed = new Set([
        'profile_name', 'basal', 'isf', 'ic', 'target_low', 'target_high',
        'dia', 'insulin_model', 'max_bolus', 'max_basal', 'suspend_threshold',
      ]);
      const patch = {};
      for (const [k, v] of Object.entries(args ?? {})) {
        if (v == null || !allowed.has(k)) continue;
        patch[k] = v;
      }
      if (!Object.keys(patch).length) return {status: 'rejected', error: '未提供有效的配置修改字段'};
      const base = workspace.relay.baseUrl.replace(/\/+$/, '');
      const dev = encodeURIComponent(workspace.relay.deviceId);
      const res = await fetcher(`${base}/api/v1/device/${dev}/profile/update`, {
        method: 'POST',
        headers: {'X-AI-Key': workspace.relay.aiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({...patch, reason: String(args?.reason || '快捷指令修改配置文件').slice(0, 500), confidence: 0.95}),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = typeof json?.detail === 'string'
          ? json.detail
          : Array.isArray(json?.detail)
            ? json.detail.map(e => e?.msg || JSON.stringify(e)).join('; ')
            : json?.detail?.message || `HTTP ${res.status}`;
        actions.push({tool: name, summary: summarizeQuickAction(name, patch), parameters: patch, status: 'failed', error: String(msg)});
        return {status: 'failed', error: String(msg)};
      }
      const data = json?.data ?? json;
      const operationId = data?.command_id ?? null;
      if (coordinationDir) {
        await recordWorkspaceAction(coordinationDir, workspace.id, {
          at: Date.now(), agentId: 'quick-action', agentName: '快捷指令', source: 'quick_action',
          tool: name, parameters: patch, operationId, status: 'pending', patientOverride: true,
        }).catch(() => {});
      }
      actions.push({tool: name, summary: summarizeQuickAction(name, patch), parameters: patch, operationId, status: 'pending'});
      return {status: 'pending', operationId, patch: data?.patch ?? patch};
    }
    if (name === 'aaps_update_safety_limits') {
      const specs = {
        max_single_bolus: {min: 0.1, max: 30, int: false},
        max_daily_bolus: {min: 1, max: 200, int: false},
        min_bg_for_bolus: {min: 40, max: 150, int: false},
        bolus_cooldown_minutes: {min: 0, max: 30, int: true},
        carbs_cooldown_minutes: {min: 0, max: 10, int: true},
        extended_cooldown_minutes: {min: 0, max: 30, int: true},
      };
      const patch = {};
      for (const [k, raw] of Object.entries(args ?? {})) {
        if (raw == null || !specs[k]) continue;
        const val = Number(raw);
        if (!Number.isFinite(val) || (specs[k].int && !Number.isInteger(val)) || val < specs[k].min || val > specs[k].max) {
          const err = {status: 'rejected', error: `${k} 超出范围（${specs[k].min}–${specs[k].max}）`};
          actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: args, status: 'rejected', error: err.error});
          return err;
        }
        patch[k] = val;
      }
      if (!Object.keys(patch).length) return {status: 'rejected', error: '未提供有效的安全参数'};
      const base = workspace.relay.baseUrl.replace(/\/+$/, '');
      const dev = encodeURIComponent(workspace.relay.deviceId);
      const res = await fetcher(`${base}/api/v1/device/${dev}/config`, {
        method: 'PUT',
        headers: {'X-AI-Key': workspace.relay.aiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(patch),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = json?.detail?.message || json?.detail || `HTTP ${res.status}`;
        actions.push({tool: name, summary: summarizeQuickAction(name, patch), parameters: patch, status: 'failed', error: String(msg)});
        return {status: 'failed', error: String(msg)};
      }
      if (coordinationDir) {
        await recordWorkspaceAction(coordinationDir, workspace.id, {
          at: Date.now(), agentId: 'quick-action', agentName: '快捷指令', source: 'quick_action',
          tool: name, parameters: patch, status: 'succeeded', patientOverride: true,
        }).catch(() => {});
      }
      actions.push({tool: name, summary: summarizeQuickAction(name, patch), parameters: patch, status: 'succeeded'});
      return {status: 'succeeded', limits: json?.data ?? json};
    }

    const reqId = randomUUID();
    const {food: mealFood, absorptionType: mealAbsorptionType, fatG: mealFatG, proteinG: mealProteinG, ...relayArgs} = args ?? {};
    const doWrite = async () => {
      await relayClient.invoke({name: 'aaps_read_pump_status'});
      const {protocolVersion} = await relayClient.prepareSubmission();
      const hash = createHash('sha256').update(JSON.stringify(['quick-action', workspace.id, reqId])).digest('hex');
      const id = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
      const call = {
        id,
        name,
        arguments: {
          ...relayArgs,
          ...(writeMode === 'virtual-write' && {virtualBasalUnits: true}),
          expectedDeviceId: workspace.relay.deviceId,
          clientRequestId: id,
          recoveryProtocolVersion: protocolVersion,
        },
      };
      let receipt = await relayClient.invoke(call);
      if (!receipt.operationId && protocolVersion === 2 && receipt.errorCode !== 'not_submitted') {
        receipt = await relayClient.recoverSubmission(id, call);
      }
      const status = receipt.errorCode === 'execution_status_unknown' ? 'unverified' : (receipt.status || 'unknown');
      const errText = receipt.error || (['failed', 'rejected', 'unverified'].includes(status) ? receipt.summary : '');
      const result = {
        status,
        clientRequestId: id,
        ...(receipt.operationId ? {operationId: receipt.operationId} : {}),
        ...(receipt.diagnostics?.code ? {code: receipt.diagnostics.code} : {}),
        ...(errText ? {error: errText} : {}),
      };
      if (coordinationDir) {
        await recordWorkspaceAction(coordinationDir, workspace.id, {
          at: Date.now(),
          agentId: 'quick-action',
          agentName: '快捷指令',
          source: 'quick_action',
          tool: name,
          parameters: args,
          reason: String(args?.reason || mealFood || ''),
          status: result.status,
          operationId: result.operationId,
          patientOverride: true,
        }).catch(() => {});
      }
      if (name === 'aaps_record_carbs' && result.status !== 'failed' && result.status !== 'rejected' && Number(args?.carbsG) > 0 && appendMeal) {
        const mealLabel = String(mealFood || args?.reason || `碳水 ${args.carbsG}g`).trim().slice(0, 160);
        await appendMeal({
          id,
          food: mealLabel.includes('g') || mealLabel.includes('克') ? mealLabel : `${mealLabel}（${args.carbsG}g 碳水）`,
          carbsG: Number(args.carbsG),
          ...(typeof mealAbsorptionType === 'string' && mealAbsorptionType ? {absorptionType: mealAbsorptionType} : {}),
          ...(Number(mealFatG) > 0 ? {fatG: Number(mealFatG)} : {}),
          ...(Number(mealProteinG) > 0 ? {proteinG: Number(mealProteinG)} : {}),
          eatenAt: new Date().toISOString(),
        }).catch(() => {});
      }
      actions.push({
        tool: name,
        summary: summarizeQuickAction(name, args),
        parameters: args,
        status: result.status,
        operationId: result.operationId,
        ...(result.error ? {error: result.error} : {}),
      });
      return result;
    };

    try {
      if (coordinationDir) {
        return await withWorkspaceWriteLock(coordinationDir, workspace.id, {
          agentId: 'quick-action',
          agentName: '快捷指令',
          tool: name,
        }, doWrite);
      }
      return await doWrite();
    } catch (error) {
      const msg = error?.message || '设备执行失败';
      actions.push({tool: name, summary: summarizeQuickAction(name, args), parameters: args, status: 'failed', error: msg});
      return {status: 'failed', error: msg};
    }
  }

  const conversation = [
    {role: 'system', content: QUICK_SYSTEM_PROMPT + '\n\n当前工作区实时快照（JSON）：\n' + JSON.stringify(compactContext)},
    ...cleanMsgs,
  ];

  const candidateModels = [...new Set([model, ...FALLBACK_MODELS])];
  let activeModel = model;
  async function callModelWithFallback() {
    let lastError = null;
    for (const candidate of candidateModels) {
      try {
        const response = await fetcher(baseUrl + '/chat/completions', {
          method: 'POST',
          headers: {Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
          redirect: 'error',
          signal: AbortSignal.timeout(25_000),
          body: JSON.stringify({
            model: candidate,
            messages: conversation,
            tools,
            tool_choice: 'auto',
            temperature: 0.15,
            max_tokens: 512,
            stream: false,
          }),
        });
        if (!response.ok) {
          lastError = Object.assign(Error(`模型 ${candidate} 返回 HTTP ${response.status}`), {status: 502});
          continue;
        }
        const data = await response.json();
        activeModel = candidate;
        return data;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? Object.assign(Error('快捷指令模型服务暂时不可用'), {status: 502});
  }

  let finalReply = '';
  for (let step = 0; step < 4; step++) {
    const data = await callModelWithFallback();
    const msg = data?.choices?.[0]?.message;
    if (!msg) break;
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!toolCalls.length) {
      finalReply = String(msg.content || '').trim();
      break;
    }
    conversation.push({role: 'assistant', content: msg.content ?? '', tool_calls: toolCalls});
    for (const tc of toolCalls) {
      const fnName = tc?.function?.name;
      let parsedArgs = {};
      try { parsedArgs = JSON.parse(tc?.function?.arguments || '{}'); } catch {}
      const toolResult = await executeTool(fnName, parsedArgs);
      conversation.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  if (!finalReply) {
    finalReply = actions.length
      ? actions.map(a => `${['failed', 'rejected', 'unverified', 'unknown'].includes(a.status) ? '✗' : '✓'} ${a.summary}`).join('；')
      : '已完成检查，暂无需要执行的操作。';
  }

  return {
    reply: finalReply,
    actions,
    glucose: {
      mmolL: decisionContext?.currentMmolL ?? null,
      iobU: decisionContext?.iobU ?? null,
      trendCategory: decisionContext?.trendCategory ?? null,
      sampleAgeMinutes: decisionContext?.sampleAgeMinutes ?? null,
    },
    model: activeModel,
    at: Date.now(),
  };
}

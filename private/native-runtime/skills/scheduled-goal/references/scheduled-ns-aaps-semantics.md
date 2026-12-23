# NS 与 AAPS 数据语义

本文件说明常驻目标实际收到的数据代表什么。字段缺失、陈旧、零值和负值不是同一状态；分析时保留来源、原值和时间，不把不确定性扩大成停止判断的理由。

## Nightscout（NS）

`read_patient_snapshot` 读取用户配置的 NS API。结果包含 `asOf`、`rangeStart`、`entries`、`treatments`、`profile`、`deviceStatus`、`warnings` 和 `unavailableCollections`。请求窗口最多 31 天；当前常驻分析窗口通常是最近 7 天。窗口外没有返回的记录不代表从未发生。

- `entries` 是 CGM 观测。`date`/`dateString` 是观测时间；`sgv` 是读数，原始 `units` 保存在 `sourceGlucose`，归一化后的 `sgv` 以 mg/dL 表示。`direction`、`trend`、`noise`、`device` 等是传感器/来源附带信息，不能替代连续读数。无效记录会过滤并按时间排序。
- mmol/L 会按 18 倍换算为 mg/dL；展示或比较前确认单位，避免重复换算。不同传感器读数、设备回报 BG 与 NS SGV 都保留各自来源。
- `treatments` 是 NS 患者治疗记录，常见字段包括 `eventType`、`created_at`、`timestamp`、`insulin`、`carbs`、`duration`、`rate`、`absolute`、`percent`、`enteredBy`、`notes`。字段受上传端和 AAPS 配置影响；缺字段不能推断为零。记录时间通常是 `created_at`，事件本身也可能另有时间字段，需结合原始记录判断。
- `profile` 是在查询锚点时已生效的配置，不等于当前泵正在执行的速率。基础率、ISF、碳水比和目标按分时段变化，并使用 Profile 自己的时区。
- `deviceStatus` 是 NS 上传的设备/闭环快照，可能延迟或缺失；它不是设备当前状态的权威来源。它可以帮助理解历史，但当前连接、模式、IOB/COB 和泵状态优先读取配置的 AAPS 中转站。
- 若 `unavailableCollections` 包含某集合，表示该集合读取失败，不是空集合。治疗数为 0 只描述返回窗口中未见记录，不能证明没有进食、运动或未记录事件。

## AAPS 中转站

常驻目标通过 `read_goal_observation` 一次读取血糖历史和配置设备状态，通过 `aaps_read_history` 读取中转站可见的治疗/命令记录。NS 和中转站按用户配置视为同一患者，但各自数据不得拼成一条来源不明的记录。

- 状态中的 `bg`/`bg_mgdl`/`glucose` 与 `units`、`direction`/`trend` 是中转站上报的设备读数和趋势。先看明确单位；字段同时存在时以其原始语义和单位为准，不能把 mmol/L 当 mg/dL。
- `iob` 是设备上报的净活性胰岛素估计，具有正负号。正值通常表示仍有净活性胰岛素；负值可能来自基础率减少/暂停相对计划输注形成的净差额，仍是有效的带符号信息。不可取绝对值、截成零、因负号判无效，或把它解释为“负剂量”。结合时间戳、近期 bolus 和基础率历史理解其当前意义。
- `cob` 是设备侧碳水估计，不是完整饮食日志。`cob: 0` 表示字段上报为 0，不保证近期无人进食；未上报则是未知。NS 有治疗记录而 AAPS COB 不同，分别记录两边读数及时间，不覆盖或求和。
- `currentBasalUph` 表示中转站明确上报的当前执行基础率；它不同于 NS/Profile 的计划基础率，也不同于某条临时基础率请求。只有字段与时间戳有效时才称“当前执行值”；未上报不等于 0，也不应用 Profile 值冒充实际值。
- `aaps_temp_basal_absolute(rateUph, durationMinutes)` 设置指定时长内的最终绝对速率（U/h），不是追加剂量。相对原执行率的净差额需有同一时段设备实际基础率作为基线；若 `currentBasalUph` 未上报，不能用 NS/Profile 计划值断言实际净增加了多少胰岛素。`aaps_temp_basal_percent` 表示相对 Profile 计划基础率的百分比，不证明泵实际输注或净差额。报告请求时区分最终参数与估算效果。
- `loop_mode` 是设备/闭环模式的上报。它与 `pump_connected`、`offline`、`online`、`last_seen` 是不同字段：泵在线不必然表示闭环正在自动调节；字段缺失时不要推断模式。
- `fieldFreshness`、`sourceTimestamps`、`statusUploadAt` 描述数据年龄。`recent`、`stale`、`unknown` 是时间质量标签，不是值有效/无效的标签。保留原始值，说明时间并降低其对“现在”的权重；随后用趋势、其他时间点和设备历史继续判断。尤其不得把陈旧的负 IOB 改成无 IOB。
- `aaps_read_history` 返回的 `source`、`coverage`、`requestedHistoryMinutes`、`possiblyTruncated` 必须一起阅读。中转站历史通常是 Agent/命令回执派生记录，不等于 AAPS 全部治疗历史，也不一定代表实际输注；将其用于核对相应操作和时间线，不与 NS `treatments` 去重拼接，也不把请求量称为实测输注量。
- 操作状态中 `accepted` 表示请求收到，`pending`/`unknown` 表示尚无终态；只有原操作 ID 的终态回执才能报告操作结果。不得把不完整的 history/audit 当作命令失败或成功。若 Agent 自己报告的 operation ID 与工具结果不一致，以绑定原请求的工具返回为准，并明确纠正旧叙述。

## 决策使用

把 CGM 连续变化、设备当前读数、带时间的 IOB/COB、Profile、NS 治疗记录和中转站命令记录按各自时间轴合并分析，但不合并来源。优先回答“当前证据最支持什么、它意味着什么、下一步做什么”；只展开会改变本轮判断的缺失信息或备选解释。缺少饮食/运动记录不是没有活动的证据，也不是拒绝分析的条件。未知字段保持未知；其他已知信息仍可用于判断。不得编造患者参数、实际摄入或实际输注。

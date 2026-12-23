---
name: wake-hooks
description: 主动唤醒钩子（OPD Hook）编写指南。在调用 set_next_wake 登记复查条件时使用：把当前临床意图翻译为纯曲线数值原语（glucose_threshold / glucose_hold / slope_threshold / slope_inflection / forecast_deviation）并附带 label 与 plan 行动预承诺。
---

# 主动唤醒钩子（Pure-Curve Wake Hooks）

底层 `set_next_wake.conditions[]` **只按血糖曲线的纯数学/几何变化求值**（零阶值、滞留、一阶导、二阶导拐点、预测残差），不包含任何硬编码业务语义。业务含义由你在每条条件的 `label`（短标签）与 `plan`（命中后预定行动）中填写。

## 1. 五个纯曲线原语速查

- **`glucose_threshold`（0 阶瞬时）**：`above` / `below`。用于硬红线（如跌破 `4.5` 或突破 `10.5`）。
- **`glucose_hold`（0 阶滞留 + 30m 斜率门控）**：`above` / `below`、`holdMinutes`（默认 `20`）、`waitMinutes`（默认 `15`，防止刚登记即自触发）、`minSlope30m`（高位默认 `-1.0`，避开有效下降段，且不惧 15m 单点毛刺）。
- **`slope_threshold`（1 阶速度）**：`abovePerHr` / `belowPerHr`、`windowMinutes`（默认 `15`）、可选 `minBg` / `maxBg`。仅在登记后到达的**新 CGM 点**上求值。
- **`slope_inflection`（2 阶拐点/变号）**：`direction: "up" | "down"`、`minDeltaPerHr`（默认 `2.0`）、`minSlopePerHr`（默认 `+1.5`）/ `maxSlopePerHr`（默认 `-1.5`）、可选 `fromBelowPerHr` / `fromAbovePerHr`、`minBg` / `maxBg`。仅在**新 CGM 点**上求值。
- **`forecast_deviation`（单边/对称短程线性残差）**：`aboveMmolL` / `belowMmolL`（或对称 `deviationMmolL`）、`sustainSamples`（默认 `2`）。仅在登记后 **20 分钟内**比对实测是否偏离简单线性外推线。

> 另始终用顶层 `afterMinutes`（或 `{type: "time", afterMinutes}`）挂一个**兜底定时器**，杜绝漏睡；待确认回执时附加 `operation_terminal`。

## 2. 六类常见场景推荐组合

1. **餐后观察起效拐点**（刚进食/补碳，尚未起升）
   - `slope_inflection`: `{direction: "up", minBg: 6.5, fromBelowPerHr: 0.8, minSlopePerHr: 1.8, minDeltaPerHr: 2.0, label: "上翘拐点", plan: "确认吸收启动，核对剩余碳水与 IOB 后立即补餐后针"}`
   - `slope_threshold`: `{minBg: 7.5, abovePerHr: 2.4, label: "快速爬坡", plan: "增速偏快，不等破高阈值先小步抢跑压峰"}`
   - 兜底 `afterMinutes: 30`
2. **高位滞留防久拖不补**（当前 `≥ 8.5` 犹豫观望）
   - `glucose_hold`: `{above: 8.5, holdMinutes: 20, waitMinutes: 15, minSlope30m: -1.0, label: "高位滞留", plan: "持续高位且 30m 降幅不足 0.5，不再观望直接补针向 6.0 拉回"}`
   - `forecast_deviation`: `{aboveMmolL: 0.8, sustainSamples: 2, label: "高于预期", plan: "药效弱于预期，核对并补校正剂量"}`
   - 兜底 `afterMinutes: 25`
3. **补针后防药效反转 / 高脂二次加速**
   - `slope_inflection`: `{direction: "up", minBg: 7.0, fromBelowPerHr: -0.5, minSlopePerHr: 1.2, minDeltaPerHr: 2.5, label: "止跌反翘", plan: "下降趋势反转抬头，复核 IOB 并决定是否追加"}`
   - `slope_threshold`: `{maxBg: 5.8, belowPerHr: -2.0, label: "低位急降", plan: "逼近低糖区，立即暂停基础率或设高临时目标"}`
   - 兜底 `afterMinutes: 30`
4. **中位爬坡抢跑**（`6.8–8.0` 尚在目标内但抬头）
   - `slope_threshold`: `{minBg: 7.2, abovePerHr: 2.4, label: "起飞抢跑", plan: "趁早干预，避免叠加起效延迟冲破 10"}`
   - `glucose_threshold`: `{above: 9.0, label: "破 9.0", plan: "按预测校正量执行补针"}`
   - 兜底 `afterMinutes: 30`
5. **低糖急降防线**（高 IOB / 运动后 / 夜间下降）
   - `glucose_threshold`: `{below: 4.5, label: "低糖线", plan: "立即保护并评估是否需要快碳告警"}`
   - `slope_threshold`: `{maxBg: 5.8, belowPerHr: -2.0, label: "急降预警", plan: "提前停基础率或设高临时目标缓冲"}`
   - 兜底 `afterMinutes: 15`
6. **夜间平稳低噪音守护**（`4.8–7.5` 平稳）
   - `glucose_threshold`: `{below: 4.5, above: 8.8, label: "夜间边界"}`
   - `slope_inflection`: `{direction: "up", minBg: 7.2, minDeltaPerHr: 2.5, minSlopePerHr: 1.8, label: "夜间抬头", plan: "疑似迟发后升，评估小剂量校正"}`
   - 兜底 `afterMinutes: 60`

## 3. 写法原则（OPD 闭环 + 低噪音）

- **必写 `plan`**：当你本轮决定“再看一会儿”时，把“满足该条件就立即做什么”写进 `plan`。下轮命中后系统会原样回传【上轮预定行动】，直接兑现承诺，避免反复犹豫。
- **不滥挂过密钩子**：每组建议 **2–4 条互补条件**（1 条上行/滞留 + 1 条下行保护 + 1 条兜底 `afterMinutes`），不要在平稳期把阈值收得太窄制造噪音。
- **尊重自动门控**：`slope_threshold` / `slope_inflection` 不会对登记前的旧数据自触发；`glucose_hold` 默认有 `waitMinutes: 15` 等待期，可按需设为 `10–30`。

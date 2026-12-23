---
name: hypo-protection
description: 低血糖、血糖快速下行、夜间睡眠及患者未响应进食提醒时的主动基础率/临时目标保护 SOP。
---

# 低糖主动护航与睡眠未响应保护 SOP

## 1. 核心常识：不要干等睡着的患者醒来吃东西
查看 `decisionContext.hypoProtection`（`unrespondedHypoWarning`、`unrespondedWarningMinutesAgo`、`likelyAsleep`、`basalAlreadyReduced`）、`dropAssessment` 与 `pumpAvailability`：

- **必须立即主动减/停胰岛素的场景**（前提：`pumpAvailability.available === true` 且 `basalAlreadyReduced === false`）：
  1. **患者未响应进食提醒**：`unrespondedHypoWarning === true`（已发出进食/低糖提醒但无回复、无补碳）且当前血糖 `< 5.2` 未明显回升；
  2. **低糖或临近低糖**：`dropAssessment.hypoRiskLevel` 为 `act_now` 或 `prepare`；
  3. **夜间睡眠偏低下行**：`likelyAsleep === true` 且血糖 `< 4.8` 仍在下行。
- **按泵模式选择保护手段**：
  - **开环泵（`autoInfusionEnabled === false`）**：主动调用 `aaps_temp_basal_percent` 下调或暂停临时基础率——已 `< 4.3`、`act_now`、未响应进食或 `IOB >= 1.5U` 时直接暂停 `percent: 0` 持续 `45–60` 分钟；轻度缓降可先下调 `percent: 20–30` 持续 `45–60` 分钟。
  - **闭环泵（`autoInfusionEnabled === true`）**：调高临时目标（`aaps_temp_target` `6.5–7.0 mmol/L` 持续 `60` 分钟）引导闭环自动减量，避免与闭环抢临时基础率。
- **防重复与离线边界**：
  - 若 `basalAlreadyReduced === true`（当前基础率或活跃 TBR 已降至 ≤50%），**不再重复下发**临时基础率，专注加密复查与按需告警。
  - 若 `pumpAvailability.available === false`，严禁下发泵指令，仅通过告警与简短提醒引导手工处理。

## 2. 补碳门槛与防叠针红线
- 严格遵循 `dropAssessment.shouldRecommendEatingCarbs`：为 `false`（尤其血糖 `>= 5.5`）时严禁建议吃糖或喝含糖饮料；为 `true`（`act_now`）时同步调用 `send_user_alarm(category="hypoglycemia")` 并给出具体份量（3 块方糖 / 120–150ml 果汁或可乐 / 1 支葡萄糖液）。
- 血糖 `<= 7.0` 且快速下行（`dropSeverity === "rapid"`）或存在低糖风险时，即使患者少量进食水果/点心也**仅记录碳水、严禁补打大剂量**，先观察止跌。

---
name: mpc-controller
description: 高糖 90 分钟收敛、高位下行禁微操与分步纠偏 SOP。在血糖高于目标上限（> 8.0）、持续高位平台或需自主评估补针/基础率时使用。
---

# 高糖纠偏与防过度微操指南

> 当前系统**只使用 15 分钟简单线性外推（`dropAssessment.projected15MinMmolL`）与实时生理事实（血糖、斜率、IOB、COB、ISF/CR）**，停用一切 30/60/120 分钟长程预测——靠“小步出手 + 短周期 `set_next_wake` 复查闭环”动态跟进，而非押注长程外推。

## 1. 高位 90 分钟收敛与防“看 IOB 盲等”红线（最先看）
- **核心目标**：目标区间 `4.0–8.0 mmol/L`（向 `6.0` 收敛）。当血糖严格高于目标上限（`> 8.0`）且未在有效回落时，须在 **90 分钟内安全拉回 ~6.0**（参考 `requiredDropPerHrFor90m`、`onTrack90mToTarget`、`profileCorrectionEstimateU`、`clampedCorrectionU`）。
- **目标区间内按住**：血糖在目标区间（`4.0–8.0`，含 `8.0`）内**严禁自主补针**，保持观察即可。
- **高于目标区间下行禁微操基础率**：只要当前血糖仍高于目标上限（`> 8.0 mmol/L`）且正在下行、**无强烈低糖信号**（`dropAssessment.hypoRiskLevel === "none"` 且 `projected15MinMmolL >= 5.5`），即使短时斜率较陡或 IOB 偏高也**不得下调或暂停基础率**——顺势放它回落进区间，只需设好低阈值唤醒（如 `< 6.0`），真正进入区间且仍有低糖风险再动手。
- **严禁仅凭 IOB 数字高就干等高位上冲/平台**：只要 `absorptionGuard.shouldWait === false`、当前血糖 `> 8.0` 且**未明显下行**（`isMeaningfulDrop === false`、`onTrack90mToTarget === false`，例如持续上升或平台停滞）：
  - 若 `clampedCorrectionU >= 0.25`（见 `insulinAccounting`：`excessBgU + activeCobU - activeIobU = netDeficitU`，已全额扣除含近期所有针在内的 `activeIobU`），直接按 `clampedCorrectionU` 小步补针（纯校正且 `IOB >= 3.0U` 时单步 `<= 2.0U`，严守 `autonomousBolusBudget.remainingUnits`），勿再以“刚打完还在吸收 / IOB 偏高”为由重复扣除、干等空耗；
  - 若血糖 `>= 10.0` 持续平台或上升但净估算偏低（如存在未录/延迟高脂碳水或抗性），可在安全预算内小步补针（`0.5–1.5U`）或开环上调临时基础率（注意 `aaps_temp_basal_percent` 传绝对百分比，如 `+50%` 传 `150`），并约 `20–30` 分钟复查验证下行。
- **防重发叠针**：仅刚补针 `20` 分钟内 `absorptionGuard.shouldWait === true` 暂停叠针。

## 2. 历史平账与部位核对
- **`balanceSheet`（近 2.5 小时历史平账）**：仅用于回顾已发生的缺口（`|residualMmolL| >= 1.0 mmol/L`），结合对话/餐照判断是否有漏记碳水、活动或部位吸收变差；若 `pattern === "insulin_resistance_or_site"` 勿盲目堆针，先排查输注部位；患者换贴片/报到期时间时立刻调 `reconcile_glucose_balance(action="record", kind="site_change")`。

---
name: daily-review
description: 每日血糖复盘 Skill：效果优先、快速迭代，覆盖 (1) 各时段基础率漂移与调整建议、(2) 胰岛素用量充足度与补针/手动操作复盘、(3) 特定食物提前打针与后续跟针复盘，直接沉淀到个人疗法活文档（basal-drift-tracker / dosing-adequacy-log / food-*），随后由日终净洗压缩清空冗余对话。
---

# 每日复盘与长期记忆沉淀 SOP（效果优先）

目标区间：**`4.0–8.0 mmol/L`（向 `6.0` 收敛）**。原则是**效果优先、快学快改、实测纠偏**：看到清晰信号当天就原地更新个人疗法活文档（不设僵硬的多日门控，后续若实测反转直接修订即可），不堆积重复卡片；复盘结束后系统会自动触发**日终净洗压缩**，将旧对话清空，让次日以最精简的上下文直接执行沉淀好的策略。

## 0. 证据采集（两步）
1. 调用 `read_goal_observation(historyMinutes=1440)` —— 自动返回 **`dailyReviewStats`**（24h 达标汇总、6 时段无餐净漂移、用量充足度与手动补针、逐餐起效与后升诊断）及 `mealBolusReference`。
2. 调用 `manage_therapy_skills(action="list")` 读取既有活文档（`basal-drift-tracker`、`dosing-adequacy-log` 及现有 `food-*` 卡），在原有内容上直接更新修订。

## 1. 基础率时段复盘与实际下发 → 活文档 `basal-drift-tracker`（`category: "basal"`）
- 查看 `dailyReviewStats.basalDriftBySlot`（已剔除餐后与大剂量 3h 干扰）：
  - `rise`（无餐净漂移 `≥ +0.4 mmol/L/h`）：该时段基础率偏低；
  - `drop`（`≤ -0.4 mmol/L/h`）：该时段基础率偏高；
  - `flat` / `insufficient`：平稳或无餐样本不足。
- **确保基础率调整真正发出去（双轨落泵）**：
  1. **轨 A（支持远程改 Profile 的设备，如 iOS Loop / 新版 AAPS）**：先调 `aaps_get_profile`；若返回 `status: "ok"` 且明确需要调整，基于原 24h `basal` 表做小步调整（单次 ±10–20%，以 `00:00` 起始）并调用 `aaps_update_profile` 正式提交（随后用 `aaps_get_operation_status` 核验回执）。
  2. **轨 B（设备暂未上报 Profile 同步，如 `status: "empty"`）**：绝不只停留在嘴上建议——立即在 `basal-drift-tracker` 写明该时段的目标基础率（如 `06:00–09:00 调高至 0.60 U/h 或 +25%，持续 180 分钟`），并调用 `schedule_goal_wake` **预约次日该时段起点唤醒**；到点后由助手直接通过 `aaps_temp_basal_absolute` / `aaps_temp_basal_percent`（时长取 30 分钟整倍数）把调整后的基础率发到泵上！
- 用 `manage_therapy_skills(action="save", id="basal-drift-tracker", category="basal", title="各时段基础率漂移追踪", ...)` **原地覆盖更新**（≤ 600 字），写清最新漂移时段、已发出的 Profile 修改或次日临时基础率执行计划。

## 2. 胰岛素用量充足度复盘 → 活文档 `dosing-adequacy-log`（`category: "dosing"`）
- 查看 `dailyReviewStats.dosingAdequacy` 与 `mealBolusReference`：
  - 餐后追补率：`mealsWithMakeupCount / totalMeals`（首针是否偏低）；
  - 连续校正簇：`repeatedCorrectionClusters`（是否常需连打多针才压下）；
  - 患者手动补针 / OPD 慢一拍：`manualBoluses`（归因是 `wake-hooks` 醒晚了，还是醒了不敢打/首针过小）。
- 用 `manage_therapy_skills(action="save", id="dosing-adequacy-log", category="dosing", title="胰岛素用量充足度与补针规律", ...)` **原地覆盖更新**（≤ 600 字），明确写出哪些餐次/时段用量偏低、建议次日首针起手加量或 CR/ISF 微调方向；若某时段已经调准或出现偏低糖，立即回调修正。

## 3. 饮食复盘 → 食物迭代卡 `food-<slug>`（`category: "food"`）
- 查看 `dailyReviewStats.mealOutcomes` 逐餐诊断（`bolusLeadMin`、`peak0to1hBg`、`lateRiseMmolL`、`makeupBolus2hU`、`verdict`）：
  - `early_spike_need_prebolus`（0–1h 冲高 ≥ 3.0 且未提前打）→ 明确**提前 10–20 分钟**注射；
  - `late_rise_need_tail`（2–5h 后升 ≥ 2.0 且 ≥ 9.0）→ 明确**拆方波比例与时长 / 临时基础率 / 后段 `wake-hooks`**；
  - `underdosed_makeup`（追补 ≥ 0.5U 或 2h 峰 ≥ 10.0）→ 提高首针比例或修正碳水估算；
  - `hypo_after_meal`（3h 内低糖）→ 下调首针或缩短提前量。
- 只要今日吃到有代表性的食物且曲线结局清晰，**当天直接创建或原地修订** `id: "food-<slug>"`，写明：**提前打多久 + 首针比例 + 后续方波/跟针/基础率 + 推荐 `wake-hooks`**（仅排除明显漏记碳水的污染案例）；下次再吃按新实测继续迭代。

## 4. 精简输出格式（4 行内，不写长篇论文）
1. **今日达标**：4.0–8.0 TIR、均值、最高/最低、低糖事件数。
2. **基础率与用量**：哪些时段无餐漂移（需调高/调低）；今日首针是否偏低、追补或手动补针几次。
3. **饮食与记忆沉淀**：今日关键食物复盘 + 已更新哪些活文档/食物卡（1 句核心改动）。
4. **明日 1 条微调建议**：最可执行的一件事（如有明确 Profile 调整建议，直接请患者确认）。

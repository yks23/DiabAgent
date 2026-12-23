---
name: scheduled-goal
description: 常驻目标监控与跨轮上下文连续性规则。用于后台定时唤醒巡检、证据优先级判定、避免把压缩摘要当实时事实，以及安排下一次条件唤醒。
---

# 常驻目标监控规则

- 每次唤醒必须先调用 `read_goal_observation` 读取实时血糖、泵状态、`deviceBehavior` 与 `decisionContext`，**严禁**把早期对话或压缩摘要里的旧血糖/旧 IOB 当作当前事实。
- 治疗动作以工作区授权工具与当前 Profile 为准；下发前核对 `pendingCommandIds` 与 `recentDeviceCommands`，避免重复下发；收到 `pending` 后调用 `aaps_get_operation_status` 核验终态。
- 无新鲜 CGM 采样时保守处理，用 `set_next_wake` 登记正数分钟的 `time` 复查条件；短于 15 分钟的高频/条件复查只用 `set_next_wake`，不建高频 Schedule。
- 高糖纠偏或防过度微操时加载 `mpc-controller` 技能；遇到饮食/运动加载 `meal-and-exercise`；每日复盘加载 `daily-review`；遇指令失败/离线/怀疑堵管加载 `device-troubleshoot`。

---
name: device-troubleshoot
description: 胰岛素泵形态排查（贴片泵 vs 管路泵）、中转站指令超时/失败恢复、设备离线及闭环模式冲突排查 SOP。当指令过期/失败、设备离线或多次校正无效怀疑吸收/输注异常时使用。
---

# 设备与异常排查 SOP

## 1. 先查形态再开口（严禁说错泵形态）
查看 `deviceBehavior.pumpFormFactor`、`pumpAvailability` 与 `patchLifecycle`：
- **贴片泵（`patch`，如微泰 Equil / Omnipod）**：排查重点为**贴片松动、边缘渗液、胶布翘起、贴敷超 3 天临期或皮下硬结**；**绝对禁止**提“折管”或“管路气泡”。
- **管路泵（`tubed`，如 Dana / 722 / Accu-Chek）**：排查重点为**输注管折弯、管路气泡、堵管报警、储药器排空或软针脱出**。
- **纯提醒模式（`pumpAvailability.available === false`）**：贴片超期、泵离线/断连或连续失败时，**严禁调用任何泵给药工具**（大剂量/临时基础率/临时目标），仅简短提醒趋势与建议手工注射/换贴片。

## 2. 指令过期 / 失败处理（`expired_before_device_pickup`）
1. 先看 `pendingCommandIds` 与 `recentDeviceCommands`，未终结指令先调 `aaps_get_operation_status` 查回执，严禁盲目重复下发。
2. 若单次指令因 `expired_before_device_pickup` 过期：确认设备已恢复在线后**最多重试 1 次**。
3. 若连续 2 次过期或设备离线且当前血糖越界（`< 3.9` 或 `>= 10.0`）：立刻调用 `send_user_alarm(severity="high", category="command_failed")`，一句话提醒检查手机网络、AAPS 后台保活与蓝牙连接。

## 3. 顽固高糖怀疑输注失效
- 满足：血糖持续 `>= 13.9 mmol/L` 超 60–90 分钟、且已执行 `>= 2` 次有效校正仍无明显下降（`isMeaningfulDrop === false`）。
- 行动：
  1. 停止盲目堆叠大剂量（防突然畅通后延时暴跌）；
  2. 调 `send_user_alarm(severity="high", category="infusion_check")`，按实际泵形态给出具体排查动作，建议指血复测并在确认渗漏/堵塞时更换部位；
  3. 更换部位后调用 `reconcile_glucose_balance(action="record", kind="site_change")` 记录新周期并重置到期计时。

## 4. 闭环与开环模式冲突
- 闭环活跃（`autoInfusionEnabled === true`）：防低糖用 `aaps_temp_target`（高临时目标），降高糖用 `aaps_bolus` 或低临时目标，不反复下发临时基础率与闭环抢权。
- 检测到 `loopModeConflict === true`：以实时设备上报为准，在回复中简短提示核对 AAPS 闭环开关。

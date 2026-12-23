# Diab Agent Loop

独立的服务器端血糖目标 Agent 与管理看板。不依赖手机 App。Agent 按 5 至 240 分钟的间隔读取 Nightscout 和可选的 AAPS 状态、治疗记录，使用模型分析并按需调用仿真。看板可创建、重命名、启动和暂停多个 Agent，通过 SSE 更新运行状态、决策记录和回执。


## 代码结构

| 路径 | 内容 |
| --- | --- |
| `harness/src/goal-service.mjs` | 周期调度、会话恢复、单轮决策和回执日志 |
| `harness/src/goal-console*.mjs`, `harness/goal-console/` | 看板 API、实时通知和浏览器前端 |
| `harness/src/shared/`, `harness/profiles/` | 共用工作流、模型与工具配置 |
| `harness/skill-source/` | 固定提交的 Skill 子模块，含 Nightscout、分析和 LoopInsight 仿真运行时 |
| `harness/skills/scheduled-goal/` | 常驻 Agent 的 Skill 补充，在 `read_glucose_skill` 入口与上游 Skill 一同提供 |
| `harness/deploy/`, `harness/tests/` | systemd 用户单元和回归测试 |

## 构建与测试

需要 Git、Node.js 24+ 和 npm。部署需要 Linux、systemd 用户会话和 `flock`；测试不需要云端凭据。

```sh
git submodule update --init --recursive
npm --prefix harness ci
npm --prefix harness run setup:skill
npm --prefix harness test
```

`setup:skill` 安装并构建 Skill 运行时；`test` 会先构建调度器共享代码。只构建可用 `npm --prefix harness run build:goal`。部署步骤见 [DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## 配置和使用

1. 登录看板，点「新建 Agent」。填写目标、决策间隔和 Nightscout；可配置患者资料、目标范围和 Profile。
2. 填写 OpenAI 兼容模型服务地址和 API Key，点「获取可用模型」并从下拉框选择模型。地址或 Key 变更后必须重新获取列表。
3. 如需 AAPS，填写中转站根地址、设备 ID 和 AI Key。「测试中转站连接」只查设备状态，不发送操作，也不验证写入权限。
4. 保存并启动。运行中可测试模型或中转站草稿，暂停后才能保存连接配置。中转站迁移及写入白名单规则见部署文档。

同一个 Agent 配置的 NS 与 AAPS 设备视为同一患者，不要求额外官方配对。设备状态和操作记录以 AAPS 中转站为准。NS 的患者观测、治疗历史和预测保留来源；两源冲突本身不阻断合规的请求，不拼接重复治疗事件。中转站字段缺失或过期时保留未知，不用 NS 记录代填；中转站接收记录也不等于实际输注。

饮食、运动等活动可能漏记。常驻 Agent 会用同一份 NS 快照的曲线和记录覆盖情况比较候选解释。运行时提供趋势延续、衰减、平台三种只读参考，把带时间戳的条件趋势随轮次保存，并在后续用匹配的新 CGM 复核。趋势吻合不能证明活动发生；推断不会回填患者记录或变成操作参数。发送前拦截会带上具体原因和未提交标记。

`private/` 存放访问密钥、用户配置、运行记录、模型会话和操作日志，必须留在部署机器。仓库不包含手机端、AAPS 中转站服务或服务器生产配置。

Agent 在同一个持续目标 session 中定期运行，不为每轮创建新会话。宿主提供确定性计算的 Profile 时段、低值样本跨度、变化率和滚动窗口差异；模型按需用 `check_goal_conditions` 检查条件计划，用 `schedule_goal_wake(afterMinutes, reason)` 安排额外复查。正式 DSH 的登录、启停和仿真命令见 [运维交接](docs/HANDOFF.md)。

### 网页开发会话

在运行 Codex 的主机上执行 `python3 ops/run-developer-bridge.py` 可部署桥接容器并启动项目专用巡检进程。巡检每 15 秒检查容器、Codex 控制套接字和桥接 HTTP 响应。连续两次发现同类故障时重建桥接容器；Codex 本身离线时等待其恢复。状态变化记录在 `private/developer-bridge/watcher.log`。

新建工作台时会一并部署开发会话桥接。桥接使用 Docker 的 always 重启策略，即使先于 Codex 启动也可监听网页请求。Docker 会创建缺失的用户专属临时目录，启动脚本设置目录归属后以用户身份运行桥接；Codex 就绪后的下一次请求即可重新连接。宿主机辅助巡检仍可通过 `python3 ops/watch-developer-bridge.py` 单独运行。

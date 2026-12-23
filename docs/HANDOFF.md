# DSH 运维交接

[正式会话工作台](https://diabagent.example.com/agent-console/)

平台使用 `private/console-key` 中的 Admin Key 登录。侧栏的「真机」和「仿真」Workspace 已绑定现有设备。进入 Workspace 后，填写名称即可新建和启动 Agent。要绑定新设备，使用「连接 Workspace」，填写中转站 URL、设备 ID 和设备 AI Key。原仿真链接会跳转到统一入口并选中仿真。

新建 Agent 复用平台模型和所属 Workspace 的设备连接。新连接的配置保存在 `private/managed-native/workspaces/`，会话单独保存在 `private/managed-native/` 下。已知 Sim 中转站的虚拟设备使用 `virtual-write`，新接入的真机默认使用只读权限。

同一 Workspace 的新 Agent 继承已配置的 Nightscout、血糖范围、扫描间隔和每日复盘时间。各 Agent 独立登记临时复查条件。

新建 Agent 时可展开「可用工具」查看工具清单。「允许操作设备」默认关闭。`ops/test-device-bindings.json` 按中转地址和设备 ID 配置已验证的仿真或隔离台架；这些 Workspace 支持逐项授权。Agent 只注册所选操作。未选择任何操作时为只读。

侧栏可暂停、强制停止或删除 Agent。外部运行的 Agent 从 `ops/native-externals.json` 注册；新建 Agent 由平台管理。删除会停止运行、移出列表，并把原会话归档到 `private/deleted-native/`。右栏的设备数据通过 `GET /api/dsh/device?agent=ID` 查询，设备上报与 Profile 计划基础率分别显示。设备写入时间线通过 `GET /api/native-workspaces/ID/writes` 按时间读取同一 Workspace 下各 Agent 的提交记录。

Workspace 和 Agent 可分别在侧栏重命名。名称保存在 `private/managed-native/names.json`，连接与会话仍由各自的稳定 ID 绑定。

「修改测试代码」会执行所提的修改，产物写入 `private/code-edits/<任务 ID>/files/`。工作台可以查看修改过的文件。首次请求 `POST /api/code-edits` 创建并执行任务，`GET /api/code-edits/<任务 ID>` 查看结果。

登录部署服务器：

```sh
ssh -J ubuntu@<jump-host-ip>:22 deploy@<internal-host-ip>
```

在服务器上运行：

| 用途 | 命令 |
| --- | --- |
| 启动或复用正式监测和台架碳水写入 | `diab live-record` |
| 进入正式会话 | `diab live resume` |
| 列出正式会话 | `diab live list` |
| 查看正式实例日志 | `docker logs --tail 50 diabagent-native` |
| 停止正式实例 | `docker stop diabagent-native` |
| 通过 Sim 中转站读取虚拟泵 | `diab sim-read` |
| 通过 Sim 中转站提交 1 g 虚拟碳水记录并核对执行回执 | `diab sim-write` |
| 查询同一条 Sim 命令的执行回执 | `diab sim-status CMD_ID` |
| 运行本地全流程事件仿真并生成回放 | `diab sim` |
| 向物理隔离的 AAPS 台架提交一条碳水测试记录 | `diab bench-write` |
| 查询同一条台架记录的执行回执 | `diab bench-status CMD_ID` |

台架写入使用容器现有的 AAPS 中转配置。每次运行 `bench-write` 提交一条新的 1 g 测试记录。收到 `pending` 表示中转站已接收。若返回 `unverified`，用原命令 ID 查询回执。

正式 Agent 使用 `record-only`。在工作台明确发起台架测试时，可以通过 `aaps_record_carbs` 提交 1 g 碳水测试记录，工作台会展示工具调用结果及命令 ID。

Sim 集成测试通过 `ops/diab.toml` 的 `simulation.relayConfig` 读取独立的虚拟设备配置，调用当前正式容器中的 Agent 运行时代码。凭据存放在 `private/sim-relay.json`。

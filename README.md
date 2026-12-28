# 分身实况 (`agent-topology`)

面向 [Orca](https://www.onorca.dev) 的只读侧栏插件，按 **`项目 → 工作区 → Agent 分身`** 实时展示自动拓扑图、树状列表与对话实况。

## 核心特性

- **自动拓扑 + 链路高亮**：宽侧栏展示三列无隔离拓扑图与 SVG 曲线连接；选中或切换活跃会话时，整条 `项目 → 工作区 → 分身` 链路同步高亮，卡片排序保持稳定不跳动。
- **极简树状列表**：窄侧栏自动切换为分组树状列表，单工作区项目自动合并标题，支持折叠展开与面板内详情钻取。
- **聚焦对话实况**：右侧只读详情展示当前选中分身的真实用户消息与模型回复（自动过滤繁杂工具步骤），支持自然吸底滚动与悬浮「回到最新」。
- **焦点跟随与快捷导航**：支持「跟随焦点」自动定位当前活跃标签页，支持方向键 `↑↓←→` 拓扑导航、`F` 回到当前会话、`R` 立即刷新。
- **纯只读、零写入控制**：不提供发消息、终止、唤醒或执行终端命令等操作。

## 权限与数据说明

- **执行级别**：`trusted-worker`（在本地 Orca 宿主机运行只读 Node.js Worker）
- **声明能力**：
  - `workspace:read`：读取项目、工作区及终端元数据与变更事件
  - `agent:read`：读取各工作区分身状态并订阅 `agent.status.changed`
  - `history:read`：读取本地历史会话元数据
  - `storage:own`：在插件私有存储中缓存状态变更记录
- **本地只读数据库访问**：Worker 仅以 `readOnly: true` 方式读取本机 Orca 数据目录下的 `profile-state.db` 与 `agent-session-domain.db`，用于同步同工作区当前活跃标签页、真实模型名及对话实况展示，不发起任何网络请求，不修改任何本地文件或数据库。

## 安装

```sh
orca plugin install solhao/orca-agent-topology
```

## 本地校验与测试

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

MIT

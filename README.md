# cherry-mega-cook 🍒🍳

> Cherry 大乱炖：让电脑上所有 CLI 一起 mega cook。

把 **外部 CLI** 和 **Cherry Studio 原生 agent** 之间的最后一公里打通：外部 MCP 客户端可以建 Cherry 会话、发消息、拿回复、继续追问；目标 agent 收到的是和 UI 里打字一样的**普通用户消息**。

不修改 Cherry 的任何文件，不重启 Cherry，也不等官方开放 `/v1/sessions`。

> 非官方项目，与 Cherry Studio 官方无关。使用前请阅读 [安全边界](#安全边界) 与 [免责声明](#免责声明)。
>
> 本项目由套着claude壳的大肥鱼完成。
>
> 项目名是 `cherry-mega-cook`；MCP server 名仍叫 `cherry-bridge`（兼容已有配置和工具名）。

## 它解决什么问题

Cherry Studio 的 `cherry-tools` 里有 `session_create` / `session_send`，但它是**主进程内的会话级 MCP**：没有独立进程、没有端口、不落 `mcp_server` 表，外部 CLI 用 stdio 或 HTTP 都调不到。Cherry 也没有对外的会话 API。

这个桥的做法是：在**正在运行的** Cherry 主进程里，通过 Node inspector 调用它自己的交互发送入口 `startAgentSessionRun({ headless: false })`。这正是 UI 和手机远程端走的那条路：

- `getInteractionState()` 是 `interactive`；
- 目标 agent 收到普通 user 消息，没有 `[System: Scheduled task trigger]` 前缀；
- `cherry-tools` 的 cross-session 工具不会被 `SESSION_TOOL_FORBIDDEN` 拦截；
- 同一个会话可以连续发多轮，上下文正常保留。

## 特性

- **11 个 MCP 工具**：建会话、派活、续聊、查状态、读会话、列 agent、知识库检索等。
- **多轮对话**：`session_create` 后可以反复 `session_send`，发送方拿到回复再决定下一条。
- **CLI ↔ CLI / 反向派活**：外部 CLI 可以通过 Cherry 里的 agent 间接调用另一个 CLI；Cherry 原生 agent 也可以在交互回合里用 `cherry-tools` 的 cross-session 工具给本地 CLI agent 派活。
- **不修改 Cherry**：不改 `app.asar`、不改 preload/renderer、不改 schema；控制器只存在于 Cherry 内存里。
- **常驻可用**：本地 daemon 默认监听 `127.0.0.1:27811`，可安装为登录自启；Cherry 重启后自动重连。
- **按需开 inspector**：只在有请求时打开 `127.0.0.1:9229`，空闲 15 分钟自动关闭。
- **兜底作业队列**：inspector 不可用时，建会话可以退回 Cherry 自己的 `agent.task` 队列；这条路有延迟且带定时任务前缀，只作为最后手段。

## 正经使用场景

除了用本地 CLI 去驱动 Cherry 原生的 pi-durable agent（比如自动化 Agent）之外，它还能这么用：

- **多 CLI 编排**：Claude Code、Codex、Antigravity、DSH 互相派活，把 Cherry 当成你的本地 agent 总线。
- **统一入口**：一个 MCP 桥把 Cherry 里的 agent、知识库和工具暴露给所有 CLI，不用每家单独配一遍。
- **长任务外包**：CLI 继续干手头的活，把耗时的调研、生成、浏览器操作丢给 Cherry 里的 agent 跑。
- **多模型对照**：同一个任务派给不同 agent，横向比较结果。
- **跨 CLI 协作**：一个 CLI 建会话，另一个 CLI 读会话，第三个 CLI 续聊——所有 CLI 共用同一套会话上下文。
- **脚本/自动化**：任何能调 MCP 的脚本、CI、定时器，都可以在 Cherry 运行时把任务派进去。

一句话：**让你电脑上所有的 CLI 全都 mega cook (≧▽≦)ノ**。

### 反向：Cherry 原生 agent 给 CLI 派活

桥本身只负责“外部 CLI → Cherry 会话”；反方向不需要桥，Cherry 原生 agent 自带的 `cherry-tools` 就能做：

```text
外部 CLI A
  └─ cherry-bridge（session_create / session_send）
       └─ Cherry 原生 agent（如自动化 Agent / pi-durable）
            └─ cherry-tools（session_list / session_create / session_send）
                 └─ Codex / Claude Code / Antigravity / DSH 等本地 CLI agent
```

前提：

- 原生 agent 必须处于**交互回合**：UI 里发消息，或用桥的 `headless: false` 发起。定时/headless 回合里，cross-session 工具会被 `SESSION_TOOL_FORBIDDEN` 拦掉。
- 原生 agent 要挂有 `cherry-tools` 的 cross-session 工具（比如自动化 Agent）；也可以给它挂 `cherry-bridge`，用同一套 session 工具。
- 目标 CLI 必须是 Cherry 里已经配置好的 local agent，不是任意命令行进程；provider 额度、CLI 登录状态、工具权限照常生效。

已实测：自动化 Agent（`pi-durable`）在原生交互回合里调用 `cherry-tools` 的 `session_list` / `session_create`，成功给 Codex 建会话并拿到回复。因此可以形成“CLI A → Cherry 原生 agent → CLI B”的链，也可以让 Cherry 原生 agent 当调度中枢，把任务分派给多个 CLI。

## 工作原理

```
MCP client (Claude Code / Codex / Antigravity / DSH / ...)
  │  stdio MCP
  ▼
server.mjs  (11 tools)
  │  HTTP + token
  ▼
native-daemon.mjs  (127.0.0.1:27811, persistent)
  │  Chrome DevTools Protocol
  ▼
Node inspector  (127.0.0.1:9229, opened on demand)
  │  Runtime.evaluate
  ▼
Cherry main process
  └─ globalThis.__cherryNativeBridge
       ├─ agentSessionService.create(...)
       └─ startAgentSessionRun({ headless: false })
```

daemon 用 Node 的 `process._debugProcess(cherryPid)` 给运行中的 Cherry 主进程开 inspector，然后在 main process 里安装一个很小的控制器。控制器持有 Cherry 的 `agentSessionService` 和 `startAgentSessionRun`，所有写操作都走 Cherry 自己的服务。

更细的逆向过程、模块定位方式和版本敏感性见 [docs/architecture.md](docs/architecture.md)。

## 要求

| 项 | 要求 |
|---|---|
| Cherry Studio | 正在运行（桥依赖它的本地网关和主进程） |
| Node.js | **>= 24**（使用 `node:sqlite`、全局 `WebSocket`；22.5–23 需要 `--experimental-sqlite`，不推荐） |
| 操作系统 | **目前仅 Windows**（PID 发现用 `netstat -ano`；核心 inspector 机制本身是跨平台的） |
| 端口 | `27811`（daemon）、`9229`（inspector，按需）、`23333`（Cherry 网关） |
| 权限 | 不需要管理员；自启用 HKCU Run 键 |

### 实测环境

| 项 | 实测值 |
|---|---|
| 操作系统 | Windows 11 Pro 25H2（10.0.26200，x64） |
| Cherry Studio | 2.2.12 |
| Electron | 45.8.2 |
| Cherry 主进程 Node | 24.24.0 |
| Chromium | 156.0.8078.159 |
| 外部 Node | 26.13.1 / 24.x |

Cherry 升级后内部模块名或 `startAgentSessionRun` 签名可能变化；如果桥失效，先看 [排障](#排障)。从 2.2.12 起主进程 bundle 的导出名被压缩成 1–2 个字母（如 `startAgentSessionRun` → `exports.r`），bootstrap 已改为按函数名 / 构造器名扫描导出值（保留旧导出名回退），不再依赖导出名。

## 安装

### 1. 安装依赖

```bash
cd cherry-mega-cook
npm install
```

### 2. 告诉桥 Cherry 的数据库在哪

桥需要读 Cherry 的 SQLite（只读），并让 daemon 知道 Cherry 在运行。至少设置一个：

```text
CHERRY_DATA_DIR   # 包含 cherrystudio.sqlite 的目录
# 或
CHERRY_DB         # cherrystudio.sqlite 的完整路径
```

例如 Windows 上：

```powershell
$env:CHERRY_DATA_DIR = "C:\path\to\CherryStudio\Data"
node smoke-test.mjs bridge_status
```

如果数据库路径不对，`server.mjs` 启动时会直接报错并打印它尝试的路径，不会静默读空库。

### 3. 配置你的 MCP 客户端

MCP 客户端需要把 `CHERRY_DATA_DIR`（或 `CHERRY_DB`）传给 `server.mjs`。下面只给出通用结构，字段名以各客户端当前版本为准。

**Claude Code**（`~/.claude.json` 顶层 `mcpServers`）：

```json
{
  "mcpServers": {
    "cherry-bridge": {
      "command": "node",
      "args": ["<ABS_PATH>/cherry-mega-cook/server.mjs"],
      "env": {
        "CHERRY_DATA_DIR": "<CHERRY_DATA_DIR>"
      }
    }
  }
}
```

**Codex**（`~/.codex/config.toml`）：

```toml
[mcp_servers.cherry-bridge]
command = "node"
args = ["<ABS_PATH>/cherry-mega-cook/server.mjs"]

[mcp_servers.cherry-bridge.env]
CHERRY_DATA_DIR = "<CHERRY_DATA_DIR>"
```

**Antigravity**（`mcp_config.json`）：

```json
{
  "mcpServers": {
    "cherry-bridge": {
      "command": "node",
      "args": ["<ABS_PATH>/cherry-mega-cook/server.mjs"],
      "env": {
        "CHERRY_DATA_DIR": "<CHERRY_DATA_DIR>"
      }
    }
  }
}
```

**DeepSeek Harness**（`~/.dsh/profiles/<profile>/cordis.patch.yml`）：字段结构随版本变化，核心是 `transport: stdio` + `command` + `args` + `env`。工具名前缀形如 `mcp__cherry_bridge__session_create`。

> 如果 MCP 客户端找不到 `node`，把 `command` 改成 Node 可执行文件的绝对路径。

### 4. 自检

```bash
node smoke-test.mjs bridge_status
```

应能看到工具列表、daemon 状态和数据库路径。然后：

```bash
node smoke-test.mjs agent_list
```

拿到一个 `agent_id`，再跑端到端自检：

```bash
node native-daemon-test.mjs <AGENT_ID>
```

它会拉起 daemon、建会话、发一条消息并轮询结果。

## 用法

所有工具都通过 MCP 调用；下面用 JSON 参数示意。

### 建会话并等回复

```json
{
  "agent_id": "<AGENT_ID>",
  "prompt": "用一句话介绍你自己",
  "wait_seconds": 60
}
```

返回 `session_id` 和 `run_id`。如果 `wait_seconds` 不够，用 `run_status` 继续等：

```json
{ "run_id": "<RUN_ID>", "wait_seconds": 60 }
```

### 只建空会话

```json
{ "agent_id": "<AGENT_ID>" }
```

### 续聊（多轮）

```json
{
  "session_id": "<SESSION_ID>",
  "prompt": "再说一句",
  "wait_seconds": 60
}
```

`session_send` 可以续**任意** Cherry 会话：UI 里建的、`cherry-tools` 建的、桥建的都行。

### 读会话

```json
{ "session_id": "<SESSION_ID>", "include_tools": true, "limit": 20 }
```

### 多轮验证示例

1. `session_create`：`记住数字 314，只回复“记住了”` → `记住了。`
2. `session_send`：`刚才的数字是多少？` → `314`
3. `session_send`：`把这个数字加 1` → `315`

三条 user 消息都是纯文本，没有定时任务前缀；三轮之间上下文正常保留。

## 工具

| 工具 | 作用 |
|---|---|
| `bridge_status` | 桥 / daemon / 网关 / DB / 队列状态（只读） |
| `agent_list` | Cherry 里的 agent（id / 名称 / 类型 / 会话数） |
| `session_create` | 在指定 agent 下建会话，可发首条消息；返回 `session_id` / `run_id` |
| `agent_delegate` | 同 `session_create`（必须给 prompt） |
| `session_send` | 向任意 Cherry 会话发消息；返回 `run_id` |
| `run_status` | 查原生发送的状态与结果；`wait_seconds` 可轮询 |
| `job_status` | 查兜底作业的状态；`wait_seconds` 可轮询 |
| `session_list` | 最近会话 |
| `session_read` | 读会话消息（文本 + 可选工具摘要） |
| `kb_list` | 列 Cherry 知识库（走网关） |
| `kb_search` | 检索知识库（网关只返回 chunkId 与分数） |

## 常驻 / 开机自启（Windows）

```powershell
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
```

脚本会：

1. 生成 `run-hidden.vbs`（隐藏窗口启动 `node native-daemon.mjs --persist`）；
2. 写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\CherryBridgeNative`；
3. 立即启动 daemon。

也可以手动启动：

```bash
node native-daemon.mjs --persist
```

`--persist` 模式下 daemon 不退出；空闲 15 分钟只关闭 inspector，下次调用自动重开。Cherry 重启或换 PID 时，daemon 下一次请求会重新找 PID、重开 inspector、重装控制器。

移除自启：

```powershell
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'CherryBridgeNative'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*native-daemon.mjs*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

## 注册进 Cherry 界面 / 网关（可选）

如果你希望 `cherry-bridge` 出现在 Cherry 的「可挂载 MCP」列表里，并被本地 API 网关代理到 `/v1/mcps`：

```powershell
# 先备份 Cherry 数据库！
node register.mjs --dry-run
node register.mjs
```

这会向 `mcp_server` 表插入一行 `cherry-bridge`。`mcpServerService` 每次直接查库，界面重开 MCP 设置页即可看到。

之后可以通过网关做 Streamable HTTP 握手：

```bash
node probe-gateway.mjs <SERVER_ID> bridge_status
```

网关地址默认 `http://127.0.0.1:23333`，鉴权用 `CHERRY_GATEWAY_KEY`，或设置 `CHERRY_DSH_ENV` 指向包含 `DEEPSEEK_API_KEY` 的 `.env` 文件。

## 兜底作业队列

如果 inspector/daemon 不可用（Cherry 没运行、9229 被占、`CHERRY_NATIVE_BRIDGE=off`），`session_create` / `agent_delegate` 会退回 Cherry 自己的 `agent.task` 作业队列：

- 返回里会标 `backend: "job_queue"`；
- Cherry 的 delayed→pending 提升线程约 5 分钟一轮，所以延迟可能是 0–5 分钟；
- 目标 agent 会收到 `[System: Scheduled task trigger]` 前缀；
- `session_send` **不兜底**——作业队列无法续已有会话。

## 安全边界

这是一个**本地开发/自动化工具**，不是给公网用的服务。

- inspector 是完整的 Node 调试器。它只监听 `127.0.0.1:9229`，但**在它开着的时候，本机任何进程都能连上**；Node inspector 本身没有鉴权。
- daemon 的 `27811` 端口用随机 token 保护，token 在 `runtime/daemon.json`；daemon 空闲 15 分钟会关闭 inspector。
- 不要把 `9229` / `27811` / `23333` 暴露到局域网或公网；不要在不可信的机器上运行。
- 只连接你信任的 MCP 客户端。能调这个桥的客户端，就能在 Cherry 里建会话、发消息。
- 不修改 Cherry 文件；控制器只在内存里，Cherry 重启即消失。
- 不想用时设置 `CHERRY_NATIVE_BRIDGE=off`（MCP 进程环境变量），或删掉 `runtime/daemon.json` 并结束 daemon 进程。
- `register.mjs` 会直接写 Cherry 的 SQLite；运行前先备份数据库。

更完整的威胁模型见 [docs/security.md](docs/security.md)。

## 限制

- **目前仅 Windows**：PID 发现依赖 `netstat -ano`。macOS/Linux 需要改 `cherryPid()`。
- **需要 Cherry 正在运行**：Cherry 没起时原生通道不可用，只能走兜底队列。
- **9229 可能被占**：如果别的 debugger 已占用 9229，桥会退回作业队列。
- **工具审批可能无人应答**：原生发送不带 `interactionWindowId`，需要 UI 点“允许”的工具审批可能挂起；给 agent 用 read-only / full-access，或避免需要审批的任务。
- **provider 余额/配额是外部问题**：例如 DSH 可能返回 `402 insufficient_quota`，不是桥的问题。
- **Cherry 升级可能破坏兼容**：内部模块名、`startAgentSessionRun` 签名、DB schema 都可能变；升级后先跑自检（2.2.12 的导出名压缩已在 1.0.1 适配）。
- **兜底队列有延迟**：0–5 分钟，且带定时任务前缀。

## 排障

| 现象 | 处理 |
|---|---|
| `native.running:false` | 启动 daemon：`node native-daemon.mjs --persist`；看 `runtime/daemon.log` |
| `bootstrap: cherry-native: ... not found`，或 `controller ready` 后面没有 `{"ok":true,...}` | Cherry 升级改了主进程 bundle 的导出名 / 类名；按 [docs/architecture.md](docs/architecture.md) 4.2 调整 bootstrap 匹配条件，然后重启 daemon |
| `Cherry database not found` | 设置 `CHERRY_DATA_DIR` 或 `CHERRY_DB`，确认 `cherrystudio.sqlite` 存在 |
| 9229 被别的进程占 | 关掉那个 debugger；或接受兜底队列 |
| `session_send` 返回 `not-started: busy` | 目标会话正在跑一轮，等它结束再发 |
| 工具列表里没有 `cherry-bridge` | 重启当前 CLI 会话，或让 MCP 客户端重连 |
| 目标 agent 没回复 | 确认 Cherry 在运行、agent id 正确、provider 余额正常 |
| 出现 `SESSION_TOOL_FORBIDDEN` | 说明走的是定时/headless 回合；确认 `backend` 是 `native`，不是 `job_queue` |
| DSH 报 402 | DSH 的模型账户余额不足，换 provider 或充值 |
| 想完全禁用原生通道 | 设置 `CHERRY_NATIVE_BRIDGE=off` |

日志位置：`runtime/daemon.log`（自动生成，可删）。

## 验证记录

以下为实际跑通的路径（不记录个人会话 ID）：

- 原生通道：Codex（`local`）、Claude Code（`local`）、自动化 Agent（`pi-durable`）都能建会话并拿到回复。
- 多轮：自动化 Agent 连续三轮（314 → 314 → 315），三条 user 消息均为纯文本，无工具调用、无定时前缀。
- 反向派活：自动化 Agent（`pi-durable`）在原生交互回合里用 `cherry-tools` 的 `session_list` / `session_create` 给 Codex 建会话并拿到回复；定时/headless 回合会被 `SESSION_TOOL_FORBIDDEN` 拦截。
- CLI ↔ CLI：外部 CLI 通过桥在 Cherry 里建会话，目标 agent 在原生回合里可以继续调用 cross-session 工具。
- 兜底：作业队列路径可用，但延迟和定时前缀如上面所述。
- 网关：`/v1/mcps` 代理握手成功；`register.mjs` 注册后的 server 可在界面挂载。
- Cherry 2.2.12：修复导出名压缩导致的 bootstrap 失效后，Codex（`local`）原生回合约 3.7 秒回复 `OK`；Obsidian 问答（本地，`pi-durable`）约 134 秒完成回复；user 消息仍是纯文本。

## 目录

```text
.
├─ server.mjs               # MCP stdio server，11 个工具
├─ native-client.mjs        # MCP → daemon 客户端（按需拉起/重试）
├─ native-daemon.mjs        # 常驻 daemon：inspector + 控制器
├─ config.mjs               # 数据库/网关配置解析
├─ register.mjs             # 可选：注册进 Cherry mcp_server
├─ cleanup.mjs              # 可选：清理桥作业/隐藏 schedule
├─ smoke-test.mjs           # 最小 MCP stdio 客户端
├─ native-daemon-test.mjs   # 原生通道端到端自检
├─ probe-gateway.mjs        # 网关 MCP 代理探针
├─ install-windows.ps1      # 生成 VBS + HKCU Run 键
├─ run-hidden.vbs.example   # 自启模板
├─ docs/
│  ├─ architecture.md       # 逆向与实现细节
│  └─ security.md           # 安全边界与威胁模型
├─ package.json
└─ LICENSE
```

## 免责声明

本项目是非官方的互操作实验，不隶属于 Cherry Studio，也不代表其官方立场。它通过 Node inspector 调用运行中的 Cherry 主进程内部函数，属于对内部实现的依赖；Cherry 的许可证、服务条款和未来版本都可能影响可用性。请在遵守 Cherry Studio 许可证与当地法律的前提下，仅用于你拥有或获授权使用的环境。使用风险自负。

## License

MIT，见 [LICENSE](LICENSE)。

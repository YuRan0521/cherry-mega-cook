# 架构与逆向笔记

这份文档记录桥为什么这样设计，以及它依赖了 Cherry 的哪些内部行为。它不是官方 API 文档；Cherry 升级后这些细节可能失效。

## 1. 相关背景

Cherry Studio 是 Electron 应用。和这个桥有关的有四层：

1. **Renderer / UI**：用户看到的聊天界面。
2. **Main process**：Electron 主进程，持有 agent、会话、工具、数据库等服务。
3. **本地 API 网关**：默认 `127.0.0.1:23333`，提供模型协议代理，也代理注册过的 MCP server（`/v1/mcps`）。
4. **SQLite**：`cherrystudio.sqlite`，存 agent、会话、消息、MCP 注册表、作业队列等。

Cherry 自家的 MCP 里，`cherry-tools` 是一个**会话级、主进程内**的 MCP。它没有独立进程、没有监听端口、不写入 `mcp_server` 表，因此：

- 外部 CLI 的 stdio 配置找不到它；
- 网关的 `/v1/mcps` 也不会列出它；
- 只有在 Cherry 自己启动的 agent 会话里，它才被注入。

Cherry 也没有 `/v1/sessions`、`/v1/agents` 之类的外部会话 API。

## 2. 为什么不用作业队列作为主路径

早期版本通过向 Cherry 的 `job` 表插入 `agent.task` 作业来派活。这条路能跑通，但有两个硬伤：

1. **延迟**：Cherry 的 delayed → pending 提升线程大约 5 分钟一轮，所以从插入到执行可能是 0–5 分钟。
2. **语义不同**：作业触发的回合是定时任务回合，目标 agent 会收到 `[System: Scheduled task trigger]` 前缀；`cherry-tools` 的 cross-session 工具会被 `SESSION_TOOL_FORBIDDEN` 拒绝，因为宿主认为这不是一个交互式用户回合。

所以作业队列现在只作为兜底，不是主路径。

## 3. 关键发现：`startAgentSessionRun`

Cherry 的 UI 和手机远程端发送消息时，最终会调用主进程里的：

```js
startAgentSessionRun({
  sessionId,
  userParts: [{ type: 'text', text }],
  listeners: [listener],
  requireIdle: { expectedAgentId },
  headless: false
})
```

其中 `headless: false` 很关键：

- 它是一个**交互回合**，不是后台/定时回合；
- `AgentSessionRuntimeService.getInteractionState(sessionId)` 返回 `interactive`；
- 目标 agent 收到普通 user 消息，没有定时任务前缀；
- `cherry-tools` 的 cross-session 工具不会被 `SESSION_TOOL_FORBIDDEN` 拦截。

`listener` 是一个带 `onDone` / `onError` / `onPaused` / `onChunk` 的回调对象。桥用它把最终文本和状态存到 `runs[runId]`，供 `run_status` 查询。

## 4. 如何在不改 Cherry 的情况下调用它

### 4.1 给运行中的主进程开 inspector

Node 有一个内部 API：

```js
process._debugProcess(pid)
```

它可以让一个正在运行的 Node/Electron 主进程打开 inspector，监听 `127.0.0.1:9229`，不需要重启进程。桥通过 Cherry 网关端口 `23333` 找到主进程 PID：

```text
netstat -ano → 找到 :23333 LISTENING 的那一行 → 取最后一列 PID
```

然后：

```js
process._debugProcess(cherryPid)
```

轮询 `http://127.0.0.1:9229/json/list`，拿到 `webSocketDebuggerUrl`，建立 CDP WebSocket。

### 4.2 在 main process 里安装控制器

通过 CDP 的 `Runtime.evaluate` 执行一段 bootstrap 表达式。难点是：inspector 的默认执行上下文里没有 `require`。解决办法是用 Node 的内置模块缓存：

```js
const M = process.getBuiltinModule('module');
const entries = Object.entries(M._cache || {});
```

遍历每个模块的 `exports` 的值，按形态匹配（Cherry 2.2.12 起打包器会把导出名压缩成 1–2 个字母，比如 `startAgentSessionRun` 变成 `exports.r`、Application 变成 `exports.n`，按导出名已经找不到）：

- 构造器名为 `bound Application` 且带 `get(...)` 的对象 → Cherry 的服务容器（`app.get('AgentSessionRuntimeService')` 从这里取）；
- 构造器名为 `AgentSessionService` 且带 `create(...)` / `getById(...)` 的实例 → 会话服务；
- `v.name === 'startAgentSessionRun'` 的函数 → 发送入口（包成 `{ startAgentSessionRun }` 后调用）。

旧版（≤ 2.2.9）按导出名 `application` / `agentSessionService` / `startAgentSessionRun` 的匹配仍保留作回退；bootstrap 的控制器 `VERSION` 变更后，下一次连接会自动重装。

找到后在 `globalThis` 上安装：

```js
globalThis.__cherryNativeBridge = {
  createSession(input) { ... },
  send(input) { ... },
  runStatus(runId) { ... },
  interaction(sessionId) { ... },
  listRuns() { ... }
};
```

控制器只持有引用，不复制 Cherry 的逻辑。所有创建/发送仍然走 Cherry 自己的服务。

### 4.3 daemon 的 HTTP 接口

`native-daemon.mjs` 监听 `127.0.0.1:27811`，用随机 token 保护。路由：

| 路由 | 作用 |
|---|---|
| `GET /health` | daemon / Cherry / inspector 状态 |
| `POST /session/create` | 调 `agentSessionService.create(...)` |
| `POST /session/send` | 调 `startAgentSessionRun({ headless: false })` |
| `POST /run/status` | 读 `runs[runId]` |
| `POST /session/interaction` | 读 `getInteractionState(sessionId)` |
| `POST /runs/list` | 最近 run 状态 |
| `POST /inspector/close` | 只关 inspector，不退出 daemon |
| `POST /shutdown` | 关 inspector 并退出 daemon |

token 写在 `runtime/daemon.json`。`native-client.mjs` 负责按需拉起 daemon、读取 token、失败重试一次。

### 4.4 常驻与空闲

- 默认模式：空闲 15 分钟关闭 inspector 并退出 daemon。
- `--persist`：空闲 15 分钟只关闭 inspector，进程保留；下次请求自动重开。
- Cherry 重启/换 PID：daemon 下一次请求重新找 PID、开 inspector、重装控制器。
- 旧的 CDP WebSocket 会先 ping；死了就重连。

## 5. 读路径

`server.mjs` 直接用 `node:sqlite` **只读**打开 Cherry 的数据库，查：

- `agent`：agent 列表；
- `agent_session`：会话；
- `agent_session_message` / `agent_session_message_part`：消息与工具调用；
- `job` / `job_schedule`：兜底作业状态。

写路径只有两类：

1. 原生通道：通过 Cherry 自己的 `agentSessionService` / `startAgentSessionRun`；
2. 兜底：向 Cherry 自己的 `job` 表插入 `agent.task` 行（可选，默认不优先）。

`register.mjs` 和 `cleanup.mjs` 是运维脚本，会写 `mcp_server` / `job` / `job_schedule`；它们不属于运行时主路径，使用前应备份数据库。

## 6. 版本敏感性

桥依赖以下内部行为：

- Cherry 主进程模块缓存里能拿到服务容器（`bound Application`）、`AgentSessionService` 实例和 `startAgentSessionRun` 函数（2.2.12 起导出名被压缩，需按形态匹配）；
- `startAgentSessionRun` 接受 `sessionId`、`userParts`、`listeners`、`requireIdle`、`headless`；
- `AgentSessionService.create` 的签名和 `mcp_server` 表结构；
- Node inspector 的 `Runtime.evaluate` 和 `process._debugProcess`。

Cherry 或 Electron 升级后，如果导出值形态或签名变化，bootstrap 的 `findValue(...)` 会抛 `cherry-native: <label> not found`。daemon 现在从 `response.result.exceptionDetails` 读取 CDP 异常，并且只有 bootstrap 返回 `{"ok":true,...}` 才记 `controller ready`，不会再吞错假报成功。排障时用 inspector 打印 `Module._cache` 里的候选 exports，或按新版本调整匹配条件。

## 7. 验证方法

最小验证链：

1. `node smoke-test.mjs bridge_status`：确认 MCP 进程能启动、DB 可读、daemon 状态正常。
2. `node smoke-test.mjs agent_list`：拿到 agent id。
3. `node native-daemon-test.mjs <AGENT_ID>`：建会话 → 发消息 → 轮询结果。
4. 多轮：对同一个 `session_id` 连续 `session_send`，检查上下文是否保留。
5. 读库：`session_read` 确认 user 消息是纯文本、没有定时任务前缀。

这套验证不依赖具体模型；只要 Cherry 里的 agent 能正常对话，就能判断桥是否工作。

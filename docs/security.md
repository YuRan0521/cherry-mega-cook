# 安全边界与威胁模型

这个桥的能力很强：它能在运行中的 Cherry 主进程里创建会话、发送消息，并让 agent 使用它原本挂载的工具。请把它当成**本地高权限自动化工具**，不要当成普通网页服务。

## 1. 受保护的资产

- Cherry 的本地数据库：会话、消息、agent 配置、MCP 注册信息。
- Cherry 里各个 agent 的工具权限：文件读写、命令执行、浏览器、知识库等。
- 模型的 provider 凭据与账户额度。
- 本机文件系统和网络。

## 2. 攻击面

### 2.1 Node inspector（9229）

daemon 通过 `process._debugProcess` 打开 inspector。inspector 是完整的调试器：

- 只监听 `127.0.0.1`，默认不对局域网开放；
- 但**没有鉴权**：在它开着的时候，本机任何进程都可以连接并执行代码；
- 它能让攻击者在 Cherry 主进程里做任何事，等价于 Cherry 进程权限。

缓解：

- 只在需要时打开；daemon 空闲 15 分钟自动关闭；
- 不用时设置 `CHERRY_NATIVE_BRIDGE=off`，或结束 daemon；
- 不要在不可信的多用户机器上运行；
- 用本机防火墙限制 9229/27811/23333，不要做端口转发。

### 2.2 daemon HTTP（27811）

- 只监听 `127.0.0.1`；
- 每个 daemon 实例生成随机 token，客户端通过 `x-cherry-native-token` 或 Bearer 发送；
- token 存在 `runtime/daemon.json`，本机同用户进程可读。

token 防止的是“误连/其他本地服务误调”，不是对抗同用户恶意进程。同用户下的恶意进程本来就能读文件、注入进程。

### 2.3 MCP 客户端

任何能连上这个 MCP server 的客户端，都能：

- 列出 agent；
- 建会话；
- 以目标 agent 的身份发消息；
- 让 agent 使用它挂载的工具（包括文件、命令、浏览器等）。

只把你信任的 CLI/客户端配置进来。不要把这个 MCP server 暴露成网络服务。

### 2.4 Cherry 数据库

- `server.mjs` 以只读方式打开数据库；
- `register.mjs` 会写 `mcp_server` 表；
- `cleanup.mjs` 会删桥自己的 `job` / `job_schedule` 行；
- 兜底作业队列会向 `job` 表插入 `agent.task` 行。

运行 `register.mjs` / `cleanup.mjs` 前先备份 `cherrystudio.sqlite`。不要手工改 Cherry 的表结构。

## 3. 桥不做什么

- 不修改 Cherry 的代码、`app.asar`、preload、renderer；
- 不修改数据库 schema；
- 不复制 Cherry 的会话逻辑；创建/发送都调用 Cherry 自己的服务；
- 不在磁盘上持久化模型密钥；只从环境变量或 Cherry 的 preference 读网关 key；
- 不默认开启兜底作业队列；原生通道失败时才可能使用。

## 4. 残余风险

- **inspector 开着时本机任意进程可连**：这是最大的风险，无法用应用层鉴权完全消除。
- **token 文件可读**：同用户进程可以读 `runtime/daemon.json`。
- **agent 工具审批**：原生发送没有 `interactionWindowId`，需要 UI 点“允许”的工具审批可能无人应答；不要让高权限 agent 在不清楚后果的情况下自动执行任务。
- **提示注入**：如果 agent 读取了不可信内容（网页、文件、邮件），可能被诱导调用工具。桥不解决 prompt injection。
- **provider 数据**：消息会发给 agent 配置的模型 provider；隐私和合规由使用者负责。
- **版本兼容**：Cherry/Electron 升级可能让桥失效或以意外方式工作；升级后先跑自检。

## 5. 建议

1. 在专用用户账户或专用机器上运行。
2. 不要暴露 9229/27811/23333 到局域网或公网。
3. 只配置你信任的 MCP 客户端。
4. 给 agent 最小必要权限；需要审批的工具不要交给无人值守任务。
5. 定期备份 Cherry 数据库；运行 `register.mjs` / `cleanup.mjs` 前尤其要备份。
6. 不用时设置 `CHERRY_NATIVE_BRIDGE=off`，或结束 daemon。
7. 审阅代码后再运行；不要从不可信来源复制修改版。
8. 遵守 Cherry Studio 的许可证、服务条款和当地法律。

## 6. 法律与合规

本项目是非官方互操作实验，不隶属于 Cherry Studio。它通过 Node inspector 调用运行中的 Cherry 主进程内部函数，属于对内部实现的依赖。Cherry 的许可证、服务条款和未来版本都可能影响可用性。请在遵守相关许可证与法律的前提下，仅用于你拥有或获授权使用的环境。使用风险自负。

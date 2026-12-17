# 分层架构与模块设计

本文档描述 `dsh-session-bridge` 的当前分层架构：以 `src/core/` 统一封装 DeepSeek Harness（DSH）宿主能力，上层独立承载面向程序的 HTTP Bridge 适配器与面向移动端的 Telegram 遥控适配器。

## 1. 目录结构与职责边界

```text
dsh-session-bridge/
├── index.js                      # Host 插件入口：配置装配、底座初始化、管理路由与双适配器启停
├── client.js                     # Web 设置页：HTTP Bridge 与 Telegram 遥控双分区配置与日志视图
├── cordis.patch.yml              # DSH bundle 插件注册补丁
├── icon.svg                      # Web 设置侧栏图标
├── locale/
│   ├── zh.json                   # 中文界面文案
│   └── en.json                   # 英文界面文案
├── src/
│   ├── admin.js                  # 同源管理路由（配置读写热重载与内存日志查询）
│   ├── core/                     # 唯一允许访问 DSH 宿主内部服务的层
│   │   ├── config.js             # 分层配置解析、脱敏展示与 0600 原子持久化
│   │   ├── logbuffer.js          # 环形日志缓冲（面向设置页只读查看）
│   │   ├── sessions.js           # 工作区与会话查询、新建、空白会话复用、历史消息读取
│   │   ├── models.js             # 模型目录读取、当前选择解析与会话模型切换
│   │   ├── questions.js          # user-questions/request 统一拦截与归属仲裁
│   │   └── runner.js             # 会话拉活、消息投递、事件聚合、回合状态机与长轮询等待器
│   └── adapters/
│       ├── http/                 # 面向外部 Agent 与自动化脚本的 HTTP 适配器
│       │   ├── index.js          # 路由注册、Bearer Token 鉴权与生命周期管理
│       │   └── routes.js         # 6 条 JSON 接口处理器与请求体校验
│       └── telegram/             # 面向移动端人工交互的 Telegram 适配器
│           ├── index.js          # 长轮询主循环、热重启与适配器状态报告
│           ├── api.js            # Bot API 调用、HTTP CONNECT 代理隧道与 429 退避
│           ├── cards.js          # 提问卡片交互、多题流转与多端同步清理
│           ├── commands.js       # 斜杠命令、分页回调与普通文本入口
│           ├── outbox.js         # 纯文本清洗、边界分段与流式消息编辑节流
│           └── state.js          # chat 会话绑定与更新偏移量持久化（state.json）
├── docs/
│   ├── architecture.md           # 分层架构与模块设计
│   └── http-api.md               # HTTP Bridge 接口契约
└── test/                         # 单元测试套件（node:test）
```

### 依赖方向不变量

1. **单向依赖**：`index.js` → `src/core/*`、`src/adapters/*`；`src/adapters/*` → `src/core/*`。
2. **适配器隔离**：`src/adapters/http/` 与 `src/adapters/telegram/` 禁止相互导入，各自状态与异常隔离。
3. **宿主封装边界**：除 `src/core/` 与 `index.js` 装配代码外，其他模块不得直接调用 `ctx.get(...)` 访问 DSH 内部服务。
4. **零外部运行时依赖**：保持纯 ESM JavaScript（Node 26），无构建步骤，不引入第三方 npm 包，不 `import` 任何 `@deepseek-ai/*` 运行时模块。

## 2. 核心底座设计（`src/core/`）

### 2.1 回合状态机与事件聚合（`runner.js`）

`runner.js` 在插件启动时向宿主注册全局事件监听（`{ global: true }`）：

- `agent/assistant-stream`：按 `sessionId` 与 `attemptId` 聚合 `text-delta`，缓存完整原始 Markdown 文本，并同步向已注册的观察者（如 Telegram 流式输出）广播增量事件。
- `agent/error`：记录错误信息并将对应回合标记为 `error`，唤醒所有等待该回合的调用方。
- `session/event`：跟踪回合起止、工具调用阶段与定时任务触发；回合结束时切换状态为 `idle` 并唤醒长轮询等待器。

每个受管 `sessionId` 在内存中维护一份轻量回合快照：

| 字段 | 说明 |
| --- | --- |
| `sessionId` | 会话唯一标识 |
| `turnId` | 当前或最近一次回合编号 |
| `status` | `idle` \| `running` \| `waiting_question` \| `error` |
| `reply` | 当前或最近一轮聚合的完整 Markdown 正文 |
| `error` | 最近一次错误文本（无错为 `null`） |
| `pendingQuestion` | 当前挂起的提问摘要（无挂起为 `null`） |
| `ownerAdapter` | 最近一次发起或绑定该会话的适配器标识（`http` \| `telegram` \| `null`） |
| `updatedAt` | 最近状态更新时间戳（ISO 8601） |

`waitForTurn(sessionId, { turnId, timeoutMs })` 基于 Promise 等待队列实现：当目标回合进入终态（`idle` / `error`）或触发 `waiting_question` 时立即唤醒返回；超时则返回当前快照，供 HTTP 长轮询直接复用。

### 2.2 统一提问仲裁器（`questions.js`）

以 `{ global: true, prepend: true }` 监听 `user-questions/request`，按以下优先级裁决归属：

1. **活跃 Web 客户端优先**：若 `typertGateway.hasLiveClient()` 为 `true`，先调用 `next()` 试探在线 Web 客户端处理；若当前浏览器未打开该会话，宿主会抛出 `NO_PROVIDER`，仲裁器捕获后继续由桥接层接管。
2. **会话归属适配器承接**：
   - 若会话由 `http` 适配器托管（`ownerAdapter === 'http'`），挂起提问并更新回合状态为 `waiting_question`，唤醒 HTTP 长轮询等待方；调用方通过 `POST .../answer` 提交答案后解除阻塞。
   - 若会话由 `telegram` 适配器绑定（`ownerAdapter === 'telegram'`），向对应 chat 渲染选项卡片并等待回调作答。
3. **无明确归属时的回退**：若 Telegram 已启用且存在白名单用户，通知白名单 chat 提示有待回答问题；否则保留挂起并可由 HTTP 端查询应答。

### 2.3 配置模型与优先级（`config.js`）

配置解析优先级：`cordis` 条目配置 > 本地 JSON 文件（`session-bridge.local.json`）> 环境变量 > 默认值。

```json
{
  "http": {
    "enabled": true,
    "token": ""
  },
  "telegram": {
    "enabled": false,
    "token": "",
    "allowedUserIds": [],
    "proxyMode": "system",
    "proxy": "",
    "pollTimeoutSec": 30,
    "maxMessageLength": 4096
  }
}
```

- **代理模式**：`telegram.proxyMode` 支持 `direct`（直接连接）、`system`（默认，继承进程 `HTTPS_PROXY` / `HTTP_PROXY` 并遵循 `NO_PROXY`）与 `manual`（使用 `telegram.proxy` 指定的 HTTP CONNECT 代理）。
- **配置兼容**：读取顶层 `{ "token": "..." }` 结构时自动映射为 `http.token`（且 `http.enabled` 视为 `true`）。
- **默认安全关闭**：
  - `http` 适配器须同时满足 `http.enabled === true` 且 `http.token` 非空，否则所有外部接口返回 `503`。
  - `telegram` 适配器须同时满足 `telegram.enabled === true`、`telegram.token` 非空且 `telegram.allowedUserIds` 非空，否则不启动长轮询。
- **文件权限与脱敏**：保存本地配置采用临时文件写入（`0600`）加原子重命名；接口返回与日志记录一律对 `http.token` 与 `telegram.token` 脱敏处理，禁止输出明文。

## 3. 路由与鉴权隔离

DSH `webServer.register` 支持 `exact`（精确路径）与 `prefix`（最长前缀）两种匹配模式，且 `exact` 优先级高于 `prefix`。本插件利用该特性隔离两类路由：

| 路径 | 匹配类型 | 鉴权策略 | 用途 |
| --- | --- | --- | --- |
| `/plugins/session-bridge/admin/config` | `exact` | DSH Web 登录态（默认） | 设置页读取与保存配置（热生效） |
| `/plugins/session-bridge/admin/logs` | `exact` | DSH Web 登录态（默认） | 设置页读取插件内存日志与适配器实时状态 |
| `/plugins/session-bridge` | `prefix` | `anonymous` + Bearer Token | 外部 HTTP Bridge API（详见 [http-api.md](./http-api.md)） |

上述划分确保外部调用方即使持有 HTTP Bridge Token，也无法访问设置页管理路由或修改 Telegram 配置。

## 4. DSH 宿主 API 依赖清单

升级 DSH 本体时，重点核对以下仅由 `src/core/` 使用的宿主接口：

- `webServer.register`（`exact` / `prefix`、`auth: 'anonymous'` 与默认 Web 鉴权）
- `agents.get`、`agents.resume`、`agent.status`、`agent.steer`、`agent.followup`
- `sessionController.create`（支持 `{ workspaceId }`、`{ cwd }` 与可选 `{ sessionId }`）、`sessionController.resolveAgent`、`sessionController.selectModel`
- `workspaceRegistry.list`、`workspaceRegistry.get`、`sessionIds`、`archivedSessionIds`
- `sessionPersistence.list`、`sessionPersistence.stat`、`sessionPersistence.open`、`sessionQuery.readSession`、`sessionProjections.getProjections`、`sessionProjections.getProjectionsFromCache`
- `modelController.catalog`、`llm`（回退目录读取）、`agentDefaultModel.currentSelection`、`settings`、`typertGateway.hasLiveClient`
- 全局事件：`agent/assistant-stream`、`agent/error`、`session/event`、`user-questions/request`

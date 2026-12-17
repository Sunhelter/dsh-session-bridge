# @local/dsh-session-bridge (v0.2.0)

DeepSeek Harness（DSH）Web 端统一远程桥接插件。单个插件通过共享宿主底座（`src/core/`），同时提供面向外部 Agent 与自动化脚本的 **HTTP Bridge API**，以及面向移动端人工交互的 **Telegram 遥控**，并在 DSH Web 设置页提供双分区热配置与只读运行日志视图。

## 安装与启用

需要 DSH `web` profile 与兼容的插件运行时。从本地插件目录安装：

```bash
dsh plugin --profile web add <plugin-dir>
```

安装完成后重启 DSH 服务使插件生效。卸载插件：

```bash
dsh plugin --profile web remove @local/dsh-session-bridge
```

## Web 设置页与分层配置

安装并启用后，打开 DSH Web 端「设置」→「远程桥接」即可分别管理 HTTP Bridge 与 Telegram 遥控参数，保存后即时热生效，无需重启宿主。界面底部提供环形内存日志只读视图，敏感令牌已自动脱敏。

配置解析优先级从高到低为：

`cordis` 条目配置 > `session-bridge.local.json` > 环境变量 > 默认值

通过 Web 设置页保存的配置会原子写入 `session-bridge.local.json`，文件权限强制设为 `0600`；默认情况下两类适配器均处于安全关闭或未激活状态，直到完成开关启用与必要凭据配置。

### 环境变量列表

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DSH_SESSION_BRIDGE_HTTP_ENABLED` | `true` | 是否启用 HTTP Bridge 适配器（`true` / `false`） |
| `DSH_SESSION_BRIDGE_TOKEN` | 空 | HTTP Bridge Bearer 访问令牌，未配置时外部接口返回 `503` |
| `DSH_SESSION_BRIDGE_TELEGRAM_ENABLED` | `false` | 是否启用 Telegram 遥控适配器（`true` / `false`） |
| `DSH_SESSION_BRIDGE_TELEGRAM_TOKEN` | 空 | Telegram Bot Token |
| `DSH_SESSION_BRIDGE_TELEGRAM_ALLOWED_USER_IDS` | 空 | 允许访问的白名单用户数字 ID（逗号或空白分隔） |
| `DSH_SESSION_BRIDGE_TELEGRAM_USE_PROXY` | `true` | 是否启用代理；关闭时强制直连（`true` / `false`） |
| `DSH_SESSION_BRIDGE_TELEGRAM_PROXY` | 空 | 可选 HTTP CONNECT 代理地址（如 `http://127.0.0.1:7890`）；启用代理且留空时自动继承进程 `HTTPS_PROXY` / `HTTP_PROXY`（遵循 `NO_PROXY`），未设置时直连 |
| `DSH_SESSION_BRIDGE_LOCAL_CONFIG` | `<plugin-dir>/session-bridge.local.json` | 可选本地配置文件路径覆盖 |
| `DSH_SESSION_BRIDGE_STATE_PATH` | `<plugin-dir>/state.json` | 可选 Telegram 会话绑定与轮询偏移量存储路径覆盖 |

其他可选配置项（通过 `cordis` 或本地配置文件设置）：`telegram.pollTimeoutSec`（长轮询超时，默认 `30`，范围 `1–60` 秒）、`telegram.maxMessageLength`（单条消息上限，默认 `4096`，范围 `500–4096` 字符）。

生成随机访问令牌示例：

```bash
openssl rand -hex 32
```

## HTTP Bridge 接口概览

全部外部接口统一挂载于 `/plugins/session-bridge`，须携带 `Authorization: Bearer <token>` 请求头；详情与完整请求/响应示例请查阅 [`docs/http-api.md`](./docs/http-api.md)。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /plugins/session-bridge/workspaces` | 列出当前可见工作区 |
| `GET /plugins/session-bridge/models` | 列出可用模型目录与默认模型 |
| `POST /plugins/session-bridge/sessions` | 创建（或复用空白）会话并发送首条消息 |
| `GET /plugins/session-bridge/sessions/{sessionId}` | 查询会话状态、完整回复与挂起提问（支持 `?wait=0..60&turnId=N` 长轮询） |
| `POST /plugins/session-bridge/sessions/{sessionId}/messages` | 向既有会话续发消息（支持 `auto` / `steer` / `followup` 与切换模型） |
| `POST /plugins/session-bridge/sessions/{sessionId}/answer` | 应答模型挂起的 `user-questions/request` 提问 |

### 外部调用闭环示例

以下示例以 `http://127.0.0.1:3080` 为宿主地址：

```bash
# 1. 查询工作区
curl -s -H "Authorization: Bearer $DSH_TOKEN" \
  http://127.0.0.1:3080/plugins/session-bridge/workspaces

# 2. 创建会话并发送首条消息
curl -s -X POST -H "Authorization: Bearer $DSH_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"workspaceId":"workspace-01","message":"检查单元测试并汇报结果。"}' \
  http://127.0.0.1:3080/plugins/session-bridge/sessions

# 3. 长轮询等待回合结束或触发提问
curl -s -H "Authorization: Bearer $DSH_TOKEN" \
  'http://127.0.0.1:3080/plugins/session-bridge/sessions/session-abc123?wait=30&turnId=1'

# 4. 若返回 status: "waiting_question"，提交提问应答
curl -s -X POST -H "Authorization: Bearer $DSH_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"questionId":"q-01","answers":{"choice":"staging"}}' \
  http://127.0.0.1:3080/plugins/session-bridge/sessions/session-abc123/answer

# 5. 向既有会话续发消息
curl -s -X POST -H "Authorization: Bearer $DSH_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"message":"补充边界测试并重新校验。"}' \
  http://127.0.0.1:3080/plugins/session-bridge/sessions/session-abc123/messages
```

## Telegram 遥控能力速览

Telegram 适配器基于 Bot API 长轮询与白名单用户校验运行，支持通过普通文本直接向已绑定会话发送消息，并提供以下能力：

- **7 条斜杠命令**：
  - `/start`：开始使用并查看当前绑定状态
  - `/sessions`：浏览工作区并选择或切换会话（支持内联分页按钮）
  - `/new`：在指定工作区新建会话
  - `/model`：查看或切换当前会话的模型
  - `/status`：查看当前会话的运行状态
  - `/unbind`：解除当前聊天的会话绑定
  - `/help`：查看全部可用命令说明
- **提问交互卡片**：拦截模型 `ask_user` 提问并渲染单选、多选与自定义文本输入卡片，提交后同步清理状态。
- **流式分段输出**：将模型回复清洗并按边界分段后以节流编辑方式实时推送，遇到 `429` 自动退避。
- **定时任务推送**：当后台定时任务触发并完成执行时，向白名单用户推送结果摘要并附带「切换到该会话」快捷按钮。

## 安全与权限边界

插件利用 DSH `webServer.register` 的路由匹配优先级实现严格鉴权隔离：

- **同源管理路由（`kind: 'exact'`，复用 DSH Web 浏览器登录态）**：`/plugins/session-bridge/admin/config` 与 `/plugins/session-bridge/admin/logs` 仅面向已登录 DSH Web 界面的浏览器同源请求开放，负责脱敏配置读取、配置热保存与只读日志查询。
- **外部桥接路由（`kind: 'prefix'`，`auth: 'anonymous'` + Bearer Token 校验）**：`/plugins/session-bridge` 下的 6 条接口采用恒定时间 SHA-256 摘要比对校验令牌。即使外部调用方持有 HTTP Bridge Token，也无法访问 `/admin/*` 接口或修改 Telegram 配置。
- **密钥保护与运行边界**：本地配置文件权限强制 `0600`；设置页表单、管理接口返回及内存日志均自动掩码或替换为 `[REDACTED]`。请仅在可信网络内启用外部桥接，勿将未加密监听端口直接暴露至公网。

## 设计文档

- [ADR-0001：统一远程控制与会话桥接分层架构](./docs/adr/0001-unified-remote-architecture.md)
- [分层架构与模块设计](./docs/architecture.md)
- [HTTP Bridge 接口契约](./docs/http-api.md)
- [里程碑与任务清单（ROADMAP）](./ROADMAP.md)

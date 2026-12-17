# HTTP Bridge 接口契约

HTTP 适配器为外部 Agent 与自动化脚本提供面向回合（turn）的会话控制接口，支持从创建任务、监控执行、响应提问到多轮续发的完整闭环。

## 1. 通用约定

- **路由前缀**：`/plugins/session-bridge`
- **鉴权**：全部接口必须携带 `Authorization: Bearer <token>` 请求头。
  - 未启用或未配置 `http.token` 时，统一返回 `503 Service Unavailable`。
  - Token 缺失或错误时，返回 `401 Unauthorized` 并附 `WWW-Authenticate: Bearer`。
- **请求体编码与上限**：`POST` 接口请求体为 UTF-8 JSON 对象，单次请求体上限为 **256 KiB**；`message` 字段上限为 **60,000 字符**。
- **响应格式**：均为 UTF-8 JSON，成功含 `"ok": true`，失败含 `"ok": false, "error": "<原因>"`。
- **示例地址**：下文示例使用 `http://127.0.0.1:3080`，部署于反向代理后可替换为对应 HTTPS 地址。

### 通用状态码

| 状态码 | 含义 |
| --- | --- |
| `200` | 请求成功 |
| `400` | 参数校验失败、JSON 无法解析或请求体超出上限 |
| `401` | Bearer Token 缺失或不匹配 |
| `404` | 指定的工作区、会话或待回答提问不存在 |
| `405` | HTTP 方法不支持 |
| `409` | 状态冲突（如提问已过期或已由其他端作答） |
| `503` | HTTP 适配器未启用、未配置 Token 或宿主核心服务不可用 |

---

## 2. 接口明细

### 2.1 列出工作区

`GET /plugins/session-bridge/workspaces`

返回当前 DSH 侧边栏可见的全部工作区。

**响应示例（`200`）**：

```json
{
  "ok": true,
  "workspaces": [
    {
      "id": "workspace-01",
      "title": "demo-project",
      "path": "/path/to/demo-project"
    }
  ]
}
```

---

### 2.2 列出可用模型

`GET /plugins/session-bridge/models`

返回宿主当前配置的可用模型目录及默认选择，供创建会话或续发消息时指定模型。

**响应示例（`200`）**：

```json
{
  "ok": true,
  "defaultModel": {
    "provider": "deepseek",
    "model": "deepseek-chat",
    "reasoningEffort": null
  },
  "models": [
    {
      "provider": "deepseek",
      "model": "deepseek-chat",
      "label": "DeepSeek Chat"
    }
  ]
}
```

---

### 2.3 创建（或复用空白）会话并发送首条消息

`POST /plugins/session-bridge/sessions`

在指定工作区创建新会话（传入 `workspaceId` 且存在未归档空白会话时自动复用），并投递首条用户消息。该会话将标记为 `ownerAdapter = "http"` 并立即异步开始执行。

**请求体**：

```json
{
  "workspaceId": "workspace-01",
  "message": "检查单元测试并汇报失败用例。",
  "model": {
    "provider": "deepseek",
    "model": "deepseek-chat",
    "reasoningEffort": "medium"
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `workspaceId` | `string` | 与 `cwd` 二选一 | 目标工作区 ID |
| `cwd` | `string` | 与 `workspaceId` 二选一 | 目标目录路径（不可与 `workspaceId` 同时传入） |
| `message` | `string` | 是 | 首条提示词，去除空白后不能为空 |
| `model` | `object` | 否 | 可选覆盖本会话使用的 `provider`、`model` 与 `reasoningEffort` |

**响应示例（`200`）**：

```json
{
  "ok": true,
  "sessionId": "session-abc123",
  "turnId": 1,
  "reused": false
}
```

---

### 2.4 查询会话状态与回复（支持长轮询）

`GET /plugins/session-bridge/sessions/{sessionId}?wait=30&turnId=1`

读取指定会话的当前状态、聚合后的完整 Markdown 回复正文与挂起提问信息。若会话不在内存状态机中但存在于持久化存储，将回退读取历史末轮助手回复并返回 `status: "idle"`。

**查询参数**：

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `wait` | `integer` | `0` | 长轮询等待秒数，范围 `0`–`60`；当状态仍为 `running` 时挂起等待，状态转为 `idle`、`waiting_question`、`error` 或超时时立即返回 |
| `turnId` | `integer` | 省略 | 指定期望观察的回合号；若当前已推进至该回合或更新回合且处于非 `running` 状态则立即返回 |

**响应示例（`200`）**：

```json
{
  "ok": true,
  "sessionId": "session-abc123",
  "turnId": 1,
  "status": "idle",
  "reply": "已执行全部单元测试，共 42 项通过，无失败用例。",
  "error": null,
  "pendingQuestion": null,
  "model": {
    "provider": "deepseek",
    "model": "deepseek-chat"
  },
  "updatedAt": "2026-12-17T06:10:00.000Z"
}
```

当 `status` 为 `waiting_question` 时，`pendingQuestion` 返回结构化提问对象：

```json
{
  "questionId": "q-01",
  "questions": [
    {
      "id": "choice",
      "prompt": "请选择构建目标环境",
      "options": ["staging", "production"],
      "multiSelect": false
    }
  ]
}
```

---

### 2.5 向已有会话续发消息

`POST /plugins/session-bridge/sessions/{sessionId}/messages`

向既有会话追加新一轮消息（用于审阅打回、补充上下文或继续下一步任务）。会话若已休眠则自动拉活；成功续发时会将该会话的 `ownerAdapter` 切换为 `"http"`。若会话当前处于 `waiting_question` 状态，将返回 `409`。

**请求体**：

```json
{
  "message": "补充边界用例测试并重新验证。",
  "mode": "auto",
  "model": {
    "provider": "deepseek",
    "model": "deepseek-chat"
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `message` | `string` | 是 | 消息正文，去除空白后不能为空 |
| `mode` | `string` | 否 | `auto`（默认，运行中走 `steer`，空闲走 `followup`）、`steer` 或 `followup` |
| `model` | `object` | 否 | 可选在发送前切换当前会话模型 |

**响应示例（`200`）**：

```json
{
  "ok": true,
  "sessionId": "session-abc123",
  "turnId": 2,
  "status": "running"
}
```

---

### 2.6 回答挂起的模型提问

`POST /plugins/session-bridge/sessions/{sessionId}/answer`

回应 `GET .../sessions/{sessionId}` 返回的 `pendingQuestion`，解除模型阻塞并继续当前回合执行。当题目设置 `multiSelect: true` 时，`answers[id]` 支持传入字符串数组（或单字符串），其中未命中预设 `options` 的非空值将作为自定义文本提交。

**请求体**：

```json
{
  "questionId": "q-01",
  "answers": {
    "choice": "staging"
  }
}
```

**响应示例（`200`）**：

```json
{
  "ok": true,
  "sessionId": "session-abc123",
  "status": "running"
}
```

---

## 3. 外部 Agent 典型调用闭环

1. 调用 `GET /workspaces` 获取目标 `workspaceId`（需要指定模型时同步调用 `GET /models`）。
2. 调用 `POST /sessions` 派发任务，记录返回的 `sessionId` 与 `turnId`。
3. 循环调用 `GET /sessions/{sessionId}?wait=30&turnId=<turnId>`：
   - 若返回 `status: "running"`，继续下一次长轮询；
   - 若返回 `status: "waiting_question"`，读取 `pendingQuestion`，可直接裁定则调用 `POST /sessions/{sessionId}/answer` 回传答案，需人工拍板则转交用户确认后再回传；
   - 若返回 `status: "idle"`，读取完整 Markdown `reply`；如需补充修改则调用 `POST /sessions/{sessionId}/messages` 进入下一轮；
   - 若返回 `status: "error"`，读取 `error` 字段并中止或上报。

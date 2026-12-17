# ROADMAP

本项目按自底向上顺序分阶段完成架构重写与双适配器合并（ADR-0001）。每个里程碑独立验证后再推进下一阶段。

## M1：文档与规范基线

- [x] 定稿架构决策记录 [`docs/adr/0001-unified-remote-architecture.md`](./docs/adr/0001-unified-remote-architecture.md)
- [x] 定稿分层架构设计 [`docs/architecture.md`](./docs/architecture.md)
- [x] 定稿 HTTP Bridge 闭环接口契约 [`docs/http-api.md`](./docs/http-api.md)
- [x] 校准项目入口规范 `AGENTS.md` 与里程碑规划 `ROADMAP.md`

## M2：共享宿主底座（`src/core/`）

- [x] 实现分层配置解析、脱敏展示与原子持久化（`src/core/config.js`）
- [x] 实现环形内存日志缓冲（`src/core/logbuffer.js`）
- [x] 实现工作区、会话查询、新建、空白复用与历史消息读取（`src/core/sessions.js`）
- [x] 实现模型目录读取与会话模型切换（`src/core/models.js`）
- [x] 实现回合状态机、全局事件聚合与长轮询等待器（`src/core/runner.js`）
- [x] 实现 `user-questions/request` 统一提问仲裁器（`src/core/questions.js`）
- [x] 为纯逻辑模块补齐 Node 原生单元测试（`node --test`）

## M3：HTTP Bridge 闭环适配器（`src/adapters/http/`）

- [x] 按 [`docs/http-api.md`](./docs/http-api.md) 实现 6 条外部接口与 Bearer Token 鉴权
- [x] 兼容旧版 `GET /workspaces` 与 `POST /sessions` 路径及旧版配置结构
- [x] 真机验证全链路闭环：建会话 → 长轮询拿回复 → 拦截并回答 `ask_user` 提问 → 续发消息 → 切模型
- [ ] 同步配套外部 Agent 调用技能文档

## M4：Telegram 遥控适配器重写（`src/adapters/telegram/`）

- [x] 精简重写 Bot API 传输层与 HTTP CONNECT 代理隧道（`api.js`）
- [x] 实现纯文本清洗与流式分段输出（`outbox.js`）
- [x] 实现 chat 绑定与偏移量持久化（`state.js`）
- [x] 接入底座事件流与提问仲裁器，实现命令菜单、分页按钮、模型切换与定时任务推送（`cards.js`、`commands.js`、`index.js`）
- [x] 真机验证全部 Telegram 遥控功能无回归，并验证与 HTTP 适配器并发运行互不冲突

## M5：统一 Web 设置页与收口发布（当前）

- [ ] 实现双分区 Web 设置页（`client.js`、`locale/{zh,en}.json`、`icon.svg`）与同源管理路由（`admin/config`、`admin/logs`）
- [ ] 完成配置热保存生效、密钥掩码与只读日志窗口真机验收
- [ ] 更新 `README.md` 与 `package.json`（含 `dsh.client` 与版本号递增）
- [ ] 停用并卸载旧独立插件，完成最终交付与归档

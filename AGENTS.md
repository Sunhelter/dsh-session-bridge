# dsh-session-bridge — AGENTS.md

优先级：用户当次裁定 / 最新 ADR > 本文件 > 全局规则。

## 1. 项目定位与目录结构

- **定位**：DeepSeek Harness（DSH）Web 端统一远程桥接插件（公开仓库），通过共享宿主底座同时提供面向外部 Agent 的 HTTP Bridge 与面向移动端的 Telegram 遥控。
- **技术栈**：纯 ESM JavaScript（Node 26），无 TypeScript、无构建步骤、无第三方运行时依赖、不声明 `@deepseek-ai/*` peer 依赖。
- **目标目录规划与分层边界**（详见 [`docs/architecture.md`](./docs/architecture.md) 与 [`docs/adr/0001-unified-remote-architecture.md`](./docs/adr/0001-unified-remote-architecture.md)）：
  - `index.js`：Host 插件入口，负责装配底座、管理路由与双适配器生命周期。
  - `src/core/`：唯一允许访问 DSH 宿主内部服务的适配层（配置、日志缓冲、会话、模型、回合状态机、提问仲裁）。
  - `src/adapters/http/`：HTTP Bridge 适配器（外部 Bearer Token 保护接口，仅依赖 `src/core/`）。
  - `src/adapters/telegram/`：Telegram 遥控适配器（长轮询与消息分段，仅依赖 `src/core/`）。
  - `client.js`、`locale/`、`icon.svg`：Web 设置页（双分区配置与日志视图）。
  - `docs/`：架构决策记录（`docs/adr/`）、架构设计（`docs/architecture.md`）与 HTTP 接口契约（`docs/http-api.md`）。
- **禁装与禁动边界**：
  - 禁止修改 DSH 本体，禁止在代码中 `import` 任何 `@deepseek-ai/*` 运行时模块。
  - 禁止引入构建工具链或外部 npm 运行时依赖；单元测试仅使用 Node 内置 `node:test` 与 `node:assert`。
  - 禁止在仓库中提交 `session-bridge.local.json`、`state.json` 或任何真实 Token、聊天 ID 与日志。

## 2. 常用命令与验收基线

- **语法检查**（所有 `.js` 文件必须通过）：
  ```bash
  find . -maxdepth 4 -name '*.js' -not -path './node_modules/*' -exec node --check {} +
  ```
- **纯逻辑单元测试**（M2 起启用）：
  ```bash
  node --test
  ```
- **真机 / 人工验收项**：
  - 语法与单元测试通过后，经宿主重载验证 HTTP 接口鉴权（`401`/`503`）、建会话与长轮询取回回复、`ask_user` 提问拦截与应答、多轮续发与模型切换。
  - Telegram 适配器与 Web 设置页需在真实客户端与浏览器中验证流式输出、按钮交互、热保存生效与双适配器并发隔离。

## 3. 项目特有红线与文档同步

- **代码风格**：2 空格缩进、单引号、不写分号、行尾无多余空格；保持模块化精简，单文件避免超过 400 行。
- **路由安全边界**：外部 HTTP 接口挂载于 `kind: 'prefix'`（`auth: 'anonymous'` + Bearer Token 校验）；管理接口（`/admin/config`、`/admin/logs`）挂载于 `kind: 'exact'` 并复用 DSH Web 浏览器登录态。
- **配置与日志脱敏**：本地配置文件权限强制 `0600` 并原子写入；接口响应与内存日志禁止输出明文 Token。
- **公开仓库脱敏**：代码、注释与文档中禁止出现真实域名、内网 IP、个人用户名、本机绝对路径或凭据，示例统一使用 `127.0.0.1`、`localhost`、`example.com` 与 `<plugin-dir>`。
- **活跃文档与 ADR**：功能或接口变动时同步更新 `README.md`、`ROADMAP.md`、`docs/architecture.md`、`docs/http-api.md` 与本文件；已定稿的历史 ADR 正文不可篡改，后续演进仅在末尾追加带日期的「变更记录」。

## 4. 文档、代码注释与文案规范（编写前先读）

编写或修改技术文档、代码注释、接口说明或用户可见文案前，须先读取对应规范：

- **技术文档与代码注释**：读取 `viking://resources/standards/04-comment-and-doc-standards.md`，遵循客观书面语、高频口语替换基准、JSDoc 动宾摘要与直角引号 `「」` 规范。
- **用户可见界面文案与提示**：编写 `client.js`、`locale/*.json` 与 Telegram 交互文本前，读取 `viking://resources/standards/05-ui-copywriting-standards.md`。
- **公开仓库协作与提交前自查**：读取 `viking://resources/skills/public-repo-pr-governance/SKILL.md`、`viking://resources/skills/public-repo-quality-checklist/SKILL.md` 与 `viking://resources/standards/06-audit-and-pre-merge-checklist.md`。
- **提交规范**：遵循 Conventional Commits（简体中文标题，不写 commit body），严禁提交未授权改动。

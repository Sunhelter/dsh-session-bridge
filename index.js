/**
 * DSH Session Bridge 插件宿主入口，负责装配共享核心底座与双远程桥接适配器
 */
import { createHttpAdapter } from './src/adapters/http/index.js'
import { createTelegramAdapter } from './src/adapters/telegram/index.js'
import { createAdminRoutes } from './src/admin.js'
import { isHttpActive, isTelegramActive, resolveConfig, saveLocalConfig } from './src/core/config.js'
import { createLogBuffer, createScopedLogger } from './src/core/logbuffer.js'
import { getBusyEnterMode, getModelCatalog, getSessionModel, selectSessionModel } from './src/core/models.js'
import { createQuestionArbiter } from './src/core/questions.js'
import { createSessionRunner } from './src/core/runner.js'
import {
  createOrReuseSession,
  getSessionMetadata,
  getWorkspace,
  listWorkspaces,
  listWorkspaceSessions,
  sessionExists,
} from './src/core/sessions.js'

/** 插件注册名称。 */
export const name = 'session-bridge'

/** 插件声明注入的宿主必需服务。 */
export const inject = ['webServer', 'agents']

/**
 * 装配共享底座、HTTP 与 Telegram 双适配器并向宿主生命周期注册清理句柄
 *
 * @param {object} ctx DSH 插件上下文。
 * @param {object} [cordisConfig] Cordis 插件配置对象。
 */
export function apply(ctx, cordisConfig) {
  let currentConfig = null

  const logBuffer = createLogBuffer({
    getSecrets: () => [
      currentConfig?.http?.token ?? '',
      currentConfig?.telegram?.token ?? '',
    ],
  })
  const coreLogger = createScopedLogger(logBuffer, ctx?.logger, 'core')
  const httpLogger = createScopedLogger(logBuffer, ctx?.logger, 'http')
  const telegramLogger = createScopedLogger(logBuffer, ctx?.logger, 'telegram')

  currentConfig = resolveConfig({
    cordisConfig,
    localPath: process.env.DSH_SESSION_BRIDGE_LOCAL_CONFIG || undefined,
    onWarn: (msg) => coreLogger.warn(msg),
  })

  if (!isHttpActive(currentConfig)) {
    httpLogger.warn('HTTP 适配器未启用或未配置访问令牌，外部接口将保持关闭状态')
  }

  const runner = createSessionRunner(ctx, { logger: coreLogger })
  let telegramAdapter = null

  const questions = createQuestionArbiter(ctx, {
    runner,
    isTelegramActive: () => isTelegramActive(currentConfig),
    onTelegramQuestion: (entry) => telegramAdapter?.handleQuestion?.(entry),
    onQuestionClosed: (info) => telegramAdapter?.handleQuestionClosed?.(info),
    logger: coreLogger,
  })

  const core = {
    listWorkspaces: () => listWorkspaces(ctx),
    getWorkspace: (workspaceId) => getWorkspace(ctx, workspaceId),
    listWorkspaceSessions: (workspaceId) => listWorkspaceSessions(ctx, workspaceId),
    getModelCatalog: () => getModelCatalog(ctx),
    getSessionModel: (sessionId) => getSessionModel(ctx, sessionId),
    selectSessionModel: (sessionId, selection) => selectSessionModel(ctx, sessionId, selection),
    getBusyEnterMode: () => getBusyEnterMode(ctx),
    createOrReuseSession: (options) => createOrReuseSession(ctx, options),
    sessionExists: (sessionId) => sessionExists(ctx, sessionId),
    getSessionMetadata: (sessionId) => getSessionMetadata(ctx, sessionId),
    runner,
    questions,
  }

  const httpAdapter = createHttpAdapter({
    webServer: ctx.webServer,
    core,
    getConfig: () => currentConfig,
    logger: httpLogger,
  })

  telegramAdapter = createTelegramAdapter({
    core,
    getConfig: () => currentConfig,
    statePath: process.env.DSH_SESSION_BRIDGE_STATE_PATH || undefined,
    logger: telegramLogger,
  })

  const saveAndReloadConfig = async (patch) => {
    const localPath = process.env.DSH_SESSION_BRIDGE_LOCAL_CONFIG || undefined
    saveLocalConfig(localPath, patch)
    currentConfig = resolveConfig({
      cordisConfig,
      localPath,
      onWarn: (msg) => coreLogger.warn(msg),
    })
    await telegramAdapter.restart()
    coreLogger.info('配置已保存并应用')
  }

  const adminRoutes = createAdminRoutes({
    webServer: ctx.webServer,
    logBuffer,
    getConfig: () => currentConfig,
    onSaveConfig: saveAndReloadConfig,
    getStatus: () => ({
      http: httpAdapter.getStatus(),
      telegram: telegramAdapter.getStatus(),
    }),
    logger: coreLogger,
  })

  ctx.effect(() => runner.start(), 'session-bridge: runner')
  ctx.effect(() => questions.start(), 'session-bridge: questions')
  ctx.effect(() => httpAdapter.start(), 'session-bridge: http')
  ctx.effect(() => telegramAdapter.start(), 'session-bridge: telegram')
  ctx.effect(() => adminRoutes.start(), 'session-bridge: admin')
}

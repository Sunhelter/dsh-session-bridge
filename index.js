/**
 * DSH Session Bridge 插件宿主入口，负责装配共享核心底座与远程桥接适配器
 */
import { createHttpAdapter } from './src/adapters/http/index.js'
import { isHttpActive, resolveConfig } from './src/core/config.js'
import { createLogBuffer, createScopedLogger } from './src/core/logbuffer.js'
import { getModelCatalog } from './src/core/models.js'
import { createQuestionArbiter } from './src/core/questions.js'
import { createSessionRunner } from './src/core/runner.js'
import { createOrReuseSession, listWorkspaces, sessionExists } from './src/core/sessions.js'

/** 插件注册名称。 */
export const name = 'session-bridge'

/** 插件声明注入的宿主必需服务。 */
export const inject = ['webServer', 'agents']

/**
 * 装配共享底座、HTTP 适配器并向宿主生命周期注册清理句柄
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

  currentConfig = resolveConfig({
    cordisConfig,
    onWarn: (msg) => coreLogger.warn(msg),
  })

  if (!isHttpActive(currentConfig)) {
    httpLogger.warn('HTTP 适配器未启用或未配置访问令牌，外部接口将保持关闭状态')
  }

  const runner = createSessionRunner(ctx, { logger: coreLogger })
  const questions = createQuestionArbiter(ctx, {
    runner,
    isTelegramActive: () => false,
    logger: coreLogger,
  })

  const core = {
    listWorkspaces: () => listWorkspaces(ctx),
    getModelCatalog: () => getModelCatalog(ctx),
    createOrReuseSession: (options) => createOrReuseSession(ctx, options),
    sessionExists: (sessionId) => sessionExists(ctx, sessionId),
    runner,
    questions,
  }

  const httpAdapter = createHttpAdapter({
    webServer: ctx.webServer,
    core,
    getConfig: () => currentConfig,
    logger: httpLogger,
  })

  ctx.effect(() => runner.start(), 'session-bridge: runner')
  ctx.effect(() => questions.start(), 'session-bridge: questions')
  ctx.effect(() => httpAdapter.start(), 'session-bridge: http')
}

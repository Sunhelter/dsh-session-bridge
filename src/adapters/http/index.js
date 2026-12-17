/**
 * HTTP Bridge 适配器生命周期与路由注册管理模块
 */
import { isHttpActive } from '../../core/config.js'
import { createHttpRouter, HTTP_PREFIX } from './routes.js'

export { HTTP_PREFIX }

/**
 * 创建 HTTP Bridge 适配器实例
 *
 * @param {object} options 适配器装配选项。
 * @param {{ register: Function }} options.webServer 宿主 WebServer 注册服务。
 * @param {object} options.core 共享核心门面对象。
 * @param {() => object} options.getConfig 获取当前运行时配置的回调函数。
 * @param {object} [options.logger] 作用域日志器。
 * @param {string} [options.prefix=HTTP_PREFIX] 路由挂载前缀。
 * @returns {{ start: () => () => void, dispose: () => void, getStatus: () => { enabled: boolean, active: boolean, hasToken: boolean, prefix: string } }} 适配器控制接口。
 */
export function createHttpAdapter({ webServer, core, getConfig, logger, prefix = HTTP_PREFIX }) {
  const handler = createHttpRouter({ core, getConfig, logger, prefix })
  let unregister = null
  let disposeFn = null

  const readConfig = () => (typeof getConfig === 'function' ? getConfig() : getConfig)

  const getStatus = () => {
    const cfg = readConfig()
    return {
      enabled: Boolean(cfg?.http?.enabled),
      active: isHttpActive(cfg),
      hasToken: Boolean(cfg?.http?.token),
      prefix,
    }
  }

  const dispose = () => {
    if (!disposeFn) return
    const unreg = unregister
    unregister = null
    disposeFn = null
    if (typeof unreg === 'function') {
      try {
        unreg()
      } catch (error) {
        logger?.warn?.(`注销 HTTP 路由失败（${prefix}）`, error)
      }
    }
    logger?.info?.(`HTTP 适配器已停止（${prefix}）`)
  }

  const start = () => {
    if (disposeFn) return disposeFn
    if (typeof webServer?.register !== 'function') {
      throw new Error('缺少可用的 webServer.register 服务')
    }
    unregister = webServer.register({
      kind: 'prefix',
      path: prefix,
      auth: 'anonymous',
      handler,
    })
    disposeFn = () => dispose()
    const status = getStatus()
    logger?.info?.(
      `HTTP 适配器已启动（${prefix}，${status.active ? '已激活' : '未激活，等待启用与访问令牌'}）`,
    )
    return disposeFn
  }

  return {
    start,
    dispose,
    getStatus,
  }
}

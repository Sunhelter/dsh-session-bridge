/**
 * 同源 Web 管理路由模块，提供脱敏配置读写、热保存校验与只读内存日志轮询
 */
import { sanitizeConfigForDisplay } from './core/config.js'

/** 配置读写管理路由路径。 */
export const ADMIN_CONFIG_PATH = '/plugins/session-bridge/admin/config'

/** 内存日志查询管理路由路径。 */
export const ADMIN_LOGS_PATH = '/plugins/session-bridge/admin/logs'

/** 管理接口单次 POST 请求体上限（16 KiB）。 */
export const MAX_ADMIN_BODY_BYTES = 16 * 1024

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function createAdminError(message, statusCode = 400) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

async function readJsonBody(req, maxBytes = MAX_ADMIN_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    total += buf.length
    if (total > maxBytes) {
      throw createAdminError(`请求体大小不能超过 ${maxBytes} 字节。`, 400)
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw createAdminError('请求内容无法解析为有效的配置数据。', 400)
  }
  if (!isPlainObject(parsed)) {
    throw createAdminError('请求内容必须为配置对象。', 400)
  }
  return parsed
}

function parseTokenPatch(section, label) {
  if (section.clearToken === true) return ''
  if (section.token === undefined) return undefined
  if (typeof section.token !== 'string') {
    throw createAdminError(`${label} 必须为字符串。`, 400)
  }
  const trimmed = section.token.trim()
  if (trimmed === '') return undefined
  if (/\s/.test(trimmed)) {
    throw createAdminError(`${label} 不能包含空白字符。`, 400)
  }
  return trimmed
}

function parseAllowedUserIds(raw) {
  const items = Array.isArray(raw)
    ? raw.map((item) => String(item ?? '').trim())
    : typeof raw === 'string'
      ? raw.split(/[\s,]+/).map((item) => item.trim())
      : null
  if (!items) {
    throw createAdminError('允许的用户 ID 必须为数组或逗号分隔字符串。', 400)
  }
  const seen = new Set()
  const result = []
  for (const id of items) {
    if (id === '') continue
    if (!/^\d+$/.test(id)) {
      throw createAdminError('允许的用户 ID 必须全部为纯数字。', 400)
    }
    if (!seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

function parseProxy(raw) {
  if (typeof raw !== 'string') {
    throw createAdminError('代理地址必须为字符串。', 400)
  }
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw createAdminError('代理地址格式无效，请使用 http:// 主机:端口 格式。', 400)
  }
  if (parsed.protocol !== 'http:' || !parsed.hostname) {
    throw createAdminError('代理地址仅支持 http:// 协议。', 400)
  }
  return trimmed
}

function parseBoundedInt(raw, { min, max, label }) {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < min || num > max) {
    throw createAdminError(`${label} 必须为 ${min}–${max} 之间的整数。`, 400)
  }
  return num
}

/**
 * 校验并构建配置增量补丁对象
 *
 * @param {unknown} body 请求体对象。
 * @returns {{ http?: Record<string, unknown>, telegram?: Record<string, unknown> }} 增量配置补丁。
 * @throws {Error} 任意字段不符合校验规则时抛出 400 异常。
 */
export function validateAdminConfigPatch(body) {
  if (!isPlainObject(body)) {
    throw createAdminError('配置内容必须为对象。', 400)
  }
  const patch = {}

  if (body.http !== undefined) {
    if (!isPlainObject(body.http)) throw createAdminError('http 配置必须为对象。', 400)
    const httpPatch = {}
    if (body.http.enabled !== undefined) {
      if (typeof body.http.enabled !== 'boolean') throw createAdminError('http.enabled 必须为布尔值。', 400)
      httpPatch.enabled = body.http.enabled
    }
    const token = parseTokenPatch(body.http, 'HTTP 访问令牌')
    if (token !== undefined) httpPatch.token = token
    patch.http = httpPatch
  }

  if (body.telegram !== undefined) {
    if (!isPlainObject(body.telegram)) throw createAdminError('telegram 配置必须为对象。', 400)
    const tg = body.telegram
    const tgPatch = {}
    if (tg.enabled !== undefined) {
      if (typeof tg.enabled !== 'boolean') throw createAdminError('telegram.enabled 必须为布尔值。', 400)
      tgPatch.enabled = tg.enabled
    }
    if (tg.proxyMode !== undefined) {
      if (typeof tg.proxyMode !== 'string' || !['direct', 'system', 'manual'].includes(tg.proxyMode)) {
        throw createAdminError('telegram.proxyMode 仅支持 direct、system 或 manual。', 400)
      }
      tgPatch.proxyMode = tg.proxyMode
    }
    const token = parseTokenPatch(tg, 'Telegram Bot Token')
    if (token !== undefined) tgPatch.token = token
    if (tg.allowedUserIds !== undefined) tgPatch.allowedUserIds = parseAllowedUserIds(tg.allowedUserIds)
    if (tg.proxy !== undefined) tgPatch.proxy = parseProxy(tg.proxy)
    if (tgPatch.proxyMode === 'manual' && tg.proxy !== undefined && tgPatch.proxy === '') {
      throw createAdminError('手工配置模式下必须填写有效的 http:// 代理地址。', 400)
    }
    if (tg.pollTimeoutSec !== undefined) {
      tgPatch.pollTimeoutSec = parseBoundedInt(tg.pollTimeoutSec, { min: 1, max: 60, label: '长轮询秒数' })
    }
    if (tg.maxMessageLength !== undefined) {
      tgPatch.maxMessageLength = parseBoundedInt(tg.maxMessageLength, { min: 500, max: 4096, label: '单条消息上限' })
    }
    patch.telegram = tgPatch
  }

  return patch
}

function parseNonNegativeInt(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (raw === null || raw.trim() === '') return fallback
  if (!/^\d+$/.test(raw.trim())) return null
  const num = Number(raw.trim())
  if (!Number.isSafeInteger(num)) return null
  return Math.min(num, max)
}

/**
 * 创建同源管理路由控制器并挂载配置与日志接口
 *
 * 两条路由均采用 exact 匹配且不声明 anonymous，以复用 DSH Web 浏览器登录态。
 *
 * @param {object} options 路由装配参数。
 * @param {{ register: Function }} options.webServer 宿主 WebServer 服务。
 * @param {object} options.logBuffer 内存日志缓冲实例。
 * @param {() => object} options.getConfig 获取当前运行时配置的回调函数。
 * @param {(patch: object) => Promise<void> | void} options.onSaveConfig 保存并热重载配置的回调函数。
 * @param {() => object} options.getStatus 获取双适配器运行状态的回调函数。
 * @param {object} [options.logger] 作用域日志器。
 * @returns {{ start: () => () => void, dispose: () => void }} 管理路由控制器。
 */
export function createAdminRoutes({ webServer, logBuffer, getConfig, onSaveConfig, getStatus, logger }) {
  const disposers = []
  let disposeFn = null

  const handleConfig = async (req, res) => {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        config: sanitizeConfigForDisplay(getConfig()),
        status: getStatus(),
      })
      return
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '不支持的请求方法。' }, { allow: 'GET, POST' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const patch = validateAdminConfigPatch(body)
      await onSaveConfig(patch)
      sendJson(res, 200, {
        ok: true,
        config: sanitizeConfigForDisplay(getConfig()),
        status: getStatus(),
      })
    } catch (error) {
      const hasStatus = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 500
      if (!hasStatus) logger?.error?.('保存管理配置失败', error)
      sendJson(res, hasStatus ? error.statusCode : 500, {
        ok: false,
        error: hasStatus ? (error instanceof Error ? error.message : String(error)) : '保存配置时发生内部错误。',
      })
    }
  }

  const handleLogs = (req, res) => {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '不支持的请求方法。' }, { allow: 'GET' })
      return
    }
    const url = new URL(req.url || ADMIN_LOGS_PATH, 'http://localhost')
    const after = parseNonNegativeInt(url.searchParams.get('after'), 0)
    const rawLimit = parseNonNegativeInt(url.searchParams.get('limit'), 200, 200)
    if (after === null || rawLimit === null) {
      sendJson(res, 400, { ok: false, error: 'after 与 limit 参数必须为非负整数。' })
      return
    }
    const limit = Math.max(1, rawLimit)
    const { entries, lastSeq } = logBuffer.list({ after, limit })
    sendJson(res, 200, { ok: true, seq: lastSeq, entries, status: getStatus() })
  }

  const dispose = () => {
    if (!disposeFn) return
    disposeFn = null
    for (const unsub of disposers.splice(0, disposers.length)) {
      try {
        unsub()
      } catch (error) {
        logger?.warn?.('注销管理路由失败', error)
      }
    }
  }

  const start = () => {
    if (disposeFn) return disposeFn
    if (typeof webServer?.register !== 'function') {
      throw new Error('缺少可用的 webServer.register 服务。')
    }
    disposers.push(webServer.register({ kind: 'exact', path: ADMIN_CONFIG_PATH, handler: handleConfig }))
    disposers.push(webServer.register({ kind: 'exact', path: ADMIN_LOGS_PATH, handler: handleLogs }))
    disposeFn = () => dispose()
    return disposeFn
  }

  return { start, dispose }
}

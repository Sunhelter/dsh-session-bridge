/**
 * HTTP Bridge 路由解析、请求体校验、Bearer 鉴权与 6 条外部接口处理器
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { isHttpActive } from '../../core/config.js'
import { normalizeModelSelection } from '../../core/models.js'

/** 外部 HTTP Bridge 接口的默认挂载前缀。 */
export const HTTP_PREFIX = '/plugins/session-bridge'

/** 单次 POST 请求允许的最大字节数（256 KiB）。 */
export const MAX_BODY_BYTES = 256 * 1024

/** 单条消息正文允许的最大字符数。 */
export const MAX_MESSAGE_CHARS = 60_000

/** 长轮询等待秒数上限。 */
export const MAX_WAIT_SECONDS = 60

const VALID_MODES = new Set(['auto', 'steer', 'followup'])
const ROUTE_METHODS = Object.freeze({
  workspaces: 'GET',
  models: 'GET',
  sessions: 'POST',
  session: 'GET',
  'session-messages': 'POST',
  'session-answer': 'POST',
})

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function createHttpError(message, statusCode, code, cause) {
  const error = new Error(message, cause !== undefined ? { cause } : undefined)
  error.statusCode = statusCode
  error.code = code
  return error
}

function sha256Digest(text) {
  return createHash('sha256').update(text, 'utf8').digest()
}

function requireSessionId(rawSessionId) {
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (sessionId === '') throw createHttpError('sessionId 不能为空', 400, 'INVALID_ARGUMENT')
  return sessionId
}

function parseMessageField(body) {
  if (typeof body.message !== 'string' || body.message.trim() === '') {
    throw createHttpError('message 必须为非空字符串', 400, 'INVALID_ARGUMENT')
  }
  if (body.message.length > MAX_MESSAGE_CHARS) {
    throw createHttpError(`message 长度不能超过 ${MAX_MESSAGE_CHARS} 个字符`, 400, 'INVALID_ARGUMENT')
  }
  return body.message
}

function parseOptionalModel(body) {
  if (body.model === undefined) return undefined
  const normalized = normalizeModelSelection(body.model)
  if (!normalized) throw createHttpError('model 必须包含非空的 provider 与 model', 400, 'INVALID_ARGUMENT')
  return normalized
}

function parseQueryInt(searchParams, key, { min = 0, max = Infinity, defaultValue }) {
  const raw = searchParams.get(key)
  if (raw === null || raw.trim() === '') return defaultValue
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) throw createHttpError(`${key} 必须为整数`, 400, 'INVALID_ARGUMENT')
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw createHttpError(`${key} 必须为有效整数`, 400, 'INVALID_ARGUMENT')
  }
  return Math.min(parsed, max)
}

/**
 * 写入标准 JSON HTTP 响应并禁止缓存
 *
 * @param {import('node:http').ServerResponse} res HTTP 响应对象。
 * @param {number} statusCode HTTP 状态码。
 * @param {unknown} payload 待序列化的响应载荷。
 * @param {Record<string, string>} [extraHeaders] 附加响应头集合。
 */
export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const headers = {
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }
  res.writeHead(statusCode, headers)
  res.end(JSON.stringify(payload))
}

/**
 * 读取并校验 UTF-8 JSON 对象请求体
 *
 * @param {AsyncIterable<Buffer | string>} req HTTP 请求流对象。
 * @param {number} [maxBytes=MAX_BODY_BYTES] 允许读取的最大字节数。
 * @returns {Promise<Record<string, unknown>>} 解析后的普通对象，空请求体返回空对象。
 * @throws {Error} 体积超限或 JSON 结构非法时抛出携带 400 状态码的异常。
 */
export async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    totalBytes += buf.length
    if (totalBytes > maxBytes) {
      throw createHttpError(`请求体大小不能超过 ${maxBytes} 字节`, 400, 'BODY_TOO_LARGE')
    }
    chunks.push(buf)
  }

  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw createHttpError('请求体 JSON 解析失败', 400, 'INVALID_JSON', error)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createHttpError('请求体必须为 JSON 对象', 400, 'INVALID_JSON')
  }
  return parsed
}

/**
 * 使用定长 SHA-256 摘要与常量时间比对校验 Bearer 访问令牌
 *
 * @param {import('node:http').IncomingMessage | { headers?: Record<string, unknown> }} req HTTP 请求对象。
 * @param {string} expectedToken 预期访问令牌。
 * @returns {boolean} 令牌有效时返回 true。
 */
export function verifyBearerToken(req, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken === '') return false
  const authHeader = req?.headers?.authorization ?? req?.headers?.Authorization
  if (typeof authHeader !== 'string') return false

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
  if (!match) return false
  const provided = match[1].trim()
  if (provided === '') return false

  return timingSafeEqual(sha256Digest(provided), sha256Digest(expectedToken))
}

/**
 * 解析请求路径并匹配 HTTP Bridge 路由规则
 *
 * @param {string | undefined} rawUrl 原始请求 URL 字符串。
 * @param {string} [prefix=HTTP_PREFIX] 挂载路径前缀。
 * @returns {{ route: string, sessionId?: string, invalidEncoding?: boolean, searchParams: URLSearchParams } | null} 匹配结果或 null。
 */
export function parseRoutePath(rawUrl, prefix = HTTP_PREFIX) {
  const raw = typeof rawUrl === 'string' && rawUrl !== '' ? rawUrl : '/'
  let url
  try {
    url = /^https?:\/\//i.test(raw)
      ? new URL(raw)
      : new URL(`http://localhost${raw.startsWith('/') ? raw : `/${raw}`}`)
  } catch {
    return null
  }

  const basePrefix = typeof prefix === 'string' ? prefix.replace(/\/+$/, '') : HTTP_PREFIX
  const pathname = url.pathname
  let subPath
  if (basePrefix === '') subPath = pathname
  else if (pathname === basePrefix) subPath = '/'
  else if (pathname.startsWith(`${basePrefix}/`)) subPath = pathname.slice(basePrefix.length)
  else return null

  const normalizedPath = subPath.replace(/\/+$/, '') || '/'
  if (normalizedPath === '/workspaces') return { route: 'workspaces', searchParams: url.searchParams }
  if (normalizedPath === '/models') return { route: 'models', searchParams: url.searchParams }
  if (normalizedPath === '/sessions') return { route: 'sessions', searchParams: url.searchParams }

  const match = /^\/sessions\/([^/]+)(?:\/(messages|answer))?$/.exec(normalizedPath)
  if (!match) return null

  const [, rawSessionId, action] = match
  const route = action === 'messages' ? 'session-messages' : action === 'answer' ? 'session-answer' : 'session'
  try {
    return { route, sessionId: decodeURIComponent(rawSessionId), searchParams: url.searchParams }
  } catch {
    return { route, invalidEncoding: true, searchParams: url.searchParams }
  }
}

async function handleCreateSession(req, res, core, logger) {
  const body = await readJsonBody(req)
  if (body.workspaceId !== undefined && body.workspaceId !== null && typeof body.workspaceId !== 'string') {
    throw createHttpError('workspaceId 必须为字符串', 400, 'INVALID_ARGUMENT')
  }
  if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== 'string') {
    throw createHttpError('cwd 必须为字符串', 400, 'INVALID_ARGUMENT')
  }

  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
  const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
  if (workspaceId !== '' && cwd !== '') throw createHttpError('workspaceId 与 cwd 不可同时传入', 400, 'INVALID_ARGUMENT')
  if (workspaceId === '' && cwd === '') throw createHttpError('必须提供非空的 workspaceId 或 cwd', 400, 'INVALID_ARGUMENT')

  const message = parseMessageField(body)
  const model = parseOptionalModel(body)
  const { sessionId, reused } = await core.createOrReuseSession(workspaceId !== '' ? { workspaceId } : { cwd })

  try {
    const sent = await core.runner.sendMessage(sessionId, {
      message,
      mode: 'auto',
      ...(model !== undefined ? { model } : {}),
      ownerAdapter: 'http',
    })
    sendJson(res, 200, { ok: true, sessionId, turnId: sent.turnId, reused })
  } catch (error) {
    const hasStatus = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600
    const statusCode = hasStatus ? error.statusCode : 500
    if (statusCode >= 500) logger?.error?.(`会话 ${sessionId} 首条消息投递失败`, error)
    sendJson(res, statusCode, { ok: false, error: errorText(error), sessionId })
  }
}

async function handleGetSession(res, matched, core) {
  const sessionId = requireSessionId(matched.sessionId)
  const wait = parseQueryInt(matched.searchParams, 'wait', { min: 0, max: MAX_WAIT_SECONDS, defaultValue: 0 })
  const turnId = parseQueryInt(matched.searchParams, 'turnId', { min: 1, defaultValue: undefined })

  const state = wait > 0
    ? await core.runner.waitForTurn(sessionId, { turnId, timeoutMs: wait * 1000 })
    : await core.runner.getSessionState(sessionId)
  if (!state) {
    sendJson(res, 404, { ok: false, error: `会话 ${sessionId} 不存在` })
    return
  }

  sendJson(res, 200, {
    ok: true,
    sessionId: state.sessionId,
    turnId: state.turnId,
    status: state.status,
    reply: state.reply ?? '',
    error: state.error ?? null,
    pendingQuestion: state.pendingQuestion ?? null,
    model: state.model ?? null,
    updatedAt: state.updatedAt,
  })
}

async function handlePostMessage(req, res, matched, core) {
  const sessionId = requireSessionId(matched.sessionId)
  const body = await readJsonBody(req)
  const message = parseMessageField(body)

  let mode = 'auto'
  if (body.mode !== undefined) {
    if (typeof body.mode !== 'string' || !VALID_MODES.has(body.mode)) {
      throw createHttpError('mode 仅支持 auto、steer 或 followup', 400, 'INVALID_ARGUMENT')
    }
    mode = body.mode
  }
  const model = parseOptionalModel(body)

  const result = await core.runner.sendMessage(sessionId, {
    message,
    mode,
    ...(model !== undefined ? { model } : {}),
    ownerAdapter: 'http',
  })
  sendJson(res, 200, { ok: true, sessionId: result.sessionId, turnId: result.turnId, status: result.status })
}

async function handleSubmitAnswer(req, res, matched, core) {
  const sessionId = requireSessionId(matched.sessionId)
  const body = await readJsonBody(req)
  const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : ''
  if (questionId === '') throw createHttpError('questionId 必须为非空字符串', 400, 'INVALID_ARGUMENT')
  if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) {
    throw createHttpError('answers 必须为非数组对象', 400, 'INVALID_ARGUMENT')
  }

  try {
    const result = core.questions.submitAnswer(sessionId, questionId, body.answers)
    sendJson(res, 200, { ok: true, sessionId: result.sessionId, status: result.status })
  } catch (error) {
    if (error?.code === 'QUESTION_NOT_PENDING') {
      const exists = await core.sessionExists(sessionId)
      sendJson(res, exists ? 409 : 404, { ok: false, error: exists ? errorText(error) : `会话 ${sessionId} 不存在` })
      return
    }
    throw error
  }
}

/**
 * 创建 HTTP Bridge 请求分发处理器
 *
 * @param {object} options 路由装配参数。
 * @param {object} options.core 共享核心门面对象。
 * @param {() => object} options.getConfig 获取当前运行时配置的回调函数。
 * @param {object} [options.logger] 作用域日志器。
 * @param {string} [options.prefix=HTTP_PREFIX] 挂载路径前缀。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} 异步请求处理函数。
 */
export function createHttpRouter({ core, getConfig, logger, prefix = HTTP_PREFIX }) {
  return async (req, res) => {
    try {
      const config = typeof getConfig === 'function' ? getConfig() : getConfig
      if (!isHttpActive(config)) {
        sendJson(res, 503, { ok: false, error: 'HTTP 适配器未启用或未配置访问令牌' })
        return
      }
      if (!verifyBearerToken(req, config.http.token)) {
        sendJson(res, 401, { ok: false, error: '访问令牌缺失或无效' }, { 'www-authenticate': 'Bearer' })
        return
      }

      const matched = parseRoutePath(req?.url, prefix)
      if (!matched) {
        sendJson(res, 404, { ok: false, error: '接口不存在' })
        return
      }
      if (matched.invalidEncoding) {
        sendJson(res, 400, { ok: false, error: 'sessionId 编码无效' })
        return
      }

      const expectedMethod = ROUTE_METHODS[matched.route]
      const actualMethod = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
      if (actualMethod !== expectedMethod) {
        sendJson(res, 405, { ok: false, error: '不支持的请求方法' }, { allow: expectedMethod })
        return
      }

      if (matched.route === 'workspaces') {
        sendJson(res, 200, { ok: true, workspaces: await core.listWorkspaces() })
      } else if (matched.route === 'models') {
        const catalog = await core.getModelCatalog()
        sendJson(res, 200, {
          ok: true,
          defaultModel: catalog?.defaultModel ?? null,
          models: Array.isArray(catalog?.models) ? catalog.models : [],
        })
      } else if (matched.route === 'sessions') {
        await handleCreateSession(req, res, core, logger)
      } else if (matched.route === 'session') {
        await handleGetSession(res, matched, core)
      } else if (matched.route === 'session-messages') {
        await handlePostMessage(req, res, matched, core)
      } else if (matched.route === 'session-answer') {
        await handleSubmitAnswer(req, res, matched, core)
      }
    } catch (error) {
      const hasStatus = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600
      const statusCode = hasStatus ? error.statusCode : 500
      if (statusCode >= 500) logger?.error?.('HTTP 接口处理异常', error)
      sendJson(res, statusCode, { ok: false, error: hasStatus ? errorText(error) : '服务器内部错误' })
    }
  }
}

/**
 * Telegram Bot API 客户端、HTTP CONNECT 代理隧道与令牌脱敏模块
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

const DEFAULT_BASE_URL = 'https://api.telegram.org'
const DEFAULT_TIMEOUT_MS = 60_000
const CONNECT_TIMEOUT_MS = 15_000
const RETRY_DELAYS_MS = Object.freeze([500, 1500, 4000])
const NO_RETRY = new Set(['getUpdates'])
const BOT_PATH_PATTERN = /\/bot\d+:[A-Za-z0-9_-]+/g
const agentCache = new Map()

/** 清除文本中可能泄露的 Telegram Bot 令牌。@param {unknown} text 待脱敏文本。@param {string} [token=''] Bot 令牌。@returns {string} 脱敏文本。 */
export function scrubBotToken(text, token = '') {
  if (text === undefined || text === null) return ''
  let output = String(text)
  if (output === '') return ''
  const rawToken = typeof token === 'string' ? token.trim() : ''
  if (rawToken !== '') {
    output = output.split(`/bot${rawToken}`).join('/bot[REDACTED]').split(rawToken).join('[REDACTED]')
  }
  return output.replace(BOT_PATH_PATTERN, '/bot[REDACTED]')
}

/** 解析并校验 HTTP 代理地址。@param {string | null | undefined} proxyUrl 代理地址。@returns {{ host: string, port: number } | null} 代理配置。 */
export function parseProxyUrl(proxyUrl) {
  if (proxyUrl === undefined || proxyUrl === null) return null
  if (typeof proxyUrl !== 'string') throw new Error('代理地址格式无效，仅支持 http:// 代理。')
  const trimmed = proxyUrl.trim()
  if (trimmed === '') return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('代理地址无法解析，仅支持 http:// 代理。')
  }
  if (parsed.protocol !== 'http:') throw new Error(`仅支持 http:// 代理，当前协议为「${parsed.protocol}」。`)
  if (!parsed.hostname) throw new Error('代理地址缺少主机名，仅支持 http:// 代理。')
  return { host: parsed.hostname, port: Number(parsed.port) || 80 }
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']

function matchesNoProxy(targetHost, rawNoProxy) {
  if (typeof targetHost !== 'string' || targetHost === '' || typeof rawNoProxy !== 'string') return false
  const host = targetHost.toLowerCase()
  for (const item of rawNoProxy.split(',')) {
    const rule = item.trim().toLowerCase()
    if (rule === '') continue
    if (rule === '*') return true
    const cleanRule = rule.startsWith('.') ? rule : `.${rule}`
    if (host === rule.replace(/^\./, '') || host.endsWith(cleanRule)) return true
  }
  return false
}

/** 解析 Telegram 实际生效的代理地址，支持直连、跟随系统与手工配置三种模式。@param {string | null | undefined} proxyUrl 显式代理。@param {object} [options] 选项。@returns {string} 生效代理。 */
export function resolveEffectiveProxy(proxyUrl, { proxyMode = 'system', env = process.env, targetHost = '' } = {}) {
  const mode = typeof proxyMode === 'string' ? proxyMode.trim().toLowerCase() : 'system'
  if (mode === 'direct') return ''
  const explicit = typeof proxyUrl === 'string' ? proxyUrl.trim() : ''
  if (mode === 'manual') {
    if (explicit === '') throw new Error('手工配置模式下必须提供有效的 http:// 代理地址。')
    parseProxyUrl(explicit)
    return explicit
  }
  const source = env && typeof env === 'object' ? env : {}
  if (matchesNoProxy(targetHost, source.NO_PROXY ?? source.no_proxy)) return ''
  for (const key of PROXY_ENV_KEYS) {
    const candidate = typeof source[key] === 'string' ? source[key].trim() : ''
    if (candidate === '') continue
    try { parseProxyUrl(candidate); return candidate } catch { /* 忽略不支持的代理协议 */ }
  }
  return ''
}

/** 基于 HTTP CONNECT 隧道建立 HTTPS 连接的缓存代理 Agent。 */
export class ConnectAgent extends https.Agent {
  /** 初始化 HTTP CONNECT 隧道代理实例。@param {string} [proxyUrl=''] 代理地址，留空表示直连。@param {object} [options] 代理行为选项。 */
  constructor(proxyUrl = '', options = {}) {
    super({ keepAlive: false, maxSockets: 4 })
    this.proxyUrl = typeof proxyUrl === 'string' ? proxyUrl.trim() : ''
    this.proxy = parseProxyUrl(this.proxyUrl)
    const rawTimeout = options?.timeoutMs
    this.timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : CONNECT_TIMEOUT_MS
  }

  /** 按代理地址缓存并获取 ConnectAgent 实例。@param {string} [proxyUrl=''] 代理地址。@returns {ConnectAgent} 缓存实例。 */
  static getCached(proxyUrl = '') {
    const normalized = typeof proxyUrl === 'string' ? proxyUrl.trim() : ''
    if (normalized !== '') parseProxyUrl(normalized)
    const cacheKey = normalized || 'direct'
    let cached = agentCache.get(cacheKey)
    if (!cached) {
      cached = new ConnectAgent(normalized)
      agentCache.set(cacheKey, cached)
    }
    return cached
  }

  /** 销毁并移除指定代理地址对应的缓存 Agent。@param {string} [proxyUrl=''] 代理地址。 */
  static destroyCached(proxyUrl = '') {
    const cacheKey = (typeof proxyUrl === 'string' ? proxyUrl.trim() : '') || 'direct'
    const cached = agentCache.get(cacheKey)
    if (!cached) return
    agentCache.delete(cacheKey)
    cached.destroy()
  }

  /** 建立经由 HTTP CONNECT 代理的 TLS 套接字连接。@param {Record<string, any>} options 连接参数。@param {Function} callback 建连回调。@returns {import('node:net').Socket | void} 直连套接字。 */
  createConnection(options, callback) {
    if (!this.proxy) return super.createConnection(options, callback)
    const host = options.servername || options.host || options.hostname
    const authority = `${host}:${Number(options.port) || 443}`
    let settled = false
    let timer = null
    let tlsSocket = null

    const finish = (error, socket) => {
      if (settled) return socket && !socket.destroyed && socket.destroy()
      settled = true
      if (timer) clearTimeout(timer)
      timer = null
      if (error) callback(error)
      else callback(null, socket)
    }

    const tunnel = http.request({
      host: this.proxy.host, port: this.proxy.port, method: 'CONNECT',
      path: authority, headers: { host: authority }, agent: false,
    })

    timer = setTimeout(() => {
      const err = Object.assign(new Error(`代理隧道连接超时（${this.timeoutMs} ms）。`), { code: 'ETIMEDOUT' })
      tlsSocket?.destroy(err)
      tunnel.destroy(err)
      finish(err)
    }, this.timeoutMs)
    timer.unref?.()

    tunnel.on('connect', (res, socket) => {
      if (settled) return socket?.destroy()
      if (res.statusCode !== 200) {
        socket?.destroy()
        return finish(new Error(`代理 CONNECT 握手失败：HTTP ${res.statusCode}。`))
      }
      tlsSocket = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] })
      const onTlsError = (err) => { tlsSocket.removeListener('close', onTlsClose); tlsSocket.destroy(); finish(err) }
      const onTlsClose = () => { tlsSocket.removeListener('error', onTlsError); finish(new Error('代理隧道在 TLS 握手完成前关闭。')) }
      tlsSocket.once('error', onTlsError)
      tlsSocket.once('close', onTlsClose)
      tlsSocket.once('secureConnect', () => {
        tlsSocket.removeListener('error', onTlsError)
        tlsSocket.removeListener('close', onTlsClose)
        finish(null, tlsSocket)
      })
    })
    tunnel.on('error', (error) => finish(error))
    tunnel.on('close', () => { if (!settled && !tlsSocket) finish(new Error('代理隧道在握手完成前意外关闭。')) })
    tunnel.end()
  }
}

/** 封装 Telegram Bot API 业务响应错误的异常类。 */
export class TelegramError extends Error {
  /** 创建 Telegram API 错误实例。@param {object} details 错误详情（code、description、retryAfter、method 与 token）。 */
  constructor({ code, description, retryAfter, method, token = '' }) {
    const safeDesc = scrubBotToken(description || '未知错误', token)
    const safeMethod = typeof method === 'string' ? method : 'unknown'
    super(scrubBotToken(`Telegram API 错误（${safeMethod}，${code}）：${safeDesc}`, token))
    this.name = 'TelegramError'
    this.code = Number(code) || 0
    this.description = safeDesc
    this.retryAfter = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined
    this.method = safeMethod
  }
}

function parseRetryAfter(payload, headers, description) {
  const paramVal = Number(payload?.parameters?.retry_after)
  if (Number.isFinite(paramVal) && paramVal > 0) return paramVal
  const headerRaw = headers?.['retry-after']
  const headerVal = Number(Array.isArray(headerRaw) ? headerRaw[0] : headerRaw)
  if (Number.isFinite(headerVal) && headerVal > 0) return headerVal
  const match = /retry after\s+(\d+)/i.exec(String(description || ''))
  if (match) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

/** 封装 Telegram Bot API 请求、瞬断重试、代理隧道与生命周期管理。 */
export class TelegramApi {
  #activeControllers = new Set()
  #sleepCancels = new Set()
  #httpAgent = new http.Agent({ keepAlive: false, maxSockets: 4 })
  #retryDelaysMs

  /** 创建 Telegram Bot API 客户端实例。@param {object} options 客户端配置项。 */
  constructor({ token, proxy = '', proxyMode, baseUrl = DEFAULT_BASE_URL, logger, retryDelaysMs = RETRY_DELAYS_MS, env = process.env } = {}) {
    if (typeof token !== 'string' || token.trim() === '') throw new Error('缺少 Telegram Bot 令牌。')
    this.token = token.trim()
    const rawBase = typeof baseUrl === 'string' && baseUrl.trim() !== '' ? baseUrl.trim() : DEFAULT_BASE_URL
    this.baseUrl = rawBase.replace(/\/+$/, '')
    const resolvedMode = typeof proxyMode === 'string' && proxyMode.trim() !== ''
      ? proxyMode.trim().toLowerCase()
      : (typeof proxy === 'string' && proxy.trim() !== '' ? 'manual' : 'system')
    this.proxyMode = resolvedMode
    this.proxy = resolveEffectiveProxy(proxy, { proxyMode: this.proxyMode, env, targetHost: new URL(this.baseUrl).hostname })
    this.logger = logger
    this.closed = false
    this.#retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs : RETRY_DELAYS_MS
  }

  /** 发起 Telegram Bot API POST 请求并在网络瞬断时按策略退避重试。@param {string} method Bot API 方法名。@param {Record<string, unknown>} [body={}] 请求体。@param {object} [options] 调用选项。@returns {Promise<any>} result 字段。 */
  async call(method, body = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
    if (this.closed) throw new Error('Telegram API 客户端已关闭。')
    const maxAttempts = NO_RETRY.has(method) ? 1 : 1 + this.#retryDelaysMs.length
    let lastError
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.closed) throw new Error('Telegram API 客户端已关闭。')
      if (signal?.aborted) throw this.#toAbortError(signal.reason, method)
      try {
        return await this.#sendOnce(method, body, { timeoutMs, signal })
      } catch (error) {
        lastError = error
        if (error instanceof TelegramError || this.closed || signal?.aborted || attempt >= maxAttempts - 1) throw error
        const delayMs = this.#retryDelaysMs[attempt]
        const safeMsg = scrubBotToken(error instanceof Error ? error.message : String(error), this.token)
        this.logger?.warn?.(`Telegram 请求「${method}」网络异常，${delayMs} ms 后重试（${attempt + 1}/${maxAttempts - 1}）：${safeMsg}`)
        await this.#sleep(delayMs, signal)
      }
    }
    throw lastError
  }

  #wrapError(error) {
    const msg = scrubBotToken(error instanceof Error ? error.message : String(error), this.token)
    const err = new Error(msg, error instanceof Error ? { cause: error } : undefined)
    if (error instanceof Error && error.name) err.name = error.name
    if (error && typeof error === 'object' && error.code !== undefined) err.code = error.code
    return err
  }

  #toAbortError(reason, method) {
    if (reason instanceof Error) return this.#wrapError(reason)
    const err = new Error(scrubBotToken(`Telegram 请求「${method}」已取消。`, this.token))
    err.name = 'AbortError'
    return err
  }

  #sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (this.closed || signal?.aborted) return reject(this.#toAbortError(signal?.reason, 'sleep'))
      let timer = null
      const cancel = (reason) => {
        if (timer) clearTimeout(timer)
        timer = null
        signal?.removeEventListener('abort', onSignalAbort)
        this.#sleepCancels.delete(cancel)
        reject(this.#toAbortError(reason, 'sleep'))
      }
      const onSignalAbort = () => cancel(signal.reason)
      this.#sleepCancels.add(cancel)
      signal?.addEventListener('abort', onSignalAbort, { once: true })
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onSignalAbort)
        this.#sleepCancels.delete(cancel)
        resolve()
      }, ms)
    })
  }

  #sendOnce(method, body, { timeoutMs, signal }) {
    const targetUrl = new URL(`${this.baseUrl}/bot${this.token}/${method}`)
    const isHttps = targetUrl.protocol === 'https:'
    const payload = JSON.stringify(body ?? {})
    const controller = new AbortController()
    this.#activeControllers.add(controller)
    const onExternalAbort = () => controller.abort(signal.reason)
    if (signal?.aborted) {
      this.#activeControllers.delete(controller)
      return Promise.reject(this.#toAbortError(signal.reason, method))
    }
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      controller.abort(Object.assign(new Error(`Telegram 请求超时（${method}，${timeoutMs} ms）。`), { code: 'ETIMEDOUT' }))
    }, timeoutMs)

    return new Promise((resolve, reject) => {
      let settled = false
      let onAbort = () => {}
      const cleanup = () => {
        clearTimeout(timeoutTimer)
        signal?.removeEventListener('abort', onExternalAbort)
        controller.signal.removeEventListener('abort', onAbort)
        this.#activeControllers.delete(controller)
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        if (error instanceof TelegramError) return reject(error)
        reject(this.#wrapError(error))
      }

      const req = (isHttps ? https : http).request({
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'POST',
        agent: isHttps ? ConnectAgent.getCached(this.proxy) : this.#httpAgent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          if (settled) return
          let parsed
          try {
            const rawBody = Buffer.concat(chunks).toString('utf8')
            parsed = rawBody === '' ? {} : JSON.parse(rawBody)
          } catch {
            return fail(new Error(`Telegram API 返回非 JSON 响应（HTTP ${res.statusCode}）。`))
          }
          if (!parsed?.ok || (res.statusCode && res.statusCode >= 400)) {
            const description = parsed?.description || res.statusMessage || `HTTP ${res.statusCode}`
            return fail(new TelegramError({
              code: parsed?.error_code ?? res.statusCode ?? 0,
              description,
              retryAfter: parseRetryAfter(parsed, res.headers, description),
              method,
              token: this.token,
            }))
          }
          settled = true
          cleanup()
          resolve(parsed.result)
        })
        res.on('error', fail)
      })

      onAbort = () => {
        const err = this.#toAbortError(controller.signal.reason, method)
        req.destroy(err)
        fail(err)
      }
      req.on('error', fail)
      controller.signal.addEventListener('abort', onAbort, { once: true })
      req.end(payload)
    })
  }

  /** 获取当前 Bot 基本信息。@returns {Promise<Record<string, any>>} Bot 用户信息对象。 */
  getMe() { return this.call('getMe') }
  /** 长轮询拉取更新。@param {object} [options] 轮询参数。@returns {Promise<Array<Record<string, any>>>} 更新列表。 */
  getUpdates({ offset = 0, timeoutSec = 30, allowedUpdates = ['message', 'callback_query'], signal } = {}) {
    return this.call('getUpdates', { offset, timeout: timeoutSec, allowed_updates: allowedUpdates }, { timeoutMs: (timeoutSec + 20) * 1000, signal })
  }
  /** 注册 Bot 斜杠命令菜单。@param {Array<{ command: string, description: string }>} commands 命令列表。@returns {Promise<boolean>} 操作结果。 */
  setMyCommands(commands) { return this.call('setMyCommands', { commands }) }
  /** 向指定聊天发送文本消息。@param {string | number} chatId 聊天标识。@param {string} text 正文。@param {Record<string, unknown>} [extra={}] 附加参数。@returns {Promise<Record<string, any>>} 消息对象。 */
  sendMessage(chatId, text, extra = {}) { return this.call('sendMessage', { chat_id: chatId, text, ...extra }) }
  /** 编辑已发送消息文本。@param {string | number} chatId 聊天标识。@param {number} messageId 消息编号。@param {string} text 正文。@param {Record<string, unknown>} [extra={}] 附加参数。@returns {Promise<Record<string, any> | boolean>} 更新结果。 */
  editMessageText(chatId, messageId, text, extra = {}) { return this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra }) }
  /** 删除指定聊天消息。@param {string | number} chatId 聊天标识。@param {number} messageId 消息编号。@returns {Promise<boolean>} 操作结果。 */
  deleteMessage(chatId, messageId) { return this.call('deleteMessage', { chat_id: chatId, message_id: messageId }) }
  /** 应答内联按钮回调查询。@param {string} callbackQueryId 回调标识。@param {string} [text=''] 浮层提示文案。@returns {Promise<boolean>} 操作结果。 */
  answerCallbackQuery(callbackQueryId, text = '') {
    const body = { callback_query_id: callbackQueryId }
    if (typeof text === 'string' && text !== '') body.text = text
    return this.call('answerCallbackQuery', body)
  }
  /** 关闭客户端、中止全部在途请求并销毁连接池代理。 */
  close() {
    if (this.closed) return
    this.closed = true
    const closeError = new Error('Telegram API 客户端已关闭。')
    closeError.name = 'AbortError'
    for (const controller of this.#activeControllers) controller.abort(closeError)
    this.#activeControllers.clear()
    for (const cancel of this.#sleepCancels) cancel(closeError)
    this.#sleepCancels.clear()
    ConnectAgent.destroyCached(this.proxy)
    this.#httpAgent.destroy()
  }
}

/** 创建 Telegram Bot API 客户端实例。@param {object} options 客户端配置选项。@returns {TelegramApi} TelegramApi 实例。 */
export function createTelegramApi(options) {
  return new TelegramApi(options)
}

/**
 * 环形内存日志缓冲与作用域日志器模块
 *
 * 在内存中保留最近日志条目并自动脱敏敏感凭据，供设置页只读轮询查看。
 */
import { format } from 'node:util'
import { redactSecrets } from './config.js'

const DEFAULT_MAX_ENTRIES = 200
const DEFAULT_LIST_LIMIT = 200
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error'])

function normalizeMaxEntries(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_ENTRIES
}

function normalizeLimit(value) {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIST_LIMIT
  return Math.max(1, Math.floor(value))
}

function normalizeLevel(level) {
  if (typeof level !== 'string') return 'info'
  const normalized = level.trim().toLowerCase()
  return LOG_LEVELS.has(normalized) ? normalized : 'info'
}

/** 维护固定容量与递增序号的环形内存日志缓冲区。 */
export class LogBuffer {
  #maxEntries
  #getSecrets
  #entries = []
  #nextSeq = 1

  /**
   * 初始化日志缓冲区实例
   *
   * @param {object} [options] 缓冲区配置选项。
   * @param {number} [options.maxEntries=200] 最大保留日志条数。
   * @param {() => string[]} [options.getSecrets] 动态返回当前密钥列表的回调函数。
   */
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES, getSecrets } = {}) {
    this.#maxEntries = normalizeMaxEntries(maxEntries)
    this.#getSecrets = typeof getSecrets === 'function' ? getSecrets : undefined
  }

  /**
   * 获取当前缓冲区内的日志条目数
   *
   * @returns {number} 条目数量。
   */
  get size() {
    return this.#entries.length
  }

  #readSecrets() {
    if (!this.#getSecrets) return []
    try {
      const secrets = this.#getSecrets()
      return Array.isArray(secrets) ? secrets : []
    } catch {
      return []
    }
  }

  /**
   * 使用当前密钥列表对日志文本执行脱敏
   *
   * @param {unknown} text 原始日志文本。
   * @returns {string} 脱敏后的文本。
   */
  redact(text) {
    return redactSecrets(text, this.#readSecrets())
  }

  /**
   * 追加一条日志记录并在超出容量上限时移除最旧条目
   *
   * @param {string} level 日志级别（debug、info、warn 或 error）。
   * @param {string} scope 模块作用域标识。
   * @param {unknown} message 日志正文内容。
   * @returns {{ seq: number, time: string, level: string, scope: string, message: string }} 已写入的日志条目副本。
   */
  append(level, scope, message) {
    const entry = {
      seq: this.#nextSeq,
      time: new Date().toISOString(),
      level: normalizeLevel(level),
      scope: typeof scope === 'string' ? scope : '',
      message: this.redact(message),
    }
    this.#nextSeq += 1
    this.#entries.push(entry)
    while (this.#entries.length > this.#maxEntries) {
      this.#entries.shift()
    }
    return { ...entry }
  }

  /**
   * append 方法的别名，用于兼容队列语义调用
   *
   * @param {string} level 日志级别。
   * @param {string} scope 模块作用域标识。
   * @param {unknown} message 日志正文内容。
   * @returns {{ seq: number, time: string, level: string, scope: string, message: string }} 已写入的日志条目副本。
   */
  push(level, scope, message) {
    return this.append(level, scope, message)
  }

  /**
   * 按递增序号增量查询缓冲区中的日志条目
   *
   * @param {object} [options] 查询选项。
   * @param {number} [options.after=0] 仅返回 seq 大于该游标的条目。
   * @param {number} [options.limit=200] 单次返回的最大条数。
   * @returns {{ entries: Array<{ seq: number, time: string, level: string, scope: string, message: string }>, lastSeq: number }} 查询结果与游标位置。
   */
  list({ after = 0, limit = DEFAULT_LIST_LIMIT } = {}) {
    const afterSeq = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0
    const safeLimit = normalizeLimit(limit)
    const filtered = this.#entries.filter((entry) => entry.seq > afterSeq)
    const entries = filtered.slice(0, safeLimit).map((entry) => ({ ...entry }))
    const lastSeq = entries.length > 0
      ? entries[entries.length - 1].seq
      : this.#nextSeq - 1
    return { entries, lastSeq }
  }

  /** 清空缓冲区中的所有已存日志条目。 */
  clear() {
    this.#entries = []
  }
}

/**
 * 创建环形内存日志缓冲实例
 *
 * @param {object} [options] 缓冲区配置选项。
 * @param {number} [options.maxEntries=200] 最大保留日志条数。
 * @param {() => string[]} [options.getSecrets] 动态返回当前密钥列表的回调函数。
 * @returns {LogBuffer} 日志缓冲实例。
 */
export function createLogBuffer(options = {}) {
  return new LogBuffer(options)
}

function forwardToHost(hostLogger, level, text) {
  if (!hostLogger || typeof hostLogger !== 'object') return
  const target = typeof hostLogger[level] === 'function'
    ? hostLogger[level]
    : (level === 'debug' && typeof hostLogger.info === 'function' ? hostLogger.info : undefined)
  if (typeof target !== 'function') return
  try {
    target.call(hostLogger, text)
  } catch {
    // 忽略宿主日志器异常，避免影响主流程执行。
  }
}

/**
 * 创建同时写入内存缓冲与宿主日志器的作用域日志对象
 *
 * @param {LogBuffer | null | undefined} buffer 内存日志缓冲实例。
 * @param {Record<string, Function> | null | undefined} hostLogger DSH 宿主日志器。
 * @param {string} [scope=''] 日志作用域标识。
 * @returns {{ debug: (...args: unknown[]) => void, info: (...args: unknown[]) => void, warn: (...args: unknown[]) => void, error: (...args: unknown[]) => void }} 作用域日志接口。
 */
export function createScopedLogger(buffer, hostLogger, scope = '') {
  const normalizedScope = typeof scope === 'string' ? scope : ''
  const write = (level, args) => {
    const formatted = args.length === 0 ? '' : format(...args)
    const redacted = buffer && typeof buffer.redact === 'function'
      ? buffer.redact(formatted)
      : formatted
    if (buffer && typeof buffer.append === 'function') {
      buffer.append(level, normalizedScope, redacted)
    }
    const hostMessage = normalizedScope !== '' ? `[${normalizedScope}] ${redacted}` : redacted
    forwardToHost(hostLogger, level, hostMessage)
  }

  return {
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
  }
}

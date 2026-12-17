/**
 * Telegram 更新偏移量与聊天会话绑定持久化存储模块
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** 默认状态持久化文件名。 */
export const DEFAULT_STATE_FILENAME = 'state.json'

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function normalizeBindingEntry(raw) {
  if (!isPlainObject(raw)) return null
  return {
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : '',
    workspaceTitle: typeof raw.workspaceTitle === 'string' ? raw.workspaceTitle : '',
    boundAt: typeof raw.boundAt === 'string' ? raw.boundAt : '',
  }
}

function normalizeState(raw) {
  if (!isPlainObject(raw)) return { offset: 0, bindings: {} }
  const offset = Number.isSafeInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0
  const bindings = {}
  if (isPlainObject(raw.bindings)) {
    for (const [chatId, entry] of Object.entries(raw.bindings)) {
      if (chatId === '') continue
      const normalized = normalizeBindingEntry(entry)
      if (normalized) bindings[chatId] = normalized
    }
  }
  return { offset, bindings }
}

/**
 * 解析 Telegram 状态文件默认路径
 *
 * @param {string} [baseDir] 可选根目录，未传入时使用插件包根目录。
 * @returns {string} 状态文件完整路径。
 */
export function defaultStatePath(baseDir) {
  const root = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir : PACKAGE_ROOT
  return join(root, DEFAULT_STATE_FILENAME)
}

/** 管理 Telegram 轮询偏移量与聊天会话绑定的原子 JSON 存储。 */
export class TelegramStateStore {
  #statePath
  #logger
  #state = { offset: 0, bindings: {} }

  /**
   * 初始化 Telegram 状态存储实例
   *
   * @param {string} [statePath] 状态文件路径。
   * @param {object} [options] 存储选项。
   * @param {object} [options.logger] 日志记录器。
   */
  constructor(statePath = defaultStatePath(), { logger } = {}) {
    this.#statePath = typeof statePath === 'string' && statePath.trim() !== ''
      ? statePath
      : defaultStatePath()
    this.#logger = logger
  }

  /**
   * 从磁盘加载并校验状态数据，损坏或不存在时回落至空状态
   *
   * @returns {{ offset: number, bindings: Record<string, { sessionId: string, title: string, workspaceId: string, workspaceTitle: string, boundAt: string }> }} 当前内存状态快照。
   */
  load() {
    try {
      const content = readFileSync(this.#statePath, 'utf8')
      const parsed = JSON.parse(content)
      if (!isPlainObject(parsed)) {
        this.#logger?.warn?.(`Telegram 状态文件根节点须为 JSON 对象，已回落至空状态：${this.#statePath}`)
        this.#state = { offset: 0, bindings: {} }
      } else {
        this.#state = normalizeState(parsed)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const reason = error instanceof Error ? error.message : String(error)
        this.#logger?.warn?.(`读取 Telegram 状态文件失败，已回落至空状态（${this.#statePath}）：${reason}`)
      }
      this.#state = { offset: 0, bindings: {} }
    }
    return this.#snapshot()
  }

  /**
   * 将当前状态以 0600 权限原子写入磁盘
   */
  save() {
    const parentDir = dirname(this.#statePath)
    mkdirSync(parentDir, { recursive: true })
    const tmpPath = join(
      parentDir,
      `.${basename(this.#statePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
    )

    try {
      const payload = `${JSON.stringify(this.#state, null, 2)}\n`
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      chmodSync(tmpPath, 0o600)
      renameSync(tmpPath, this.#statePath)
    } catch (error) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // 忽略临时文件清理失败，保留原始写入异常。
      }
      throw error
    }
  }

  #snapshot() {
    const bindings = {}
    for (const [chatId, entry] of Object.entries(this.#state.bindings)) {
      bindings[chatId] = { ...entry }
    }
    return {
      offset: this.#state.offset,
      bindings,
    }
  }

  /**
   * 获取当前 Telegram 更新偏移量
   *
   * @returns {number} 当前偏移量。
   */
  getOffset() {
    return this.#state.offset
  }

  /**
   * 更新 Telegram 更新偏移量并按需持久化
   *
   * @param {number} offset 新的非负安全整数偏移量。
   * @param {object} [options] 持久化选项。
   * @param {boolean} [options.persist=true] 是否立即写入磁盘。
   * @returns {number} 更新后的偏移量。
   * @throws {Error} 偏移量非非负安全整数时抛出错误。
   */
  setOffset(offset, { persist = true } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('offset 必须为非负安全整数。')
    }
    this.#state.offset = offset
    if (persist) this.save()
    return this.#state.offset
  }

  /**
   * 查询指定聊天当前绑定的会话信息
   *
   * @param {string | number} chatId 聊天标识。
   * @returns {{ sessionId: string, title: string, workspaceId: string, workspaceTitle: string, boundAt: string } | null} 绑定记录副本或 null。
   */
  getBinding(chatId) {
    if (chatId === undefined || chatId === null) return null
    const entry = this.#state.bindings[String(chatId)]
    return entry ? { ...entry } : null
  }

  /**
   * 设置或覆盖指定聊天的会话绑定并按需持久化
   *
   * @param {string | number} chatId 聊天标识。
   * @param {{ sessionId: string, title?: string, workspaceId?: string, workspaceTitle?: string, boundAt?: string }} binding 会话绑定信息。
   * @param {object} [options] 持久化选项。
   * @param {boolean} [options.persist=true] 是否立即写入磁盘。
   * @returns {{ sessionId: string, title: string, workspaceId: string, workspaceTitle: string, boundAt: string }} 写入的绑定记录副本。
   * @throws {Error} chatId 为空或缺少有效绑定对象时抛出错误。
   */
  setBinding(chatId, binding, { persist = true } = {}) {
    if (chatId === undefined || chatId === null || String(chatId).trim() === '') {
      throw new Error('chatId 不能为空。')
    }
    if (!isPlainObject(binding) || typeof binding.sessionId !== 'string' || binding.sessionId === '') {
      throw new Error('绑定记录缺少有效的 sessionId。')
    }

    const normalized = {
      sessionId: binding.sessionId,
      title: typeof binding.title === 'string' ? binding.title : '',
      workspaceId: typeof binding.workspaceId === 'string' ? binding.workspaceId : '',
      workspaceTitle: typeof binding.workspaceTitle === 'string' ? binding.workspaceTitle : '',
      boundAt: typeof binding.boundAt === 'string' && binding.boundAt !== ''
        ? binding.boundAt
        : new Date().toISOString(),
    }

    this.#state.bindings[String(chatId)] = normalized
    if (persist) this.save()
    return { ...normalized }
  }

  /**
   * 删除指定聊天的会话绑定并按需持久化
   *
   * @param {string | number} chatId 聊天标识。
   * @param {object} [options] 持久化选项。
   * @param {boolean} [options.persist=true] 是否立即写入磁盘。
   * @returns {boolean} 目标绑定原是否存在。
   */
  deleteBinding(chatId, { persist = true } = {}) {
    if (chatId === undefined || chatId === null) return false
    const key = String(chatId)
    if (!Object.hasOwn(this.#state.bindings, key)) return false
    delete this.#state.bindings[key]
    if (persist) this.save()
    return true
  }

  /**
   * 列出全部聊天的会话绑定记录
   *
   * @returns {Array<{ chatId: string, sessionId: string, title: string, workspaceId: string, workspaceTitle: string, boundAt: string }>} 绑定列表副本。
   */
  listBindings() {
    return Object.entries(this.#state.bindings).map(([chatId, entry]) => ({
      chatId,
      ...entry,
    }))
  }

  /**
   * 查找绑定到指定会话的全部聊天标识
   *
   * @param {string} sessionId 会话唯一标识。
   * @returns {string[]} 匹配的 chatId 列表。
   */
  findChatsBySession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const matched = []
    for (const [chatId, entry] of Object.entries(this.#state.bindings)) {
      if (entry.sessionId === sessionId) matched.push(chatId)
    }
    return matched
  }

  /**
   * 判断指定会话是否已被至少一个聊天绑定
   *
   * @param {string} sessionId 会话唯一标识。
   * @returns {boolean} 是否存在绑定关系。
   */
  isSessionBound(sessionId) {
    return this.findChatsBySession(sessionId).length > 0
  }
}

/**
 * 创建并加载 Telegram 状态存储实例
 *
 * @param {string} [statePath] 状态文件路径。
 * @param {object} [options] 存储选项，传 autoLoad=false 可跳过初始加载。
 * @returns {TelegramStateStore} 状态存储实例。
 */
export function createStateStore(statePath, options = {}) {
  const store = new TelegramStateStore(statePath, options)
  if (options?.autoLoad !== false) {
    store.load()
  }
  return store
}

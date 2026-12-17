/**
 * Telegram 流式回复纯文本清洗、安全分段与节流发送队列模块
 */

const DEFAULT_PREFIX = '🐳 '
const DEFAULT_MAX_MESSAGE_LENGTH = 4096
const DEFAULT_STREAM_EDIT_MS = 1000
const MIN_MESSAGE_LIMIT = 64
const HARD_CUT_CEILING = 4000
const MAX_SPLIT_ROUNDS = 10

const ANY_PUNCT = /[。！？!?.…，、；：,;:]/
const SENTENCE_END = /[。！？!?.…]/

/**
 * 将 Markdown 文本清洗为适合 Telegram 纯文本展示的内容
 * @param {unknown} markdown 原始 Markdown 文本。
 * @returns {string} 剥离格式标记后的纯文本。
 */
export function toPlainText(markdown) {
  if (markdown === undefined || markdown === null) return ''
  let text = String(markdown).replace(/\r\n?/g, '\n')
  if (text === '') return ''

  const codeBlocks = []
  const stashCode = (content) => {
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`
    codeBlocks.push(content.replace(/\n+$/, ''))
    return token
  }

  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm, (_, __, body) => stashCode(body))
  text = text.replace(/^[ \t]*(?:```|~~~)[^\n]*\n([\s\S]*)$/m, (_, body) => stashCode(body))

  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^[ \t]*(?:---+|===+|\*\*\*+|___+)[ \t]*$/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+(.*)$/gm, '$1')
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/___([^_\n]+)___/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
    .replace(/(^|[^\p{L}\p{N}_])_([^_\n]+)_(?=[^\p{L}\p{N}_]|$)/gu, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1')

  text = text.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] ?? '')
  return text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 计算不切断 UTF-16 代理对的最大安全截断位置
 * @param {string} text 待截断文本。
 * @param {number} maxLen 目标最大长度。
 * @returns {number} 安全的截断索引位置。
 */
export function safeCut(text, maxLen) {
  if (typeof text !== 'string' || maxLen <= 0) return 0
  if (text.length <= maxLen) return text.length
  const end = Math.floor(maxLen)
  const prev = text.charCodeAt(end - 1)
  const curr = text.charCodeAt(end)
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) return end - 1
  return end
}

/**
 * 按标点、句末与段落边界计算最优拆分点
 * @param {string} text 待拆分的纯文本。
 * @param {number} limit 单条消息正文的字符上限。
 * @returns {number} 拆分索引；无需拆分时返回 -1。
 */
export function findCut(text, limit) {
  if (typeof text !== 'string') return -1
  const force = Math.min(HARD_CUT_CEILING, Math.max(1, Math.floor(limit)))
  if (text.length <= force) return -1

  const punctFloor = Math.floor(force * 0.95)
  for (let i = force - 1; i >= punctFloor; i -= 1) {
    if (ANY_PUNCT.test(text[i])) return i + 1
  }
  const sentenceFloor = Math.floor(force * 0.90)
  for (let i = force - 1; i >= sentenceFloor; i -= 1) {
    if (SENTENCE_END.test(text[i])) return i + 1
  }
  const paraFloor = Math.floor(force * 0.80)
  const paraIdx = text.lastIndexOf('\n\n', force - 2)
  if (paraIdx !== -1 && paraIdx + 2 >= paraFloor) return paraIdx + 2
  return safeCut(text, force)
}

/** 管理单个 Telegram 聊天的流式回复缓冲、节流编辑与超长拆分。 */
export class ReplyOutbox {
  #api
  #chatId
  #prefix
  #limit
  #streamEditMs
  #noteRateLimit
  #waitLeft
  #logger
  #pendingRaw = ''
  #sentText = ''
  #messageId = null
  #hasSentFirst = false
  #lastEditAt = 0
  #busy = false
  #dirty = false
  #activeFlush = null
  #timer = null
  #sleepCancels = new Set()
  #closed = false
  #disposed = false

  /**
   * 创建回复输出队列实例
   * @param {object} options 队列配置选项（api、chatId、prefix、maxMessageLength、streamEditMs、noteRateLimit、waitLeft 与 logger）。
   */
  constructor({
    api,
    chatId,
    prefix = DEFAULT_PREFIX,
    maxMessageLength = DEFAULT_MAX_MESSAGE_LENGTH,
    streamEditMs = DEFAULT_STREAM_EDIT_MS,
    noteRateLimit,
    waitLeft,
    logger,
  } = {}) {
    this.#api = api
    this.#chatId = chatId
    this.#prefix = typeof prefix === 'string' ? prefix : DEFAULT_PREFIX
    const boundedMax = Number.isFinite(maxMessageLength) && maxMessageLength > 0
      ? Math.min(DEFAULT_MAX_MESSAGE_LENGTH, Math.floor(maxMessageLength))
      : DEFAULT_MAX_MESSAGE_LENGTH
    this.#limit = Math.max(MIN_MESSAGE_LIMIT, boundedMax - this.#prefix.length)
    this.#streamEditMs = Number.isFinite(streamEditMs) && streamEditMs >= 0 ? streamEditMs : DEFAULT_STREAM_EDIT_MS
    this.#noteRateLimit = typeof noteRateLimit === 'function' ? noteRateLimit : undefined
    this.#waitLeft = typeof waitLeft === 'function' ? waitLeft : undefined
    this.#logger = logger
  }

  /** 获取当前单段正文的字符上限。@returns {number} 正文字符上限。 */
  get limit() { return this.#limit }

  #firstReady(rawText) {
    const plain = toPlainText(rawText)
    return plain.length >= 60 || (plain.length >= 6 && SENTENCE_END.test(plain))
  }

  #hasPendingChange() {
    const rendered = toPlainText(this.#pendingRaw)
    return rendered !== '' && `${this.#prefix}${rendered}` !== this.#sentText
  }

  #computeWaitMs() {
    const rateWait = Math.max(0, Number(this.#waitLeft?.(this.#chatId)) || 0)
    const editWait = this.#lastEditAt > 0 ? Math.max(0, this.#streamEditMs - (Date.now() - this.#lastEditAt)) : 0
    return Math.max(rateWait, editWait)
  }

  #clearTimer() {
    if (!this.#timer) return
    clearTimeout(this.#timer)
    this.#timer = null
  }

  #scheduleFlush() {
    if (this.#disposed) return
    if (this.#busy) {
      this.#dirty = true
      return
    }
    const waitMs = this.#computeWaitMs()
    if (waitMs <= 0) {
      this.#clearTimer()
      void this.flush()
      return
    }
    if (!this.#timer) {
      this.#timer = setTimeout(() => {
        this.#timer = null
        void this.flush()
      }, waitMs)
    }
  }

  #sleep(ms) {
    if (ms <= 0 || this.#disposed) return Promise.resolve()
    return new Promise((resolve) => {
      let timer = null
      const finish = () => {
        if (timer) clearTimeout(timer)
        timer = null
        this.#sleepCancels.delete(finish)
        resolve()
      }
      this.#sleepCancels.add(finish)
      timer = setTimeout(finish, ms)
    })
  }

  async #deliverSegment(body) {
    if (this.#messageId === null) {
      try {
        const result = await this.#api.sendMessage(this.#chatId, body)
        this.#messageId = result?.message_id ?? null
        this.#sentText = body
        this.#hasSentFirst = true
        this.#lastEditAt = Date.now()
        return { ok: true, rateLimited: false }
      } catch (error) {
        const rateLimited = error?.code === 429
        if (rateLimited) this.#noteRateLimit?.(this.#chatId, error.retryAfter)
        this.#logger?.warn?.(`发送 Telegram 消息失败：${error instanceof Error ? error.message : String(error)}`)
        return { ok: false, rateLimited }
      }
    }
    if (body === this.#sentText) return { ok: true, rateLimited: false }
    try {
      await this.#api.editMessageText(this.#chatId, this.#messageId, body)
      this.#sentText = body
      this.#lastEditAt = Date.now()
      return { ok: true, rateLimited: false }
    } catch (error) {
      const desc = String(error?.description || error?.message || '')
      if (/message is not modified/i.test(desc)) {
        this.#sentText = body
        this.#lastEditAt = Date.now()
        return { ok: true, rateLimited: false }
      }
      if (error?.code === 429) {
        this.#noteRateLimit?.(this.#chatId, error.retryAfter)
        return { ok: false, rateLimited: true }
      }
      this.#logger?.warn?.(`编辑 Telegram 消息失败，后续改为新建消息：${desc}`)
      this.#messageId = null
      this.#sentText = ''
      return { ok: false, rateLimited: false }
    }
  }

  async #flushOnce() {
    let rendered = toPlainText(this.#pendingRaw)
    if (rendered === '') return { ok: true, rateLimited: false }
    for (let round = 0; round < MAX_SPLIT_ROUNDS; round += 1) {
      const cut = findCut(rendered, this.#limit)
      if (cut === -1) return this.#deliverSegment(`${this.#prefix}${rendered}`)
      const head = rendered.slice(0, cut)
      const tail = rendered.slice(cut).trimStart()
      const res = await this.#deliverSegment(`${this.#prefix}${head}`)
      if (!res.ok) return res
      this.#messageId = null
      this.#sentText = ''
      this.#pendingRaw = tail
      rendered = tail
      if (rendered === '') return { ok: true, rateLimited: false }
    }
    return { ok: true, rateLimited: false }
  }

  /**
   * 推入流式回复增量文本并按攒批与节流策略触发刷新
   * @param {string} delta 增量文本片段。
   */
  pushDelta(delta) {
    if (this.#disposed || this.#closed || typeof delta !== 'string' || delta === '') return
    if (!this.#hasSentFirst && this.#pendingRaw === '' && delta.trim() === '') return
    this.#pendingRaw += delta
    if (this.#hasSentFirst || this.#firstReady(this.#pendingRaw)) this.#scheduleFlush()
  }

  /**
   * 尝试立即刷新当前待发送内容，并在并发或节流窗口内合并调度
   * @returns {Promise<{ ok: boolean, rateLimited: boolean }>} 本轮刷新状态。
   */
  flush() {
    if (this.#disposed) return Promise.resolve({ ok: true, rateLimited: false })
    if (this.#busy) {
      this.#dirty = true
      return this.#activeFlush
    }
    this.#busy = true
    let lastOutcome = { ok: true, rateLimited: false }
    this.#activeFlush = (async () => {
      try {
        while (!this.#disposed) {
          this.#dirty = false
          const waitMs = this.#computeWaitMs()
          if (waitMs > 0) {
            if (!this.#timer) {
              this.#timer = setTimeout(() => {
                this.#timer = null
                void this.flush()
              }, waitMs)
            }
            break
          }
          lastOutcome = await this.#flushOnce()
          if (!lastOutcome.ok || !this.#dirty) break
        }
      } finally {
        this.#busy = false
        this.#activeFlush = null
      }
      return lastOutcome
    })()
    return this.#activeFlush
  }

  /**
   * 等待全部在途请求与剩余节流窗口排空
   * @returns {Promise<void>} 排空完成时兑现。
   */
  async drain() {
    let errorRetries = 0
    while (!this.#disposed) {
      if (this.#activeFlush) await this.#activeFlush
      if (this.#disposed) break
      if (!this.#hasPendingChange() && !this.#dirty) {
        this.#clearTimer()
        break
      }
      const waitMs = this.#computeWaitMs()
      if (waitMs > 0) {
        this.#clearTimer()
        await this.#sleep(waitMs)
        if (this.#disposed) break
      }
      this.#clearTimer()
      const outcome = await this.flush()
      if (!outcome.ok) {
        errorRetries += 1
        if (errorRetries >= 2) break
        if (outcome.rateLimited) {
          const retryWait = this.#computeWaitMs()
          if (retryWait > 0) await this.#sleep(retryWait)
        }
      } else {
        errorRetries = 0
      }
      if (!this.#hasPendingChange() && !this.#dirty && !this.#busy && !this.#timer) break
    }
    this.#clearTimer()
  }

  /**
   * 结束本轮回复输出、排空剩余内容并清理全部节流定时器
   * @param {object} [options] 结束选项（支持 abandoned 标记）。
   * @returns {Promise<void>} 收尾完成时兑现。
   */
  async closeReply({ abandoned = false } = {}) {
    if (this.#disposed) return
    this.#closed = true
    if (abandoned) {
      this.#pendingRaw = this.#pendingRaw.trim() !== ''
        ? `${this.#pendingRaw.replace(/\n+$/, '')}\n\n（已中断）`
        : '（已中断）'
    }
    try {
      await this.drain()
    } finally {
      this.#clearTimer()
    }
  }

  /** 立即销毁输出队列并取消全部挂起定时器与等待。 */
  dispose() {
    this.#disposed = true
    this.#closed = true
    this.#clearTimer()
    for (const cancel of this.#sleepCancels) cancel()
    this.#sleepCancels.clear()
  }
}

/**
 * 创建 Telegram 流式回复输出队列实例
 * @param {object} options 队列配置选项。
 * @returns {ReplyOutbox} ReplyOutbox 实例。
 */
export function createReplyOutbox(options) {
  return new ReplyOutbox(options)
}

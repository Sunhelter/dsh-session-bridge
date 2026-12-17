/**
 * 统一拦截宿主 `user-questions/request` 并执行多端归属仲裁
 *
 * 按活跃 Web 客户端优先、会话归属适配器承接与 Telegram 活跃回退的顺序
 * 裁决提问去向，并负责题面规范化、作答校验与取消清理。
 */
import { randomUUID } from 'node:crypto'

function createQuestionError(message, statusCode, code, cause) {
  const error = new Error(message, cause !== undefined ? { cause } : undefined)
  error.statusCode = statusCode
  error.code = code
  return error
}

function extractOptionLabels(options) {
  if (!Array.isArray(options)) return []
  return options.map((opt) => (typeof opt === 'string' ? opt : opt?.label)).filter((label) => typeof label === 'string')
}

function cloneNormalizedRequest(normalized) {
  if (!normalized || typeof normalized !== 'object') return null
  return {
    questionId: normalized.questionId,
    questions: Array.isArray(normalized.questions)
      ? normalized.questions.map((q) => ({ ...q, options: Array.isArray(q?.options) ? [...q.options] : [] }))
      : [],
  }
}

/**
 * 将宿主提问请求转换为对外精简题面结构
 * @param {string} questionId 提问唯一标识。
 * @param {object} request 宿主提问请求对象。
 * @returns {{ questionId: string, questions: object[] }} 规范化后的提问摘要。
 */
export function normalizeQuestionRequest(questionId, request) {
  const rawQuestions = Array.isArray(request?.questions) ? request.questions : []
  const questions = rawQuestions.map((q, index) => {
    const id = typeof q?.id === 'string' && q.id !== '' ? q.id : `q-${index + 1}`
    return {
      id,
      prompt: q?.question ?? q?.prompt ?? '',
      ...(q?.header ? { header: q.header } : {}),
      ...(q?.detail ? { detail: q.detail } : {}),
      options: extractOptionLabels(q?.options),
      multiSelect: Boolean(q?.multiSelect),
      ...(q?.intent ? { intent: q.intent } : {}),
    }
  })
  return { questionId, questions }
}

/**
 * 校验外部作答输入并转换为宿主期望的应答载荷
 * @param {object[]} questions 提问题目数组。
 * @param {unknown} answersInput 外部传入的按题目 ID 索引的作答映射对象。
 * @returns {{ answers: object[] }} 宿主格式的应答对象。
 * @throws {Error} 作答映射非法或单选超限时抛出 400 INVALID_ANSWER 异常。
 */
export function buildHostAnswer(questions, answersInput) {
  if (!answersInput || typeof answersInput !== 'object' || Array.isArray(answersInput)) {
    throw createQuestionError('answers 必须为非数组对象', 400, 'INVALID_ANSWER')
  }

  const questionList = Array.isArray(questions) ? questions : []
  const answers = questionList.map((q, index) => {
    const id = typeof q?.id === 'string' && q.id !== '' ? q.id : `q-${index + 1}`
    const multiSelect = Boolean(q?.multiSelect)
    const optionSet = new Set(extractOptionLabels(q?.options))
    const raw = answersInput[id]

    if (raw === undefined || raw === null) return { id, selected: [] }

    if (typeof raw === 'string') {
      if (optionSet.has(raw)) return { id, selected: [raw] }
      return raw === '' ? { id, selected: [] } : { id, selected: [], custom: raw }
    }

    if (Array.isArray(raw)) {
      if (!multiSelect && raw.length > 1) {
        throw createQuestionError(`问题 ${id} 为单选，不可提交多个选项`, 400, 'INVALID_ANSWER')
      }
      const selected = []
      const customParts = []
      for (const item of raw) {
        if (typeof item !== 'string') {
          throw createQuestionError(`问题 ${id} 的选项值必须为字符串`, 400, 'INVALID_ANSWER')
        }
        if (optionSet.has(item)) {
          if (!selected.includes(item)) selected.push(item)
        } else if (item.trim() !== '') {
          customParts.push(item)
        }
      }
      const custom = customParts.join(', ')
      return custom !== '' && (multiSelect || selected.length === 0) ? { id, selected, custom } : { id, selected }
    }

    if (typeof raw === 'object') {
      if (raw.selected !== undefined && raw.selected !== null && !Array.isArray(raw.selected)) {
        throw createQuestionError(`问题 ${id} 的 selected 必须为字符串数组`, 400, 'INVALID_ANSWER')
      }
      if (raw.custom !== undefined && raw.custom !== null && typeof raw.custom !== 'string') {
        throw createQuestionError(`问题 ${id} 的 custom 必须为字符串`, 400, 'INVALID_ANSWER')
      }
      const rawSelected = Array.isArray(raw.selected) ? raw.selected : []
      if (rawSelected.some((item) => typeof item !== 'string')) {
        throw createQuestionError(`问题 ${id} 的选项值必须为字符串`, 400, 'INVALID_ANSWER')
      }
      if (!multiSelect && rawSelected.length > 1) {
        throw createQuestionError(`问题 ${id} 为单选，不可提交多个选项`, 400, 'INVALID_ANSWER')
      }
      const custom = typeof raw.custom === 'string' && raw.custom !== '' ? raw.custom : undefined
      return { id, selected: [...rawSelected], ...(custom !== undefined ? { custom } : {}) }
    }

    throw createQuestionError(`问题 ${id} 的答案格式无效`, 400, 'INVALID_ANSWER')
  })

  return { answers }
}

/** 拦截宿主提问事件并在 Web、HTTP 与 Telegram 之间仲裁归属与应答流转。 */
export class QuestionArbiter {
  #ctx
  #runner
  #isTelegramActive
  #onTelegramQuestion
  #onQuestionClosed
  #logger
  #pending = new Map()
  #disposeListener = null
  #disposeFn = null

  /**
   * 初始化提问仲裁器实例
   * @param {object} ctx 宿主上下文。
   * @param {{ runner?: object, isTelegramActive?: () => boolean, onTelegramQuestion?: (payload: object) => unknown, onQuestionClosed?: (info: object) => unknown, logger?: object }} [options] 仲裁器配置项。
   */
  constructor(ctx, { runner, isTelegramActive, onTelegramQuestion, onQuestionClosed, logger } = {}) {
    this.#ctx = ctx
    this.#runner = runner
    this.#isTelegramActive = typeof isTelegramActive === 'function' ? isTelegramActive : undefined
    this.#onTelegramQuestion = typeof onTelegramQuestion === 'function' ? onTelegramQuestion : undefined
    this.#onQuestionClosed = typeof onQuestionClosed === 'function' ? onQuestionClosed : undefined
    this.#logger = logger
  }

  #emitClosed(sessionId, questionId, reason) {
    if (!this.#onQuestionClosed) return
    try {
      this.#onQuestionClosed({ sessionId, questionId, reason })
    } catch (error) {
      this.#logger?.warn?.('提问关闭回调执行失败', error)
    }
  }

  #resolveTarget(sessionId) {
    const owner = this.#runner?.getOwnerAdapter?.(sessionId)
    if (owner === 'http' || owner === 'telegram') return owner
    return this.#isTelegramActive?.() === true ? 'telegram' : 'http'
  }

  #handleTelegramError(sessionId, entry, error) {
    this.#logger?.error?.(`Telegram 提问派发失败 (${sessionId})`, error)
    if (this.#pending.get(sessionId) !== entry) return
    this.#pending.delete(sessionId)
    entry.cleanupAbort()
    entry.reject(error instanceof Error ? error : createQuestionError(String(error), 500, 'INTERNAL_ERROR'))
  }

  #handleRequest = async (request, next) => {
    if (this.#ctx?.get?.('typertGateway')?.hasLiveClient?.() === true && typeof next === 'function') {
      try {
        return await next()
      } catch (error) {
        if (error?.code !== 'NO_PROVIDER') throw error
      }
    }

    if (request?.signal?.aborted === true) {
      throw createQuestionError('提问已取消', 499, 'ABORTED')
    }

    const sessionId = request?.agent?.id ?? request?.agent?.session?.id ?? null
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw createQuestionError('提问请求缺少有效会话标识', 400, 'INVALID_ARGUMENT')
    }

    if (this.#pending.has(sessionId)) {
      this.cancelQuestion(sessionId, '被新提问替换')
    }

    const target = this.#resolveTarget(sessionId)
    const questionId = request?.wait?.callId || randomUUID()
    const normalized = normalizeQuestionRequest(questionId, request)

    return new Promise((resolve, reject) => {
      const signal = request?.signal
      let onAbort = null
      const cleanupAbort = () => {
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const entry = { sessionId, questionId, target, request, normalized, resolve, reject, cleanupAbort }
      this.#pending.set(sessionId, entry)

      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          if (this.#pending.get(sessionId) !== entry) return
          this.#pending.delete(sessionId)
          cleanupAbort()
          if (this.#runner?.getSnapshot?.(sessionId)?.status === 'waiting_question') {
            this.#runner?.clearWaitingQuestion?.(sessionId, 'running')
          }
          this.#emitClosed(sessionId, questionId, 'aborted')
          reject(createQuestionError('提问已取消', 499, 'ABORTED'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      if (target === 'telegram' && this.#onTelegramQuestion) {
        try {
          const res = this.#onTelegramQuestion({
            sessionId,
            questionId,
            target: 'telegram',
            request,
            normalized: cloneNormalizedRequest(normalized),
            submit: (ans) => this.submitAnswer(sessionId, questionId, ans),
            cancel: (reason) => this.cancelQuestion(sessionId, reason),
          })
          if (res && typeof res.catch === 'function') {
            res.catch((error) => this.#handleTelegramError(sessionId, entry, error))
          }
        } catch (error) {
          this.#handleTelegramError(sessionId, entry, error)
        }
        return
      }

      this.#runner?.setWaitingQuestion?.(sessionId, normalized)
    })
  }

  /**
   * 注册宿主全局提问拦截监听并返回幂等清理函数
   * @returns {() => void} 用于注销监听并清理挂起提问的清理函数。
   */
  start() {
    if (this.#disposeFn) return this.#disposeFn
    if (typeof this.#ctx?.on === 'function') {
      const unsub = this.#ctx.on('user-questions/request', this.#handleRequest, { global: true, prepend: true })
      if (typeof unsub === 'function') this.#disposeListener = unsub
    }
    this.#disposeFn = () => this.dispose()
    return this.#disposeFn
  }

  /**
   * 提交挂起提问的作答并解除代理阻塞
   * @param {string} sessionId 会话标识。
   * @param {string} questionId 提问标识。
   * @param {unknown} answersInput 作答映射对象。
   * @returns {{ sessionId: string, questionId: string, status: string }} 提交结果摘要。
   * @throws {Error} 无匹配挂起提问时抛出 409 QUESTION_NOT_PENDING，作答非法时抛出 400 INVALID_ANSWER。
   */
  submitAnswer(sessionId, questionId, answersInput) {
    const entry = this.#pending.get(sessionId)
    if (!entry || entry.questionId !== questionId) {
      throw createQuestionError('当前无匹配的挂起提问', 409, 'QUESTION_NOT_PENDING')
    }

    const hostAnswer = buildHostAnswer(entry.request?.questions, answersInput)
    this.#pending.delete(sessionId)
    entry.cleanupAbort()
    this.#runner?.clearWaitingQuestion?.(sessionId, 'running')
    entry.resolve(hostAnswer)
    this.#emitClosed(sessionId, entry.questionId, 'answered')

    return {
      sessionId,
      questionId: entry.questionId,
      status: this.#runner?.getSnapshot?.(sessionId)?.status ?? 'running',
    }
  }

  /**
   * 取消指定会话当前挂起的提问
   * @param {string} sessionId 会话标识。
   * @param {string | Error} [reason] 取消原因或异常对象。
   * @returns {boolean} 存在并成功取消时返回 true。
   */
  cancelQuestion(sessionId, reason) {
    const entry = this.#pending.get(sessionId)
    if (!entry) return false
    this.#pending.delete(sessionId)
    entry.cleanupAbort()
    if (this.#runner?.getSnapshot?.(sessionId)?.status === 'waiting_question') {
      this.#runner?.clearWaitingQuestion?.(sessionId, 'running')
    }
    const err = reason instanceof Error
      ? reason
      : createQuestionError(typeof reason === 'string' && reason !== '' ? reason : '提问已取消', 409, 'QUESTION_CANCELLED')
    this.#emitClosed(sessionId, entry.questionId, 'cancelled')
    entry.reject(err)
    return true
  }

  /**
   * 获取指定会话当前挂起的规范化提问
   * @param {string} sessionId 会话标识。
   * @returns {{ questionId: string, questions: object[] } | null} 挂起提问副本或 null。
   */
  getPendingQuestion(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const entry = this.#pending.get(sessionId)
    return entry ? cloneNormalizedRequest(entry.normalized) : null
  }

  /**
   * 列出当前全部未决的挂起提问摘要
   * @returns {{ sessionId: string, questionId: string, target: 'http' | 'telegram', questions: object[] }[]} 挂起提问列表。
   */
  listPendingQuestions() {
    return [...this.#pending.values()].map((entry) => ({
      sessionId: entry.sessionId,
      questionId: entry.questionId,
      target: entry.target,
      questions: cloneNormalizedRequest(entry.normalized).questions,
    }))
  }

  /** 注销宿主提问拦截监听并拒绝全部未决提问。 */
  dispose() {
    this.#disposeFn = null
    if (typeof this.#disposeListener === 'function') {
      try {
        this.#disposeListener()
      } catch (error) {
        this.#logger?.warn?.('注销提问仲裁监听失败', error)
      }
      this.#disposeListener = null
    }
    for (const entry of [...this.#pending.values()]) {
      this.#pending.delete(entry.sessionId)
      entry.cleanupAbort()
      if (this.#runner?.getSnapshot?.(entry.sessionId)?.status === 'waiting_question') {
        this.#runner?.clearWaitingQuestion?.(entry.sessionId, 'running')
      }
      this.#emitClosed(entry.sessionId, entry.questionId, 'disposed')
      entry.reject(createQuestionError('提问仲裁器已停止', 503, 'ARBITER_DISPOSED'))
    }
  }
}

/**
 * 创建提问仲裁器实例
 * @param {object} ctx 宿主上下文。
 * @param {object} [options] 仲裁器配置项。
 * @returns {QuestionArbiter} 提问仲裁器实例。
 */
export function createQuestionArbiter(ctx, options) {
  return new QuestionArbiter(ctx, options)
}

/**
 * 会话拉活、消息投递、宿主事件聚合与回合状态机模块
 *
 * 监听宿主全局流式事件与会话事件，维护受管会话的回合快照，
 * 并为 HTTP 长轮询与 Telegram 适配器提供统一状态查询与事件订阅能力。
 */
import { getDefaultModel, getSessionModel, selectSessionModel } from './models.js'
import { createUserMessage, extractTextFromContent, readSessionHistory, sessionExists } from './sessions.js'

const MAX_WAIT_MS = 60_000
const VALID_MODES = new Set(['auto', 'steer', 'followup'])
const trimId = (v) => (typeof v === 'string' ? v.trim() : '')
const nowIso = () => new Date().toISOString()
const errText = (err) => (err instanceof Error ? err.message : String(err))

function runnerError(message, statusCode, code, cause) {
  const err = new Error(message, cause !== undefined ? { cause } : undefined)
  err.statusCode = statusCode
  err.code = code
  return err
}
function isNotFound(err) {
  return Boolean(err && typeof err === 'object') && (err.code === 'ENOENT' || err.statusCode === 404 || /not found|enoent|不存在/i.test(String(err.message ?? err)))
}
function cloneQuestion(pq) {
  if (!pq || typeof pq !== 'object') return null
  return { ...pq, questions: Array.isArray(pq.questions) ? pq.questions.map((q) => ({ ...q, options: Array.isArray(q?.options) ? [...q.options] : [] })) : [] }
}
function toSnapshot(s) {
  return { sessionId: s.sessionId, turnId: s.turnId, status: s.status, reply: s.reply, error: s.error, pendingQuestion: cloneQuestion(s.pendingQuestion), ownerAdapter: s.ownerAdapter, updatedAt: s.updatedAt }
}
function isReady(snap, targetTurnId) {
  if (!snap) return false
  if (snap.status === 'error' || snap.status === 'waiting_question') return true
  return snap.status === 'idle' && (targetTurnId === undefined || snap.turnId >= targetTurnId)
}
function resetTurn(state, pendingHost) {
  state.turnId += 1
  if (pendingHost) state.pendingHostTurnStart += 1
  state.status = 'running'
  state.reply = ''
  state.error = null
  state.pendingQuestion = null
  state.attempts.clear()
  state.updatedAt = nowIso()
}

/** 维护受管会话回合状态机、事件聚合与长轮询等待队列 */
export class SessionRunner {
  #ctx
  #logger
  #states = new Map()
  #waiters = new Map()
  #listeners = new Set()
  #disposers = []
  #disposeFn = null
  #epoch = 0

  /**
   * 初始化会话运行器实例
   * @param {object} ctx 宿主上下文。
   * @param {{ logger?: object }} [options] 运行器可选配置。
   */
  constructor(ctx, { logger } = {}) {
    this.#ctx = ctx
    this.#logger = logger
  }

  #ensureState(sessionId) {
    let state = this.#states.get(sessionId)
    if (!state) {
      state = { sessionId, turnId: 0, status: 'idle', reply: '', error: null, pendingQuestion: null, ownerAdapter: null, updatedAt: nowIso(), attempts: new Map(), pendingHostTurnStart: 0, hostTurn: undefined }
      this.#states.set(sessionId, state)
    }
    return state
  }

  #emit(event) {
    for (const listener of [...this.#listeners]) {
      try { listener(event) } catch (err) { this.#logger?.warn?.('runner 观察者回调异常', err) }
    }
  }

  #notifyWaiters(sessionId) {
    const set = this.#waiters.get(sessionId)
    const state = this.#states.get(sessionId)
    if (!set || !state) return
    for (const waiter of [...set]) { if (isReady(state, waiter.turnId)) waiter.resolve() }
  }

  #onStream = ({ agent, frame } = {}) => {
    const sessionId = agent?.id ?? agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '' || !frame || typeof frame !== 'object') return
    const state = this.#ensureState(sessionId)
    const key = frame.attemptId ?? 'default'
    if (frame.type === 'start') {
      state.attempts.set(key, { text: '', hasToolCall: false, revision: frame.revision })
    } else if (frame.type === 'chunk' && frame.chunk && typeof frame.chunk === 'object') {
      const chunk = frame.chunk
      const attempt = state.attempts.get(key) ?? { text: '', hasToolCall: false, revision: frame.revision }
      if (!state.attempts.has(key)) state.attempts.set(key, attempt)
      if (frame.revision !== undefined) attempt.revision = frame.revision
      if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
        if (!attempt.hasToolCall) {
          attempt.hasToolCall = true
          this.#emit({ type: 'attempt-tool-call', sessionId, turnId: state.turnId, attemptId: frame.attemptId, ownerAdapter: state.ownerAdapter })
        }
      } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        this.#emit({ type: 'reasoning-delta', sessionId, turnId: state.turnId, attemptId: frame.attemptId, delta: chunk.text, ownerAdapter: state.ownerAdapter })
      } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        attempt.text += chunk.text
        state.updatedAt = nowIso()
        this.#emit({ type: 'text-delta', sessionId, turnId: state.turnId, attemptId: frame.attemptId, delta: chunk.text, text: attempt.text, hasToolCall: attempt.hasToolCall, ownerAdapter: state.ownerAdapter })
      }
    } else if (frame.type === 'end') {
      const attempt = state.attempts.get(key) ?? { text: '', hasToolCall: false }
      const out = frame.outcome
      if ((out?.kind === 'committed' && out?.eventType === 'assistant/message') || out?.kind === 'abandoned') {
        if (!attempt.hasToolCall && (attempt.text !== '' || state.reply === '')) state.reply = attempt.text
        state.updatedAt = nowIso()
        this.#emit({ type: 'assistant-attempt-end', sessionId, turnId: state.turnId, attemptId: frame.attemptId, text: attempt.text, hasToolCall: attempt.hasToolCall, outcome: out ?? null, ownerAdapter: state.ownerAdapter })
      }
      state.attempts.delete(key)
    }
  }

  #onError = ({ agent, error } = {}) => {
    const sessionId = agent?.id ?? agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const state = this.#ensureState(sessionId)
    state.error = error instanceof Error ? (error.message || '未知错误') : String(error ?? '未知错误')
    state.status = 'error'
    state.pendingQuestion = null
    state.updatedAt = nowIso()
    this.#notifyWaiters(sessionId)
    this.#emit({ type: 'turn-error', sessionId, turnId: state.turnId, error: state.error, ownerAdapter: state.ownerAdapter })
  }

  #onSessionEvent = (session, event) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId === '' || !event || typeof event !== 'object') return
    const state = this.#ensureState(sessionId)
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      state.hostTurn = data.turn
      if (state.pendingHostTurnStart > 0) state.pendingHostTurnStart -= 1
      else resetTurn(state, false)
      state.updatedAt = nowIso()
      this.#emit({ type: 'turn-start', sessionId, turnId: state.turnId, ownerAdapter: state.ownerAdapter })
    } else if (event.type === 'step/start') {
      this.#emit({ type: 'step-start', sessionId, turnId: state.turnId, step: data.step, ownerAdapter: state.ownerAdapter })
    } else if (event.type === 'user/message' && data.source?.kind === 'schedule') {
      state.updatedAt = nowIso()
      this.#emit({ type: 'schedule-triggered', sessionId, turnId: state.turnId, text: extractTextFromContent(data.content ?? data.message?.content) })
    } else if (event.type === 'tool/call') {
      this.#emit({ type: 'tool-call', sessionId, turnId: state.turnId, callId: data.callId, name: data.name, arguments: data.arguments })
    } else if (event.type === 'tool/result') {
      this.#emit({ type: 'tool-result', sessionId, turnId: state.turnId, callId: data.message?.toolCallId, error: data.error ?? null })
    } else if (event.type === 'assistant/message') {
      if (event.surfaceOp != null && event.surfaceOp !== 'append') return
      const content = data.message?.content
      const hasTool = Array.isArray(content) && content.some((b) => b?.type === 'tool-call')
      const text = state.reply === '' && !hasTool ? extractTextFromContent(content) : ''
      if (text.trim() !== '') {
        state.reply = text
        state.updatedAt = nowIso()
      }
    } else if (event.type === 'turn/end') {
      if (state.hostTurn !== undefined && data.turn !== undefined && data.turn !== state.hostTurn) return
      state.hostTurn = undefined
      if (data.reason?.kind === 'error') {
        state.status = 'error'
        state.error = data.reason.error?.message || '回合执行失败'
      } else if (state.status !== 'error') state.status = 'idle'
      state.pendingQuestion = null
      state.updatedAt = nowIso()
      this.#notifyWaiters(sessionId)
      this.#emit({ type: 'turn-end', sessionId, turnId: state.turnId, status: state.status, reply: state.reply, error: state.error, reason: data.reason ?? null, ownerAdapter: state.ownerAdapter })
    }
  }

  /** 启动宿主全局事件监听并返回幂等清理函数。 */
  start() {
    if (this.#disposeFn) return this.#disposeFn
    if (typeof this.#ctx?.on === 'function') {
      for (const [name, handler] of [['agent/assistant-stream', this.#onStream], ['agent/error', this.#onError], ['session/event', this.#onSessionEvent]]) {
        const unsub = this.#ctx.on(name, handler, { global: true })
        if (typeof unsub === 'function') this.#disposers.push(unsub)
      }
    }
    this.#disposeFn = () => this.dispose()
    return this.#disposeFn
  }

  /** 注销全部宿主监听、清理等待定时器并清空观察者。 */
  dispose() {
    this.#epoch += 1
    this.#disposeFn = null
    for (const unsub of this.#disposers.splice(0, this.#disposers.length)) {
      try { unsub() } catch (err) { this.#logger?.warn?.('注销 runner 事件监听失败', err) }
    }
    for (const set of [...this.#waiters.values()]) { for (const waiter of [...set]) waiter.resolve() }
    this.#waiters.clear()
    this.#listeners.clear()
  }

  /** 注册事件观察者以接收增量输出与回合状态广播，返回取消订阅函数。 */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** 获取指定会话的内存状态快照副本。 */
  getSnapshot(sessionId) {
    const id = trimId(sessionId)
    const state = id ? this.#states.get(id) : undefined
    return state ? toSnapshot(state) : null
  }

  /**
   * 获取或按需拉活指定会话的活跃代理实例
   * @param {string} sessionId 会话标识。
   * @param {{ agentOptions?: object }} [options] 拉活可选配置。
   * @returns {Promise<object>} 活跃代理实例。
   * @throws {Error} 会话不存在或宿主服务缺失时抛出 404 或 503 异常。
   */
  async ensureAgent(sessionId, { agentOptions } = {}) {
    const id = trimId(sessionId)
    if (!id) throw runnerError('sessionId 不能为空', 400, 'INVALID_ARGUMENT')
    const agents = this.#ctx?.get?.('agents')
    const existing = agents?.get?.(id)
    if (existing) return existing
    const controller = this.#ctx?.get?.('sessionController')
    if (typeof controller?.resolveAgent === 'function') {
      const res = await controller.resolveAgent(id)
      if (res?.agent) return res.agent
      if (res && typeof res.followup === 'function') return res
      if (res?.error) {
        throw isNotFound(res.error)
          ? runnerError(errText(res.error), 404, 'NOT_FOUND', res.error)
          : runnerError(errText(res.error), res.error.statusCode ?? 500, res.error.code ?? 'INTERNAL_ERROR', res.error)
      }
      throw runnerError(`会话 ${id} 不存在`, 404, 'NOT_FOUND')
    }
    if (!agents || typeof agents.resume !== 'function') throw runnerError('当前部署未提供 agents 服务', 503, 'SERVICE_UNAVAILABLE')
    const def = agentOptions ?? getDefaultModel(this.#ctx)
    const opts = def ? { provider: def.provider, model: def.model, ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}) } : undefined
    try {
      const handle = await agents.resume({ resumeSessionId: id, ...(opts ? { agentOptions: opts } : {}) })
      const agent = handle?.agent ?? (typeof handle?.followup === 'function' ? handle : null)
      if (!agent) throw runnerError(`会话 ${id} 不存在`, 404, 'NOT_FOUND')
      return agent
    } catch (err) {
      if (isNotFound(err) && err.code !== 'NOT_FOUND') throw runnerError(errText(err), 404, 'NOT_FOUND', err)
      throw err
    }
  }

  /**
   * 校验会话存在性、切换可选模型并投递用户消息
   * @param {string} sessionId 目标会话标识。
   * @param {{ message: string, mode?: 'auto' | 'steer' | 'followup', model?: object, ownerAdapter?: 'http' | 'telegram' | null }} [options] 投递参数。
   * @returns {Promise<{ sessionId: string, turnId: number, status: string }>} 投递后的回合摘要。
   * @throws {Error} 参数无效、挂起提问冲突、会话缺失或服务不可用时抛出对应状态码异常。
   */
  async sendMessage(sessionId, { message, mode = 'auto', model, ownerAdapter } = {}) {
    const id = trimId(sessionId)
    if (!id) throw runnerError('sessionId 不能为空', 400, 'INVALID_ARGUMENT')
    if (typeof message !== 'string' || message.trim() === '') throw runnerError('message 不能为空', 400, 'INVALID_ARGUMENT')
    if (!VALID_MODES.has(mode)) throw runnerError(`不支持的投递模式：${mode}`, 400, 'INVALID_ARGUMENT')
    if (this.#states.get(id)?.status === 'waiting_question') throw runnerError('当前会话存在待回答提问，请先提交应答', 409, 'WAITING_QUESTION')
    let agent = null
    if (!this.#states.has(id) && !(await sessionExists(this.#ctx, id))) {
      const hasStore = Boolean(this.#ctx?.get?.('sessionPersistence') || this.#ctx?.get?.('sessionQuery'))
      if (hasStore && typeof this.#ctx?.get?.('sessionController')?.resolveAgent !== 'function') throw runnerError(`会话 ${id} 不存在`, 404, 'NOT_FOUND')
      agent = await this.ensureAgent(id)
    }
    if (model !== undefined) await selectSessionModel(this.#ctx, id, model)
    if (!agent) agent = await this.ensureAgent(id)
    const state = this.#ensureState(id)
    if (ownerAdapter !== undefined) state.ownerAdapter = ownerAdapter
    const deliver = mode === 'steer' || (mode === 'auto' && agent.status === 'running') ? agent.steer : agent.followup
    if (typeof deliver !== 'function') throw runnerError('目标代理实例不支持消息投递接口', 503, 'SERVICE_UNAVAILABLE')
    const startsNewTurn = agent.status !== 'running' && state.status !== 'running'
    const prev = { turnId: state.turnId, status: state.status, reply: state.reply, error: state.error, pendingQuestion: state.pendingQuestion, pendingHostTurnStart: state.pendingHostTurnStart, updatedAt: state.updatedAt }
    if (startsNewTurn) resetTurn(state, true)
    state.status = 'running'
    state.updatedAt = nowIso()
    try { await deliver.call(agent, createUserMessage(message)) }
    catch (err) {
      if (startsNewTurn && state.pendingHostTurnStart > prev.pendingHostTurnStart) Object.assign(state, prev)
      throw err
    }
    return { sessionId: id, turnId: state.turnId, status: state.status }
  }

  /**
   * 查询包含模型配置的完整会话状态
   * @param {string} sessionId 会话标识。
   * @returns {Promise<object | null>} 完整会话状态或 null。
   */
  async getSessionState(sessionId) {
    const id = trimId(sessionId)
    if (!id) return null
    const snapshot = this.getSnapshot(id)
    if (snapshot) return { ...snapshot, model: await getSessionModel(this.#ctx, id) }
    const history = await readSessionHistory(this.#ctx, id)
    if (!history) return null
    const status = this.#ctx?.get?.('agents')?.get?.(id)?.status === 'running' ? 'running' : 'idle'
    const updatedAt = typeof history.header?.updatedAt === 'string' && history.header.updatedAt ? history.header.updatedAt : nowIso()
    return { sessionId: id, turnId: 0, status, reply: history.lastReply, error: null, pendingQuestion: null, ownerAdapter: null, model: await getSessionModel(this.#ctx, id), updatedAt }
  }

  /**
   * 等待目标回合达到终态、进入提问阻塞或超过等待上限
   * @param {string} sessionId 会话标识。
   * @param {{ turnId?: number, timeoutMs?: number }} [options] 长轮询条件。
   * @returns {Promise<object | null>} 就绪或超时后的会话状态。
   */
  async waitForTurn(sessionId, { turnId, timeoutMs = 0 } = {}) {
    const id = trimId(sessionId)
    if (!id) return null
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_WAIT_MS) : 0
    if (ms === 0) return this.getSessionState(id)
    const epoch = this.#epoch
    const targetTurnId = Number.isInteger(turnId) ? turnId : undefined
    let snap = this.getSnapshot(id)
    if (!snap) {
      snap = await this.getSessionState(id)
      if (!snap || this.#epoch !== epoch) return snap
    }
    if (isReady(snap, targetTurnId)) return this.getSessionState(id)
    await new Promise((resolve) => {
      let settled = false
      let timer = null
      const waiter = {
        turnId: targetTurnId,
        resolve: () => {
          if (settled) return
          settled = true
          if (timer !== null) clearTimeout(timer)
          const set = this.#waiters.get(id)
          if (set) {
            set.delete(waiter)
            if (set.size === 0) this.#waiters.delete(id)
          }
          resolve()
        },
      }
      timer = setTimeout(() => waiter.resolve(), ms)
      const set = this.#waiters.get(id) ?? new Set()
      if (!this.#waiters.has(id)) this.#waiters.set(id, set)
      set.add(waiter)
    })
    return this.getSessionState(id)
  }

  /** 将受管会话标记为等待提问状态并唤醒等待器。 */
  setWaitingQuestion(sessionId, pendingQuestion) {
    const id = trimId(sessionId)
    if (!id) return
    const state = this.#ensureState(id)
    state.status = 'waiting_question'
    state.pendingQuestion = cloneQuestion(pendingQuestion)
    state.updatedAt = nowIso()
    this.#notifyWaiters(id)
  }
  /** 清除挂起提问并在仍处于等待状态时恢复会话状态。 */
  clearWaitingQuestion(sessionId, nextStatus = 'running') {
    const id = trimId(sessionId)
    const state = id ? this.#states.get(id) : undefined
    if (!state) return
    state.pendingQuestion = null
    if (state.status === 'waiting_question') state.status = nextStatus
    state.updatedAt = nowIso()
    this.#notifyWaiters(id)
  }
  /** 获取指定会话当前记录的归属适配器标识。 */
  getOwnerAdapter(sessionId) {
    const id = trimId(sessionId)
    return id ? (this.#states.get(id)?.ownerAdapter ?? null) : null
  }
  /** 更新指定会话的归属适配器标识。 */
  setOwnerAdapter(sessionId, ownerAdapter) {
    const id = trimId(sessionId)
    if (!id || (ownerAdapter === null && !this.#states.has(id))) return
    const state = this.#ensureState(id)
    state.ownerAdapter = ownerAdapter
    state.updatedAt = nowIso()
  }
}
/** 创建会话运行器实例。 */
export function createSessionRunner(ctx, options) {
  return new SessionRunner(ctx, options)
}

/**
 * Telegram 遥控适配器主控模块，负责长轮询、状态消息、流式输出、定时推送与生命周期管理
 */
import { isTelegramActive } from '../../core/config.js'
import { createTelegramApi, scrubBotToken } from './api.js'
import { createQuestionCards } from './cards.js'
import { BOT_COMMANDS, createCommandHandler } from './commands.js'
import { createReplyOutbox, safeCut } from './outbox.js'
import { createStateStore } from './state.js'

/** 限流响应缺少重试时长时的默认等待秒数。 */
export const RATE_LIMIT_FALLBACK_SEC = 5

/** 限流到期后附加的安全缓冲毫秒数。 */
export const RATE_LIMIT_MARGIN_MS = 2000

/** 状态消息基础轮询刷新间隔毫秒数。 */
export const STATUS_TICK_MS = 1000

/** 状态消息编辑节流间隔上限毫秒数。 */
export const MAX_EDIT_MS = 5000

const STATUS_PREFIX = '🫍 '
const MIN_BACKOFF_MS = 1000
const MAX_BACKOFF_MS = 30_000
const INTEGER_ID_PATTERN = /^-?\d+$/
const isNotModified = (err) => /message is not modified/i.test(String(err?.description || err?.message || ''))
const editInterval = (startedAt) => Math.min(STATUS_TICK_MS * (Math.floor(Math.max(0, Date.now() - startedAt) / 60_000) + 1), MAX_EDIT_MS)
const clearTimer = (view) => view?.timer && (clearTimeout(view.timer), (view.timer = null))

function sanitizeError(err, token = '') {
  const cleaned = scrubBotToken(err instanceof Error ? err.message : String(err ?? '未知错误'), token)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return !cleaned ? '未知错误' : (cleaned.length <= 160 ? cleaned : `${safeCut(cleaned, 159)}…`)
}

function extractScheduleTitle(text) {
  const line = String(text ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean)
  return !line ? '定时任务' : (line.length <= 40 ? line : `${safeCut(line, 39)}…`)
}

/**
 * 创建 Telegram 遥控适配器实例
 * @param {object} options 适配器装配选项（core、getConfig、statePath、logger 与 apiFactory）。
 * @returns {object} Telegram 适配器生命周期与事件接口。
 */
export function createTelegramAdapter({ core, getConfig, statePath, logger, apiFactory } = {}) {
  let api = null, state = null, cards = null, commands = null, runnerUnsub = null, pollAbort = null, pollPromise = null, disposeFn = null, running = false, stopped = true, loopGen = 0, botUsername = null, lastError = null

  const rateLimitUntil = new Map()
  const sleepCancels = new Set()
  const turnTrackers = new Map()
  const configOf = () => (typeof getConfig === 'function' ? getConfig() : getConfig)
  const warnErr = (prefix, err, token) => logger?.warn?.(`${prefix}：${sanitizeError(err, token)}`)

  const noteRateLimit = (chatId, sec) => {
    const waitSec = Number.isFinite(sec) && sec > 0 ? sec : RATE_LIMIT_FALLBACK_SEC
    const until = Date.now() + waitSec * 1000 + RATE_LIMIT_MARGIN_MS
    const key = String(chatId)
    if (until > (rateLimitUntil.get(key) ?? 0)) rateLimitUntil.set(key, until)
  }

  const waitLeft = (chatId) => {
    const key = String(chatId)
    const left = (rateLimitUntil.get(key) ?? 0) - Date.now()
    if (left > 0) return left
    rateLimitUntil.delete(key)
    return 0
  }

  const sleep = (ms) => (ms <= 0 || stopped ? Promise.resolve() : new Promise((resolve) => {
    let timer = null
    const finish = () => {
      if (timer) clearTimeout(timer)
      timer = null
      sleepCancels.delete(finish)
      resolve()
    }
    sleepCancels.add(finish)
    timer = setTimeout(finish, ms)
  }))

  const ensureTracker = (sessionId) => {
    let tracker = turnTrackers.get(sessionId)
    if (!tracker) {
      tracker = { sessionId, startedAt: Date.now(), phase: '思考中…', toolNames: [], isSchedule: false, scheduleTitle: '定时任务', scheduleChats: new Set(), attemptTools: new Set(), outboxes: new Map(), closingPromises: [], statusViews: new Map() }
      turnTrackers.set(sessionId, tracker)
    }
    return tracker
  }

  const disposeTracker = (tracker) => {
    for (const view of tracker.statusViews.values()) clearTimer(view)
    for (const outbox of tracker.outboxes.values()) outbox.dispose()
  }

  const sendFreshStatus = async (view, chatId, text) => {
    try {
      const sent = await api.sendMessage(chatId, text)
      view.messageId = sent?.message_id ?? null
      view.lastText = text
      view.lastEditAt = Date.now()
    } catch (error) {
      if (error?.code === 429) noteRateLimit(chatId, error.retryAfter)
    }
  }

  const flushStatusView = async (tracker, chatId, force = false) => {
    const view = tracker.statusViews.get(chatId)
    if (!view || !api || stopped) return
    const text = `${STATUS_PREFIX}${view.finalText ?? tracker.phase}`
    if (!force && text === view.lastText) return

    const editWait = view.lastEditAt > 0 ? Math.max(0, editInterval(tracker.startedAt) - (Date.now() - view.lastEditAt)) : 0
    const waitMs = Math.max(waitLeft(chatId), editWait)
    if (!force && waitMs > 0) {
      if (!view.timer) {
        view.timer = setTimeout(() => {
          clearTimer(view)
          void flushStatusView(tracker, chatId)
        }, waitMs)
      }
      return
    }
    clearTimer(view)
    if (view.messageId === null) return sendFreshStatus(view, chatId, text)
    try {
      await api.editMessageText(chatId, view.messageId, text)
      view.lastText = text
      view.lastEditAt = Date.now()
    } catch (error) {
      if (isNotModified(error)) return ((view.lastText = text), (view.lastEditAt = Date.now()))
      if (error?.code === 429) return noteRateLimit(chatId, error.retryAfter)
      const oldId = view.messageId
      view.messageId = null
      view.lastText = ''
      if (oldId !== null) {
        await api.deleteMessage(chatId, oldId).catch((e) => e?.code !== 400 && warnErr(`清理旧状态消息失败（${chatId}）`, e, api?.token))
      }
      await sendFreshStatus(view, chatId, text)
    }
  }

  const updateBoundStatus = (sessionId, phase, { initIfMissing = false } = {}) => {
    const tracker = ensureTracker(sessionId)
    if (tracker.isSchedule) return
    tracker.phase = phase
    for (const chatId of state?.findChatsBySession?.(sessionId) ?? []) {
      let view = tracker.statusViews.get(chatId)
      if (!view) {
        if (!initIfMissing) continue
        view = { messageId: null, lastText: '', lastEditAt: 0, timer: null, finalText: null, pending: Promise.resolve() }
        tracker.statusViews.set(chatId, view)
      }
      if (view.finalText !== null && phase !== '等待回答') view.finalText = null
      view.pending = view.pending.then(() => flushStatusView(tracker, chatId))
    }
  }

  const ensureOutbox = (tracker, chatId) => {
    let outbox = tracker.outboxes.get(chatId)
    if (!outbox && api) {
      outbox = createReplyOutbox({
        api, chatId, maxMessageLength: configOf()?.telegram?.maxMessageLength ?? 4096, noteRateLimit, waitLeft, logger,
      })
      tracker.outboxes.set(chatId, outbox)
    }
    return outbox
  }

  const closeActiveOutboxes = (tracker, abandoned) => {
    if (tracker.outboxes.size === 0) return
    const items = [...tracker.outboxes.values()]
    tracker.outboxes.clear()
    for (const outbox of items) tracker.closingPromises.push(outbox.closeReply({ abandoned }).catch(() => {}))
  }

  const finishTurn = async (sessionId, isError) => {
    const tracker = turnTrackers.get(sessionId)
    if (!tracker) return
    turnTrackers.delete(sessionId)
    const sec = Math.max(1, Math.round((Date.now() - tracker.startedAt) / 1000))
    const endText = isError ? `执行出错（用时 ${sec} 秒）` : `已完成（用时 ${sec} 秒）`
    const statusTasks = [...tracker.statusViews.entries()].map(([chatId, view]) => {
      clearTimer(view)
      view.finalText = endText
      view.pending = view.pending.then(() => flushStatusView(tracker, chatId, true))
      return view.pending
    })
    closeActiveOutboxes(tracker, isError)
    await Promise.allSettled([...statusTasks, ...tracker.closingPromises])
    if (!tracker.isSchedule || tracker.scheduleChats.size === 0 || !api || stopped) return
    const markup = { inline_keyboard: [[{ text: '切换到该会话', callback_data: `sw:${sessionId}` }]] }
    for (const chatId of tracker.scheduleChats) {
      await api.sendMessage(chatId, `⏰ 定时任务已结束：${tracker.scheduleTitle}`, { reply_markup: markup })
        .catch((err) => warnErr(`发送定时任务页脚失败（${chatId}）`, err, api?.token))
    }
  }

  const handleRunnerEvent = (event) => {
    if (!event || typeof event !== 'object' || !event.sessionId || stopped) return
    const { sessionId, type } = event
    const attemptKey = event.attemptId ?? 'default'
    if (type === 'turn-start') {
      const old = turnTrackers.get(sessionId)
      if (old) disposeTracker(old)
      turnTrackers.delete(sessionId)
      ensureTracker(sessionId)
    } else if (type === 'schedule-triggered') {
      const tracker = ensureTracker(sessionId)
      tracker.isSchedule = true
      tracker.scheduleTitle = extractScheduleTitle(event.text)
      for (const view of tracker.statusViews.values()) clearTimer(view)
      tracker.statusViews.clear()
      const boundSet = new Set(state?.findChatsBySession?.(sessionId) ?? [])
      for (const rawId of configOf()?.telegram?.allowedUserIds ?? []) {
        const id = String(rawId)
        if (!INTEGER_ID_PATTERN.test(id) || boundSet.has(id)) continue
        tracker.scheduleChats.add(id)
        ensureOutbox(tracker, id)
      }
    } else if (type === 'step-start' || type === 'reasoning-delta') {
      updateBoundStatus(sessionId, '思考中…', { initIfMissing: type === 'step-start' })
    } else if (type === 'tool-call') {
      const tracker = ensureTracker(sessionId)
      const name = typeof event.name === 'string' && event.name.trim() !== '' ? event.name.trim() : 'tool'
      if (!tracker.toolNames.includes(name)) tracker.toolNames.push(name)
      updateBoundStatus(sessionId, `调用工具：${tracker.toolNames.slice(-3).join(', ')}${tracker.toolNames.length > 3 ? ' 等…' : '…'}`)
    } else if (type === 'tool-result') {
      updateBoundStatus(sessionId, '工具返回，继续思考…')
    } else if (type === 'attempt-tool-call') {
      ensureTracker(sessionId).attemptTools.add(attemptKey)
    } else if (type === 'text-delta') {
      const tracker = ensureTracker(sessionId)
      updateBoundStatus(sessionId, '回复中…')
      if (!event.hasToolCall && typeof event.delta === 'string' && event.delta !== '') {
        for (const chatId of new Set([...(state?.findChatsBySession?.(sessionId) ?? []), ...tracker.scheduleChats])) {
          ensureOutbox(tracker, chatId)?.pushDelta(event.delta)
        }
      }
    } else if (type === 'assistant-attempt-end') {
      const tracker = turnTrackers.get(sessionId)
      if (!tracker) return
      const hasTool = Boolean(event.hasToolCall || tracker.attemptTools.has(attemptKey))
      tracker.attemptTools.delete(attemptKey)
      if (!hasTool) closeActiveOutboxes(tracker, event.outcome?.kind === 'abandoned')
    } else if (type === 'turn-end' || type === 'turn-error') {
      void finishTurn(sessionId, type === 'turn-error' || event.status === 'error')
    }
  }

  const cleanupChatTrackers = (chatId) => {
    const key = String(chatId)
    for (const tracker of turnTrackers.values()) {
      clearTimer(tracker.statusViews.get(key))
      tracker.statusViews.delete(key)
      tracker.outboxes.get(key)?.dispose?.()
      tracker.outboxes.delete(key)
    }
  }

  const runPollLoop = async (gen, token) => {
    let backoffMs = MIN_BACKOFF_MS
    try {
      const me = await api.getMe()
      if (stopped || gen !== loopGen) return
      botUsername = typeof me?.username === 'string' ? me.username : null
      logger?.info?.(`Telegram 适配器已连接${botUsername ? ` (@${botUsername})` : ''}`)
      await api.setMyCommands(BOT_COMMANDS).catch((err) => {
        if (err?.code === 401 || err?.code === 409) throw err
        warnErr('注册 Telegram 命令菜单失败', err, token)
      })
      while (!stopped && gen === loopGen) {
        try {
          pollAbort = new AbortController()
          const updates = await api.getUpdates({ offset: state.getOffset(), timeoutSec: configOf()?.telegram?.pollTimeoutSec ?? 30, signal: pollAbort.signal })
          pollAbort = null
          if (stopped || gen !== loopGen) break
          backoffMs = MIN_BACKOFF_MS
          for (const update of Array.isArray(updates) ? updates : []) {
            if (stopped || gen !== loopGen) break
            if (update?.message) await commands.handleMessage(update.message).catch((e) => warnErr('处理消息异常', e, token))
            else if (update?.callback_query) await commands.handleCallbackQuery(update.callback_query).catch((e) => warnErr('处理回调异常', e, token))
            const updateId = Number(update?.update_id)
            if (Number.isSafeInteger(updateId) && updateId + 1 > state.getOffset()) state.setOffset(updateId + 1)
          }
          lastError = null
        } catch (error) {
          pollAbort = null
          if (stopped || gen !== loopGen || api?.closed || error?.name === 'AbortError') break
          lastError = sanitizeError(error, token)
          if (error?.code === 401 || error?.code === 409) {
            logger?.error?.(`Telegram 轮询已停止（HTTP ${error.code}）：${lastError}`)
            break
          }
          const waitMs = error?.code === 429
            ? (Number.isFinite(error.retryAfter) && error.retryAfter > 0 ? error.retryAfter : RATE_LIMIT_FALLBACK_SEC) * 1000
            : backoffMs
          logger?.warn?.(`Telegram 轮询异常，${waitMs} ms 后重试：${lastError}`)
          await sleep(waitMs)
          backoffMs = error?.code === 429 ? backoffMs : Math.min(backoffMs * 2, MAX_BACKOFF_MS)
        }
      }
    } catch (error) {
      if (!stopped && gen === loopGen && !api?.closed && error?.name !== 'AbortError') {
        lastError = sanitizeError(error, token)
        logger?.error?.(`Telegram 初始化失败并停止轮询：${lastError}`)
      }
    } finally {
      if (gen === loopGen) running = false
    }
  }

  const stopRuntime = () => {
    loopGen += 1
    stopped = true
    running = false
    try { pollAbort?.abort() } catch {}
    pollAbort = null
    for (const cancel of [...sleepCancels]) cancel()
    sleepCancels.clear()
    try { runnerUnsub?.() } catch {}
    runnerUnsub = null
    for (const tracker of turnTrackers.values()) disposeTracker(tracker)
    turnTrackers.clear()
    rateLimitUntil.clear()
    cards?.dispose?.()
    commands?.dispose?.()
    try { api?.close?.() } catch {}
    api = null
    cards = null
    commands = null
    state = null
    botUsername = null
  }

  const dispose = () => {
    if (!disposeFn) return
    disposeFn = null
    stopRuntime()
    logger?.info?.('Telegram 适配器已停止')
  }

  const start = () => {
    if (disposeFn) return disposeFn
    disposeFn = () => dispose()
    const cfg = configOf()
    if (!isTelegramActive(cfg)) {
      running = false
      stopped = true
      logger?.info?.('Telegram 适配器未启用或配置不完整，已保持关闭状态')
      return disposeFn
    }
    const token = cfg.telegram.token
    const apiOpts = { token, proxy: cfg.telegram.proxy ?? '', proxyMode: cfg.telegram.proxyMode ?? 'system', logger }
    api = typeof apiFactory === 'function' ? apiFactory(apiOpts) : createTelegramApi(apiOpts)
    state = createStateStore(statePath, { logger })
    cards = createQuestionCards({
      core, state, getApi: () => api, getConfig: configOf,
      onStatusChange: (chatId, status) => status === 'waiting_question' && state?.getBinding?.(chatId)?.sessionId && updateBoundStatus(state.getBinding(chatId).sessionId, '等待回答', { initIfMissing: true }),
      dropBinding: async (chatId) => commands?.dropBinding?.(chatId), logger,
    })
    commands = createCommandHandler({ core, state, cards, getApi: () => api, getConfig: configOf, onDropBinding: (chatId) => cleanupChatTrackers(chatId), logger })
    stopped = false
    running = true
    lastError = null
    runnerUnsub = core?.runner?.subscribe?.(handleRunnerEvent) ?? null
    pollPromise = runPollLoop(++loopGen, token)
    return disposeFn
  }

  const restart = async () => {
    const prevPoll = pollPromise
    disposeFn = null
    stopRuntime()
    if (prevPoll) await Promise.allSettled([prevPoll])
    pollPromise = null
    return start()
  }

  const getStatus = () => {
    const cfg = configOf()
    return {
      enabled: Boolean(cfg?.telegram?.enabled), active: isTelegramActive(cfg), running,
      hasToken: Boolean(cfg?.telegram?.token),
      allowedUserCount: Array.isArray(cfg?.telegram?.allowedUserIds) ? cfg.telegram.allowedUserIds.length : 0,
      botUsername, lastError,
    }
  }

  return {
    start, restart, dispose, getStatus,
    handleQuestion: (entry) => cards?.handleQuestion?.(entry),
    handleQuestionClosed: (info) => cards?.onClosed?.(info),
  }
}

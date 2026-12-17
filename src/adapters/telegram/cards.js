/**
 * Telegram 提问交互卡片、多题流转与多端状态同步模块
 */
import { safeCut } from './outbox.js'

/** 单张提问卡片正文最大字符数。 */
export const CARD_TEXT_LIMIT = 3800

/** 选项按钮文本最大字符数。 */
export const OPTION_LABEL_LIMIT = 64

const EMPTY_MARKUP = Object.freeze({ inline_keyboard: [] })
const isNotModified = (err) => /message is not modified/i.test(String(err?.description || err?.message || ''))

function truncateText(text, maxLen) {
  const str = typeof text === 'string' ? text : String(text ?? '')
  if (str.length <= maxLen) return str
  return maxLen <= 1 ? str.slice(0, Math.max(0, maxLen)) : `${safeCut(str, maxLen - 1)}…`
}

function sanitizeError(err) {
  const cleaned = String(err instanceof Error ? err.message : (err ?? '未知错误'))
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return '未知错误'
  return cleaned.length <= 160 ? cleaned : `${safeCut(cleaned, 159)}…`
}

function getQuestionList(entry) {
  if (Array.isArray(entry?.normalized?.questions) && entry.normalized.questions.length > 0) {
    return entry.normalized.questions
  }
  const raw = entry?.request?.questions
  if (!Array.isArray(raw)) return []
  return raw.map((q, idx) => ({
    id: typeof q?.id === 'string' && q.id !== '' ? q.id : `q-${idx + 1}`,
    prompt: q?.question ?? q?.prompt ?? '',
    header: q?.header,
    detail: q?.detail,
    options: Array.isArray(q?.options) ? q.options.map((o) => (typeof o === 'string' ? o : (o?.label ?? ''))).filter(Boolean) : [],
    multiSelect: Boolean(q?.multiSelect),
  }))
}

function getOptionDetails(entry, qIdx, question) {
  const rawOpts = entry?.request?.questions?.[qIdx]?.options
  if (Array.isArray(rawOpts) && rawOpts.length > 0) {
    return rawOpts
      .map((opt) => (typeof opt === 'string' ? { label: opt, description: '' } : { label: String(opt?.label ?? ''), description: String(opt?.description ?? '') }))
      .filter((item) => item.label !== '')
  }
  return (Array.isArray(question?.options) ? question.options : [])
    .map((label) => ({ label: String(label), description: '' }))
    .filter((item) => item.label !== '')
}

/**
 * 创建 Telegram 提问卡片控制器
 * @param {object} options 控制器依赖项（core、state、getApi、getConfig、onStatusChange、dropBinding 与 logger）。
 * @returns {object} 提问卡片控制接口。
 */
export function createQuestionCards({ core, state, getApi, getConfig, onStatusChange, dropBinding, logger } = {}) {
  const pendingBySession = new Map()
  const apiOf = () => (typeof getApi === 'function' ? getApi() : getApi)
  const configOf = () => (typeof getConfig === 'function' ? getConfig() : getConfig)

  const buildCardPayload = (record, chatId) => {
    const questions = getQuestionList(record.entry)
    const qIdx = record.currentIdx
    const q = questions[qIdx] ?? { id: `q-${qIdx + 1}`, prompt: '', options: [], multiSelect: false }
    const options = getOptionDetails(record.entry, qIdx, q)
    const binding = state?.getBinding?.(chatId)
    const view = record.views.get(chatId)

    const lines = []
    if (binding?.title) lines.push(`会话：${binding.title}`)
    lines.push(`第 ${qIdx + 1} / ${questions.length} 题`)
    if (q.header) lines.push(q.header)
    if (q.prompt) lines.push(q.prompt)
    if (q.detail) lines.push(q.detail)
    const described = options.filter((opt) => opt.description)
    if (described.length > 0) {
      lines.push('')
      for (const opt of described) lines.push(`- ${opt.label}：${opt.description}`)
    }
    if (view?.custom) lines.push('', '请直接发送文本作为该题的回答。')

    const selectedSet = record.drafts.get(qIdx) ?? new Set()
    const rows = options.map((opt, optIdx) => {
      const prefix = q.multiSelect ? (selectedSet.has(opt.label) ? '☑ ' : '☐ ') : ''
      return [{ text: `${prefix}${truncateText(opt.label, OPTION_LABEL_LIMIT - prefix.length)}`, callback_data: `qa:t:${qIdx}:${optIdx}` }]
    })
    if (q.multiSelect) rows.push([{ text: '确认', callback_data: `qa:k:${qIdx}` }])
    rows.push([{ text: '其他…', callback_data: `qa:o:${qIdx}` }, { text: '暂不处理', callback_data: `qa:x:${qIdx}` }])
    return { text: truncateText(lines.join('\n'), CARD_TEXT_LIMIT), replyMarkup: { inline_keyboard: rows } }
  }

  const upsertView = async (record, chatId, { forceSend = false } = {}) => {
    const api = apiOf()
    if (!api) return
    const existing = record.views.get(chatId)
    const { text, replyMarkup } = buildCardPayload(record, chatId)
    if (!forceSend && existing?.messageId) {
      try {
        await api.editMessageText(chatId, existing.messageId, text, { reply_markup: replyMarkup })
        existing.lastText = text
        return
      } catch (error) {
        if (isNotModified(error)) {
          existing.lastText = text
          return
        }
      }
    }
    try {
      const sent = await api.sendMessage(chatId, text, { reply_markup: replyMarkup })
      if (sent?.message_id !== undefined) {
        record.views.set(chatId, { messageId: sent.message_id, custom: Boolean(existing?.custom), lastText: text })
      }
    } catch (error) {
      logger?.warn?.(`发送提问卡片失败（${chatId}）：${sanitizeError(error)}`)
    }
  }

  const syncAllViews = (record) => Promise.all([...record.views.keys()].map((chatId) => upsertView(record, chatId)))

  const onClosed = async ({ sessionId, questionId, reason } = {}) => {
    const record = pendingBySession.get(sessionId)
    if (!record) return
    if (questionId && record.entry?.questionId && record.entry.questionId !== questionId) return
    pendingBySession.delete(sessionId)

    const api = apiOf()
    const suffix = reason === 'answered' ? '✅ 已回答' : '❔ 问题已取消'
    if (api) {
      for (const [chatId, view] of record.views.entries()) {
        if (!view?.messageId) continue
        const base = truncateText(view.lastText || '提问已结束', CARD_TEXT_LIMIT - suffix.length - 4)
        await api.editMessageText(chatId, view.messageId, `${base}\n\n${suffix}`, { reply_markup: EMPTY_MARKUP }).catch((err) => {
          if (!isNotModified(err)) logger?.warn?.(`更新已结束卡片失败（${chatId}）：${sanitizeError(err)}`)
        })
      }
      for (const notice of record.notices) {
        if (!notice?.messageId) continue
        await api.editMessageText(notice.chatId, notice.messageId, '该待回答提问已处理。', { reply_markup: EMPTY_MARKUP }).catch(() => {})
      }
    }
    record.views.clear()
    record.notices.length = 0
    record.drafts.clear()
  }

  const submitAndFinish = async (record) => {
    const { sessionId, questionId, submit } = record.entry ?? {}
    try {
      if (typeof submit === 'function') await submit(record.answers)
      if (pendingBySession.get(sessionId) === record) await onClosed({ sessionId, questionId, reason: 'answered' })
    } catch (error) {
      const msg = `提交提问回答失败：${sanitizeError(error)}`
      logger?.warn?.(msg)
      const api = apiOf()
      if (api) {
        for (const chatId of record.views.keys()) await api.sendMessage(chatId, msg).catch(() => {})
      }
    }
  }

  const advanceOrSubmit = async (record) => {
    const questions = getQuestionList(record.entry)
    if (record.currentIdx + 1 < questions.length) {
      record.currentIdx += 1
      for (const view of record.views.values()) view.custom = false
      await syncAllViews(record)
      return
    }
    await submitAndFinish(record)
  }

  const handleQuestion = async (entry) => {
    if (!entry?.sessionId) return
    const sessionId = entry.sessionId
    if (pendingBySession.has(sessionId)) await onClosed({ sessionId, reason: 'replaced' })
    const record = { entry, currentIdx: 0, drafts: new Map(), answers: {}, views: new Map(), notices: [] }
    pendingBySession.set(sessionId, record)

    const questions = getQuestionList(entry)
    if (questions.length === 0) return submitAndFinish(record)

    const boundChats = (state?.findChatsBySession?.(sessionId) ?? []).map(String)
    const boundSet = new Set(boundChats)
    for (const chatId of boundChats) {
      record.views.set(chatId, { messageId: null, custom: false, lastText: '' })
      await upsertView(record, chatId, { forceSend: true })
      onStatusChange?.(chatId, 'waiting_question')
    }

    const api = apiOf()
    const allowed = configOf()?.telegram?.allowedUserIds ?? []
    if (!api || !Array.isArray(allowed)) return
    for (const rawId of allowed) {
      const userChatId = String(rawId)
      if (!userChatId || boundSet.has(userChatId)) continue
      try {
        const sent = await api.sendMessage(
          userChatId,
          '当前有会话等待回答，点击下方按钮可切换并处理。',
          { reply_markup: { inline_keyboard: [[{ text: '切换到该会话', callback_data: `sw:${sessionId}` }]] } },
        )
        if (sent?.message_id !== undefined) record.notices.push({ chatId: userChatId, messageId: sent.message_id })
      } catch (error) {
        logger?.warn?.(`发送待回答提醒失败（${userChatId}）：${sanitizeError(error)}`)
      }
    }
  }

  const renderPendingForChat = async (chatId, sessionId) => {
    const key = String(chatId)
    const record = pendingBySession.get(sessionId)
    if (record) {
      if (!record.views.has(key)) record.views.set(key, { messageId: null, custom: false, lastText: '' })
      await upsertView(record, key)
      onStatusChange?.(key, 'waiting_question')
      return true
    }
    const fallbackPending = core?.questions?.getPendingQuestion?.(sessionId)
    if (!fallbackPending) return false
    const prompt = fallbackPending.questions?.[0]?.prompt
    const summary = prompt ? `\n${truncateText(prompt, 300)}` : ''
    await apiOf()?.sendMessage?.(key, `当前会话有挂起的提问等待处理。${summary}`).catch(() => {})
    onStatusChange?.(key, 'waiting_question')
    return true
  }

  const findRecordForCallback = (chatId, messageId) => {
    const boundId = state?.getBinding?.(chatId)?.sessionId
    if (boundId && pendingBySession.has(boundId)) return pendingBySession.get(boundId)
    if (messageId === undefined) return null
    for (const record of pendingBySession.values()) {
      if (record.views.get(chatId)?.messageId === messageId) return record
    }
    return null
  }

  const handleCallback = async (query, data) => {
    const api = apiOf()
    const chatId = String(query?.message?.chat?.id ?? query?.from?.id ?? '')
    const record = findRecordForCallback(chatId, query?.message?.message_id)
    if (!record) return api?.answerCallbackQuery?.(query.id, '当前提问已失效或已处理')

    const [, action, rawQIdx, rawOptIdx] = String(data).split(':')
    const qIdx = Number(rawQIdx)
    if (!Number.isInteger(qIdx) || qIdx !== record.currentIdx) {
      await api?.answerCallbackQuery?.(query.id, '该题目已过期')
      await upsertView(record, chatId)
      return
    }

    const q = getQuestionList(record.entry)[qIdx]
    const qId = q?.id || `q-${qIdx + 1}`
    const options = getOptionDetails(record.entry, qIdx, q)

    if (action === 't') {
      const opt = options[Number(rawOptIdx)]
      if (!opt) return api?.answerCallbackQuery?.(query.id, '选项无效')
      if (!q.multiSelect) {
        record.answers[qId] = { selected: [opt.label] }
        await api?.answerCallbackQuery?.(query.id, `已选择：${truncateText(opt.label, 32)}`)
        await advanceOrSubmit(record)
        return
      }
      const set = record.drafts.get(qIdx) ?? new Set()
      if (set.has(opt.label)) set.delete(opt.label)
      else set.add(opt.label)
      record.drafts.set(qIdx, set)
      await syncAllViews(record)
      await api?.answerCallbackQuery?.(query.id)
      return
    }

    if (action === 'k') {
      const set = record.drafts.get(qIdx)
      if (!set || set.size === 0) return api?.answerCallbackQuery?.(query.id, '至少需要选择一项')
      record.answers[qId] = { selected: [...set] }
      await api?.answerCallbackQuery?.(query.id, '已确认选择')
      await advanceOrSubmit(record)
      return
    }

    if (action === 'o') {
      const existing = record.views.get(chatId) ?? { messageId: query?.message?.message_id ?? null, custom: false, lastText: '' }
      existing.custom = true
      record.views.set(chatId, existing)
      await api?.answerCallbackQuery?.(query.id)
      await api?.sendMessage?.(chatId, '请直接发送文本作为该题的回答。')
      return
    }

    if (action === 'x') {
      const targetMsgId = query?.message?.message_id ?? record.views.get(chatId)?.messageId
      record.views.delete(chatId)
      if (api && targetMsgId) {
        await api.editMessageText(chatId, targetMsgId, '已解除绑定，提问仍保持挂起。', { reply_markup: EMPTY_MARKUP }).catch(() => {})
      }
      await dropBinding?.(chatId)
      await api?.answerCallbackQuery?.(query.id, '已解除绑定')
      return
    }

    await api?.answerCallbackQuery?.(query.id)
  }

  const consumeText = async (chatId, text) => {
    const key = String(chatId)
    const sessionId = state?.getBinding?.(key)?.sessionId
    const record = sessionId ? pendingBySession.get(sessionId) : null
    if (!record) return false
    const q = getQuestionList(record.entry)[record.currentIdx]
    if (!q) return false
    const view = record.views.get(key)
    const options = getOptionDetails(record.entry, record.currentIdx, q)
    if (!view?.custom && options.length > 0) {
      await apiOf()?.sendMessage?.(key, '当前会话正在等待回答：请先点击上方选项，或点击「其他…」输入自定义回答。')
      return true
    }
    record.answers[q.id || `q-${record.currentIdx + 1}`] = { selected: [], custom: text }
    await advanceOrSubmit(record)
    return true
  }

  return { handleQuestion, renderPendingForChat, handleCallback, consumeText, onClosed, dispose: () => pendingBySession.clear() }
}

/**
 * Telegram 斜杠命令、内联分页回调、白名单鉴权与会话文本入口模块
 */
import { safeCut } from './outbox.js'

/** 注册至 Telegram Bot 的斜杠命令菜单定义。 */
export const BOT_COMMANDS = Object.freeze([
  { command: 'start', description: '开始使用并查看当前绑定状态' },
  { command: 'sessions', description: '浏览工作区并选择或切换会话' },
  { command: 'new', description: '在指定工作区新建会话' },
  { command: 'model', description: '查看或切换当前会话的模型' },
  { command: 'status', description: '查看当前会话的运行状态' },
  { command: 'unbind', description: '解除当前聊天的会话绑定' },
  { command: 'help', description: '查看全部可用命令说明' },
])

/** 列表分页大小。 */
export const PAGE_SIZE = 10

const DENY_THROTTLE_MS = 60_000
const MODEL_CACHE_TTL_MS = 60_000
const WORKSPACE_LABEL_LIMIT = 60
const SESSION_LABEL_LIMIT = 40
const MODEL_LABEL_LIMIT = 60
const COMMAND_PATTERN = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/
const isNotModified = (err) => /message is not modified/i.test(String(err?.description || err?.message || ''))

function truncateLabel(text, maxLen) {
  const str = typeof text === 'string' ? text : String(text ?? '')
  return str.length <= maxLen ? str : `${safeCut(str, maxLen - 1)}…`
}

function sanitizeError(err) {
  const cleaned = String(err instanceof Error ? err.message : (err ?? '未知错误'))
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return '未知错误'
  return cleaned.length <= 160 ? cleaned : `${safeCut(cleaned, 159)}…`
}

function paginate(items, rawPage = 0) {
  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE))
  const parsed = Number(rawPage)
  const page = Number.isInteger(parsed) && parsed >= 0 ? Math.min(parsed, totalPages - 1) : 0
  return { slice: items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), page, totalPages }
}

function buildNavRow(page, totalPages, prefix) {
  if (totalPages <= 1) return []
  const row = []
  if (page > 0) row.push({ text: '‹ 上一页', callback_data: `${prefix}:${page - 1}` })
  if (page + 1 < totalPages) row.push({ text: '下一页 ›', callback_data: `${prefix}:${page + 1}` })
  return row
}

function formatStatusLabel(status) {
  if (status === 'running') return '运行中'
  if (status === 'waiting_question') return '等待回答'
  if (status === 'error') return '执行异常'
  return '空闲'
}

/**
 * 创建 Telegram 命令与回调处理器
 * @param {object} options 处理器依赖项（core、state、cards、getApi、getConfig、onBindSession、onDropBinding 与 logger）。
 * @returns {object} 消息与回调处理接口。
 */
export function createCommandHandler({ core, state, cards, getApi, getConfig, onBindSession, onDropBinding, logger } = {}) {
  const deniedPromptAt = new Map()
  const modelMenus = new Map()
  const apiOf = () => (typeof getApi === 'function' ? getApi() : getApi)
  const configOf = () => (typeof getConfig === 'function' ? getConfig() : getConfig)

  const isAllowed = (from) => {
    const allowed = configOf()?.telegram?.allowedUserIds
    const userId = String(from?.id ?? '')
    return Array.isArray(allowed) && userId !== '' && allowed.includes(userId)
  }

  const respondOrEdit = async (chatId, messageId, text, replyMarkup) => {
    const api = apiOf()
    if (!api) return
    const extra = replyMarkup ? { reply_markup: replyMarkup } : {}
    if (messageId) {
      try {
        await api.editMessageText(chatId, messageId, text, extra)
        return
      } catch (error) { if (isNotModified(error)) return }
    }
    await api.sendMessage(chatId, text, extra)
  }

  const dropBinding = async (chatId) => {
    const key = String(chatId)
    const prev = state?.getBinding?.(key) ?? null
    state?.deleteBinding?.(key)
    await onDropBinding?.(key, prev)
    return Boolean(prev)
  }

  const resolveSessionMeta = async (sessionId, fallbackWsId = '') => {
    const meta = await core?.getSessionMetadata?.(sessionId).catch(() => null)
    const history = !meta?.title || !meta?.workspaceId ? await core?.readSessionHistory?.(sessionId).catch(() => null) : null
    const workspaceId = String(meta?.workspaceId || history?.header?.workspaceId || fallbackWsId || '')
    let workspaceTitle = ''
    if (workspaceId) {
      const ws = core?.getWorkspace?.(workspaceId) ?? core?.listWorkspaces?.()?.find((w) => w.id === workspaceId)
      if (ws) workspaceTitle = typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : (ws.path || '')
    }
    const rawTitle = meta?.title || history?.header?.title || sessionId
    return {
      title: typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : sessionId,
      workspaceId,
      workspaceTitle,
    }
  }

  const bindSession = async (chatId, sessionId, { workspaceId = '', messageId = null } = {}) => {
    const key = String(chatId)
    if (!(await core?.sessionExists?.(sessionId))) {
      await respondOrEdit(key, messageId, '目标会话不存在或已删除。')
      return null
    }
    const info = await resolveSessionMeta(sessionId, workspaceId)
    core?.runner?.setOwnerAdapter?.(sessionId, 'telegram')
    const binding = state.setBinding(key, { sessionId, ...info })
    await onBindSession?.(key, binding)
    const wsLine = binding.workspaceTitle ? `\n工作区：${binding.workspaceTitle}` : ''
    await respondOrEdit(key, messageId, `已绑定会话：${binding.title}${wsLine}\n直接发送消息即可与该会话对话。`)
    await cards?.renderPendingForChat?.(key, sessionId)
    return binding
  }

  const requireExistingBinding = async (chatKey) => {
    const binding = state?.getBinding?.(chatKey)
    if (!binding?.sessionId) {
      await apiOf()?.sendMessage?.(chatKey, '尚未绑定会话，请先发送 /sessions 选择工作区和会话。')
      return null
    }
    if (!(await core?.sessionExists?.(binding.sessionId))) {
      await dropBinding(chatKey)
      await apiOf()?.sendMessage?.(chatKey, '原绑定会话已不存在，已自动解除绑定，请发送 /sessions 重新选择。')
      return null
    }
    return binding
  }

  const renderWorkspacePage = async (chatId, page = 0, { mode = 'sessions', messageId = null } = {}) => {
    const workspaces = core.listWorkspaces()
    if (!Array.isArray(workspaces) || workspaces.length === 0) {
      await respondOrEdit(chatId, messageId, '当前没有可用的工作区。')
      return
    }
    const { slice, page: cur, totalPages } = paginate(workspaces, page)
    const rows = slice.map((ws) => [{
      text: truncateLabel(ws.title || ws.path || ws.id, WORKSPACE_LABEL_LIMIT),
      callback_data: mode === 'new' ? `nw:${ws.id}` : `w:${ws.id}:0`,
    }])
    const navRow = buildNavRow(cur, totalPages, mode === 'new' ? 'np' : 'p')
    if (navRow.length > 0) rows.push(navRow)
    const header = mode === 'new' ? '请选择要新建会话的工作区' : '请选择工作区'
    await respondOrEdit(chatId, messageId, `${header}（第 ${cur + 1} / ${totalPages} 页）`, { inline_keyboard: rows })
  }

  const renderWorkspaceSessions = async (chatId, workspaceId, page = 0, messageId = null) => {
    const sessions = await core.listWorkspaceSessions(workspaceId)
    if (!Array.isArray(sessions) || sessions.length === 0) {
      await respondOrEdit(chatId, messageId, '该工作区暂无历史会话，可发送 /new 创建新会话。', { inline_keyboard: [[{ text: '‹ 工作区', callback_data: 'p:0' }]] })
      return
    }
    const { slice, page: cur, totalPages } = paginate(sessions, page)
    const rows = slice.map((s) => [{ text: truncateLabel(s.title || s.id, SESSION_LABEL_LIMIT), callback_data: `s:${s.id}` }])
    const navRow = buildNavRow(cur, totalPages, `w:${workspaceId}`)
    if (navRow.length > 0) rows.push(navRow)
    rows.push([{ text: '‹ 工作区', callback_data: 'p:0' }])
    await respondOrEdit(chatId, messageId, `请选择会话（第 ${cur + 1} / ${totalPages} 页）`, { inline_keyboard: rows })
  }

  const renderModelPage = async (chatKey, sessionId, page = 0, { force = false, messageId = null } = {}) => {
    const cached = modelMenus.get(chatKey)
    let models = !force && cached && cached.expiresAt > Date.now() ? cached.models : null
    if (!models) {
      const catalog = await core.getModelCatalog()
      models = Array.isArray(catalog?.models) ? catalog.models : []
      modelMenus.set(chatKey, { models, expiresAt: Date.now() + MODEL_CACHE_TTL_MS })
    }
    if (models.length === 0) return respondOrEdit(chatKey, messageId, '当前没有可用的模型。')
    const current = await core?.getSessionModel?.(sessionId).catch(() => null)
    const { slice, page: cur, totalPages } = paginate(models, page)
    const offset = cur * PAGE_SIZE
    const rows = slice.map((item, idx) => {
      const isCur = current?.provider === item.provider && current?.model === item.model
      const prefix = isCur ? '✓ ' : ''
      const label = `${item.providerName || item.provider} / ${item.label || item.model}`
      return [{ text: `${prefix}${truncateLabel(label, MODEL_LABEL_LIMIT - prefix.length)}`, callback_data: `m:${offset + idx}` }]
    })
    const navRow = buildNavRow(cur, totalPages, 'mp')
    if (navRow.length > 0) rows.push(navRow)
    const curDesc = current ? `\n当前模型：${current.provider} / ${current.model}` : ''
    await respondOrEdit(chatKey, messageId, `请选择模型（第 ${cur + 1} / ${totalPages} 页）${curDesc}`, { inline_keyboard: rows })
  }

  const handleSlashCommand = async (chatKey, cmd) => {
    const api = apiOf()
    if (cmd === 'start') {
      const binding = state?.getBinding?.(chatKey)
      if (binding?.sessionId) {
        const wsLine = binding.workspaceTitle ? `\n工作区：${binding.workspaceTitle}` : ''
        await api?.sendMessage?.(chatKey, `已连接 DSH 远程桥接。\n当前绑定会话：${binding.title || binding.sessionId}${wsLine}\n发送 /sessions 可切换会话，发送 /help 查看全部命令。`)
      } else {
        await api?.sendMessage?.(chatKey, '已连接 DSH 远程桥接，当前尚未绑定会话。\n发送 /sessions 选择工作区和会话，或发送 /new 新建会话。')
      }
      return
    }
    if (cmd === 'sessions') return renderWorkspacePage(chatKey, 0, { mode: 'sessions' })
    if (cmd === 'new') return renderWorkspacePage(chatKey, 0, { mode: 'new' })
    if (cmd === 'model') {
      const binding = await requireExistingBinding(chatKey)
      if (binding) return renderModelPage(chatKey, binding.sessionId, 0, { force: true })
      return
    }
    if (cmd === 'status') {
      const binding = await requireExistingBinding(chatKey)
      if (!binding) return
      const snap = (await core?.runner?.getSessionState?.(binding.sessionId).catch(() => null)) ?? core?.runner?.getSnapshot?.(binding.sessionId)
      const model = snap?.model ?? (await core?.getSessionModel?.(binding.sessionId).catch(() => null))
      const lines = [
        `会话：${binding.title || binding.sessionId}`,
        ...(binding.workspaceTitle ? [`工作区：${binding.workspaceTitle}`] : []),
        `状态：${formatStatusLabel(snap?.status)}`,
        ...(model ? [`模型：${model.provider} / ${model.model}`] : []),
        ...(snap?.updatedAt ? [`更新时间：${snap.updatedAt}`] : []),
      ]
      await api?.sendMessage?.(chatKey, lines.join('\n'))
      return
    }
    if (cmd === 'unbind') {
      const dropped = await dropBinding(chatKey)
      await api?.sendMessage?.(chatKey, dropped ? '已解除当前聊天的会话绑定。' : '当前未绑定任何会话。')
      return
    }
    if (cmd === 'help') {
      const list = BOT_COMMANDS.map((item) => `/${item.command} - ${item.description}`).join('\n')
      await api?.sendMessage?.(chatKey, `可用命令：\n${list}`)
      return
    }
    await api?.sendMessage?.(chatKey, `暂不支持 /${cmd}，发送 /help 查看可用命令。`)
  }

  const handleMessage = async (message) => {
    if (!message || typeof message !== 'object') return
    const chatKey = String(message.chat?.id ?? message.from?.id ?? '')
    if (!chatKey) return
    const api = apiOf()

    if (!isAllowed(message.from)) {
      const now = Date.now()
      if (now - (deniedPromptAt.get(chatKey) ?? 0) >= DENY_THROTTLE_MS) {
        deniedPromptAt.set(chatKey, now)
        await api?.sendMessage?.(chatKey, '无权限：当前机器人仅对白名单用户开放。').catch(() => {})
      }
      return
    }

    const rawText = typeof message.text === 'string' ? message.text : ''
    const trimmed = rawText.trim()
    if (!trimmed) return

    const cmdMatch = COMMAND_PATTERN.exec(trimmed)
    if (cmdMatch) {
      try { await handleSlashCommand(chatKey, cmdMatch[1].toLowerCase()) }
      catch (error) {
        logger?.warn?.(`执行命令 /${cmdMatch[1]} 失败：${sanitizeError(error)}`)
        await api?.sendMessage?.(chatKey, `操作失败：${sanitizeError(error)}`).catch(() => {})
      }
      return
    }

    if (await cards?.consumeText?.(chatKey, rawText)) return
    const binding = await requireExistingBinding(chatKey)
    if (!binding) return

    const busyMode = typeof core?.getBusyEnterMode === 'function' ? core.getBusyEnterMode() : 'followup'
    try {
      await core.runner.sendMessage(binding.sessionId, { message: rawText, mode: busyMode, ownerAdapter: 'telegram' })
    } catch (error) {
      if (error?.code === 'WAITING_QUESTION') {
        await api?.sendMessage?.(chatKey, '当前会话存在待回答提问，请先完成提问卡片。').catch(() => {})
        await cards?.renderPendingForChat?.(chatKey, binding.sessionId)
        return
      }
      await api?.sendMessage?.(chatKey, `发送消息失败：${sanitizeError(error)}`).catch(() => {})
    }
  }

  const handleCallbackQuery = async (query) => {
    if (!query || typeof query !== 'object') return
    const api = apiOf()
    if (!isAllowed(query.from)) return api?.answerCallbackQuery?.(query.id, '无权限').catch(() => {})
    const data = typeof query.data === 'string' ? query.data : ''
    if (data.startsWith('qa:')) return cards?.handleCallback?.(query, data)

    const chatKey = String(query.message?.chat?.id ?? query.from?.id ?? '')
    const messageId = query.message?.message_id ?? null
    try {
      if (data === 'b' || data.startsWith('p:') || data === 'n' || data.startsWith('np:')) {
        const isNew = data === 'n' || data.startsWith('np:')
        const page = data === 'b' || data === 'n' ? 0 : Number(data.slice(isNew ? 3 : 2))
        await renderWorkspacePage(chatKey, page, { mode: isNew ? 'new' : 'sessions', messageId })
        await api?.answerCallbackQuery?.(query.id)
      } else if (data.startsWith('nw:')) {
        const workspaceId = data.slice(3)
        const created = await core.createOrReuseSession({ workspaceId })
        await bindSession(chatKey, created.sessionId, { workspaceId, messageId })
        await api?.answerCallbackQuery?.(query.id, created.reused ? '已复用空白会话' : '已新建会话')
      } else if (data.startsWith('w:')) {
        const rest = data.slice(2)
        const sep = rest.lastIndexOf(':')
        const hasPage = sep > 0 && /^\d+$/.test(rest.slice(sep + 1))
        await renderWorkspaceSessions(chatKey, hasPage ? rest.slice(0, sep) : rest, hasPage ? Number(rest.slice(sep + 1)) : 0, messageId)
        await api?.answerCallbackQuery?.(query.id)
      } else if (data.startsWith('s:') || data.startsWith('sw:')) {
        await bindSession(chatKey, data.slice(data.startsWith('sw:') ? 3 : 2), { messageId })
        await api?.answerCallbackQuery?.(query.id)
      } else if (data.startsWith('mp:') || data.startsWith('m:')) {
        const binding = state?.getBinding?.(chatKey)
        if (!binding?.sessionId) return api?.answerCallbackQuery?.(query.id, '请先绑定会话')
        if (data.startsWith('mp:')) {
          await renderModelPage(chatKey, binding.sessionId, Number(data.slice(3)), { messageId })
          await api?.answerCallbackQuery?.(query.id)
          return
        }
        const cached = modelMenus.get(chatKey)
        const item = cached && cached.expiresAt > Date.now() ? cached.models[Number(data.slice(2))] : null
        if (!item) {
          await api?.answerCallbackQuery?.(query.id, '模型菜单已过期')
          await respondOrEdit(chatKey, messageId, '模型菜单已过期，请重新发送 /model。')
          return
        }
        const updated = await core.selectSessionModel(binding.sessionId, { provider: item.provider, model: item.model })
        await respondOrEdit(chatKey, messageId, `已切换模型为：${updated.provider} / ${updated.model}`)
        await api?.answerCallbackQuery?.(query.id, '模型已切换')
      } else {
        await api?.answerCallbackQuery?.(query.id)
      }
    } catch (error) {
      logger?.warn?.(`处理回调失败（${data}）：${sanitizeError(error)}`)
      await api?.answerCallbackQuery?.(query.id, '操作失败').catch(() => {})
    }
  }

  return {
    handleMessage,
    handleCallbackQuery,
    bindSession,
    dropBinding,
    dispose: () => {
      deniedPromptAt.clear()
      modelMenus.clear()
    },
  }
}

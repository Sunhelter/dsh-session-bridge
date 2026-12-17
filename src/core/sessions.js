/**
 * 封装工作区查询、会话生命周期、历史消息读取与回复提取能力
 *
 * 作为宿主服务适配层，统一对接 `workspaceRegistry`、`sessionController`、
 * `sessionPersistence`、`sessionProjections` 与 `sessionQuery` 等内部服务。
 */
import { randomUUID } from 'node:crypto'

/** 构造携带 HTTP 状态码与机器可读错误码的异常实例。 */
function createServiceError(message, statusCode, code, cause) {
  const error = new Error(message, cause !== undefined ? { cause } : undefined)
  error.statusCode = statusCode
  error.code = code
  return error
}

/** 判断异常是否表示目标资源不存在。 */
function isNotFoundError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'ENOENT' || error.statusCode === 404) return true
  return /not found|enoent|不存在/i.test(String(error.message ?? error))
}

/** 从投影缓存中批量读取指定键，缺失键时回退至低版本兼容读取。 */
function readProjectionsFromCache(projections, header, keys) {
  if (typeof projections?.getProjectionsFromCache !== 'function' || !header) return {}
  let first = {}
  try {
    const values = projections.getProjectionsFromCache(header, keys)?.values
    if (values && typeof values === 'object') first = values
  } catch {
    // 格式版本不匹配时继续尝试低版本兼容读取。
  }
  if (keys.every((key) => first[key] !== undefined)) return first
  try {
    const fallback = projections.getProjectionsFromCache(header, keys, { acceptLowerFormatVersion: true })?.values
    return fallback && typeof fallback === 'object' ? { ...fallback, ...first } : first
  } catch {
    return first
  }
}

function readProjectionFromCache(projections, header, key) {
  return readProjectionsFromCache(projections, header, [key])[key]
}

/** 通过持久化服务的 `stat` 或 `list` 接口读取会话头信息。 */
async function readSessionHeader(persistence, sessionId) {
  if (!persistence) return null
  if (typeof persistence.stat === 'function') {
    try {
      const statResult = await persistence.stat(sessionId)
      return statResult ? (statResult.header ?? statResult) : null
    } catch (error) {
      if (isNotFoundError(error)) return null
      throw error
    }
  }
  if (typeof persistence.list === 'function') {
    try {
      const snapshots = await persistence.list()
      if (!Array.isArray(snapshots)) return null
      for (const item of snapshots) {
        const header = item?.header ?? item
        if (header?.id === sessionId) return header
      }
    } catch {
      return null
    }
  }
  return null
}

/** 从会话事件流派生消息列表。 */
function deriveMessagesFromEvents(events) {
  if (!Array.isArray(events)) return []
  const messages = []
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    if (event.surfaceOp != null && event.surfaceOp !== 'append') continue
    const message = event.data?.message
    if (message && typeof message === 'object') messages.push(message)
  }
  return messages
}

/** 组装统一格式的会话历史快照。 */
function buildHistorySnapshot(sessionId, header, events, messages) {
  const lastReply =
    events.length > 0
      ? extractLastAssistantReply(events) || extractLastAssistantReply(messages)
      : extractLastAssistantReply(messages)
  return { sessionId, header, messages, events, lastReply }
}

/**
 * 列出当前部署可见的全部工作区摘要
 * @param {object} ctx 宿主上下文。
 * @returns {{ id: string, title: string, path: string }[]} 工作区摘要数组。
 * @throws {Error} 缺少 workspaceRegistry 服务时抛出 503 异常。
 */
export function listWorkspaces(ctx) {
  const registry = ctx?.get?.('workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') {
    throw createServiceError('当前部署未提供 workspaceRegistry 服务', 503, 'SERVICE_UNAVAILABLE')
  }
  return registry.list().map((entity) => ({
    id: entity.id,
    title: typeof entity.title === 'string' && entity.title.trim() ? entity.title.trim() : entity.path,
    path: entity.path,
  }))
}

/**
 * 获取指定标识的工作区实体
 * @param {object} ctx 宿主上下文。
 * @param {string} workspaceId 工作区标识。
 * @returns {object | undefined} 工作区实体或 undefined。
 */
export function getWorkspace(ctx, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') return undefined
  return ctx?.get?.('workspaceRegistry')?.get?.(workspaceId)
}

function extractWorkspaceSessionInputs(ctx, workspaceId) {
  const registry = ctx?.get?.('workspaceRegistry')
  const persistence = ctx?.get?.('sessionPersistence')
  const projections = ctx?.get?.('sessionProjections')
  const workspace = typeof workspaceId === 'string' && workspaceId.trim() !== '' ? registry?.get?.(workspaceId.trim()) : undefined
  return { registry, persistence, projections, workspace }
}

/** 查找指定工作区下首个未归档的空白会话。 */
export async function findReusableBlankSession(ctx, workspaceId) {
  const { registry, persistence, projections, workspace } = extractWorkspaceSessionInputs(ctx, workspaceId)
  if (!workspace || typeof persistence?.list !== 'function' || typeof projections?.getProjectionsFromCache !== 'function') return undefined
  const archived = new Set(registry.archivedSessionIds ?? [])
  const members = new Set(workspace.sessionIds ?? [])
  let snapshots
  try { snapshots = await persistence.list() } catch { return undefined }
  for (const entry of Array.isArray(snapshots) ? snapshots : []) {
    const header = entry?.header ?? entry
    if (!header?.id || archived.has(header.id) || !members.has(header.id)) continue
    if (readProjectionFromCache(projections, header, 'sessionListMetadata')?.blank === true) return header.id
  }
  return undefined
}

/** 列出指定工作区下非归档且非空白的会话并按更新时间倒序排列。 */
export async function listWorkspaceSessions(ctx, workspaceId) {
  const { registry, persistence, projections, workspace } = extractWorkspaceSessionInputs(ctx, workspaceId)
  if (!registry || typeof persistence?.list !== 'function') {
    throw createServiceError('当前部署未提供会话列表所需服务', 503, 'SERVICE_UNAVAILABLE')
  }
  if (!workspace) return []
  const snapshots = await persistence.list()
  const headers = new Map()
  for (const entry of Array.isArray(snapshots) ? snapshots : []) {
    const header = entry?.header ?? entry
    if (header?.id) headers.set(header.id, header)
  }
  const archived = new Set(registry.archivedSessionIds ?? [])
  const sessions = []
  for (const sessionId of workspace.sessionIds ?? []) {
    if (archived.has(sessionId)) continue
    const header = headers.get(sessionId)
    if (!header) continue
    const values = readProjectionsFromCache(projections, header, ['title', 'sessionListMetadata'])
    const metadata = values.sessionListMetadata
    if (metadata?.blank === true) continue
    const rawTitle = typeof values.title === 'string' && values.title.trim() ? values.title.trim() : header.title
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : header.id
    const lastPrompt = Number(metadata?.lastPromptAt)
    const createdAt = Number(header.createdAt)
    const updatedAt = Number.isFinite(lastPrompt) && lastPrompt > 0
      ? Math.max(Number.isFinite(createdAt) ? createdAt : 0, lastPrompt)
      : (Number.isFinite(createdAt) ? createdAt : (header.updatedAt ?? 0))
    sessions.push({ id: header.id, title, updatedAt })
  }
  const toMs = (v) => (typeof v === 'number' ? v : Date.parse(String(v || '')) || 0)
  sessions.sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt))
  return sessions
}

/**
 * 创建新会话或复用工作区内既有的空白会话
 * @param {object} ctx 宿主上下文。
 * @param {{ workspaceId?: string, cwd?: string, sessionId?: string }} [options] 创建参数。
 * @returns {Promise<{ sessionId: string, reused: boolean }>} 会话标识与是否复用标记。
 * @throws {Error} 参数校验失败、宿主服务缺失或目标工作区不存在时抛出对应状态码异常。
 */
export async function createOrReuseSession(ctx, { workspaceId, cwd, sessionId } = {}) {
  const trimmedWorkspaceId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : ''
  const trimmedSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''

  if ((trimmedWorkspaceId === '' && trimmedCwd === '') || (trimmedWorkspaceId !== '' && trimmedCwd !== '')) {
    throw createServiceError('必须且仅能提供 workspaceId 或 cwd 之一', 400, 'INVALID_ARGUMENT')
  }

  const controller = ctx?.get?.('sessionController')
  if (typeof controller?.create !== 'function') {
    throw createServiceError('当前部署未提供 sessionController.create 服务', 503, 'SERVICE_UNAVAILABLE')
  }

  const reusableId =
    !trimmedSessionId && trimmedWorkspaceId ? await findReusableBlankSession(ctx, trimmedWorkspaceId) : undefined
  const targetSessionId = trimmedSessionId || reusableId

  let result
  try {
    result = await controller.create({
      ...(trimmedWorkspaceId ? { workspaceId: trimmedWorkspaceId } : { cwd: trimmedCwd }),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
    })
  } catch (error) {
    if (isNotFoundError(error)) {
      throw createServiceError(error instanceof Error ? error.message : String(error), 404, 'NOT_FOUND', error)
    }
    throw error
  }

  const resolvedSessionId = result?.sessionId || targetSessionId
  if (typeof resolvedSessionId !== 'string' || resolvedSessionId === '') {
    throw createServiceError('宿主未返回有效会话标识', 500, 'INTERNAL_ERROR')
  }

  return {
    sessionId: resolvedSessionId,
    reused: Boolean(reusableId && resolvedSessionId === reusableId),
  }
}

/**
 * 判断指定会话是否存在于内存或持久化存储中
 * @param {object} ctx 宿主上下文。
 * @param {string} sessionId 会话标识。
 * @returns {Promise<boolean>} 会话存在时返回 true。
 */
export async function sessionExists(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return false
  if (ctx?.get?.('sessions')?.get?.(sessionId) || ctx?.get?.('agents')?.get?.(sessionId)) return true

  const persistence = ctx?.get?.('sessionPersistence')
  if (persistence) {
    try {
      if (await readSessionHeader(persistence, sessionId)) return true
    } catch {
      // 持久化查询异常时继续尝试 sessionQuery。
    }
  }

  const sessionQuery = ctx?.get?.('sessionQuery')
  if (typeof sessionQuery?.readSession === 'function') {
    try {
      if (await sessionQuery.readSession(sessionId)) return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * 读取指定会话的列表元数据投影
 * @param {object} ctx 宿主上下文。
 * @param {string} sessionId 会话标识。
 * @returns {Promise<object | null>} 元数据投影对象或 null。
 */
export async function getSessionMetadata(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
  const projections = ctx?.get?.('sessionProjections')
  if (!projections) return null

  const hotSession = ctx?.get?.('sessions')?.get?.(sessionId) ?? ctx?.get?.('agents')?.get?.(sessionId)?.session
  if (hotSession && typeof projections.getProjections === 'function') {
    try {
      const projected = await projections.getProjections(hotSession, ['sessionListMetadata'])
      if (projected?.values?.sessionListMetadata) return projected.values.sessionListMetadata
    } catch {
      // 热会话读取未命中时继续查询持久化缓存。
    }
  }

  const header = await readSessionHeader(ctx?.get?.('sessionPersistence'), sessionId)
  return header ? (readProjectionFromCache(projections, header, 'sessionListMetadata') ?? null) : null
}

/**
 * 提取消息内容块中的纯文本正文
 * @param {string | object[]} content 消息内容字符串或内容块数组。
 * @returns {string} 拼接后的文本正文。
 */
export function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/**
 * 提取消息数组或事件流中末条包含非空文本的助手回复
 * @param {object[]} eventsOrMessages 消息数组或会话事件数组。
 * @returns {string} 末条有效助手文本回复，无匹配时返回空字符串。
 */
export function extractLastAssistantReply(eventsOrMessages) {
  if (!Array.isArray(eventsOrMessages) || eventsOrMessages.length === 0) return ''

  for (let i = eventsOrMessages.length - 1; i >= 0; i -= 1) {
    const entry = eventsOrMessages[i]
    if (!entry || typeof entry !== 'object') continue

    let message = null
    if (typeof entry.type === 'string') {
      if (entry.type !== 'assistant/message') continue
      if (entry.surfaceOp != null && entry.surfaceOp !== 'append') continue
      message = entry.data?.message ?? null
    } else if (entry.role === 'assistant') {
      message = entry
    }

    if (!message || (message.role && message.role !== 'assistant')) continue
    const text = extractTextFromContent(message.content)
    if (text.trim() !== '') return text
  }
  return ''
}

/**
 * 按热会话、查询服务与持久化三层顺序读取会话历史
 * @param {object} ctx 宿主上下文。
 * @param {string} sessionId 会话标识。
 * @returns {Promise<{ sessionId: string, header: object | null, messages: object[], events: object[], lastReply: string } | null>} 会话历史快照或 null。
 */
export async function readSessionHistory(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
  const hotSession = ctx?.get?.('sessions')?.get?.(sessionId) ?? ctx?.get?.('agents')?.get?.(sessionId)?.session
  if (hotSession) {
    const rawEvents = typeof hotSession.readEvents === 'function' ? await hotSession.readEvents() : []
    const events = Array.isArray(rawEvents) ? rawEvents : (rawEvents?.events ?? [])
    const messages = typeof hotSession.deriveMessages === 'function' ? ((await hotSession.deriveMessages()) ?? []) : deriveMessagesFromEvents(events)
    return buildHistorySnapshot(sessionId, hotSession.header ?? null, events, messages)
  }
  const sessionQuery = ctx?.get?.('sessionQuery')
  if (typeof sessionQuery?.readSession === 'function') {
    try {
      const queried = await sessionQuery.readSession(sessionId)
      if (queried) {
        const session = queried.session ?? null
        const rawEvents = queried.events ?? (typeof session?.readEvents === 'function' ? await session.readEvents() : [])
        const events = Array.isArray(rawEvents) ? rawEvents : []
        const messages = typeof session?.deriveMessages === 'function' ? ((await session.deriveMessages()) ?? []) : deriveMessagesFromEvents(events)
        return buildHistorySnapshot(sessionId, queried.header ?? session?.header ?? null, events, messages)
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error
    }
  }
  const persistence = ctx?.get?.('sessionPersistence')
  if (typeof persistence?.stat !== 'function' || typeof persistence?.open !== 'function') return null
  const header = await readSessionHeader(persistence, sessionId)
  if (!header) return null
  let handle
  try { handle = await persistence.open(sessionId, 'read') }
  catch (error) { if (isNotFoundError(error)) return null; throw error }
  if (!handle) return null
  let readResult
  try { readResult = await handle.read() }
  catch (error) { if (isNotFoundError(error)) return null; throw error }
  finally { await handle.close() }
  const events = Array.isArray(readResult) ? readResult : (Array.isArray(readResult?.events) ? readResult.events : [])
  const messages = Array.isArray(readResult?.messages) ? readResult.messages : deriveMessagesFromEvents(events)
  return buildHistorySnapshot(sessionId, header, events, messages)
}

/**
 * 构造符合宿主代理循环规范的用户文本消息
 * @param {string} text 用户输入正文。
 * @returns {{ id: string, role: 'user', content: { type: 'text', text: string }[], source: { kind: 'user' } }} 用户消息对象。
 */
export function createUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

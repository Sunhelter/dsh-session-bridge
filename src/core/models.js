/**
 * 封装模型目录查询、当前模型解析、会话模型切换与运行中回车模式读取
 *
 * 优先对接宿主 `modelController` 与 `sessionController`，在精简部署下支持
 * 回退读取 `llm`、`agentDefaultModel` 与活跃 `agent` 实例。
 */

/**
 * 构造携带 HTTP 状态码与错误码的异常对象
 * @param {string} message 错误描述。
 * @param {number} statusCode HTTP 状态码。
 * @param {string} code 机器可读错误码。
 * @returns {Error} 标准化异常实例。
 */
function createServiceError(message, statusCode, code) {
  const error = new Error(message)
  error.statusCode = statusCode
  error.code = code
  return error
}

/**
 * 从缓存投影中读取指定键的数据
 * @param {object} projections 投影服务实例。
 * @param {object} header 会话头信息。
 * @param {string} key 投影键名。
 * @returns {object | undefined} 投影数据对象或 undefined。
 */
function readProjectionFromCache(projections, header, key) {
  if (typeof projections?.getProjectionsFromCache !== 'function' || !header) {
    return undefined
  }
  try {
    const first = projections.getProjectionsFromCache(header, [key])?.values?.[key]
    if (first !== undefined) return first
  } catch {
    // 格式版本不匹配时继续尝试低版本兼容读取。
  }
  try {
    return projections.getProjectionsFromCache(header, [key], {
      acceptLowerFormatVersion: true,
    })?.values?.[key]
  } catch {
    return undefined
  }
}

/**
 * 将推理强度列表标准化为字符串标识数组
 * @param {unknown} efforts 推理强度配置数组。
 * @returns {string[]} 标准化后的强度标识数组。
 */
function normalizeReasoningEfforts(efforts) {
  if (!Array.isArray(efforts)) return []
  return efforts
    .map((item) => (typeof item === 'string' ? item : item?.id))
    .filter((id) => typeof id === 'string' && id !== '')
}

/**
 * 构造包含显式 `reasoningEffort` 字段的模型选择快照
 * @param {{ provider: string, model: string, reasoningEffort?: string }} normalized 已规范化的模型选择。
 * @returns {{ provider: string, model: string, reasoningEffort: string | null }} 对外一致的模型选择对象。
 */
function toModelSelectionSnapshot(normalized) {
  return {
    provider: normalized.provider,
    model: normalized.model,
    reasoningEffort: normalized.reasoningEffort ?? null,
  }
}

/**
 * 校验并规范化模型选择参数
 * @param {unknown} input 待校验的模型选择输入。
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | null} 规范化结果或 null。
 */
export function normalizeModelSelection(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null

  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (provider === '' || model === '') return null

  const rawEffort = input.reasoningEffort
  const reasoningEffort =
    typeof rawEffort === 'string' && rawEffort.trim() !== '' ? rawEffort.trim() : undefined

  return {
    provider,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  }
}

/**
 * 读取宿主当前配置的默认模型选择
 * @param {object} ctx 宿主上下文。
 * @returns {{ provider: string, model: string, reasoningEffort: string | null } | null} 默认模型或 null。
 */
export function getDefaultModel(ctx) {
  let selection
  try {
    selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
  } catch {
    return null
  }
  const normalized = normalizeModelSelection(selection)
  return normalized ? toModelSelectionSnapshot(normalized) : null
}

/**
 * 获取当前可用模型目录与默认模型
 * @param {object} ctx 宿主上下文。
 * @returns {Promise<{ defaultModel: object | null, models: object[], failures: object[] }>} 展平后的模型目录结果。
 * @throws {Error} 缺少 modelController 与 llm 服务时抛出 503 异常。
 */
export async function getModelCatalog(ctx) {
  const modelController = ctx?.get?.('modelController')
  if (typeof modelController?.catalog === 'function') {
    const catalog = await modelController.catalog()
    const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
    const models = []

    for (const group of groups) {
      if (!group || typeof group !== 'object') continue
      const items = Array.isArray(group.models)
        ? group.models
        : (Array.isArray(group.items) ? group.items : [])
      for (const item of items) {
        if (!item || typeof item !== 'object' || !item.id) continue
        models.push({
          provider: group.id,
          providerName: group.name ?? group.id,
          model: item.id,
          label: item.name || item.id,
          description: item.description ?? '',
          reasoningEfforts: normalizeReasoningEfforts(item.reasoning?.efforts),
          defaultReasoningEffort: item.reasoning?.defaultEffort ?? null,
        })
      }
    }

    const catalogDefault = normalizeModelSelection(catalog?.default)
    return {
      defaultModel: catalogDefault ? toModelSelectionSnapshot(catalogDefault) : getDefaultModel(ctx),
      models,
      failures: Array.isArray(catalog?.failures) ? catalog.failures : [],
    }
  }

  const llm = ctx?.get?.('llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    throw createServiceError('当前部署未提供 modelController 或 llm 服务', 503, 'SERVICE_UNAVAILABLE')
  }

  const providers = (await llm.listProviders()) ?? []
  const models = []
  const failures = []

  for (const provider of Array.isArray(providers) ? providers : []) {
    const providerId = provider?.id
    if (!providerId) continue
    const providerName = provider?.name || providerId

    let listedModels
    try {
      listedModels = await llm.listModels(providerId)
    } catch (error) {
      failures.push({
        provider: providerId,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }

    for (const item of Array.isArray(listedModels) ? listedModels : []) {
      if (!item || typeof item !== 'object' || !item.id) continue
      let resolvedInfo = null
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          resolvedInfo = await llm.resolveModelInfo(providerId, item.id)
        } catch {
          resolvedInfo = null
        }
      }
      const reasoning = resolvedInfo?.reasoning ?? item.reasoning
      models.push({
        provider: providerId,
        providerName,
        model: item.id,
        label: resolvedInfo?.name || item.name || item.id,
        description: resolvedInfo?.description ?? item.description ?? '',
        reasoningEfforts: normalizeReasoningEfforts(reasoning?.efforts),
        defaultReasoningEffort: reasoning?.defaultEffort ?? null,
      })
    }
  }

  return {
    defaultModel: getDefaultModel(ctx),
    models,
    failures,
  }
}

/**
 * 读取指定会话当前生效或最近使用的模型选择
 * @param {object} ctx 宿主上下文。
 * @param {string} sessionId 会话标识。
 * @returns {Promise<{ provider: string, model: string, reasoningEffort: string | null } | null>} 模型选择或 null。
 */
export async function getSessionModel(ctx, sessionId) {
  const validSessionId = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId : ''
  const agent = validSessionId ? ctx?.get?.('agents')?.get?.(validSessionId) : undefined

  if (agent) {
    let current = null
    if (typeof agent.model?.current === 'function') {
      try {
        current = await agent.model.current()
      } catch {
        current = null
      }
    }
    const normalized = normalizeModelSelection(current) ?? normalizeModelSelection(agent.options)
    if (normalized) return toModelSelectionSnapshot(normalized)
  }

  const projections = ctx?.get?.('sessionProjections')
  if (validSessionId && projections) {
    const hotSession = ctx?.get?.('sessions')?.get?.(validSessionId) ?? agent?.session
    if (hotSession && typeof projections.getProjections === 'function') {
      try {
        const projected = await projections.getProjections(hotSession, ['modelSelection'])
        const selection = projected?.values?.modelSelection
        const picked = normalizeModelSelection(selection?.next ?? selection?.lastUsed ?? selection)
        if (picked) return toModelSelectionSnapshot(picked)
      } catch {
        // 热会话投影读取失败时继续查询持久化缓存。
      }
    }

    const persistence = ctx?.get?.('sessionPersistence')
    if (typeof persistence?.stat === 'function' && typeof projections.getProjectionsFromCache === 'function') {
      try {
        const statResult = await persistence.stat(validSessionId)
        const header = statResult?.header ?? statResult
        const selection = readProjectionFromCache(projections, header, 'modelSelection')
        const picked = normalizeModelSelection(selection?.next ?? selection?.lastUsed ?? selection)
        if (picked) return toModelSelectionSnapshot(picked)
      } catch {
        // 持久化头信息缺失时回退默认模型。
      }
    }
  }

  return getDefaultModel(ctx)
}

/**
 * 切换指定会话使用的模型配置
 * @param {object} ctx 宿主上下文。
 * @param {string} sessionId 会话标识。
 * @param {{ provider: string, model: string, reasoningEffort?: string | null }} selection 目标模型配置。
 * @returns {Promise<{ provider: string, model: string, reasoningEffort: string | null }>} 生效后的模型选择。
 * @throws {Error} 参数无效或宿主缺少模型切换服务时抛出对应状态码异常。
 */
export async function selectSessionModel(ctx, sessionId, selection) {
  const validSessionId = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : ''
  if (!validSessionId) {
    throw createServiceError('sessionId 不能为空', 400, 'INVALID_ARGUMENT')
  }

  const normalized = normalizeModelSelection(selection)
  if (!normalized) {
    throw createServiceError('model 必须包含非空的 provider 与 model', 400, 'INVALID_ARGUMENT')
  }

  const controller = ctx?.get?.('sessionController')
  if (typeof controller?.selectModel === 'function') {
    const updated = await controller.selectModel({ sessionId: validSessionId, ...normalized })
    const effective = normalizeModelSelection(updated?.selected ?? updated) ?? normalized
    return toModelSelectionSnapshot(effective)
  }

  const agent = ctx?.get?.('agents')?.get?.(validSessionId)
  if (typeof agent?.model?.select === 'function') {
    const updated = await agent.model.select(normalized)
    const effective = normalizeModelSelection(updated) ?? normalized
    return toModelSelectionSnapshot(effective)
  }

  throw createServiceError('当前部署未提供可用的模型切换服务', 503, 'SERVICE_UNAVAILABLE')
}

/**
 * 获取会话运行中按下回车时的默认消息投递模式
 * @param {object} ctx 宿主上下文。
 * @returns {'steer' | 'followup'} 投递模式标识。
 */
export function getBusyEnterMode(ctx) {
  try {
    const records = ctx?.get?.('settings')?.describe?.()
    if (!Array.isArray(records)) return 'followup'
    const conversationSetting = records.find((record) => record?.ns === 'ui-conversation')
    return conversationSetting?.value?.busyEnter === 'steer' ? 'steer' : 'followup'
  } catch {
    return 'followup'
  }
}

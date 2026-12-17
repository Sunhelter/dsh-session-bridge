/**
 * 分层配置解析、脱敏展示与原子持久化模块
 *
 * 合并优先级：cordis 条目配置 > session-bridge.local.json > 环境变量 > 默认值。
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 本地配置文件默认文件名。 */
export const LOCAL_CONFIG_FILENAME = 'session-bridge.local.json'

/** 支持的 Telegram 代理模式枚举集合。 */
export const VALID_PROXY_MODES = Object.freeze(['direct', 'system', 'manual'])
const PROXY_MODE_SET = new Set(VALID_PROXY_MODES)

/** 只读默认配置模板。 */
export const DEFAULT_CONFIG = Object.freeze({
  http: Object.freeze({ enabled: true, token: '' }),
  telegram: Object.freeze({
    enabled: false,
    token: '',
    allowedUserIds: Object.freeze([]),
    proxyMode: 'system',
    proxy: '',
    pollTimeoutSec: 30,
    maxMessageLength: 4096,
  }),
})

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const asBool = (value) => (typeof value === 'boolean' ? value : undefined)
const asTrimmedString = (value) => (typeof value === 'string' ? value.trim() : undefined)
const asProxyMode = (value) => {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return PROXY_MODE_SET.has(normalized) ? normalized : undefined
}

function resolveWarnHandler(optionsOrFn) {
  if (typeof optionsOrFn === 'function') return optionsOrFn
  return isPlainObject(optionsOrFn) && typeof optionsOrFn.onWarn === 'function' ? optionsOrFn.onWarn : undefined
}

function emitWarn(onWarn, message) {
  if (typeof onWarn !== 'function') return
  try {
    onWarn(message)
  } catch {
    // 忽略日志回调异常，避免中断配置解析。
  }
}

function normalizeAllowedUserIds(input) {
  const tokens = Array.isArray(input)
    ? input.filter((item) => item !== undefined && item !== null).map((item) => String(item).trim())
    : String(input).split(/[\s,]+/)

  const seen = new Set()
  const result = []
  for (const raw of tokens) {
    const item = raw.trim()
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

function parseEnvBoolean(raw, envName, onWarn) {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return undefined
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  emitWarn(onWarn, `环境变量 ${envName} 的布尔值无效，已忽略：${raw}`)
  return undefined
}

function resolveBoundedNumber(rawValue, { fallback, min, max, label, onWarn }) {
  const num = Number(rawValue)
  if (!Number.isFinite(num) || num <= 0) {
    emitWarn(onWarn, `配置项 ${label} 必须为正数，已回落至默认值 ${fallback}`)
    return fallback
  }
  let bounded = num
  if (min !== undefined && bounded < min) bounded = min
  if (max !== undefined && bounded > max) bounded = max
  return bounded
}

/** 解析本地配置文件默认路径。@param {string} [baseDir] 可选根目录。@returns {string} 配置文件路径。 */
export function defaultLocalConfigPath(baseDir) {
  const root = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir : PACKAGE_ROOT
  return join(root, LOCAL_CONFIG_FILENAME)
}

/** 标准化配置输入并兼容旧版顶层 token 与 useProxy 字段。@param {unknown} raw 原始配置对象。@returns {{ http: Record<string, unknown>, telegram: Record<string, unknown> }} 配置片段。 */
export function normalizeConfigInput(raw) {
  if (!isPlainObject(raw)) return { http: {}, telegram: {} }
  const rawHttp = isPlainObject(raw.http) ? raw.http : {}
  const rawTelegram = isPlainObject(raw.telegram) ? raw.telegram : {}

  const http = {}
  if (typeof rawHttp.enabled === 'boolean') http.enabled = rawHttp.enabled
  if (typeof rawHttp.token === 'string') {
    http.token = rawHttp.token.trim()
  } else if (typeof raw.token === 'string') {
    const legacyToken = raw.token.trim()
    http.token = legacyToken
    if (http.enabled === undefined && legacyToken !== '') http.enabled = true
  }

  const telegram = {}
  if (typeof rawTelegram.enabled === 'boolean') telegram.enabled = rawTelegram.enabled
  if (typeof rawTelegram.token === 'string') telegram.token = rawTelegram.token.trim()
  if (Array.isArray(rawTelegram.allowedUserIds)) {
    telegram.allowedUserIds = normalizeAllowedUserIds(rawTelegram.allowedUserIds)
  } else if (typeof rawTelegram.allowedUserIds === 'string' && rawTelegram.allowedUserIds.trim() !== '') {
    telegram.allowedUserIds = normalizeAllowedUserIds(rawTelegram.allowedUserIds)
  }
  if (typeof rawTelegram.proxy === 'string') telegram.proxy = rawTelegram.proxy.trim()
  const explicitMode = asProxyMode(rawTelegram.proxyMode)
  if (explicitMode !== undefined) telegram.proxyMode = explicitMode
  else if (rawTelegram.useProxy === false) telegram.proxyMode = 'direct'
  else if (typeof telegram.proxy === 'string' && telegram.proxy !== '') telegram.proxyMode = 'manual'
  else if (rawTelegram.useProxy === true) telegram.proxyMode = 'system'
  const hasValue = (v) => v !== undefined && v !== null && v !== ''
  if (hasValue(rawTelegram.pollTimeoutSec)) telegram.pollTimeoutSec = rawTelegram.pollTimeoutSec
  if (hasValue(rawTelegram.maxMessageLength)) telegram.maxMessageLength = rawTelegram.maxMessageLength
  return { http, telegram }
}

/** 从环境变量读取远程桥接配置片段。@param {Record<string, string | undefined>} [env] 环境变量。@param {Function | { onWarn?: Function }} [options] 警告回调。@returns {{ http: Record<string, unknown>, telegram: Record<string, unknown> }} 配置片段。 */
export function readEnvConfig(env = process.env, options) {
  const source = isPlainObject(env) ? env : {}
  const onWarn = resolveWarnHandler(options)
  const assignNonEmpty = (target, key, envName) => {
    const val = asTrimmedString(source[envName])
    if (val) target[key] = val
  }

  const http = {}
  assignNonEmpty(http, 'token', 'DSH_SESSION_BRIDGE_TOKEN')
  const httpEnabled = parseEnvBoolean(source.DSH_SESSION_BRIDGE_HTTP_ENABLED, 'DSH_SESSION_BRIDGE_HTTP_ENABLED', onWarn)
  if (httpEnabled !== undefined) http.enabled = httpEnabled

  const telegram = {}
  const telegramEnabled = parseEnvBoolean(source.DSH_SESSION_BRIDGE_TELEGRAM_ENABLED, 'DSH_SESSION_BRIDGE_TELEGRAM_ENABLED', onWarn)
  if (telegramEnabled !== undefined) telegram.enabled = telegramEnabled
  assignNonEmpty(telegram, 'token', 'DSH_SESSION_BRIDGE_TELEGRAM_TOKEN')
  assignNonEmpty(telegram, 'proxy', 'DSH_SESSION_BRIDGE_TELEGRAM_PROXY')
  const rawMode = asTrimmedString(source.DSH_SESSION_BRIDGE_TELEGRAM_PROXY_MODE)
  if (rawMode) {
    const mode = asProxyMode(rawMode)
    if (mode !== undefined) telegram.proxyMode = mode
    else emitWarn(onWarn, `环境变量 DSH_SESSION_BRIDGE_TELEGRAM_PROXY_MODE 值无效，已忽略：${rawMode}`)
  } else if (telegram.proxy) {
    telegram.proxyMode = 'manual'
  }
  if (typeof source.DSH_SESSION_BRIDGE_TELEGRAM_ALLOWED_USER_IDS === 'string') {
    const ids = normalizeAllowedUserIds(source.DSH_SESSION_BRIDGE_TELEGRAM_ALLOWED_USER_IDS)
    if (ids.length > 0) telegram.allowedUserIds = ids
  }
  return { http, telegram }
}

/** 读取并解析本地 JSON 配置文件。@param {string} [localPath] 文件路径。@param {Function | { onWarn?: Function }} [options] 警告回调。@returns {Record<string, unknown>} 配置对象。 */
export function readLocalConfig(localPath = defaultLocalConfigPath(), options) {
  const onWarn = resolveWarnHandler(options)
  try {
    const parsed = JSON.parse(readFileSync(localPath, 'utf8'))
    if (!isPlainObject(parsed)) {
      emitWarn(onWarn, `本地配置文件根节点须为 JSON 对象，已忽略：${localPath}`)
      return {}
    }
    return parsed
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      const reason = error instanceof Error ? error.message : String(error)
      emitWarn(onWarn, `读取本地配置文件失败（${localPath}）：${reason}`)
    }
    return {}
  }
}

function pickFromLayers(layers, section, key, predicate, fallback) {
  for (const layer of layers) {
    const value = layer?.[section]?.[key]
    if (predicate(value)) return value
  }
  return fallback
}

function pickString({ cordis, local, env }, section, key, fallback) {
  const fromCordis = cordis?.[section]?.[key]
  if (typeof fromCordis === 'string' && fromCordis !== '') return fromCordis
  // 本地配置允许显式保存空字符串以清空环境变量中的同名字段。
  const fromLocal = local?.[section]?.[key]
  if (typeof fromLocal === 'string') return fromLocal
  const fromEnv = env?.[section]?.[key]
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return fallback
}

/** 按优先级解析并校验最终运行时配置。@param {object} [options] 解析选项。@returns {Record<string, any>} 完整运行时配置。 */
export function resolveConfig({ cordisConfig, localPath = defaultLocalConfigPath(), env = process.env, onWarn } = {}) {
  const cordis = normalizeConfigInput(cordisConfig)
  const local = normalizeConfigInput(readLocalConfig(localPath, onWarn))
  const envLayer = readEnvConfig(env, onWarn)
  const layers = [cordis, local, envLayer]

  const isBool = (v) => typeof v === 'boolean'
  const isDef = (v) => v !== undefined
  const allowedUserIds = pickFromLayers(layers, 'telegram', 'allowedUserIds', Array.isArray, DEFAULT_CONFIG.telegram.allowedUserIds)
  const rawPollTimeout = pickFromLayers(layers, 'telegram', 'pollTimeoutSec', isDef, DEFAULT_CONFIG.telegram.pollTimeoutSec)
  const rawMaxMsgLen = pickFromLayers(layers, 'telegram', 'maxMessageLength', isDef, DEFAULT_CONFIG.telegram.maxMessageLength)

  return {
    http: {
      enabled: pickFromLayers(layers, 'http', 'enabled', isBool, DEFAULT_CONFIG.http.enabled),
      token: pickString({ cordis, local, env: envLayer }, 'http', 'token', DEFAULT_CONFIG.http.token),
    },
    telegram: {
      enabled: pickFromLayers(layers, 'telegram', 'enabled', isBool, DEFAULT_CONFIG.telegram.enabled),
      token: pickString({ cordis, local, env: envLayer }, 'telegram', 'token', DEFAULT_CONFIG.telegram.token),
      allowedUserIds: [...allowedUserIds],
      proxyMode: pickFromLayers(layers, 'telegram', 'proxyMode', (v) => asProxyMode(v) !== undefined, DEFAULT_CONFIG.telegram.proxyMode),
      proxy: pickString({ cordis, local, env: envLayer }, 'telegram', 'proxy', DEFAULT_CONFIG.telegram.proxy),
      pollTimeoutSec: resolveBoundedNumber(rawPollTimeout, { fallback: DEFAULT_CONFIG.telegram.pollTimeoutSec, max: 60, label: 'telegram.pollTimeoutSec', onWarn }),
      maxMessageLength: resolveBoundedNumber(rawMaxMsgLen, { fallback: DEFAULT_CONFIG.telegram.maxMessageLength, min: 500, max: 4096, label: 'telegram.maxMessageLength', onWarn }),
    },
  }
}

function mergeSection(base, patch, keys) {
  const next = { ...base }
  if (!isPlainObject(patch)) return next
  for (const [key, transform] of keys) {
    if (patch[key] === undefined) continue
    const val = transform(patch[key])
    if (val !== undefined) next[key] = val
  }
  return next
}

/** 原子合并并持久化本地配置文件，文件权限强制为 0600。@param {string} [localPath] 目标路径。@param {Record<string, unknown>} [patch] 配置增量。@returns {Record<string, unknown>} 合并后配置。 */
export function saveLocalConfig(localPath = defaultLocalConfigPath(), patch = {}) {
  const targetPath = localPath || defaultLocalConfigPath()
  const existing = readLocalConfig(targetPath)
  const normalizedExisting = normalizeConfigInput(existing)

  const next = { ...existing }
  delete next.token

  const patchObj = isPlainObject(patch) ? patch : {}
  const baseHttp = { ...(isPlainObject(existing.http) ? existing.http : {}), ...normalizedExisting.http }
  const baseTelegram = { ...(isPlainObject(existing.telegram) ? existing.telegram : {}), ...normalizedExisting.telegram }

  next.http = mergeSection(baseHttp, patchObj.http, [
    ['enabled', asBool],
    ['token', asTrimmedString],
  ])
  next.telegram = mergeSection(baseTelegram, patchObj.telegram, [
    ['enabled', asBool],
    ['token', asTrimmedString],
    ['allowedUserIds', (v) => (Array.isArray(v) || typeof v === 'string' ? normalizeAllowedUserIds(v) : undefined)],
    ['proxyMode', asProxyMode],
    ['proxy', asTrimmedString],
    ['pollTimeoutSec', (v) => v],
    ['maxMessageLength', (v) => v],
  ])
  delete next.telegram.useProxy

  const parentDir = dirname(targetPath)
  mkdirSync(parentDir, { recursive: true })
  const tmpPath = join(parentDir, `.${basename(targetPath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)

  try {
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, targetPath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略临时文件清理失败，保留原始异常。
    }
    throw error
  }
  return next
}

/**
 * 对密钥字符串执行脱敏掩码处理
 *
 * @param {string | null | undefined} token 原始密钥字符串。
 * @returns {string} 脱敏后的掩码字符串。
 */
export function maskToken(token) {
  const raw = typeof token === 'string' ? token.trim() : ''
  if (raw === '') return ''
  const telegramMatch = /^(\d+):(.+)$/.exec(raw)
  if (telegramMatch) {
    const [, botId, secret] = telegramMatch
    return secret.length <= 4 ? `${botId}:***` : `${botId}:${secret.slice(0, 4)}***`
  }
  return raw.length <= 8 ? '***' : `${raw.slice(0, 4)}***`
}

/** 判断 HTTP Bridge 适配器是否满足启用条件。@param {Record<string, any> | null | undefined} config 已解析的运行时配置。@returns {boolean} 启用状态。 */
export function isHttpActive(config) {
  return Boolean(config?.http?.enabled && config?.http?.token)
}
/** 判断 Telegram 遥控适配器是否满足启用条件。@param {Record<string, any> | null | undefined} config 已解析的运行时配置。@returns {boolean} 启用状态。 */
export function isTelegramActive(config) {
  const tg = config?.telegram
  return Boolean(tg?.enabled && tg?.token && Array.isArray(tg?.allowedUserIds) && tg.allowedUserIds.length > 0)
}

/**
 * 生成供管理接口与设置页展示的脱敏配置摘要
 *
 * @param {Record<string, any> | null | undefined} config 已解析的运行时配置。
 * @returns {Record<string, unknown>} 不含明文密钥的展示对象。
 */
export function sanitizeConfigForDisplay(config) {
  const httpToken = typeof config?.http?.token === 'string' ? config.http.token : ''
  const tg = config?.telegram
  const telegramToken = typeof tg?.token === 'string' ? tg.token : ''
  return {
    http: {
      enabled: Boolean(config?.http?.enabled),
      hasToken: httpToken !== '',
      tokenMask: maskToken(httpToken),
      active: isHttpActive(config),
    },
    telegram: {
      enabled: Boolean(tg?.enabled),
      hasToken: telegramToken !== '',
      tokenMask: maskToken(telegramToken),
      allowedUserIds: Array.isArray(tg?.allowedUserIds) ? [...tg.allowedUserIds] : [],
      proxyMode: asProxyMode(tg?.proxyMode) ?? DEFAULT_CONFIG.telegram.proxyMode,
      proxy: typeof tg?.proxy === 'string' ? tg.proxy : '',
      pollTimeoutSec: tg?.pollTimeoutSec ?? DEFAULT_CONFIG.telegram.pollTimeoutSec,
      maxMessageLength: tg?.maxMessageLength ?? DEFAULT_CONFIG.telegram.maxMessageLength,
      active: isTelegramActive(config),
    },
  }
}

/**
 * 将文本中的敏感密钥字面量替换为固定脱敏标记
 *
 * 按长度降序执行字面量替换，避免短前缀密钥优先替换导致长密钥尾部泄露。
 *
 * @param {unknown} text 待脱敏文本。
 * @param {unknown[]} [secrets] 需要隐藏的密钥列表。
 * @returns {string} 脱敏后的文本。
 */
export function redactSecrets(text, secrets = []) {
  if (text === undefined || text === null) return ''
  let output = String(text)
  if (output === '' || !Array.isArray(secrets) || secrets.length === 0) return output

  const uniqueSecrets = [...new Set(secrets.filter((item) => typeof item === 'string' && item.length >= 4))]
    .sort((a, b) => b.length - a.length)

  for (const secret of uniqueSecrets) {
    if (output.includes(secret)) output = output.split(secret).join('[REDACTED]')
  }
  return output
}

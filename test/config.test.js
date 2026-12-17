import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONFIG,
  LOCAL_CONFIG_FILENAME,
  defaultLocalConfigPath,
  isHttpActive,
  isTelegramActive,
  maskToken,
  normalizeConfigInput,
  readEnvConfig,
  readLocalConfig,
  redactSecrets,
  resolveConfig,
  sanitizeConfigForDisplay,
  saveLocalConfig,
} from '../src/core/config.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TEST_DIR, '..')

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sb-config-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('DEFAULT_CONFIG 为只读模板且 defaultLocalConfigPath 定位正确', () => {
  assert.equal(LOCAL_CONFIG_FILENAME, 'session-bridge.local.json')
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true)
  assert.equal(Object.isFrozen(DEFAULT_CONFIG.http), true)
  assert.equal(Object.isFrozen(DEFAULT_CONFIG.telegram), true)
  assert.equal(Object.isFrozen(DEFAULT_CONFIG.telegram.allowedUserIds), true)

  assert.equal(defaultLocalConfigPath(), join(REPO_ROOT, 'session-bridge.local.json'))
  assert.equal(defaultLocalConfigPath('/tmp/custom-dir'), join('/tmp/custom-dir', 'session-bridge.local.json'))
})

test('normalizeConfigInput 兼容旧版顶层 token 与结构化配置并保留缺失字段', () => {
  assert.deepEqual(normalizeConfigInput(null), { http: {}, telegram: {} })
  assert.deepEqual(normalizeConfigInput(['invalid']), { http: {}, telegram: {} })

  assert.deepEqual(normalizeConfigInput({ token: '  legacy-token  ' }), {
    http: { enabled: true, token: 'legacy-token' },
    telegram: {},
  })

  assert.deepEqual(
    normalizeConfigInput({ token: 'legacy-token', http: { enabled: false } }),
    {
      http: { enabled: false, token: 'legacy-token' },
      telegram: {},
    },
  )

  assert.deepEqual(
    normalizeConfigInput({
      token: 'legacy-token',
      http: { token: 'new-token' },
      telegram: {
        allowedUserIds: [1001, ' 1002 ', '1001', '', null],
        proxy: '  http://127.0.0.1:7890  ',
      },
    }),
    {
      http: { token: 'new-token' },
      telegram: {
        allowedUserIds: ['1001', '1002'],
        proxyMode: 'manual',
        proxy: 'http://127.0.0.1:7890',
      },
    },
  )

  assert.deepEqual(
    normalizeConfigInput({ telegram: { useProxy: false } }),
    { http: {}, telegram: { proxyMode: 'direct' } },
  )

  assert.deepEqual(
    normalizeConfigInput({
      telegram: { allowedUserIds: ' 11, 22\n33 11 ' },
    }),
    {
      http: {},
      telegram: { allowedUserIds: ['11', '22', '33'] },
    },
  )

  // 空字符串不生成 allowedUserIds，避免覆盖下层配置。
  assert.deepEqual(
    normalizeConfigInput({
      telegram: { allowedUserIds: '   ' },
    }),
    {
      http: {},
      telegram: {},
    },
  )
})

test('readEnvConfig 解析全部环境变量并警告无效布尔值', () => {
  const warnings = []
  const parsed = readEnvConfig({
    DSH_SESSION_BRIDGE_TOKEN: '  env-http-token  ',
    DSH_SESSION_BRIDGE_HTTP_ENABLED: 'FALSE',
    DSH_SESSION_BRIDGE_TELEGRAM_ENABLED: 'yes',
    DSH_SESSION_BRIDGE_TELEGRAM_TOKEN: '123456:env-tg-token',
    DSH_SESSION_BRIDGE_TELEGRAM_ALLOWED_USER_IDS: '101, 202 303,101',
    DSH_SESSION_BRIDGE_TELEGRAM_PROXY_MODE: 'direct',
    DSH_SESSION_BRIDGE_TELEGRAM_PROXY: ' http://127.0.0.1:8080 ',
  }, (msg) => warnings.push(msg))

  assert.deepEqual(parsed, {
    http: { enabled: false, token: 'env-http-token' },
    telegram: {
      enabled: true,
      token: '123456:env-tg-token',
      allowedUserIds: ['101', '202', '303'],
      proxyMode: 'direct',
      proxy: 'http://127.0.0.1:8080',
    },
  })
  assert.equal(warnings.length, 0)

  const invalidWarnings = []
  const invalidParsed = readEnvConfig({
    DSH_SESSION_BRIDGE_HTTP_ENABLED: 'maybe',
    DSH_SESSION_BRIDGE_TELEGRAM_ENABLED: '1',
    DSH_SESSION_BRIDGE_TOKEN: '   ',
  }, { onWarn: (msg) => invalidWarnings.push(msg) })

  assert.deepEqual(invalidParsed, {
    http: {},
    telegram: { enabled: true },
  })
  assert.equal(invalidWarnings.length, 1)
  assert.match(invalidWarnings[0], /DSH_SESSION_BRIDGE_HTTP_ENABLED/)
})

test('readLocalConfig 区分 ENOENT 与格式异常', (t) => {
  const dir = makeTempDir(t)
  const missingWarnings = []
  assert.deepEqual(
    readLocalConfig(join(dir, 'missing.json'), (msg) => missingWarnings.push(msg)),
    {},
  )
  assert.equal(missingWarnings.length, 0)

  const brokenPath = join(dir, 'broken.json')
  writeFileSync(brokenPath, '{invalid json', 'utf8')
  const brokenWarnings = []
  assert.deepEqual(
    readLocalConfig(brokenPath, (msg) => brokenWarnings.push(msg)),
    {},
  )
  assert.equal(brokenWarnings.length, 1)

  const arrayPath = join(dir, 'array.json')
  writeFileSync(arrayPath, '[1, 2, 3]', 'utf8')
  const arrayWarnings = []
  assert.deepEqual(
    readLocalConfig(arrayPath, (msg) => arrayWarnings.push(msg)),
    {},
  )
  assert.equal(arrayWarnings.length, 1)
})

test('resolveConfig 遵循分层优先级并保留下层有效字段', (t) => {
  const dir = makeTempDir(t)
  const localPath = join(dir, LOCAL_CONFIG_FILENAME)
  writeFileSync(localPath, JSON.stringify({
    http: { enabled: true, token: 'local-http-token' },
    telegram: {
      enabled: true,
      token: '222:local-tg-token',
      allowedUserIds: ['200'],
      proxyMode: 'manual',
      proxy: 'http://127.0.0.1:7890',
      pollTimeoutSec: 25,
      maxMessageLength: 2048,
    },
  }), 'utf8')

  const env = {
    DSH_SESSION_BRIDGE_TOKEN: 'env-http-token',
    DSH_SESSION_BRIDGE_HTTP_ENABLED: 'false',
    DSH_SESSION_BRIDGE_TELEGRAM_TOKEN: '111:env-tg-token',
    DSH_SESSION_BRIDGE_TELEGRAM_ALLOWED_USER_IDS: '100',
    DSH_SESSION_BRIDGE_TELEGRAM_PROXY: 'http://127.0.0.1:9999',
  }

  // cordisConfig 中的空字符串不应覆盖 local 中已保存的 Token、proxy 与 allowedUserIds。
  const resolved = resolveConfig({
    cordisConfig: {
      http: { enabled: false, token: '' },
      telegram: { token: '   ', proxy: '', allowedUserIds: '' },
    },
    localPath,
    env,
  })

  assert.deepEqual(resolved, {
    http: {
      enabled: false,
      token: 'local-http-token',
    },
    telegram: {
      enabled: true,
      token: '222:local-tg-token',
      allowedUserIds: ['200'],
      proxyMode: 'manual',
      proxy: 'http://127.0.0.1:7890',
      pollTimeoutSec: 25,
      maxMessageLength: 2048,
    },
  })

  // cordisConfig 显式提供非空值与空数组时可覆盖下层配置。
  const overridden = resolveConfig({
    cordisConfig: {
      http: { token: 'cordis-token' },
      telegram: { allowedUserIds: [] },
    },
    localPath,
    env,
  })
  assert.equal(overridden.http.token, 'cordis-token')
  assert.deepEqual(overridden.telegram.allowedUserIds, [])
})

test('resolveConfig 校验并钳位数值参数与允许本地显式清空字段', (t) => {
  const dir = makeTempDir(t)
  const localPath = join(dir, LOCAL_CONFIG_FILENAME)
  saveLocalConfig(localPath, {
    http: { token: '' },
    telegram: { proxy: '', allowedUserIds: [], pollTimeoutSec: 120, maxMessageLength: 100 },
  })

  const warnings = []
  const resolved = resolveConfig({
    localPath,
    env: {
      DSH_SESSION_BRIDGE_TOKEN: 'env-token-should-be-cleared-by-local',
      DSH_SESSION_BRIDGE_TELEGRAM_PROXY: 'http://127.0.0.1:7890',
      DSH_SESSION_BRIDGE_TELEGRAM_ALLOWED_USER_IDS: '9001',
    },
    onWarn: (msg) => warnings.push(msg),
  })

  assert.equal(resolved.http.token, '')
  assert.equal(resolved.telegram.proxy, '')
  assert.deepEqual(resolved.telegram.allowedUserIds, [])
  assert.equal(resolved.telegram.pollTimeoutSec, 60)
  assert.equal(resolved.telegram.maxMessageLength, 500)
  assert.equal(warnings.length, 0)

  const invalidWarnings = []
  const invalidNumbers = resolveConfig({
    cordisConfig: {
      telegram: { pollTimeoutSec: -5, maxMessageLength: 'not-a-number' },
    },
    localPath: join(dir, 'none.json'),
    env: {},
    onWarn: (msg) => invalidWarnings.push(msg),
  })
  assert.equal(invalidNumbers.telegram.pollTimeoutSec, 30)
  assert.equal(invalidNumbers.telegram.maxMessageLength, 4096)
  assert.equal(invalidWarnings.length, 2)

  const capped = resolveConfig({
    cordisConfig: {
      telegram: { maxMessageLength: 9000 },
    },
    localPath: join(dir, 'none.json'),
    env: {},
  })
  assert.equal(capped.telegram.maxMessageLength, 4096)
})

test('saveLocalConfig 深度合并字段、移除旧顶层 token、设置 0600 权限并在异常时清理临时文件', (t) => {
  const dir = makeTempDir(t)
  const localPath = join(dir, LOCAL_CONFIG_FILENAME)
  writeFileSync(localPath, JSON.stringify({
    token: 'legacy-secret',
    telegram: {
      enabled: true,
      token: '123456:tg-secret',
      allowedUserIds: ['1001'],
      proxy: 'http://127.0.0.1:7890',
    },
  }), 'utf8')

  const saved = saveLocalConfig(localPath, {
    http: { enabled: false, token: undefined },
    telegram: { proxyMode: 'direct', proxy: '', allowedUserIds: [1002, '1003', 1002] },
  })

  assert.equal('token' in saved, false)
  assert.deepEqual(saved.http, { enabled: false, token: 'legacy-secret' })
  assert.deepEqual(saved.telegram, {
    enabled: true,
    token: '123456:tg-secret',
    allowedUserIds: ['1002', '1003'],
    proxyMode: 'direct',
    proxy: '',
  })

  const rawDisk = JSON.parse(readFileSync(localPath, 'utf8'))
  assert.equal('token' in rawDisk, false)
  assert.equal(statSync(localPath).mode & 0o777, 0o600)

  // 目标路径为已存在目录时 renameSync 失败，须抛出错误并删除临时文件。
  const failDir = join(dir, 'fail-target')
  mkdirSync(failDir)
  const dirPathAsFile = join(failDir, 'occupied')
  mkdirSync(dirPathAsFile)

  assert.throws(() => {
    saveLocalConfig(dirPathAsFile, { http: { token: 'should-fail' } })
  })
  assert.deepEqual(readdirSync(failDir), ['occupied'])
})

test('maskToken、sanitizeConfigForDisplay、redactSecrets 与启用判定行为正确', () => {
  assert.equal(maskToken(''), '')
  assert.equal(maskToken(null), '')
  assert.equal(maskToken('123456:ABCDEFGH'), '123456:ABCD***')
  assert.equal(maskToken('123456:ABCD'), '123456:***')
  assert.equal(maskToken('12345678'), '***')
  assert.equal(maskToken('123456789'), '1234***')

  const activeConfig = {
    http: { enabled: true, token: 'sk-http-secret-token' },
    telegram: {
      enabled: true,
      token: '987654:tg-secret-value',
      allowedUserIds: ['42'],
      proxy: 'http://127.0.0.1:7890',
      pollTimeoutSec: 30,
      maxMessageLength: 4096,
    },
  }
  assert.equal(isHttpActive(activeConfig), true)
  assert.equal(isTelegramActive(activeConfig), true)
  assert.equal(isHttpActive({ http: { enabled: true, token: '' } }), false)
  assert.equal(isTelegramActive({
    telegram: { enabled: true, token: '987654:tg-secret', allowedUserIds: [] },
  }), false)

  const display = sanitizeConfigForDisplay(activeConfig)
  assert.deepEqual(display, {
    http: {
      enabled: true,
      hasToken: true,
      tokenMask: 'sk-h***',
      active: true,
    },
    telegram: {
      enabled: true,
      hasToken: true,
      tokenMask: '987654:tg-s***',
      allowedUserIds: ['42'],
      proxyMode: 'system',
      proxy: 'http://127.0.0.1:7890',
      pollTimeoutSec: 30,
      maxMessageLength: 4096,
      active: true,
    },
  })
  assert.equal('token' in display.http, false)
  assert.equal('token' in display.telegram, false)

  const specialSecret = 'a+b*c?d[1].($tok)'
  const text = `prefix ${specialSecret} and abcd1234 and short=xyz`
  const redacted = redactSecrets(text, ['xyz', 'abcd', 'abcd1234', specialSecret])
  assert.equal(redacted, 'prefix [REDACTED] and [REDACTED] and short=xyz')
})

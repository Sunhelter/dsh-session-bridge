/**
 * 验证同源管理路由、补丁校验、16 KiB 请求上限、日志增量查询与 0600 本地配置持久化
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { apply } from '../index.js'
import {
  ADMIN_CONFIG_PATH,
  ADMIN_LOGS_PATH,
  createAdminRoutes,
  MAX_ADMIN_BODY_BYTES,
  validateAdminConfigPatch,
} from '../src/admin.js'
import { createLogBuffer } from '../src/core/logbuffer.js'

async function startRouteServer(t, routes) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const matched = routes.find((r) => r.kind === 'exact' && r.path === pathname)
    if (!matched) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    Promise.resolve(matched.handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function sendReq(baseUrl, path, { method = 'GET', body, rawBody } = {}) {
  const headers = {}
  let payload = rawBody
  if (payload === undefined && body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, headers: response.headers, json, text }
}

describe('validateAdminConfigPatch 配置补丁校验', () => {
  it('接受合法双分区补丁并规范化允许的用户 ID', () => {
    const patch = validateAdminConfigPatch({
      http: { enabled: true, token: '  http-secret-1234  ' },
      telegram: {
        enabled: true,
        token: '123456:tg-secret-token',
        allowedUserIds: '10001, 10002 10001',
        proxyMode: 'manual',
        proxy: 'http://127.0.0.1:7890',
        pollTimeoutSec: 30,
        maxMessageLength: 2048,
      },
    })
    assert.deepEqual(patch, {
      http: { enabled: true, token: 'http-secret-1234' },
      telegram: {
        enabled: true,
        token: '123456:tg-secret-token',
        allowedUserIds: ['10001', '10002'],
        proxyMode: 'manual',
        proxy: 'http://127.0.0.1:7890',
        pollTimeoutSec: 30,
        maxMessageLength: 2048,
      },
    })
  })

  it('忽略空字符串令牌并支持 clearToken 清空标记', () => {
    const ignored = validateAdminConfigPatch({
      http: { enabled: false, token: '   ' },
      telegram: { token: '' },
    })
    assert.deepEqual(ignored, {
      http: { enabled: false },
      telegram: {},
    })

    const cleared = validateAdminConfigPatch({
      http: { clearToken: true, token: 'should-ignore' },
      telegram: { clearToken: true },
    })
    assert.deepEqual(cleared, {
      http: { token: '' },
      telegram: { token: '' },
    })
  })

  it('非法代理、非数字用户 ID、含空白令牌或超限数值抛出 400 异常', () => {
    const invalidInputs = [
      null,
      [],
      { http: { token: 'bad token' } },
      { telegram: { proxyMode: 'auto' } },
      { telegram: { proxyMode: 'manual', proxy: '' } },
      { telegram: { proxy: 'https://example.com:8443' } },
      { telegram: { proxy: 'not-a-url' } },
      { telegram: { allowedUserIds: ['1001', 'abc'] } },
      { telegram: { pollTimeoutSec: 0 } },
      { telegram: { pollTimeoutSec: 61 } },
      { telegram: { pollTimeoutSec: 12.5 } },
      { telegram: { maxMessageLength: 499 } },
      { telegram: { maxMessageLength: 4097 } },
    ]
    for (const input of invalidInputs) {
      assert.throws(
        () => validateAdminConfigPatch(input),
        (err) => err?.statusCode === 400,
      )
    }
  })
})

describe('createAdminRoutes 同源管理路由', () => {
  it('注册 exact 路由且不声明 anonymous，并验证配置脱敏读写、方法与体积校验', async (t) => {
    const registered = []
    let currentCfg = {
      http: { enabled: true, token: 'http-plaintext-9999' },
      telegram: {
        enabled: false,
        token: '987654:tg-plaintext-abcd',
        allowedUserIds: ['1001'],
        proxy: '',
        pollTimeoutSec: 30,
        maxMessageLength: 4096,
      },
    }
    let saveCalls = 0

    const logBuffer = createLogBuffer({
      getSecrets: () => [currentCfg.http.token, currentCfg.telegram.token],
    })
    logBuffer.append('info', 'core', '启动完成')
    logBuffer.append('warn', 'http', `令牌检查：${currentCfg.http.token}`)
    logBuffer.append('info', 'telegram', '轮询就绪')

    const controller = createAdminRoutes({
      webServer: {
        register(def) {
          registered.push(def)
          return () => {}
        },
      },
      logBuffer,
      getConfig: () => currentCfg,
      onSaveConfig: async (patch) => {
        saveCalls += 1
        if (patch.http) currentCfg = { ...currentCfg, http: { ...currentCfg.http, ...patch.http } }
        if (patch.telegram) currentCfg = { ...currentCfg, telegram: { ...currentCfg.telegram, ...patch.telegram } }
      },
      getStatus: () => ({
        http: { enabled: currentCfg.http.enabled, active: Boolean(currentCfg.http.enabled && currentCfg.http.token) },
        telegram: { enabled: currentCfg.telegram.enabled, running: false, lastError: null },
      }),
    })

    const dispose = controller.start()
    t.after(dispose)

    assert.equal(registered.length, 2)
    assert.deepEqual(
      registered.map((r) => ({ kind: r.kind, path: r.path, auth: r.auth })),
      [
        { kind: 'exact', path: ADMIN_CONFIG_PATH, auth: undefined },
        { kind: 'exact', path: ADMIN_LOGS_PATH, auth: undefined },
      ],
    )

    const baseUrl = await startRouteServer(t, registered)

    const getRes = await sendReq(baseUrl, ADMIN_CONFIG_PATH)
    assert.equal(getRes.status, 200)
    assert.equal(getRes.json?.ok, true)
    assert.equal(getRes.json?.config?.http?.hasToken, true)
    assert.equal(getRes.json?.config?.http?.tokenMask, 'http***')
    assert.equal(getRes.json?.config?.telegram?.tokenMask, '987654:tg-p***')
    assert.equal(getRes.text.includes('http-plaintext-9999'), false)
    assert.equal(getRes.text.includes('tg-plaintext-abcd'), false)

    const postRes = await sendReq(baseUrl, ADMIN_CONFIG_PATH, {
      method: 'POST',
      body: {
        http: { enabled: true, token: 'new-http-secret-5678' },
        telegram: { pollTimeoutSec: 45, allowedUserIds: '2001,2002' },
      },
    })
    assert.equal(postRes.status, 200)
    assert.equal(saveCalls, 1)
    assert.equal(postRes.json?.config?.http?.tokenMask, 'new-***')
    assert.deepEqual(postRes.json?.config?.telegram?.allowedUserIds, ['2001', '2002'])
    assert.equal(postRes.json?.config?.telegram?.pollTimeoutSec, 45)
    assert.equal(postRes.text.includes('new-http-secret-5678'), false)

    const badPatch = await sendReq(baseUrl, ADMIN_CONFIG_PATH, {
      method: 'POST',
      body: { telegram: { pollTimeoutSec: 99 } },
    })
    assert.equal(badPatch.status, 400)
    assert.equal(badPatch.json?.ok, false)
    assert.equal(saveCalls, 1)

    const tooLarge = await sendReq(baseUrl, ADMIN_CONFIG_PATH, {
      method: 'POST',
      rawBody: JSON.stringify({ http: { token: 'a'.repeat(MAX_ADMIN_BODY_BYTES + 1) } }),
    })
    assert.equal(tooLarge.status, 400)
    assert.equal(tooLarge.json?.ok, false)

    const badMethodCfg = await sendReq(baseUrl, ADMIN_CONFIG_PATH, { method: 'DELETE' })
    assert.equal(badMethodCfg.status, 405)
    assert.equal(badMethodCfg.headers.get('allow'), 'GET, POST')

    const logsPage1 = await sendReq(baseUrl, `${ADMIN_LOGS_PATH}?after=0&limit=2`)
    assert.equal(logsPage1.status, 200)
    assert.equal(logsPage1.json?.entries?.length, 2)
    assert.equal(logsPage1.json?.entries?.[1]?.message.includes('[REDACTED]'), true)
    assert.equal(logsPage1.json?.status?.http?.enabled, true)
    assert.equal(logsPage1.json?.status?.telegram?.enabled, false)
    assert.equal(logsPage1.text.includes('http-plaintext-9999'), false)
    assert.equal(logsPage1.text.includes('tg-plaintext-abcd'), false)

    const logsPage2 = await sendReq(baseUrl, `${ADMIN_LOGS_PATH}?after=${logsPage1.json.seq}&limit=50`)
    assert.equal(logsPage2.status, 200)
    assert.equal(logsPage2.json?.entries?.length, 1)
    assert.equal(logsPage2.json?.entries?.[0]?.scope, 'telegram')

    const badLogsQuery = await sendReq(baseUrl, `${ADMIN_LOGS_PATH}?after=-1`)
    assert.equal(badLogsQuery.status, 400)

    const badMethodLogs = await sendReq(baseUrl, ADMIN_LOGS_PATH, { method: 'POST', body: {} })
    assert.equal(badMethodLogs.status, 405)
    assert.equal(badMethodLogs.headers.get('allow'), 'GET')
  })
})

describe('index.js apply 与本地配置 0600 持久化集成', () => {
  it('POST /admin/config 触发 0600 原子写入并保持密钥脱敏', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-sb-admin-'))
    const localPath = join(dir, 'session-bridge.local.json')
    const statePath = join(dir, 'state.json')
    const prevLocalEnv = process.env.DSH_SESSION_BRIDGE_LOCAL_CONFIG
    const prevStateEnv = process.env.DSH_SESSION_BRIDGE_STATE_PATH
    process.env.DSH_SESSION_BRIDGE_LOCAL_CONFIG = localPath
    process.env.DSH_SESSION_BRIDGE_STATE_PATH = statePath

    t.after(() => {
      if (prevLocalEnv === undefined) delete process.env.DSH_SESSION_BRIDGE_LOCAL_CONFIG
      else process.env.DSH_SESSION_BRIDGE_LOCAL_CONFIG = prevLocalEnv
      if (prevStateEnv === undefined) delete process.env.DSH_SESSION_BRIDGE_STATE_PATH
      else process.env.DSH_SESSION_BRIDGE_STATE_PATH = prevStateEnv
      rmSync(dir, { recursive: true, force: true })
    })

    const registered = []
    const cleanups = []
    t.after(() => {
      for (const fn of cleanups.reverse()) fn()
    })

    const ctx = {
      webServer: {
        register(def) {
          registered.push(def)
          return () => {}
        },
      },
      get: () => undefined,
      on: () => () => {},
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return cleanup
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    }

    apply(ctx, { telegram: { enabled: false } })
    const baseUrl = await startRouteServer(t, registered)

    const saveRes = await sendReq(baseUrl, ADMIN_CONFIG_PATH, {
      method: 'POST',
      body: {
        http: { enabled: true, token: 'persisted-http-token-2026' },
        telegram: { enabled: false, allowedUserIds: '3001, 3002', proxyMode: 'direct', pollTimeoutSec: 25 },
      },
    })

    assert.equal(saveRes.status, 200)
    assert.equal(saveRes.json?.ok, true)
    assert.equal(saveRes.json?.config?.http?.hasToken, true)
    assert.equal(saveRes.json?.config?.http?.tokenMask, 'pers***')
    assert.equal(saveRes.json?.config?.telegram?.proxyMode, 'direct')
    assert.equal(saveRes.text.includes('persisted-http-token-2026'), false)

    const mode = statSync(localPath).mode & 0o777
    assert.equal(mode, 0o600)
    const savedFile = JSON.parse(readFileSync(localPath, 'utf8'))
    assert.equal(savedFile.http.token, 'persisted-http-token-2026')
    assert.equal(savedFile.telegram.proxyMode, 'direct')
    assert.deepEqual(savedFile.telegram.allowedUserIds, ['3001', '3002'])
    assert.equal(savedFile.telegram.pollTimeoutSec, 25)
  })
})

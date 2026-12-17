/**
 * 验证 HTTP Bridge 适配器生命周期与插件入口装配清理行为
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import { apply, inject, name } from '../index.js'
import { createHttpAdapter, HTTP_PREFIX } from '../src/adapters/http/index.js'

function createHarnessCtx(services = {}) {
  const listeners = new Map()
  const effects = []
  const routes = []
  const logs = []

  const ctx = {
    logger: {
      info: (msg) => logs.push({ level: 'info', msg }),
      warn: (msg) => logs.push({ level: 'warn', msg }),
      error: (msg) => logs.push({ level: 'error', msg }),
    },
    webServer: {
      register(entry) {
        routes.push(entry)
        return () => {
          const idx = routes.indexOf(entry)
          if (idx >= 0) routes.splice(idx, 1)
        }
      },
    },
    get(serviceName) {
      return services[serviceName]
    },
    on(eventName, handler, options) {
      if (!listeners.has(eventName)) listeners.set(eventName, [])
      const item = { handler, options }
      listeners.get(eventName).push(item)
      return () => {
        const list = listeners.get(eventName)
        if (!list) return
        const idx = list.indexOf(item)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return cleanup
    },
  }

  return {
    ctx,
    routes,
    logs,
    listenerCount: (eventName) => (listeners.get(eventName) ?? []).length,
    disposeAllEffects() {
      for (const item of effects.splice(0, effects.length)) {
        if (typeof item.cleanup === 'function') item.cleanup()
      }
    },
  }
}

async function startRouteServer(t, routes) {
  const server = createServer((req, res) => {
    const matched = routes.find((r) => {
      if (r.kind === 'prefix') return req.url === r.path || req.url.startsWith(`${r.path}/`)
      return req.url === r.path
    })
    if (!matched) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(matched.handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

describe('createHttpAdapter', () => {
  it('按 prefix 与 anonymous 注册路由、支持幂等 start/dispose 与状态脱敏日志', () => {
    const registered = []
    let unregisterCount = 0
    const logs = []
    const secret = 'super-secret-http-token-12345'
    let config = { http: { enabled: true, token: secret } }

    const adapter = createHttpAdapter({
      webServer: {
        register(entry) {
          registered.push(entry)
          return () => {
            unregisterCount += 1
          }
        },
      },
      core: { listWorkspaces: () => [] },
      getConfig: () => config,
      logger: {
        info: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
    })

    assert.deepEqual(adapter.getStatus(), {
      enabled: true,
      active: true,
      hasToken: true,
      prefix: HTTP_PREFIX,
    })

    const dispose1 = adapter.start()
    const dispose2 = adapter.start()
    assert.equal(dispose1, dispose2)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].kind, 'prefix')
    assert.equal(registered[0].path, HTTP_PREFIX)
    assert.equal(registered[0].auth, 'anonymous')
    assert.equal(typeof registered[0].handler, 'function')

    config = { http: { enabled: false, token: '' } }
    assert.deepEqual(adapter.getStatus(), {
      enabled: false,
      active: false,
      hasToken: false,
      prefix: HTTP_PREFIX,
    })

    dispose1()
    adapter.dispose()
    assert.equal(unregisterCount, 1)
    assert.equal(logs.some((line) => line.includes(secret)), false)
  })
})

describe('插件入口 index.js 装配与清理', () => {
  it('导出规范元信息，装配底座与 HTTP 适配器并在清理时注销全部资源', async (t) => {
    assert.equal(name, 'session-bridge')
    assert.deepEqual(inject, ['webServer', 'agents'])

    const harness = createHarnessCtx({
      workspaceRegistry: {
        list: () => [{ id: 'w-1', title: 'proj', path: '/tmp/proj' }],
      },
      agents: { get: () => undefined },
    })

    apply(harness.ctx, { token: 'legacy-token-xyz', telegram: { enabled: false } })
    t.after(() => harness.disposeAllEffects())

    assert.equal(harness.routes.length, 3)
    const prefixRoute = harness.routes.find((r) => r.kind === 'prefix')
    assert.ok(prefixRoute)
    assert.equal(prefixRoute.path, HTTP_PREFIX)
    assert.equal(prefixRoute.auth, 'anonymous')
    assert.equal(
      harness.routes.filter((r) => r.kind === 'exact' && r.auth === undefined).length,
      2,
    )
    assert.equal(harness.listenerCount('agent/assistant-stream'), 1)
    assert.equal(harness.listenerCount('agent/error'), 1)
    assert.equal(harness.listenerCount('session/event'), 1)
    assert.equal(harness.listenerCount('user-questions/request'), 1)

    const baseUrl = await startRouteServer(t, harness.routes)

    const okRes = await fetch(`${baseUrl}${HTTP_PREFIX}/workspaces`, {
      headers: { authorization: 'Bearer legacy-token-xyz' },
    })
    assert.equal(okRes.status, 200)
    const okJson = await okRes.json()
    assert.deepEqual(okJson, {
      ok: true,
      workspaces: [{ id: 'w-1', title: 'proj', path: '/tmp/proj' }],
    })

    const badRes = await fetch(`${baseUrl}${HTTP_PREFIX}/workspaces`, {
      headers: { authorization: 'Bearer wrong-token' },
    })
    assert.equal(badRes.status, 401)
    assert.equal(harness.logs.some((item) => item.msg.includes('legacy-token-xyz')), false)

    harness.disposeAllEffects()
    assert.equal(harness.routes.length, 0)
    assert.equal(harness.listenerCount('agent/assistant-stream'), 0)
    assert.equal(harness.listenerCount('agent/error'), 0)
    assert.equal(harness.listenerCount('session/event'), 0)
    assert.equal(harness.listenerCount('user-questions/request'), 0)
  })

  it('http.enabled 为 false 时对外返回 503 并记录关闭提示', async (t) => {
    const harness = createHarnessCtx({
      workspaceRegistry: { list: () => [] },
    })
    apply(harness.ctx, { http: { enabled: false, token: 'ignored-when-disabled' }, telegram: { enabled: false } })
    t.after(() => harness.disposeAllEffects())

    const baseUrl = await startRouteServer(t, harness.routes)
    const res = await fetch(`${baseUrl}${HTTP_PREFIX}/workspaces`, {
      headers: { authorization: 'Bearer ignored-when-disabled' },
    })
    assert.equal(res.status, 503)
    assert.equal(harness.logs.some((item) => item.level === 'warn'), true)
  })
})

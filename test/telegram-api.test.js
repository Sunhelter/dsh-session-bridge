import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import {
  ConnectAgent,
  TelegramApi,
  TelegramError,
  createTelegramApi,
  parseProxyUrl,
  resolveEffectiveProxy,
  scrubBotToken,
} from '../src/adapters/telegram/api.js'

const TEST_TOKEN = '123456:ABC_secret-token_999'

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(`http://127.0.0.1:${addr.port}`)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      resolve(raw ? JSON.parse(raw) : {})
    })
    req.on('error', reject)
  })
}

test('parseProxyUrl 解析空值、合法 http 代理并拒绝非法协议或格式', () => {
  assert.equal(parseProxyUrl(), null)
  assert.equal(parseProxyUrl(null), null)
  assert.equal(parseProxyUrl(''), null)
  assert.equal(parseProxyUrl('   '), null)

  assert.deepEqual(parseProxyUrl('http://127.0.0.1:7890'), { host: '127.0.0.1', port: 7890 })
  assert.deepEqual(parseProxyUrl('  http://proxy.example.com  '), { host: 'proxy.example.com', port: 80 })

  assert.throws(() => parseProxyUrl('https://127.0.0.1:7890'), /http:\/\//)
  assert.throws(() => parseProxyUrl('socks5://127.0.0.1:1080'), /http:\/\//)
  assert.throws(() => parseProxyUrl('not-a-valid-url'), /http:\/\//)
  assert.throws(() => parseProxyUrl(12345), /http:\/\//)
})

test('resolveEffectiveProxy 支持直连、跟随系统与手工配置三种模式及 NO_PROXY 绕过', () => {
  const env = {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    HTTP_PROXY: 'http://127.0.0.1:7891',
  }
  assert.equal(resolveEffectiveProxy('http://127.0.0.1:8888', { proxyMode: 'manual', env, targetHost: 'api.telegram.org' }), 'http://127.0.0.1:8888')
  assert.throws(() => resolveEffectiveProxy('', { proxyMode: 'manual', env }), /手工配置/)
  assert.equal(resolveEffectiveProxy('http://127.0.0.1:8888', { proxyMode: 'system', env, targetHost: 'api.telegram.org' }), 'http://127.0.0.1:7890')
  assert.equal(resolveEffectiveProxy('', { proxyMode: 'system', env: { http_proxy: 'http://127.0.0.1:7891' }, targetHost: 'api.telegram.org' }), 'http://127.0.0.1:7891')
  assert.equal(resolveEffectiveProxy('', { proxyMode: 'system', env: { HTTPS_PROXY: 'socks5://127.0.0.1:1080', HTTP_PROXY: 'http://127.0.0.1:7890' } }), 'http://127.0.0.1:7890')
  assert.equal(resolveEffectiveProxy('', { proxyMode: 'system', env: { ...env, NO_PROXY: 'localhost, .telegram.org' }, targetHost: 'api.telegram.org' }), '')
  assert.equal(resolveEffectiveProxy('http://127.0.0.1:8888', { proxyMode: 'direct', env, targetHost: 'api.telegram.org' }), '')

  const apiSystem = new TelegramApi({ token: TEST_TOKEN, proxy: 'http://127.0.0.1:8888', proxyMode: 'system', env })
  assert.equal(apiSystem.proxyMode, 'system')
  assert.equal(apiSystem.proxy, 'http://127.0.0.1:7890')
  apiSystem.close()

  const apiDirect = new TelegramApi({ token: TEST_TOKEN, proxy: 'http://127.0.0.1:8888', proxyMode: 'direct', env })
  assert.equal(apiDirect.proxyMode, 'direct')
  assert.equal(apiDirect.proxy, '')
  apiDirect.close()

  const apiManualDefault = new TelegramApi({ token: TEST_TOKEN, proxy: 'http://127.0.0.1:8888', env })
  assert.equal(apiManualDefault.proxyMode, 'manual')
  assert.equal(apiManualDefault.proxy, 'http://127.0.0.1:8888')
  apiManualDefault.close()
})

test('scrubBotToken 脱敏路径与正文中的 Bot 令牌', () => {
  const input = `POST https://api.telegram.org/bot${TEST_TOKEN}/getMe failed token=${TEST_TOKEN}`
  const scrubbed = scrubBotToken(input, TEST_TOKEN)
  assert.equal(scrubbed.includes(TEST_TOKEN), false)
  assert.equal(scrubbed, 'POST https://api.telegram.org/bot[REDACTED]/getMe failed token=[REDACTED]')

  const otherTokenMsg = 'request /bot987654:XYZ_other-123/sendMessage failed'
  assert.equal(scrubBotToken(otherTokenMsg), 'request /bot[REDACTED]/sendMessage failed')
  assert.equal(scrubBotToken(null, TEST_TOKEN), '')
})

test('ConnectAgent 按 proxyUrl 缓存实例并在 CONNECT 拒连时销毁套接字且仅回调一次', async (t) => {
  const directA = ConnectAgent.getCached('')
  const directB = ConnectAgent.getCached('')
  assert.equal(directA, directB)
  assert.equal(directA.timeoutMs, 15_000)
  ConnectAgent.destroyCached('')

  const proxyServer = http.createServer()
  const sockets = new Set()
  proxyServer.on('connect', (req, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    socket.end()
  })
  const proxyUrl = await listenServer(proxyServer)
  t.after(async () => {
    ConnectAgent.destroyCached(proxyUrl)
    await closeServer(proxyServer)
  })

  const cachedA = ConnectAgent.getCached(proxyUrl)
  const cachedB = ConnectAgent.getCached(proxyUrl)
  assert.equal(cachedA, cachedB)
  assert.equal(cachedA.keepAlive, false)
  assert.equal(cachedA.maxSockets, 4)

  const agent = new ConnectAgent(proxyUrl, { timeoutMs: 1000 })
  let callbackCount = 0
  const err = await new Promise((resolve) => {
    agent.createConnection({ host: 'api.telegram.org', port: 443 }, (error) => {
      callbackCount += 1
      resolve(error)
    })
  })

  assert.equal(callbackCount, 1)
  assert.match(err.message, /HTTP 407/)
  agent.destroy()
})

test('ConnectAgent 在 CONNECT 超时时销毁隧道并触发 ETIMEDOUT', async (t) => {
  const openSockets = new Set()
  const hangingProxy = http.createServer()
  hangingProxy.on('connect', (req, socket) => {
    openSockets.add(socket)
    socket.on('close', () => openSockets.delete(socket))
    // 故意不回复任何响应头以触发连接超时。
  })
  const proxyUrl = await listenServer(hangingProxy)
  t.after(async () => {
    for (const sock of openSockets) sock.destroy()
    await closeServer(hangingProxy)
  })

  const agent = new ConnectAgent(proxyUrl, { timeoutMs: 40 })
  let callbackCount = 0
  const err = await new Promise((resolve) => {
    agent.createConnection({ host: 'api.telegram.org', port: 443 }, (error) => {
      callbackCount += 1
      resolve(error)
    })
  })

  assert.equal(callbackCount, 1)
  assert.equal(err.code, 'ETIMEDOUT')
  assert.match(err.message, /超时/)
  agent.destroy()
})

test('TelegramApi 覆盖全部 8 个方法传参、请求路径与响应解析', async (t) => {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req)
    calls.push({ method: req.method, url: req.url, body })
    const op = req.url.split('/').pop()
    const resultMap = {
      getMe: { id: 100, is_bot: true, username: 'bridge_bot' },
      getUpdates: [{ update_id: 11 }],
      setMyCommands: true,
      sendMessage: { message_id: 42, text: body.text },
      editMessageText: { message_id: body.message_id, text: body.text },
      deleteMessage: true,
      answerCallbackQuery: true,
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, result: resultMap[op] }))
  })
  const baseUrl = await listenServer(server)
  const api = createTelegramApi({ token: TEST_TOKEN, baseUrl })
  t.after(async () => {
    api.close()
    await closeServer(server)
  })

  assert.deepEqual(await api.getMe(), { id: 100, is_bot: true, username: 'bridge_bot' })
  assert.deepEqual(await api.getUpdates({ offset: 5, timeoutSec: 10, allowedUpdates: ['message'] }), [{ update_id: 11 }])
  assert.equal(await api.setMyCommands([{ command: 'new', description: '新建会话' }]), true)
  assert.deepEqual(await api.sendMessage(999, 'hello', { parse_mode: 'HTML' }), { message_id: 42, text: 'hello' })
  assert.deepEqual(await api.editMessageText(999, 42, 'updated'), { message_id: 42, text: 'updated' })
  assert.equal(await api.deleteMessage(999, 42), true)
  assert.equal(await api.answerCallbackQuery('cb-1', '已确认'), true)
  assert.equal(await api.answerCallbackQuery('cb-2'), true)

  assert.equal(calls.length, 8)
  for (const item of calls) {
    assert.equal(item.method, 'POST')
    assert.equal(item.url.startsWith(`/bot${TEST_TOKEN}/`), true)
  }
  assert.deepEqual(calls[1].body, { offset: 5, timeout: 10, allowed_updates: ['message'] })
  assert.deepEqual(calls[2].body, { commands: [{ command: 'new', description: '新建会话' }] })
  assert.deepEqual(calls[3].body, { chat_id: 999, text: 'hello', parse_mode: 'HTML' })
  assert.deepEqual(calls[4].body, { chat_id: 999, message_id: 42, text: 'updated' })
  assert.deepEqual(calls[5].body, { chat_id: 999, message_id: 42 })
  assert.deepEqual(calls[6].body, { callback_query_id: 'cb-1', text: '已确认' })
  assert.deepEqual(calls[7].body, { callback_query_id: 'cb-2' })
})

test('TelegramApi 对瞬断重试、getUpdates 不重试及 429 Retry-After 解析与脱敏', async (t) => {
  let sendAttempts = 0
  let updateAttempts = 0
  const server = http.createServer(async (req, res) => {
    const op = req.url.split('/').pop()
    if (op === 'sendMessage') {
      sendAttempts += 1
      if (sendAttempts <= 2) {
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { message_id: 7 } }))
      return
    }
    if (op === 'getUpdates') {
      updateAttempts += 1
      req.socket.destroy()
      return
    }
    if (op === 'editMessageText') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '15' })
      res.end(JSON.stringify({
        ok: false,
        error_code: 429,
        description: `Too Many Requests for /bot${TEST_TOKEN}/editMessageText`,
        parameters: { retry_after: 12 },
      }))
      return
    }
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error_code: 400, description: `Bad Request token=${TEST_TOKEN}` }))
  })

  const warnings = []
  const baseUrl = await listenServer(server)
  const api = new TelegramApi({
    token: TEST_TOKEN,
    baseUrl,
    retryDelaysMs: [10, 20, 30],
    logger: { warn: (msg) => warnings.push(msg) },
  })
  t.after(async () => {
    api.close()
    await closeServer(server)
  })

  const sent = await api.sendMessage(100, 'retry ok')
  assert.deepEqual(sent, { message_id: 7 })
  assert.equal(sendAttempts, 3)
  assert.equal(warnings.length, 2)
  assert.equal(warnings.some((w) => w.includes(TEST_TOKEN)), false)

  await assert.rejects(() => api.getUpdates({ timeoutSec: 1 }), (err) => !(err instanceof TelegramError))
  assert.equal(updateAttempts, 1)

  await assert.rejects(
    () => api.editMessageText(100, 7, 'rate limit'),
    (err) => {
      assert.equal(err instanceof TelegramError, true)
      assert.equal(err.code, 429)
      assert.equal(err.retryAfter, 12)
      assert.equal(err.method, 'editMessageText')
      assert.equal(err.message.includes(TEST_TOKEN), false)
      assert.equal(err.description.includes('/bot[REDACTED]/editMessageText'), true)
      return true
    },
  )

  await assert.rejects(
    () => api.getMe(),
    (err) => {
      assert.equal(err instanceof TelegramError, true)
      assert.equal(err.code, 400)
      assert.equal(err.retryAfter, undefined)
      assert.equal(err.message.includes(TEST_TOKEN), false)
      return true
    },
  )
})

test('TelegramApi.close 中止在途请求并拒绝后续调用', async (t) => {
  const heldResponses = []
  let requestArrivedResolve
  const requestArrived = new Promise((resolve) => {
    requestArrivedResolve = resolve
  })

  const server = http.createServer((req, res) => {
    heldResponses.push(res)
    requestArrivedResolve()
  })
  const baseUrl = await listenServer(server)
  const api = createTelegramApi({ token: TEST_TOKEN, baseUrl })
  t.after(async () => {
    for (const res of heldResponses) res.destroy()
    api.close()
    await closeServer(server)
  })

  const inflight = api.getUpdates({ timeoutSec: 30 })
  await requestArrived
  api.close()
  assert.equal(api.closed, true)

  await assert.rejects(() => inflight, /已关闭|Abort/)
  await assert.rejects(() => api.getMe(), /已关闭/)
})

test('TelegramApi 支持无参 AbortController.abort 与含令牌的只读 DOMException 脱敏', async (t) => {
  const heldResponses = []
  let requestArrivedResolve
  const requestArrived = new Promise((resolve) => {
    requestArrivedResolve = resolve
  })

  const server = http.createServer((req, res) => {
    heldResponses.push(res)
    requestArrivedResolve()
  })
  const baseUrl = await listenServer(server)
  const api = createTelegramApi({ token: TEST_TOKEN, baseUrl })
  t.after(async () => {
    for (const res of heldResponses) res.destroy()
    api.close()
    await closeServer(server)
  })

  const ac = new AbortController()
  const inflight = api.getUpdates({ timeoutSec: 30, signal: ac.signal })
  await requestArrived
  ac.abort()

  await assert.rejects(
    () => inflight,
    (err) => err instanceof Error && err.name === 'AbortError',
  )

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    () => api.getUpdates({ timeoutSec: 30, signal: preAborted.signal }),
    (err) => err instanceof Error && err.name === 'AbortError',
  )

  const reasonWithToken = new DOMException(`aborted /bot${TEST_TOKEN}/getUpdates`, 'AbortError')
  const tokenAc = new AbortController()
  tokenAc.abort(reasonWithToken)
  await assert.rejects(
    () => api.getUpdates({ timeoutSec: 30, signal: tokenAc.signal }),
    (err) => {
      assert.equal(err instanceof Error, true)
      assert.equal(err.name, 'AbortError')
      assert.equal(err.message.includes(TEST_TOKEN), false)
      assert.equal(err.message.includes('/bot[REDACTED]/getUpdates'), true)
      assert.equal(err.cause, reasonWithToken)
      return true
    },
  )
})

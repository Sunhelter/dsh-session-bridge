/**
 * 验证 HTTP Bridge 路由解析、请求校验、鉴权、6 条外部接口与全链路闭环
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import {
  createHttpRouter,
  HTTP_PREFIX,
  MAX_BODY_BYTES,
  MAX_MESSAGE_CHARS,
  parseRoutePath,
  verifyBearerToken,
} from '../src/adapters/http/routes.js'
import { getModelCatalog } from '../src/core/models.js'
import { createQuestionArbiter } from '../src/core/questions.js'
import { createSessionRunner } from '../src/core/runner.js'
import { createOrReuseSession, listWorkspaces, sessionExists } from '../src/core/sessions.js'

function createMockCtx(services = {}) {
  const handlers = new Map()
  return {
    get(name) {
      return services[name]
    },
    on(eventName, handler, options) {
      if (!handlers.has(eventName)) handlers.set(eventName, [])
      const entry = { handler, options }
      handlers.get(eventName).push(entry)
      return () => {
        const list = handlers.get(eventName)
        const idx = list ? list.indexOf(entry) : -1
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(eventName, ...args) {
      const list = [...(handlers.get(eventName) ?? [])]
      if (list.length === 0) return undefined
      let index = 0
      const dispatch = (...callArgs) => {
        const entry = list[index++]
        return entry ? entry.handler(...callArgs, () => dispatch(...callArgs)) : undefined
      }
      return dispatch(...args)
    },
  }
}

async function startTestServer(t, handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function requestJson(baseUrl, path, { method = 'GET', token, body, rawBody, headers = {} } = {}) {
  const reqHeaders = { ...headers }
  if (token !== undefined) reqHeaders.authorization = `Bearer ${token}`
  let payload = rawBody
  if (payload === undefined && body !== undefined) {
    reqHeaders['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, ...(payload !== undefined ? { body: payload } : {}) })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, headers: response.headers, json, text }
}

describe('HTTP 路由解析与 Bearer 校验工具', () => {
  it('parseRoutePath 剥离前缀并处理尾斜杠、单段参数与编码异常', () => {
    assert.equal(parseRoutePath('/plugins/session-bridge/workspaces')?.route, 'workspaces')
    assert.equal(parseRoutePath('/plugins/session-bridge/workspaces/')?.route, 'workspaces')
    assert.equal(parseRoutePath('/plugins/session-bridge/models?x=1')?.route, 'models')
    assert.equal(parseRoutePath('/plugins/session-bridge/sessions')?.route, 'sessions')

    const sessionMatch = parseRoutePath('/plugins/session-bridge/sessions/sess%201/?wait=5')
    assert.equal(sessionMatch?.route, 'session')
    assert.equal(sessionMatch?.sessionId, 'sess 1')
    assert.equal(sessionMatch?.searchParams.get('wait'), '5')

    assert.equal(parseRoutePath('/plugins/session-bridge/sessions/s-1/messages/')?.route, 'session-messages')
    assert.equal(parseRoutePath('/plugins/session-bridge/sessions/s-1/answer')?.route, 'session-answer')
    assert.equal(parseRoutePath('/plugins/session-bridge'), null)
    assert.equal(parseRoutePath('/plugins/session-bridge/'), null)
    assert.equal(parseRoutePath('/plugins/session-bridge-other/workspaces'), null)
    assert.equal(parseRoutePath('/plugins/session-bridge/sessions/a/b'), null)
    assert.equal(parseRoutePath('/workspaces', '/')?.route, 'workspaces')
    assert.equal(parseRoutePath('/plugins/session-bridge/sessions/%E0%A4%A')?.invalidEncoding, true)
  })

  it('verifyBearerToken 支持大小写不敏感 Bearer 方案并常量时间校验', () => {
    assert.equal(verifyBearerToken({ headers: { authorization: 'bearer secret-123' } }, 'secret-123'), true)
    assert.equal(verifyBearerToken({ headers: { authorization: 'Bearer  secret-123 ' } }, 'secret-123'), true)
    assert.equal(verifyBearerToken({ headers: { authorization: 'Basic secret-123' } }, 'secret-123'), false)
    assert.equal(verifyBearerToken({ headers: { authorization: 'Bearer wrong' } }, 'secret-123'), false)
    assert.equal(verifyBearerToken({ headers: {} }, 'secret-123'), false)
    assert.equal(verifyBearerToken({ headers: { authorization: 'Bearer anything' } }, ''), false)
  })
})

describe('HTTP 路由鉴权、方法与参数校验', () => {
  it('覆盖 503 未启用、401 鉴权失败、405 方法不符、404 与编码错误 400', async (t) => {
    let config = { http: { enabled: false, token: '' } }
    const baseUrl = await startTestServer(t, createHttpRouter({ core: { listWorkspaces: () => [] }, getConfig: () => config }))

    const disabledRes = await requestJson(baseUrl, `${HTTP_PREFIX}/workspaces`, { token: 'tok-1' })
    assert.equal(disabledRes.status, 503)
    assert.equal(disabledRes.json.ok, false)

    config = { http: { enabled: true, token: 'tok-1' } }

    const noAuth = await requestJson(baseUrl, `${HTTP_PREFIX}/workspaces`)
    assert.equal(noAuth.status, 401)
    assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer')

    const badAuth = await requestJson(baseUrl, `${HTTP_PREFIX}/workspaces`, { token: 'bad-tok' })
    assert.equal(badAuth.status, 401)
    assert.equal(badAuth.headers.get('www-authenticate'), 'Bearer')

    for (const [path, method, allow] of [
      [`${HTTP_PREFIX}/workspaces`, 'POST', 'GET'],
      [`${HTTP_PREFIX}/models`, 'DELETE', 'GET'],
      [`${HTTP_PREFIX}/sessions`, 'GET', 'POST'],
      [`${HTTP_PREFIX}/sessions/s-1`, 'POST', 'GET'],
      [`${HTTP_PREFIX}/sessions/s-1/messages`, 'GET', 'POST'],
      [`${HTTP_PREFIX}/sessions/s-1/answer`, 'GET', 'POST'],
    ]) {
      const res = await requestJson(baseUrl, path, { method, token: 'tok-1' })
      assert.equal(res.status, 405)
      assert.equal(res.headers.get('allow'), allow)
    }

    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/not-exist`, { token: 'tok-1' })).status, 404)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/%E0%A4%A`, { token: 'tok-1' })).status, 400)
  })

  it('校验 256 KiB 请求体上限、60000 字符上限、非法 JSON 与非法 model 不创建空会话', async (t) => {
    let createCalls = 0
    let observedWaitMs = null
    const core = {
      listWorkspaces: () => [],
      getModelCatalog: async () => ({ defaultModel: null, models: [] }),
      createOrReuseSession: async () => {
        createCalls += 1
        return { sessionId: 's-created', reused: false }
      },
      sessionExists: async () => true,
      runner: {
        sendMessage: async () => {
          throw new Error('投递失败')
        },
        waitForTurn: async (_id, opts) => {
          observedWaitMs = opts.timeoutMs
          return { sessionId: 's-1', turnId: 1, status: 'idle', reply: '', error: null, pendingQuestion: null, model: null, updatedAt: '2026-12-17T00:00:00.000Z' }
        },
        getSessionState: async () => null,
      },
      questions: { submitAnswer: () => ({}) },
    }
    const baseUrl = await startTestServer(t, createHttpRouter({
      core,
      getConfig: () => ({ http: { enabled: true, token: 'tok-1' } }),
      logger: { error() {} },
    }))

    const tooLargeBody = JSON.stringify({ workspaceId: 'w-1', message: 'a'.repeat(MAX_BODY_BYTES + 1) })
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, { method: 'POST', token: 'tok-1', rawBody: tooLargeBody })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, { method: 'POST', token: 'tok-1', rawBody: '{bad' })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, { method: 'POST', token: 'tok-1', rawBody: '[]' })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, { method: 'POST', token: 'tok-1', rawBody: 'null' })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, { method: 'POST', token: 'tok-1', body: { workspaceId: 'w-1', cwd: '/tmp', message: 'hi' } })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, { method: 'POST', token: 'tok-1', body: { workspaceId: 'w-1', message: 'x'.repeat(MAX_MESSAGE_CHARS + 1) } })).status, 400)

    const badModelRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, {
      method: 'POST',
      token: 'tok-1',
      body: { workspaceId: 'w-1', message: 'hi', model: { provider: 'deepseek' } },
    })
    assert.equal(badModelRes.status, 400)
    assert.equal(createCalls, 0)

    const sendFailRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, {
      method: 'POST',
      token: 'tok-1',
      body: { workspaceId: 'w-1', message: 'hi' },
    })
    assert.equal(sendFailRes.status, 500)
    assert.equal(sendFailRes.json.sessionId, 's-created')

    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1?wait=-1`, { token: 'tok-1' })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1?turnId=0`, { token: 'tok-1' })).status, 400)

    const clampWaitRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1?wait=120&turnId=1`, { token: 'tok-1' })
    assert.equal(clampWaitRes.status, 200)
    assert.equal(observedWaitMs, 60_000)

    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1/messages`, { method: 'POST', token: 'tok-1', body: { message: 'hello', mode: 'invalid' } })).status, 400)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1/answer`, { method: 'POST', token: 'tok-1', body: { questionId: '', answers: [] } })).status, 400)
  })
})

describe('HTTP 6 条接口全链路闭环与冷会话回退', () => {
  it('覆盖建会话、长轮询等待提问、409/404 区分、应答恢复、续发与冷会话回退', async (t) => {
    const activeAgents = new Map()
    const selectedModels = new Map()
    const persisted = new Map([
      [
        'cold-1',
        {
          header: { id: 'cold-1', updatedAt: '2026-12-17T05:00:00.000Z' },
          events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '历史末轮回复' }] } } }],
        },
      ],
    ])
    let lastAgentFollowup = null
    let pendingQuestionPromise = null

    const ctx = createMockCtx({
      workspaceRegistry: {
        list: () => [{ id: 'ws-1', title: 'demo', path: '/tmp/demo' }],
        get: (id) => (id === 'ws-1' ? { id: 'ws-1', sessionIds: ['s-1'] } : undefined),
        archivedSessionIds: [],
      },
      modelController: {
        catalog: async () => ({
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        }),
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      typertGateway: { hasLiveClient: () => false },
      sessionPersistence: {
        list: async () => [...persisted.values()].map((item) => ({ header: item.header })),
        stat: async (id) => (persisted.has(id) ? { header: persisted.get(id).header } : null),
        open: async (id) => (persisted.has(id) ? { read: async () => ({ events: persisted.get(id).events }), close: async () => {} } : null),
      },
      sessionProjections: { getProjectionsFromCache: () => ({ values: {} }) },
      sessionController: {
        create: async ({ workspaceId }) => {
          const id = workspaceId === 'ws-1' ? 's-1' : 's-cwd'
          if (!persisted.has(id)) persisted.set(id, { header: { id, updatedAt: '2026-12-17T06:00:00.000Z' }, events: [] })
          return { sessionId: id }
        },
        selectModel: async ({ sessionId, provider, model, reasoningEffort }) => {
          const next = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
          selectedModels.set(sessionId, next)
          return { selected: next }
        },
      },
      agents: {
        get: (id) => activeAgents.get(id),
        resume: async ({ resumeSessionId }) => {
          if (!persisted.has(resumeSessionId)) throw Object.assign(new Error('not found'), { statusCode: 404 })
          const agent = {
            id: resumeSessionId,
            status: 'idle',
            model: { current: async () => selectedModels.get(resumeSessionId) ?? { provider: 'deepseek', model: 'deepseek-chat' } },
            followup: async (msg) => {
              lastAgentFollowup = msg
              agent.status = 'running'
            },
            steer: async () => {},
          }
          activeAgents.set(resumeSessionId, agent)
          return { agent }
        },
      },
    })

    const runner = createSessionRunner(ctx)
    const questions = createQuestionArbiter(ctx, { runner, isTelegramActive: () => false })
    t.after(runner.start())
    t.after(questions.start())

    const core = {
      listWorkspaces: () => listWorkspaces(ctx),
      getModelCatalog: () => getModelCatalog(ctx),
      createOrReuseSession: (opts) => createOrReuseSession(ctx, opts),
      sessionExists: (id) => sessionExists(ctx, id),
      runner,
      questions,
    }
    const baseUrl = await startTestServer(t, createHttpRouter({ core, getConfig: () => ({ http: { enabled: true, token: 'tok-e2e' } }) }))

    const wsRes = await requestJson(baseUrl, `${HTTP_PREFIX}/workspaces`, { token: 'tok-e2e' })
    assert.equal(wsRes.status, 200)
    assert.deepEqual(wsRes.json.workspaces, [{ id: 'ws-1', title: 'demo', path: '/tmp/demo' }])

    const modelsRes = await requestJson(baseUrl, `${HTTP_PREFIX}/models`, { token: 'tok-e2e' })
    assert.equal(modelsRes.status, 200)
    assert.equal(modelsRes.json.defaultModel.model, 'deepseek-chat')
    assert.equal(modelsRes.json.models.length, 1)

    const coldRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/cold-1`, { token: 'tok-e2e' })
    assert.equal(coldRes.status, 200)
    assert.equal(coldRes.json.status, 'idle')
    assert.equal(coldRes.json.reply, '历史末轮回复')
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/no-such-id`, { token: 'tok-e2e' })).status, 404)

    const createRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions`, {
      method: 'POST',
      token: 'tok-e2e',
      body: { workspaceId: 'ws-1', message: '执行检查' },
    })
    assert.equal(createRes.status, 200)
    assert.deepEqual(createRes.json, { ok: true, sessionId: 's-1', turnId: 1, reused: false })
    assert.equal(lastAgentFollowup.content[0].text, '执行检查')

    ctx.emit('session/event', { id: 's-1' }, { type: 'turn/start', data: { turn: 1 } })
    const pollWaitQuestion = requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1?wait=5&turnId=1`, { token: 'tok-e2e' })
    await new Promise((resolve) => setTimeout(resolve, 15))

    pendingQuestionPromise = ctx.emit('user-questions/request', {
      agent: { id: 's-1' },
      wait: { callId: 'q-101' },
      questions: [{ id: 'env', question: '选择环境', options: [{ label: 'staging' }, { label: 'prod' }], multiSelect: false }],
    })

    const waitingRes = await pollWaitQuestion
    assert.equal(waitingRes.status, 200)
    assert.equal(waitingRes.json.status, 'waiting_question')
    assert.equal(waitingRes.json.pendingQuestion.questionId, 'q-101')

    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1/messages`, { method: 'POST', token: 'tok-e2e', body: { message: '等待时不可续发' } })).status, 409)

    const answerRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1/answer`, {
      method: 'POST',
      token: 'tok-e2e',
      body: { questionId: 'q-101', answers: { env: 'staging' } },
    })
    assert.equal(answerRes.status, 200)
    assert.deepEqual(answerRes.json, { ok: true, sessionId: 's-1', status: 'running' })
    assert.deepEqual(await pendingQuestionPromise, { answers: [{ id: 'env', selected: ['staging'] }] })

    const pollWaitIdle = requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1?wait=5&turnId=1`, { token: 'tok-e2e' })
    await new Promise((resolve) => setTimeout(resolve, 15))

    ctx.emit('agent/assistant-stream', { agent: { id: 's-1' }, frame: { type: 'start', attemptId: 'a-1' } })
    ctx.emit('agent/assistant-stream', { agent: { id: 's-1' }, frame: { type: 'chunk', attemptId: 'a-1', chunk: { type: 'text-delta', text: '全部检查通过。' } } })
    ctx.emit('agent/assistant-stream', { agent: { id: 's-1' }, frame: { type: 'end', attemptId: 'a-1', outcome: { kind: 'committed', eventType: 'assistant/message' } } })
    activeAgents.get('s-1').status = 'idle'
    ctx.emit('session/event', { id: 's-1' }, { type: 'turn/end', data: { turn: 1 } })

    const idleRes = await pollWaitIdle
    assert.equal(idleRes.status, 200)
    assert.equal(idleRes.json.status, 'idle')
    assert.equal(idleRes.json.reply, '全部检查通过。')

    const followupRes = await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1/messages`, {
      method: 'POST',
      token: 'tok-e2e',
      body: { message: '进入第二轮', mode: 'followup', model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } },
    })
    assert.equal(followupRes.status, 200)
    assert.deepEqual(followupRes.json, { ok: true, sessionId: 's-1', turnId: 2, status: 'running' })
    assert.equal(selectedModels.get('s-1').model, 'deepseek-reasoner')

    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/s-1/answer`, { method: 'POST', token: 'tok-e2e', body: { questionId: 'q-missing', answers: { env: 'staging' } } })).status, 409)
    assert.equal((await requestJson(baseUrl, `${HTTP_PREFIX}/sessions/no-such-session/answer`, { method: 'POST', token: 'tok-e2e', body: { questionId: 'q-missing', answers: { env: 'staging' } } })).status, 404)
  })
})

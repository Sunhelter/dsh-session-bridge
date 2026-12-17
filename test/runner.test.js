/**
 * 验证会话运行器状态机、宿主事件聚合与长轮询等待器行为
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSessionRunner, SessionRunner } from '../src/core/runner.js'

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
        if (!list) return
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(eventName, ...args) {
      for (const entry of [...(handlers.get(eventName) ?? [])]) {
        entry.handler(...args)
      }
    },
    listenerCount(eventName) {
      return (handlers.get(eventName) ?? []).length
    },
    getListenerOptions(eventName) {
      return (handlers.get(eventName) ?? []).map((item) => item.options)
    },
  }
}

describe('SessionRunner 生命周期与事件聚合', () => {
  it('幂等注册全局监听并在 dispose 时清理监听、观察者与等待器', async () => {
    const ctx = createMockCtx({
      sessions: new Map([['s-1', { readEvents: async () => [], deriveMessages: async () => [] }]]),
    })
    const runner = createSessionRunner(ctx)
    assert.ok(runner instanceof SessionRunner)

    const dispose1 = runner.start()
    const dispose2 = runner.start()
    assert.equal(dispose1, dispose2)
    assert.equal(ctx.listenerCount('agent/assistant-stream'), 1)
    assert.equal(ctx.listenerCount('agent/error'), 1)
    assert.equal(ctx.listenerCount('session/event'), 1)
    assert.deepEqual(ctx.getListenerOptions('session/event'), [{ global: true }])

    const observed = []
    runner.subscribe((evt) => observed.push(evt))
    ctx.emit('session/event', { id: 's-1' }, { type: 'turn/start', data: { turn: 1 } })

    const waitPromise = runner.waitForTurn('s-1', { turnId: 1, timeoutMs: 5000 })
    dispose1()

    const stateAfterDispose = await waitPromise
    assert.equal(stateAfterDispose.status, 'running')
    assert.equal(ctx.listenerCount('agent/assistant-stream'), 0)
    assert.equal(ctx.listenerCount('agent/error'), 0)
    assert.equal(ctx.listenerCount('session/event'), 0)

    ctx.emit('session/event', { id: 's-1' }, { type: 'turn/end', data: { turn: 1 } })
    assert.equal(observed.length, 1)
  })

  it('聚合流式文本增量并过滤 tool-call 与失败重试帧', () => {
    const ctx = createMockCtx()
    const runner = createSessionRunner(ctx, { logger: { warn() {} } })
    runner.start()

    const events = []
    runner.subscribe(() => {
      throw new Error('观察者异常不应中断状态机')
    })
    const unsub = runner.subscribe((evt) => events.push(evt))

    ctx.emit('session/event', { id: 's-1' }, { type: 'turn/start', data: { turn: 1 } })
    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'start', attemptId: 'a-tool', revision: 1 },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'chunk', attemptId: 'a-tool', chunk: { type: 'text-delta', text: '准备调用工具' } },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'chunk', attemptId: 'a-tool', chunk: { type: 'block-start', blockType: 'tool-call' } },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'end', attemptId: 'a-tool', outcome: { kind: 'committed', eventType: 'assistant/message' } },
    })
    assert.equal(runner.getSnapshot('s-1').reply, '')

    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'start', attemptId: 'a-retry' },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'chunk', attemptId: 'a-retry', chunk: { type: 'text-delta', text: '失败重试草稿' } },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { id: 's-1' },
      frame: { type: 'end', attemptId: 'a-retry', outcome: { kind: 'committed', eventType: 'assistant/attempt' } },
    })
    assert.equal(runner.getSnapshot('s-1').reply, '')

    ctx.emit('agent/assistant-stream', {
      agent: { session: { id: 's-1' } },
      frame: { type: 'start', attemptId: 'a-final' },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { session: { id: 's-1' } },
      frame: { type: 'chunk', attemptId: 'a-final', chunk: { type: 'text-delta', text: '第一段' } },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { session: { id: 's-1' } },
      frame: { type: 'chunk', attemptId: 'a-final', chunk: { type: 'text-delta', text: '第二段' } },
    })
    ctx.emit('agent/assistant-stream', {
      agent: { session: { id: 's-1' } },
      frame: { type: 'end', attemptId: 'a-final', outcome: { kind: 'abandoned' } },
    })
    assert.equal(runner.getSnapshot('s-1').reply, '第一段第二段')

    unsub()
    runner.dispose()
    assert.ok(events.some((e) => e.type === 'text-delta' && e.text === '第一段第二段'))
    assert.ok(events.some((e) => e.type === 'assistant-attempt-end' && e.text === '第一段第二段'))
  })

  it('正确处理定时任务、工具阶段、assistant/message 补全、旧回合过滤与错误状态', () => {
    const ctx = createMockCtx()
    const runner = createSessionRunner(ctx)
    runner.start()

    const events = []
    runner.subscribe((evt) => events.push(evt))

    ctx.emit('session/event', { id: 's-2' }, { type: 'turn/start', data: { turn: 2 } })
    ctx.emit('session/event', { id: 's-2' }, {
      type: 'user/message',
      data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '定时巡检' }] },
    })
    ctx.emit('session/event', { id: 's-2' }, {
      type: 'tool/call',
      data: { callId: 'c-1', name: 'bash', arguments: '{"cmd":"ls"}' },
    })
    ctx.emit('session/event', { id: 's-2' }, {
      type: 'tool/result',
      data: { message: { toolCallId: 'c-1' }, error: null },
    })
    ctx.emit('session/event', { id: 's-2' }, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'complete' } },
    })
    assert.equal(runner.getSnapshot('s-2').status, 'running')

    ctx.emit('session/event', { id: 's-2' }, {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '巡检完成' }] } },
    })
    ctx.emit('session/event', { id: 's-2' }, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'complete' } },
    })
    assert.equal(runner.getSnapshot('s-2').status, 'idle')
    assert.equal(runner.getSnapshot('s-2').reply, '巡检完成')

    ctx.emit('agent/error', { agent: { id: 's-2' }, error: new Error('模型超时') })
    assert.equal(runner.getSnapshot('s-2').status, 'error')
    assert.equal(runner.getSnapshot('s-2').error, '模型超时')

    ctx.emit('session/event', { id: 's-2' }, { type: 'turn/start', data: { turn: 3 } })
    ctx.emit('session/event', { id: 's-2' }, {
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'error', error: { message: '执行中止' } } },
    })
    assert.equal(runner.getSnapshot('s-2').status, 'error')
    assert.equal(runner.getSnapshot('s-2').error, '执行中止')

    assert.ok(events.some((e) => e.type === 'schedule-triggered' && e.text === '定时巡检'))
    assert.ok(events.some((e) => e.type === 'tool-call' && e.name === 'bash'))
    assert.ok(events.some((e) => e.type === 'tool-result' && e.callId === 'c-1'))
    runner.dispose()
  })
})

describe('ensureAgent 与 sendMessage', () => {
  it('按 agents.get -> resolveAgent -> agents.resume 顺序获取代理并处理缺失错误', async () => {
    await assert.rejects(
      () => createSessionRunner(createMockCtx()).ensureAgent('s-1'),
      (err) => err.statusCode === 503 && err.code === 'SERVICE_UNAVAILABLE',
    )

    const resolveErrCtx = createMockCtx({
      sessionController: { resolveAgent: async () => ({ error: new Error('Session not found') }) },
    })
    await assert.rejects(
      () => createSessionRunner(resolveErrCtx).ensureAgent('s-missing'),
      (err) => err.statusCode === 404 && err.code === 'NOT_FOUND',
    )

    const resumeCalls = []
    const resumeCtx = createMockCtx({
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      agents: {
        get: () => undefined,
        resume: async (args) => {
          resumeCalls.push(args)
          return { agent: { id: 's-cold', status: 'idle', followup() {}, steer() {} } }
        },
      },
    })
    const resumed = await createSessionRunner(resumeCtx).ensureAgent('s-cold')
    assert.equal(resumed.id, 's-cold')
    assert.deepEqual(resumeCalls, [
      { resumeSessionId: 's-cold', agentOptions: { provider: 'deepseek', model: 'deepseek-chat' } },
    ])
  })

  it('校验 sendMessage 参数、waiting_question 拦截、会话不存在 404 与投递分支', async () => {
    const runner = createSessionRunner(createMockCtx({
      sessionPersistence: { stat: async () => null },
    }))
    await assert.rejects(
      () => runner.sendMessage('', { message: 'hello' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => runner.sendMessage('s-1', { message: '   ' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => runner.sendMessage('s-1', { message: 'hi', mode: 'invalid' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => runner.sendMessage('s-missing', { message: 'hi' }),
      (err) => err.statusCode === 404 && err.code === 'NOT_FOUND',
    )

    runner.setWaitingQuestion('s-blocked', { questionId: 'q-1', questions: [] })
    await assert.rejects(
      () => runner.sendMessage('s-blocked', { message: '继续' }),
      (err) => err.statusCode === 409 && err.code === 'WAITING_QUESTION',
    )
  })

  it('不重复递增 pendingHostTurnStart 并在运行中 auto 模式走 steer', async () => {
    const delivered = []
    const modelCalls = []
    const agent = {
      id: 's-1',
      status: 'idle',
      followup(msg) {
        delivered.push({ method: 'followup', msg })
        agent.status = 'running'
        ctx.emit('session/event', { id: 's-1' }, { type: 'turn/start', data: { turn: 1 } })
      },
      steer(msg) {
        delivered.push({ method: 'steer', msg })
      },
    }
    const ctx = createMockCtx({
      agents: new Map([['s-1', agent]]),
      sessionController: {
        selectModel: async (payload) => {
          modelCalls.push(payload)
        },
      },
    })

    const runner = createSessionRunner(ctx)
    runner.start()

    const first = await runner.sendMessage('s-1', {
      message: '第一轮任务',
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      ownerAdapter: 'http',
    })
    assert.deepEqual(first, { sessionId: 's-1', turnId: 1, status: 'running' })
    assert.equal(modelCalls.length, 1)
    assert.equal(runner.getOwnerAdapter('s-1'), 'http')

    const second = await runner.sendMessage('s-1', { message: '补充指令' })
    assert.deepEqual(second, { sessionId: 's-1', turnId: 1, status: 'running' })
    assert.equal(delivered[0].method, 'followup')
    assert.equal(delivered[1].method, 'steer')
    runner.dispose()
  })
})

describe('getSessionState 与 waitForTurn', () => {
  it('支持冷会话历史回退读取与快照深拷贝隔离', async () => {
    const ctx = createMockCtx({
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      sessionPersistence: {
        stat: async (id) => ({ header: { id, updatedAt: '2026-12-17T01:00:00.000Z' } }),
        open: async () => ({
          read: async () => [
            { type: 'assistant/message', data: { message: { role: 'assistant', content: '历史回复' } } },
          ],
          close: async () => {},
        }),
      },
    })
    const runner = createSessionRunner(ctx)
    assert.equal(await runner.getSessionState(''), null)

    const coldState = await runner.getSessionState('s-cold')
    assert.deepEqual(coldState, {
      sessionId: 's-cold',
      turnId: 0,
      status: 'idle',
      reply: '历史回复',
      error: null,
      pendingQuestion: null,
      ownerAdapter: null,
      model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: null },
      updatedAt: '2026-12-17T01:00:00.000Z',
    })

    runner.setWaitingQuestion('s-q', { questionId: 'q-1', questions: [{ id: 'a', options: ['x'] }] })
    const snap = runner.getSnapshot('s-q')
    snap.pendingQuestion.questions[0].options.push('mutated')
    assert.deepEqual(runner.getSnapshot('s-q').pendingQuestion.questions[0].options, ['x'])
  })

  it('覆盖 waitForTurn 立即返回、唤醒、超时与状态恢复', async () => {
    const ctx = createMockCtx()
    const runner = createSessionRunner(ctx)
    runner.start()

    ctx.emit('session/event', { id: 's-wait' }, { type: 'turn/start', data: { turn: 1 } })
    const immediate = await runner.waitForTurn('s-wait', { timeoutMs: 0 })
    assert.equal(immediate.status, 'running')

    const waitingPromise = runner.waitForTurn('s-wait', { turnId: 1, timeoutMs: 90_000 })
    setTimeout(() => {
      runner.setWaitingQuestion('s-wait', { questionId: 'q-1', questions: [] })
    }, 10)
    const wokenByQuestion = await waitingPromise
    assert.equal(wokenByQuestion.status, 'waiting_question')

    runner.clearWaitingQuestion('s-wait', 'running')
    assert.equal(runner.getSnapshot('s-wait').status, 'running')

    const timeoutState = await runner.waitForTurn('s-wait', { turnId: 1, timeoutMs: 15 })
    assert.equal(timeoutState.status, 'running')

    const endPromise = runner.waitForTurn('s-wait', { turnId: 1, timeoutMs: 2000 })
    setTimeout(() => {
      ctx.emit('session/event', { id: 's-wait' }, { type: 'turn/end', data: { turn: 1 } })
    }, 10)
    const ended = await endPromise
    assert.equal(ended.status, 'idle')
    runner.dispose()
  })
})

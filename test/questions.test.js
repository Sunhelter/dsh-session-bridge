/**
 * 验证提问仲裁器多端归属裁决、题面规范化、作答校验与取消清理
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildHostAnswer,
  createQuestionArbiter,
  normalizeQuestionRequest,
  QuestionArbiter,
} from '../src/core/questions.js'
import { createSessionRunner } from '../src/core/runner.js'

function createMockCtx(services = {}) {
  let handlerEntry = null
  return {
    get(name) {
      return services[name]
    },
    on(eventName, handler, options) {
      if (eventName === 'user-questions/request') {
        handlerEntry = { handler, options }
      }
      return () => {
        if (handlerEntry?.handler === handler) handlerEntry = null
      }
    },
    async dispatchQuestion(request, next) {
      if (!handlerEntry) throw new Error('未注册 user-questions/request 监听')
      return handlerEntry.handler(request, next)
    },
    hasListener() {
      return Boolean(handlerEntry)
    },
    getListenerOptions() {
      return handlerEntry?.options
    },
  }
}

describe('normalizeQuestionRequest 与 buildHostAnswer', () => {
  it('正确规范化题面结构并提取选项标签', () => {
    const normalized = normalizeQuestionRequest('q-1', {
      questions: [
        {
          id: 'env',
          question: '选择目标环境',
          header: '部署',
          detail: '决定构建配置',
          intent: 'confirm',
          options: [{ label: 'staging', description: '预发' }, 'production'],
        },
        {
          prompt: '补充说明',
          multiSelect: true,
        },
      ],
    })

    assert.deepEqual(normalized, {
      questionId: 'q-1',
      questions: [
        {
          id: 'env',
          prompt: '选择目标环境',
          header: '部署',
          detail: '决定构建配置',
          options: ['staging', 'production'],
          multiSelect: false,
          intent: 'confirm',
        },
        {
          id: 'q-2',
          prompt: '补充说明',
          options: [],
          multiSelect: true,
        },
      ],
    })
  })

  it('校验并转换缺省、字符串、数组与对象等多种作答格式', () => {
    assert.throws(
      () => buildHostAnswer([], []),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ANSWER',
    )
    assert.throws(
      () => buildHostAnswer([], null),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ANSWER',
    )

    const questions = [
      { id: 'single', options: ['a', 'b'], multiSelect: false },
      { id: 'multi', options: ['x', 'y'], multiSelect: true },
      { id: 'free', options: [], multiSelect: false },
      { id: 'optional', options: ['opt'], multiSelect: false },
      { id: 'structured', options: ['s1'], multiSelect: false },
    ]

    assert.deepEqual(
      buildHostAnswer(questions, {
        single: 'a',
        multi: ['x', '补充项'],
        free: '自定义说明',
        optional: '',
        structured: { selected: ['s1'], custom: '附注' },
      }),
      {
        answers: [
          { id: 'single', selected: ['a'] },
          { id: 'multi', selected: ['x'], custom: '补充项' },
          { id: 'free', selected: [], custom: '自定义说明' },
          { id: 'optional', selected: [] },
          { id: 'structured', selected: ['s1'], custom: '附注' },
        ],
      },
    )

    assert.deepEqual(buildHostAnswer([{ id: 'q1', options: ['a'], multiSelect: false }], { q1: '自定义' }), {
      answers: [{ id: 'q1', selected: [], custom: '自定义' }],
    })

    assert.throws(
      () => buildHostAnswer([{ id: 'q1', options: ['a', 'b'], multiSelect: false }], { q1: ['a', 'b'] }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ANSWER',
    )
    assert.throws(
      () => buildHostAnswer([{ id: 'q1', options: ['a'], multiSelect: false }], { q1: { selected: 'a' } }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ANSWER',
    )
  })
})

describe('QuestionArbiter 归属仲裁与应答流转', () => {
  it('活跃 Web 客户端优先并在 NO_PROVIDER 时回落至桥接层认领', async () => {
    let liveClient = true
    let nextMode = 'resolve'
    const ctx = createMockCtx({
      typertGateway: { hasLiveClient: () => liveClient },
    })
    const runner = createSessionRunner(ctx)
    const arbiter = createQuestionArbiter(ctx, { runner })
    assert.ok(arbiter instanceof QuestionArbiter)

    const dispose1 = arbiter.start()
    const dispose2 = arbiter.start()
    assert.equal(dispose1, dispose2)
    assert.deepEqual(ctx.getListenerOptions(), { global: true, prepend: true })

    const webRes = await ctx.dispatchQuestion({ agent: { id: 's-web' }, questions: [] }, async () => {
      if (nextMode === 'resolve') return { answers: [{ id: 'q', selected: ['web'] }] }
      throw new Error('web internal error')
    })
    assert.deepEqual(webRes, { answers: [{ id: 'q', selected: ['web'] }] })

    nextMode = 'other-error'
    await assert.rejects(
      () => ctx.dispatchQuestion({ agent: { id: 's-web' }, questions: [] }, async () => {
        throw new Error('web internal error')
      }),
      /web internal error/,
    )

    runner.setOwnerAdapter('s-fallback', 'http')
    const pendingPromise = ctx.dispatchQuestion(
      {
        agent: { id: 's-fallback' },
        wait: { callId: 'call-fb' },
        questions: [{ id: 'choice', question: '确认继续？', options: [{ label: '是' }, { label: '否' }] }],
      },
      async () => {
        const err = new Error('no provider')
        err.code = 'NO_PROVIDER'
        throw err
      },
    )

    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(runner.getSnapshot('s-fallback').status, 'waiting_question')
    assert.equal(arbiter.getPendingQuestion('s-fallback').questionId, 'call-fb')

    const submitted = arbiter.submitAnswer('s-fallback', 'call-fb', { choice: '是' })
    assert.deepEqual(submitted, { sessionId: 's-fallback', questionId: 'call-fb', status: 'running' })
    assert.deepEqual(await pendingPromise, { answers: [{ id: 'choice', selected: ['是'] }] })
    assert.equal(arbiter.getPendingQuestion('s-fallback'), null)

    liveClient = false
    arbiter.dispose()
    assert.equal(ctx.hasListener(), false)
  })

  it('按 ownerAdapter 与 isTelegramActive 仲裁路由并支持回调派发与异常防悬空', async () => {
    const ctx = createMockCtx()
    const runner = createSessionRunner(ctx)
    let telegramActive = true
    const dispatches = []

    const arbiter = createQuestionArbiter(ctx, {
      runner,
      isTelegramActive: () => telegramActive,
      logger: { error() {} },
      onTelegramQuestion(payload) {
        dispatches.push(payload)
        if (payload.sessionId === 's-err') {
          return Promise.reject(new Error('telegram send failed'))
        }
        return undefined
      },
    })
    arbiter.start()

    const tgPromise = ctx.dispatchQuestion({
      agent: { session: { id: 's-tg' } },
      questions: [{ id: 'ok', question: '执行吗？', options: ['yes', 'no'] }],
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(dispatches.length, 1)
    assert.equal(dispatches[0].target, 'telegram')
    assert.equal(arbiter.listPendingQuestions().length, 1)
    dispatches[0].submit({ ok: 'yes' })
    assert.deepEqual(await tgPromise, { answers: [{ id: 'ok', selected: ['yes'] }] })

    await assert.rejects(
      () => ctx.dispatchQuestion({ agent: { id: 's-err' }, questions: [] }),
      /telegram send failed/,
    )
    assert.equal(arbiter.getPendingQuestion('s-err'), null)

    telegramActive = false
    const httpPromise = ctx.dispatchQuestion({
      agent: { id: 's-http' },
      wait: { callId: 'q-http' },
      questions: [{ id: 'p', question: '输入' }],
    })
    assert.equal(runner.getSnapshot('s-http').status, 'waiting_question')
    assert.throws(
      () => arbiter.submitAnswer('s-http', 'wrong-id', { p: 'x' }),
      (err) => err.statusCode === 409 && err.code === 'QUESTION_NOT_PENDING',
    )
    assert.throws(
      () => arbiter.submitAnswer('s-http', 'q-http', []),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ANSWER',
    )
    arbiter.submitAnswer('s-http', 'q-http', { p: '已完成' })
    assert.deepEqual(await httpPromise, { answers: [{ id: 'p', selected: [], custom: '已完成' }] })
    arbiter.dispose()
  })

  it('支持 AbortSignal 取消、同会话新提问替换与 dispose 统一拒绝', async () => {
    const ctx = createMockCtx()
    const runner = createSessionRunner(ctx)
    const closed = []
    const arbiter = createQuestionArbiter(ctx, {
      runner,
      onQuestionClosed: (info) => closed.push(info),
    })
    arbiter.start()

    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      () => ctx.dispatchQuestion({ agent: { id: 's-1' }, signal: preAborted.signal, questions: [] }),
      (err) => err.code === 'ABORTED',
    )

    const ac = new AbortController()
    const midFlight = ctx.dispatchQuestion({
      agent: { id: 's-2' },
      wait: { callId: 'q-abort' },
      signal: ac.signal,
      questions: [],
    })
    assert.equal(runner.getSnapshot('s-2').status, 'waiting_question')
    ac.abort()
    await assert.rejects(() => midFlight, (err) => err.code === 'ABORTED')
    assert.equal(runner.getSnapshot('s-2').status, 'running')

    const first = ctx.dispatchQuestion({ agent: { id: 's-3' }, wait: { callId: 'q-old' }, questions: [] })
    const second = ctx.dispatchQuestion({ agent: { id: 's-3' }, wait: { callId: 'q-new' }, questions: [] })
    await assert.rejects(() => first, (err) => err.code === 'QUESTION_CANCELLED')
    assert.equal(arbiter.getPendingQuestion('s-3').questionId, 'q-new')

    arbiter.dispose()
    await assert.rejects(() => second, (err) => err.code === 'ARBITER_DISPOSED')
    assert.equal(arbiter.listPendingQuestions().length, 0)
    assert.deepEqual(closed.map((item) => [item.questionId, item.reason]), [
      ['q-abort', 'aborted'],
      ['q-old', 'cancelled'],
      ['q-new', 'disposed'],
    ])
  })
})

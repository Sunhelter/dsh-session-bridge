import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHttpAdapter } from '../src/adapters/http/index.js'
import {
  MAX_EDIT_MS,
  RATE_LIMIT_FALLBACK_SEC,
  RATE_LIMIT_MARGIN_MS,
  STATUS_TICK_MS,
  createTelegramAdapter,
} from '../src/adapters/telegram/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeTempStatePath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sb-tg-adapter-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state.json')
}

function createFakeRunner() {
  const listeners = new Set()
  const sent = []
  return {
    sent,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    emit: (event) => {
      for (const fn of [...listeners]) fn(event)
    },
    setOwnerAdapter: () => {},
    sendMessage: async (sessionId, payload) => {
      sent.push({ sessionId, ...payload })
      return { sessionId, turnId: 1, status: 'running' }
    },
  }
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error('等待条件超时')
}

test('adapter 未启用时跳过轮询且不泄露令牌', (t) => {
  const statePath = makeTempStatePath(t)
  const logs = []
  const adapter = createTelegramAdapter({
    core: { runner: createFakeRunner() },
    getConfig: () => ({
      telegram: { enabled: false, token: '999:secret-token-xyz', allowedUserIds: ['101'] },
    }),
    statePath,
    logger: { info: (m) => logs.push(m) },
    apiFactory: () => { throw new Error('未启用时不应创建 API 实例') },
  })

  const dispose = adapter.start()
  assert.equal(adapter.start(), dispose)
  assert.deepEqual(adapter.getStatus(), {
    enabled: false,
    active: false,
    running: false,
    hasToken: true,
    allowedUserCount: 1,
    botUsername: null,
    lastError: null,
  })
  assert.equal(JSON.stringify(adapter.getStatus()).includes('secret-token-xyz'), false)
  assert.equal(logs.some((m) => m.includes('未启用或配置不完整')), true)
  assert.equal(RATE_LIMIT_FALLBACK_SEC, 5)
  assert.equal(RATE_LIMIT_MARGIN_MS, 2000)
  assert.equal(STATUS_TICK_MS, 1000)
  assert.equal(MAX_EDIT_MS, 5000)
  dispose()
})

test('adapter 401/409 立即停止轮询且不影响同进程 HTTP 适配器', async (t) => {
  for (const code of [401, 409]) {
    const statePath = makeTempStatePath(t)
    const errors = []
    let registeredRoute = null
    const httpAdapter = createHttpAdapter({
      webServer: {
        register: (route) => {
          registeredRoute = route
          return () => { registeredRoute = null }
        },
      },
      core: {},
      getConfig: () => ({ http: { enabled: true, token: 'http-token-123' } }),
    })
    httpAdapter.start()

    let pollCount = 0
    const adapter = createTelegramAdapter({
      core: { runner: createFakeRunner() },
      getConfig: () => ({
        telegram: { enabled: true, token: '123456:top-secret-token', allowedUserIds: ['101'] },
      }),
      statePath,
      logger: { error: (m) => errors.push(m), warn: () => {}, info: () => {} },
      apiFactory: () => ({
        getMe: async () => ({ username: 'test_bot' }),
        setMyCommands: async () => true,
        getUpdates: async () => {
          pollCount += 1
          const err = new Error(`请求 /bot123456:top-secret-token/getUpdates 失败`)
          err.code = code
          throw err
        },
        close: () => {},
      }),
    })

    adapter.start()
    await waitUntil(() => !adapter.getStatus().running)
    assert.equal(pollCount, 1)
    assert.equal(adapter.getStatus().lastError.includes('top-secret-token'), false)
    assert.equal(errors.some((m) => m.includes(String(code))), true)
    assert.equal(Boolean(registeredRoute), true)
    assert.equal(httpAdapter.getStatus().active, true)

    adapter.dispose()
    httpAdapter.dispose()
  }
})

test('adapter 处理 429 退避恢复轮询、更新 offset 并支持 restart 与 dispose 清理', async (t) => {
  const statePath = makeTempStatePath(t)
  const runner = createFakeRunner()
  let step = 0
  let closedCount = 0
  const receivedApiOpts = []
  let activeConfig = {
    telegram: { enabled: true, token: '111:token-a', allowedUserIds: ['101'], proxyMode: 'direct', pollTimeoutSec: 5 },
  }

  const adapter = createTelegramAdapter({
    core: { runner, sessionExists: async () => true },
    getConfig: () => activeConfig,
    statePath,
    apiFactory: (opts) => {
      receivedApiOpts.push(opts)
      return {
      getMe: async () => ({ username: step >= 3 ? 'bot_v2' : 'bot_v1' }),
      setMyCommands: async () => true,
      getUpdates: async ({ signal }) => {
        step += 1
        if (step === 1) {
          const err = new Error('Too Many Requests')
          err.code = 429
          err.retryAfter = 0.02
          throw err
        }
        if (step === 2) {
          return [{ update_id: 50, message: { chat: { id: 101 }, from: { id: 101 }, text: '/help' } }]
        }
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const abortErr = new Error('aborted')
            abortErr.name = 'AbortError'
            reject(abortErr)
          }, { once: true })
        })
      },
      sendMessage: async () => ({ message_id: 1 }),
      close: () => { closedCount += 1 },
    }
    },
  })

  adapter.start()
  await waitUntil(() => {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8')).offset === 51
    } catch {
      return false
    }
  })
  assert.equal(adapter.getStatus().botUsername, 'bot_v1')

  activeConfig = {
    telegram: { enabled: true, token: '111:token-b', allowedUserIds: ['101', '202'], pollTimeoutSec: 5 },
  }
  await adapter.restart()
  await waitUntil(() => adapter.getStatus().botUsername === 'bot_v2')
  assert.equal(adapter.getStatus().allowedUserCount, 2)
  assert.equal(closedCount >= 1, true)
  assert.equal(receivedApiOpts[0].proxyMode, 'direct')
  assert.equal(receivedApiOpts[1].proxyMode, 'system')

  adapter.dispose()
  assert.equal(adapter.getStatus().running, false)
})

test('adapter 驱动流式输出、状态条编辑清理与定时任务推送', async (t) => {
  const statePath = makeTempStatePath(t)
  writeFileSync(statePath, JSON.stringify({
    offset: 0,
    bindings: { 101: { sessionId: 'sess-chat', title: '对话', workspaceId: 'w1', workspaceTitle: 'W1', boundAt: '' } },
  }))

  const runner = createFakeRunner()
  const calls = []
  let seq = 0
  let editFailOnce = true

  const adapter = createTelegramAdapter({
    core: { runner },
    getConfig: () => ({
      telegram: { enabled: true, token: '222:stream-token', allowedUserIds: ['101', '202', 'not-int'] },
    }),
    statePath,
    apiFactory: () => ({
      getMe: async () => ({ username: 'stream_bot' }),
      setMyCommands: async () => true,
      getUpdates: async ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }, { once: true })
      }),
      sendMessage: async (chatId, text, extra = {}) => {
        seq += 1
        calls.push({ op: 'send', chatId: String(chatId), text, extra, id: seq })
        return { message_id: seq }
      },
      editMessageText: async (chatId, messageId, text) => {
        if (editFailOnce && text.startsWith('🫍 ')) {
          editFailOnce = false
          const err = new Error('message not found')
          err.code = 400
          throw err
        }
        calls.push({ op: 'edit', chatId: String(chatId), messageId, text })
        return true
      },
      deleteMessage: async (chatId, messageId) => {
        calls.push({ op: 'delete', chatId: String(chatId), messageId })
        const err = new Error('Bad Request: message to delete not found')
        err.code = 400
        throw err
      },
      close: () => {},
    }),
  })

  adapter.start()
  t.after(() => adapter.dispose())
  await waitUntil(() => adapter.getStatus().botUsername === 'stream_bot')

  // 对话回合：step-start -> tool-call (4个工具) -> attempt-tool-call -> text-delta -> turn-end。
  runner.emit({ type: 'turn-start', sessionId: 'sess-chat' })
  runner.emit({ type: 'step-start', sessionId: 'sess-chat' })
  for (const name of ['read', 'grep', 'edit', 'test']) {
    runner.emit({ type: 'tool-call', sessionId: 'sess-chat', name })
  }
  runner.emit({ type: 'attempt-tool-call', sessionId: 'sess-chat', attemptId: 'a1' })
  runner.emit({ type: 'text-delta', sessionId: 'sess-chat', attemptId: 'a1', delta: '中间文本', hasToolCall: true })
  runner.emit({ type: 'assistant-attempt-end', sessionId: 'sess-chat', attemptId: 'a1', hasToolCall: true })
  runner.emit({ type: 'text-delta', sessionId: 'sess-chat', attemptId: 'a2', delta: '最终回复第一句。', hasToolCall: false })
  runner.emit({ type: 'assistant-attempt-end', sessionId: 'sess-chat', attemptId: 'a2', hasToolCall: false })
  runner.emit({ type: 'turn-end', sessionId: 'sess-chat', status: 'idle' })

  await waitUntil(() => calls.some((c) => (c.op === 'send' || c.op === 'edit') && c.text?.includes('已完成（用时')))
  assert.equal(calls.some((c) => c.text?.includes('中间文本')), false)
  assert.equal(calls.some((c) => c.text === '🐳 最终回复第一句。'), true)
  assert.equal(calls.some((c) => c.op === 'delete' && c.chatId === '101'), true)

  // 验证 adapter.handleQuestion 与 handleQuestionClosed 转发。
  await adapter.handleQuestion({
    sessionId: 'sess-chat',
    questionId: 'q-fwd',
    normalized: { questions: [{ id: 'q1', prompt: '转发测试', options: ['确认'] }] },
    submit: async () => {},
  })
  assert.equal(calls.some((c) => c.op === 'send' && c.text?.includes('转发测试')), true)
  await adapter.handleQuestionClosed({ sessionId: 'sess-chat', questionId: 'q-fwd', reason: 'cancelled' })
  assert.equal(calls.some((c) => c.op === 'edit' && c.text?.includes('❔ 问题已取消')), true)

  // 定时任务回合（sess-cron）：不发状态条，仅推未绑定整数 userId 101/202 并附带 sw 页脚。
  runner.emit({ type: 'turn-start', sessionId: 'sess-cron' })
  runner.emit({ type: 'schedule-triggered', sessionId: 'sess-cron', text: '每日巡检报告' })
  runner.emit({ type: 'step-start', sessionId: 'sess-cron' })
  runner.emit({ type: 'text-delta', sessionId: 'sess-cron', attemptId: 'c1', delta: '巡检全部通过。', hasToolCall: false })
  runner.emit({ type: 'assistant-attempt-end', sessionId: 'sess-cron', attemptId: 'c1', hasToolCall: false })
  runner.emit({ type: 'turn-end', sessionId: 'sess-cron', status: 'idle' })

  await waitUntil(() => calls.filter((c) => c.op === 'send' && c.text === '⏰ 定时任务已结束：每日巡检报告').length === 2)
  assert.equal(calls.some((c) => c.chatId === 'not-int' && c.text?.includes('巡检全部通过')), false)
  assert.equal(calls.some((c) => c.chatId === 'not-int' && c.text?.includes('定时任务已结束')), false)
  const footerCall = calls.find((c) => c.op === 'send' && c.text?.startsWith('⏰ 定时任务已结束：'))
  assert.equal(footerCall.extra.reply_markup.inline_keyboard[0][0].callback_data, 'sw:sess-cron')
})

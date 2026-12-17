import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BOT_COMMANDS,
  PAGE_SIZE,
  createCommandHandler,
} from '../src/adapters/telegram/commands.js'

function createMockApi() {
  const calls = []
  let seq = 10
  return {
    calls,
    sendMessage: async (chatId, text, extra = {}) => {
      seq += 1
      calls.push({ op: 'sendMessage', chatId: String(chatId), text, extra, messageId: seq })
      return { message_id: seq }
    },
    editMessageText: async (chatId, messageId, text, extra = {}) => {
      calls.push({ op: 'editMessageText', chatId: String(chatId), messageId, text, extra })
      return true
    },
    answerCallbackQuery: async (id, text = '') => {
      calls.push({ op: 'answerCallbackQuery', id, text })
      return true
    },
  }
}

function createMockState(initial = {}) {
  const bindings = new Map(Object.entries(initial))
  return {
    getBinding: (chatId) => bindings.get(String(chatId)) ?? null,
    setBinding: (chatId, binding) => {
      const next = { ...binding, boundAt: '2026-01-01T00:00:00.000Z' }
      bindings.set(String(chatId), next)
      return next
    },
    deleteBinding: (chatId) => bindings.delete(String(chatId)),
  }
}

test('commands 白名单鉴权与 60 秒节流提示', async () => {
  const api = createMockApi()
  const state = createMockState()
  const handler = createCommandHandler({
    core: {},
    state,
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101'] } }),
  })

  await handler.handleMessage({ chat: { id: 999 }, from: { id: 999 }, text: '/start' })
  await handler.handleMessage({ chat: { id: 999 }, from: { id: 999 }, text: '/help' })
  assert.equal(api.calls.filter((c) => c.op === 'sendMessage').length, 1)
  assert.equal(api.calls[0].text, '无权限：当前机器人仅对白名单用户开放。')

  await handler.handleCallbackQuery({ id: 'cb-deny', from: { id: 999 }, message: { chat: { id: 999 }, message_id: 1 }, data: 'p:0' })
  assert.deepEqual(api.calls.at(-1), { op: 'answerCallbackQuery', id: 'cb-deny', text: '无权限' })
  handler.dispose()
})

test('commands 导出 7 条命令并处理 start/help/status/unbind 与未知命令', async () => {
  assert.equal(PAGE_SIZE, 10)
  assert.deepEqual(BOT_COMMANDS.map((c) => c.command), ['start', 'sessions', 'new', 'model', 'status', 'unbind', 'help'])

  const api = createMockApi()
  const state = createMockState({ 101: { sessionId: 's-1', title: '调试会话', workspaceId: 'w-1', workspaceTitle: '主仓库' } })
  let droppedChat = null
  const handler = createCommandHandler({
    core: {
      sessionExists: async (id) => id === 's-1',
      getSessionModel: async () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      runner: {
        getSessionState: async () => ({ status: 'idle', updatedAt: '2026-01-01T10:00:00Z' }),
      },
    },
    state,
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101'] } }),
    onDropBinding: (chatId) => { droppedChat = chatId },
  })

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/start@my_bot' })
  assert.equal(api.calls.at(-1).text.includes('调试会话'), true)

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/status' })
  assert.equal(api.calls.at(-1).text.includes('deepseek / deepseek-chat'), true)

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/help' })
  assert.equal(api.calls.at(-1).text.includes('/sessions'), true)

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/unknown' })
  assert.equal(api.calls.at(-1).text, '暂不支持 /unknown，发送 /help 查看可用命令。')

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/unbind' })
  assert.equal(droppedChat, '101')
  assert.equal(api.calls.at(-1).text, '已解除当前聊天的会话绑定。')

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/unbind' })
  assert.equal(api.calls.at(-1).text, '当前未绑定任何会话。')
  handler.dispose()
})

test('commands 处理工作区与会话分页、新建复用、模型切换缓存与问答委托', async () => {
  const api = createMockApi()
  const state = createMockState()
  const workspaces = Array.from({ length: 12 }, (_, i) => ({
    id: `ws-${i + 1}`,
    title: i === 0 ? '工作区'.repeat(30) : `项目 ${i + 1}`,
    path: `/repo/${i + 1}`,
  }))
  const sessions = Array.from({ length: 12 }, (_, i) => ({
    id: `sess-${i + 1}`,
    title: i === 0 ? '超长会话标题'.repeat(15) : `会话 ${i + 1}`,
    updatedAt: 1000 - i,
  }))
  const models = Array.from({ length: 12 }, (_, i) => ({
    provider: `p-${i + 1}`,
    providerName: `厂商${i + 1}`,
    model: `model-${i + 1}`,
    label: `模型 ${i + 1}`,
  }))

  let catalogCalls = 0
  let ownerUpdates = []
  let selectedModel = null
  let cardCallbacks = []
  let renderedPending = []

  const handler = createCommandHandler({
    core: {
      listWorkspaces: () => workspaces,
      getWorkspace: (id) => workspaces.find((w) => w.id === id),
      listWorkspaceSessions: async () => sessions,
      createOrReuseSession: async ({ workspaceId }) => ({ sessionId: `new-${workspaceId}`, reused: false }),
      sessionExists: async (id) => id.startsWith('sess-') || id.startsWith('new-'),
      getSessionMetadata: async (id) => ({ title: `标题-${id}`, workspaceId: 'ws-1' }),
      getModelCatalog: async () => {
        catalogCalls += 1
        return { models }
      },
      getSessionModel: async () => ({ provider: 'p-1', model: 'model-1' }),
      selectSessionModel: async (sid, sel) => {
        selectedModel = { sid, ...sel }
        return sel
      },
      runner: {
        setOwnerAdapter: (sid, adapter) => ownerUpdates.push({ sid, adapter }),
      },
    },
    state,
    cards: {
      renderPendingForChat: async (chatId, sid) => renderedPending.push({ chatId, sid }),
      handleCallback: async (q, data) => cardCallbacks.push({ id: q.id, data }),
      consumeText: async () => false,
    },
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101'] } }),
  })

  // /sessions 与分页翻页 p:1 / b。
  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/sessions' })
  const wsPage0 = api.calls.at(-1)
  assert.equal(wsPage0.extra.reply_markup.inline_keyboard[0][0].text.length <= 60, true)
  assert.equal(wsPage0.extra.reply_markup.inline_keyboard.at(-1)[0].callback_data, 'p:1')

  await handler.handleCallbackQuery({ id: 'q1', from: { id: 101 }, message: { chat: { id: 101 }, message_id: wsPage0.messageId }, data: 'p:1' })
  assert.equal(api.calls.findLast((c) => c.op === 'editMessageText').text.includes('第 2 / 2 页'), true)

  // 会话列表 w:ws-1:0 与 w:ws-1:1，含返回按钮 p:0。
  await handler.handleCallbackQuery({ id: 'q2', from: { id: 101 }, message: { chat: { id: 101 }, message_id: wsPage0.messageId }, data: 'w:ws-1:0' })
  const sessKeyboard = api.calls.findLast((c) => c.op === 'editMessageText').extra.reply_markup.inline_keyboard
  assert.equal(sessKeyboard[0][0].text.length <= 40, true)
  assert.equal(sessKeyboard.at(-1)[0].callback_data, 'p:0')

  // 点击切换会话 sw:sess-2。
  await handler.handleCallbackQuery({ id: 'q3', from: { id: 101 }, message: { chat: { id: 101 }, message_id: wsPage0.messageId }, data: 'sw:sess-2' })
  assert.equal(state.getBinding('101').sessionId, 'sess-2')
  assert.deepEqual(ownerUpdates.at(-1), { sid: 'sess-2', adapter: 'telegram' })
  assert.deepEqual(renderedPending.at(-1), { chatId: '101', sid: 'sess-2' })

  // /new 与 nw:ws-2。
  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/new' })
  const newMsgId = api.calls.at(-1).messageId
  await handler.handleCallbackQuery({ id: 'q4', from: { id: 101 }, message: { chat: { id: 101 }, message_id: newMsgId }, data: 'np:1' })
  await handler.handleCallbackQuery({ id: 'q5', from: { id: 101 }, message: { chat: { id: 101 }, message_id: newMsgId }, data: 'nw:ws-2' })
  assert.equal(state.getBinding('101').sessionId, 'new-ws-2')

  // /model、翻页 mp:1 命中缓存、选择 m:11。
  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '/model' })
  const modelMsgId = api.calls.at(-1).messageId
  assert.equal(catalogCalls, 1)
  await handler.handleCallbackQuery({ id: 'q6', from: { id: 101 }, message: { chat: { id: 101 }, message_id: modelMsgId }, data: 'mp:1' })
  assert.equal(catalogCalls, 1)
  await handler.handleCallbackQuery({ id: 'q7', from: { id: 101 }, message: { chat: { id: 101 }, message_id: modelMsgId }, data: 'm:11' })
  assert.deepEqual(selectedModel, { sid: 'new-ws-2', provider: 'p-12', model: 'model-12' })

  // qa:* 委托 cards.handleCallback。
  await handler.handleCallbackQuery({ id: 'q8', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 99 }, data: 'qa:t:0:0' })
  assert.deepEqual(cardCallbacks, [{ id: 'q8', data: 'qa:t:0:0' }])
  handler.dispose()
})

test('commands 文本入口处理未绑定、失效绑定清理、正常投递与提问冲突', async () => {
  const api = createMockApi()
  const state = createMockState()
  const sentMessages = []
  let existing = new Set(['s-valid'])
  let waitingErr = false
  let pendingRenders = 0

  const handler = createCommandHandler({
    core: {
      sessionExists: async (id) => existing.has(id),
      getBusyEnterMode: () => 'steer',
      runner: {
        sendMessage: async (sid, payload) => {
          if (waitingErr) {
            const err = new Error('存在待回答提问')
            err.code = 'WAITING_QUESTION'
            throw err
          }
          sentMessages.push({ sid, ...payload })
        },
      },
    },
    state,
    cards: {
      consumeText: async () => false,
      renderPendingForChat: async () => { pendingRenders += 1 },
    },
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101'] } }),
  })

  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '你好' })
  assert.equal(api.calls.at(-1).text, '尚未绑定会话，请先发送 /sessions 选择工作区和会话。')

  // 失效绑定自动解绑。
  state.setBinding('101', { sessionId: 's-missing', title: '已删' })
  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '继续' })
  assert.equal(state.getBinding('101'), null)
  assert.equal(api.calls.at(-1).text.includes('已自动解除绑定'), true)

  // 有效绑定正常投递与 WAITING_QUESTION 重绘。
  state.setBinding('101', { sessionId: 's-valid', title: '有效' })
  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '执行检查' })
  assert.deepEqual(sentMessages, [{ sid: 's-valid', message: '执行检查', mode: 'steer', ownerAdapter: 'telegram' }])

  waitingErr = true
  await handler.handleMessage({ chat: { id: 101 }, from: { id: 101 }, text: '再发一条' })
  assert.equal(pendingRenders, 1)
  assert.equal(api.calls.at(-1).text, '当前会话存在待回答提问，请先完成提问卡片。')
  handler.dispose()
})

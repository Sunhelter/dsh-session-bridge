import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CARD_TEXT_LIMIT,
  OPTION_LABEL_LIMIT,
  createQuestionCards,
} from '../src/adapters/telegram/cards.js'

function createMockApi() {
  const calls = []
  let seq = 100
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
    findChatsBySession: (sessionId) => [...bindings.entries()].filter(([, v]) => v.sessionId === sessionId).map(([k]) => k),
    drop: (chatId) => bindings.delete(String(chatId)),
  }
}

test('cards 渲染单选多题卡片、通知未绑定用户并在作答结束后同步关闭视图', async () => {
  const api = createMockApi()
  const state = createMockState({ 101: { sessionId: 'sess-1', title: '调试任务' } })
  const statusChanges = []
  const submitted = []
  let cards

  cards = createQuestionCards({
    state,
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101', '202'] } }),
    onStatusChange: (chatId, status) => statusChanges.push({ chatId, status }),
    dropBinding: (chatId) => state.drop(chatId),
  })

  await cards.handleQuestion({
    sessionId: 'sess-1',
    questionId: 'q-req-1',
    request: {
      questions: [
        {
          id: 'step1',
          header: '环境确认',
          question: '请选择部署目标',
          detail: '将影响配置文件生成',
          options: [
            { label: '测试环境', description: '用于集成验证' },
            { label: '生产环境', description: '面向正式流量' },
          ],
        },
        {
          id: 'step2',
          question: '补充说明',
          options: [],
        },
      ],
    },
    submit: async (answers) => {
      submitted.push(answers)
      await cards.onClosed({ sessionId: 'sess-1', questionId: 'q-req-1', reason: 'answered' })
    },
  })

  assert.deepEqual(statusChanges, [{ chatId: '101', status: 'waiting_question' }])
  const cardSend = api.calls.find((c) => c.op === 'sendMessage' && c.chatId === '101')
  assert.equal(cardSend.text.includes('会话：调试任务'), true)
  assert.equal(cardSend.text.includes('第 1 / 2 题'), true)
  assert.equal(cardSend.text.includes('环境确认'), true)
  assert.equal(cardSend.text.includes('- 测试环境：用于集成验证'), true)
  assert.equal(cardSend.extra.reply_markup.inline_keyboard[0][0].callback_data, 'qa:t:0:0')

  const noticeSend = api.calls.find((c) => c.op === 'sendMessage' && c.chatId === '202')
  assert.equal(noticeSend.text, '当前有会话等待回答，点击下方按钮可切换并处理。')
  assert.equal(noticeSend.extra.reply_markup.inline_keyboard[0][0].callback_data, 'sw:sess-1')

  // 第 1 题未点击「其他…」直接发文本应拦截提示。
  const intercepted = await cards.consumeText('101', '直接文本')
  assert.equal(intercepted, true)
  assert.equal(submitted.length, 0)
  assert.equal(api.calls.at(-1).text.includes('请先点击上方选项'), true)

  // 点击第 1 题选项进入第 2 题（无选项题）。
  await cards.handleCallback({ id: 'cb-1', from: { id: 101 }, message: { chat: { id: 101 }, message_id: cardSend.messageId } }, 'qa:t:0:0')
  const editNext = api.calls.filter((c) => c.op === 'editMessageText' && c.chatId === '101').at(-1)
  assert.equal(editNext.text.includes('第 2 / 2 题'), true)

  // 第 2 题无选项，直接发文本提交全部答案。
  const accepted = await cards.consumeText('101', '无特殊要求')
  assert.equal(accepted, true)
  assert.deepEqual(submitted, [{ step1: { selected: ['测试环境'] }, step2: { selected: [], custom: '无特殊要求' } }])

  const closedCard = api.calls.filter((c) => c.op === 'editMessageText' && c.chatId === '101').at(-1)
  assert.equal(closedCard.text.endsWith('✅ 已回答'), true)
  assert.deepEqual(closedCard.extra.reply_markup.inline_keyboard, [])

  const closedNotice = api.calls.find((c) => c.op === 'editMessageText' && c.chatId === '202')
  assert.deepEqual(closedNotice.extra.reply_markup.inline_keyboard, [])
  cards.dispose()
})

test('cards 支持多选切换、空选拦截、自定义回答与超长标签截断', async () => {
  const api = createMockApi()
  const state = createMockState({ 101: { sessionId: 'sess-2', title: '多选任务' } })
  const submitted = []
  const cards = createQuestionCards({
    state,
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101'] } }),
  })

  const longLabel = '选项'.repeat(50)
  await cards.handleQuestion({
    sessionId: 'sess-2',
    questionId: 'q-2',
    normalized: {
      questions: [
        { id: 'm1', prompt: '选择模块', options: [longLabel, '日志'], multiSelect: true },
        { id: 'c1', prompt: '输入备注', options: ['跳过'] },
      ],
    },
    submit: async (answers) => submitted.push(answers),
  })

  const msgId = api.calls[0].messageId
  const firstBtnText = api.calls[0].extra.reply_markup.inline_keyboard[0][0].text
  assert.equal(firstBtnText.startsWith('☐ '), true)
  assert.equal(firstBtnText.length <= OPTION_LABEL_LIMIT, true)

  // 未选任何项确认应提示至少需要选择一项。
  await cards.handleCallback({ id: 'cb-empty', from: { id: 101 }, message: { chat: { id: 101 }, message_id: msgId } }, 'qa:k:0')
  assert.equal(api.calls.at(-1).text, '至少需要选择一项')

  // 勾选第 2 项再确认。
  await cards.handleCallback({ id: 'cb-t1', from: { id: 101 }, message: { chat: { id: 101 }, message_id: msgId } }, 'qa:t:0:1')
  const toggled = api.calls.filter((c) => c.op === 'editMessageText').at(-1)
  assert.equal(toggled.extra.reply_markup.inline_keyboard[1][0].text, '☑ 日志')
  await cards.handleCallback({ id: 'cb-k', from: { id: 101 }, message: { chat: { id: 101 }, message_id: msgId } }, 'qa:k:0')

  // 第 2 题点击「其他…」后输入自定义文本。
  await cards.handleCallback({ id: 'cb-o', from: { id: 101 }, message: { chat: { id: 101 }, message_id: msgId } }, 'qa:o:1')
  assert.equal(api.calls.at(-1).text, '请直接发送文本作为该题的回答。')
  assert.equal(await cards.consumeText('101', '自定义备注'), true)
  assert.deepEqual(submitted, [{ m1: { selected: ['日志'] }, c1: { selected: [], custom: '自定义备注' } }])
  assert.equal(CARD_TEXT_LIMIT, 3800)
  cards.dispose()
})

test('cards 暂不处理仅解绑不拒答，且支持切回恢复与外部取消同步', async () => {
  const api = createMockApi()
  const state = createMockState({ 101: { sessionId: 'sess-3', title: '切回任务' } })
  let cancelled = false
  let dropped = false
  const cards = createQuestionCards({
    core: {
      questions: {
        getPendingQuestion: (sid) => (sid === 'sess-fallback' ? { questionId: 'qf', questions: [{ prompt: '待确认项' }] } : null),
      },
    },
    state,
    getApi: () => api,
    getConfig: () => ({ telegram: { allowedUserIds: ['101', '202'] } }),
    dropBinding: async (chatId) => {
      dropped = true
      state.drop(chatId)
    },
  })

  await cards.handleQuestion({
    sessionId: 'sess-3',
    questionId: 'q-3',
    normalized: { questions: [{ id: 'q1', prompt: '继续执行？', options: ['是', '否'] }] },
    submit: async () => {},
    cancel: () => { cancelled = true },
  })

  const msgId = api.calls.find((c) => c.op === 'sendMessage' && c.chatId === '101').messageId
  await cards.handleCallback({ id: 'cb-x', from: { id: 101 }, message: { chat: { id: 101 }, message_id: msgId } }, 'qa:x:0')
  assert.equal(dropped, true)
  assert.equal(cancelled, false)
  const deferEdit = api.calls.find((c) => c.op === 'editMessageText' && c.chatId === '101')
  assert.equal(deferEdit.text, '已解除绑定，提问仍保持挂起。')
  assert.deepEqual(deferEdit.extra.reply_markup.inline_keyboard, [])

  // 其他用户切换绑定到此会话时重绘卡片，随后外部取消同步关闭。
  assert.equal(await cards.renderPendingForChat('202', 'sess-3'), true)
  const card202 = api.calls.filter((c) => c.op === 'sendMessage' && c.chatId === '202').at(-1)
  await cards.onClosed({ sessionId: 'sess-3', questionId: 'q-3', reason: 'cancelled' })
  const cancelledEdit = api.calls.find((c) => c.op === 'editMessageText' && c.chatId === '202' && c.messageId === card202.messageId)
  assert.equal(cancelledEdit.text.endsWith('❔ 问题已取消'), true)

  // 无内存挂起但仲裁器存在待回答时也展示回退提示。
  assert.equal(await cards.renderPendingForChat('101', 'sess-fallback'), true)
  assert.equal(api.calls.at(-1).text.includes('待确认项'), true)
  assert.equal(await cards.consumeText('101', '普通文本'), false)
  cards.dispose()
})

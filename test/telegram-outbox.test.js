import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ReplyOutbox,
  createReplyOutbox,
  findCut,
  safeCut,
  toPlainText,
} from '../src/adapters/telegram/outbox.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('toPlainText 清洗 Markdown 标记并保留代码块正文与下划线标识符', () => {
  const md = [
    '# 一级标题',
    '### 三级标题',
    '',
    '> 引用内容 with **粗体**、*斜体*、***粗斜体***、__下划线__、_斜体下划线_ 与 ~~删除线~~',
    '',
    '保留标识符 snake_case_name、行内代码 `const a = 1`、图片 ![图标](https://example.com/a.png) 与 [链接](https://example.com)。',
    '',
    '---',
    '***',
    '___',
    '',
    '```js',
    '# 代码注释不作为标题',
    'const x = 1 * 2 * 3',
    '```',
  ].join('\n')

  const plain = toPlainText(md)
  assert.equal(plain.includes('```'), false)
  assert.equal(plain.includes('# 一级标题'), false)
  assert.equal(plain.includes('一级标题'), true)
  assert.equal(plain.includes('三级标题'), true)
  assert.equal(plain.includes('> 引用内容'), false)
  assert.equal(plain.includes('引用内容 with 粗体、斜体、粗斜体、下划线、斜体下划线 与 删除线'), true)
  assert.equal(plain.includes('snake_case_name'), true)
  assert.equal(plain.includes('const a = 1'), true)
  assert.equal(plain.includes('图标 与 链接'), true)
  assert.equal(plain.includes('https://example.com'), false)
  assert.equal(plain.includes('---'), false)
  assert.equal(plain.includes('# 代码注释不作为标题'), true)
  assert.equal(plain.includes('const x = 1 * 2 * 3'), true)
  assert.equal(/\n{3,}/.test(plain), false)
})

test('safeCut 避免切断 UTF-16 代理对', () => {
  const sample = 'A😀B'
  assert.equal(sample.length, 4)
  assert.equal(safeCut(sample, 1), 1)
  assert.equal(safeCut(sample, 2), 1)
  assert.equal(safeCut(sample, 3), 3)
  assert.equal(safeCut(sample, 10), 4)
  assert.equal(safeCut(sample, 0), 0)
})

test('findCut 按 95% 标点、90% 句末、80% 双换行与安全硬上限拆分', () => {
  assert.equal(findCut('短文本', 100), -1)
  assert.equal(findCut('a'.repeat(100), 100), -1)

  // 95% 档命中普通标点。
  const punctText = `${'a'.repeat(96)},${'b'.repeat(20)}`
  assert.equal(findCut(punctText, 100), 97)

  // 90% 档命中句末标点（95% 区间无任何标点）。
  const sentenceText = `${'a'.repeat(91)}。${'b'.repeat(20)}`
  assert.equal(findCut(sentenceText, 100), 92)

  // 80% 档命中双换行（90% 区间无句末标点、95% 区间无任何标点）。
  const paraText = `${'a'.repeat(82)}\n\n${'b'.repeat(30)}`
  assert.equal(findCut(paraText, 100), 84)

  // 均未命中时回落至 safeCut，并遵守 4000 硬上限。
  const plainEmoji = `${'a'.repeat(99)}😀${'b'.repeat(20)}`
  assert.equal(findCut(plainEmoji, 100), 99)

  const huge = 'x'.repeat(4050)
  assert.equal(findCut(huge, 4096), 4000)
})

test('ReplyOutbox 忽略前置纯空白并按攒批阈值与收尾触发发送', async (t) => {
  const sent = []
  const api = {
    sendMessage: async (chatId, text) => {
      sent.push({ chatId, text })
      return { message_id: sent.length }
    },
    editMessageText: async () => true,
  }

  const outbox = createReplyOutbox({ api, chatId: 1001, streamEditMs: 20 })
  t.after(() => outbox.dispose())

  outbox.pushDelta('   \n\t ')
  outbox.pushDelta('短文本')
  await sleep(10)
  assert.equal(sent.length, 0)

  await outbox.closeReply()
  assert.deepEqual(sent, [{ chatId: 1001, text: '🐳 短文本' }])

  // >= 6 字且含句末标点立即触发首条发送。
  const sent2 = []
  const outbox2 = new ReplyOutbox({
    api: {
      sendMessage: async (chatId, text) => {
        sent2.push({ chatId, text })
        return { message_id: 10 }
      },
      editMessageText: async () => true,
    },
    chatId: 1002,
    streamEditMs: 20,
  })
  t.after(() => outbox2.dispose())

  outbox2.pushDelta('你好世界你好。')
  await sleep(10)
  assert.deepEqual(sent2, [{ chatId: 1002, text: '🐳 你好世界你好。' }])
  await outbox2.closeReply()
})

test('ReplyOutbox 遵循节流间隔合并增量、处理编辑异常与限流回调', async (t) => {
  const events = []
  const rateLimits = []
  let waitMs = 0
  let editStep = 0

  const api = {
    sendMessage: async (chatId, text) => {
      events.push({ op: 'send', chatId, text })
      return { message_id: events.length }
    },
    editMessageText: async (chatId, messageId, text) => {
      editStep += 1
      if (editStep === 1) {
        events.push({ op: 'edit', chatId, messageId, text })
        return true
      }
      if (editStep === 2) {
        const err = new Error('Bad Request: message is not modified')
        err.code = 400
        err.description = 'Bad Request: message is not modified'
        throw err
      }
      if (editStep === 3) {
        const err = new Error('Too Many Requests')
        err.code = 429
        err.retryAfter = 5
        waitMs = 15
        throw err
      }
      if (editStep === 4) {
        const err = new Error('message to edit not found')
        err.code = 400
        err.description = 'Bad Request: message to edit not found'
        throw err
      }
      events.push({ op: 'edit', chatId, messageId, text })
      return true
    },
  }

  const outbox = createReplyOutbox({
    api,
    chatId: 2001,
    streamEditMs: 30,
    noteRateLimit: (chatId, retryAfter) => rateLimits.push({ chatId, retryAfter }),
    waitLeft: () => {
      const current = waitMs
      waitMs = 0
      return current
    },
  })
  t.after(() => outbox.dispose())

  // 触发首条发送，并在节流窗口内连续推入 3 个增量。
  outbox.pushDelta('A'.repeat(60))
  outbox.pushDelta('1')
  outbox.pushDelta('2')
  outbox.pushDelta('3')
  await sleep(50)

  assert.equal(events[0].op, 'send')
  assert.equal(events[1].op, 'edit')
  assert.equal(events[1].text, `🐳 ${'A'.repeat(60)}123`)

  // 模拟 message is not modified（静默忽略）。
  outbox.pushDelta('4')
  await sleep(45)
  assert.equal(editStep, 2)

  // 模拟 429 通知限流回调但不重置 messageId，随后第 4 次编辑失败重置并重发新消息。
  outbox.pushDelta('5')
  await sleep(45)
  assert.deepEqual(rateLimits, [{ chatId: 2001, retryAfter: 5 }])

  await outbox.closeReply({ abandoned: true })
  const lastEvent = events[events.length - 1]
  assert.equal(lastEvent.op, 'send')
  assert.equal(lastEvent.text.endsWith('（已中断）'), true)
})

test('ReplyOutbox 自动拆分超长文本并在空正文中断时输出中断提示', async (t) => {
  const sent = []
  const api = {
    sendMessage: async (chatId, text) => {
      sent.push({ chatId, text })
      return { message_id: sent.length }
    },
    editMessageText: async () => true,
  }

  const outbox = createReplyOutbox({
    api,
    chatId: 3001,
    prefix: '>> ',
    maxMessageLength: 80,
    streamEditMs: 10,
  })
  t.after(() => outbox.dispose())

  assert.equal(outbox.limit, 77)
  const chunk1 = `${'甲'.repeat(72)}。`
  const chunk2 = `${'乙'.repeat(72)}。`
  const chunk3 = `${'丙'.repeat(10)}。`
  outbox.pushDelta(`${chunk1}${chunk2}${chunk3}`)
  await outbox.closeReply()

  assert.equal(sent.length, 3)
  assert.equal(sent[0].text, `>> ${chunk1}`)
  assert.equal(sent[1].text, `>> ${chunk2}`)
  assert.equal(sent[2].text, `>> ${chunk3}`)

  const emptySent = []
  const emptyOutbox = createReplyOutbox({
    api: {
      sendMessage: async (chatId, text) => {
        emptySent.push({ chatId, text })
        return { message_id: 1 }
      },
      editMessageText: async () => true,
    },
    chatId: 3002,
  })
  t.after(() => emptyOutbox.dispose())

  await emptyOutbox.closeReply({ abandoned: true })
  assert.deepEqual(emptySent, [{ chatId: 3002, text: '🐳 （已中断）' }])
})

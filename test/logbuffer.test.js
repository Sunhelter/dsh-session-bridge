import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LogBuffer,
  createLogBuffer,
  createScopedLogger,
} from '../src/core/logbuffer.js'

test('LogBuffer 校验容量上限、递增序号、环形淘汰并自动脱敏密钥', () => {
  let secrets = ['secret-alpha', '123456:tg-secret']
  const buffer = createLogBuffer({
    maxEntries: 3,
    getSecrets: () => secrets,
  })

  assert.ok(buffer instanceof LogBuffer)
  assert.equal(buffer.size, 0)
  assert.deepEqual(buffer.list(), { entries: [], lastSeq: 0 })

  const e1 = buffer.append('info', 'http', '启动服务，token=secret-alpha')
  const e2 = buffer.append('warn', 'telegram', '连接异常：123456:tg-secret')
  const e3 = buffer.append('error', 'core', '普通错误消息')
  const e4 = buffer.append('debug', 'http', '第四条日志触发淘汰')

  assert.equal(e1.seq, 1)
  assert.equal(e2.seq, 2)
  assert.equal(e3.seq, 3)
  assert.equal(e4.seq, 4)
  assert.equal(Number.isNaN(Date.parse(e1.time)), false)
  assert.equal(e1.message, '启动服务，token=[REDACTED]')
  assert.equal(e2.message, '连接异常：[REDACTED]')
  assert.equal(buffer.size, 3)

  const page1 = buffer.list({ after: 1, limit: 2 })
  assert.equal(page1.lastSeq, 3)
  assert.deepEqual(page1.entries.map((item) => item.seq), [2, 3])

  const page2 = buffer.list({ after: page1.lastSeq, limit: 10 })
  assert.equal(page2.lastSeq, 4)
  assert.deepEqual(page2.entries.map((item) => item.seq), [4])

  // 无新条目时返回空数组并保留当前最新序号。
  const emptyTail = buffer.list({ after: 4 })
  assert.deepEqual(emptyTail, { entries: [], lastSeq: 4 })

  // 动态更新密钥后，后续写入立即应用新密钥脱敏。
  secrets = ['rotated-secret-999']
  const e5 = buffer.append('info', 'http', '使用 rotated-secret-999')
  assert.equal(e5.message, '使用 [REDACTED]')

  buffer.clear()
  assert.equal(buffer.size, 0)
  assert.deepEqual(buffer.list(), { entries: [], lastSeq: 5 })
  const afterClear = buffer.append('info', 'http', '清空后继续递增')
  assert.equal(afterClear.seq, 6)
})

test('LogBuffer 对非法 maxEntries 与 limit 参数进行回退保护', () => {
  for (const invalidMax of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
    const buf = createLogBuffer({ maxEntries: invalidMax })
    for (let i = 1; i <= 205; i += 1) {
      buf.append('info', 'test', `entry-${i}`)
    }
    assert.equal(buf.size, 200)
    const listed = buf.list({ after: 0, limit: 0 })
    assert.equal(listed.entries.length, 200)
    assert.equal(listed.entries[0].seq, 6)
    assert.equal(listed.lastSeq, 205)
  }

  const small = createLogBuffer({ maxEntries: 5 })
  small.append('info', 'test', 'a')
  small.append('info', 'test', 'b')
  assert.equal(small.list({ limit: -3 }).entries.length, 2)
  assert.equal(small.list({ limit: 0.4 }).entries.length, 1)
})

test('createScopedLogger 格式化多参数、先脱敏再写入缓冲并安全转发至宿主日志器', () => {
  const buffer = createLogBuffer({
    getSecrets: () => ['top-secret-token'],
  })
  const hostCalls = []
  const hostLogger = {
    info: (msg) => hostCalls.push(['info', msg]),
    warn: (msg) => hostCalls.push(['warn', msg]),
    error: (msg) => hostCalls.push(['error', msg]),
  }

  const logger = createScopedLogger(buffer, hostLogger, 'http')
  // 宿主无 debug 方法时回退至 info。
  logger.debug('请求鉴权 token=%s', 'top-secret-token')
  logger.warn('状态异常', 503)
  logger.error('失败', new Error('bad token top-secret-token'))

  assert.equal(buffer.size, 3)
  const { entries } = buffer.list()
  assert.equal(entries[0].level, 'debug')
  assert.equal(entries[0].scope, 'http')
  assert.equal(entries[0].message, '请求鉴权 token=[REDACTED]')
  assert.equal(entries[1].message, '状态异常 503')
  assert.match(entries[2].message, /bad token \[REDACTED\]/)

  assert.equal(hostCalls.length, 3)
  assert.deepEqual(hostCalls[0], ['info', '[http] 请求鉴权 token=[REDACTED]'])
  assert.deepEqual(hostCalls[1], ['warn', '[http] 状态异常 503'])
  assert.equal(hostCalls[2][0], 'error')
  assert.equal(hostCalls[2][1].includes('top-secret-token'), false)

  // 宿主日志器缺失或抛出异常时不得影响调用方。
  const throwingLogger = createScopedLogger(buffer, {
    info: () => {
      throw new Error('host logger failure')
    },
  }, 'telegram')
  assert.doesNotThrow(() => {
    throwingLogger.info('hello')
    throwingLogger.error('oops')
  })

  const nullLogger = createScopedLogger(null, null, 'none')
  assert.doesNotThrow(() => {
    nullLogger.info('safe')
  })
})

/**
 * 验证会话管理与历史消息读取模块的各项核心行为
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createOrReuseSession,
  createUserMessage,
  extractLastAssistantReply,
  extractTextFromContent,
  findReusableBlankSession,
  getSessionMetadata,
  getWorkspace,
  listWorkspaces,
  listWorkspaceSessions,
  readSessionHistory,
  sessionExists,
} from '../src/core/sessions.js'

function createMockCtx(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

describe('listWorkspaces 与 getWorkspace', () => {
  it('缺少 workspaceRegistry 时抛出 503 SERVICE_UNAVAILABLE 异常', () => {
    assert.throws(
      () => listWorkspaces(createMockCtx()),
      (err) => err.statusCode === 503 && err.code === 'SERVICE_UNAVAILABLE',
    )
  })

  it('正确映射工作区列表并在标题为空时回退至路径', () => {
    const ctx = createMockCtx({
      workspaceRegistry: {
        list: () => [
          { id: 'ws-1', title: '  示例工作区  ', path: '/repos/demo' },
          { id: 'ws-2', title: '   ', path: '/repos/fallback' },
        ],
        get: (id) => (id === 'ws-1' ? { id: 'ws-1', path: '/repos/demo' } : undefined),
      },
    })

    assert.deepEqual(listWorkspaces(ctx), [
      { id: 'ws-1', title: '示例工作区', path: '/repos/demo' },
      { id: 'ws-2', title: '/repos/fallback', path: '/repos/fallback' },
    ])
    assert.deepEqual(getWorkspace(ctx, 'ws-1'), { id: 'ws-1', path: '/repos/demo' })
    assert.equal(getWorkspace(ctx, ''), undefined)
    assert.equal(getWorkspace(ctx, 'missing'), undefined)
  })
})

describe('findReusableBlankSession', () => {
  it('跳过已归档与非成员会话并支持低版本投影缓存回退', async () => {
    const ctx = createMockCtx({
      workspaceRegistry: {
        archivedSessionIds: ['s-archived'],
        get: (id) => (id === 'ws-1' ? { id: 'ws-1', sessionIds: ['s-archived', 's-used', 's-blank'] } : undefined),
      },
      sessionPersistence: {
        list: async () => [
          { header: { id: 's-other' } },
          { header: { id: 's-archived' } },
          { header: { id: 's-used' } },
          { header: { id: 's-blank' } },
        ],
      },
      sessionProjections: {
        getProjectionsFromCache(header, _keys, opts) {
          if (header.id === 's-used') return { values: { sessionListMetadata: { blank: false } } }
          if (header.id === 's-blank' && opts?.acceptLowerFormatVersion) {
            return { values: { sessionListMetadata: { blank: true } } }
          }
          return { values: {} }
        },
      },
    })

    assert.equal(await findReusableBlankSession(ctx, 'ws-1'), 's-blank')
    assert.equal(await findReusableBlankSession(ctx, 'ws-missing'), undefined)
  })

  it('持久化列表读取异常时返回 undefined', async () => {
    const ctx = createMockCtx({
      workspaceRegistry: { get: () => ({ id: 'ws-1', sessionIds: [] }) },
      sessionPersistence: { list: async () => { throw new Error('io error') } },
      sessionProjections: { getProjectionsFromCache: () => ({}) },
    })
    assert.equal(await findReusableBlankSession(ctx, 'ws-1'), undefined)
  })
})

describe('createOrReuseSession', () => {
  it('校验 workspaceId 与 cwd 互斥且不可同时为空', async () => {
    const ctx = createMockCtx({ sessionController: { create: async () => ({ sessionId: 's-1' }) } })
    await assert.rejects(
      () => createOrReuseSession(ctx, {}),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => createOrReuseSession(ctx, { workspaceId: 'ws-1', cwd: '/tmp' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
  })

  it('缺少 sessionController 时抛出 503 异常', async () => {
    await assert.rejects(
      () => createOrReuseSession(createMockCtx(), { cwd: '/repos/demo' }),
      (err) => err.statusCode === 503 && err.code === 'SERVICE_UNAVAILABLE',
    )
  })

  it('传 workspaceId 且存在空白会话时复用该会话并返回 reused 为 true', async () => {
    const calls = []
    const ctx = createMockCtx({
      workspaceRegistry: {
        archivedSessionIds: [],
        get: () => ({ id: 'ws-1', sessionIds: ['s-blank'] }),
      },
      sessionPersistence: {
        list: async () => [{ header: { id: 's-blank' } }],
      },
      sessionProjections: {
        getProjectionsFromCache: () => ({ values: { sessionListMetadata: { blank: true } } }),
      },
      sessionController: {
        create: async (args) => {
          calls.push(args)
          return { sessionId: args.sessionId }
        },
      },
    })

    const res = await createOrReuseSession(ctx, { workspaceId: 'ws-1' })
    assert.deepEqual(res, { sessionId: 's-blank', reused: true })
    assert.deepEqual(calls, [{ workspaceId: 'ws-1', sessionId: 's-blank' }])
  })

  it('传入显式 sessionId 或 cwd 时不查找空白会话并按指定参数创建', async () => {
    let listCalled = false
    const calls = []
    const ctx = createMockCtx({
      workspaceRegistry: { get: () => ({ id: 'ws-1', sessionIds: ['s-blank'] }) },
      sessionPersistence: {
        list: async () => {
          listCalled = true
          return [{ header: { id: 's-blank' } }]
        },
      },
      sessionProjections: { getProjectionsFromCache: () => ({}) },
      sessionController: {
        create: async (args) => {
          calls.push(args)
          return { sessionId: args.sessionId || 's-new' }
        },
      },
    })

    const withId = await createOrReuseSession(ctx, { workspaceId: 'ws-1', sessionId: 's-explicit' })
    assert.deepEqual(withId, { sessionId: 's-explicit', reused: false })
    const withCwd = await createOrReuseSession(ctx, { cwd: '/repos/demo' })
    assert.deepEqual(withCwd, { sessionId: 's-new', reused: false })
    assert.equal(listCalled, false)
    assert.deepEqual(calls, [
      { workspaceId: 'ws-1', sessionId: 's-explicit' },
      { cwd: '/repos/demo' },
    ])
  })

  it('目标不存在异常映射为 404 NOT_FOUND', async () => {
    const ctx = createMockCtx({
      sessionController: {
        create: async () => {
          throw new Error('Workspace not found')
        },
      },
    })
    await assert.rejects(
      () => createOrReuseSession(ctx, { workspaceId: 'ws-missing' }),
      (err) => err.statusCode === 404 && err.code === 'NOT_FOUND',
    )
  })
})

describe('sessionExists 与 getSessionMetadata', () => {
  it('覆盖热会话、持久化 stat/list 回退与 sessionQuery 检查', async () => {
    assert.equal(await sessionExists(createMockCtx({ sessions: new Map([['s-hot', {}]]) }), 's-hot'), true)
    assert.equal(await sessionExists(createMockCtx({ agents: new Map([['s-agent', {}]]) }), 's-agent'), true)
    assert.equal(
      await sessionExists(createMockCtx({ sessionPersistence: { stat: async (id) => ({ id }) } }), 's-stat'),
      true,
    )
    assert.equal(
      await sessionExists(
        createMockCtx({ sessionPersistence: { list: async () => [{ header: { id: 's-list' } }] } }),
        's-list',
      ),
      true,
    )
    assert.equal(
      await sessionExists(createMockCtx({ sessionQuery: { readSession: async () => ({ events: [] }) } }), 's-q'),
      true,
    )
    assert.equal(await sessionExists(createMockCtx(), 's-none'), false)
    assert.equal(await sessionExists(createMockCtx(), ''), false)
  })

  it('优先读取热会话元数据并支持冷会话回退', async () => {
    const hotCtx = createMockCtx({
      sessions: new Map([['s-1', { id: 's-1' }]]),
      sessionProjections: {
        getProjections: async () => ({ values: { sessionListMetadata: { title: '热会话', blank: false } } }),
      },
    })
    assert.deepEqual(await getSessionMetadata(hotCtx, 's-1'), { title: '热会话', blank: false })

    const coldCtx = createMockCtx({
      sessionPersistence: { stat: async (id) => ({ header: { id } }) },
      sessionProjections: {
        getProjectionsFromCache: (_header, _keys, opts) =>
          opts?.acceptLowerFormatVersion ? { values: { sessionListMetadata: { title: '冷会话', blank: true } } } : {},
      },
    })
    assert.deepEqual(await getSessionMetadata(coldCtx, 's-2'), { title: '冷会话', blank: true })
    assert.equal(await getSessionMetadata(createMockCtx(), 's-2'), null)
  })
})

describe('extractTextFromContent 与 extractLastAssistantReply', () => {
  it('提取纯文本并过滤 reasoning 与 tool-call 块', () => {
    assert.equal(extractTextFromContent('直接文本'), '直接文本')
    assert.equal(
      extractTextFromContent([
        { type: 'reasoning', text: '思考过程' },
        { type: 'text', text: '第一段' },
        { type: 'tool-call', name: 'read' },
        { type: 'text', text: '第二段' },
      ]),
      '第一段第二段',
    )
    assert.equal(extractTextFromContent(null), '')
  })

  it('兼容 Message 数组与带 surfaceOp 的 SessionEvent 数组', () => {
    const messages = [
      { role: 'user', content: '提问' },
      { role: 'assistant', content: [{ type: 'text', text: '阶段回复' }] },
      { role: 'assistant', content: [{ type: 'tool-call', name: 'bash' }] },
      { role: 'user', content: '工具结果' },
    ]
    assert.equal(extractLastAssistantReply(messages), '阶段回复')

    const events = [
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: '有效回复' } } },
      { type: 'assistant/message', surfaceOp: 'delete', data: { message: { role: 'assistant', content: '已删除' } } },
      { type: 'assistant/message', surfaceOp: 'remove', data: { message: { role: 'assistant', content: '已移除' } } },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'test' }] } },
      },
    ]
    assert.equal(extractLastAssistantReply(events), '有效回复')
    assert.equal(extractLastAssistantReply([]), '')
  })
})

describe('readSessionHistory 与 createUserMessage', () => {
  it('三级读取优先命中热会话与 sessionQuery', async () => {
    const hotCtx = createMockCtx({
      sessions: new Map([
        [
          's-hot',
          {
            header: { id: 's-hot' },
            readEvents: async () => [
              { type: 'assistant/message', data: { message: { role: 'assistant', content: '热回复' } } },
            ],
            deriveMessages: async () => [{ role: 'assistant', content: '热回复' }],
          },
        ],
      ]),
    })
    const hotResult = await readSessionHistory(hotCtx, 's-hot')
    assert.equal(hotResult.lastReply, '热回复')
    assert.equal(hotResult.messages.length, 1)

    const queryCtx = createMockCtx({
      sessionQuery: {
        readSession: async () => ({
          session: { header: { id: 's-q' } },
          events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: '查询回复' } } }],
        }),
      },
    })
    const queryResult = await readSessionHistory(queryCtx, 's-q')
    assert.equal(queryResult.lastReply, '查询回复')
    assert.deepEqual(queryResult.header, { id: 's-q' })
  })

  it('持久化读取在正常路径与异常路径均严格调用 handle.close()', async () => {
    let closedNormal = 0
    const normalCtx = createMockCtx({
      sessionPersistence: {
        stat: async (id) => ({ header: { id } }),
        open: async () => ({
          read: async () => [
            { type: 'user/message', data: { message: { role: 'user', content: '你好' } } },
            { type: 'assistant/message', data: { message: { role: 'assistant', content: '持久化回复' } } },
          ],
          close: async () => {
            closedNormal += 1
          },
        }),
      },
    })
    const res = await readSessionHistory(normalCtx, 's-cold')
    assert.equal(closedNormal, 1)
    assert.equal(res.lastReply, '持久化回复')
    assert.equal(res.messages.length, 2)

    let closedOnError = 0
    const errorCtx = createMockCtx({
      sessionPersistence: {
        stat: async (id) => ({ header: { id } }),
        open: async () => ({
          read: async () => {
            throw new Error('corrupted file')
          },
          close: async () => {
            closedOnError += 1
          },
        }),
      },
    })
    await assert.rejects(() => readSessionHistory(errorCtx, 's-err'), /corrupted file/)
    assert.equal(closedOnError, 1)
  })

  it('会话不存在时返回 null', async () => {
    const enoentCtx = createMockCtx({
      sessionPersistence: {
        stat: async () => {
          const err = new Error('not found')
          err.code = 'ENOENT'
          throw err
        },
        open: async () => null,
      },
    })
    assert.equal(await readSessionHistory(enoentCtx, 's-missing'), null)
    assert.equal(await readSessionHistory(createMockCtx(), 's-missing'), null)
  })

  it('构造规范的用户文本消息结构', () => {
    const msg = createUserMessage('测试内容')
    assert.equal(typeof msg.id, 'string')
    assert.ok(msg.id.length > 0)
    assert.equal(msg.role, 'user')
    assert.deepEqual(msg.content, [{ type: 'text', text: '测试内容' }])
    assert.deepEqual(msg.source, { kind: 'user' })
  })
})

describe('listWorkspaceSessions', () => {
  it('过滤归档与空白会话并按更新时间倒序返回标题', async () => {
    const ctx = createMockCtx({
      workspaceRegistry: {
        archivedSessionIds: ['s-arch'],
        get: (id) => (id === 'w-1' ? { id: 'w-1', sessionIds: ['s-old', 's-blank', 's-arch', 's-new'] } : undefined),
      },
      sessionPersistence: {
        list: async () => [
          { header: { id: 's-old', createdAt: 1000 } },
          { header: { id: 's-blank', createdAt: 3000 } },
          { header: { id: 's-arch', createdAt: 4000 } },
          { header: { id: 's-new', createdAt: 2000 } },
        ],
      },
      sessionProjections: {
        getProjectionsFromCache: (header) => {
          if (header.id === 's-blank') return { values: { sessionListMetadata: { blank: true } } }
          if (header.id === 's-old') return { values: { title: '旧会话', sessionListMetadata: { lastPromptAt: 1500 } } }
          if (header.id === 's-new') return { values: { title: '新会话', sessionListMetadata: { lastPromptAt: 5000 } } }
          return { values: {} }
        },
      },
    })
    assert.deepEqual(await listWorkspaceSessions(ctx, 'w-1'), [
      { id: 's-new', title: '新会话', updatedAt: 5000 },
      { id: 's-old', title: '旧会话', updatedAt: 1500 },
    ])
    assert.deepEqual(await listWorkspaceSessions(ctx, 'missing'), [])
  })
})

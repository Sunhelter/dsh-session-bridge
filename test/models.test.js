/**
 * 验证模型目录读取、当前选择解析、模型切换与回车模式读取
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  getBusyEnterMode,
  getDefaultModel,
  getModelCatalog,
  getSessionModel,
  normalizeModelSelection,
  selectSessionModel,
} from '../src/core/models.js'

function createMockCtx(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

describe('normalizeModelSelection 与 getDefaultModel', () => {
  it('规范化有效模型参数并在 reasoningEffort 为 null 或空串时省略该字段', () => {
    assert.deepEqual(
      normalizeModelSelection({ provider: ' deepseek ', model: ' deepseek-chat ', reasoningEffort: ' high ' }),
      { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    )
    assert.deepEqual(normalizeModelSelection({ provider: 'deepseek', model: 'deepseek-chat' }), {
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    assert.deepEqual(normalizeModelSelection({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: null }), {
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    assert.deepEqual(normalizeModelSelection({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: '  ' }), {
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    assert.equal(normalizeModelSelection(null), null)
    assert.equal(normalizeModelSelection([]), null)
    assert.equal(normalizeModelSelection({ provider: '', model: 'deepseek-chat' }), null)
    assert.equal(normalizeModelSelection({ provider: 'deepseek', model: '  ' }), null)
  })

  it('读取宿主默认模型并将未指定推理强度标准化为 null', () => {
    const ctx = createMockCtx({
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: '' }),
      },
    })
    assert.deepEqual(getDefaultModel(ctx), {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: null,
    })
    assert.equal(getDefaultModel(createMockCtx()), null)
  })
})

describe('getModelCatalog', () => {
  it('优先使用 modelController.catalog() 展平模型条目', async () => {
    const ctx = createMockCtx({
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      modelController: {
        catalog: async () => ({
          default: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
          groups: [
            {
              id: 'deepseek',
              name: 'DeepSeek',
              models: [
                {
                  id: 'deepseek-reasoner',
                  name: 'DeepSeek Reasoner',
                  description: '推理模型',
                  reasoning: {
                    efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
                    defaultEffort: 'medium',
                  },
                },
              ],
            },
          ],
          failures: [{ provider: 'openai', error: 'missing key' }],
        }),
      },
    })

    const result = await getModelCatalog(ctx)
    assert.deepEqual(result, {
      defaultModel: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
      models: [
        {
          provider: 'deepseek',
          providerName: 'DeepSeek',
          model: 'deepseek-reasoner',
          label: 'DeepSeek Reasoner',
          description: '推理模型',
          reasoningEfforts: ['low', 'medium', 'high'],
          defaultReasoningEffort: 'medium',
        },
      ],
      failures: [{ provider: 'openai', error: 'missing key' }],
    })
  })

  it('modelController 缺失时回退至 llm 并结合 resolveModelInfo 补充推理信息', async () => {
    const ctx = createMockCtx({
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'anthropic', model: 'claude-sonnet' }),
      },
      llm: {
        listProviders: () => [
          { id: 'anthropic', name: 'Anthropic' },
          { id: 'broken', name: 'Broken' },
        ],
        listModels: async (providerId) => {
          if (providerId === 'broken') throw new Error('provider offline')
          return [{ id: 'claude-sonnet', name: 'Claude Sonnet' }]
        },
        resolveModelInfo: async () => ({
          description: '通用对话模型',
          reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' },
        }),
      },
    })

    const result = await getModelCatalog(ctx)
    assert.deepEqual(result, {
      defaultModel: { provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: null },
      models: [
        {
          provider: 'anthropic',
          providerName: 'Anthropic',
          model: 'claude-sonnet',
          label: 'Claude Sonnet',
          description: '通用对话模型',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'low',
        },
      ],
      failures: [{ provider: 'broken', error: 'provider offline' }],
    })
  })

  it('modelController 与 llm 均缺失时抛出 503 SERVICE_UNAVAILABLE', async () => {
    await assert.rejects(
      () => getModelCatalog(createMockCtx()),
      (err) => err.statusCode === 503 && err.code === 'SERVICE_UNAVAILABLE',
    )
  })
})

describe('getSessionModel', () => {
  it('依次读取活跃 agent、热冷投影与宿主默认模型', async () => {
    const agentCurrentCtx = createMockCtx({
      agents: new Map([
        ['s-1', { model: { current: () => ({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }) } }],
      ]),
    })
    assert.deepEqual(await getSessionModel(agentCurrentCtx, 's-1'), {
      provider: 'p1',
      model: 'm1',
      reasoningEffort: 'high',
    })

    const agentOptionsCtx = createMockCtx({
      agents: new Map([['s-2', { options: { provider: 'p2', model: 'm2' } }]]),
    })
    assert.deepEqual(await getSessionModel(agentOptionsCtx, 's-2'), {
      provider: 'p2',
      model: 'm2',
      reasoningEffort: null,
    })

    const hotProjectionCtx = createMockCtx({
      sessions: new Map([['s-3', { id: 's-3' }]]),
      sessionProjections: {
        getProjections: async () => ({
          values: {
            modelSelection: {
              next: { provider: 'p3', model: 'm3-next' },
              lastUsed: { provider: 'p3', model: 'm3-last' },
            },
          },
        }),
      },
    })
    assert.deepEqual(await getSessionModel(hotProjectionCtx, 's-3'), {
      provider: 'p3',
      model: 'm3-next',
      reasoningEffort: null,
    })

    const coldProjectionCtx = createMockCtx({
      sessionPersistence: { stat: async (id) => ({ header: { id } }) },
      sessionProjections: {
        getProjectionsFromCache: (_header, _keys, opts) =>
          opts?.acceptLowerFormatVersion
            ? { values: { modelSelection: { lastUsed: { provider: 'p4', model: 'm4' } } } }
            : {},
      },
    })
    assert.deepEqual(await getSessionModel(coldProjectionCtx, 's-4'), {
      provider: 'p4',
      model: 'm4',
      reasoningEffort: null,
    })

    const defaultFallbackCtx = createMockCtx({
      agentDefaultModel: { currentSelection: () => ({ provider: 'p5', model: 'm5' }) },
    })
    assert.deepEqual(await getSessionModel(defaultFallbackCtx, 's-5'), {
      provider: 'p5',
      model: 'm5',
      reasoningEffort: null,
    })
  })
})

describe('selectSessionModel 与 getBusyEnterMode', () => {
  it('校验参数并在缺少切换服务时抛出 503 异常', async () => {
    await assert.rejects(
      () => selectSessionModel(createMockCtx(), '', { provider: 'p', model: 'm' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => selectSessionModel(createMockCtx(), 's-1', { provider: 'p', model: '' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => selectSessionModel(createMockCtx(), 's-1', { provider: 'p', model: 'm' }),
      (err) => err.statusCode === 503 && err.code === 'SERVICE_UNAVAILABLE',
    )
  })

  it('优先调用 sessionController.selectModel 并支持回退至 agent.model.select', async () => {
    const ctrlCalls = []
    const ctrlCtx = createMockCtx({
      sessionController: {
        selectModel: async (payload) => {
          ctrlCalls.push(payload)
          return { selected: { provider: payload.provider, model: payload.model, reasoningEffort: 'high' } }
        },
      },
    })
    const res1 = await selectSessionModel(ctrlCtx, 's-1', {
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: null,
    })
    assert.deepEqual(ctrlCalls, [{ sessionId: 's-1', provider: 'deepseek', model: 'deepseek-chat' }])
    assert.deepEqual(res1, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })

    const agentCalls = []
    const agentCtx = createMockCtx({
      agents: new Map([
        [
          's-2',
          {
            model: {
              select: async (sel) => {
                agentCalls.push(sel)
                return { ...sel, reasoningEffort: 'medium' }
              },
            },
          },
        ],
      ]),
    })
    const res2 = await selectSessionModel(agentCtx, 's-2', { provider: 'deepseek', model: 'deepseek-reasoner' })
    assert.deepEqual(agentCalls, [{ provider: 'deepseek', model: 'deepseek-reasoner' }])
    assert.deepEqual(res2, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' })
  })

  it('仅当 ui-conversation.busyEnter 等于 steer 时返回 steer 否则返回 followup', () => {
    const steerCtx = createMockCtx({
      settings: {
        describe: () => [{ ns: 'other', value: {} }, { ns: 'ui-conversation', value: { busyEnter: 'steer' } }],
      },
    })
    assert.equal(getBusyEnterMode(steerCtx), 'steer')

    const followupCtx = createMockCtx({
      settings: { describe: () => [{ ns: 'ui-conversation', value: { busyEnter: 'queue' } }] },
    })
    assert.equal(getBusyEnterMode(followupCtx), 'followup')
    assert.equal(getBusyEnterMode(createMockCtx()), 'followup')
  })
})

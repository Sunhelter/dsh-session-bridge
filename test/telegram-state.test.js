import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_STATE_FILENAME,
  TelegramStateStore,
  createStateStore,
  defaultStatePath,
} from '../src/adapters/telegram/state.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TEST_DIR, '..')

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sb-tg-state-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('DEFAULT_STATE_FILENAME 与 defaultStatePath 定位正确', () => {
  assert.equal(DEFAULT_STATE_FILENAME, 'state.json')
  assert.equal(defaultStatePath(), join(REPO_ROOT, 'state.json'))
  assert.equal(defaultStatePath('/tmp/custom-tg'), join('/tmp/custom-tg', 'state.json'))
})

test('TelegramStateStore.load 处理缺失文件、损坏内容与非法字段回退', (t) => {
  const dir = makeTempDir(t)
  const filePath = join(dir, 'state.json')

  const warnings = []
  const store = new TelegramStateStore(filePath, { logger: { warn: (msg) => warnings.push(msg) } })
  assert.deepEqual(store.load(), { offset: 0, bindings: {} })
  assert.equal(warnings.length, 0)

  writeFileSync(filePath, '{ broken json', 'utf8')
  assert.deepEqual(store.load(), { offset: 0, bindings: {} })
  assert.equal(warnings.length, 1)

  writeFileSync(filePath, JSON.stringify(['not-an-object']), 'utf8')
  assert.deepEqual(store.load(), { offset: 0, bindings: {} })
  assert.equal(warnings.length, 2)

  writeFileSync(
    filePath,
    JSON.stringify({
      offset: -10,
      bindings: {
        1001: {
          sessionId: 's-1',
          title: '测试会话',
          workspaceId: 'w-1',
          workspaceTitle: '工作区一',
          boundAt: '2026-01-01T00:00:00.000Z',
        },
        invalidEntry: 'bad',
      },
    }),
    'utf8',
  )
  assert.deepEqual(store.load(), {
    offset: 0,
    bindings: {
      1001: {
        sessionId: 's-1',
        title: '测试会话',
        workspaceId: 'w-1',
        workspaceTitle: '工作区一',
        boundAt: '2026-01-01T00:00:00.000Z',
      },
    },
  })
})

test('TelegramStateStore 原子持久化 0600 权限并在写入失败时清理临时文件', (t) => {
  const dir = makeTempDir(t)
  const filePath = join(dir, 'nested', 'state.json')
  const store = createStateStore(filePath)

  assert.equal(store.setOffset(42), 42)
  assert.equal(statSync(filePath).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(join(dir, 'nested')), ['state.json'])

  const persisted = JSON.parse(readFileSync(filePath, 'utf8'))
  assert.deepEqual(persisted, { offset: 42, bindings: {} })

  // 通过只读父目录模拟临时文件创建失败，确认不遗留残留文件。
  const roDir = join(dir, 'readonly-dir')
  const roStore = new TelegramStateStore(join(roDir, 'state.json'))
  roStore.setOffset(1, { persist: false })
  roStore.save()
  chmodSync(roDir, 0o555)
  try {
    if (process.getuid?.() !== 0) {
      assert.throws(() => roStore.setOffset(2))
      assert.deepEqual(readdirSync(roDir), ['state.json'])
    }
  } finally {
    chmodSync(roDir, 0o755)
  }
})

test('TelegramStateStore 读写 offset、bindings、查询与跨实例加载正确', (t) => {
  const dir = makeTempDir(t)
  const filePath = join(dir, 'state.json')
  const store = createStateStore(filePath)

  assert.throws(() => store.setOffset(-1), /offset/)
  assert.throws(() => store.setOffset(1.5), /offset/)
  assert.throws(() => store.setBinding('', { sessionId: 's-1' }), /chatId/)
  assert.throws(() => store.setBinding('101', {}), /sessionId/)

  store.setOffset(88, { persist: false })
  assert.equal(store.getOffset(), 88)

  const boundA = store.setBinding(101, {
    sessionId: 'sess-alpha',
    title: '会话 A',
    workspaceId: 'ws-1',
    workspaceTitle: '项目一',
    boundAt: '2026-01-02T03:04:05.000Z',
  }, { persist: false })
  assert.equal(boundA.sessionId, 'sess-alpha')

  store.setBinding('202', {
    sessionId: 'sess-alpha',
    title: '会话 A 副本',
    workspaceId: 'ws-1',
    workspaceTitle: '项目一',
  })

  assert.deepEqual(store.findChatsBySession('sess-alpha').sort(), ['101', '202'])
  assert.equal(store.isSessionBound('sess-alpha'), true)
  assert.equal(store.isSessionBound('sess-missing'), false)
  assert.equal(store.listBindings().length, 2)

  // 返回对象为副本，外部修改不影响内部状态。
  const copy = store.getBinding('101')
  copy.title = '外部篡改'
  assert.equal(store.getBinding('101').title, '会话 A')

  // 重新从磁盘加载应保留完整状态。
  const reloaded = createStateStore(filePath)
  assert.equal(reloaded.getOffset(), 88)
  assert.equal(reloaded.getBinding('101')?.sessionId, 'sess-alpha')
  assert.equal(reloaded.getBinding('202')?.sessionId, 'sess-alpha')

  assert.equal(reloaded.deleteBinding('101'), true)
  assert.equal(reloaded.deleteBinding('101'), false)
  assert.deepEqual(reloaded.findChatsBySession('sess-alpha'), ['202'])
  assert.equal(reloaded.getBinding('101'), null)
})

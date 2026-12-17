/**
 * 验证插件清单、多语言字典、图标文件及 client.js 浏览器插件注册与清理行为
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInThisContext } from 'node:vm'

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

function createReactStub() {
  const cleanups = []
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    useRef(initial) {
      return { current: initial }
    },
    runCleanups() {
      for (const fn of cleanups.splice(0, cleanups.length)) fn()
    },
  }
}

describe('插件清单与静态资源结构校验', () => {
  it('package.json 声明 v0.2.0、client 导出与 dsh.client 注入配置', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))
    assert.equal(pkg.name, '@local/dsh-session-bridge')
    assert.equal(pkg.version, '0.2.0')
    assert.equal(pkg.exports?.['.'], './index.js')
    assert.equal(pkg.exports?.['./client'], './client.js')
    assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json')
    assert.equal(pkg.exports?.['./icon'], './icon.svg')
    assert.equal(pkg.files?.includes('client.js'), true)
    assert.equal(pkg.files?.includes('locale/*.json'), true)
    assert.equal(pkg.files?.includes('icon.svg'), true)
    assert.equal(pkg.dsh?.client?.platform, 'web')
    assert.deepEqual(pkg.dsh?.client?.inject, [
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-settings',
    ])
  })

  it('locale/zh.json、locale/en.json 与 icon.svg 结构合法', () => {
    const zh = JSON.parse(readFileSync(join(ROOT_DIR, 'locale/zh.json'), 'utf8'))
    const en = JSON.parse(readFileSync(join(ROOT_DIR, 'locale/en.json'), 'utf8'))
    assert.equal(typeof zh?.meta?.title, 'string')
    assert.equal(typeof zh?.meta?.description, 'string')
    assert.equal(typeof en?.meta?.title, 'string')
    assert.equal(typeof en?.meta?.description, 'string')

    const svg = readFileSync(join(ROOT_DIR, 'icon.svg'), 'utf8')
    assert.equal(svg.includes('<svg'), true)
    assert.equal(svg.includes('</svg>'), true)
    assert.equal(svg.includes('viewBox="0 0 64 64"'), true)
  })
})

describe('client.js 模块加载、插槽注册与样式生命周期', () => {
  it('注册语言字典、设置图标、设置分区与样式标签，并在清理时移除样式', async (t) => {
    const clientSource = readFileSync(join(ROOT_DIR, 'client.js'), 'utf8')
    assert.equal(/\bvar\s+[a-zA-Z_$]/.test(clientSource), false)
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new\s+Function|@deepseek-ai\//.test(clientSource), false)

    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const prevFetch = globalThis.fetch

    const appendedStyles = []
    const removedStyles = []
    const reactStub = createReactStub()
    let loadedBundle = null

    globalThis.window = {
      __ModuleLoader__: {
        load(descriptor) {
          loadedBundle = descriptor
          return descriptor
        },
      },
    }
    globalThis.document = {
      head: {
        appendChild(node) {
          appendedStyles.push(node)
          return node
        },
      },
      createElement(tag) {
        const attrs = {}
        return {
          tagName: tag.toUpperCase(),
          textContent: '',
          setAttribute(k, v) {
            attrs[k] = v
          },
          getAttribute(k) {
            return attrs[k]
          },
          remove() {
            removedStyles.push(this)
          },
        }
      },
    }
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return {
          ok: true,
          config: {
            http: { enabled: true, hasToken: false, tokenMask: '' },
            telegram: { enabled: false, hasToken: false, tokenMask: '', allowedUserIds: [], proxy: '', pollTimeoutSec: 30, maxMessageLength: 4096 },
          },
          status: { http: { enabled: true, active: false }, telegram: { enabled: false, running: false, lastError: null } },
          seq: 0,
          entries: [],
        }
      },
    })

    t.after(() => {
      reactStub.runCleanups()
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevDocument === undefined) delete globalThis.document
      else globalThis.document = prevDocument
      if (prevFetch === undefined) delete globalThis.fetch
      else globalThis.fetch = prevFetch
    })

    runInThisContext(clientSource, { filename: 'client.js' })

    assert.equal(loadedBundle?.id, '@local/dsh-session-bridge')
    assert.equal(typeof loadedBundle?.factory, 'function')

    const clientExports = loadedBundle.factory((id) => {
      assert.equal(id, 'react')
      return reactStub
    })

    assert.deepEqual(clientExports.inject, ['slots', 'locale'])
    assert.equal(typeof clientExports.apply, 'function')

    const effectCleanups = []
    const localeRegs = []
    const slotInjects = []
    const slotRegs = []

    const ctx = {
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
        return cleanup
      },
      locale: {
        register(ns, dicts) {
          localeRegs.push({ ns, dicts })
          return () => {}
        },
        bind(ns) {
          return (key) => localeRegs[0]?.dicts?.zh?.[key] ?? `${ns}.${key}`
        },
      },
      slots: {
        inject(slotName, factory) {
          slotInjects.push(slotName)
          const disposer = factory()
          return disposer
        },
        register(meta, renderFn) {
          slotRegs.push({ meta, renderFn })
          return () => {}
        },
      },
    }

    clientExports.apply(ctx)

    assert.equal(localeRegs.length, 1)
    assert.equal(localeRegs[0].ns, 'sessionBridge')
    assert.equal(typeof localeRegs[0].dicts.zh.nav, 'string')
    assert.equal(typeof localeRegs[0].dicts.en.nav, 'string')

    assert.deepEqual(slotInjects, ['settings.section.icon', 'settings.section'])
    assert.equal(slotRegs.length, 2)
    assert.equal(slotRegs[0].meta.name, 'settings.section.icon')
    assert.equal(slotRegs[0].meta.id, 'session-bridge')
    assert.equal(slotRegs[0].meta.order, 40)
    assert.equal(slotRegs[1].meta.name, 'settings.section')
    assert.equal(slotRegs[1].meta.id, 'session-bridge')
    assert.equal(slotRegs[1].meta.order, 40)
    assert.equal(slotRegs[1].meta.label(), '远程桥接')

    const iconWrapper = slotRegs[0].renderFn({})
    assert.equal(typeof iconWrapper.type, 'function')
    const iconTree = iconWrapper.type(iconWrapper.props)
    assert.equal(iconTree.type, 'svg')
    assert.equal(iconTree.props.fill, 'currentColor')

    const sectionTree = slotRegs[1].renderFn({})
    assert.equal(typeof sectionTree.type, 'function')
    const renderedForm = sectionTree.type(sectionTree.props)
    assert.equal(renderedForm.type, 'form')

    assert.equal(appendedStyles.length, 1)
    assert.equal(appendedStyles[0].getAttribute('data-plugin'), 'session-bridge')
    assert.equal(appendedStyles[0].textContent.includes('--dsw-alias-state-warning-primary'), true)

    for (const cleanup of effectCleanups) cleanup()
    assert.equal(removedStyles.length, 1)
    assert.equal(removedStyles[0], appendedStyles[0])
  })
})

window.__ModuleLoader__.load({
  id: '@local/dsh-session-bridge',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'sessionBridge'
    const CONFIG_PATH = '/plugins/session-bridge/admin/config'
    const LOGS_PATH = '/plugins/session-bridge/admin/logs'

    const STYLE_TEXT = [
      '.sb-wrap { display: flex; flex-direction: column; gap: 16px; max-width: 680px; color: var(--dsw-alias-label-primary, inherit); }',
      '.sb-head, .sb-field { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }',
      '.sb-title { margin: 0; font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary, inherit); } .sb-sub { margin: 0; font-size: 13px; color: var(--dsw-alias-label-secondary, #6b7280); }',
      '.sb-card { display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.25)); background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04)); }',
      '.sb-card-head, .sb-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; } .sb-actions { justify-content: flex-start; }',
      '.sb-card-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, inherit); }',
      '.sb-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.3)); color: var(--dsw-alias-label-secondary, #6b7280); }',
      '.sb-badge.is-on, .sb-msg.is-ok { color: var(--dsw-alias-state-success-primary, #16a34a); border-color: var(--dsw-alias-state-success-primary, #16a34a); }',
      '.sb-badge.is-warn, .sb-log-line.is-warn { color: var(--dsw-alias-state-warning-primary, #b26b00); border-color: var(--dsw-alias-state-warning-primary, #b26b00); }',
      '.sb-badge.is-bad, .sb-msg.is-err, .sb-err-text, .sb-log-line.is-error { color: var(--dsw-alias-state-error-primary, #dc2626); border-color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.sb-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }',
      '.sb-label { font-weight: 500; color: var(--dsw-alias-label-primary, inherit); } .sb-check { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }',
      '.sb-input { width: 100%; height: 34px; box-sizing: border-box; padding: 0 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.35)); background: var(--dsw-alias-bg-base, transparent); color: var(--dsw-alias-label-primary, inherit); font-size: 13px; }',
      '.sb-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary, #2563eb); } .sb-hint { font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); }',
      '.sb-err-text { font-size: 12px; word-break: break-word; } .sb-msg { font-size: 13px; } .sb-btn:disabled { opacity: 0.6; cursor: not-allowed; }',
      '.sb-btn { height: 34px; padding: 0 16px; border-radius: 8px; border: none; background: var(--dsw-alias-brand-primary, #2563eb); color: var(--dsw-alias-label-primary-foreground, #ffffff); font-size: 13px; font-weight: 500; cursor: pointer; }',
      '.sb-btn-ghost { height: 28px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.35)); background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 12px; cursor: pointer; }',
      '.sb-logs { max-height: 260px; min-height: 90px; overflow: auto; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.25)); background: var(--dsw-alias-bg-base, rgba(0,0,0,0.04)); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary, inherit); }',
      '.sb-log-line { white-space: pre-wrap; word-break: break-word; padding: 2px 0; }',
    ].join('\n')

    const zh = {
      nav: '远程桥接',
      title: '远程桥接与遥控',
      subtitle: '集中管理 HTTP Bridge 与 Telegram 遥控配置，并实时查看插件运行日志',
      loading: '正在加载配置…',
      loadFailed: '读取配置失败。',
      save: '保存并应用',
      saving: '正在保存…',
      saved: '配置已保存并应用',
      saveFailed: '保存配置失败。',
      httpTitle: 'HTTP Bridge 适配器',
      httpDesc: '为外部 Agent 与自动化脚本提供 Bearer Token 鉴权的会话控制接口',
      httpPrefixHint: '固定接口前缀：/plugins/session-bridge',
      httpBadgeActive: '已激活',
      httpBadgeNeedToken: '需配置访问令牌',
      httpBadgeDisabled: '未启用',
      httpEnable: '启用 HTTP Bridge 适配器',
      httpTokenLabel: '访问令牌（Bearer Token）',
      httpTokenEmpty: '输入访问令牌',
      httpTokenSaved: '已保存 {token}，留空保持不变',
      clearToken: '清除已存令牌',
      tgTitle: 'Telegram 遥控适配器',
      tgDesc: '通过 Bot 长轮询在移动端管理会话、响应提问并接收定时任务推送',
      tgBadgeConnected: '已连接 @{bot}',
      tgBadgeError: '异常',
      tgBadgeConnecting: '已启用连接中',
      tgBadgeNeedConfig: '缺少令牌或用户 ID',
      tgBadgeDisabled: '未启用',
      tgLastErrorLabel: '最近错误：',
      tgEnable: '启用 Telegram 遥控适配器',
      tgTokenLabel: 'Bot Token',
      tgTokenEmpty: '输入 Telegram Bot Token',
      tgTokenSaved: '已保存 {token}，留空保持不变',
      tgAllowedLabel: '允许的用户 ID',
      tgAllowedPlaceholder: '多个数字 ID 用逗号或空格分隔',
      tgProxyModeLabel: '代理模式',
      tgProxyDirect: '直接连接',
      tgProxySystem: '跟随系统',
      tgProxyManual: '手工配置',
      tgProxyLabel: 'HTTP 代理地址',
      tgProxyPlaceholder: '例如 http://127.0.0.1:7890',
      tgPollLabel: '长轮询超时（1–60 秒）',
      tgMaxLenLabel: '单条消息上限（500–4096 字符）',
      logsTitle: '运行日志',
      logsDesc: '仅展示插件内存缓冲中的最近记录，敏感密钥已自动脱敏',
      logsClear: '清空视图',
      logsEmpty: '暂无日志记录',
      logsError: '日志拉取异常：',
    }

    const en = {
      nav: 'Session Bridge',
      title: 'Session Bridge & Remote Control',
      subtitle: 'Configure HTTP Bridge and Telegram remote control with live read-only logs',
      loading: 'Loading configuration…',
      loadFailed: 'Failed to load configuration.',
      save: 'Save & Apply',
      saving: 'Saving…',
      saved: 'Configuration saved and applied',
      saveFailed: 'Failed to save configuration.',
      httpTitle: 'HTTP Bridge Adapter',
      httpDesc: 'Provide Bearer Token guarded session control endpoints for external agents',
      httpPrefixHint: 'Route prefix: /plugins/session-bridge',
      httpBadgeActive: 'Active',
      httpBadgeNeedToken: 'Token Required',
      httpBadgeDisabled: 'Disabled',
      httpEnable: 'Enable HTTP Bridge adapter',
      httpTokenLabel: 'Access Token (Bearer Token)',
      httpTokenEmpty: 'Enter access token',
      httpTokenSaved: 'Saved {token}, leave blank to keep',
      clearToken: 'Clear saved token',
      tgTitle: 'Telegram Remote Adapter',
      tgDesc: 'Control sessions, answer prompts, and receive scheduled task alerts via Bot polling',
      tgBadgeConnected: 'Connected @{bot}',
      tgBadgeError: 'Error',
      tgBadgeConnecting: 'Connecting',
      tgBadgeNeedConfig: 'Token or User ID Required',
      tgBadgeDisabled: 'Disabled',
      tgLastErrorLabel: 'Last error: ',
      tgEnable: 'Enable Telegram remote adapter',
      tgTokenLabel: 'Bot Token',
      tgTokenEmpty: 'Enter Telegram Bot Token',
      tgTokenSaved: 'Saved {token}, leave blank to keep',
      tgAllowedLabel: 'Allowed User IDs',
      tgAllowedPlaceholder: 'Numeric IDs separated by commas or spaces',
      tgProxyModeLabel: 'Proxy Mode',
      tgProxyDirect: 'Direct Connection',
      tgProxySystem: 'Follow System',
      tgProxyManual: 'Manual',
      tgProxyLabel: 'HTTP Proxy URL',
      tgProxyPlaceholder: 'e.g. http://127.0.0.1:7890',
      tgPollLabel: 'Long Poll Timeout (1–60 s)',
      tgMaxLenLabel: 'Max Message Length (500–4096 chars)',
      logsTitle: 'Runtime Logs',
      logsDesc: 'Read-only ring buffer entries with sensitive tokens redacted',
      logsClear: 'Clear View',
      logsEmpty: 'No log entries yet',
      logsError: 'Log polling failed: ',
    }

    function cleanErrorText(err) {
      const raw = err instanceof Error ? err.message : String(err ?? '')
      const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
      if (!cleaned) return ''
      return cleaned.length <= 160 ? cleaned : `${cleaned.slice(0, 159)}…`
    }

    async function requestJson(url, body) {
      const options = body === undefined
        ? { method: 'GET', credentials: 'same-origin' }
        : {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      const response = await fetch(url, options)
      const data = await response.json().catch(() => null)
      if (!response.ok || !data?.ok) {
        throw new Error(cleanErrorText(data?.error) || `HTTP ${response.status}.`)
      }
      return data
    }

    function formatTemplate(template, vars) {
      let text = String(template ?? '')
      for (const [key, val] of Object.entries(vars)) {
        text = text.replace(`{${key}}`, String(val ?? ''))
      }
      return text
    }

    function resolveHttpBadge(httpCfg, t) {
      if (!httpCfg?.enabled) return { text: t('httpBadgeDisabled'), cls: 'sb-badge' }
      if (httpCfg.hasToken) return { text: t('httpBadgeActive'), cls: 'sb-badge is-on' }
      return { text: t('httpBadgeNeedToken'), cls: 'sb-badge is-warn' }
    }

    function resolveTelegramBadge(tgCfg, tgStatus, t) {
      if (!tgCfg?.enabled) return { text: t('tgBadgeDisabled'), cls: 'sb-badge' }
      if (tgStatus?.lastError) return { text: t('tgBadgeError'), cls: 'sb-badge is-bad' }
      const hasUsers = Array.isArray(tgCfg.allowedUserIds) && tgCfg.allowedUserIds.length > 0
      if (!tgCfg.hasToken || !hasUsers) return { text: t('tgBadgeNeedConfig'), cls: 'sb-badge is-warn' }
      if (tgStatus?.running && tgStatus?.botUsername) {
        const text = formatTemplate(t('tgBadgeConnected', { bot: tgStatus.botUsername }), { bot: tgStatus.botUsername })
        return { text, cls: 'sb-badge is-on' }
      }
      return { text: t('tgBadgeConnecting'), cls: 'sb-badge is-warn' }
    }

    function SectionIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': true },
        h('path', { d: 'M7 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm10 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM7 13a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm10 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM9.5 7.25h5v1.5h-5v-1.5Zm0 8h5v1.5h-5v-1.5ZM11.25 9.5h1.5v5h-1.5v-5Z' }))
    }

    const checkRow = (label, checked, onChange) => h(
      'label',
      { className: 'sb-check' },
      h('input', { type: 'checkbox', checked, onChange: (e) => onChange(Boolean(e.target.checked)) }),
      h('span', null, label),
    )

    const fieldBox = (label, inputProps, extra = null) => h(
      'div',
      { className: 'sb-field' },
      h('span', { className: 'sb-label' }, label),
      h('input', { className: 'sb-input', ...inputProps }),
      extra,
    )

    function Section({ t }) {
      const [loading, setLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [status, setStatus] = useState(null)
      const [httpEnabled, setHttpEnabled] = useState(true)
      const [httpToken, setHttpToken] = useState('')
      const [clearHttpToken, setClearHttpToken] = useState(false)
      const [tgEnabled, setTgEnabled] = useState(false)
      const [tgToken, setTgToken] = useState('')
      const [clearTgToken, setClearTgToken] = useState(false)
      const [allowedIds, setAllowedIds] = useState('')
      const [tgProxyMode, setTgProxyMode] = useState('system')
      const [proxy, setProxy] = useState('')
      const [pollTimeout, setPollTimeout] = useState('30')
      const [maxMsgLen, setMaxMsgLen] = useState('4096')
      const [logs, setLogs] = useState([])
      const [logErr, setLogErr] = useState('')
      const logSeqRef = useRef(0)

      const applyServerState = (data) => {
        const nextCfg = data?.config ?? {}
        setCfg(nextCfg)
        setStatus(data?.status ?? {})
        setHttpEnabled(Boolean(nextCfg.http?.enabled))
        setHttpToken('')
        setClearHttpToken(false)
        setTgEnabled(Boolean(nextCfg.telegram?.enabled))
        setTgToken('')
        setClearTgToken(false)
        setAllowedIds(Array.isArray(nextCfg.telegram?.allowedUserIds) ? nextCfg.telegram.allowedUserIds.join(', ') : '')
        setTgProxyMode(nextCfg.telegram?.proxyMode || 'system')
        setProxy(nextCfg.telegram?.proxy ?? '')
        setPollTimeout(String(nextCfg.telegram?.pollTimeoutSec ?? 30))
        setMaxMsgLen(String(nextCfg.telegram?.maxMessageLength ?? 4096))
      }

      useEffect(() => {
        let stopped = false
        requestJson(CONFIG_PATH)
          .then((data) => { if (!stopped) applyServerState(data) })
          .catch((err) => { if (!stopped) setNotice({ type: 'err', text: cleanErrorText(err) || t('loadFailed') }) })
          .finally(() => { if (!stopped) setLoading(false) })
        return () => { stopped = true }
      }, [])

      useEffect(() => {
        let stopped = false
        const pullLogs = async () => {
          try {
            const data = await requestJson(`${LOGS_PATH}?after=${logSeqRef.current}`)
            if (stopped) return
            setLogErr('')
            if (data.status) setStatus(data.status)
            const incoming = Array.isArray(data.entries) ? data.entries : []
            const fresh = incoming.filter((entry) => Number(entry?.seq) > logSeqRef.current)
            const maxSeq = fresh.reduce((acc, entry) => Math.max(acc, Number(entry.seq)), logSeqRef.current)
            logSeqRef.current = Math.max(maxSeq, Number(data.seq) || 0)
            if (fresh.length > 0) setLogs((prev) => prev.concat(fresh).slice(-400))
          } catch (err) {
            if (!stopped) setLogErr(cleanErrorText(err) || t('loadFailed'))
          }
        }
        void pullLogs()
        const timer = setInterval(() => { void pullLogs() }, 1500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [])

      const handleSave = async (event) => {
        if (event?.preventDefault) event.preventDefault()
        if (saving) return
        setSaving(true)
        setNotice(null)
        try {
          const httpPatch = { enabled: httpEnabled }
          if (clearHttpToken) httpPatch.clearToken = true
          else if (httpToken.trim() !== '') httpPatch.token = httpToken.trim()

          const tgPatch = {
            enabled: tgEnabled,
            allowedUserIds: allowedIds,
            proxyMode: tgProxyMode,
            ...(tgProxyMode === 'manual' ? { proxy } : {}),
            pollTimeoutSec: pollTimeout.trim() === '' ? '' : Number(pollTimeout),
            maxMessageLength: maxMsgLen.trim() === '' ? '' : Number(maxMsgLen),
          }
          if (clearTgToken) tgPatch.clearToken = true
          else if (tgToken.trim() !== '') tgPatch.token = tgToken.trim()

          const data = await requestJson(CONFIG_PATH, { http: httpPatch, telegram: tgPatch })
          applyServerState(data)
          setNotice({ type: 'ok', text: t('saved') })
        } catch (err) {
          setNotice({ type: 'err', text: cleanErrorText(err) || t('saveFailed') })
        } finally {
          setSaving(false)
        }
      }

      const httpBadge = resolveHttpBadge(cfg?.http, t)
      const tgBadge = resolveTelegramBadge(cfg?.telegram, status?.telegram, t)
      const lastTgError = cleanErrorText(status?.telegram?.lastError)
      const httpPh = cfg?.http?.hasToken
        ? formatTemplate(t('httpTokenSaved', { token: cfg.http.tokenMask }), { token: cfg.http.tokenMask })
        : t('httpTokenEmpty')
      const tgPh = cfg?.telegram?.hasToken
        ? formatTemplate(t('tgTokenSaved', { token: cfg.telegram.tokenMask }), { token: cfg.telegram.tokenMask })
        : t('tgTokenEmpty')
      const orderedLogs = [...logs].reverse()
      const tokenField = (label, val, setVal, clr, setClr, ph) => fieldBox(
        label,
        { type: 'password', autoComplete: 'off', spellCheck: false, value: val, placeholder: ph, onChange: (e) => setVal(e.target.value) },
        checkRow(t('clearToken'), clr, setClr),
      )

      return h(
        'form',
        { className: 'sb-wrap', onSubmit: handleSave },
        h('div', { className: 'sb-head' }, h('h3', { className: 'sb-title' }, t('title')), h('p', { className: 'sb-sub' }, t('subtitle'))),
        loading && h('div', { className: 'sb-hint' }, t('loading')),
        h('section', { className: 'sb-card' },
          h('div', { className: 'sb-card-head' }, h('h4', { className: 'sb-card-title' }, t('httpTitle')), h('span', { className: httpBadge.cls }, httpBadge.text)),
          h('div', { className: 'sb-hint' }, t('httpDesc')),
          checkRow(t('httpEnable'), httpEnabled, setHttpEnabled),
          tokenField(t('httpTokenLabel'), httpToken, setHttpToken, clearHttpToken, setClearHttpToken, httpPh),
          h('div', { className: 'sb-hint' }, t('httpPrefixHint')),
        ),
        h('section', { className: 'sb-card' },
          h('div', { className: 'sb-card-head' }, h('h4', { className: 'sb-card-title' }, t('tgTitle')), h('span', { className: tgBadge.cls }, tgBadge.text)),
          h('div', { className: 'sb-hint' }, t('tgDesc')),
          lastTgError !== '' && h('div', { className: 'sb-err-text' }, `${t('tgLastErrorLabel')}${lastTgError}`),
          checkRow(t('tgEnable'), tgEnabled, setTgEnabled),
          h('div', { className: 'sb-grid' },
            tokenField(t('tgTokenLabel'), tgToken, setTgToken, clearTgToken, setClearTgToken, tgPh),
            fieldBox(t('tgAllowedLabel'), { type: 'text', value: allowedIds, placeholder: t('tgAllowedPlaceholder'), onChange: (e) => setAllowedIds(e.target.value) }),
            h('div', { className: 'sb-field' },
              h('span', { className: 'sb-label' }, t('tgProxyModeLabel')),
              h('select', { className: 'sb-input', value: tgProxyMode, onChange: (e) => setTgProxyMode(e.target.value) },
                h('option', { value: 'direct' }, t('tgProxyDirect')), h('option', { value: 'system' }, t('tgProxySystem')), h('option', { value: 'manual' }, t('tgProxyManual')),
              ),
            ),
            tgProxyMode === 'manual' && fieldBox(t('tgProxyLabel'), { type: 'text', value: proxy, placeholder: t('tgProxyPlaceholder'), onChange: (e) => setProxy(e.target.value) }),
            fieldBox(t('tgPollLabel'), { type: 'number', min: 1, max: 60, value: pollTimeout, onChange: (e) => setPollTimeout(e.target.value) }),
            fieldBox(t('tgMaxLenLabel'), { type: 'number', min: 500, max: 4096, value: maxMsgLen, onChange: (e) => setMaxMsgLen(e.target.value) }),
          ),
        ),
        h('div', { className: 'sb-actions' },
          h('button', { className: 'sb-btn', type: 'submit', disabled: saving }, saving ? t('saving') : t('save')),
          notice && h('span', { className: notice.type === 'ok' ? 'sb-msg is-ok' : 'sb-msg is-err' }, notice.text),
        ),
        h('section', { className: 'sb-card' },
          h('div', { className: 'sb-card-head' },
            h('h4', { className: 'sb-card-title' }, t('logsTitle')),
            h('button', { className: 'sb-btn-ghost', type: 'button', onClick: () => setLogs([]) }, t('logsClear')),
          ),
          h('div', { className: 'sb-hint' }, t('logsDesc')),
          logErr !== '' && h('div', { className: 'sb-err-text' }, `${t('logsError')}${logErr}`),
          h('div', { className: 'sb-logs' },
            orderedLogs.length === 0
              ? h('div', { className: 'sb-hint' }, t('logsEmpty'))
              : orderedLogs.map((entry) => h('div', {
                key: entry.seq,
                className: entry.level === 'error' ? 'sb-log-line is-error' : (entry.level === 'warn' ? 'sb-log-line is-warn' : 'sb-log-line'),
              }, `${new Date(entry.time).toLocaleTimeString()} [${entry.scope}] ${entry.message}`)),
          ),
        ),
      )
    }

    exports.inject = ['slots', 'locale']
    exports.apply = function (ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-bridge: dictionaries')
      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'session-bridge')
        style.textContent = STYLE_TEXT
        document.head.appendChild(style)
        return () => style.remove()
      }, 'session-bridge: styles')
      const t = ctx.locale.bind(NS)
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name: 'settings.section.icon', id: 'session-bridge', order: 40, locale: NS }, (props) => h(SectionIcon, props)))
      ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'session-bridge', order: 40, label: () => t('nav'), locale: NS }, (slotProps) => h(Section, { ...slotProps, t: slotProps.t ?? t })))
    }

    return module.exports
  },
})

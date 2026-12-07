/**
 * @dsh-neigong/legacy-probe 浏览器端 UI：
 * 1. 输入框左下角 per-session 状态胶囊（默认关，显示当前会话模式与启动进度）
 * 2. Portal 挂载到 document.body 的三合一控制台（模式切换 / 4 大内功台对接向导 / 本机体检 Doctor）
 * 3. `/` 输入菜单注册 4 个 `/probe:*` 场景向导，选完直接弹窗填表、预览 Prompt 并插入草稿（不自动发送）
 */
window.__ModuleLoader__.load({
  id: '@dsh-neigong/legacy-probe',
  factory(require) {
    const React = require('react')
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { ReactDOM = null }
    const h = React.createElement

    const API = {
      status: '/ent-legacy-probe/status',
      profile: '/ent-legacy-probe/profile',
      doctor: '/ent-legacy-probe/doctor',
      workflow: '/ent-legacy-probe/workflow',
    }

    const CSS = [
      '.ng-probe-chip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;transition:border-color .15s,color .15s,background .15s}',
      '.ng-probe-chip:hover{border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}',
      '.ng-probe-chip[data-active="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}',
      '.ng-probe-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}',
      '.ng-probe-backdrop{position:fixed;inset:0;z-index:1200;background:rgba(0,0,0,.48);display:flex;align-items:center;justify-content:center;padding:16px}',
      '.ng-probe-modal{width:min(760px,95vw);max-height:88vh;overflow:auto;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:20px 22px;box-shadow:0 20px 64px rgba(0,0,0,.42);font-size:13px}',
      '.ng-probe-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}',
      '.ng-probe-head h3{margin:0;font-size:15px;font-weight:600}',
      '.ng-probe-sub{margin:2px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.ng-probe-tabs{display:flex;gap:6px;border-bottom:1px solid var(--dsw-alias-border-l3);padding-bottom:10px;margin-bottom:14px}',
      '.ng-probe-tab{padding:5px 12px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px}',
      '.ng-probe-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);font-weight:500}',
      '.ng-probe-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
      '.ng-probe-card{text-align:left;padding:12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px}',
      '.ng-probe-card[data-selected="true"]{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}',
      '.ng-probe-card strong{font-size:13px}',
      '.ng-probe-card span{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.45}',
      '.ng-probe-field{display:block;margin-top:10px}',
      '.ng-probe-field label{display:block;font-size:12px;font-weight:500;margin-bottom:4px}',
      '.ng-probe-field input,.ng-probe-field select,.ng-probe-field textarea{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:inherit;font-size:13px}',
      '.ng-probe-field small{display:block;margin-top:3px;color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.ng-probe-preview{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;min-height:160px;font-size:12px;line-height:1.5}',
      '.ng-probe-err{margin-top:10px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px}',
      '.ng-probe-meta{margin-top:12px;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.ng-probe-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}',
      '.ng-probe-btn{padding:7px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}',
      '.ng-probe-btn[data-primary="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff}',
      '.ng-probe-btn:disabled{opacity:.45;cursor:default}',
    ].join('')

    // 在全局 symbol 上共享打开弹窗请求，避免 HMR 热重载导致 `/` 菜单源与弹窗状态失联
    const shared = (globalThis[Symbol.for('dsh-neigong.legacy-probe.ui')] ??= {
      requests: new Map(),
      listeners: new Set(),
      seq: 0,
      cachedWorkflows: [],
    })
    const notify = () => { for (const fn of [...shared.listeners]) fn() }
    const openModal = (sessionId, tab, workflowId = '') => {
      shared.requests.set(String(sessionId || 'default'), { tab, workflowId, seq: ++shared.seq })
      notify()
    }
    const closeModal = (sessionId) => {
      if (shared.requests.delete(String(sessionId || 'default'))) notify()
    }

    async function callApi(url, body) {
      const res = await fetch(url, body === undefined
        ? { credentials: 'same-origin', headers: { accept: 'application/json' } }
        : {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
      return res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
    }

    function renderPortal(node) {
      if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
        return ReactDOM.createPortal(node, document.body)
      }
      return node
    }

    function ProbeControl({ sessionId, inputActions, useInput }) {
      const sid = String(sessionId || 'default')
      const draft = typeof useInput === 'function' ? useInput((s) => s.draft) : ''
      const [, setTick] = React.useState(0)
      const [status, setStatus] = React.useState(null)
      const [doctor, setDoctor] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [tab, setTab] = React.useState('mode')
      const [selectedWf, setSelectedWf] = React.useState('har-to-extension')
      const [values, setValues] = React.useState({})
      const [preview, setPreview] = React.useState('')
      const [autoEnable, setAutoEnable] = React.useState(true)

      const req = shared.requests.get(sid)
      const isOpen = req !== undefined

      const refreshStatus = React.useCallback(async () => {
        const res = await callApi(`${API.status}?sessionId=${encodeURIComponent(sid)}`)
        if (res?.ok) {
          setStatus(res)
          if (Array.isArray(res.workflows) && res.workflows.length > 0) {
            shared.cachedWorkflows = res.workflows
          }
        }
        return res
      }, [sid])

      React.useEffect(() => {
        const listener = () => setTick((t) => t + 1)
        shared.listeners.add(listener)
        return () => { shared.listeners.delete(listener) }
      }, [])

      React.useEffect(() => {
        void refreshStatus()
      }, [refreshStatus])

      React.useEffect(() => {
        if (!req) return
        setTab(req.tab || 'mode')
        if (req.workflowId) {
          setSelectedWf(req.workflowId)
          setValues({})
          setPreview('')
        }
        setError('')
        void refreshStatus()
      }, [req?.seq, refreshStatus])

      const workflows = status?.workflows ?? shared.cachedWorkflows ?? []
      const activeWf = workflows.find((w) => w.id === selectedWf) ?? workflows[0]

      const switchProfile = async (profile) => {
        setBusy(true)
        setError('')
        try {
          const res = await callApi(API.profile, { sessionId: sid, profile })
          if (!res?.ok) {
            setError(res?.error || '切换模式失败')
          } else {
            await refreshStatus()
          }
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const runDoctor = async () => {
        setBusy(true)
        setError('')
        try {
          const res = await callApi(API.doctor)
          if (res?.ok) setDoctor(res.report)
          else setError(res?.error || '环境体检失败')
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      React.useEffect(() => {
        if (isOpen && tab === 'doctor' && !doctor) void runDoctor()
      }, [isOpen, tab])

      React.useEffect(() => {
        if (!isOpen) return
        const onKeyDown = (e) => {
          if (e.key === 'Escape') closeModal(sid)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [isOpen, sid])

      const buildPreview = async (andInsert = false) => {
        if (!activeWf) return
        setBusy(true)
        setError('')
        try {
          const res = await callApi(API.workflow, {
            sessionId: sid,
            workflowId: activeWf.id,
            values,
            autoEnable: andInsert ? autoEnable : false,
          })
          if (!res?.ok) {
            setError(res?.error || '生成向导指令失败')
            return
          }
          setPreview(res.prompt || '')
          if (andInsert) {
            if (inputActions?.setDraft) {
              inputActions.setDraft(draft ? `${draft}\n\n${res.prompt}` : res.prompt)
              await refreshStatus()
              closeModal(sid)
            } else {
              await refreshStatus()
              setError('未能自动填入当前输入框，请复制上方生成的工程指令。')
            }
          }
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const curProfile = status?.session?.profile ?? 'off'
      const stage = status?.daemon?.stage ?? 'off'
      const active = curProfile !== 'off'
      const dotColor = active && stage === 'connected'
        ? 'var(--dsw-alias-brand-primary)'
        : active ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-border-l3)'
      const chipLabel = !active
        ? '老系统勘测'
        : stage !== 'connected' && stage !== 'off'
          ? '勘测启动中…'
          : `老系统勘测 · ${status?.session?.profileInfo?.shortLabel ?? curProfile}`

      const modal = !isOpen ? null : renderPortal(
        h('div', {
          className: 'ng-probe-backdrop',
          onClick: (e) => { if (e.target === e.currentTarget) closeModal(sid) },
          onKeyDown: (e) => { if (e.key === 'Escape') closeModal(sid) },
        },
        h('section', { className: 'ng-probe-modal', role: 'dialog', 'aria-modal': true, 'aria-label': '内功台老系统勘测工作台' },
          h('div', { className: 'ng-probe-head' },
            h('div', null,
              h('h3', null, '老系统勘测工作台（内功台定制）'),
              h('p', { className: 'ng-probe-sub' }, '仅对当前会话生效；默认关闭零上下文占用，高危二进制与注入工具族已在进程层隔离。'),
            ),
            h('button', { type: 'button', className: 'ng-probe-btn', onClick: () => closeModal(sid) }, '关闭'),
          ),
          h('div', { className: 'ng-probe-tabs' },
            h('button', { type: 'button', className: 'ng-probe-tab', 'data-active': String(tab === 'mode'), onClick: () => setTab('mode') }, '会话模式'),
            h('button', { type: 'button', className: 'ng-probe-tab', 'data-active': String(tab === 'workflow'), onClick: () => setTab('workflow') }, '场景向导（/probe:）'),
            h('button', { type: 'button', className: 'ng-probe-tab', 'data-active': String(tab === 'doctor'), onClick: () => setTab('doctor') }, '环境体检'),
          ),
          tab === 'mode' && h('div', null,
            h('div', { className: 'ng-probe-grid' },
              h('button', {
                type: 'button',
                className: 'ng-probe-card',
                disabled: busy,
                'data-selected': String(curProfile === 'off'),
                onClick: () => switchProfile('off'),
              },
              h('strong', null, '关闭（默认）'),
              h('span', null, '0 工具注入、0 上下文占用；所有会话均关闭后自动回收后台进程。')),
              ...(status?.profiles ?? []).map((p) => h('button', {
                key: p.id,
                type: 'button',
                className: 'ng-probe-card',
                disabled: busy,
                'data-selected': String(curProfile === p.id),
                onClick: () => switchProfile(p.id),
              },
              h('strong', null, p.label),
              h('span', null, p.description))),
            ),
            status?.session && h('div', { className: 'ng-probe-meta' },
              `当前会话：${curProfile === 'off' ? '未开启' : (status.session.profileInfo?.label ?? curProfile)} · `,
              `可见工具：${status.session.visibleCount} 个（约 ${Math.max(0, Math.round((status.session.visibleBytes ?? 0) / 1024))} KB） · `,
              `后端状态：${stage}${status.daemon?.reaVersion ? `（REA v${status.daemon.reaVersion}）` : ''}`,
            ),
          ),
          tab === 'workflow' && h('div', null,
            h('div', { className: 'ng-probe-field' },
              h('label', null, '选择内功台老系统对接向导'),
              h('select', {
                value: activeWf?.id ?? '',
                onChange: (e) => { setSelectedWf(e.target.value); setValues({}); setPreview(''); setError('') },
              }, workflows.map((w) => h('option', { key: w.id, value: w.id }, `${w.title}（/${w.slashKey}）`))),
              activeWf && h('small', null, activeWf.description),
            ),
            ...(activeWf?.fields ?? []).map((f) => h('div', { key: f.name, className: 'ng-probe-field' },
              h('label', null, `${f.label}${f.required ? ' *' : '（可选）'}`),
              h('input', {
                value: values[f.name] ?? (f.defaultValue ?? ''),
                placeholder: f.placeholder ?? '',
                onChange: (e) => { setValues((prev) => ({ ...prev, [f.name]: e.target.value })); setPreview(''); setError('') },
              }),
              f.hint && h('small', null, f.hint),
            )),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 12, fontSize: 12 } },
              h('input', { type: 'checkbox', checked: autoEnable, onChange: (e) => setAutoEnable(e.target.checked) }),
              `插入草稿时自动为当前会话开启推荐模式（${activeWf?.recommendedProfile ?? 'web'}）`,
            ),
            preview && h('div', { className: 'ng-probe-field' },
              h('label', null, '生成的工程指令预览'),
              h('textarea', { className: 'ng-probe-preview', readOnly: true, value: preview }),
            ),
            h('div', { className: 'ng-probe-foot' },
              h('button', { type: 'button', className: 'ng-probe-btn', disabled: busy, onClick: () => buildPreview(false) }, '预览指令'),
              h('button', { type: 'button', className: 'ng-probe-btn', 'data-primary': 'true', disabled: busy, onClick: () => buildPreview(true) }, busy ? '处理中…' : '插入输入框（不自动发送）'),
            ),
          ),
          tab === 'doctor' && h('div', null,
            doctor
              ? h('div', { className: 'ng-probe-meta' },
                  h('div', null, `总体状态：${doctor.ok ? '✅ 就绪' : '❌ 存在阻塞项'}`),
                  h('div', null, `REA 依赖：${doctor.rea?.installed ? `v${doctor.rea.version}（需要 Node ${doctor.rea.nodeRange}）` : doctor.rea?.error}`),
                  h('div', null, `Node 解释器：${doctor.node?.ok ? `${doctor.node.version} · ${doctor.node.path}` : doctor.node?.error}`),
                  h('div', null, `进程级安全工具族：${(doctor.security?.processFamilies ?? []).join(', ')}`),
                  h('div', null, `已隔离高危族：${(doctor.security?.blockedFamilies ?? []).join(', ')}`),
                )
              : h('div', { className: 'ng-probe-meta' }, '正在检查本机运行环境…'),
            h('div', { className: 'ng-probe-foot' },
              h('button', { type: 'button', className: 'ng-probe-btn', disabled: busy, onClick: runDoctor }, '重新体检'),
            ),
          ),
          error && h('div', { className: 'ng-probe-err', role: 'alert' }, error),
        )),
      )

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'ng-probe-chip',
          'data-active': String(active),
          title: active ? '点击切换老系统勘测模式、唤起对接向导或关闭以释放上下文' : '点击为当前会话按需开启老系统勘测（默认关闭，0 上下文占用）',
          onClick: () => openModal(sid, 'mode'),
        },
        h('span', { className: 'ng-probe-dot', style: { background: dotColor } }),
        chipLabel),
        modal,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.dataset.plugin = '@dsh-neigong/legacy-probe'
        style.textContent = CSS
        ctx.effect(() => {
          document.head.append(style)
          return () => style.remove()
        }, 'legacy-probe: styles')

        ctx.get('slots').inject('conversation.input.left', () => ctx.get('slots').register(
          {
            name: 'conversation.input.left',
            id: 'legacy-probe-chip',
            order: 25,
            inject: (sessionId) => ({ sessionId: String(sessionId || 'default') }),
          },
          (props) => h(ProbeControl, props),
        ))

        ctx.effect(() => {
          try {
            const triggers = ctx.get('inputTriggers')
            if (!triggers || typeof triggers.registerSource !== 'function') return () => {}
            const source = {
              trigger: '/',
              name: 'legacy-probe',
              order: 4,
              async candidates(session, { query }) {
                if (shared.cachedWorkflows.length === 0) {
                  const res = await callApi(`${API.status}?sessionId=${encodeURIComponent(session?.sessionId || 'default')}`).catch(() => null)
                  if (Array.isArray(res?.workflows)) shared.cachedWorkflows = res.workflows
                }
                const needle = String(query ?? '').toLowerCase()
                return shared.cachedWorkflows
                  .filter((w) => w.slashKey.toLowerCase().includes(needle) || w.title.toLowerCase().includes(needle))
                  .map((w) => ({ name: w.slashKey, description: `${w.title} — ${w.description}` }))
              },
              onPick(pick) {
                const sid = pick?.session?.sessionId || 'default'
                const key = String(pick?.candidate?.name ?? '')
                const wf = shared.cachedWorkflows.find((w) => w.slashKey === key)
                openModal(sid, 'workflow', wf?.id ?? '')
                return 'handled'
              },
            }
            return triggers.registerSource(source)
          } catch {
            return () => {}
          }
        }, 'legacy-probe: slash workflows')
      },
    }
  },
})

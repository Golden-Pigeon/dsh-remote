/**
 * Settings → 远程开发 page.
 *
 * The page is a projection over the host plugin's authenticated RPC channel.
 * It owns only view state (form fields, which host is expanded); every
 * durable fact and every tunnel lives in the host process.
 *
 * @module dsh-remote-local/client/panel
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { RemoteSessionSummary, RemoteWorkspace } from '@dsh-remote/protocol'
import type { HostView } from '../hosts/types.ts'
import type { HostDetail } from '../messages.ts'
import type { RemoteHostsState } from '../host-api/contract.ts'
import { cachedHostsState, type HostsApi } from './api.ts'
import { formatUiText, localizedError } from './errors.ts'
import type { CopyKey, Translate } from './locale.ts'
import panelCss from './panel.css'

/** Props injected by the Settings page. */
interface PanelProps {
  readonly api: HostsApi
  readonly t: Translate
}

function phaseLabel(t: Translate, phase: HostView['phase']): string {
  return t(`phase.${phase}` as CopyKey)
}

function detailLabel(t: Translate, detail: HostDetail): string {
  return t(`detail.${detail}` as CopyKey)
}

const POLL_MS = 2_500

/** Render the remote-development settings page. */
export function RemoteDevelopmentPanel({ api, t }: PanelProps) {
  const [state, setState] = useState<RemoteHostsState | null>(() => cachedHostsState())
  const [error, setError] = useState<string | null>(null)
  const [pollError, setPollError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [sshHosts, setSshHosts] = useState<string[]>([])
  const [sshSuggestOpen, setSshSuggestOpen] = useState(false)
  const [sshActiveIndex, setSshActiveIndex] = useState(-1)
  const sshInputRef = useRef<HTMLInputElement>(null)
  const loadingSshHosts = useRef(false)
  const savingModel = useRef(false)
  const [expandedHost, setExpandedHost] = useState<string | null>(null)
  const [openHostCards, setOpenHostCards] = useState<Set<string>>(() => new Set())
  const [workspaces, setWorkspaces] = useState<Record<string, RemoteWorkspace[] | undefined>>({})
  const loadingWorkspaces = useRef(new Map<string, Promise<void>>())
  const [openWorkspace, setOpenWorkspace] = useState<Record<string, boolean>>({})
  const [sessions, setSessions] = useState<Record<string, RemoteSessionSummary[] | undefined>>({})
  const [workspaceDraft, setWorkspaceDraft] = useState('')
  const [form, setForm] = useState({
    sshTarget: '',
    label: '',
  })
  const sshQuery = form.sshTarget.trim().toLowerCase()
  const sshSuggestions = sshQuery === ''
    ? sshHosts
    : sshHosts.filter(host => host.toLowerCase().includes(sshQuery))

  useInjectedStyle(panelCss)

  const hosts = useMemo(() => state?.hosts ?? [], [state])

  useEffect(() => {
    if (!hosts.some(host => host.retry !== null)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [hosts])

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const next = await api.state()
        if (!cancelled && !savingModel.current) {
          setState(next)
          setPollError(null)
        }
      } catch (failure) {
        if (!cancelled) setPollError(localizedError(t, failure, t('settings.unavailable')))
      }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, POLL_MS)
    const onFocus = (): void => { void load() }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [api, t])

  useEffect(() => {
    void loadSshHosts()
  }, [api])

  useEffect(() => {
    const host = hosts.find(item => item.id === expandedHost)
    if (host?.phase === 'connected' && workspaces[host.id] === undefined) {
      void loadWorkspaces(host.id, false)
    }
  }, [hosts, expandedHost, workspaces])

  async function refresh(): Promise<void> {
    setState(await api.state())
  }

  async function loadSshHosts(): Promise<void> {
    if (loadingSshHosts.current) return
    loadingSshHosts.current = true
    try {
      const result = await api.sshHosts()
      setSshHosts(result.hosts)
    } catch {
      // Manual targets remain available when the local config cannot be read.
    } finally {
      loadingSshHosts.current = false
    }
  }

  function chooseSshHost(alias: string): void {
    setForm(current => ({ ...current, sshTarget: alias }))
    setSshSuggestOpen(false)
    setSshActiveIndex(-1)
    sshInputRef.current?.focus()
  }

  function onSshKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Escape') {
      // While suggestions are visible, Escape belongs to this field and must
      // not bubble to the Settings modal's close shortcut.
      if (sshSuggestOpen && sshSuggestions.length > 0) {
        event.preventDefault()
        event.stopPropagation()
      }
      setSshSuggestOpen(false)
      setSshActiveIndex(-1)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (sshSuggestions.length === 0) return
      event.preventDefault()
      setSshSuggestOpen(true)
      setSshActiveIndex(current => {
        if (current < 0) return event.key === 'ArrowDown' ? 0 : sshSuggestions.length - 1
        const delta = event.key === 'ArrowDown' ? 1 : -1
        return Math.max(0, Math.min(sshSuggestions.length - 1, current + delta))
      })
      return
    }
    if (event.key === 'Enter' && sshSuggestOpen && sshActiveIndex >= 0) {
      const alias = sshSuggestions[sshActiveIndex]
      if (alias !== undefined) {
        event.preventDefault()
        chooseSshHost(alias)
      }
    }
  }

  async function run(key: string, task: () => Promise<void>): Promise<void> {
    setBusy(key)
    setError(null)
    try {
      await task()
      await refresh()
    } catch (failure) {
      setNotice(null)
      setError(localizedError(t, failure, t('settings.operationFailed')))
      // Drop an optimistic checkbox change if the host rejected it.
      await refresh().catch(() => {})
    } finally {
      setBusy(null)
    }
  }

  /**
   * Save a model setting without toggling the global busy state. Model changes
   * are optimistic and quick; disabling every button/checkbox for the request
   * made the whole panel visibly blink.
   */
  async function saveModel(apply: () => void, task: () => Promise<void>): Promise<void> {
    if (savingModel.current) return
    savingModel.current = true
    try {
      apply()
      setError(null)
      await task()
      await refresh()
    } catch (failure) {
      setNotice(null)
      setError(localizedError(t, failure, t('settings.operationFailed')))
      await refresh().catch(() => {})
    } finally {
      savingModel.current = false
    }
  }

  async function onCopyModelKey(value: boolean): Promise<void> {
    await saveModel(
      () => setState(current => current === null
        ? current
        : {
          ...current,
          settings: { ...current.settings, copyModelKey: value },
          hosts: current.hosts.map(host => host.copyModelKeyOverride === null
            ? { ...host, copyModelKey: value }
            : host),
        }),
      async () => {
        await api.setCopyModelKey(value)
        setNotice(t('settings.modelSettingsSaved'))
      },
    )
  }

  async function onGlobalProxy(value: boolean): Promise<void> {
    await saveModel(
      () => setState(current => current === null
        ? current
        : {
          ...current,
          settings: { ...current.settings, credentialProxy: value },
          hosts: current.hosts.map(host => host.modelSourceOverride === null
            ? { ...host, modelSource: value ? 'proxy' : 'direct' }
            : host),
        }),
      async () => {
        await api.setCredentialProxy(value)
        setNotice(t('settings.modelSettingsSaved'))
      },
    )
  }

  async function onHostSource(host: HostView, source: boolean | null): Promise<void> {
    await saveModel(
      () => setState(current => {
        if (current === null) return current
        const effective = source === null
          ? current.settings.credentialProxy ? 'proxy' : 'direct'
          : source ? 'proxy' : 'direct'
        return {
          ...current,
          hosts: current.hosts.map(item => item.id === host.id
            ? {
              ...item,
              modelSource: effective,
              modelSourceOverride: source === null ? null : effective,
            }
            : item),
        }
      }),
      async () => {
        await api.setHostModelSource(host.id, source === null ? null : source ? 'proxy' : 'direct')
        setNotice(t('settings.modelSettingsSaved'))
      },
    )
  }

  async function onHostCopy(host: HostView, copyModelKey: boolean | null): Promise<void> {
    await saveModel(
      () => setState(current => {
        if (current === null) return current
        const effective = copyModelKey === null ? current.settings.copyModelKey : copyModelKey
        return {
          ...current,
          hosts: current.hosts.map(item => item.id === host.id
            ? {
              ...item,
              copyModelKey: effective,
              copyModelKeyOverride: copyModelKey,
            }
            : item),
        }
      }),
      async () => {
        await api.setHostCopyModelKey(host.id, copyModelKey)
        setNotice(t('settings.modelSettingsSaved'))
      },
    )
  }

  async function onAdd(): Promise<void> {
    const sshTarget = form.sshTarget.trim()
    if (sshTarget === '') {
      setError(t('settings.sshRequired'))
      return
    }
    await run('add', async () => {
      await api.validateTarget(sshTarget)
      const host = await api.addHost({
        sshTarget,
        ...form.label.trim() === '' ? {} : { label: form.label.trim() },
        autoConnect: true,
      })
      setForm({ sshTarget: '', label: '' })
      setSshSuggestOpen(false)
      setSshActiveIndex(-1)
      setExpandedHost(host.id)
      setNotice(t('settings.hostSaved'))
    })
  }

  function toggleHostCard(hostId: string): void {
    setOpenHostCards(current => {
      const next = new Set(current)
      if (next.has(hostId)) next.delete(hostId)
      else next.add(hostId)
      return next
    })
  }

  async function toggleHost(host: HostView): Promise<void> {
    if (expandedHost === host.id) {
      setExpandedHost(null)
      return
    }
    setExpandedHost(host.id)
    await loadWorkspaces(host.id)
  }

  async function loadWorkspaces(hostId: string, refresh = true): Promise<void> {
    // Automatic loads share pending work; explicit refreshes need a later snapshot.
    let pending: Promise<void> | undefined
    while ((pending = loadingWorkspaces.current.get(hostId)) !== undefined) {
      await pending
      if (!refresh) return
    }
    const request = (async () => {
      try {
        const result = await api.workspaces(hostId)
        setWorkspaces(current => ({ ...current, [hostId]: [...result.workspaces] }))
      } catch (failure) {
        setWorkspaces(current => ({ ...current, [hostId]: [] }))
        setError(localizedError(t, failure, t('settings.readWorkspacesFailed')))
      }
    })()
    loadingWorkspaces.current.set(hostId, request)
    try {
      await request
    } finally {
      loadingWorkspaces.current.delete(hostId)
    }
  }

  async function toggleWorkspace(hostId: string, workspaceId: string): Promise<void> {
    const key = `${hostId}:${workspaceId}`
    const next = !(openWorkspace[key] ?? false)
    setOpenWorkspace(current => ({ ...current, [key]: next }))
    if (!next || sessions[key] !== undefined) return
    setSessions(current => ({ ...current, [key]: undefined }))
    try {
      const result = await api.sessions(hostId, workspaceId)
      setSessions(current => ({ ...current, [key]: [...result.sessions] }))
    } catch (failure) {
      setSessions(current => ({ ...current, [key]: [] }))
      setError(localizedError(t, failure, t('settings.readSessionsFailed')))
    }
  }

  async function addWorkspace(host: HostView): Promise<void> {
    const path = workspaceDraft.trim()
    if (path === '') {
      setError(t('settings.pathRequired'))
      return
    }
    setBusy(`workspace:${host.id}`)
    setError(null)
    try {
      await api.createWorkspace(host.id, { path })
      setWorkspaceDraft('')
      await loadWorkspaces(host.id)
      setExpandedHost(host.id)
    } catch (failure) {
      setError(localizedError(t, failure, t('settings.addWorkspaceFailed')))
    } finally {
      setBusy(null)
    }
  }



  async function newSession(host: HostView, workspaceId: string): Promise<void> {
    setBusy(`create:${host.id}:${workspaceId}`)
    setError(null)
    try {
      const created = await api.startBlankSession(host.id, { workspaceId })
      const key = `${host.id}:${workspaceId}`
      setOpenWorkspace(current => ({ ...current, [key]: true }))
      api.openSession(created.localSessionId)
      setNotice(t('settings.sessionOpening'))
      window.setTimeout(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      }, 80)
      const result = await api.sessions(host.id, workspaceId)
      setSessions(current => ({ ...current, [key]: [...result.sessions] }))
      const refreshed = await api.workspaces(host.id)
      setWorkspaces(current => ({ ...current, [host.id]: [...refreshed.workspaces] }))
    } catch (failure) {
      setError(localizedError(t, failure, t('settings.createSessionFailed')))
    } finally {
      setBusy(null)
    }
  }



  async function onRemove(host: HostView): Promise<void> {
    if (!window.confirm(`${t('settings.confirmRemovePrefix')}${host.label}${t('settings.confirmRemoveSuffix')}`)) return
    await run(`remove:${host.id}`, async () => {
      await api.removeHost(host.id)
      if (expandedHost === host.id) setExpandedHost(null)
      setOpenHostCards(current => {
        if (!current.has(host.id)) return current
        const next = new Set(current)
        next.delete(host.id)
        return next
      })
    })
  }

  return (
    <div className="dshr-root">
      <header className="dshr-header">
        <div>
          <h2>{t('settings.title')}</h2>
          <p className="dshr-subtitle">
            {t('settings.subtitle.lead')}
            {' '}
            {t('settings.subtitle.body')}
          </p>
        </div>
        <button
          type="button"
          className="dshr-button"
          onClick={() => { void refresh().catch(failure => setError(localizedError(t, failure, t('settings.refreshFailed')))) }}
          disabled={busy !== null}
        >
          {t('settings.refresh')}
        </button>
      </header>

      {error !== null && <p className="dshr-banner dshr-banner-error" role="alert">{error}</p>}
      {pollError !== null && <p className="dshr-banner dshr-banner-error" role="alert">{pollError}</p>}
      {notice !== null && <p className="dshr-banner dshr-banner-info" role="status">{notice}</p>}

      <section className="dshr-card" aria-busy={state?.settings === undefined}>
        <h3>{t('settings.modelKey')}</h3>
          <div className="dshr-setting-list">
            <div className="dshr-setting-row">
              <label className="dshr-setting-copy" htmlFor="dshr-global-proxy">
                <span className="dshr-setting-label">{t('settings.useLocalProxy')}</span>
                <span className="dshr-setting-description">{t('settings.useLocalProxyHint')}</span>
              </label>
              <div className="dshr-setting-control">
                <input
                  id="dshr-global-proxy"
                  className="dshr-checkbox"
                  type="checkbox"
                  checked={state?.settings?.credentialProxy ?? false}
                  disabled={busy !== null || state?.settings === undefined}
                  onChange={event => { void onGlobalProxy(event.target.checked) }}
                />
              </div>
            </div>
            <div className="dshr-setting-row">
              <label className="dshr-setting-copy" htmlFor="dshr-global-copy">
                <span className="dshr-setting-label">{t('settings.copyModelKey')}</span>
                <span className="dshr-setting-description">{t('settings.copyModelKeyHint')}</span>
              </label>
              <div className="dshr-setting-control">
                <input
                  id="dshr-global-copy"
                  className="dshr-checkbox"
                  type="checkbox"
                  checked={state?.settings?.copyModelKey ?? false}
                  disabled={busy !== null || state?.settings === undefined}
                  onChange={event => { void onCopyModelKey(event.target.checked) }}
                />
              </div>
            </div>
          </div>
          <p className="dshr-hint">{t('settings.modelDefaultsHint')}</p>
          {state?.settings === undefined && <p className="dshr-hint">{t('settings.loading')}</p>}
        </section>

      <section className="dshr-card">
        <h3>{t('settings.addHost')}</h3>
        <form
          className="dshr-form"
          onSubmit={event => {
            event.preventDefault()
            void onAdd()
          }}
        >
          <div className="dshr-field dshr-field-wide">
            <span id="dshr-ssh-target-label">{t('settings.sshTarget')}</span>
            <div className="dshr-ssh-control">
              <input
                ref={sshInputRef}
                id="dshr-ssh-target-input"
                value={form.sshTarget}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={sshSuggestOpen && sshSuggestions.length > 0}
                aria-controls="dshr-ssh-suggestions"
                aria-labelledby="dshr-ssh-target-label"
                aria-activedescendant={sshSuggestOpen && sshActiveIndex >= 0 ? 'dshr-ssh-option-' + sshActiveIndex : undefined}
                onChange={event => {
                  setForm(current => ({ ...current, sshTarget: event.target.value }))
                  setSshSuggestOpen(true)
                  setSshActiveIndex(-1)
                }}
                onFocus={() => {
                  setSshSuggestOpen(true)
                  void loadSshHosts()
                }}
                onClick={() => {
                  setSshSuggestOpen(true)
                  void loadSshHosts()
                }}
                onBlur={() => {
                  setSshSuggestOpen(false)
                  setSshActiveIndex(-1)
                }}
                onKeyDown={onSshKeyDown}
                placeholder={t('settings.sshPlaceholder')}
                autoComplete="off"
                spellCheck={false}
              />
              {sshSuggestOpen && sshSuggestions.length > 0 && (
                <div
                  className="dshr-ssh-suggest"
                  id="dshr-ssh-suggestions"
                  role="listbox"
                  aria-label={t('settings.sshTarget')}
                >
                  {sshSuggestions.map((alias, index) => (
                    <div
                      key={alias}
                      id={'dshr-ssh-option-' + index}
                      className="dshr-ssh-option"
                      role="option"
                      aria-selected={index === sshActiveIndex}
                      data-active={index === sshActiveIndex ? 'true' : 'false'}
                      onMouseDown={event => {
                        event.preventDefault()
                        chooseSshHost(alias)
                      }}
                      onMouseEnter={() => setSshActiveIndex(index)}
                    >
                      {alias}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <span className="dshr-hint">{t('settings.sshTargetHint')}</span>
          </div>
          <label className="dshr-field">
            <span>{t('settings.label')}</span>
            <input
              value={form.label}
              onChange={event => setForm(current => ({ ...current, label: event.target.value }))}
              placeholder={t('settings.labelPlaceholder')}
            />
          </label>
          <div className="dshr-form-actions">
            <button type="submit" className="dshr-button dshr-button-primary" disabled={busy !== null}>
              {busy === 'add' ? t('settings.adding') : t('settings.saveConnect')}
            </button>
            <span className="dshr-hint">{t('settings.sshHint')}</span>
          </div>
        </form>
      </section>

      <section className="dshr-card">
        <div className="dshr-section-title">
          <h3>{t('settings.hosts')}</h3>
          <span className="dshr-hint">{hosts.length} {t('settings.hostsUnit')}</span>
        </div>
        {hosts.length === 0 && <p className="dshr-empty">{t('settings.noHosts')}</p>}
        <div className="dshr-hosts">
          {hosts.map(host => (
            <article key={host.id} className="dshr-host">
              <div
                className="dshr-host-summary"
                role="button"
                tabIndex={0}
                aria-expanded={openHostCards.has(host.id)}
                aria-controls={'dshr-host-body-' + host.id}
                onClick={() => toggleHostCard(host.id)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    toggleHostCard(host.id)
                  }
                }}
              >
                <div className="dshr-host-head">
                  <div className="dshr-host-title">
                    <strong>{host.label}</strong>
                    <code>{host.sshTarget}</code>
                  </div>
                  <span className={`dshr-phase dshr-phase-${host.phase}`}>{phaseLabel(t, host.phase)}</span>
                  <span
                    className="dshr-host-chevron"
                    data-open={openHostCards.has(host.id) ? 'true' : 'false'}
                    aria-hidden="true"
                  />
                </div>
                <dl className="dshr-meta">
                  <div><dt>{t('settings.remotePort')}</dt><dd>{host.remoteAgentPort ?? '—'}</dd></div>
                  <div><dt>{t('settings.localTunnel')}</dt><dd>{host.localPort ?? '—'}</dd></div>
                  <div><dt>{t('settings.workspaces')}</dt><dd>{host.workspaceCount ?? '—'}</dd></div>
                  <div><dt>{t('settings.agent')}</dt><dd>{host.hostInfo?.agentVersion ?? '—'}</dd></div>
                  <div><dt>{t('settings.dshVersion')}</dt><dd>{host.hostInfo?.dshVersion ?? '—'}</dd></div>
                  <div><dt>{t('settings.token')}</dt><dd>{host.hasToken ? t('settings.saved') : t('settings.unsaved')}</dd></div>
                  <div><dt>{t('settings.modelProxy')}</dt><dd>{host.modelProxy ? t('settings.localProxy') : host.modelDirect ? t('settings.direct') : t('settings.remoteDefault')}</dd></div>
                </dl>
                <div className="dshr-host-divider" aria-hidden="true" />
              </div>

              {openHostCards.has(host.id) && (
                <div className="dshr-host-body" id={'dshr-host-body-' + host.id}>
              <div className="dshr-model-settings">
                <div className="dshr-model-settings-title">
                  <span>{t('settings.modelKey')}</span>
                  {(host.modelSourceOverride !== null || host.copyModelKeyOverride !== null) && (
                    <span className="dshr-badge">{t('settings.modified')}</span>
                  )}
                </div>
                <div className="dshr-setting-row">
                  <label className="dshr-setting-copy" htmlFor={`dshr-proxy-${host.id}`}>
                    <span className="dshr-setting-label">{t('settings.useLocalProxy')}</span>
                    <span className="dshr-setting-description">{t('settings.useLocalProxyHint')}</span>
                  </label>
                  <div className="dshr-setting-control">
                    {host.modelSourceOverride !== null
                      ? (
                        <button
                          type="button"
                          className="dshr-link"
                          disabled={busy !== null}
                          onClick={() => { void onHostSource(host, null) }}
                        >
                          {t('settings.reset')}
                        </button>
                      )
                      : <span className="dshr-reset-slot" aria-hidden="true" />}
                    <input
                      id={`dshr-proxy-${host.id}`}
                      className="dshr-checkbox"
                      type="checkbox"
                      checked={host.modelSource === 'proxy'}
                      disabled={busy !== null}
                      onChange={event => { void onHostSource(host, event.target.checked) }}
                    />
                  </div>
                </div>
                <div className="dshr-setting-row">
                  <label className="dshr-setting-copy" htmlFor={`dshr-copy-${host.id}`}>
                    <span className="dshr-setting-label">{t('settings.copyModelKey')}</span>
                    <span className="dshr-setting-description">{t('settings.copyModelKeyHint')}</span>
                  </label>
                  <div className="dshr-setting-control">
                    {host.copyModelKeyOverride !== null
                      ? (
                        <button
                          type="button"
                          className="dshr-link"
                          disabled={busy !== null}
                          onClick={() => { void onHostCopy(host, null) }}
                        >
                          {t('settings.reset')}
                        </button>
                      )
                      : <span className="dshr-reset-slot" aria-hidden="true" />}
                    <input
                      id={`dshr-copy-${host.id}`}
                      className="dshr-checkbox"
                      type="checkbox"
                      checked={host.copyModelKey}
                      disabled={busy !== null}
                      onChange={event => { void onHostCopy(host, event.target.checked) }}
                    />
                  </div>
                </div>
              </div>
                </div>
              )}

              {host.dshUpdate !== null && (
                <div className="dshr-update" role="status">
                  <p>
                    {t('settings.dshUpdateHint')}{' '}
                    <code>{host.dshUpdate.remoteVersion}</code> → <code>{host.dshUpdate.localVersion}</code>
                  </p>
                  <button
                    type="button"
                    className="dshr-button dshr-button-primary"
                    disabled={busy !== null || host.phase === 'installing'}
                    onClick={() => { void run(`upgrade:${host.id}`, async () => { await api.upgrade(host.id) }) }}
                  >
                    {busy === `upgrade:${host.id}` ? t('settings.dshUpdating') : t('settings.dshUpdateAction')}
                  </button>
                </div>
              )}

              {host.retry !== null
                ? (
                  <p className="dshr-detail">
                    {t('settings.retryPrefix')}{host.retry.attempt}{t('settings.retryMiddle')}
                    {Math.max(0, Math.ceil((host.retry.at - now) / 1000))}{t('settings.retrySuffix')}
                  </p>
                )
                : host.detail !== null && (
                  <p className="dshr-detail">{detailLabel(t, host.detail)}</p>
                )}
              {host.agentOutdated && (
                <p className="dshr-detail dshr-agent-outdated">
                  {host.hostInfo?.capabilities.includes('file.watch') === false
                    ? t('settings.agentMissingWatch')
                    : t('settings.agentOutdated')}
                </p>
              )}
              {host.error !== null && (
                <p className="dshr-host-error" role="alert">
                  {host.errorUi === null
                    ? t('error.unknown')
                    : formatUiText(t, host.errorUi)}
                </p>
              )}

              <div className="dshr-actions">
                {host.phase === 'connected'
                  ? (
                    <>
                      <button
                        type="button"
                        className="dshr-button"
                        disabled={busy !== null}
                        onClick={() => { void toggleHost(host) }}
                      >
                        {expandedHost === host.id ? t('settings.collapseWorkspaces') : t('settings.expandWorkspaces')}
                      </button>
                      <button
                        type="button"
                        className="dshr-button"
                        disabled={busy !== null}
                        onClick={() => { void run(`refresh:${host.id}`, async () => { await api.refresh(host.id) }) }}
                      >
                        {t('settings.rediscover')}
                      </button>
                      <button
                        type="button"
                        className="dshr-button"
                        disabled={busy !== null}
                        onClick={() => { void run(`disconnect:${host.id}`, async () => { await api.disconnect(host.id) }) }}
                      >
                        {t('settings.disconnect')}
                      </button>
                    </>
                  )
                  : (
                    <>
                      <button
                        type="button"
                        className="dshr-button dshr-button-primary"
                        disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering' || host.phase === 'connecting'}
                        onClick={() => { void run(`connect:${host.id}`, async () => { await api.connect(host.id) }) }}
                      >
                        {host.phase === 'installing' ? t('settings.installing') : host.phase === 'connecting' ? t('settings.connecting') : t('settings.connect')}
                      </button>
                      <button
                        type="button"
                        className="dshr-button"
                        disabled={busy !== null}
                        onClick={() => { void run(`refresh:${host.id}`, async () => { await api.refresh(host.id) }) }}
                      >
                        {t('settings.rediscover')}
                      </button>
                    </>
                  )}
                <button
                  type="button"
                  className="dshr-button"
                  disabled={busy !== null || host.phase === 'installing'}
                  onClick={() => { void run(`restart:${host.id}`, async () => { await api.restart(host.id) }) }}
                >
                  {busy === `restart:${host.id}` ? t('settings.restarting') : t('settings.restart')}
                </button>
                <button
                  type="button"
                  className="dshr-button"
                  disabled={busy !== null || host.phase === 'installing'}
                  onClick={() => { void run(`provision:${host.id}`, async () => { await api.provision(host.id) }) }}
                >
                  {t('settings.reprovision')}
                </button>
                <button
                  type="button"
                  className="dshr-button dshr-button-danger"
                  disabled={busy !== null}
                  onClick={() => { void onRemove(host) }}
                >
                  {t('settings.remove')}
                </button>
              </div>

              {expandedHost === host.id && (
                <div className="dshr-workspaces">
                  <div className="dshr-workspace-add">
                    <input
                      value={workspaceDraft}
                      onChange={event => setWorkspaceDraft(event.target.value)}
                      placeholder={t('settings.workspacePathPlaceholder')}
                      spellCheck={false}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          void addWorkspace(host)
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="dshr-button dshr-button-small"
                      disabled={busy !== null}
                      onClick={() => { void addWorkspace(host) }}
                    >
                      {busy === `workspace:${host.id}` ? t('settings.addingWorkspace') : t('settings.addWorkspace')}
                    </button>
                  </div>
                  {workspaces[host.id] === undefined
                    ? <p className="dshr-empty">{t('settings.readingWorkspaces')}</p>
                    : workspaces[host.id]?.length === 0
                      ? <p className="dshr-empty">{t('settings.noWorkspaces')}</p>
                      : workspaces[host.id]?.map(workspace => {
                        const workspaceKey = `${host.id}:${workspace.workspaceId}`
                        const open = openWorkspace[workspaceKey] ?? false
                        return (
                          <div key={workspace.workspaceId} className="dshr-workspace">
                            <div className="dshr-workspace-row">
                              <button
                                type="button"
                                className="dshr-workspace-head"
                                aria-expanded={open}
                                onClick={() => { void toggleWorkspace(host.id, workspace.workspaceId) }}
                              >
                                <span className="dshr-caret">{open ? '▾' : '▸'}</span>
                                <span>{workspace.title}</span>
                                <code>{workspace.path}</code>
                                <span className="dshr-count">{workspace.sessionIds.length} {t('settings.sessionsUnit')}</span>
                              </button>
                              <button
                                type="button"
                                className="dshr-button dshr-button-small"
                                disabled={busy !== null}
                                onClick={() => { void newSession(host, workspace.workspaceId) }}
                              >
                                {busy === `create:${host.id}:${workspace.workspaceId}` ? t('settings.creating') : t('settings.newSession')}
                              </button>
                            </div>
                            {open && (
                              <div className="dshr-sessions">
                                {sessions[workspaceKey] === undefined
                                  ? <p className="dshr-empty">{t('settings.readingSessions')}</p>
                                  : sessions[workspaceKey]?.length === 0
                                    ? <p className="dshr-empty">{t('settings.noSessions')}</p>
                                    : sessions[workspaceKey]?.map(session => (
                                      <div key={session.sessionId} className="dshr-session">
                                        <span className={session.live ? 'dshr-live' : 'dshr-idle'} />
                                        <code>{session.sessionId}</code>
                                        <span>{session.cwd ?? '—'}</span>
                                        <span className="dshr-count">{session.eventCount ?? '—'} {t('settings.eventsUnit')}</span>
                                      </div>
                                    ))}
                              </div>
                            )}
                          </div>
                        )
                      })}
                </div>
              )}
            </article>
          ))}
        </div>
      </section>

    </div>
  )
}

function useInjectedStyle(css: string): void {
  useEffect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-remote-local'
    tag.textContent = css
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, [css])
}

/**
 * 项目共享凭据 / 有效会话池可视化视图。
 *
 * 展示项目内所有由 Worker/用户登记的有效会话（Cookie / Bearer / Header / Basic / 账号），
 * 支持按状态筛选、查看脱敏预览或按需展开明文、一键复制、切换状态（有效/过期/撤销）、删除与手工录入。
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { ProjectTranslate } from './locales.ts'
import css from './CredentialsView.module.css'

type CredKind = 'cookie' | 'bearer' | 'header' | 'basic' | 'account'
type PrivLevel = 'anonymous' | 'low' | 'user' | 'admin' | 'root'
type CredStatus = 'active' | 'expired' | 'revoked'
type StatusFilter = 'all' | CredStatus

interface CredentialRow {
  id: string
  project_id: string
  kind: CredKind
  label: string
  target_origin: string
  privilege_level: PrivLevel
  secret_preview: string
  secret?: Record<string, unknown>
  source_ref: string | null
  notes: string
  status: CredStatus
  last_verified_at: string | null
  expires_at: string | null
  created_at: string
  created_by: string
  updated_at: string
}

interface CredentialsResponse {
  project_id: string
  counts: { active: number; expired: number; revoked: number; total: number }
  credentials: CredentialRow[]
}

const BASE = '/api/exploration'

function formatSecretPlaintext(kind: CredKind, secret: Record<string, unknown> | undefined): string {
  if (!secret) return ''
  switch (kind) {
    case 'cookie':
      return String(secret.cookie ?? secret.value ?? '')
    case 'bearer':
      return `Bearer ${String(secret.token ?? secret.value ?? '')}`
    case 'header':
      return `${String(secret.header_name ?? secret.name ?? 'Header')}: ${String(secret.header_value ?? secret.value ?? '')}`
    case 'basic':
    case 'account':
      return `${String(secret.username ?? secret.user ?? '')} / ${String(secret.password ?? secret.pass ?? '')}`
    default:
      return JSON.stringify(secret)
  }
}

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function CredentialsView({ projectId, t }: { projectId: string; t: ProjectTranslate }) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [rows, setRows] = useState<CredentialRow[]>([])
  const [counts, setCounts] = useState({ active: 0, expired: 0, revoked: 0, total: 0 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const [showForm, setShowForm] = useState(false)
  const [label, setLabel] = useState('')
  const [kind, setKind] = useState<CredKind>('cookie')
  const [targetOrigin, setTargetOrigin] = useState('')
  const [privilegeLevel, setPrivilegeLevel] = useState<PrivLevel>('user')
  const [secretValue, setSecretValue] = useState('')
  const [headerName, setHeaderName] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError(null)
    try {
      const response = await fetch(
        `${BASE}/projects/${encodeURIComponent(projectId)}/credentials`,
        { ...(signal ? { signal } : {}) },
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = (await response.json()) as CredentialsResponse
      setRows(data.credentials ?? [])
      setCounts(data.counts ?? { active: 0, expired: 0, revoked: 0, total: 0 })
    } catch (failure) {
      if (signal?.aborted) return
      setError((failure as Error).message)
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () =>{  controller.abort() }
  }, [load])

  const toggleReveal = async (row: CredentialRow): Promise<void> => {
    if (revealed[row.id] !== undefined) {
      setRevealed(current => Object.fromEntries(Object.entries(current).filter(([k]) => k !== row.id)))
      return
    }
    setBusyId(row.id)
    setError(null)
    try {
      const response = await fetch(
        `${BASE}/projects/${encodeURIComponent(projectId)}/credentials?include_secret=1`,
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = (await response.json()) as CredentialsResponse
      const match = (data.credentials ?? []).find(item => item.id === row.id)
      const plain = formatSecretPlaintext(row.kind, match?.secret)
      setRevealed(current => ({ ...current, [row.id]: plain || row.secret_preview }))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const copySecret = async (row: CredentialRow): Promise<void> => {
    let textToCopy = revealed[row.id]
    if (textToCopy === undefined) {
      try {
        const response = await fetch(
          `${BASE}/projects/${encodeURIComponent(projectId)}/credentials?include_secret=1`,
        )
        if (response.ok) {
          const data = (await response.json()) as CredentialsResponse
          const match = (data.credentials ?? []).find(item => item.id === row.id)
          textToCopy = formatSecretPlaintext(row.kind, match?.secret)
        }
      } catch {
        textToCopy = row.secret_preview
      }
    }
    try {
      await navigator.clipboard.writeText(textToCopy || row.secret_preview)
      setCopiedId(row.id)
      window.setTimeout(() =>{  setCopiedId(cur => (cur === row.id ? null : cur)) }, 1500)
    } catch {
      /* 剪贴板不可用时静默忽略 */
    }
  }

  const changeStatus = async (row: CredentialRow, nextStatus: CredStatus): Promise<void> => {
    setBusyId(row.id)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(
        `${BASE}/projects/${encodeURIComponent(projectId)}/credentials/${encodeURIComponent(row.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      await load()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const removeCredential = async (row: CredentialRow): Promise<void> => {
    setBusyId(row.id)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(
        `${BASE}/projects/${encodeURIComponent(projectId)}/credentials/${encodeURIComponent(row.id)}`,
        { method: 'DELETE' },
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      setRevealed(current => Object.fromEntries(Object.entries(current).filter(([k]) => k !== row.id)))
      await load()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const submitForm = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!label.trim()) {
      setError(t('workspace.credentials.validation.label'))
      return
    }
    let secret: Record<string, string>
    if (kind === 'cookie') {
      if (!secretValue.trim()) { setError(t('workspace.credentials.validation.secret')); return }
      secret = { cookie: secretValue.trim() }
    } else if (kind === 'bearer') {
      if (!secretValue.trim()) { setError(t('workspace.credentials.validation.secret')); return }
      secret = { token: secretValue.trim() }
    } else if (kind === 'header') {
      if (!headerName.trim() || !secretValue.trim()) { setError(t('workspace.credentials.validation.header')); return }
      secret = { header_name: headerName.trim(), header_value: secretValue.trim() }
    } else {
      if (!username.trim()) { setError(t('workspace.credentials.validation.username')); return }
      secret = { username: username.trim(), password: password }
    }

    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(
        `${BASE}/projects/${encodeURIComponent(projectId)}/credentials`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind,
            label: label.trim(),
            target_origin: targetOrigin.trim(),
            privilege_level: privilegeLevel,
            secret,
            notes: notes.trim(),
          }),
        },
      )
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
        throw new Error(body?.error?.message ?? `HTTP ${response.status}`)
      }
      setLabel('')
      setTargetOrigin('')
      setSecretValue('')
      setHeaderName('')
      setUsername('')
      setPassword('')
      setNotes('')
      setShowForm(false)
      setNotice(t('workspace.credentials.saved'))
      await load()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const visibleRows = statusFilter === 'all' ? rows : rows.filter(row => row.status === statusFilter)

  return (
    <section className={css.root} aria-label={t('workspace.credentials.title')}>
      <header className={css.header}>
        <div className={css.headerMain}>
          <h2>{t('workspace.credentials.title')}</h2>
          <span className={css.meta}>{t('workspace.credentials.subtitle')}</span>
        </div>
        <div className={css.headerActions}>
          <button type="button" onClick={() => { void load() }} disabled={loading}>
            {t('workspace.credentials.refresh')}
          </button>
          <button
            type="button"
            className={css.primaryBtn}
            onClick={() => { setShowForm(open => !open); setError(null) }}
          >
            {showForm ? t('workspace.credentials.cancelAdd') : t('workspace.credentials.add')}
          </button>
        </div>
      </header>

      <div className={css.summaryBar}>
        <div className={css.summaryCard}>
          <span className={css.summaryLabel}>{t('workspace.credentials.stat.total')}</span>
          <span className={css.summaryValue}>{counts.total}</span>
        </div>
        <div className={css.summaryCard}>
          <span className={css.summaryLabel}>{t('workspace.credentials.status.active')}</span>
          <span className={`${css.summaryValue} ${css.valueActive}`}>{counts.active}</span>
        </div>
        <div className={css.summaryCard}>
          <span className={css.summaryLabel}>{t('workspace.credentials.status.expired')}</span>
          <span className={`${css.summaryValue} ${css.valueExpired}`}>{counts.expired}</span>
        </div>
        <div className={css.summaryCard}>
          <span className={css.summaryLabel}>{t('workspace.credentials.status.revoked')}</span>
          <span className={`${css.summaryValue} ${css.valueRevoked}`}>{counts.revoked}</span>
        </div>
      </div>

      {notice ? <p className={css.notice}>{notice}</p> : null}
      {error ? <p className={css.error} role="alert">{error}</p> : null}

      {showForm ? (
        <form className={css.formCard} onSubmit={(event) => { void submitForm(event) }}>
          <h3 className={css.formTitle}>{t('workspace.credentials.form.title')}</h3>
          <div className={css.formGrid}>
            <div className={css.field}>
              <label htmlFor="cred-label">{t('workspace.credentials.form.label')}</label>
              <input
                id="cred-label"
                value={label}
                onChange={(event) =>{  setLabel(event.target.value) }}
                placeholder={t('workspace.credentials.form.labelPlaceholder')}
                required
              />
            </div>
            <div className={css.field}>
              <label htmlFor="cred-origin">{t('workspace.credentials.form.origin')}</label>
              <input
                id="cred-origin"
                value={targetOrigin}
                onChange={(event) =>{  setTargetOrigin(event.target.value) }}
                placeholder={t('workspace.credentials.form.originPlaceholder')}
              />
            </div>
            <div className={css.field}>
              <label htmlFor="cred-kind">{t('workspace.credentials.form.kind')}</label>
              <select
                id="cred-kind"
                value={kind}
                onChange={(event) =>{  setKind(event.target.value as CredKind) }}
              >
                <option value="cookie">Cookie</option>
                <option value="bearer">Bearer Token</option>
                <option value="header">HTTP Header</option>
                <option value="basic">Basic Auth</option>
                <option value="account">{t('workspace.credentials.kind.account')}</option>
              </select>
            </div>
            <div className={css.field}>
              <label htmlFor="cred-priv">{t('workspace.credentials.form.privilege')}</label>
              <select
                id="cred-priv"
                value={privilegeLevel}
                onChange={(event) =>{  setPrivilegeLevel(event.target.value as PrivLevel) }}
              >
                <option value="root">root</option>
                <option value="admin">admin</option>
                <option value="user">user</option>
                <option value="low">low</option>
                <option value="anonymous">anonymous</option>
              </select>
            </div>

            {kind === 'header' ? (
              <div className={css.field}>
                <label htmlFor="cred-header-name">{t('workspace.credentials.form.headerName')}</label>
                <input
                  id="cred-header-name"
                  value={headerName}
                  onChange={(event) =>{  setHeaderName(event.target.value) }}
                  placeholder="X-API-Key"
                />
              </div>
            ) : null}

            {kind === 'basic' || kind === 'account' ? (
              <>
                <div className={css.field}>
                  <label htmlFor="cred-username">{t('workspace.credentials.form.username')}</label>
                  <input
                    id="cred-username"
                    value={username}
                    onChange={(event) =>{  setUsername(event.target.value) }}
                    placeholder="admin"
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="cred-password">{t('workspace.credentials.form.password')}</label>
                  <input
                    id="cred-password"
                    type="password"
                    value={password}
                    onChange={(event) =>{  setPassword(event.target.value) }}
                  />
                </div>
              </>
            ) : (
              <div className={`${css.field} ${kind === 'header' ? '' : css.fieldFull}`}>
                <label htmlFor="cred-secret">{t('workspace.credentials.form.secret')}</label>
                <textarea
                  id="cred-secret"
                  value={secretValue}
                  onChange={(event) =>{  setSecretValue(event.target.value) }}
                  placeholder={kind === 'cookie' ? 'PHPSESSID=...; token=...' : 'eyJhbGciOi...'}
                />
              </div>
            )}

            <div className={`${css.field} ${css.fieldFull}`}>
              <label htmlFor="cred-notes">{t('workspace.credentials.form.notes')}</label>
              <input
                id="cred-notes"
                value={notes}
                onChange={(event) =>{  setNotes(event.target.value) }}
                placeholder={t('workspace.credentials.form.notesPlaceholder')}
              />
            </div>
          </div>
          <div className={css.formFooter}>
            <button type="button" onClick={() =>{  setShowForm(false) }}>
              {t('workspace.credentials.cancelAdd')}
            </button>
            <button type="submit" className={css.primaryBtn} disabled={saving}>
              {saving ? t('workspace.action.saving') : t('workspace.credentials.form.submit')}
            </button>
          </div>
        </form>
      ) : null}

      <div className={css.toolbar}>
        <div className={css.filters} role="group" aria-label={t('workspace.credentials.filterLabel')}>
          {(['all', 'active', 'expired', 'revoked'] as const).map(status => (
            <button
              key={status}
              type="button"
              aria-pressed={statusFilter === status}
              onClick={() =>{  setStatusFilter(status) }}
            >
              {status === 'all'
                ? `${t('workspace.filters.all')} (${counts.total})`
                : `${t(`workspace.credentials.status.${status}`)} (${counts[status]})`}
            </button>
          ))}
        </div>
      </div>

      {loading && rows.length === 0 ? (
        <p className={css.empty}>{t('workspace.credentials.loading')}</p>
      ) : visibleRows.length === 0 ? (
        <p className={css.empty}>{t('workspace.credentials.empty')}</p>
      ) : (
        <div className={css.list}>
          {visibleRows.map((row) => {
            const isRevealed = revealed[row.id] !== undefined
            const isBusy = busyId === row.id
            return (
              <article
                key={row.id}
                className={`${css.card} ${row.status !== 'active' ? css.cardInactive : ''}`}
              >
                <div className={css.cardTop}>
                  <div className={css.cardTitleGroup}>
                    <span className={css.cardLabel}>{row.label}</span>
                    <span className={css.idChip}>{row.id}</span>
                    <span className={css.badge}>{row.kind}</span>
                    <span className={`${css.badge} ${css[`priv_${row.privilege_level}`] ?? ''}`}>
                      {row.privilege_level}
                    </span>
                    <span className={`${css.badge} ${css[`status_${row.status}`] ?? ''}`}>
                      {t(`workspace.credentials.status.${row.status}`)}
                    </span>
                  </div>
                  <div className={css.cardActions}>
                    {row.status !== 'active' ? (
                      <button type="button" disabled={isBusy} onClick={() => { void changeStatus(row, 'active') }}>
                        {t('workspace.credentials.action.activate')}
                      </button>
                    ) : (
                      <button type="button" disabled={isBusy} onClick={() => { void changeStatus(row, 'expired') }}>
                        {t('workspace.credentials.action.expire')}
                      </button>
                    )}
                    {row.status !== 'revoked' ? (
                      <button type="button" disabled={isBusy} onClick={() => { void changeStatus(row, 'revoked') }}>
                        {t('workspace.credentials.action.revoke')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={css.dangerBtn}
                      disabled={isBusy}
                      onClick={() => { void removeCredential(row) }}
                    >
                      {t('workspace.credentials.action.delete')}
                    </button>
                  </div>
                </div>

                <div className={css.cardMeta}>
                  <span>
                    {t('workspace.credentials.field.origin')}:{' '}
                    <span className={css.originText}>
                      {row.target_origin || t('workspace.credentials.originAny')}
                    </span>
                  </span>
                  <span>
                    {t('workspace.credentials.field.source')}: {row.created_by}
                  </span>
                  <span>
                    {t('workspace.credentials.field.updated')}: {formatTime(row.updated_at)}
                  </span>
                </div>

                <div className={css.secretBox}>
                  <code className={css.secretCode}>
                    {isRevealed ? revealed[row.id] : (row.secret_preview || '—')}
                  </code>
                  <div className={css.secretActions}>
                    <button type="button" disabled={isBusy} onClick={() => { void toggleReveal(row) }}>
                      {isRevealed ? t('workspace.credentials.action.hide') : t('workspace.credentials.action.reveal')}
                    </button>
                    <button type="button" onClick={() => { void copySecret(row) }}>
                      {copiedId === row.id ? t('workspace.credentials.action.copied') : t('workspace.credentials.action.copy')}
                    </button>
                  </div>
                </div>

                {row.notes ? <p className={css.cardNotes}>{row.notes}</p> : null}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}

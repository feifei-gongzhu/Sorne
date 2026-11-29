/** Project model connections and read-only runtime settings. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Input, JsonBlock, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ProjectTranslate } from './locales.ts'
import css from './Settings.module.css'

const BASE = '/api/exploration'
const ROLES = ['default', 'main', 'goals', 'planner', 'worker', 'reporter'] as const
type Role = typeof ROLES[number]
const ROLE_LABEL = {
  default: 'settings.role.default',
  main: 'settings.role.main',
  goals: 'settings.role.goals',
  planner: 'settings.role.planner',
  worker: 'settings.role.worker',
  reporter: 'settings.role.reporter',
} as const

const API_TYPES = ['openai_chat', 'openai_responses', 'anthropic_messages'] as const
type ApiType = typeof API_TYPES[number]
const API_TYPE_LABEL = {
  openai_chat: 'settings.field.apiType.openai_chat',
  openai_responses: 'settings.field.apiType.openai_responses',
  anthropic_messages: 'settings.field.apiType.anthropic_messages',
} as const

interface ModelSetting {
  role: string
  provider_label: string | null
  api_type?: ApiType
  base_url: string
  model: string
  api_key_ref: string | null
  has_api_key: boolean
  revision: number
}

interface Draft {
  providerLabel: string
  apiType: ApiType
  baseUrl: string
  model: string
  apiKey: string
}

async function getJson<T>(path: string, t: ProjectTranslate): Promise<T> {
  const response = await fetch(`${BASE}${path}`)
  if (!response.ok) throw new Error(t('settings.readFailed', { status: response.status }))
  return (await response.json()) as T
}

/**
 * Render settings without exposing stored keys; blank key drafts leave saved keys unchanged.
 * @param props - Close callback and the project-owned translator.
 * @returns The settings page and its explicit key-clear confirmation.
 */
/** 默认并发：与后端 DEFAULT_MAX_ACTIVE_ATTEMPTS 一致。 */
const DEFAULT_ACTIVE_ATTEMPTS = 8
const MAX_ACTIVE_ATTEMPTS = 16

export function SettingsView({
  onClose,
  t,
  projectId,
}: {
  onClose: () => void
  t: ProjectTranslate
  projectId: string | null
}): React.ReactElement {
  const [models, setModels] = useState<{ default: ModelSetting | null; roles: Record<string, ModelSetting | null> } | null>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [runtime, setRuntime] = useState<{ dataDir: string | null; autoRun: boolean } | null>(null)
  const [diagnostics, setDiagnostics] = useState<Record<string, unknown> | null>(null)
  const [diagnosticsError, setDiagnosticsError] = useState(false)
  const [saving, setSaving] = useState<string | null>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({})
  const [clearing, setClearing] = useState<string | null>(null)
  const [clearTarget, setClearTarget] = useState<Role | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const [scopeEnforced, setScopeEnforced] = useState(true)
  const [scopeSaving, setScopeSaving] = useState(false)
  const [limit, setLimit] = useState<number | null>(null)
  const [limitDraft, setLimitDraft] = useState('')
  const [limitSaving, setLimitSaving] = useState(false)
  const dirtyRoles = useRef(new Set<Role>())
  // A locale change must not reload saved data over the user's unsaved drafts.
  const translate = useRef(t)
  translate.current = t

  const load = useCallback(async () => {
    setError(null)
    try {
      const body = await getJson<{ models: { default: ModelSetting | null; roles: Record<string, ModelSetting | null> }; runtime: { dataDir: string | null; autoRun: boolean } }>('/settings', translate.current)
      setModels(body.models)
      setRuntime(body.runtime)
      const next: Record<string, Draft> = {}
      for (const role of ROLES) {
        const own = role === 'default' ? body.models.default : body.models.roles[role]
        const setting = own ?? (role === 'default' ? null : body.models.default)
        next[role] = {
          providerLabel: setting?.provider_label ?? '',
          apiType: setting?.api_type ?? 'openai_chat',
          baseUrl: setting?.base_url ?? '',
          model: setting?.model ?? '',
          apiKey: '',
        }
      }
      setDrafts((current) => {
        const merged = { ...next }
        for (const role of dirtyRoles.current) {
          if (current[role] !== undefined) merged[role] = current[role]
        }
        return merged
      })
    } catch (failure) {
      setError((failure as Error).message)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const loadLimit = useCallback(async () => {
    if (projectId === null) return
    try {
      const body = await getJson<{ project: { resource_policy?: string | null } }>(`/projects/${encodeURIComponent(projectId)}`, translate.current)
      const policy = body.project.resource_policy
        ? JSON.parse(body.project.resource_policy) as { max_active_attempts?: unknown; scope_enforcement?: unknown }
        : {}
      const raw: unknown = policy.max_active_attempts
      // 未显式配置时按默认 8 显示（与后端建项默认一致），不要把空值当"未设置"。
      const value = typeof raw === 'number' && Number.isInteger(raw)
        ? raw
        : (typeof raw === 'string' && Number.isInteger(Number(raw)) ? Number(raw) : DEFAULT_ACTIVE_ATTEMPTS)
      setLimit(value)
      setLimitDraft(String(value))
      setScopeEnforced(policy.scope_enforcement !== false)
    } catch {
      setLimit(null)
    }
  }, [projectId])

  useEffect(() => { void loadLimit() }, [loadLimit])

  const saveLimit = async (): Promise<void> => {
    if (projectId === null) return
    const parsed = Number(limitDraft)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ACTIVE_ATTEMPTS) {
      setError(t('settings.execution.invalid'))
      return
    }
    setLimitSaving(true)
    setError(null)
    setMessage(null)
    try {
      const response = await fetch(`${BASE}/projects/${encodeURIComponent(projectId)}/policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxActiveAttempts: parsed }),
      })
      const body = (await response.json().catch(() => ({}))) as { message?: string }
      if (!response.ok) throw new Error(body.message ?? t('settings.saveFailed', { status: response.status }))
      setLimit(parsed)
      setMessage(t('settings.execution.saved', { count: parsed }))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setLimitSaving(false)
    }
  }
  useEffect(() => {
    void getJson<Record<string, unknown>>('/settings/diagnostics', translate.current).then(setDiagnostics).catch(() => {
      setDiagnosticsError(true)
    })
  }, [])

  const patch = (role: Role, key: keyof Draft, value: string): void => {
    dirtyRoles.current.add(role)
    setDrafts((current) => {
      const merged: Record<string, Draft> = { ...current }
      merged[role] = { ...current[role], [key]: value } as Draft
      return merged
    })
  }

  const save = async (role: Role): Promise<void> => {
    const draft = drafts[role]
    if (!draft) return
    setSaving(role)
    setError(null)
    setMessage(null)
    try {
      const response = await fetch(`${BASE}/settings/models/${role}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerLabel: draft.providerLabel || null,
          apiType: draft.apiType,
          baseUrl: draft.baseUrl,
          model: draft.model,
          ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey.trim() } : {}),
        }),
      })
      const body = (await response.json().catch(() => ({}))) as { message?: string }
      if (!response.ok) throw new Error(body.message ?? t('settings.saveFailed', { status: response.status }))
      dirtyRoles.current.delete(role)
      setMessage(t('settings.saved', { role: t(ROLE_LABEL[role]) }))
      await load()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSaving(null)
    }
  }

  const testConnection = async (role: Role): Promise<void> => {
    setTesting(role)
    setError(null)
    try {
      const response = await fetch(`${BASE}/settings/models/${role}/test`, { method: 'POST' })
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        message?: string
        latency_ms?: number
        code?: string
        status?: number
      }
      if (!response.ok) throw new Error(body.message ?? t('settings.testFailed', { status: response.status }))
      setTestResults(current => ({
        ...current,
        [role]: body.ok
          ? { ok: true, message: t('settings.connected', { latency: body.latency_ms ?? '?' }) }
          : { ok: false, message: t('settings.connectionError', { code: body.code ?? 'provider_error', message: body.message ?? t('settings.connectionFailed') }) },
      }))
    } catch (failure) {
      setTestResults(current => ({ ...current, [role]: { ok: false, message: (failure as Error).message } }))
    } finally {
      setTesting(null)
    }
  }

  const clearKey = async (role: Role): Promise<void> => {
    setClearing(role)
    setError(null)
    try {
      const response = await fetch(`${BASE}/settings/models/${role}/key`, { method: 'DELETE' })
      const body = (await response.json().catch(() => ({}))) as { message?: string; cleared?: boolean }
      if (!response.ok) throw new Error(body.message ?? t('settings.clearFailed', { status: response.status }))
      setDrafts((current) => {
        const draft = current[role]
        return draft === undefined ? current : { ...current, [role]: { ...draft, apiKey: '' } }
      })
      setMessage(t('settings.keyCleared', { role: t(ROLE_LABEL[role]) }))
      setTestResults(current => Object.fromEntries(Object.entries(current).filter(([k]) => k !== role)))
      await load()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setClearing(null)
    }
  }

  const toggleScope = async (): Promise<void> => {
    if (projectId === null || scopeSaving) return
    const next = !scopeEnforced
    setScopeSaving(true)
    setError(null)
    setMessage(null)
    try {
      const response = await fetch(`${BASE}/projects/${encodeURIComponent(projectId)}/policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scopeEnforcement: next }),
      })
      const body = (await response.json().catch(() => ({}))) as { message?: string }
      if (!response.ok) throw new Error(body.message ?? t('settings.saveFailed', { status: response.status }))
      setScopeEnforced(next)
      setMessage(t(next ? 'settings.scopeGate.savedOn' : 'settings.scopeGate.savedOff'))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setScopeSaving(false)
    }
  }

  return (
    <div className={css.page}>
      <div className={css.content}>
        <header className={css.header}>
          <div className={css.headingGroup}>
            <h1 className={css.title}>{t('settings.title')}</h1>
            <p className={css.secondary}>{t('settings.description')}</p>
          </div>
          <Button variant="outline" onClick={onClose}>{t('settings.back')}</Button>
        </header>
        <div className={css.feedback} aria-live="polite">
          {message !== null ? <p className={css.success} role="status">{message}</p> : null}
          {error !== null ? <p className={css.error} role="alert">{error}</p> : null}
        </div>

        <section className={css.section} aria-labelledby={`${id}-models`}>
          <div className={css.headingGroup}>
            <h2 id={`${id}-models`} className={css.sectionTitle}>{t('settings.models.title')}</h2>
            <p className={css.secondary}>{t('settings.models.description')}</p>
          </div>
          {models === null ? (
            error !== null
              ? <Button variant="outline" onClick={() => void load()}>{t('settings.retry')}</Button>
              : <p className={css.secondary} role="status">{t('settings.loading')}</p>
          ) : null}
          <div className={css.modelList}>
            {ROLES.map((role) => {
              const setting = role === 'default' ? models?.default : models?.roles[role]
              const inherited = role !== 'default' && setting === null ? models?.default ?? null : null
              const effective = setting ?? inherited
              const draft = drafts[role]
              if (!draft) return null
              return (
                <details key={role} className={css.modelCard} open={role === 'default'}>
                  <summary className={css.modelSummary}>
                    <span className={css.roleName}>{t(ROLE_LABEL[role])}</span>
                    <span className={css.modelMeta}>
                      {setting
                        ? t('settings.model.independent', { revision: setting.revision })
                        : inherited
                          ? t('settings.model.inherited', { provider: inherited.provider_label ?? t('settings.role.default'), model: inherited.model })
                          : t('settings.model.unconfigured')}
                    </span>
                    {effective ? <span className={css.keyState}>{t(effective.has_api_key ? 'settings.model.keySaved' : 'settings.model.keyMissing')}</span> : null}
                  </summary>
                  <div className={css.modelBody}>
                    <div className={css.fields}>
                      <label className={css.field}>
                        <span>{t('settings.field.provider')}</span>
                        <Input className={css.input ?? ''} value={draft.providerLabel} placeholder={t('settings.field.providerPlaceholder')}
                          onChange={(event) =>{  patch(role, 'providerLabel', event.target.value) }} />
                      </label>
                      <label className={css.field}>
                        <span>{t('settings.field.model')}</span>
                        <Input className={css.input ?? ''} value={draft.model} placeholder={t('settings.field.modelPlaceholder')}
                          onChange={(event) =>{  patch(role, 'model', event.target.value) }} />
                      </label>
                      <label className={css.wideField}>
                        <span>{t('settings.field.apiType')}</span>
                        <select
                          className={css.select ?? ''}
                          value={draft.apiType}
                          onChange={(event) => { patch(role, 'apiType', event.target.value) }}
                        >
                          {API_TYPES.map(type => (
                            <option key={type} value={type}>{t(API_TYPE_LABEL[type])}</option>
                          ))}
                        </select>
                      </label>
                      <label className={css.wideField}>
                        <span>{t('settings.field.baseUrl')}</span>
                        <Input
                          className={css.input ?? ''}
                          value={draft.baseUrl}
                          placeholder={t(draft.apiType === 'anthropic_messages' ? 'settings.field.baseUrlPlaceholderAnthropic' : 'settings.field.baseUrlPlaceholder')}
                          spellCheck={false}
                          onChange={(event) =>{  patch(role, 'baseUrl', event.target.value) }}
                        />
                      </label>
                      <div className={css.wideField}>
                        <label htmlFor={`${id}-${role}-key`}>{t('settings.field.apiKey')}</label>
                        <Input id={`${id}-${role}-key`} className={css.input ?? ''} type="password" value={draft.apiKey} autoComplete="new-password"
                          aria-describedby={`${id}-${role}-key-hint`}
                          placeholder={t(setting?.has_api_key ? 'settings.field.keySavedPlaceholder' : 'settings.field.keyPlaceholder')}
                          onChange={(event) =>{  patch(role, 'apiKey', event.target.value) }} />
                        <span id={`${id}-${role}-key-hint`} className={css.secondary}>{t('settings.field.keyHint')}</span>
                      </div>
                    </div>
                    <div className={css.actions}>
                      <Button variant="primary" disabled={saving === role} onClick={() => void save(role)}>
                        {t(saving === role ? 'settings.saving' : 'settings.save')}
                      </Button>
                      <Button variant="outline" disabled={testing === role || !effective}
                        aria-describedby={`${id}-${role}-test-hint`} onClick={() => void testConnection(role)}>
                        {t(testing === role ? 'settings.testing' : 'settings.test')}
                      </Button>
                      <Button
                        className={css.clearAction}
                        disabled={clearing === role || !setting?.has_api_key}
                        onClick={() => { setClearTarget(role) }}
                      >
                        {t(clearing === role ? 'settings.clearing' : 'settings.clearKey')}
                      </Button>
                    </div>
                    <p id={`${id}-${role}-test-hint`} className={css.secondary}>{t('settings.testHint')}</p>
                    {testResults[role] ? (
                      <p className={testResults[role].ok ? css.success : css.error} role="status">{testResults[role].message}</p>
                    ) : null}
                  </div>
                </details>
              )
            })}
          </div>
        </section>

        {projectId !== null ? (
          <section className={css.section} aria-labelledby={`${id}-execution`}>
            <div className={css.headingGroup}>
              <h2 id={`${id}-execution`} className={css.sectionTitle}>{t('settings.execution.title')}</h2>
              <p className={css.secondary}>{t('settings.execution.description')}</p>
            </div>
            <div className={css.infoCard}>
              <div className={css.limitRow}>
                <label htmlFor={`${id}-limit`}>{t('settings.execution.limit')}</label>
                <Input id={`${id}-limit`} className={css.limitInput ?? ''} type="number" min={1} max={16} step={1}
                  value={limitDraft} aria-describedby={`${id}-limit-hint`}
                  onChange={(event) =>{  setLimitDraft(event.target.value) }} />
                <Button variant="primary" disabled={limitSaving || limitDraft === '' || Number(limitDraft) === limit}
                  onClick={() => void saveLimit()}>
                  {t(limitSaving ? 'settings.saving' : 'settings.save')}
                </Button>
              </div>
              <p id={`${id}-limit-hint`} className={css.secondary}>{t('settings.execution.hint', { current: limit === null ? '?' : String(limit) })}</p>
            </div>
          </section>
        ) : null}

        {projectId !== null ? (
          <section className={css.section} aria-labelledby={`${id}-scope`}>
            <div className={css.headingGroup}>
              <h2 id={`${id}-scope`} className={css.sectionTitle}>{t('settings.scopeGate.title')}</h2>
              <p className={css.secondary}>{t('settings.scopeGate.description')}</p>
            </div>
            <div className={css.infoCard}>
              <div className={css.limitRow}>
                <label htmlFor={`${id}-scope-toggle`}>{t('settings.scopeGate.toggle')}</label>
                <input
                  id={`${id}-scope-toggle`}
                  type="checkbox"
                  checked={scopeEnforced}
                  disabled={scopeSaving}
                  onChange={() => void toggleScope()}
                />
                <span className={scopeEnforced ? css.secondary : css.scopeWarn}>
                  {t(scopeEnforced ? 'settings.scopeGate.enabled' : 'settings.scopeGate.disabled')}
                </span>
              </div>
            </div>
          </section>
        ) : null}

        <section className={css.section} aria-labelledby={`${id}-runtime`}>
          <div className={css.sectionHeader}>
            <h2 id={`${id}-runtime`} className={css.sectionTitle}>{t('settings.runtime.title')}</h2>
            <span className={css.readOnly}>{t('settings.readOnly')}</span>
          </div>
          <div className={css.infoCard}>
            <div className={css.infoRow}>
              <h3>{t('settings.tools.title')}</h3>
              <p className={css.secondary}>{t('settings.tools.description')}</p>
            </div>
            {projectId === null ? (
              <div className={css.infoRow}>
                <h3>{t('settings.scopeGate.title')}</h3>
                <p className={css.secondary}>{t('settings.scopeGate.description')}</p>
              </div>
            ) : null}
            <div className={css.infoRow}>
              <h3>{t('settings.budget.title')}</h3>
              <p className={css.secondary}>{t('settings.budget.description')}</p>
            </div>
            <div className={css.infoRow}>
              <h3>{t('settings.data.title')}</h3>
              <dl className={css.dataList}>
                <div>
                  <dt>{t('settings.data.directory')}</dt>
                  <dd className={css.path}>{runtime?.dataDir ?? t('settings.unknown')}</dd>
                </div>
                <div>
                  <dt>{t('settings.data.autoRun')}</dt>
                  <dd>{t(runtime === null ? 'settings.unknown' : runtime.autoRun ? 'settings.enabled' : 'settings.disabled')}</dd>
                </div>
              </dl>
            </div>
          </div>
        </section>

        <section className={css.section} aria-labelledby={`${id}-diagnostics`}>
          <h2 id={`${id}-diagnostics`} className={css.sectionTitle}>{t('settings.diagnostics.title')}</h2>
          {diagnostics === null ? (
            <p className={diagnosticsError ? css.error : css.secondary} role="status">
              {t(diagnosticsError ? 'settings.diagnostics.failed' : 'settings.loading')}
            </p>
          ) : (
            <JsonBlock label={t('settings.diagnostics.details')}
              truncatedLabel={total => t('settings.diagnostics.truncated', { total })}
              payload={{
                runs: diagnostics.runs,
                tools: diagnostics.tools,
                projection: diagnostics.projection,
                provider: diagnostics.provider,
              }}
            />
          )}
        </section>
      </div>
      <Modal open={clearTarget !== null} onClose={() =>{  setClearTarget(null) }} closeLabel={t('settings.close')}
        backdropBlur={false}
        title={t('settings.clearTitle', { role: clearTarget === null ? '' : t(ROLE_LABEL[clearTarget]) })}
        description={t('settings.clearDescription')}
        footer={(
          <>
            <Button data-modal-autofocus onClick={() =>{  setClearTarget(null) }}>{t('settings.cancel')}</Button>
            <Button variant="outline" className={css.clearAction} onClick={() => {
              if (clearTarget === null) return
              const role = clearTarget
              setClearTarget(null)
              void clearKey(role)
            }}>{t('settings.clearKey')}</Button>
          </>
        )} />
    </div>
  )
}

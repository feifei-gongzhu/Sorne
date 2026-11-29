/**
 * 探索提示词设置页（全局设置 → settings.section）。
 *
 * 与 ARTEX agent_prompts 同构：内置默认播种为 v1，编辑=新版本，当前生效=
 * 最大版本；恢复默认追加一版内置正文。保存后运行时缓存即时刷新，下一次
 * 角色运行即用新正文（无需重启）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './ExplorationPromptsSection.module.css'

const BASE = '/api/exploration'
const ROLES = ['main', 'goals', 'planner', 'worker', 'reporter'] as const
type Role = typeof ROLES[number]

const ROLE_LABEL = {
  main: 'role.main',
  goals: 'role.goals',
  planner: 'role.planner',
  worker: 'role.worker',
  reporter: 'role.reporter',
} as const

interface PromptVersion {
  version: number
  content: string
  created_at: string
  updated_by: string
  note: string | null
}

interface PromptEntry {
  role: string
  current: PromptVersion | null
}

export type ExplorationPromptsSectionProps =
  PropsRuntime<'settings.section'> & PropsLocale<'settings.explorationPrompts'>

/**
 * Render the editable role prompts.
 * @param props - Localized text and the shell-owned close affordance.
 * @returns The prompts settings page.
 */
export function ExplorationPromptsSection({ t }: ExplorationPromptsSectionProps): React.ReactElement {
  const [prompts, setPrompts] = useState<PromptEntry[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const response = await fetch(`${BASE}/role-prompts`)
      if (!response.ok) throw new Error(t('loadFailed', { status: response.status }))
      const body = (await response.json()) as { prompts: PromptEntry[] }
      setPrompts(body.prompts)
    } catch (failure) {
      setLoadError((failure as Error).message)
    }
  }, [t])

  useEffect(() => { void load() }, [load])

  const save = async (role: string): Promise<void> => {
    if (draft.trim() === '') { setActionError(t('invalid')); return }
    setBusy(role)
    setActionError(null)
    setNotice(null)
    try {
      const response = await fetch(`${BASE}/role-prompts/${encodeURIComponent(role)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: draft }),
      })
      const body = (await response.json().catch(() => ({}))) as { current?: { version: number }; message?: string }
      if (!response.ok) throw new Error(body.message ?? t('saveFailed', { status: response.status }))
      setEditing(null)
      setNotice(t('saved', { role: t(labelOf(role)), version: body.current?.version ?? '?' }))
      await load()
    } catch (failure) {
      setActionError((failure as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const reset = async (role: string): Promise<void> => {
    setBusy(role)
    setActionError(null)
    setNotice(null)
    try {
      const response = await fetch(`${BASE}/role-prompts/${encodeURIComponent(role)}/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const body = (await response.json().catch(() => ({}))) as { message?: string }
      if (!response.ok) throw new Error(body.message ?? t('saveFailed', { status: response.status }))
      setEditing(null)
      setNotice(t('resetDone', { role: t(labelOf(role)) }))
      await load()
    } catch (failure) {
      setActionError((failure as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className={css.section}>
      <header className={css.header}>
        <h2 className={css.title}>{t('title')}</h2>
        <p className={css.intro}>{t('intro')}</p>
      </header>

      {notice !== null ? <p className={css.notice} role="status">{notice}</p> : null}
      {actionError !== null ? <p className={css.error} role="alert">{actionError}</p> : null}

      {prompts === null ? (
        loadError !== null
          ? (
            <div className={css.errorRow} role="alert">
              <span>{t('loadFailed', { status: '' })}</span>
              <Button variant="outline" onClick={() => void load()}>{t('retry')}</Button>
            </div>
          )
          : <p className={css.intro} role="status">{t('loading')}</p>
      ) : (
        <div className={css.cards}>
          {prompts.map((entry) => {
            const isEditing = editing === entry.role
            const version = entry.current
            return (
              <article key={entry.role} className={css.card}>
                <header className={css.cardHeader}>
                  <h3 className={css.cardTitle}>{t(labelOf(entry.role))}</h3>
                  {version
                    ? <Tag tone="quiet">{t('version', { version: version.version })}</Tag>
                    : <Tag tone="warning">{t('seeded')}</Tag>}
                </header>
                {version ? (
                  <p className={css.meta}>
                    {t('updated', {
                      time: new Date(version.created_at).toLocaleString(),
                      by: version.updated_by,
                    })}
                    {version.note ? ` · ${version.note}` : ''}
                  </p>
                ) : null}

                {isEditing ? (
                  <>
                    <label className={css.editorLabel} htmlFor={`prompt-${entry.role}`}>{t('editorLabel')}</label>
                    <textarea
                      id={`prompt-${entry.role}`}
                      className={css.editor}
                      value={draft}
                      spellCheck={false}
                      onChange={(event) =>{  setDraft(event.target.value) }}
                    />
                    <div className={css.actions}>
                      <Button variant="primary" disabled={busy === entry.role} onClick={() => void save(entry.role)}>
                        {t(busy === entry.role ? 'saving' : 'save')}
                      </Button>
                      <Button variant="outline" onClick={() =>{  setEditing(null) }}>{t('cancel')}</Button>
                    </div>
                  </>
                ) : (
                  <>
                    <pre className={css.preview}>{version?.content ?? ''}</pre>
                    <div className={css.actions}>
                      <Button variant="outline" onClick={() => { setEditing(entry.role); setDraft(version?.content ?? '') }}>
                        {t('edit')}
                      </Button>
                      <Button variant="ghost" disabled={busy === entry.role} onClick={() => void reset(entry.role)}>
                        {t(busy === entry.role ? 'resetting' : 'reset')}
                      </Button>
                    </div>
                  </>
                )}
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Map a role id to its locale key; unknown roles keep their raw id. */
function labelOf(role: string): 'role.main' | 'role.goals' | 'role.planner' | 'role.worker' | 'role.reporter' {
  return ROLE_LABEL[role as Role] ?? 'role.worker'
}

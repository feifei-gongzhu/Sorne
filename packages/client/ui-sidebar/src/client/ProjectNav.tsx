/** Project navigation with retained lists, lifecycle confirmations, and file-cleanup retry. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button, Input, Menu, Modal, Tooltip,
  IconArchiveOutlineRegular, IconEllipsisOutlineRegular, IconFolderCloseRegular,
  IconPlusOutlineRegular, IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import css from './ProjectNav.module.css'

type ProjectNavProps = Pick<SidebarRootComponentProps, 't'> & {
  wide: boolean
  selectPanel: (id: string) => void
}

const BASE = '/api/exploration'
const STORAGE_KEY = 'exploration.projectId'
const PROJECT_EVENT = 'exploration:project'
const CREATE_EVENT = 'exploration:create'
const DELETED_EVENT = 'exploration:project-deleted'
const UNSELECTED_EVENT = 'exploration:project-unselected'
const RENAMED_EVENT = 'exploration:project-renamed'

interface ProjectRow {
  id: string
  name: string
  status: string
  created_at: string
  archived_at?: string | null
}

type LoadState = 'loading' | 'ready' | 'error'

async function listProjects(archived: boolean, t: ProjectNavProps['t']): Promise<ProjectRow[]> {
  const response = await fetch(`${BASE}/projects${archived ? '?archived=1' : ''}`)
  if (!response.ok) throw new Error(t('projects.loadFailed', { status: response.status }))
  const body = (await response.json()) as { projects?: ProjectRow[] }
  return body.projects ?? []
}

function selectProject(projectId: string): void {
  try { localStorage.setItem(STORAGE_KEY, projectId) } catch { /* 隐私模式忽略 */ }
  window.dispatchEvent(new CustomEvent(PROJECT_EVENT, { detail: { projectId } }))
}

/**
 * Render project navigation without changing project API or selection semantics.
 * @param props - sidebar width, panel selection callback, and sidebar translator.
 * @returns project controls and lifecycle dialogs.
 */
export function ProjectNav({ wide, selectPanel, t }: ProjectNavProps): React.ReactElement {
  const fieldId = useId()
  const statusText = (status: string): string => {
    switch (status) {
      case 'active': return t('projects.active')
      case 'waiting_for_change': return t('projects.waiting')
      case 'paused': return t('projects.paused')
      case 'stopped': return t('projects.stopped')
      default: return t('projects.unknownStatus')
    }
  }
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [state, setState] = useState<LoadState>('loading')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [sortOpen, setSortOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [archivedView, setArchivedView] = useState(false)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<'recent' | 'name'>('recent')
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [fileError, setFileError] = useState<{ projectId: string; message: string } | null>(null)
  type ConfirmState =
    | { kind: 'delete' | 'stop' | 'archive'; project: ProjectRow }
    | { kind: 'rename'; project: ProjectRow; value: string }
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const [current, setCurrent] = useState<string | null>(() => {
    try { return localStorage.getItem(STORAGE_KEY) } catch { return null }
  })
  const lastGood = useRef<ProjectRow[]>([])
  const requestId = useRef(0)

  const refresh = useCallback(async (archived = archivedView): Promise<void> => {
    const request = ++requestId.current
    try {
      const list = await listProjects(archived, t)
      if (request !== requestId.current) return
      lastGood.current = list
      setProjects(list)
      setState('ready')
      setLoadError(null)
      // localStorage 里可能是已删除/归档项目：列表到达后校验，避免侧栏与主群停在幽灵项目。
      if (!archived) setCurrent(existing => (
        existing !== null && list.some(project => project.id === existing)
          ? existing
          : list[0]?.id ?? null
      ))
    } catch (failure) {
      if (request !== requestId.current) return
      // 读取失败保留上次列表；只有从未成功过才显示空/错误态。
      setLoadError((failure as Error).message)
      setState(lastGood.current.length > 0 ? 'ready' : 'error')
    }
  }, [archivedView, t])

  useEffect(() => {
    setState('loading')
    void refresh(archivedView)
    const timer = setInterval(() => { void refresh(archivedView) }, 5000)
    return () => { clearInterval(timer); requestId.current++ }
  }, [archivedView, refresh])

  useEffect(() => {
    const onSelected = (event: Event): void => {
      const id = (event as CustomEvent<{ projectId?: string }>).detail?.projectId
      if (typeof id === 'string' && id !== '') setCurrent(id)
    }
    window.addEventListener(PROJECT_EVENT, onSelected)
    return () => { window.removeEventListener(PROJECT_EVENT, onSelected) }
  }, [])

  const open = (projectId: string): void => {
    setCurrent(projectId)
    selectProject(projectId)
    selectPanel('exploration')
    setMenuFor(null)
  }

  const lifecycle = (project: ProjectRow, action: 'archive' | 'unarchive' | 'stop'): void => {
    setMenuFor(null)
    if (action === 'archive' || action === 'stop') {
      setConfirmError(null)
      setConfirmState({ kind: action, project })
      return
    }
    void performLifecycle(project, action)
  }

  const performLifecycle = async (project: ProjectRow, action: 'archive' | 'unarchive' | 'stop'): Promise<void> => {
    setMenuFor(null)
    setConfirmState(null)
    setBusyId(project.id)
    setError(null)
    try {
      const response = await fetch(`${BASE}/projects/${project.id}/lifecycle`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const body = await response.json().catch(() => ({})) as { message?: string; cancelled_runs?: number }
      if (!response.ok) throw new Error(body.message ?? t('projects.actionFailed', { status: response.status }))
      if (action === 'archive') {
        setNotice(t('projects.archivedNotice', { name: project.name }))
        window.dispatchEvent(new CustomEvent(UNSELECTED_EVENT, { detail: { projectId: project.id, reason: 'archived' } }))
      } else if (action === 'unarchive') {
        setNotice(t('projects.restoredNotice', { name: project.name }))
      } else {
        setNotice(t('projects.stoppedNotice', { name: project.name, count: body.cancelled_runs ?? 0 }))
      }
      await refresh(archivedView)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const performDelete = async (project: ProjectRow): Promise<void> => {
    setConfirmState(null)
    setBusyId(project.id)
    setError(null)
    setFileError(null)
    try {
      const response = await fetch(`${BASE}/projects/${project.id}?confirm=delete`, { method: 'DELETE' })
      const body = await response.json().catch(() => ({})) as {
        message?: string
        files_removed?: boolean
        file_error?: string | null
      }
      if (!response.ok) throw new Error(body.message ?? t('projects.deleteFailed', { status: response.status }))
      window.dispatchEvent(new CustomEvent(DELETED_EVENT, { detail: { projectId: project.id } }))
      if (body.files_removed === false) {
        setFileError({ projectId: project.id, message: body.file_error ?? t('projects.cleanupFailed') })
      } else {
        setNotice(t('projects.deletedNotice', { name: project.name }))
      }
      await refresh(archivedView)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const performRename = async (project: ProjectRow, value: string): Promise<void> => {
    const name = value.trim()
    if (name === '') { setConfirmError(t('projects.nameRequired')); return }
    setBusyId(project.id)
    setConfirmError(null)
    try {
      const response = await fetch(`${BASE}/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      const body = await response.json().catch(() => ({})) as { message?: string; project?: ProjectRow }
      if (!response.ok || !body.project) throw new Error(body.message ?? t('projects.renameFailed', { status: response.status }))
      window.dispatchEvent(new CustomEvent(RENAMED_EVENT, { detail: { projectId: project.id, name: body.project.name } }))
      setNotice(t('projects.renamedNotice', { name: body.project.name }))
      setConfirmState(null)
      await refresh(archivedView)
    } catch (failure) {
      setConfirmError((failure as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const retryPurge = async (): Promise<void> => {
    if (!fileError) return
    try {
      const response = await fetch(`${BASE}/projects/${fileError.projectId}/purge-files`, { method: 'POST' })
      const body = await response.json().catch(() => ({})) as { files_removed?: boolean; file_error?: string | null }
      if (!response.ok) throw new Error(body.file_error ?? t('projects.purgeFailed', { status: response.status }))
      if (body.files_removed) {
        setFileError(null)
        setNotice(t('projects.cleanedNotice'))
      } else {
        setFileError({ projectId: fileError.projectId, message: body.file_error ?? t('projects.cleanupFailed') })
      }
    } catch (failure) {
      setFileError({ projectId: fileError.projectId, message: (failure as Error).message })
    }
  }

  const visible = projects
    .filter(project => query.trim() === '' || project.name.toLowerCase().includes(query.trim().toLowerCase()) || project.id.toLowerCase().includes(query.trim().toLowerCase()))
    .slice()
    .sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name) : (a.created_at < b.created_at ? 1 : -1)))

  const create = (): void => {
    window.dispatchEvent(new CustomEvent(CREATE_EVENT))
    selectPanel('exploration')
  }
  const closeConfirm = (): void => {
    if (busyId === null) setConfirmState(null)
  }

  return (
    <nav className={clsx(css.root, !wide && css.rail)} aria-label={t('projects.heading')}>
      <div className={css.heading}>
        {wide && <h2>{archivedView ? t('projects.archivedHeading') : t('projects.heading')}</h2>}
        <div className={css.actions}>
          {wide && <Tooltip label={archivedView ? t('projects.showCurrent') : t('projects.showArchived')} portal>
            <Button size="sm" className={css.iconButton} aria-label={archivedView ? t('projects.showCurrent') : t('projects.showArchived')}
              aria-pressed={archivedView} onClick={() => { setMenuFor(null); setArchivedView(value => !value) }}>
              <IconArchiveOutlineRegular size={16} />
            </Button>
          </Tooltip>}
          <Tooltip label={t('projects.create')} portal>
            <Button size="sm" className={css.iconButton} aria-label={t('projects.create')} onClick={create}>
              <IconPlusOutlineRegular size={16} />
            </Button>
          </Tooltip>
        </div>
      </div>

      {wide && <div className={css.filters}>
        <Input className={css.search ?? ''} value={query} onChange={(event) =>{  setQuery(event.target.value) }}
          aria-label={t('projects.search')} placeholder={t('projects.search')} icon={<IconSearchOutlineRegular size={16} />} />
        <Menu open={sortOpen} onClose={() =>{  setSortOpen(false) }} portal autoFocus align="end"
          selectedId={sort} items={[{ id: 'recent', label: t('projects.recent') }, { id: 'name', label: t('projects.byName') }]}
          onSelect={(id) => { setSort(id === 'name' ? 'name' : 'recent'); setSortOpen(false) }}
          anchor={<Button size="sm" aria-label={t('projects.sort')} aria-haspopup="menu" aria-expanded={sortOpen}
            onClick={() =>{  setSortOpen(value => !value) }}>{sort === 'recent' ? t('projects.recent') : t('projects.byName')}</Button>} />
      </div>}

      {(loadError || error) && <div className={css.error} role="alert">
        {loadError && <><span>{loadError}</span><Button size="sm" onClick={() => { void refresh(archivedView) }}>{t('projects.retry')}</Button></>}
        {error && <span>{error}</span>}
      </div>}
      {state === 'loading' && projects.length === 0 && <div className={css.loading} role="status" aria-label={t('projects.loading')}>
        <span /><span /><span />
      </div>}
      {state === 'error' && <p className={css.empty}>{t('projects.unavailable')}</p>}
      {state === 'ready' && (wide ? visible : projects).length === 0 && <p className={css.empty}>
        {wide && query.trim() !== '' ? t('projects.noMatches') : archivedView ? t('projects.noArchived') : t('projects.empty')}
      </p>}

      <div className={css.list}>
        {(wide ? visible : projects).map(project => (
          <div key={project.id} className={clsx(css.row, project.id === current && css.selected)} aria-busy={busyId === project.id}>
            <Tooltip label={project.name} disabled={wide} portal side="right">
              <button type="button" className={css.project} onClick={() =>{  open(project.id) }} aria-label={project.name}
                aria-current={project.id === current ? 'page' : undefined}>
                <IconFolderCloseRegular size={16} />
                {wide && <span className={css.projectText}>
                  <span className={css.name}>{project.name}</span>
                  <span className={css.status}>
                    {statusText(project.status)}{project.archived_at ? ` · ${t('projects.archived')}` : ''}
                  </span>
                </span>}
              </button>
            </Tooltip>
            {wide && <Menu open={menuFor === project.id} onClose={() =>{  setMenuFor(null) }} portal autoFocus align="end"
              className={css.rowMenu}
              anchor={<Tooltip label={t('projects.actions', { name: project.name })} portal>
                <Button size="sm" className={css.iconButton} aria-label={t('projects.actions', { name: project.name })}
                  aria-haspopup="menu" aria-expanded={menuFor === project.id}
                  onClick={() =>{  setMenuFor(menuFor === project.id ? null : project.id) }}>
                  <IconEllipsisOutlineRegular size={16} />
                </Button>
              </Tooltip>}
              items={[
                { id: 'open', label: t('projects.open') },
                { id: 'rename', label: t('projects.rename'), disabled: busyId !== null },
                { id: 'archive', label: project.archived_at ? t('projects.unarchive') : t('projects.archive'), disabled: busyId !== null },
                { id: 'separator', type: 'separator' },
                { id: 'delete', label: t('projects.delete'), danger: true, disabled: busyId !== null },
              ]}
              onSelect={(id) => {
                if (id === 'open') open(project.id)
                else if (id === 'archive') lifecycle(project, project.archived_at ? 'unarchive' : 'archive')
                else if (id === 'rename' || id === 'delete') {
                  setMenuFor(null)
                  setConfirmError(null)
                  setConfirmState(id === 'rename' ? { kind: 'rename', project, value: project.name } : { kind: 'delete', project })
                }
              }} />}
          </div>
        ))}
      </div>

      {busyId !== null && <p className={css.feedback} role="status">{t('projects.busy')}</p>}
      {fileError && <div className={css.error} role="alert">
        <span>{t('projects.cleanupPartial', { message: fileError.message })}</span>
        <Button size="sm" onClick={() => { void retryPurge() }}>{t('projects.retryCleanup')}</Button>
      </div>}
      {notice && <p className={css.feedback} role="status">{notice}</p>}

      {confirmState && <Modal open onClose={closeConfirm} closeLabel={t('projects.close')}
        title={t(`projects.${confirmState.kind}Title`, { name: confirmState.project.name })}
        className={css.dialog ?? ''}
        footer={<div className={css.dialogActions}>
          <Button variant="outline" disabled={busyId !== null} onClick={closeConfirm}>{t('projects.cancel')}</Button>
          <Button variant={confirmState.kind === 'delete' ? 'outline' : 'primary'}
            className={confirmState.kind === 'delete' ? css.destructive : undefined} disabled={busyId !== null}
            onClick={() => {
              if (confirmState.kind === 'delete') void performDelete(confirmState.project)
              else if (confirmState.kind === 'rename') void performRename(confirmState.project, confirmState.value)
              else void performLifecycle(confirmState.project, confirmState.kind)
            }}>
            {busyId !== null ? t('projects.busy') : t(`projects.${confirmState.kind}Confirm`)}
          </Button>
        </div>}>
        {confirmState.kind === 'rename' ? <div className={css.renameField}>
          <label htmlFor={fieldId}>{t('projects.name')}</label>
          <Input id={fieldId} value={confirmState.value} data-modal-autofocus disabled={busyId !== null}
            aria-invalid={!!confirmError} aria-describedby={confirmError ? `${fieldId}-error` : undefined}
            onChange={(event) =>{  setConfirmState({ kind: 'rename', project: confirmState.project, value: event.target.value }) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && busyId === null) {
                event.preventDefault()
                void performRename(confirmState.project, confirmState.value)
              }
            }} />
        </div> : <div className={css.confirmCopy}>
          {confirmState.kind === 'delete' && <p>{t('projects.currentStatus', { status: statusText(confirmState.project.status) })}</p>}
          <p>{t(`projects.${confirmState.kind}Description`)}</p>
        </div>}
        {confirmError && <p id={`${fieldId}-error`} className={css.error} role="alert">{confirmError}</p>}
      </Modal>}
    </nav>
  )
}

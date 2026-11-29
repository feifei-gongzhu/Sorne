/**
 * 工作台三栏骨架（对齐 NexusSwarm 原型）。
 *
 * 纯展示组件：只接收已加载的数据与回调，不发请求、不做业务判断。
 * 主题完全依赖 DSH 语义 token，跟随应用深色/浅色切换。
 */
import type { ReactNode, ReactElement } from 'react'
import { StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './WorkspaceShell.module.css'

export interface ShellAssetNode {
  id: string
  parent: string | null
  asset_type: string
  canonical_key: string
  depth: number
  open_tasks: number
}

export type ConnectionState = 'connecting' | 'live' | 'reconnecting'

export interface WorkspaceShellProps {
  projectName: string
  projectSubtitle: string
  statusLabel: string
  statusTone: 'success' | 'warning' | 'neutral'
  connection: ConnectionState
  connectionLabel: string
  unread: number
  counts: { groups: number; events: number; openTasks: number }
  tree: {
    nodes: readonly ShellAssetNode[]
    roots: readonly ShellAssetNode[]
    selectedId: string | null
    totalLabel: string
    onSelect: (id: string) => void
  }
  tabs: readonly { key: string; label: string }[]
  activeTab: string
  onTab: (key: string) => void
  requirement: { label: string; summary: string; version: string | null } | null
  onOpenRequirement: () => void
  feed: ReactNode
  inspector: ReactNode
  composer: ReactNode | null
  actions: ReactNode
}

const TYPE_LABEL: Record<string, string> = {
  host: '主机', service: '主机', product: '产品', version: '版本',
  entry: '入口', component: '组件', technology: '技术组件', domain: '域',
}

const DOT_CLASS: Record<string, string> = {
  host: css.dotHost ?? '', service: css.dotHost ?? '', product: css.dotProduct ?? '',
  version: css.dotVersion ?? '', entry: css.dotEntry ?? '',
  component: css.dotTech ?? '', technology: css.dotTech ?? '',
}

/**
 * Render the three-column workbench shell.
 * @param props - Already-loaded project data and the callbacks the shell forwards.
 * @returns The assembled shell.
 */
export function WorkspaceShell(props: WorkspaceShellProps): ReactElement {
  const {
    projectName, projectSubtitle, statusLabel, statusTone, connection, connectionLabel, unread,
    counts, tree, tabs, activeTab, onTab, requirement, onOpenRequirement, feed, inspector, composer, actions,
  } = props

  return (
    <div className={css.shell}>
      <header className={css.topbar}>
        <div className={css.brand}>
          <span className={css.brandMark} aria-hidden="true">◈</span>
          <div className={css.projectBlock}>
            <h1 className={css.projectTitle}>
              {projectName}
              <Tag tone={statusTone}>{statusLabel}</Tag>
            </h1>
            <div className={css.projectMeta}>{projectSubtitle}</div>
          </div>
        </div>
        <span className={css.topbarSpacer} />
        <span className={`${css.statusChip} ${connection === 'live' ? css.statusLive : connection === 'reconnecting' ? css.statusWarn : ''}`}>
          <StateDot state={connection === 'live' ? 'done' : connection === 'connecting' ? 'ongoing' : 'warning'} size={7} />
          {connectionLabel}
        </span>
        {unread > 0 ? <span className={css.counter} aria-label={`未读 ${unread}`}>{unread}</span> : null}
        {actions}
      </header>

      <div className={css.workspace}>
        <aside className={css.sidebar} aria-label="资产树">
          <div className={css.paneHeader}>
            <span>资产树</span>
            <span className={css.treeCount}>{tree.totalLabel}</span>
          </div>
          <div className={css.paneBody}>
            {tree.roots.length === 0
              ? <div className={css.empty}>暂无资产</div>
              : tree.roots.map(node => renderNode(node, tree, css))}
          </div>
        </aside>

        <main className={css.stream}>
          <nav className={css.streamTabs} aria-label="项目视图">
            {tabs.map(tab => (
              <button
                key={tab.key}
                type="button"
                className={`${css.tab} ${activeTab === tab.key ? css.tabActive : ''}`}
                aria-current={activeTab === tab.key ? 'page' : undefined}
                onClick={() =>{  onTab(tab.key) }}
              >
                {tab.label}
              </button>
            ))}
          </nav>
          <div className={css.streamScroll}>
            <div className={css.streamInner}>
              {requirement ? (
                <button type="button" className={css.requirementBar} onClick={onOpenRequirement}>
                  <span aria-hidden="true">▤</span>
                  <span className={css.inspectLabel}>{requirement.label}</span>
                  <span className={css.requirementText}>{requirement.summary}</span>
                  {requirement.version ? <Tag tone="info">{requirement.version}</Tag> : null}
                </button>
              ) : null}
              <div className={css.metrics}>
                <div className={css.metric}>
                  <div className={css.metricValue}>{counts.groups}</div>
                  <div className={css.metricLabel}>最近进展</div>
                </div>
                <div className={css.metric}>
                  <div className={css.metricValue}>{counts.events}</div>
                  <div className={css.metricLabel}>条动态</div>
                </div>
                <div className={css.metric}>
                  <div className={css.metricValue}>{counts.openTasks}</div>
                  <div className={css.metricLabel}>未完成任务</div>
                </div>
              </div>
              {feed}
            </div>
          </div>
          {composer}
        </main>

        <aside className={css.inspector} aria-label="项目检视">
          {inspector}
        </aside>
      </div>
    </div>
  )
}

/** Render one asset node and its children as an indented button row. */
function renderNode(
  node: ShellAssetNode,
  tree: WorkspaceShellProps['tree'],
  styles: typeof css,
): ReactElement {
  const children = tree.nodes.filter(child => child.parent === node.id)
  return (
    <div key={node.id}>
      <button
        type="button"
        className={`${styles.treeRow} ${tree.selectedId === node.id ? styles.treeRowActive : ''}`}
        style={{ paddingInlineStart: 8 + node.depth * 10 }}
        title={`${node.id} · ${TYPE_LABEL[node.asset_type] ?? node.asset_type}`}
        onClick={() =>{  tree.onSelect(node.id) }}
      >
        <span className={`${styles.treeDot} ${DOT_CLASS[node.asset_type] ?? ''}`} aria-hidden="true" />
        <span className={styles.treeLabel}>{node.canonical_key}</span>
        {node.open_tasks > 0 ? <span className={styles.treeCount}>{node.open_tasks}</span> : null}
      </button>
      {children.map(child => renderNode(child, tree, styles))}
    </div>
  )
}

/** React element alias kept local so this module has no ambient React import. */

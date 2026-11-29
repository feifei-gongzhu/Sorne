/**
 * 浏览器半端：探索项目工作台作为应用的**中央主面板**（不只是覆盖层）。
 *
 * 机制（ui-layout/src/client/index.ts:75、service.ts:32-36）：
 *   - `main` 是 keyed 槽位，面板以 `{ name: 'main', key }` 注册；
 *   - `ctx.layout.selectPanel(key)` 切换全局中央面板，`selectPanel(null)` 回到对话。
 * 因此项目主群是应用外壳的一等视图：随应用构建与启动，不需要运行时安装。
 *
 * 首屏落地：主键进入 `main` 槽位表后选中一次；注册若异步到达，由槽位订阅补选。
 * 不猜时序、不用定时器，也不会在用户主动返回对话后抢回视图。侧栏项目导航是
 * 唯一入口（不再占用底栏）。
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { en, fr, de, ja, pt, ru, es, zh } from './locales.ts'
import { ProjectWorkspaceMain } from './WorkspaceV2.tsx'
import { ExplorationPromptsSection } from './settings/ExplorationPromptsSection.tsx'
import {
  en as promptsEn, zh as promptsZh, type ExplorationPromptsLocaleKey,
} from './settings/locales.ts'

const NS = 'explorationWorkspace'
/** 探索提示词设置页的文案命名空间（全局设置 settings.section）。 */
const PROMPTS_NS = 'settings.explorationPrompts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'settings.explorationPrompts': ExplorationPromptsLocaleKey
  }
}

/** 需要的客户端服务。 */
export const inject = ['slots', 'layout', 'locale']

/** 中央面板 id（类型上是品牌字符串；运行期就是普通字符串）。 */
const PANEL_KEY = 'exploration' as MainPanelId

/**
 * 注册主面板，并在其进入槽位表后把产品默认视图设为项目主群。
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: ClientContext): void {
  const select = (): void =>{  ctx.layout.selectPanel(PANEL_KEY) }
  const leave = (): void =>{  ctx.layout.selectPanel(null) }

  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'project-workspace: dictionaries')
  // 提示词页的文案：zh/en 完整，其余语言回退英文（与工作台字典同策略）。
  ctx.effect(() => ctx.locale.register(PROMPTS_NS, {
    zh: promptsZh, en: promptsEn, ja: promptsEn, es: promptsEn,
    fr: promptsEn, de: promptsEn, ru: promptsEn, pt: promptsEn,
  }), 'project-workspace: prompt settings dictionaries')
  // 全局设置 → 探索提示词：独立一页，排在 Agent 预设（order 20）之后。
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'exploration-prompts',
    order: 30,
    label: () => ctx.locale.bind(PROMPTS_NS)('title'),
    locale: PROMPTS_NS,
  }, ExplorationPromptsSection))
  ctx.slots.inject('main', () => ctx.slots.register(
    { name: 'main', key: PANEL_KEY, locale: NS, inject: () => ({ close: leave }) },
    ProjectWorkspaceMain,
  ))

  // 启动默认落地：项目主群（报告 §2.2「启动定制 dsh 即加载项目能力和恢复管理」）。
  // 选中是一次性的：用户之后主动返回对话不会被重新拉回。
  ctx.effect(() => {
    let selected = false
    const selectOnce = (): void => {
      if (selected) return
      try {
        select()
        selected = true
      } catch {
        // 主键尚未进入槽位表：等下一次 main 注册变化（注册完成即选中）。
      }
    }
    selectOnce()
    const dispose = ctx.slots.subscribe('main', selectOnce)
    return () => { selected = true; dispose() }
  }, 'project-workspace: default panel')
}

export { ProjectWorkspaceMain }

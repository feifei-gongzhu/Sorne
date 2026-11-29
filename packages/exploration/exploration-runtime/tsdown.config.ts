import { defineConfig } from 'tsdown'

/**
 * exploration-runtime 是手写 ESM（.mjs）包（同 exploration-domain：保留现行实现语言），
 * 退出 workspace 打包入口；插件与四个 role-* 预设子路径由 package.json exports 提供。
 */
export default defineConfig({ entry: '' })

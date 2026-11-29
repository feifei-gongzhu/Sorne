import { defineConfig } from 'tsdown'

/**
 * exploration-domain 是手写 ESM（.mjs）包：领域层按报告 6.3 保留现行实现语言，
 * 不经 TypeScript 编译链，因此退出 workspace 打包入口（lib/types/{index,startup}.js）。
 * 插件以包名 + package.json exports 直接由 Loader 装载。
 */
export default defineConfig({ entry: '' })

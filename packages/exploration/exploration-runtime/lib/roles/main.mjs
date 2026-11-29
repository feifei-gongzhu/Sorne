/** main 角色插件（预设 plugins 行 '@deepseek-ai/exploration-runtime/role-main' 的入口）。 */
import { makeRolePlugin } from "./plugin.mjs";

const plugin = makeRolePlugin({ role: "main" });

export const name = plugin.name;
export const inject = plugin.inject;
export const apply = plugin.apply;

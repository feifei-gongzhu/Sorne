/** planner 角色插件（预设 plugins 行 '@deepseek-ai/exploration-runtime/role-planner' 的入口）。 */
import { makeRolePlugin } from "./plugin.mjs";

const plugin = makeRolePlugin({ role: "planner" });

export const name = plugin.name;
export const inject = plugin.inject;
export const apply = plugin.apply;

/** verifier 角色插件（预设 plugins 行 '@deepseek-ai/exploration-runtime/role-verifier' 的入口）。 */
import { makeRolePlugin } from "./plugin.mjs";

const plugin = makeRolePlugin({ role: "verifier" });

export const name = plugin.name;
export const inject = plugin.inject;
export const apply = plugin.apply;

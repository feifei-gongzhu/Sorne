/**
 * AI 半端可注入边界（T05 第二段闭包缺口，移植裁决记录于 port/docs/port-t05-notes.md）。
 *
 * Sorne 原文：lib/store/diagnostics.mjs:34 从 lib/agents/model.mjs 导入
 * getLlmUsage（进程内 LLM 用量计数，重启清零，diagnostics.mjs:235 消费）。
 * 按裁决，lib/agents 九个模块不进本包模块图（AI 半端属契约 §四「由原生
 * 运行替代 / T08 配置适配」对象）；本文件保持该引用不被静默删除——
 * 引用仍在，实现以占位边界提供。
 *
 * 契约：getLlmUsage() 返回 { calls, prompt_tokens, completion_tokens }。
 * 本包无模型运行时，任何调用都不会发生，进程内累计恒为零值——与
 * Sorne 中「模型链路从未发起调用」时的返回值形状与数值完全一致。
 * 原生运行接入（T03/T08 起）时，用真实用量源（或原生等价物）替换本
 * 文件的实现，lib/store/diagnostics.mjs 的引用面不变。
 */

/** 进程内 LLM 用量计数（本包无模型半端，恒为零值；形状同 Sorne model.mjs:26-29）。 */
const llmUsageTotals = { calls: 0, prompt_tokens: 0, completion_tokens: 0 };

export function getLlmUsage() {
  return { ...llmUsageTotals };
}

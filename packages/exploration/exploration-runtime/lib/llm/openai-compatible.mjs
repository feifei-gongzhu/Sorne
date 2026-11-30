/**
 * 用户自配的多协议 LLM 通道（产品定位：不内置任何厂商账号或默认模型）。
 *
 * 连接信息按「项目 + 角色」解析（provider key = `exploration:<project>:<role>`），
 * 因此各角色可以各自指向不同协议 / Provider / Base URL / Key / 模型；密钥只以
 * dsh credentials 的引用形式出现在业务库（`api_key_ref`）。
 *
 * 支持三种接口协议（`apiType`）：
 *   - `openai_chat`（默认）：OpenAI Chat Completions 流式协议（`/chat/completions`）
 *   - `openai_responses`：OpenAI Responses 流式协议（`/responses`）
 *   - `anthropic_messages`：Anthropic Messages 流式协议（`/v1/messages` 或 `/messages`）
 */
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
import { DEFAULT_MODEL_API_TYPE, normalizeModelApiType } from "@deepseek-ai/exploration-domain/lib/store/model-settings.mjs";

const ROLE_PREFIX = "exploration:";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 90_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** 由 provider key 解析出项目与角色。 */
export function parseExplorationProvider(provider) {
  const value = String(provider ?? "");
  if (!value.startsWith(ROLE_PREFIX)) return null;
  const [, projectId, role] = value.split(":");
  if (!projectId || !role) return null;
  return { projectId, role };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function safeJsonObject(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

/** 按协议拼接端点 URL，兼容用户是否已带末尾路径。 */
export function resolveEndpointUrl(baseUrl, apiType = DEFAULT_MODEL_API_TYPE) {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  const normalized = normalizeModelApiType(apiType);
  if (normalized === "openai_responses") {
    return base.endsWith("/responses") ? base : `${base}/responses`;
  }
  if (normalized === "anthropic_messages") {
    if (base.endsWith("/messages")) return base;
    return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  }
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

/** dsh 会话消息 → OpenAI Chat Completions messages。 */
export function toOpenAiMessages(options) {
  const out = [];
  if (typeof options.system === "string" && options.system !== "") {
    out.push({ role: "system", content: options.system });
  }
  for (const message of options.messages ?? []) {
    if (message.role === "system" || message.role === "developer") {
      out.push({ role: "system", content: textOf(message.content) });
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: textOf(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = textOf(message.content);
      const reasoning = (message.content ?? [])
        .filter((block) => block?.type === "reasoning" && typeof block.text === "string")
        .map((block) => block.text)
        .join("");
      const calls = (message.content ?? [])
        .filter((block) => block?.type === "tool-call")
        .map((block) => ({ id: String(block.id), type: "function", function: { name: block.name, arguments: block.arguments } }));
      out.push({
        role: "assistant",
        content: text === "" ? null : text,
        ...(reasoning !== "" ? { reasoning_content: reasoning } : {}),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
      continue;
    }
    if (message.role === "tool") {
      out.push({ role: "tool", tool_call_id: String(message.toolCallId ?? ""), content: textOf(message.content) });
    }
  }
  return out;
}

function toOpenAiTools(tools) {
  return (tools ?? []).map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

/** dsh 会话消息 → OpenAI Responses API { instructions, input }。 */
export function toOpenAiResponsesInput(options) {
  const systemParts = [];
  if (typeof options.system === "string" && options.system.trim() !== "") {
    systemParts.push(options.system);
  }
  const input = [];
  for (const message of options.messages ?? []) {
    if (message.role === "system" || message.role === "developer") {
      const txt = textOf(message.content);
      if (txt !== "") systemParts.push(txt);
      continue;
    }
    if (message.role === "user") {
      input.push({ role: "user", content: textOf(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = textOf(message.content);
      if (text !== "") {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      for (const block of message.content ?? []) {
        if (block?.type === "tool-call") {
          input.push({
            type: "function_call",
            call_id: String(block.id),
            name: block.name,
            arguments: typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}),
          });
        }
      }
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: String(message.toolCallId ?? ""),
        output: textOf(message.content),
      });
    }
  }
  return {
    instructions: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    input,
  };
}

function toOpenAiResponsesTools(tools) {
  return (tools ?? []).map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

/** dsh 会话消息 → Anthropic Messages API { system, messages }（自动合并相邻 user/tool_result 块）。 */
export function toAnthropicMessages(options) {
  const systemParts = [];
  if (typeof options.system === "string" && options.system.trim() !== "") {
    systemParts.push(options.system);
  }
  const messages = [];
  const pushMessage = (role, blocks) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const message of options.messages ?? []) {
    if (message.role === "system" || message.role === "developer") {
      const txt = textOf(message.content);
      if (txt !== "") systemParts.push(txt);
      continue;
    }
    if (message.role === "user") {
      const txt = textOf(message.content);
      pushMessage("user", [{ type: "text", text: txt || " " }]);
      continue;
    }
    if (message.role === "assistant") {
      const blocks = [];
      const text = textOf(message.content);
      if (text !== "") blocks.push({ type: "text", text });
      for (const block of message.content ?? []) {
        if (block?.type === "tool-call") {
          blocks.push({
            type: "tool_use",
            id: String(block.id),
            name: block.name,
            input: safeJsonObject(block.arguments),
          });
        }
      }
      pushMessage("assistant", blocks);
      continue;
    }
    if (message.role === "tool") {
      pushMessage("user", [
        {
          type: "tool_result",
          tool_use_id: String(message.toolCallId ?? ""),
          content: textOf(message.content),
        },
      ]);
    }
  }
  if (messages.length > 0) {
    const lastMsg = messages[messages.length - 1];
    const lastBlock = lastMsg?.content?.[lastMsg.content.length - 1];
    if (lastBlock && typeof lastBlock === "object") {
      lastBlock.cache_control = { type: "ephemeral" };
    }
  }
  const systemText = systemParts.join("\n\n");
  return {
    system: systemText !== ""
      ? [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }]
      : undefined,
    messages,
  };
}

function toAnthropicTools(tools) {
  const mapped = (tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.parameters && typeof tool.parameters === "object"
      ? tool.parameters
      : { type: "object", properties: {} },
  }));
  if (mapped.length > 0) {
    mapped[mapped.length - 1].cache_control = { type: "ephemeral" };
  }
  return mapped;
}

/** 构造连接测试请求（按协议生成最小非流式 ping 请求）。 */
export function buildTestConnectionRequest({ baseUrl, apiKey, model, apiType = DEFAULT_MODEL_API_TYPE }) {
  const normalized = normalizeModelApiType(apiType);
  const url = resolveEndpointUrl(baseUrl, normalized);
  if (normalized === "anthropic_messages") {
    return {
      url,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: {
        model,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      },
    };
  }
  if (normalized === "openai_responses") {
    return {
      url,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: {
        model,
        input: "ping",
        max_output_tokens: 16,
        stream: false,
      },
    };
  }
  return {
    url,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: {
      model,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    },
  };
}

/** 逐事件读取 SSE 流，返回 `{ event, data }`；支持块间空闲超时看门狗。 */
async function* readSseEvents(body, watchdog = null) {
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) {
      currentEvent = null;
      return null;
    }
    const payload = { event: currentEvent, data: dataLines.join("\n") };
    currentEvent = null;
    dataLines = [];
    return payload;
  };

  try {
    for await (const chunk of body) {
      watchdog?.beat?.();
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line === "") {
          const evt = flush();
          if (evt) yield evt;
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
        index = buffer.indexOf("\n");
      }
    }
  } catch (error) {
    if (watchdog?.timedOut?.()) {
      throw makeProviderError(
        `provider 流式读取空闲超时（>${Math.round(watchdog.idleTimeoutMs / 1000)}s 无新数据）`,
        { code: "provider_timeout" },
      );
    }
    throw error;
  } finally {
    watchdog?.stop?.();
  }
  const rest = buffer.replace(/\r$/, "");
  if (rest.startsWith("data:")) dataLines.push(rest.slice(5).trimStart());
  const trailing = flush();
  if (trailing) yield trailing;
}

function makeProviderError(message, { code = "provider_error", status, retryAfterMs } = {}) {
  const error = new Error(message);
  error.name = "ProviderError";
  error.code = code;
  if (status !== undefined) error.status = status;
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  return error;
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue || typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(10 * 60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(10 * 60_000, Math.max(0, dateMs - Date.now()));
  }
  return undefined;
}

function createStreamWatchdog(externalSignal, {
  firstByteTimeoutMs = DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
} = {}) {
  const controller = new AbortController();
  let timedOutReason = null;
  let timer = null;
  let receivedFirstByte = false;

  const arm = (ms, label) => {
    if (timer) clearTimeout(timer);
    if (!Number.isFinite(ms) || ms <= 0) return;
    timer = setTimeout(() => {
      timedOutReason = label;
      controller.abort(new Error(label));
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
  };

  const onExternalAbort = () => {
    if (timer) clearTimeout(timer);
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  arm(firstByteTimeoutMs, "first_byte_timeout");

  return {
    signal: controller.signal,
    idleTimeoutMs,
    beat() {
      receivedFirstByte = true;
      arm(idleTimeoutMs, "stream_idle_timeout");
    },
    timedOut() {
      return timedOutReason !== null;
    },
    timedOutPhase() {
      return timedOutReason ?? (receivedFirstByte ? "stream_idle_timeout" : "first_byte_timeout");
    },
    stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    },
  };
}

async function fetchStream(url, headers, body, signal, timeoutOptions = {}) {
  const watchdog = createStreamWatchdog(signal, timeoutOptions);
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: watchdog.signal,
    });
  } catch (cause) {
    watchdog.stop();
    if (watchdog.timedOut()) {
      throw makeProviderError(
        `provider 首字节响应超时（>${Math.round((timeoutOptions.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS) / 1000)}s）`,
        { code: "provider_timeout" },
      );
    }
    throw makeProviderError(`provider 连接失败：${cause?.message ?? String(cause)}`, { code: "provider_error" });
  }
  if (!response.ok) {
    watchdog.stop();
    const detail = await response.text().catch(() => "");
    const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : undefined;
    const code = response.status === 429
      ? "rate_limit"
      : response.status === 401 || response.status === 403
        ? "auth_error"
        : response.status >= 500
          ? "provider_error"
          : "target_error";
    throw makeProviderError(`provider ${response.status}: ${detail.slice(0, 400)}`, {
      code,
      status: response.status,
      retryAfterMs,
    });
  }
  if (response.body === null) {
    watchdog.stop();
    throw makeProviderError("provider returned no body", { code: "provider_error" });
  }
  // 响应头已到达，切换到块间空闲超时等待首个 chunk。
  watchdog.beat();
  return { streamBody: response.body, watchdog };
}

/** 记录不支持 stream_options 的兼容端点，避免每次请求多一次 400 往返。 */
const endpointsWithoutStreamOptions = new Set();

async function* streamOpenAiChat(connection, options) {
  const url = resolveEndpointUrl(connection.baseUrl, "openai_chat");
  const sendStreamOptions = !endpointsWithoutStreamOptions.has(url);
  const body = {
    model: options.model,
    stream: true,
    ...(sendStreamOptions ? { stream_options: { include_usage: true } } : {}),
    messages: toOpenAiMessages(options),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...(options.stop !== undefined ? { stop: options.stop } : {}),
  };
  const tools = toOpenAiTools(options.tools);
  if (tools.length > 0) body.tools = tools;

  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${connection.apiKey}`,
  };
  let fetched;
  try {
    fetched = await fetchStream(url, headers, body, options.signal);
  } catch (error) {
    if (
      sendStreamOptions
      && error?.status === 400
      && /stream_options|unknown|unrecognized|extra_forbidden|unexpected/i.test(String(error?.message ?? ""))
    ) {
      endpointsWithoutStreamOptions.add(url);
      delete body.stream_options;
      fetched = await fetchStream(url, headers, body, options.signal);
    } else {
      throw error;
    }
  }
  const { streamBody, watchdog } = fetched;

  let blockIndex = 0;
  let reasoningIndex = -1;
  let reasoningText = "";
  let textIndex = -1;
  let text = "";
  const calls = new Map();
  let finish = "stop";

  for await (const { data } of readSseEvents(streamBody, watchdog)) {
    if (data === "" || data === "[DONE]") continue;
    let parsed;
    try { parsed = JSON.parse(data); } catch { continue; }
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const delta = choice?.delta ?? {};

    if (typeof delta.reasoning_content === "string" && delta.reasoning_content !== "") {
      if (reasoningIndex < 0) {
        reasoningIndex = blockIndex++;
        yield { type: "block-start", index: reasoningIndex, blockType: "reasoning" };
      }
      reasoningText += delta.reasoning_content;
      yield { type: "reasoning-delta", index: reasoningIndex, text: delta.reasoning_content };
    }

    if (typeof delta.content === "string" && delta.content !== "") {
      if (textIndex < 0) {
        textIndex = blockIndex++;
        yield { type: "block-start", index: textIndex, blockType: "text" };
      }
      text += delta.content;
      yield { type: "text-delta", index: textIndex, text: delta.content };
    }

    for (const toolCall of delta.tool_calls ?? []) {
      const key = toolCall.index ?? 0;
      let entry = calls.get(key);
      if (!entry) {
        entry = { id: String(toolCall.id ?? `call-${key}`), name: toolCall.function?.name ?? "", arguments: "", index: blockIndex++ };
        calls.set(key, entry);
        yield { type: "block-start", index: entry.index, blockType: "tool-call" };
      }
      if (typeof toolCall.function?.name === "string" && entry.name === "") entry.name = toolCall.function.name;
      const deltaText = typeof toolCall.function?.arguments === "string" ? toolCall.function.arguments : "";
      if (deltaText !== "") entry.arguments += deltaText;
      yield { type: "tool-call-delta", index: entry.index, id: ToolCallId(entry.id), name: entry.name, argumentsDelta: deltaText };
    }

    if (parsed.usage) {
      const promptTokens = Number(parsed.usage.prompt_tokens ?? 0);
      const cacheRead = Number(
        parsed.usage.prompt_tokens_details?.cached_tokens
          ?? parsed.usage.prompt_cache_hit_tokens
          ?? 0,
      );
      const outputTokens = Number(parsed.usage.completion_tokens ?? 0);
      const reasoningTokens = parsed.usage.completion_tokens_details?.reasoning_tokens;
      const totalTokens = parsed.usage.total_tokens !== undefined
        ? Number(parsed.usage.total_tokens)
        : promptTokens + outputTokens;
      yield {
        type: "usage",
        usage: {
          // dsh-llm TokenUsage 契约：inputTokens 仅为未命中缓存部分，与 cacheReadTokens 互斥。
          inputTokens: Math.max(0, promptTokens - cacheRead),
          outputTokens,
          totalTokens,
          ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens: Number(reasoningTokens) } : {}),
        },
      };
    }
  }

  if (reasoningIndex >= 0) {
    yield { type: "block-end", index: reasoningIndex, block: { type: "reasoning", text: reasoningText } };
  }
  if (textIndex >= 0) {
    yield { type: "block-end", index: textIndex, block: { type: "text", text } };
  }
  for (const entry of calls.values()) {
    yield {
      type: "block-end",
      index: entry.index,
      block: { type: "tool-call", id: ToolCallId(entry.id), name: entry.name, arguments: entry.arguments },
    };
  }
  yield {
    type: "finish",
    reason: calls.size > 0 || finish === "tool_calls"
      ? { kind: "tool-calls" }
      : finish === "length" ? { kind: "max-tokens" } : { kind: "stop" },
  };
}

async function* streamOpenAiResponses(connection, options) {
  const url = resolveEndpointUrl(connection.baseUrl, "openai_responses");
  const { instructions, input } = toOpenAiResponsesInput(options);
  const body = {
    model: options.model,
    stream: true,
    input,
    ...(instructions ? { instructions } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
  };
  const tools = toOpenAiResponsesTools(options.tools);
  if (tools.length > 0) body.tools = tools;

  const { streamBody, watchdog } = await fetchStream(
    url,
    {
      "content-type": "application/json",
      authorization: `Bearer ${connection.apiKey}`,
    },
    body,
    options.signal,
  );

  let blockIndex = 0;
  let textIndex = -1;
  let text = "";
  const calls = new Map(); // item_id or output_index → entry
  const callOrder = [];
  let finishKind = "stop";

  for await (const { event, data } of readSseEvents(streamBody, watchdog)) {
    if (data === "" || data === "[DONE]") continue;
    let parsed;
    try { parsed = JSON.parse(data); } catch { continue; }
    const type = parsed.type || event || "";

    if (type === "response.output_text.delta" && typeof parsed.delta === "string" && parsed.delta !== "") {
      if (textIndex < 0) {
        textIndex = blockIndex++;
        yield { type: "block-start", index: textIndex, blockType: "text" };
      }
      text += parsed.delta;
      yield { type: "text-delta", index: textIndex, text: parsed.delta };
      continue;
    }

    if (type === "response.output_item.added" && parsed.item?.type === "function_call") {
      const item = parsed.item;
      const key = item.id || `out-${parsed.output_index ?? callOrder.length}`;
      const entry = {
        id: String(item.call_id || item.id || `call-${callOrder.length}`),
        name: String(item.name ?? ""),
        arguments: "",
        index: blockIndex++,
      };
      calls.set(key, entry);
      if (parsed.output_index !== undefined) calls.set(`idx:${parsed.output_index}`, entry);
      callOrder.push(entry);
      yield { type: "block-start", index: entry.index, blockType: "tool-call" };
      continue;
    }

    if (type === "response.function_call_arguments.delta") {
      const entry = calls.get(parsed.item_id) ?? calls.get(`idx:${parsed.output_index}`);
      if (entry) {
        const deltaText = typeof parsed.delta === "string" ? parsed.delta : "";
        if (deltaText !== "") {
          entry.arguments += deltaText;
          yield { type: "tool-call-delta", index: entry.index, id: ToolCallId(entry.id), name: entry.name, argumentsDelta: deltaText };
        }
      }
      continue;
    }

    if (type === "response.function_call_arguments.done") {
      const entry = calls.get(parsed.item_id) ?? calls.get(`idx:${parsed.output_index}`);
      if (entry && entry.arguments === "" && typeof parsed.arguments === "string") {
        entry.arguments = parsed.arguments;
        yield { type: "tool-call-delta", index: entry.index, id: ToolCallId(entry.id), name: entry.name, argumentsDelta: parsed.arguments };
      }
      continue;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      const resp = parsed.response ?? {};
      if (resp.usage) {
        const rawInput = Number(resp.usage.input_tokens ?? 0);
        const cacheRead = Number(resp.usage.input_tokens_details?.cached_tokens ?? 0);
        const outputTokens = Number(resp.usage.output_tokens ?? 0);
        const reasoningTokens = resp.usage.output_tokens_details?.reasoning_tokens;
        const totalTokens = resp.usage.total_tokens !== undefined
          ? Number(resp.usage.total_tokens)
          : rawInput + outputTokens;
        yield {
          type: "usage",
          usage: {
            inputTokens: Math.max(0, rawInput - cacheRead),
            outputTokens,
            totalTokens,
            ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens: Number(reasoningTokens) } : {}),
          },
        };
      }
      if (resp.status === "incomplete" && resp.incomplete_details?.reason === "max_output_tokens") {
        finishKind = "max-tokens";
      }
      continue;
    }

    if (type === "response.failed" || type === "error") {
      const msg = parsed.response?.error?.message || parsed.error?.message || parsed.message || "OpenAI Responses error";
      throw makeProviderError(msg, { code: "provider_error" });
    }
  }

  if (textIndex >= 0) {
    yield { type: "block-end", index: textIndex, block: { type: "text", text } };
  }
  for (const entry of callOrder) {
    yield {
      type: "block-end",
      index: entry.index,
      block: { type: "tool-call", id: ToolCallId(entry.id), name: entry.name, arguments: entry.arguments },
    };
  }
  yield {
    type: "finish",
    reason: callOrder.length > 0 ? { kind: "tool-calls" } : { kind: finishKind },
  };
}

async function* streamAnthropicMessages(connection, options) {
  const url = resolveEndpointUrl(connection.baseUrl, "anthropic_messages");
  const { system, messages } = toAnthropicMessages(options);
  const body = {
    model: options.model,
    max_tokens: options.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    stream: true,
    messages,
    ...(system ? { system } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(Array.isArray(options.stop) && options.stop.length > 0 ? { stop_sequences: options.stop } : {}),
  };
  const tools = toAnthropicTools(options.tools);
  if (tools.length > 0) body.tools = tools;

  const { streamBody, watchdog } = await fetchStream(
    url,
    {
      "content-type": "application/json",
      "x-api-key": connection.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body,
    options.signal,
  );

  let blockIndex = 0;
  const blocks = new Map(); // anthropic content_block index → state
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let stopReason = "end_turn";
  let hasToolCalls = false;

  for await (const { event, data } of readSseEvents(streamBody, watchdog)) {
    if (data === "" || data === "[DONE]") continue;
    let parsed;
    try { parsed = JSON.parse(data); } catch { continue; }
    const type = parsed.type || event || "";

    if (type === "message_start") {
      const u = parsed.message?.usage;
      if (u?.input_tokens !== undefined) inputTokens = Number(u.input_tokens);
      if (u?.cache_read_input_tokens !== undefined) cacheReadTokens = Number(u.cache_read_input_tokens);
      if (u?.cache_creation_input_tokens !== undefined) cacheWriteTokens = Number(u.cache_creation_input_tokens);
      continue;
    }

    if (type === "content_block_start") {
      const idx = parsed.index ?? blocks.size;
      const cb = parsed.content_block ?? {};
      if (cb.type === "text") {
        const entry = { kind: "text", index: blockIndex++, text: typeof cb.text === "string" ? cb.text : "" };
        blocks.set(idx, entry);
        yield { type: "block-start", index: entry.index, blockType: "text" };
        if (entry.text !== "") yield { type: "text-delta", index: entry.index, text: entry.text };
      } else if (cb.type === "tool_use") {
        hasToolCalls = true;
        const entry = {
          kind: "tool-call",
          index: blockIndex++,
          id: String(cb.id ?? `toolu_${idx}`),
          name: String(cb.name ?? ""),
          arguments: "",
        };
        blocks.set(idx, entry);
        yield { type: "block-start", index: entry.index, blockType: "tool-call" };
      }
      continue;
    }

    if (type === "content_block_delta") {
      const entry = blocks.get(parsed.index);
      const delta = parsed.delta ?? {};
      if (!entry) continue;
      if (entry.kind === "text" && delta.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") {
        entry.text += delta.text;
        yield { type: "text-delta", index: entry.index, text: delta.text };
      } else if (entry.kind === "tool-call" && delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        entry.arguments += delta.partial_json;
        yield {
          type: "tool-call-delta",
          index: entry.index,
          id: ToolCallId(entry.id),
          name: entry.name,
          argumentsDelta: delta.partial_json,
        };
      }
      continue;
    }

    if (type === "message_delta") {
      if (parsed.delta?.stop_reason) stopReason = parsed.delta.stop_reason;
      const u = parsed.usage;
      if (u?.output_tokens !== undefined) outputTokens = Number(u.output_tokens);
      if (u?.input_tokens !== undefined) inputTokens = Number(u.input_tokens);
      if (u?.cache_read_input_tokens !== undefined) cacheReadTokens = Number(u.cache_read_input_tokens);
      if (u?.cache_creation_input_tokens !== undefined) cacheWriteTokens = Number(u.cache_creation_input_tokens);
      continue;
    }

    if (type === "error") {
      const msg = parsed.error?.message || parsed.message || "Anthropic Messages error";
      throw makeProviderError(msg, { code: "provider_error" });
    }
  }

  if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0) {
    yield {
      type: "usage",
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      },
    };
  }
  for (const entry of blocks.values()) {
    if (entry.kind === "text") {
      yield { type: "block-end", index: entry.index, block: { type: "text", text: entry.text } };
    } else if (entry.kind === "tool-call") {
      yield {
        type: "block-end",
        index: entry.index,
        block: { type: "tool-call", id: ToolCallId(entry.id), name: entry.name, arguments: entry.arguments || "{}" },
      };
    }
  }
  yield {
    type: "finish",
    reason: hasToolCalls || stopReason === "tool_use"
      ? { kind: "tool-calls" }
      : stopReason === "max_tokens" ? { kind: "max-tokens" } : { kind: "stop" },
  };
}

/**
 * 构造 exploration 专用的多协议 LlmAdapter。
 *
 * @param {object} deps
 * @param {(providerKey: string) => Promise<{ baseUrl: string, apiKey: string, apiType?: string, label?: string }>} deps.resolveConnection
 */
export function createOpenAiCompatibleAdapter({ resolveConnection }) {
  const labels = new Map();

  class OpenAiCompatibleAdapter extends LlmAdapter {
    displayName(provider) {
      return labels.get(provider) ?? "自定义模型通道";
    }

    async *stream(options) {
      const connection = await resolveConnection(options.provider);
      if (connection.label) labels.set(options.provider, connection.label);
      const apiType = normalizeModelApiType(connection.apiType);
      if (apiType === "openai_responses") {
        yield* streamOpenAiResponses(connection, options);
        return;
      }
      if (apiType === "anthropic_messages") {
        yield* streamAnthropicMessages(connection, options);
        return;
      }
      yield* streamOpenAiChat(connection, options);
    }
  }

  return new OpenAiCompatibleAdapter();
}

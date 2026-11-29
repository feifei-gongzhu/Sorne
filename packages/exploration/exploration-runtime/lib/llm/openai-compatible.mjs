/**
 * 用户自配的 OpenAI 兼容通道（产品定位：不内置任何厂商账号或默认模型）。
 *
 * 连接信息按「项目 + 角色」解析（provider key = `exploration:<project>:<role>`），
 * 因此四个角色可以各自指向不同 Provider / Base URL / Key / 模型；密钥只以
 * dsh credentials 的引用形式出现在业务库（`api_key_ref`）。
 *
 * 只依赖 `/chat/completions` 流式协议（OpenAI 及绝大多数兼容网关、vLLM、Ollama）。
 */
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";

const ROLE_PREFIX = "exploration:";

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

/** dsh 会话消息 → OpenAI chat messages。 */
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
      const calls = (message.content ?? [])
        .filter((block) => block?.type === "tool-call")
        .map((block) => ({ id: String(block.id), type: "function", function: { name: block.name, arguments: block.arguments } }));
      out.push({
        role: "assistant",
        content: text === "" ? null : text,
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

/** 逐行读取 SSE 的 `data:` 负载。 */
async function* readSse(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
      index = buffer.indexOf("\n");
    }
  }
  const tail = buffer.trim();
  if (tail.startsWith("data:")) yield tail.slice(5).trim();
}

/**
 * @param {{ resolveConnection: (provider: string) => Promise<{ baseUrl: string, apiKey: string, label?: string }> }} input
 */
export function createOpenAiCompatibleAdapter({ resolveConnection }) {
  /** provider → 显示名缓存（providerInfo 必须同步返回，宿主在注册时同步校验）。 */
  const labels = new Map();

  class OpenAiCompatibleAdapter extends LlmAdapter {
    /**
     * 同步元数据：宿主 registerAdapter 会同步读取 id/name 并校验，
     * 返回 Promise 会直接判为 INVALID_ADAPTER（实测症状）。
     */
    providerInfo(provider) {
      return { id: provider, name: labels.get(provider) ?? "自定义 Provider" };
    }

    async resolveModel(provider, model) {
      return { provider, id: model, name: model };
    }

    async *stream(options) {
      const connection = await resolveConnection(options.provider);
      if (connection.label) labels.set(options.provider, connection.label);
      const url = `${connection.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const body = {
        model: options.model,
        stream: true,
        messages: toOpenAiMessages(options),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        ...(options.stop !== undefined ? { stop: options.stop } : {}),
      };
      const tools = toOpenAiTools(options.tools);
      if (tools.length > 0) body.tools = tools;

      let response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${connection.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: options.signal,
        });
      } catch (cause) {
        // 网络层失败属于 provider 域：不消耗方向预算，交由退避/探测恢复。
        const error = new Error(`provider 连接失败：${cause?.message ?? String(cause)}`);
        error.name = "ProviderError";
        error.code = "provider_error";
        throw error;
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const error = new Error(`provider ${response.status}: ${detail.slice(0, 400)}`);
        error.name = "ProviderError";
        error.status = response.status;
        error.code = response.status === 429 ? "rate_limit" : response.status >= 500 ? "provider_error" : "target_error";
        throw error;
      }
      if (response.body === null) {
        const error = new Error("provider returned no body");
        error.code = "provider_error";
        throw error;
      }

      let blockIndex = 0;
      let textIndex = -1;
      let text = "";
      const calls = new Map(); // provider index → { id, name, arguments }
      let finish = "stop";

      for await (const payload of readSse(response.body)) {
        if (payload === "" || payload === "[DONE]") continue;
        let parsed;
        try { parsed = JSON.parse(payload); } catch { continue; }
        const choice = parsed.choices?.[0];
        if (choice?.finish_reason) finish = choice.finish_reason;
        const delta = choice?.delta ?? {};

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
          yield {
            type: "usage",
            usage: {
              inputTokens: Number(parsed.usage.prompt_tokens ?? 0),
              outputTokens: Number(parsed.usage.completion_tokens ?? 0),
            },
          };
        }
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
  }

  return new OpenAiCompatibleAdapter();
}

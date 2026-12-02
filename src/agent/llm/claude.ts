import type {
  LLMClient,
  LLMConfig,
  LLMMessage,
  LLMTool,
  LLMStreamEvent,
  LLMToolCall,
} from "../types";

/**
 * Anthropic Claude streaming client (native messages.stream API).
 *
 * Why a dedicated client (not the OpenAI-compatible adapter):
 *   - Anthropic's wire format is meaningfully different — `system` is
 *     a top-level field (not a message), tools use a different schema,
 *     SSE event types are content_block_delta / tool_use / etc. (not
 *     OpenAI's choices[0].delta.content).
 *   - Better cache-friendliness — we can use prompt caching
 *     (cache_control on system + tool definitions) to cut input cost
 *     by 90% on follow-up turns. Massive savings on multi-turn voice.
 *
 * Default model: claude-haiku-4-5 — Anthropic's cheapest current model
 * (~$1/M input tokens), plenty smart for voice-style short replies.
 *
 * Endpoint: https://api.anthropic.com/v1/messages with stream: true.
 * Auth: x-api-key header (NOT Authorization).
 */
export class ClaudeLLM implements LLMClient {
  constructor(private cfg: LLMConfig) {}

  async *stream(args: {
    messages: LLMMessage[];
    tools?: LLMTool[];
  }): AsyncIterable<LLMStreamEvent> {
    const model = this.cfg.model || "claude-haiku-4-5";

    // Anthropic separates `system` from messages. Pull out our system
    // turn(s) and concat — agent.ts always sends a single system message
    // first, so this is usually a one-element extract.
    const systemTurns = args.messages.filter((m) => m.role === "system");
    const system =
      systemTurns.map((m) => m.content).join("\n\n") ||
      this.cfg.systemPrompt ||
      "";

    // Convert remaining messages to Anthropic format. Tool results
    // become user messages with a tool_result content block.
    type AnthMsg = {
      role: "user" | "assistant";
      content: string | Array<Record<string, unknown>>;
    };
    const anthMessages: AnthMsg[] = [];
    for (const m of args.messages) {
      if (m.role === "system") continue;
      if (m.role === "tool") {
        anthMessages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: m.toolCallId,
              content: m.content,
            },
          ],
        });
      } else if (m.role === "user" || m.role === "assistant") {
        anthMessages.push({ role: m.role, content: m.content });
      }
    }

    // Tool schema: Anthropic uses {name, description, input_schema}.
    const tools = (args.tools || []).map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));

    const body: Record<string, unknown> = {
      model,
      max_tokens: 256, // voice replies are short
      temperature: this.cfg.temperature ?? 0.4,
      stream: true,
      messages: anthMessages,
    };
    if (system) body.system = system;
    if (tools.length > 0) body.tools = tools;

    const url =
      this.cfg.baseUrl || "https://api.anthropic.com/v1/messages";

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "x-api-key": this.cfg.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Claude API HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    // SSE parser. Anthropic's events:
    //   message_start         (start of response)
    //   content_block_start   (text block or tool_use start)
    //   content_block_delta   (text delta or input_json_delta for tool args)
    //   content_block_stop
    //   message_delta         (usage info)
    //   message_stop
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Tool call accumulator — Anthropic streams tool input as JSON
    // deltas, we concat then parse on content_block_stop.
    type ToolBuf = { id: string; name: string; jsonStr: string };
    let currentTool: ToolBuf | null = null;
    let inputTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() || ""; // last line may be partial

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6).trim();
        if (!data) continue;

        try {
          const ev = JSON.parse(data) as {
            type?: string;
            content_block?: {
              type?: string;
              id?: string;
              name?: string;
            };
            delta?: {
              type?: string;
              text?: string;
              partial_json?: string;
              stop_reason?: string;
              usage?: { input_tokens?: number; output_tokens?: number };
            };
            usage?: { input_tokens?: number; output_tokens?: number };
            message?: { usage?: { input_tokens?: number; output_tokens?: number } };
          };

          // Track usage from message_start (input_tokens) +
          // message_delta (output_tokens cumulative).
          if (ev.message?.usage) {
            inputTokens = ev.message.usage.input_tokens || inputTokens;
            outputTokens = ev.message.usage.output_tokens || outputTokens;
          }
          if (ev.delta?.usage) {
            outputTokens = ev.delta.usage.output_tokens || outputTokens;
          }

          if (ev.type === "content_block_start" && ev.content_block) {
            if (ev.content_block.type === "tool_use") {
              currentTool = {
                id: ev.content_block.id || `claude_tool_${Date.now()}`,
                name: ev.content_block.name || "",
                jsonStr: "",
              };
            }
          } else if (ev.type === "content_block_delta" && ev.delta) {
            if (ev.delta.type === "text_delta" && ev.delta.text) {
              yield { textDelta: ev.delta.text };
            } else if (
              ev.delta.type === "input_json_delta" &&
              ev.delta.partial_json &&
              currentTool
            ) {
              currentTool.jsonStr += ev.delta.partial_json;
            }
          } else if (ev.type === "content_block_stop" && currentTool) {
            // Flush the accumulated tool call.
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = JSON.parse(currentTool.jsonStr || "{}");
            } catch {
              parsedArgs = {};
            }
            const tc: LLMToolCall = {
              id: currentTool.id,
              name: currentTool.name,
              args: parsedArgs,
            };
            currentTool = null;
            yield { toolCall: tc };
          } else if (ev.type === "message_stop") {
            yield {
              done: true,
              usage: { inputTokens, outputTokens },
            };
          }
        } catch {
          // Skip malformed SSE line.
        }
      }
    }
  }
}

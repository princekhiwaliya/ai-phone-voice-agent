import type {
  LLMClient,
  LLMConfig,
  LLMMessage,
  LLMTool,
  LLMStreamEvent,
  LLMToolCall,
} from "../types";

/**
 * Groq streaming LLM client (OpenAI-compatible API surface).
 *
 * Why Groq for the free-tier stack:
 *   - Free tier with generous rate limits
 *   - Inference latency 500+ tokens/sec — interrupts the user almost
 *     never feel laggy on voice calls
 *   - Llama 3.3 70B model — strong reasoning, multilingual
 *
 * Endpoint: https://api.groq.com/openai/v1/chat/completions
 */
export class GroqLLM implements LLMClient {
  constructor(private cfg: LLMConfig) {}

  async *stream(args: {
    messages: LLMMessage[];
    tools?: LLMTool[];
  }): AsyncIterable<LLMStreamEvent> {
    const model = this.cfg.model || "llama-3.3-70b-versatile";

    // Build OpenAI-compatible message array. Inject systemPrompt at top
    // if no system message in args.
    const hasSystem = args.messages.some((m) => m.role === "system");
    const messages = [
      ...(hasSystem || !this.cfg.systemPrompt
        ? []
        : [{ role: "system" as const, content: this.cfg.systemPrompt }]),
      ...args.messages.map((m) => {
        const out: Record<string, unknown> = {
          role: m.role,
          content: m.content,
        };
        if (m.toolCallId) out.tool_call_id = m.toolCallId;
        if (m.toolName) out.name = m.toolName;
        // Round-trip tool_calls on assistant turns so the API can pair
        // a subsequent role:"tool" message with its triggering call.
        // Without this OpenAI returns: "messages with role 'tool' must
        // be a response to a preceding message with 'tool_calls'".
        if (m.toolCalls?.length) {
          out.tool_calls = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.args ?? {}),
            },
          }));
          // OpenAI requires content to be string|null on assistant
          // turns with tool_calls; empty string is acceptable but null
          // is more standard.
          if (!m.content) out.content = null;
        }
        return out;
      }),
    ];

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: this.cfg.temperature ?? 0.4,
      stream: true,
      max_tokens: 256,
    };
    if (args.tools?.length) {
      body.tools = args.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const url =
      this.cfg.baseUrl || "https://api.groq.com/openai/v1/chat/completions";
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Groq stream failed: ${res.status} ${txt.slice(0, 300)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let leftover = "";
    // Tool calls stream as deltas (OpenAI pattern) — accumulate per-id.
    const toolBuffers = new Map<string, { name: string; args: string }>();
    let inputTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = leftover + decoder.decode(value, { stream: true });
      const events = text.split("\n\n");
      leftover = events.pop() || "";
      for (const ev of events) {
        if (!ev.startsWith("data: ")) continue;
        const payload = ev.slice(6).trim();
        if (payload === "[DONE]") continue;
        try {
          const json = JSON.parse(payload);
          const delta = json?.choices?.[0]?.delta;
          if (delta?.content) {
            yield { textDelta: delta.content };
          }
          for (const tc of delta?.tool_calls || []) {
            const id = tc.id || `groq_${tc.index}`;
            const buf = toolBuffers.get(id) || { name: "", args: "" };
            if (tc.function?.name) buf.name = tc.function.name;
            if (tc.function?.arguments) buf.args += tc.function.arguments;
            toolBuffers.set(id, buf);
          }
          // OpenAI emits a separate event with finish_reason="tool_calls"
          // when the tool call is complete. Flush at that point.
          if (json?.choices?.[0]?.finish_reason === "tool_calls") {
            for (const [id, buf] of Array.from(toolBuffers.entries())) {
              let parsed: Record<string, unknown> = {};
              try {
                parsed = JSON.parse(buf.args || "{}");
              } catch {
                parsed = {};
              }
              const tc: LLMToolCall = { id, name: buf.name, args: parsed };
              yield { toolCall: tc };
            }
            toolBuffers.clear();
          }
          if (json?.usage) {
            inputTokens = json.usage.prompt_tokens || inputTokens;
            outputTokens = json.usage.completion_tokens || outputTokens;
          }
        } catch {
          // skip malformed
        }
      }
    }
    yield { done: true, usage: { inputTokens, outputTokens } };
  }
}

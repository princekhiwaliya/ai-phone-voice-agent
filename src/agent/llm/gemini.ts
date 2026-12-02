import type {
  LLMClient,
  LLMConfig,
  LLMMessage,
  LLMTool,
  LLMStreamEvent,
  LLMToolCall,
} from "../types";

/**
 * Google Gemini streaming client. Uses the `generateContent` REST API
 * with `?alt=sse` to get server-sent-events streaming chunks.
 *
 * Why Gemini Flash 2.0 for the default free-tier stack:
 *   - 1M tokens/day free tier (production-grade for 50-100 calls/day)
 *   - First-token latency ~300-500ms (good for voice)
 *   - Excellent Hindi/Hinglish understanding out of the box
 *   - Native tool/function calling
 *   - 1M token context window — KB injection no problem
 *
 * Auth: Google API key (from console.cloud.google.com/apis/credentials).
 */
export class GeminiLLM implements LLMClient {
  constructor(private cfg: LLMConfig) {}

  async *stream(args: {
    messages: LLMMessage[];
    tools?: LLMTool[];
  }): AsyncIterable<LLMStreamEvent> {
    const model = this.cfg.model || "gemini-2.0-flash-exp";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${this.cfg.apiKey}`;

    // Convert our LLMMessage format → Gemini's `contents` shape.
    // System prompt becomes a `system_instruction` (Gemini-specific field
    // that gets baked into every call without burning context tokens).
    const systemPrompt =
      args.messages.find((m) => m.role === "system")?.content ||
      this.cfg.systemPrompt;
    const contents = args.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: this.cfg.temperature ?? 0.4,
        // Cap output to keep responses short for voice — long replies
        // get awkward when spoken aloud.
        maxOutputTokens: 256,
      },
    };
    if (systemPrompt) {
      body.system_instruction = { parts: [{ text: systemPrompt }] };
    }
    if (args.tools && args.tools.length) {
      body.tools = [
        {
          functionDeclarations: args.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Gemini stream failed: ${res.status} ${txt.slice(0, 300)}`);
    }

    // Parse server-sent-events. Gemini sends `data: {...}\n\n` chunks.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let leftover = "";
    let inputTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Normalise CRLF first. The endpoint separates SSE events with
      // \r\n\r\n, so splitting on "\n\n" alone matched nothing: every
      // event accumulated in `leftover` and the generator completed
      // without yielding a single token — no text, no tool call, and no
      // error either, which made it look like the model had replied
      // with an empty string.
      const text = (leftover + decoder.decode(value, { stream: true })).replace(
        /\r\n/g,
        "\n",
      );
      const events = text.split("\n\n");
      leftover = events.pop() || "";
      for (const rawEv of events) {
        const ev = rawEv.trim();
        if (!ev.startsWith("data:")) continue;
        const payload = ev.slice(ev.indexOf(":") + 1).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const json = JSON.parse(payload);
          const cand = json?.candidates?.[0];
          if (!cand) continue;
          for (const part of cand?.content?.parts || []) {
            if (typeof part.text === "string" && part.text.length) {
              yield { textDelta: part.text };
            }
            if (part.functionCall) {
              const tc: LLMToolCall = {
                id: `gemini_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                name: part.functionCall.name,
                args: part.functionCall.args || {},
              };
              yield { toolCall: tc };
            }
          }
          if (json?.usageMetadata) {
            inputTokens = json.usageMetadata.promptTokenCount || inputTokens;
            outputTokens =
              json.usageMetadata.candidatesTokenCount || outputTokens;
          }
        } catch {
          // Skip malformed event line
        }
      }
    }
    yield { done: true, usage: { inputTokens, outputTokens } };
  }
}

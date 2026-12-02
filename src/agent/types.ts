/**
 * Shared types for the calling pipeline. Provider-agnostic so swapping
 * Deepgram for Sarvam (or Gemini for Groq) doesn't ripple through the
 * orchestrator — only the factory in `src/lib/calling/{stt,llm,tts}/index.ts`
 * needs to know about each concrete vendor.
 */

// ─── STT ───
export interface STTConfig {
  apiKey: string;
  model?: string;
  language?: string; // BCP-47 (e.g. "hi", "en-IN")
}

export interface STTChunk {
  text: string;
  /** True when the engine is confident the user finished speaking. */
  isFinal: boolean;
  /** UTC ms timestamp when this chunk was emitted. */
  ts: number;
  /** BCP-47 language code detected by the STT (e.g. "hi-IN", "en-IN",
   *  "ta-IN"). Set by providers that support auto-detection (Sarvam,
   *  Deepgram). Used to match the AI's reply language to the caller's
   *  speaking language without manual config. */
  language?: string;
}

export interface STTClient {
  /** Push a 20ms PCM audio frame (16-bit, 16kHz mono). */
  pushAudio(pcm: Buffer): void;
  /** Stream of recognized chunks. Re-emits partials until final. */
  onChunk(cb: (chunk: STTChunk) => void): void;
  /** Tell the provider we won't send more audio + flush in-flight. */
  end(): Promise<void>;
}

// ─── LLM ───
export interface LLMConfig {
  apiKey: string;
  model: string;
  temperature?: number;
  systemPrompt?: string;
  /** Override the provider's default endpoint. Lets the OpenAI-compatible
   *  GroqLLM serve openai/openrouter/xai/deepseek/perplexity by just
   *  swapping URLs at construction time. */
  baseUrl?: string;
}

export interface LLMTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface LLMMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** For tool RESULT messages (role === "tool") — refers to the
   *  assistant turn's tool_calls[i].id that this is a response to. */
  toolCallId?: string;
  toolName?: string;
  /** For ASSISTANT turns that decided to call tools. OpenAI/Groq
   *  protocol requires the assistant message preceding a `tool` message
   *  to carry tool_calls so the API can match the response to the
   *  invocation. Without this the API rejects the request. */
  toolCalls?: LLMToolCall[];
}

export interface LLMToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LLMStreamEvent {
  /** Streaming text chunk — concat to build the assistant reply. */
  textDelta?: string;
  /** Full tool call when the model decides to invoke one. */
  toolCall?: LLMToolCall;
  /** Set on the last event of a stream. */
  done?: boolean;
  /** Token usage tally (sometimes only available on `done`). */
  usage?: { inputTokens: number; outputTokens: number };
}

export interface LLMClient {
  /** Stream a completion. Yields text deltas + any tool calls. */
  stream(args: {
    messages: LLMMessage[];
    tools?: LLMTool[];
  }): AsyncIterable<LLMStreamEvent>;
}

// ─── TTS ───
export interface TTSConfig {
  apiKey: string;
  voiceId?: string;
  language?: string;
}

export interface TTSClient {
  /** Stream synthesized PCM frames (16-bit, 16kHz mono). */
  synthesize(text: string): AsyncIterable<Buffer>;
}

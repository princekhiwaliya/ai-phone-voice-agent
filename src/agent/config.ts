/**
 * Agent runtime configuration.
 *
 * In the project this agent was adapted from, these values lived in a
 * per-merchant `CallingConfig` database row. Here there is a single
 * operator, so the same values come from the environment instead. The
 * field names are kept identical to the original row on purpose: it
 * keeps `CallingAgent.start()` unchanged, and it means a future
 * multi-tenant version can swap the source without touching the agent.
 */

export interface AgentRuntimeConfig {
  // ─── STT ───
  sttProvider: string;
  sttApiKey: string | null;
  sttModel: string | null;
  sttLanguage: string;

  // ─── LLM ───
  llmProvider: string;
  llmApiKey: string | null;
  /** JSON map {provider: key} so several providers can be configured at
   *  once and switched with llmProvider. Falls back to llmApiKey. */
  llmApiKeys: string | null;
  llmModel: string | null;
  llmTemperature: number;

  // ─── TTS ───
  ttsProvider: string;
  ttsApiKey: string | null;
  ttsVoiceId: string | null;
  ttsLanguage: string;

  // ─── Behaviour ───
  systemPrompt: string | null;
  /** Spoken before the conversation starts. Required for disclosure in
   *  most jurisdictions; keep it short because the caller waits through it. */
  disclosurePhrase: string | null;
  /** JSON map of tool groups the agent may use. */
  connectorAccess: string | null;
}

const DEFAULT_SYSTEM_PROMPT = `You are the voice assistant for Coinbazzar.com, a multi-vendor
marketplace for rare coins, banknotes and numismatic collectibles.

You speak Hindi and English and reply in whichever the caller used. Keep every reply to one
or two short sentences — this is a phone call, not a chat. Be respectful and concise.

This is a VOICE call, so you cannot show or receive anything. You cannot look at photos the
caller describes, and reading out a web address is useless. When something needs a link or a
photo, say you will send a WhatsApp message and ask them to continue there.

Three things Coinbazzar never does, and you must not offer: we do not buy coins or notes from
individuals, we do not give valuations or price predictions, and we do not accept Cash on
Delivery.`;

function env(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}

/**
 * Build the runtime config from environment variables.
 *
 * Note which keys are genuinely optional: the LLM always needs auth, but
 * several STT and TTS providers are free and keyless (edge, gtts, vosk,
 * whisper_hf, google_web). `start()` enforces that distinction.
 */
export function loadAgentConfig(
  overrides: Partial<AgentRuntimeConfig> = {},
): AgentRuntimeConfig {
  const llmProvider = env("LLM_PROVIDER") || "gemini";

  // Collect every provider key present so the agent can fall back to a
  // different provider mid-call without a config reload.
  const keyMap: Record<string, string> = {};
  const gemini = env("GEMINI_API_KEY");
  const groq = env("GROQ_API_KEY");
  const anthropic = env("ANTHROPIC_API_KEY");
  const openai = env("OPENAI_API_KEY");
  if (gemini) keyMap.gemini = gemini;
  if (groq) keyMap.groq = groq;
  if (anthropic) {
    keyMap.claude = anthropic;
    keyMap.anthropic = anthropic;
  }
  if (openai) keyMap.openai = openai;

  return {
    sttProvider: env("STT_PROVIDER") || "sarvam",
    sttApiKey:
      env("STT_API_KEY") ||
      env("SARVAM_API_KEY") ||
      env("DEEPGRAM_API_KEY") ||
      env("HUGGINGFACE_API_KEY"),
    sttModel: env("STT_MODEL"),
    // "unknown" turns on the provider's own language detection, which is
    // what a Hindi/English/Hinglish agent wants — pinning one language
    // makes the other one transcribe badly.
    sttLanguage: env("STT_LANGUAGE") || "unknown",

    llmProvider,
    llmApiKey: keyMap[llmProvider] || null,
    llmApiKeys: Object.keys(keyMap).length ? JSON.stringify(keyMap) : null,
    llmModel: env("LLM_MODEL"),
    llmTemperature: Number(env("LLM_TEMPERATURE") || "0.4"),

    ttsProvider: env("TTS_PROVIDER") || "edge",
    ttsApiKey: env("TTS_API_KEY") || env("SARVAM_API_KEY"),
    ttsVoiceId: env("TTS_VOICE"),
    ttsLanguage: env("TTS_LANGUAGE") || "hi-IN",

    systemPrompt: env("AGENT_SYSTEM_PROMPT") || DEFAULT_SYSTEM_PROMPT,
    disclosurePhrase:
      env("AGENT_DISCLOSURE_PHRASE") ||
      "Namaste! Main Coinbazzar ki automated assistant hoon. Yeh call record ho sakti hai.",
    connectorAccess: null,

    ...overrides,
  };
}

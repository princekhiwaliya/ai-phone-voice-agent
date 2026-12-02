import type { TTSClient, TTSConfig } from "../types";

/**
 * ElevenLabs TTS — premium voice quality, lowest latency, native
 * multilingual (Hindi + 28 other languages via Turbo v2.5).
 *
 * Why ElevenLabs for premium voice AI:
 *   - Smoothest TTS available — virtually zero "robotic" micropauses
 *     (Sarvam Bulbul has ~1.8/sec, ElevenLabs has ~0.3/sec, mostly at
 *     genuine sentence boundaries).
 *   - Multilingual v2.5 model handles Hindi/Tamil/Telugu/Bengali/etc
 *     natively — no separate voice per language needed.
 *   - HTTP streaming (chunks delivered as generated) — caller hears
 *     first phoneme ~150-300ms after request fires, vs 1-2s for
 *     non-streaming providers.
 *   - 24kHz native PCM output — matches our pipeline exactly.
 *
 * Pricing: Starter $5/mo (~30k chars), Creator $11/mo (~100k chars),
 * Pro $99/mo (~500k chars). For ₹2/min effective cost on Indian
 * voice calling.
 *
 * Endpoint: /v1/text-to-speech/{voice_id}/stream?output_format=pcm_24000
 * Auth: xi-api-key header
 *
 * Voices (default library — 22 voices, all multilingual capable):
 *   - Sarah   (EXAVITQu4vr4xnSDxMaL) female, mature, reassuring [DEFAULT]
 *   - Bella   (hpp4J3VqNfWAUOO0d1Us) female, professional, warm
 *   - Matilda (XrExE9yKIg1WjnnlVkGX) female, knowledgeable
 *   - Lily    (pFZP5JQG7iQjIQuC4Bku) female, British, velvety
 *   - George  (JBFqnCBsd6RMkjVDRZzb) male, British, warm storyteller
 *   - Brian   (nPczCjzI2devNBz1zQrb) male, deep, comforting
 *   - Adam    (pNInz6obpgDQGcFmaJgB) male, dominant, firm
 *
 * For Indian-accent voices, customers can browse ElevenLabs voice
 * library at elevenlabs.io/voice-library and add to their account.
 */

/** Default voice if cfg.voiceId not set or invalid: Sarah (mature,
 *  reassuring American female). Multilingual v2.5 makes her speak
 *  Hindi naturally despite the American accent label. */
const DEFAULT_VOICE_ID = "EXAVITQu4vr4xnSDxMaL";

export class ElevenLabsTTS implements TTSClient {
  constructor(private cfg: TTSConfig) {
    if (!cfg.apiKey) {
      throw new Error(
        "ElevenLabsTTS: apiKey required. Sign up at elevenlabs.io, " +
          "subscribe to Starter+ plan, then paste sk_... key in Settings.",
      );
    }
    // Fire-and-forget pre-warm: open a HEAD/voices request to establish
    // the TLS handshake + DNS resolution + HTTP/2 connection BEFORE the
    // first synthesize() runs. Saves ~80-150ms on the first turn —
    // observable as the AI's disclosure phrase landing sooner. Cost: a
    // single HEAD request per call (no usage charge from ElevenLabs).
    void this.prewarm();
  }

  /** Open a tiny request to elevenlabs.io to warm up the connection
   *  pool. Node's fetch reuses the underlying TCP/TLS socket within
   *  the connection-keepalive window, so subsequent synthesize() calls
   *  skip the handshake. */
  private async prewarm(): Promise<void> {
    try {
      await fetch("https://api.elevenlabs.io/v1/voices", {
        method: "HEAD",
        headers: { "xi-api-key": this.cfg.apiKey },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort — if pre-warm fails, the actual synthesize will
      // still work (just with the full handshake cost on first use).
    }
  }

  async *synthesize(text: string): AsyncIterable<Buffer> {
    const trimmed = text.trim();
    if (!trimmed) return;

    const voiceId = resolveVoiceId(this.cfg.voiceId);

    // Streaming endpoint with PCM 24kHz output — direct match for our
    // bridge pipeline (no resampling needed, no WAV header to strip).
    // optimize_streaming_latency=3 = max optimization for real-time
    // voice (slightly less tts quality but much lower TTFB).
    const url =
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream` +
      `?output_format=pcm_24000&optimize_streaming_latency=3`;

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": this.cfg.apiKey,
        "Content-Type": "application/json",
        Accept: "audio/pcm",
      },
      body: JSON.stringify({
        text: trimmed,
        // eleven_turbo_v2_5: lowest-latency multilingual model.
        // Supports 32 languages including Hindi, Tamil, Telugu, etc.
        // First-byte latency ~250ms typical (vs 700ms for Multilingual v2).
        model_id: "eleven_turbo_v2_5",
        // Language code hint — speeds up generation by skipping
        // language detection. "hi" = Hindi.
        language_code: normalizeLangCode(this.cfg.language),
        voice_settings: {
          // Stability 0.5 = balanced. Higher = more consistent but
          // monotone; lower = more variation but can wobble.
          stability: 0.5,
          // Similarity 0.75 = stay close to voice character. Lower
          // values let the model deviate more for expressiveness.
          similarity_boost: 0.75,
          // Style 0.3 = mild prosodic emphasis (commas, questions).
          // 0 = flat read, 1.0 = dramatic. 0.3 sounds professional.
          style: 0.3,
          // Speaker boost: enhance perceived intelligibility on
          // telephony bandwidth. Recommended for phone-call use.
          use_speaker_boost: true,
        },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `ElevenLabs TTS HTTP ${res.status}: ${errText.slice(0, 300)}`,
      );
    }

    // Stream chunks as they arrive — caller hears words flowing while
    // ElevenLabs is still generating later parts of the sentence.
    // Massive perceived-latency improvement over batch synthesis.
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        yield Buffer.from(value);
      }
    }
  }
}

/** Map config voice ID to a real ElevenLabs voice. Accepts:
 *   - Direct 20-char voice IDs (used as-is)
 *   - Short-name aliases (Sarah, Bella, etc.)
 *   - Sarvam/Google/OpenAI legacy voice names → mapped to closest
 *     ElevenLabs equivalent so saved configs don't break.
 */
function resolveVoiceId(voiceId: string | undefined): string {
  if (!voiceId) return DEFAULT_VOICE_ID;
  // ElevenLabs voice IDs are exactly 20 base64-style chars
  if (/^[A-Za-z0-9]{20}$/.test(voiceId)) return voiceId;
  const lower = voiceId.toLowerCase();
  // Short-name lookup
  const aliases: Record<string, string> = {
    sarah: "EXAVITQu4vr4xnSDxMaL",
    bella: "hpp4J3VqNfWAUOO0d1Us",
    matilda: "XrExE9yKIg1WjnnlVkGX",
    lily: "pFZP5JQG7iQjIQuC4Bku",
    laura: "FGY2WhTYpPnrIDTdsKH5",
    alice: "Xb7hH8MSUJpSbSDYk0k2",
    jessica: "cgSgspJ2msm6clMCkdW9",
    george: "JBFqnCBsd6RMkjVDRZzb",
    brian: "nPczCjzI2devNBz1zQrb",
    adam: "pNInz6obpgDQGcFmaJgB",
    daniel: "onwK4e9ZLuTAKqWW03F9",
    eric: "cjVigY5qzO86Huf0OWal",
    chris: "iP95p4xoKVk53GoZ742B",
    rachel: "21m00Tcm4TlvDq8ikWAM", // legacy Rachel
  };
  if (aliases[lower]) return aliases[lower];
  // Sarvam female voices → Sarah/Bella
  if (
    [
      "anushka",
      "manisha",
      "vidya",
      "arya",
      "ritu",
      "priya",
      "neha",
      "pooja",
      "diya",
      "meera",
    ].includes(lower)
  ) {
    return "EXAVITQu4vr4xnSDxMaL"; // Sarah
  }
  // Sarvam male voices → Brian
  if (
    [
      "abhilash",
      "karun",
      "hitesh",
      "aditya",
      "rahul",
      "rohan",
      "amit",
      "arjun",
    ].includes(lower)
  ) {
    return "nPczCjzI2devNBz1zQrb"; // Brian
  }
  // Google/OpenAI fallbacks
  if (
    lower.includes("neural2-a") ||
    lower.includes("wavenet-a") ||
    lower === "shimmer" ||
    lower === "alloy" ||
    lower === "nova"
  ) {
    return "EXAVITQu4vr4xnSDxMaL";
  }
  if (
    lower.includes("neural2-b") ||
    lower === "onyx" ||
    lower === "echo" ||
    lower === "ash"
  ) {
    return "nPczCjzI2devNBz1zQrb";
  }
  return DEFAULT_VOICE_ID;
}

/** Convert BCP-47-ish language codes to ElevenLabs' 2-char codes.
 *  Multilingual v2.5 supports: en/hi/ta/te/bn/mr/gu/kn/ml/pa + 22 more. */
function normalizeLangCode(language: string | undefined): string {
  if (!language) return "hi";
  const l = language.toLowerCase();
  if (l.startsWith("hi")) return "hi";
  if (l.startsWith("en")) return "en";
  if (l.startsWith("ta")) return "ta";
  if (l.startsWith("te")) return "te";
  if (l.startsWith("bn")) return "bn";
  if (l.startsWith("mr")) return "mr";
  if (l.startsWith("gu")) return "gu";
  if (l.startsWith("kn")) return "kn";
  if (l.startsWith("ml")) return "ml";
  if (l.startsWith("pa")) return "pa";
  return "hi";
}

/** Curated voice list for Settings UI dropdown. */
export const ELEVENLABS_VOICES = [
  { id: "EXAVITQu4vr4xnSDxMaL", label: "Sarah · Female (mature, reassuring) — DEFAULT" },
  { id: "hpp4J3VqNfWAUOO0d1Us", label: "Bella · Female (professional, warm)" },
  { id: "XrExE9yKIg1WjnnlVkGX", label: "Matilda · Female (knowledgeable)" },
  { id: "FGY2WhTYpPnrIDTdsKH5", label: "Laura · Female (enthusiast)" },
  { id: "pFZP5JQG7iQjIQuC4Bku", label: "Lily · Female (British, velvety)" },
  { id: "Xb7hH8MSUJpSbSDYk0k2", label: "Alice · Female (British, clear)" },
  { id: "cgSgspJ2msm6clMCkdW9", label: "Jessica · Female (playful, bright)" },
  { id: "JBFqnCBsd6RMkjVDRZzb", label: "George · Male (British, warm)" },
  { id: "nPczCjzI2devNBz1zQrb", label: "Brian · Male (deep, comforting)" },
  { id: "pNInz6obpgDQGcFmaJgB", label: "Adam · Male (dominant, firm)" },
  { id: "onwK4e9ZLuTAKqWW03F9", label: "Daniel · Male (British, broadcaster)" },
  { id: "cjVigY5qzO86Huf0OWal", label: "Eric · Male (smooth, trustworthy)" },
];

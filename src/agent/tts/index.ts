import type { TTSClient, TTSConfig } from "../types";
import { GoogleTTS } from "./google";
import { ElevenLabsTTS } from "./elevenlabs";
import { EdgeTTS } from "./edge";
import { GTTS } from "./gtts";
import { OpenAITTS } from "./openai";
import { SarvamTTS } from "./sarvam";

/**
 * TTS factory.
 *
 * Free options (no API key required):
 *   - edge_tts: Microsoft Edge neural voices, 70+ languages, best Hindi
 *               quality. THIS IS THE DEFAULT.
 *   - gtts:     Google Translate TTS, mechanical but reliable fallback.
 *
 * Paid / hosted-with-key options:
 *   - google:      Google Cloud TTS Neural2 (1M chars/mo free with key)
 *   - elevenlabs:  Premium voice cloning + lowest latency
 *
 * Adding a new provider:
 *   1. Implement TTSClient in ./<provider>.ts
 *   2. Add a case in the switch below
 *   3. Add the option to TTS_PROVIDERS in calling-setup-tab.tsx
 */
export function createTTS(provider: string, cfg: TTSConfig): TTSClient {
  switch (provider) {
    // ── Free, no key ──
    case "edge_tts":
    case "edge":
      return new EdgeTTS(cfg);
    case "gtts":
    case "gtts_free":
      return new GTTS(cfg);
    // ── Paid / hosted (need API key) ──
    case "openai":
    case "openai_tts":
      return new OpenAITTS(cfg);
    case "google":
      return new GoogleTTS(cfg);
    case "sarvam":
    case "sarvam_bulbul":
      return new SarvamTTS(cfg);
    case "elevenlabs":
      return new ElevenLabsTTS(cfg);
    default:
      throw new Error(
        `TTS provider "${provider}" not yet implemented. Free options: ` +
          `"edge_tts" (recommended, best Hindi) or "gtts" (fallback). ` +
          `Paid: "google" / "elevenlabs".`,
      );
  }
}

export type { TTSClient, TTSConfig } from "../types";
export { EDGE_TTS_VOICES } from "./edge";

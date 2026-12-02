import type { STTClient, STTConfig } from "../types";
import { DeepgramSTT } from "./deepgram";
import { SarvamSTT } from "./sarvam";
import { WhisperHFSTT } from "./whisper-hf";
import { WhisperOpenAISTT } from "./whisper-openai";
import { VoskSTT } from "./vosk";
import { GoogleWebSTT } from "./google-web";

/**
 * STT provider factory.
 *
 * Free options (no API key required):
 *   - whisper_hf:  HuggingFace Inference Whisper-large-v3 — BEST Hindi
 *                  accuracy, no local model storage. THIS IS THE DEFAULT.
 *   - vosk:        Fully offline, runs on worker CPU after model
 *                  download. True streaming (low latency).
 *   - google_web:  Google's free demo speech endpoint — quick prototyping.
 *
 * Paid options (production-ready, low latency):
 *   - deepgram:    Best streaming STT, $200 free credit
 *   - sarvam:      Best Hindi/Indic STT, free tier
 *
 * Adding a new provider:
 *   1. Implement STTClient in ./<provider>.ts
 *   2. Add a case in the switch below
 *   3. Add the option to STT_PROVIDERS in calling-setup-tab.tsx
 */
export function createSTT(provider: string, cfg: STTConfig): STTClient {
  switch (provider) {
    // ── Free, no API key ──
    case "whisper_hf":
    case "huggingface_whisper":
      return new WhisperHFSTT(cfg);
    case "vosk":
      return new VoskSTT(cfg);
    case "google_web":
    case "speech_recognition":
      return new GoogleWebSTT(cfg);
    // ── Paid / hosted (need API key) ──
    case "whisper_openai":
    case "openai_whisper":
      return new WhisperOpenAISTT(cfg);
    case "deepgram":
      return new DeepgramSTT(cfg);
    case "sarvam":
      return new SarvamSTT(cfg);
    default:
      throw new Error(
        `STT provider "${provider}" not yet implemented. Free options: ` +
          `"whisper_hf" (recommended for Hindi), "vosk", "google_web". ` +
          `Paid: "deepgram" / "sarvam".`,
      );
  }
}

export type { STTClient, STTConfig, STTChunk } from "../types";

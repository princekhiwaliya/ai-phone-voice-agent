import type { TTSClient, TTSConfig } from "../types";

/**
 * OpenAI TTS — paid (~$0.015/1K chars ≈ ₹1 per 1000 chars) but reliable.
 * Used as a fallback when Microsoft Edge TTS isn't reachable (Microsoft
 * has been blocking many cloud-provider IPs from their unofficial
 * speech.platform.bing.com endpoint since 2024).
 *
 * Voice options:
 *   - alloy   (neutral)
 *   - echo    (male)
 *   - fable   (British male)
 *   - onyx    (deep male)  — closest to "Madhur" Hindi vibe
 *   - nova    (female, clear)
 *   - shimmer (female, expressive)  — closest to "Swara" Hindi vibe
 *
 * Hindi: model is multilingual — feed Hindi text, it reads Hindi
 * naturally. Quality is good but not as authentic as Microsoft's
 * native hi-IN voices. Acceptable for AI calling.
 *
 * Output: we request `wav` format with 16kHz to match our pipeline
 * (matches Linear16 PCM after stripping the WAV header).
 */
export class OpenAITTS implements TTSClient {
  constructor(private cfg: TTSConfig) {
    if (!cfg.apiKey) {
      throw new Error(
        "OpenAITTS: apiKey required. Add your OpenAI sk-proj-... key in Settings.",
      );
    }
  }

  async *synthesize(text: string): AsyncIterable<Buffer> {
    if (!text.trim()) return;

    // The voiceId field is overloaded for OpenAI: we accept either an
    // OpenAI voice name (alloy/echo/fable/onyx/nova/shimmer) OR a Hindi
    // voice name (hi-IN-MadhurNeural style) — the latter we map to the
    // closest OpenAI voice so users can keep their saved voice setting
    // and silently fall over to OpenAI when edge-tts is blocked.
    const voice = mapVoice(this.cfg.voiceId || "onyx");
    // tts-1 is the cost/latency optimized model. tts-1-hd is higher
    // quality but ~2x cost. Voice calls — keep tts-1 for low latency.
    const model = "tts-1";

    const res = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        voice,
        input: text,
        // pcm = raw 24kHz signed 16-bit LE mono. No header to strip,
        // and the response is genuinely streamable (chunks of audio
        // arrive while OpenAI is still generating). Massively cuts
        // perceived latency vs. wav (which buffers the full file).
        response_format: "pcm",
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `OpenAI TTS HTTP ${res.status}: ${errText.slice(0, 200)}`,
      );
    }
    if (!res.body) {
      throw new Error("OpenAI TTS returned no body");
    }

    // Stream chunks as they arrive — caller (the agent's speak loop)
    // forwards each yielded buffer directly to the WebRTC bridge, so
    // audio starts playing as soon as the first chunk lands (typically
    // ~300-400ms after request, vs. 1.5-2s for a buffered WAV).
    //
    // NOTE: this client now yields 24kHz PCM (not 16kHz). The agent
    // worker's wrtc bridge has been updated to accept 24kHz — wrtc's
    // C++ binding does its own high-quality internal resampling to
    // whatever the SDP negotiated (typically 48kHz Opus for WhatsApp
    // calls). This avoids our naïve drop-decimation which produced
    // muddy/aliased Hindi speech.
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

/** Naïve 24kHz → 16kHz downsample by 3:2 ratio. For each 3 input
 *  samples produce 2 output samples (drop one, average two). Quality
 *  loss minimal for voice; avoids a heavy FFT-based resampler. */
function downsample24To16(pcm24k: Buffer): Buffer {
  // Read 16-bit LE samples, output 2/3 as many.
  const inSamples = pcm24k.length / 2;
  const outSamples = Math.floor((inSamples * 2) / 3);
  const out = Buffer.alloc(outSamples * 2);
  for (let i = 0, j = 0; i + 3 <= inSamples && j + 2 <= outSamples; i += 3, j += 2) {
    // Output sample 1: average of input samples i and i+1
    const s1 = pcm24k.readInt16LE(i * 2);
    const s2 = pcm24k.readInt16LE((i + 1) * 2);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((s1 + s2) / 2))), j * 2);
    // Output sample 2: input sample i+2
    const s3 = pcm24k.readInt16LE((i + 2) * 2);
    out.writeInt16LE(s3, (j + 1) * 2);
  }
  return out;
}

/** Map common voice IDs to OpenAI's 6 voices. Lets users keep their
 *  saved hi-IN-MadhurNeural / hi-IN-SwaraNeural preferences when we
 *  silently fall over to OpenAI TTS. */
function mapVoice(voiceId: string): string {
  const lower = voiceId.toLowerCase();
  // Direct OpenAI voice names pass through
  if (["alloy", "echo", "fable", "onyx", "nova", "shimmer"].includes(lower)) {
    return lower;
  }
  // Hindi/Indian male → onyx (deep masculine)
  if (lower.includes("madhur") || lower.includes("prabhat") || lower.includes("guy")) {
    return "onyx";
  }
  // Hindi/Indian female → shimmer (expressive feminine)
  if (lower.includes("swara") || lower.includes("neerja") || lower.includes("aria") || lower.includes("jenny")) {
    return "shimmer";
  }
  // Generic fallback
  return "onyx";
}

/** Find data chunk in WAV header. */
function findPCMStart(wav: Buffer): number {
  for (let i = 12; i < Math.min(wav.length - 4, 256); i++) {
    if (
      wav[i] === 0x64 && // d
      wav[i + 1] === 0x61 && // a
      wav[i + 2] === 0x74 && // t
      wav[i + 3] === 0x61 // a
    ) {
      return i + 8; // skip "data" + 4-byte size
    }
  }
  return 44;
}

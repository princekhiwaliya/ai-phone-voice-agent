import type { TTSClient, TTSConfig } from "../types";

/**
 * Google Cloud Text-to-Speech client (Neural2 / WaveNet voices).
 *
 * Why Google for Hindi calling:
 *   - Native hi-IN Neural2 voices (A/B/C/D) — cleanest Hindi pronunciation
 *     of any major TTS provider. Numbers/digits read clearly.
 *   - 1M chars/month free tier (~16,000 minutes of speech).
 *   - LINEAR16 PCM output — direct match for our 24kHz pipeline (no
 *     resampling artefacts).
 *
 * Recommended voices (Hindi):
 *   - hi-IN-Neural2-A  female, neutral, clearest    ← DEFAULT
 *   - hi-IN-Neural2-B  male, warm
 *   - hi-IN-Neural2-C  male, deeper
 *   - hi-IN-Neural2-D  female, expressive
 *   (Wavenet-A..F also available — slightly less natural than Neural2.)
 *
 * Auth: REST API key (simpler than service-account JSON). Pass the
 * AIzaSy... key in TTSConfig.apiKey.
 *
 * Streaming model: Google's REST API doesn't expose true streaming TTS.
 * We synthesize one HTTP request per call to synthesize(), yielding the
 * full PCM as a single Buffer. The agent's speak loop already chunks
 * the LLM stream by sentence boundary and calls synthesize() per
 * sentence — so audio starts playing within ~300-500ms of the first
 * sentence ending (per-sentence latency, not whole-reply latency).
 */
export class GoogleTTS implements TTSClient {
  constructor(private cfg: TTSConfig) {
    if (!cfg.apiKey) {
      throw new Error(
        "GoogleTTS: apiKey required. Add your Google Cloud API key " +
          "(AIzaSy...) in Settings → Calling → TTS API key.",
      );
    }
  }

  async *synthesize(text: string): AsyncIterable<Buffer> {
    const trimmed = text.trim();
    if (!trimmed) return;

    const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${this.cfg.apiKey}`;
    const body = {
      input: { text: trimmed },
      voice: {
        languageCode: this.cfg.language || "hi-IN",
        // Neural2-A is the clearest Hindi female voice. Users can
        // override via cfg.voiceId — accept either short names
        // ("Neural2-A") or full BCP-style names ("hi-IN-Neural2-A").
        name: normalizeVoiceName(this.cfg.voiceId, this.cfg.language),
      },
      audioConfig: {
        audioEncoding: "LINEAR16",
        // 24kHz matches our canonical pipeline (the wrtc bridge expects
        // 24kHz PCM and resamples to whatever Opus negotiated for the
        // peer connection — typically 48kHz). 16kHz worked too but
        // forced an extra naïve resampling step that muddied numbers.
        sampleRateHertz: 24000,
        // Slightly SLOWER than default (1.0). Hindi number sequences
        // ("ek-do-teen-char-paanch") were running together at 1.05,
        // which the user reported as "numbers bilkul clear nahi the".
        // 0.92 gives noticeably clearer digit pronunciation without
        // sounding sluggish.
        speakingRate: 0.92,
        // Slight pitch shift down — the Neural2-A default pitch is
        // a touch high for telephony bandwidth (300-3400Hz) and clips.
        pitch: -1.0,
        // Volume gain unchanged (0 dB).
      },
    };

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Google TTS HTTP ${res.status}: ${errText.slice(0, 300)}`,
      );
    }
    const data = (await res.json()) as { audioContent?: string };
    if (!data.audioContent) {
      throw new Error("Google TTS returned no audioContent (empty response)");
    }
    // audioContent is base64-encoded LINEAR16 with a WAV header. Strip
    // the header so the bridge gets raw PCM frames it can hand to the
    // wrtc binding directly.
    const wav = Buffer.from(data.audioContent, "base64");
    const pcmStart = findPCMStart(wav);
    const pcm = wav.subarray(pcmStart);
    yield pcm;
  }
}

/** Locate the "data" sub-chunk in a WAV header. Standard headers are
 *  44 bytes but some variants have extra chunks (LIST, fmt extensions)
 *  before the data — scan for the 4-byte "data" marker to be safe. */
function findPCMStart(wav: Buffer): number {
  for (let i = 12; i < Math.min(wav.length - 4, 256); i++) {
    if (
      wav[i] === 0x64 && // d
      wav[i + 1] === 0x61 && // a
      wav[i + 2] === 0x74 && // t
      wav[i + 3] === 0x61 // a
    ) {
      return i + 8; // skip "data" marker + 4-byte size field
    }
  }
  return 44; // fallback — standard WAV header length
}

/** Normalize voice-name input. Accepts:
 *   - Short names: "Neural2-A" → "hi-IN-Neural2-A"
 *   - Full names:  "hi-IN-Neural2-A" → unchanged
 *   - Empty/undefined → default for the language
 */
function normalizeVoiceName(
  voiceId: string | undefined,
  language: string | undefined,
): string {
  const lang = language || "hi-IN";
  if (!voiceId) return `${lang}-Neural2-A`;
  // Already prefixed with a language code? Pass through.
  if (/^[a-z]{2}-[A-Z]{2}-/.test(voiceId)) return voiceId;
  // Short name like "Neural2-A" or "Wavenet-B" → prefix with language.
  return `${lang}-${voiceId}`;
}

/** Pre-defined Hindi voice list for Settings UI dropdowns. */
export const GOOGLE_HINDI_VOICES = [
  { id: "hi-IN-Neural2-A", label: "Neural2 A · Female (clearest)" },
  { id: "hi-IN-Neural2-B", label: "Neural2 B · Male (warm)" },
  { id: "hi-IN-Neural2-C", label: "Neural2 C · Male (deep)" },
  { id: "hi-IN-Neural2-D", label: "Neural2 D · Female (expressive)" },
  { id: "hi-IN-Wavenet-A", label: "Wavenet A · Female" },
  { id: "hi-IN-Wavenet-B", label: "Wavenet B · Male" },
  { id: "hi-IN-Wavenet-C", label: "Wavenet C · Male" },
  { id: "hi-IN-Wavenet-D", label: "Wavenet D · Female" },
  { id: "hi-IN-Wavenet-E", label: "Wavenet E · Female" },
  { id: "hi-IN-Wavenet-F", label: "Wavenet F · Female" },
];

import type { TTSClient, TTSConfig } from "../types";

/**
 * Microsoft Edge TTS — completely FREE, no signup, no API key.
 *
 * Ye Edge browser ke "Read Aloud" feature ka same backend use karta hai.
 * Microsoft ka unofficial WebSocket endpoint hai jo neural voices serve
 * karta hai — production-grade quality, 70+ languages including Hindi.
 *
 * Hindi voices available:
 *   - hi-IN-MadhurNeural (male, default)
 *   - hi-IN-SwaraNeural  (female)
 *
 * English voices:
 *   - en-US-AriaNeural   (female)
 *   - en-US-GuyNeural    (male)
 *   - en-IN-NeerjaNeural (Indian English female)
 *   - en-IN-PrabhatNeural (Indian English male)
 *
 * Implementation note: Microsoft Edge TTS uses a WebSocket protocol
 * with a custom auth token (Trusted Client Token). The `msedge-tts`
 * npm package handles all the auth + chunked response parsing for us.
 *
 * Output: 16kHz LINEAR16 PCM mono — direct match for our pipeline (no
 * resampling needed before WebRTC encoding).
 */
export class EdgeTTS implements TTSClient {
  constructor(private cfg: TTSConfig) {}

  async *synthesize(text: string): AsyncIterable<Buffer> {
    if (!text.trim()) return;

    // Lazy require — keeps the worker bootable even if msedge-tts isn't
    // installed (fallback chain in factory will pick another TTS). The
    // package is only required at the agent-worker host, not Next.js.
    type MsEdgeTTSModule = {
      MsEdgeTTS: new () => unknown;
      OUTPUT_FORMAT: Record<string, string>;
    };
    let mod: MsEdgeTTSModule;
    try {
      // Dynamic spec hides the import from TS module resolver so the
      // optional dep doesn't fail tsc in environments where it's absent.
      const spec = "msedge-tts";
      mod = (await import(spec)) as unknown as MsEdgeTTSModule;
    } catch (err) {
      throw new Error(
        `msedge-tts package not installed. Run \`npm install msedge-tts\` ` +
          `inside agent-worker/. Original: ${(err as Error).message}`,
      );
    }
    const MsEdgeTTS = mod.MsEdgeTTS as new () => {
      setMetadata: (voice: string, format: string) => Promise<void>;
      toStream: (
        text: string,
      ) => unknown;
    };
    const OUTPUT_FORMAT = mod.OUTPUT_FORMAT;

    const voice = this.cfg.voiceId || "hi-IN-MadhurNeural";
    const tts = new MsEdgeTTS();

    // ⚠️ BROKEN AS OF 2 Dec 2026 — measured against the live endpoint,
    // not assumed. Microsoft's Edge read-aloud service no longer returns
    // the raw PCM formats to this client: both raw-24khz-16bit-mono-pcm
    // and raw-16khz-16bit-mono-pcm close the stream with 0 bytes and
    // "no turn.end received", while audio-24khz-48kbitrate-mono-mp3
    // returns ~19KB for the same sentence. Reviving Edge here therefore
    // means decoding MP3 to PCM, which needs a decoder this project does
    // not carry yet. Until then prefer sarvam / google / elevenlabs,
    // which emit 24 kHz PCM directly.
    //
    // The rate below was 16 kHz, inherited from a project whose media
    // bridge ran at 16 kHz. This pipeline is 24 kHz, so even if raw PCM
    // did come back, playback would have run about 1.5x too fast.
    await tts.setMetadata(voice, OUTPUT_FORMAT.RAW_24KHZ_16BIT_MONO_PCM);

    // toStream returns a node Readable. Convert chunks to Buffers and
    // yield. The library's stream emits raw PCM frames — perfect for us.
    const result = tts.toStream(text);

    // The current msedge-tts API returns { audioStream } — a Readable.
    const stream = (result as unknown as { audioStream: NodeJS.ReadableStream })
      .audioStream;

    if (!stream) {
      throw new Error("msedge-tts returned no audioStream");
    }

    for await (const chunk of stream) {
      // chunks are Buffer | string per Node Readable; coerce to Buffer.
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
  }
}

/** Convenient list of Hindi + Indian-English voices for the UI dropdown.
 *  Exported so the settings page can render labels alongside ids. */
export const EDGE_TTS_VOICES = [
  // Hindi
  { id: "hi-IN-MadhurNeural", label: "Madhur (Hindi, Male)", lang: "hi-IN" },
  { id: "hi-IN-SwaraNeural", label: "Swara (Hindi, Female)", lang: "hi-IN" },
  // Indian English
  { id: "en-IN-NeerjaNeural", label: "Neerja (Indian English, Female)", lang: "en-IN" },
  { id: "en-IN-PrabhatNeural", label: "Prabhat (Indian English, Male)", lang: "en-IN" },
  // US English
  { id: "en-US-AriaNeural", label: "Aria (US English, Female)", lang: "en-US" },
  { id: "en-US-GuyNeural", label: "Guy (US English, Male)", lang: "en-US" },
  { id: "en-US-JennyNeural", label: "Jenny (US English, Female)", lang: "en-US" },
  // Marathi
  { id: "mr-IN-AarohiNeural", label: "Aarohi (Marathi, Female)", lang: "mr-IN" },
  // Bengali
  { id: "bn-IN-TanishaaNeural", label: "Tanishaa (Bengali, Female)", lang: "bn-IN" },
  // Gujarati
  { id: "gu-IN-DhwaniNeural", label: "Dhwani (Gujarati, Female)", lang: "gu-IN" },
  // Tamil
  { id: "ta-IN-PallaviNeural", label: "Pallavi (Tamil, Female)", lang: "ta-IN" },
  // Telugu
  { id: "te-IN-ShrutiNeural", label: "Shruti (Telugu, Female)", lang: "te-IN" },
];

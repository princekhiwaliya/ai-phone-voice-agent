import type { STTClient, STTConfig, STTChunk } from "../types";

/**
 * Google Web Speech endpoint — same backend the Python
 * `SpeechRecognition` library uses for `recognize_google()`. No API
 * key required, fully free.
 *
 * Endpoint: `https://www.google.com/speech-api/v2/recognize` with the
 * undocumented `key=AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw` (this is
 * a public demo key embedded in Chrome — Google rate limits it but
 * doesn't actually require auth).
 *
 * Limits to know:
 *   - ~50 req/hr per IP without rate limiting
 *   - Audio must be FLAC/Opus/LINEAR16 ≤ 5 sec each request
 *   - Hindi language code: "hi-IN"
 *
 * Use case: quick prototyping / demos. For production reliability,
 * prefer whisper_hf or vosk.
 *
 * Architecture: same as whisper-hf — buffer audio, batch-POST every
 * 5s of speech.
 */
export class GoogleWebSTT implements STTClient {
  private buffer: Buffer[] = [];
  private bufferLen = 0;
  private chunkCb: ((chunk: STTChunk) => void) | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private ended = false;

  // Google Web Speech caps each request at ~5s of audio.
  private readonly MAX_BYTES = 16000 * 2 * 4; // 4s at 16kHz LINEAR16
  private readonly SILENCE_FLUSH_MS = 800;

  constructor(private cfg: STTConfig) {}

  pushAudio(pcm: Buffer): void {
    if (this.ended) return;
    this.buffer.push(pcm);
    this.bufferLen += pcm.length;
    if (this.bufferLen >= this.MAX_BYTES) {
      void this.flushNow();
      return;
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      void this.flushNow();
    }, this.SILENCE_FLUSH_MS);
  }

  onChunk(cb: (chunk: STTChunk) => void): void {
    this.chunkCb = cb;
  }

  async end(): Promise<void> {
    this.ended = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    await this.flushNow();
  }

  private async flushNow(): Promise<void> {
    if (this.buffer.length === 0) return;
    const pcm = Buffer.concat(this.buffer);
    this.buffer = [];
    this.bufferLen = 0;
    if (pcm.length < 16000 * 2 * 0.3) return; // skip <300ms

    try {
      const text = await transcribe(pcm, this.cfg.language || "hi-IN");
      if (text && text.trim() && this.chunkCb) {
        this.chunkCb({ text: text.trim(), isFinal: true, ts: Date.now() });
      }
    } catch (err) {
      console.error(
        "[google-web-stt] failed:",
        (err as Error).message,
      );
    }
  }
}

async function transcribe(pcm: Buffer, lang: string): Promise<string> {
  // The free demo key embedded in Chromium — public, rate-limited.
  const key = "AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw";
  const url = `https://www.google.com/speech-api/v2/recognize?output=json&lang=${encodeURIComponent(
    lang,
  )}&key=${key}`;

  // Cast through unknown — @types/node 22's BodyInit rejects bare
  // Buffer, but undici unwraps it correctly at runtime.
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "audio/l16; rate=16000",
    },
    body: pcm as unknown as BodyInit,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`google-web HTTP ${res.status}`);
  }
  // Response is a series of newline-separated JSON objects, with the
  // first line empty: "\n{...}". Parse the last non-empty line.
  const text = await res.text();
  const lines = text.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const data = JSON.parse(lines[i]) as {
        result?: Array<{ alternative?: Array<{ transcript?: string }> }>;
      };
      const t = data.result?.[0]?.alternative?.[0]?.transcript;
      if (t) return t;
    } catch {}
  }
  return "";
}

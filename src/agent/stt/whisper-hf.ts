import type { STTClient, STTConfig, STTChunk } from "../types";

/**
 * HuggingFace Inference API + Whisper-large-v3 — BEST Hindi STT,
 * completely free.
 *
 * Pricing model:
 *   - HF Inference is free with rate limits (a few hundred req/hr per IP)
 *   - With a free HF account (HF API token), limits are higher
 *   - No model storage on our worker disk (model runs on HF's GPU)
 *
 * Whisper-large-v3 specifically — best Hindi accuracy of any open
 * Whisper model, ~5% WER on Hindi vs ~12% on whisper-medium.
 *
 * Architecture: this is a BATCH STT, not streaming. The pattern matches
 * sarvam.ts: buffer 1s of audio chunks → POST to HF → emit result as a
 * "final" chunk. For voice calls this gives ~1-2s perceived latency
 * which is acceptable for AI calls (we have a "thinking…" speech cue).
 */
export class WhisperHFSTT implements STTClient {
  private buffer: Buffer[] = [];
  private bufferLen = 0;
  private chunkCb: ((chunk: STTChunk) => void) | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private ended = false;

  /** ~1 second of audio at 16kHz LINEAR16 mono = 32000 bytes. We flush
   *  when we hit 1.5s of silence (no new audio for 750ms) or when we
   *  hit a hard 5s ceiling. */
  private readonly FLUSH_AT_BYTES = 16000 * 2 * 5; // 5s
  private readonly SILENCE_FLUSH_MS = 750;

  constructor(private cfg: STTConfig) {}

  pushAudio(pcm: Buffer): void {
    if (this.ended) return;
    this.buffer.push(pcm);
    this.bufferLen += pcm.length;

    // Hard ceiling — flush so we don't accumulate forever.
    if (this.bufferLen >= this.FLUSH_AT_BYTES) {
      void this.flushNow();
      return;
    }

    // Reset silence timer — flush after SILENCE_FLUSH_MS of no audio.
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

    // Skip if too short — Whisper needs at least ~200ms to make sense.
    if (pcm.length < 16000 * 2 * 0.2) return;

    try {
      const text = await transcribeWithHF(pcm, this.cfg);
      if (text && text.trim() && this.chunkCb) {
        this.chunkCb({ text: text.trim(), isFinal: true, ts: Date.now() });
      }
    } catch (err) {
      console.error("[whisper-hf] transcribe failed:", (err as Error).message);
    }
  }
}

/** POST PCM audio to HuggingFace Inference API → returns transcribed text. */
async function transcribeWithHF(pcm: Buffer, cfg: STTConfig): Promise<string> {
  const model = cfg.model || "openai/whisper-large-v3";
  const url = `https://api-inference.huggingface.co/models/${encodeURIComponent(model)}`;

  // HF expects audio/wav. Wrap our raw PCM in a minimal WAV header.
  const wav = pcmToWav(pcm, 16000);

  const headers: Record<string, string> = {
    "Content-Type": "audio/wav",
  };
  // HF works without a key (rate-limited) but a free token raises limits.
  if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;

  // Hindi-language hint via params
  const lang = (cfg.language || "hi").split("-")[0];
  const fullUrl =
    lang === "hi"
      ? `${url}?language=${lang}`
      : url;

  // @types/node 22 has a stricter BodyInit that rejects Buffer + bare
  // Uint8Array. Cast through `unknown` — it works at runtime (undici
  // unwraps Buffer correctly), this is purely a tsc appeasement.
  const res = await fetch(fullUrl, {
    method: "POST",
    headers,
    body: wav as unknown as BodyInit,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    // 503 typically means model is "warming up" on cold start — first
    // call after idle takes 5-15s. Subsequent calls are fast.
    throw new Error(`HF Inference HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  const data = (await res.json()) as { text?: string };
  return data.text || "";
}

/** Wrap raw 16-bit LE PCM in a minimal WAV header so HF accepts it. */
function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataLen = pcm.length;

  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLen, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // audio format = PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLen, 40);

  return Buffer.concat([header, pcm]);
}

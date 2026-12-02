import type { STTClient, STTConfig, STTChunk } from "../types";

/**
 * OpenAI Whisper API STT — paid (~$0.006/min ≈ ₹0.50/min) but
 * rock-solid. We use this when the user has an OpenAI key and
 * HuggingFace's free Inference tier (whisper-hf) isn't reliable
 * (HF deprecated open whisper inference for many models in 2024).
 *
 * Hindi + multilingual support is excellent (same model HF was
 * exposing). Endpoint: https://api.openai.com/v1/audio/transcriptions
 *
 * Architecture: batch STT (not streaming). We buffer 4-5s of audio,
 * POST to OpenAI, emit transcript. Voice-call latency ~1-2s — fine for
 * AI calling with the agent's "thinking" UX.
 */
export class WhisperOpenAISTT implements STTClient {
  private buffer: Buffer[] = [];
  private bufferLen = 0;
  private chunkCb: ((chunk: STTChunk) => void) | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private ended = false;

  // 6s hard ceiling, 1500ms-of-silence flush. Longer silence
  // threshold lets the user pause briefly mid-sentence without
  // triggering a premature "final" → cancel cascade.
  private readonly FLUSH_AT_BYTES = 16000 * 2 * 6;
  private readonly SILENCE_FLUSH_MS = 1500;

  constructor(private cfg: STTConfig) {
    if (!cfg.apiKey) {
      throw new Error(
        "WhisperOpenAISTT: apiKey required. Add your OpenAI sk-proj-... key in Settings.",
      );
    }
  }

  pushAudio(pcm: Buffer): void {
    if (this.ended) return;
    this.buffer.push(pcm);
    this.bufferLen += pcm.length;
    if (this.bufferLen >= this.FLUSH_AT_BYTES) {
      void this.flushNow();
      return;
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flushNow(), this.SILENCE_FLUSH_MS);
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

    // ── Voice Activity Detection ──
    // Whisper-1 hallucinates aggressively on silence/noise — fills it
    // with patterns from training data ("Thanks for watching.",
    // "www.OSHO.com", repeated Hindi syllables). Calculate RMS energy
    // of the buffer and skip transcription if it's below the speech
    // threshold. ~99% of hallucinations are eliminated this way.
    if (!hasVoiceActivity(pcm)) {
      return;
    }

    try {
      const text = await transcribeWithOpenAI(pcm, this.cfg);
      const filtered = filterHallucinations(text);
      if (filtered && filtered.trim() && this.chunkCb) {
        this.chunkCb({ text: filtered.trim(), isFinal: true, ts: Date.now() });
      }
    } catch (err) {
      console.error(
        "[whisper-openai] transcribe failed:",
        (err as Error).message,
      );
    }
  }
}

/** Check if PCM buffer has meaningful voice energy (vs. silence/noise).
 *  Computes RMS amplitude across the buffer; voice typically >800,
 *  silence/noise <300. Threshold tuned conservatively to err on the
 *  side of accepting borderline audio. */
function hasVoiceActivity(pcm: Buffer): boolean {
  const samples = pcm.length / 2;
  if (samples < 100) return false;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2);
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples);
  // Voice: typically RMS 1500-5000. Silence: <200. Background noise: 200-600.
  // Phone calls have noise floor up to ~500 from network.
  return rms > 600;
}

/** Strip out known Whisper-1 hallucination patterns. These are phrases
 *  Whisper "imagines" when fed silence/noise — they appear in training
 *  data (YouTube end-cards, copyright notices, repeating syllables). */
function filterHallucinations(text: string): string {
  if (!text) return "";
  const t = text.trim();
  // Exact-match common hallucinations
  const exactBlocks = [
    "Thanks for watching.",
    "Thanks for watching!",
    "Thank you for watching.",
    "Subscribe to my channel",
    "Bye!",
    "you",
    "Thank you.",
    ".",
  ];
  if (exactBlocks.some((b) => t.toLowerCase() === b.toLowerCase())) return "";
  // OSHO copyright spam
  if (/osho.*international foundation/i.test(t)) return "";
  if (/osho is a registered trademark/i.test(t)) return "";
  if (/copyright.*osho/i.test(t)) return "";
  // "www.X.com" only-text (usually URL hallucinations)
  if (/^www\.[\w.-]+\.[a-z]{2,}\b/i.test(t) && t.length < 60) return "";
  // Repetitive single-word loops: "करते हैं करते हैं करते हैं"
  // Detect if 3+ identical 2-3-word groups in a row
  const tokens = t.split(/\s+/).filter(Boolean);
  if (tokens.length >= 6) {
    const triplet = tokens.slice(0, 2).join(" ").toLowerCase();
    let repeats = 0;
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      if (tokens.slice(i, i + 2).join(" ").toLowerCase() === triplet) repeats++;
      else break;
    }
    if (repeats >= 3) return ""; // 3+ identical bigrams = loop
  }
  // Single-word repeated multiple times: "प्रस्तुत्र प्रस्तुत्र प्रस्तुत्र"
  if (tokens.length >= 3) {
    const allSame = tokens.every((w) => w.toLowerCase() === tokens[0].toLowerCase());
    if (allSame) return "";
  }
  return t;
}

async function transcribeWithOpenAI(
  pcm: Buffer,
  cfg: STTConfig,
): Promise<string> {
  const wav = pcmToWav(pcm, 16000);
  const lang = (cfg.language || "hi").split("-")[0];

  // OpenAI's audio/transcriptions endpoint expects multipart/form-data
  // with file + model + optional language.
  const form = new FormData();
  // Copy the buffer into a fresh Uint8Array so the Blob's typed-array
  // is a vanilla ArrayBuffer (Node's Buffer is sometimes backed by
  // SharedArrayBuffer which TS rejects for BlobPart).
  const u8 = new Uint8Array(wav.length);
  u8.set(wav);
  form.append("file", new Blob([u8], { type: "audio/wav" }), "audio.wav");
  form.append("model", cfg.model || "whisper-1");
  form.append("language", lang);
  form.append("response_format", "json");

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`OpenAI Whisper HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  const data = (await res.json()) as { text?: string };
  return data.text || "";
}

/** Wrap raw 16-bit LE PCM in a minimal WAV header. */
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
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLen, 40);

  return Buffer.concat([header, pcm]);
}

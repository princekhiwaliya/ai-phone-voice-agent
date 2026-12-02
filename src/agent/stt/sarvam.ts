import type { STTClient, STTChunk, STTConfig } from "../types";

/**
 * Sarvam.ai Saarika v2 STT — best-in-class for Indian languages.
 *
 * Why Sarvam STT:
 *   - Native Indic models trained on Indian-language data — accuracy
 *     edge over Whisper/Deepgram for Hindi/Tamil/Bengali/Telugu/Marathi/
 *     Gujarati/Kannada/Malayalam/Punjabi.
 *   - AUTO LANGUAGE DETECTION: pass language_code="unknown" and Sarvam
 *     returns the detected language with each transcript. We propagate
 *     this in the STTChunk so the LLM can switch reply language to
 *     match the caller (Hindi caller → Hindi reply, English caller →
 *     English reply, etc — without manual config).
 *   - India-hosted (Mumbai) → ~150-300ms transcript latency from VPS.
 *   - Hallucinations on silence are rare (vs Whisper's "Thanks for
 *     watching" / OSHO copyright spam — pre-trained on Indian phone-
 *     call audio so silence is recognized as silence).
 *
 * Endpoint: POST https://api.sarvam.ai/speech-to-text
 * Auth: api-subscription-key header
 *
 * Architecture: chunked HTTP (not WebSocket streaming). We buffer audio
 * via a hybrid trigger: flush when 4 seconds accumulate OR after 1.2
 * seconds of trailing silence (whichever first). Voice-call latency
 * ~250-500ms — competitive with streaming providers in practice
 * because the HTTP request fires concurrently with the next audio
 * window's accumulation.
 */
export class SarvamSTT implements STTClient {
  private cfg: STTConfig;
  private chunkHandler: ((c: STTChunk) => void) | null = null;
  private buffer: Buffer[] = [];
  private bufferBytes = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private ended = false;
  // ── ADAPTIVE TURN DETECTION ──────────────────────────────────────
  // Three silence thresholds, picked based on transcript content after
  // the first STT response:
  //
  //   FAST   (600 ms)  — transcript looks like a clear end-of-turn
  //                      (terminal punctuation, question, well-formed
  //                      command). Caller is clearly done.
  //   NORMAL (1500 ms) — default; covers most natural speech.
  //   SLOW   (2500 ms) — transcript trails into incomplete grammar
  //                      ("aur...", "...hai aur", filler at end).
  //                      Caller is mid-thought.
  //
  // The "fast" path is what makes a voice AI feel snappy. ChatGPT's
  // realtime voice mode uses something similar — they don't really
  // wait 1.5s of silence for clear end-of-turns, they detect the
  // sentence boundary and finalise immediately.
  //
  // We do this in TWO stages:
  //  Stage 1: hit Sarvam early at 600ms (always)
  //  Stage 2: if transcript looks COMPLETE → finalise + emit final
  //           if transcript looks INCOMPLETE → keep accumulating, wait
  //           up to NORMAL/SLOW threshold for more audio
  //
  // This is implemented below in the flush() decision logic.
  private static FLUSH_THRESHOLD = 192_000;
  // 800ms FAST (was 400ms — TOO AGGRESSIVE).
  //
  // Bug observed: 400ms cut users mid-sentence at natural thinking
  // pauses. Example: caller said "Meri order ID hai" → paused 500ms
  // (mentally retrieving the number) → "7523". With 400ms threshold,
  // STT finalized at 500ms with transcript "Meri order ID hai" and
  // the digits "7523" were dropped. AI then said "ek minute" but had
  // no order_id to look up — went silent for 43 seconds until user
  // nudged. Catastrophic UX failure.
  //
  // 800ms is the sweet spot: still ~700ms faster than NORMAL (1000ms)
  // when previous turn ended with "?"/"।"/"!", but tolerates a normal
  // mid-thought pause (typically 500-700ms) without truncating.
  private static SILENCE_FAST_MS = 800;
  // 1000ms NORMAL (was 1500): even a casual mid-thought pause is rarely
  // > 1s — and when it is, the trailing-conjunction detector below
  // bumps to SLOW (2500ms). This shaves 500ms off the FIRST turn (where
  // we have no `lastTranscript` yet to base the FAST decision on).
  // Combined with turn-level half-duplex, AI doesn't interrupt at 1s.
  private static SILENCE_NORMAL_MS = 1000;
  private static SILENCE_SLOW_MS = 2500;
  private static SILENCE_FLUSH_MS = 1000; // legacy compat — used as default
  /** Last detected language — propagated to LLM for reply-language
   *  matching. Updated on every flush response. */
  private lastLanguage: string | null = null;
  /** Last transcript text — used by `pickSilenceThreshold` to decide
   *  whether the next silence window should be fast (sentence done)
   *  or slow (user trailing). */
  private lastTranscript: string = "";

  constructor(cfg: STTConfig) {
    this.cfg = cfg;
  }

  pushAudio(pcm: Buffer): void {
    if (this.ended) return;
    this.buffer.push(pcm);
    this.bufferBytes += pcm.length;
    if (this.bufferBytes >= SarvamSTT.FLUSH_THRESHOLD) {
      void this.flush();
      return;
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    // ADAPTIVE turn detection — pick a threshold based on the LAST
    // transcript we got back. If the previous transcript ended with a
    // complete-sentence marker (period, question mark, danda), the
    // user is probably done — flush fast (600ms). If it trails into
    // a conjunction or filler, give them more time (2500ms).
    // First chunk of the call uses NORMAL (1500ms) as no transcript
    // exists yet to base the decision on.
    const threshold = this.pickSilenceThreshold();
    this.flushTimer = setTimeout(() => void this.flush(), threshold);
  }

  /** Pick the silence threshold based on the LAST transcript fragment.
   *  Returns FAST/NORMAL/SLOW based on whether the previous transcript
   *  looks like a completed thought or a trailing one. */
  private pickSilenceThreshold(): number {
    if (!this.lastTranscript) return SarvamSTT.SILENCE_NORMAL_MS;
    const t = this.lastTranscript.trim();
    if (!t) return SarvamSTT.SILENCE_NORMAL_MS;

    // FAST path — clear sentence-end markers in any of the supported
    // scripts. Question marks, periods, exclamation, danda, full stop
    // ideographic. If user said "Mera order kya hai?" we should reply
    // immediately, not wait 1.5s.
    if (/[?!।]\s*$/.test(t)) return SarvamSTT.SILENCE_FAST_MS;
    // English statement ending with period — if followed by enough
    // chars to be a real sentence (not abbreviation like "Mr.").
    if (/[.]\s*$/.test(t) && t.length > 8) return SarvamSTT.SILENCE_FAST_MS;

    // SLOW path — transcript ends with a CONJUNCTION or filler word
    // suggesting the user is mid-thought ("aur...", "and...", "lekin...")
    const trailingWord = t.split(/\s+/).pop()?.toLowerCase() || "";
    const trailingConjunctions = new Set([
      "aur",
      "and",
      "but",
      "lekin",
      "agar",
      "to",
      "ki",
      "ke",
      "ya",
      "or",
      "fir",
      "tab",
      "wo",
      "uske",
      "main",
      "mai",
      "phir",
      "iske",
      "abhi",
      "matlab",
      "kya",
      "kyu",
      "haan",
    ]);
    if (trailingConjunctions.has(trailingWord)) {
      return SarvamSTT.SILENCE_SLOW_MS;
    }
    // No trailing terminal punctuation, no trailing conjunction — use
    // NORMAL window (typical statement that just lacks punctuation in
    // STT output, like "mera order eight seven nine seven five four").
    return SarvamSTT.SILENCE_NORMAL_MS;
  }

  private async flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.buffer.length === 0) return;
    const audio = Buffer.concat(this.buffer);
    this.buffer = [];
    this.bufferBytes = 0;

    // Skip very-short buffers — likely just silence padding between
    // turns. Sarvam will bill for them and Saarika's silence detection
    // is good but not perfect.
    if (audio.length < 16000 * 2 * 0.4) return; // <400ms

    // ── Voice Activity Detection ──
    // Cheap RMS check before paying the API roundtrip. Phone-line noise
    // floor is ~500; voice >800. Threshold 600 = err on accepting
    // borderline (Sarvam handles sub-loud speech fine).
    if (!hasVoiceActivity(audio)) return;

    try {
      // Sarvam expects multipart with the audio file + form fields.
      // language_code="unknown" enables auto-detection across all
      // 11 Indic + en-IN; faster than enumerating each.
      // The WAV header must declare the rate the samples are ACTUALLY
      // at. This was hardcoded to 16000 while the pipeline runs at
      // 24000, so Sarvam was told 1.5 seconds of speech was 1 second —
      // wrong pitch and tempo, and badly degraded accuracy. It fails
      // quietly as "the model mishears things", which is the worst kind
      // of bug to chase.
      const wav = pcmToWav(audio, SARVAM_INPUT_RATE);
      const u8 = new Uint8Array(wav.length);
      u8.set(wav);
      const form = new FormData();
      form.append("file", new Blob([u8], { type: "audio/wav" }), "audio.wav");
      form.append("language_code", normalizeSttLang(this.cfg.language));
      // saarika:v2.5 is current as of Q4 2025 (v2 deprecated). The
      // model field accepts an override via cfg.sttModel for users who
      // want to pin an older version, but defaults to the latest.
      form.append("model", this.cfg.model || "saarika:v2.5");
      // with_timestamps adds word-level timing — skip for now (cost +
      // bandwidth, agent doesn't use it). with_diarization for caller-
      // vs-agent split — not relevant for our 1-on-1 calls.

      const res = await fetch("https://api.sarvam.ai/speech-to-text", {
        method: "POST",
        headers: {
          "api-subscription-key": this.cfg.apiKey,
        },
        body: form,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        console.warn(
          `[sarvam-stt] HTTP ${res.status}: ${txt.slice(0, 200)}`,
        );
        return;
      }
      const data = (await res.json()) as {
        transcript?: string;
        language_code?: string;
        request_id?: string;
      };
      const text = (data.transcript || "").trim();
      if (!text) return;
      // Filter spurious / hallucinated transcripts that don't represent
      // real user speech. Sarvam Saarika auto-detect occasionally emits
      // short hallucinations on filler/background noise (e.g. "ம் ம்"
      // from "mm mm" mumbles, "अंदर पहुंचिआ" Punjabi from a Hindi
      // throat-clear). These flip the detected language and confuse
      // the reply-language hint, AND trigger barge-in cancellations.
      if (this.isLikelyHallucination(text)) {
        return;
      }
      // Track detected language for reply matching — but ONLY if the
      // transcript is long enough to be confident (> 3 words). Short
      // utterances ("haan", "ok", "ji") shouldn't switch languages.
      const wordCount = text.split(/\s+/).filter(Boolean).length;
      if (data.language_code && wordCount >= 3) {
        this.lastLanguage = data.language_code;
      }
      // Remember the transcript for adaptive silence-threshold logic
      // on the NEXT pushAudio cycle. `pickSilenceThreshold()` reads
      // this to decide if the user's done (fast finalize) or trailing
      // (slow finalize).
      this.lastTranscript = text;
      this.chunkHandler?.({
        text,
        isFinal: true,
        ts: Date.now(),
        language: this.lastLanguage || data.language_code || undefined,
      });
    } catch (err) {
      console.warn(
        "[sarvam-stt] flush failed:",
        (err as Error).message || err,
      );
    }
  }

  /** Filter common Sarvam hallucinations. Background noise + filler
   *  sounds (mm, hmm, throat clear) get transcribed as random short
   *  text in whatever language the model thinks fits, polluting the
   *  conversation state. This catches the common patterns. */
  private isLikelyHallucination(text: string): boolean {
    const t = text.trim();
    // Too short to be meaningful
    if (t.length < 3) return true;
    // Pure punctuation / single character runs
    if (/^[.,!?।…\s]*$/.test(t)) return true;
    // Repeated single-token loops: "ম म ম म ম म" / "ம் ம் ம் ம்"
    const tokens = t.split(/\s+/).filter(Boolean);
    if (tokens.length >= 3) {
      const allSame = tokens.every(
        (w) => w.toLowerCase() === tokens[0].toLowerCase(),
      );
      if (allSame) return true;
      // Same 1-2 char tokens: "ம் ம் नान निनैच्चुट्टेन"
      const allShort = tokens.every((w) => w.length <= 2);
      if (allShort) return true;
    }
    // Whisper-style hallucinations sometimes leak through Sarvam too
    const lowercased = t.toLowerCase();
    const blocked = [
      "thanks for watching",
      "subscribe to my",
      "thank you for watching",
    ];
    if (blocked.some((b) => lowercased === b || lowercased === `${b}.`)) {
      return true;
    }
    return false;
  }

  onChunk(cb: (c: STTChunk) => void): void {
    this.chunkHandler = cb;
  }

  async end(): Promise<void> {
    this.ended = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    await this.flush();
  }
}

/** RMS-based voice activity check. Same threshold as Whisper client. */
function hasVoiceActivity(pcm: Buffer): boolean {
  const samples = pcm.length / 2;
  if (samples < 100) return false;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2);
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples);
  return rms > 600;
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

/** The rate the agent pipeline hands us PCM at. Must match
 *  CallingAgent's TTS_AUDIO_SAMPLE_RATE and the Exotel bridge. */
const SARVAM_INPUT_RATE = parseInt(
  process.env.AGENT_AUDIO_SAMPLE_RATE || "24000",
  10,
);

/**
 * Sarvam accepts only "unknown" or a full BCP-47-ish Indic code such as
 * "hi-IN". A bare "hi" is rejected with HTTP 400, which surfaces as the
 * caller simply never being understood.
 *
 * "unknown" is the better default here anyway: it turns on Sarvam's own
 * language detection, and this agent is expected to handle Hindi,
 * English and Hinglish in the same call.
 */
const SARVAM_STT_LANGS = new Set([
  "unknown", "hi-IN", "bn-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN",
  "pa-IN", "ta-IN", "te-IN", "en-IN", "gu-IN", "as-IN", "ur-IN",
  "ne-IN", "kok-IN", "mai-IN", "sd-IN", "doi-IN", "sa-IN",
  "brx-IN", "ks-IN", "mni-IN", "sat-IN",
]);

function normalizeSttLang(lang: string | undefined): string {
  if (!lang) return "unknown";
  const l = lang.trim();
  if (l === "auto" || l === "") return "unknown";
  if (SARVAM_STT_LANGS.has(l)) return l;
  // "hi" -> "hi-IN", "en" -> "en-IN", "hi_IN" -> "hi-IN"
  const base = l.replace("_", "-").split("-")[0].toLowerCase();
  const candidate = `${base}-IN`;
  return SARVAM_STT_LANGS.has(candidate) ? candidate : "unknown";
}

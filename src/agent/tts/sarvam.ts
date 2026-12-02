import type { TTSClient, TTSConfig } from "../types";

/**
 * Sarvam.ai Bulbul v2 TTS — best-in-class Indic neural voice.
 *
 * Why Sarvam for Indian voice AI:
 *   - Native Indic neural voices: Hindi, Tamil, Telugu, Bengali, Marathi,
 *     Gujarati, Kannada, Malayalam, Punjabi, Odia
 *   - BILINGUAL by design: a single voice reads "Apka order #879754 ka
 *     status pending hai" naturally — pronouncing English digits and
 *     Hindi words correctly in the SAME utterance. Google's hi-IN-Neural2
 *     mangles English mid-sentence; Bulbul handles the code-switch.
 *   - India-hosted (Mumbai/Bangalore) — sub-200ms first-byte latency
 *     from our Mumbai VPS vs ~600-1000ms for US-based providers.
 *   - Cost: ~₹0.50/min of speech.
 *
 * Voices (Bulbul v2 — refreshed Q4 2025 voice library):
 *   Female: anushka (flagship, default), manisha, vidya, arya, ritu,
 *           priya, neha, pooja, simran, kavya, ishita, shreya, roopa,
 *           tanya, shruti, suhani, kavitha, rupali
 *   Male:   abhilash, karun, hitesh, aditya, rahul, rohan, amit, dev,
 *           ratan, varun, manan, sumit, kabir, aayan, shubh, ashutosh,
 *           advait, anand, tarun, sunny, mani, gokul, vijay, mohit,
 *           rehan, soham
 *
 * Endpoint: POST https://api.sarvam.ai/text-to-speech
 * Auth header: api-subscription-key: <key>
 *
 * Output: base64-encoded WAV (16kHz LINEAR16). We strip the WAV header
 * and yield raw PCM. The wrtc bridge handles upsampling to 24kHz/48kHz
 * via its native binding.
 *
 * Streaming: Sarvam's REST API isn't true streaming — one full
 * synthesize per request. Agent's speak loop chunks the LLM output by
 * sentence boundary and calls synthesize() per sentence, which gives
 * ~300-400ms first-syllable latency from Mumbai (vs 1.5s for OpenAI TTS
 * + Google).
 */
export class SarvamTTS implements TTSClient {
  constructor(private cfg: TTSConfig) {
    if (!cfg.apiKey) {
      throw new Error(
        "SarvamTTS: apiKey required. Sign up at sarvam.ai → API Keys → " +
          "create. Add the key in Settings → Calling → TTS API key.",
      );
    }
  }

  async *synthesize(text: string): AsyncIterable<Buffer> {
    const trimmed = text.trim();
    if (!trimmed) return;

    // Sarvam has a 1500-char-per-request limit. For long replies the
    // agent already chunks by sentence, so we rarely hit this — but
    // truncate defensively so a runaway LLM reply doesn't 4xx.
    const input = trimmed.length > 1400 ? trimmed.slice(0, 1400) : trimmed;

    const body = {
      // Plural "inputs" array in v2; can batch but we send one for
      // streaming-by-sentence semantics.
      inputs: [input],
      target_language_code: normalizeLang(this.cfg.language),
      speaker: normalizeSpeaker(this.cfg.voiceId),
      // 1.0 = default. 0.85 = slightly slower for clarity. Same
      // rationale as Google: phone-call speech needs ~10% slower than
      // playback default for unfamiliar Indian English numbers.
      // Pace 0.85 = ~15% slower than default. Trade-off:
      //   - SLOWER pace → words enunciated more clearly, less risk of
      //     "running together" when WhatsApp's beta media transcoder
      //     introduces latency variance
      //   - 0.95 was too fast for the WhatsApp Calling pipeline, even
      //     though it sounded fine in direct Sarvam playback
      // 0.85 is a sweet spot — perceived as "natural-but-deliberate"
      // by Indian listeners, mirrors a human customer service rep.
      pace: 0.85,
      // Pitch 0 = natural. -0.1 to +0.1 range. Default is fine.
      pitch: 0,
      // Loudness 1.2 = +20% gain. Telephony lines have ~10dB lower
      // perceived loudness than direct playback; bumping helps audibility.
      loudness: 1.2,
      speech_sample_rate: 22050, // closest Sarvam supports to our 24k
      // Bulbul v2 = newest. Falls back to v1 automatically if v2
      // unavailable in user's plan.
      model: "bulbul:v3",
      // Mixed code-switch handling. "Mixed" tells the model to expect
      // English+Indic in the same sentence (e.g. order numbers).
      // Default treats text as the target_language_code only, which
      // would garble English numbers in a Hindi reply.
      enable_preprocessing: true,
    };

    const res = await fetch("https://api.sarvam.ai/text-to-speech", {
      method: "POST",
      headers: {
        "api-subscription-key": this.cfg.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Sarvam TTS HTTP ${res.status}: ${errText.slice(0, 300)}`,
      );
    }
    const data = (await res.json()) as { audios?: string[] };
    const audios = data.audios || [];
    if (!audios.length) {
      throw new Error("Sarvam TTS returned no audios array");
    }

    // Each entry is base64-encoded WAV. Strip the header, RESAMPLE to
    // 24kHz to match the bridge's canonical pipeline rate, and yield.
    //
    // CRITICAL: Sarvam returns 22050 Hz natively (highest it supports
    // on most plans). The wrtc bridge frames data assuming 24 kHz —
    // 240 samples per 10 ms. If we feed 22050 Hz data raw, the bridge
    // misinterprets timing: 240 samples is actually 10.88 ms at
    // 22050. Cumulative drift per second = ~80 ms, which the WebRTC
    // encoder compensates for by silently dropping samples mid-burst.
    // Result: caller hears every ~12th syllable cut. Resampling to
    // 24k upfront eliminates the mismatch.
    for (const b64 of audios) {
      const wav = Buffer.from(b64, "base64");
      const pcmStart = findPCMStart(wav);
      const pcm22k = wav.subarray(pcmStart);
      const pcm24k = resample22050To24000(pcm22k);
      yield pcm24k;
    }
  }
}

/** Linear-interpolation resampler from 22050 → 24000 Hz. Ratio is
 *  24000/22050 = 1.0884, i.e. we generate ~1 extra sample for every
 *  ~11.4 input samples. Linear interp is good enough for voice
 *  (telephone-band 300-3400 Hz, well under Nyquist of either rate).
 *  Mono 16-bit LE PCM in/out. */
function resample22050To24000(pcm: Buffer): Buffer {
  const inSamples = pcm.length / 2;
  const ratio = 22050 / 24000; // input position per output position
  const outSamples = Math.floor(inSamples / ratio);
  const out = Buffer.alloc(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(idx0 + 1, inSamples - 1);
    const frac = srcPos - idx0;
    const s0 = pcm.readInt16LE(idx0 * 2);
    const s1 = pcm.readInt16LE(idx1 * 2);
    const interp = Math.round(s0 + (s1 - s0) * frac);
    // Clamp to int16 range (interp can't actually exceed but be safe).
    const clamped = Math.max(-32768, Math.min(32767, interp));
    out.writeInt16LE(clamped, i * 2);
  }
  return out;
}

/** Locate the "data" sub-chunk in a WAV header. */
function findPCMStart(wav: Buffer): number {
  for (let i = 12; i < Math.min(wav.length - 4, 256); i++) {
    if (
      wav[i] === 0x64 && // d
      wav[i + 1] === 0x61 && // a
      wav[i + 2] === 0x74 && // t
      wav[i + 3] === 0x61 // a
    ) {
      return i + 8;
    }
  }
  return 44;
}

/** Sarvam uses BCP-47-ish codes. Map common variants. */
function normalizeLang(language: string | undefined): string {
  const l = (language || "hi-IN").toLowerCase();
  if (l.startsWith("hi")) return "hi-IN";
  if (l.startsWith("en")) return "en-IN";
  if (l.startsWith("ta")) return "ta-IN";
  if (l.startsWith("te")) return "te-IN";
  if (l.startsWith("kn")) return "kn-IN";
  if (l.startsWith("ml")) return "ml-IN";
  if (l.startsWith("mr")) return "mr-IN";
  if (l.startsWith("gu")) return "gu-IN";
  if (l.startsWith("bn")) return "bn-IN";
  if (l.startsWith("pa")) return "pa-IN";
  if (l.startsWith("or")) return "od-IN";
  return "hi-IN";
}

/**
 * Bulbul v3 speaker pool.
 *
 * v2 was deprecated (the API returns HTTP 400 telling you to move to
 * v3), and v3 did not merely add voices — it replaced the roster. The
 * v2 flagship "anushka", plus manisha, vidya, arya, abhilash, karun and
 * others, do not exist in v3 at all. This list is the one the API
 * itself reported on 2 Dec 2026, so it is authoritative rather than
 * copied from docs.
 */
const SARVAM_SPEAKERS_FEMALE = [
  "ritu",
  "priya",
  "neha",
  "pooja",
  "simran",
  "kavya",
  "ishita",
  "shreya",
  "roopa",
  "tanya",
];
const SARVAM_SPEAKERS_MALE = [
  "aditya",
  "ashutosh",
  "rahul",
  "rohan",
  "amit",
  "dev",
  "ratan",
  "varun",
  "manan",
  "sumit",
  "kabir",
  "aayan",
  "shubh",
  "advait",
  "anand",
  "tarun",
];

/**
 * Accept a Sarvam v3 speaker directly, and map names from other
 * providers (and from Bulbul v1/v2) onto the closest v3 voice, so an
 * existing config does not hard-fail after the roster change.
 * Falls back to "priya".
 */
function normalizeSpeaker(voiceId: string | undefined): string {
  if (!voiceId) return "priya";
  const lower = voiceId.toLowerCase();

  if (
    SARVAM_SPEAKERS_FEMALE.includes(lower) ||
    SARVAM_SPEAKERS_MALE.includes(lower)
  ) {
    return lower;
  }

  // Retired Bulbul v1/v2 names → nearest v3 voice.
  const legacy: Record<string, string> = {
    anushka: "priya",
    manisha: "neha",
    vidya: "ritu",
    arya: "kavya",
    shruti: "shreya",
    suhani: "simran",
    kavitha: "kavya",
    rupali: "roopa",
    abhilash: "aditya",
    karun: "rahul",
    hitesh: "amit",
    sunny: "rohan",
    mani: "manan",
    gokul: "anand",
    vijay: "varun",
    mohit: "amit",
    rehan: "kabir",
    soham: "shubh",
    meera: "priya",
    pavithra: "neha",
    maitreyi: "ritu",
    diya: "priya",
    misha: "shreya",
    maya: "neha",
    arvind: "aditya",
    amol: "rohan",
    amartya: "rahul",
    neel: "amit",
    vian: "sumit",
    arjun: "rahul",
  };
  if (legacy[lower]) return legacy[lower];

  // Microsoft Edge voice ids (hi-IN-SwaraNeural, hi-IN-MadhurNeural).
  if (lower.includes("swara")) return "priya";
  if (lower.includes("madhur")) return "aditya";

  // Google → Sarvam (preserve gender).
  if (lower.includes("neural2-a") || lower.includes("wavenet-a")) return "priya";
  if (lower.includes("neural2-d") || lower.includes("wavenet-d")) return "ritu";
  if (lower.includes("neural2-b") || lower.includes("wavenet-b")) return "rahul";
  if (lower.includes("neural2-c") || lower.includes("wavenet-c")) return "rohan";

  // OpenAI → Sarvam.
  if (lower === "alloy" || lower === "shimmer") return "priya";
  if (lower === "nova" || lower === "fable") return "ritu";
  if (lower === "onyx" || lower === "echo" || lower === "ash") return "aditya";
  if (lower === "sage" || lower === "ballad") return "neha";
  if (lower === "coral") return "shreya";

  return "priya";
}

/** Curated subset for a settings dropdown. */
export const SARVAM_VOICES = [
  { id: "priya", label: "Priya · Female (warm, default)" },
  { id: "neha", label: "Neha · Female (soft)" },
  { id: "ritu", label: "Ritu · Female (clear, neutral)" },
  { id: "shreya", label: "Shreya · Female (expressive)" },
  { id: "kavya", label: "Kavya · Female (youthful)" },
  { id: "simran", label: "Simran · Female (friendly)" },
  { id: "aditya", label: "Aditya · Male (authoritative)" },
  { id: "rahul", label: "Rahul · Male (neutral)" },
  { id: "rohan", label: "Rohan · Male (friendly)" },
  { id: "amit", label: "Amit · Male (conversational)" },
  { id: "dev", label: "Dev · Male (calm)" },
  { id: "varun", label: "Varun · Male (energetic)" },
];

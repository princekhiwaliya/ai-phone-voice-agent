import type { TTSClient, TTSConfig } from "../types";

/**
 * Google Translate TTS — same engine as the speaker icon in
 * translate.google.com. No API key, no signup. Free & legal for
 * reasonable use (rate-limited by Google's anti-abuse).
 *
 * Limits to know:
 *   - Each request takes max ~200 chars (we chunk longer text)
 *   - Output: MP3 (we keep as MP3 — downstream Opus encoder handles it)
 *   - Rate limit: ~100 req/min per IP, then 429s
 *   - Quality: decent, mechanical compared to edge-tts neural voices
 *
 * Use this as a FALLBACK when edge-tts WebSocket fails (rare). For
 * primary production use, prefer edge_tts.
 *
 * Note: returns MP3 chunks, not PCM. The agent worker's bridge layer
 * has to handle MP3→PCM (or we re-encode here). For now we return the
 * raw MP3 buffer and let downstream decide. The msedge-tts default
 * gives us PCM directly so this codepath is rarely hit.
 */
export class GTTS implements TTSClient {
  constructor(private cfg: TTSConfig) {}

  async *synthesize(text: string): AsyncIterable<Buffer> {
    if (!text.trim()) return;

    const lang = (this.cfg.language || "hi-IN").split("-")[0]; // "hi" / "en"
    // Chunk into ~200-char pieces at sentence boundaries to stay under
    // Google's per-request limit.
    const chunks = chunkBySentence(text, 180);
    for (const chunk of chunks) {
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(
        chunk,
      )}&tl=${lang}&total=1&idx=0&textlen=${chunk.length}&client=tw-ob`;
      const res = await fetch(url, {
        // Google requires a browser-ish User-Agent or returns 403.
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Referer: "https://translate.google.com/",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(
          `gTTS HTTP ${res.status} — possibly rate-limited. Switch to edge_tts for stable production use.`,
        );
      }
      const buf = Buffer.from(await res.arrayBuffer());
      // NOTE: this is MP3, not PCM. Bridge layer must decode.
      yield buf;
    }
  }
}

function chunkBySentence(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const out: string[] = [];
  let buf = "";
  // Split at sentence-ish boundaries (period, danda, question mark) but
  // also flush on newline to keep paragraphs separate.
  const parts = text.split(/(?<=[.!?।])\s+|\n+/);
  for (const p of parts) {
    if ((buf + " " + p).trim().length > maxLen && buf) {
      out.push(buf.trim());
      buf = p;
    } else {
      buf = buf ? `${buf} ${p}` : p;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

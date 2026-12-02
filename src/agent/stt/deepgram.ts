import WebSocket from "ws";
import type { STTClient, STTChunk, STTConfig } from "../types";

/**
 * Deepgram streaming STT client. Wraps the realtime websocket API
 * (wss://api.deepgram.com/v1/listen) with a small interface that the
 * agent orchestrator can drive without knowing Deepgram-specific quirks.
 *
 * Why Deepgram for the default free-tier stack:
 *   - $200 free credit (~45,000 min) — easily covers MVP
 *   - Streaming partials with first-token latency ~200ms (best in class)
 *   - Nova-2 supports Hindi + Hinglish reasonably well
 *   - Handles VAD (silence detection) server-side via `endpointing`
 *
 * Audio format expected: linear16 PCM, 16kHz, mono. The Meta WhatsApp
 * Calling API decodes Opus → PCM before forwarding to us via the media
 * bridge, so we receive what Deepgram wants directly.
 */
export class DeepgramSTT implements STTClient {
  private ws: WebSocket | null = null;
  private chunkHandler: ((c: STTChunk) => void) | null = null;
  private buffered: Buffer[] = [];
  private opened = false;
  private cfg: STTConfig;

  constructor(cfg: STTConfig) {
    this.cfg = cfg;
    this.connect();
  }

  private connect() {
    const params = new URLSearchParams({
      model: this.cfg.model || "nova-2",
      language: this.cfg.language || "hi",
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      smart_format: "true",
      // 800ms silence triggers a final transcript — tune for conversation feel.
      endpointing: "800",
      // Force interim_results so we get partial transcripts to drive
      // turn-taking (interrupting AI when user speaks).
      interim_results: "true",
    });
    const url = `wss://api.deepgram.com/v1/listen?${params}`;
    this.ws = new WebSocket(url, {
      headers: { Authorization: `Token ${this.cfg.apiKey}` },
    });
    this.ws.on("open", () => {
      this.opened = true;
      // Flush buffered frames that arrived before the socket opened.
      for (const buf of this.buffered) this.ws?.send(buf);
      this.buffered = [];
    });
    this.ws.on("message", (data) => this.onMessage(data.toString()));
    this.ws.on("error", (err) => {
      console.error("[DeepgramSTT] ws error:", err);
    });
    this.ws.on("close", () => {
      this.opened = false;
    });
  }

  private onMessage(raw: string) {
    try {
      const msg = JSON.parse(raw);
      const transcript = msg?.channel?.alternatives?.[0]?.transcript;
      if (!transcript) return;
      const isFinal = !!msg.is_final;
      this.chunkHandler?.({
        text: transcript,
        isFinal,
        ts: Date.now(),
      });
    } catch (err) {
      console.error("[DeepgramSTT] parse error:", err);
    }
  }

  pushAudio(pcm: Buffer): void {
    if (!this.opened || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.buffered.push(pcm);
      // Cap buffer at ~10 seconds (16kHz × 2 bytes × 10 = 320kB) so a
      // permanently-failed connection doesn't OOM us.
      if (this.buffered.reduce((s, b) => s + b.length, 0) > 320_000) {
        this.buffered.shift();
      }
      return;
    }
    this.ws.send(pcm);
  }

  onChunk(cb: (c: STTChunk) => void): void {
    this.chunkHandler = cb;
  }

  async end(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      // Deepgram-specific: send empty binary frame to signal end-of-stream.
      this.ws.send(JSON.stringify({ type: "CloseStream" }));
    }
    this.ws?.close();
  }
}

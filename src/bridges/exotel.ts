/**
 * ExotelBridge — Exotel AgentStream (Voicebot applet) ⟷ CallingAgent.
 *
 * Why this is small compared to a Plivo/Twilio bridge: Exotel speaks raw
 * PCM16 LE mono and supports 24 kHz natively. Our pipeline's canonical
 * rate is also 24 kHz, so when we ask for `?sample-rate=24000` the audio
 * path is base64 decode in, base64 encode out — no µ-law tables, no
 * resampling. The resampler below exists only as a safety net for when
 * Exotel grants a rate other than the one we asked for.
 *
 * Protocol (developer.exotel.com/docs/agentstream):
 *
 *   Exotel -> us : connected, start, media, dtmf, mark, stop
 *   us -> Exotel : media, mark, clear
 *
 * Field quirks: the two doc pages disagree on whether `sequence_number`
 * and `chunk` are strings or ints, and on whether `media_format.encoding`
 * is "raw" or "audio/x-raw". Everything here parses loosely.
 */

import type { WebSocket } from "ws";

/** Our pipeline's canonical format — must match CallingAgent's
 *  TTS_AUDIO_SAMPLE_RATE (24000). */
const AGENT_RATE = parseInt(process.env.AGENT_AUDIO_SAMPLE_RATE || "24000", 10);

/** Exotel's documented outbound chunk rules. */
const CHUNK_MULTIPLE = 320;
const CHUNK_MIN_BYTES = 3200;
const CHUNK_MAX_BYTES = 100000;

/**
 * 100 ms at the wire rate, rounded to a CHUNK_MULTIPLE.
 *
 * Careful: Exotel's docs call 3200 bytes "100ms", but that is only true
 * at 16 kHz (16000 * 2 * 0.1 = 3200). At 24 kHz, 100 ms is 4800 bytes;
 * at 8 kHz it is 1600, which is BELOW the documented 3200 minimum — so
 * at 8 kHz we send 3200-byte (200 ms) chunks instead. Smaller chunks
 * make barge-in snappier, because `clear` only drops audio that has not
 * started playing.
 */
function chunkBytesFor(rate: number): number {
  const hundredMs = Math.round((rate * 2 * 0.1) / CHUNK_MULTIPLE) * CHUNK_MULTIPLE;
  return Math.min(Math.max(hundredMs, CHUNK_MIN_BYTES), CHUNK_MAX_BYTES);
}

/** Linear interpolation resampler for PCM16LE mono. Only used when the
 *  granted rate differs from AGENT_RATE. Fine for speech. */
function resamplePcm16(pcm: Buffer, fromRate: number, toRate: number): Buffer {
  if (fromRate === toRate || pcm.length < 2) return pcm;
  const inSamples = Math.floor(pcm.length / 2);
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = (inSamples - 1) / Math.max(1, outSamples - 1);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(lo + 1, inSamples - 1);
    const frac = pos - lo;
    const a = pcm.readInt16LE(lo * 2);
    const b = pcm.readInt16LE(hi * 2);
    let v = Math.round(a + (b - a) * frac);
    if (v > 32767) v = 32767;
    if (v < -32768) v = -32768;
    out.writeInt16LE(v, i * 2);
  }
  return out;
}

function asInt(v: unknown, fallback = 0): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = parseInt(v, 10);
    return Number.isNaN(n) ? fallback : n;
  }
  return fallback;
}

export interface ExotelBridgeEvents {
  /** Inbound caller audio, PCM16LE mono at AGENT_RATE. */
  onPcm: (pcm: Buffer) => void;
  /** `start` arrived — call metadata is now known. */
  onStart: (info: ExotelStartInfo) => void;
  /** Caller pressed a key. */
  onDtmf?: (digit: string, durationMs: number) => void;
  /** Our audio with this mark name finished playing. */
  onMark?: (name: string) => void;
  /** Stream ended. `callended` = caller hung up, `stopped` = applet ended. */
  onStop?: (reason: string) => void;
}

export interface ExotelStartInfo {
  streamSid: string;
  callSid: string;
  accountSid: string;
  /** Caller's number — this is what inbound verification matches on. */
  from: string;
  to: string;
  customParameters: Record<string, string>;
  /** The rate Exotel ACTUALLY granted. Never assume we got what we asked for. */
  sampleRate: number;
  encoding: string;
}

export class ExotelBridge {
  private ws: WebSocket;
  private events: ExotelBridgeEvents;
  private log: (msg: string, ...rest: unknown[]) => void;

  private streamSid: string | null = null;
  /** Rate granted by Exotel, read from start.media_format.sample_rate. */
  private wireRate = AGENT_RATE;
  private chunkBytes = chunkBytesFor(AGENT_RATE);

  /** Outbound audio waiting to be paced onto the socket. */
  private outQueue: Buffer[] = [];
  private outBytes = 0;
  private drainTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private markSeq = 0;

  constructor(ws: WebSocket, events: ExotelBridgeEvents, logger?: (m: string, ...r: unknown[]) => void) {
    this.ws = ws;
    this.events = events;
    this.log = logger || ((m, ...r) => console.log(`[ExotelBridge] ${m}`, ...r));

    ws.on("message", (raw) => this.handleMessage(raw));
    ws.on("close", () => {
      this.closed = true;
      this.stopDrain();
    });
    ws.on("error", (err) => this.log("socket error", err));
  }

  // ───────────────────────── inbound ─────────────────────────

  private handleMessage(raw: unknown): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      this.log("non-JSON frame ignored");
      return;
    }

    const event = String(msg.event || "");

    switch (event) {
      case "connected":
        this.log("connected");
        break;

      case "start": {
        const start = (msg.start || {}) as Record<string, any>;
        const fmt = (start.media_format || {}) as Record<string, unknown>;
        this.streamSid = String(start.stream_sid || msg.stream_sid || "");
        this.wireRate = asInt(fmt.sample_rate, AGENT_RATE);
        this.chunkBytes = chunkBytesFor(this.wireRate);

        const info: ExotelStartInfo = {
          streamSid: this.streamSid,
          callSid: String(start.call_sid || ""),
          accountSid: String(start.account_sid || ""),
          from: String(start.from || ""),
          to: String(start.to || ""),
          customParameters: (start.custom_parameters || {}) as Record<string, string>,
          sampleRate: this.wireRate,
          encoding: String(fmt.encoding || "raw"),
        };

        if (this.wireRate !== AGENT_RATE) {
          this.log(
            `rate mismatch: asked ${AGENT_RATE}Hz, granted ${this.wireRate}Hz — resampling both directions`,
          );
        }
        this.log(`start sid=${this.streamSid} from=${info.from} rate=${this.wireRate}`);
        this.events.onStart(info);
        break;
      }

      case "media": {
        const media = (msg.media || {}) as Record<string, unknown>;
        const payload = String(media.payload || "");
        if (!payload) return;
        let pcm: Buffer = Buffer.from(payload, "base64");
        if (this.wireRate !== AGENT_RATE) {
          pcm = resamplePcm16(pcm, this.wireRate, AGENT_RATE);
        }
        this.events.onPcm(pcm);
        break;
      }

      case "dtmf": {
        const d = (msg.dtmf || {}) as Record<string, unknown>;
        this.events.onDtmf?.(String(d.digit || ""), asInt(d.duration));
        break;
      }

      case "mark": {
        const m = (msg.mark || {}) as Record<string, unknown>;
        this.events.onMark?.(String(m.name || ""));
        break;
      }

      case "stop": {
        const s = (msg.stop || {}) as Record<string, unknown>;
        const reason = String(s.reason || "stopped");
        this.log(`stop reason=${reason}`);
        this.stopDrain();
        this.events.onStop?.(reason);
        break;
      }

      default:
        if (process.env.EXOTEL_DEBUG === "1") this.log(`unhandled event "${event}"`);
    }
  }

  // ───────────────────────── outbound ─────────────────────────

  /** Queue agent audio (PCM16LE mono @ AGENT_RATE) for playback. */
  sendPcm(pcm: Buffer): void {
    if (this.closed || !pcm.length) return;
    const wire = this.wireRate === AGENT_RATE ? pcm : resamplePcm16(pcm, AGENT_RATE, this.wireRate);
    this.outQueue.push(wire);
    this.outBytes += wire.length;
    this.startDrain();
  }

  /**
   * Barge-in. Two things have to happen, and missing either one leaves
   * the caller talking over the AI:
   *   1. drop what we have not sent yet (our queue), and
   *   2. tell Exotel to drop what it has buffered but not played.
   */
  clearAudio(): void {
    this.outQueue = [];
    this.outBytes = 0;
    this.stopDrain();
    this.sendJson({ event: "clear", stream_sid: this.streamSid });
  }

  /** End-of-utterance: flush the tail, padded up to a legal chunk size. */
  flushAudio(): void {
    if (!this.outBytes) return;
    this.drainOnce(true);
  }

  /** Ask Exotel to tell us when everything queued so far has played. */
  markEndOfTurn(): string {
    const name = `turn-${++this.markSeq}`;
    this.sendJson({ event: "mark", stream_sid: this.streamSid, mark: { name } });
    return name;
  }

  close(): void {
    this.closed = true;
    this.stopDrain();
    try {
      this.ws.close();
    } catch {
      /* already gone */
    }
  }

  // ───────────────────────── pacing ─────────────────────────

  private startDrain(): void {
    if (this.drainTimer || this.closed) return;
    // Pace at ~100 ms, matching Exotel's own cadence. Sending everything
    // at once would work, but then `clear` can barely cancel anything —
    // Exotel has already buffered the whole utterance.
    this.drainTimer = setInterval(() => this.drainOnce(false), 100);
    this.drainOnce(false);
  }

  private stopDrain(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private drainOnce(force: boolean): void {
    if (this.closed || !this.streamSid) return;

    if (this.outBytes < this.chunkBytes && !force) {
      if (!this.outBytes) this.stopDrain();
      return;
    }
    if (!this.outBytes) {
      this.stopDrain();
      return;
    }

    const take = Math.min(this.outBytes, this.chunkBytes);
    let chunk = this.takeBytes(take);

    // Exotel rejects nothing outright, but off-size chunks produce gaps
    // and distortion. Pad the tail with silence to a legal size.
    if (chunk.length < CHUNK_MIN_BYTES || chunk.length % CHUNK_MULTIPLE !== 0) {
      const target = Math.max(
        CHUNK_MIN_BYTES,
        Math.ceil(chunk.length / CHUNK_MULTIPLE) * CHUNK_MULTIPLE,
      );
      chunk = Buffer.concat([chunk, Buffer.alloc(target - chunk.length)]);
    }

    this.sendJson({
      event: "media",
      stream_sid: this.streamSid,
      media: { payload: chunk.toString("base64") },
    });

    if (!this.outBytes) this.stopDrain();
  }

  private takeBytes(n: number): Buffer {
    const parts: Buffer[] = [];
    let need = n;
    while (need > 0 && this.outQueue.length) {
      const head = this.outQueue[0];
      if (head.length <= need) {
        parts.push(head);
        need -= head.length;
        this.outQueue.shift();
      } else {
        parts.push(head.subarray(0, need));
        this.outQueue[0] = head.subarray(need);
        need = 0;
      }
    }
    const out = Buffer.concat(parts);
    this.outBytes -= out.length;
    return out;
  }

  private sendJson(obj: unknown): void {
    if (this.closed) return;
    try {
      this.ws.send(JSON.stringify(obj));
    } catch (err) {
      this.log("send failed", err);
    }
  }
}

/** Self-test with no socket and no call — verifies the chunk-size maths
 *  that the docs are ambiguous about. Run: npx tsx src/bridges/exotel.ts */
export function __selfTest() {
  const results = {
    chunk24k: chunkBytesFor(24000), // expect 4800 (100ms, multiple of 320)
    chunk16k: chunkBytesFor(16000), // expect 3200 (100ms, == documented min)
    chunk8k: chunkBytesFor(8000), // expect 3200 (100ms would be 1600 < min)
    resampleRoundTrip: (() => {
      const src = Buffer.alloc(2400);
      for (let i = 0; i < 1200; i++) src.writeInt16LE(Math.round(8000 * Math.sin(i / 10)), i * 2);
      const down = resamplePcm16(src, 24000, 8000);
      const up = resamplePcm16(down, 8000, 24000);
      return { srcBytes: src.length, downBytes: down.length, upBytes: up.length };
    })(),
  };
  const ok =
    results.chunk24k === 4800 &&
    results.chunk24k % CHUNK_MULTIPLE === 0 &&
    results.chunk16k === 3200 &&
    results.chunk8k >= CHUNK_MIN_BYTES;
  return { ok, ...results };
}

if (require.main === module) {
  console.log(__selfTest());
}

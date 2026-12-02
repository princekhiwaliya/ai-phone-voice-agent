/**
 * One CallSession per live phone call: it owns the Exotel socket, the
 * conversation engine, and the Call row they both write to.
 *
 * Two ordering problems this file exists to solve:
 *
 *   1. Exotel starts sending `media` frames as soon as the socket is up,
 *      but the agent is not ready until `start()` has loaded providers
 *      and built the prompt — a few hundred milliseconds. Audio that
 *      arrives in that window is buffered, not dropped, so the caller's
 *      opening words survive.
 *
 *   2. A caller can hang up mid-sentence, so teardown can fire while the
 *      agent is mid-turn. `close()` is idempotent and always finalises
 *      the Call row, whichever side ended first.
 */

import type { WebSocket } from "ws";
import { ExotelBridge, type ExotelStartInfo } from "./bridges/exotel";
import { CallingAgent } from "./agent/agent";
import { PrismaAgentStore } from "./agent/store";
import { loadAgentConfig } from "./agent/config";
import { prisma } from "./db";

/** Cap the pre-start buffer so a stuck start() cannot grow it forever.
 *  ~10s at 24 kHz PCM16 (48000 bytes/sec). */
const MAX_PREBUFFER_BYTES = 480_000;

function digitsOnly(phone: string): string {
  const d = (phone || "").replace(/\D/g, "");
  // Exotel hands numbers over in several shapes: +919999900101,
  // 09999900101, 9999900101. Normalise to country-code form.
  if (d.length === 10) return `91${d}`;
  if (d.length === 11 && d.startsWith("0")) return `91${d.slice(1)}`;
  return d;
}

export class CallSession {
  readonly id: string;
  private bridge: ExotelBridge;
  private agent: CallingAgent | null = null;
  private store = new PrismaAgentStore();

  private callRowId: string | null = null;
  private startInfo: ExotelStartInfo | null = null;

  private preBuffer: Buffer[] = [];
  private preBufferBytes = 0;
  private agentReady = false;
  private closed = false;

  private answeredAt = 0;
  private firstAudioSent = false;

  constructor(ws: WebSocket, sessionId: string) {
    this.id = sessionId;

    this.bridge = new ExotelBridge(
      ws,
      {
        onStart: (info) => void this.onStart(info),
        onPcm: (pcm) => this.onPcm(pcm),
        onDtmf: (digit) => this.log(`dtmf ${digit}`),
        onStop: (reason) => void this.close(reason),
      },
      (m, ...r) => this.log(m, ...r),
    );
  }

  private log(msg: string, ...rest: unknown[]): void {
    console.log(`[session ${this.id}] ${msg}`, ...rest);
  }

  // ─────────────────────── lifecycle ───────────────────────

  private async onStart(info: ExotelStartInfo): Promise<void> {
    this.startInfo = info;
    this.answeredAt = Date.now();

    const phone = digitsOnly(info.from);

    // An outbound call already has a Call row; the dialer passes its id
    // through as a custom parameter. Inbound calls are new.
    const passedId = info.customParameters?.callRowId;

    try {
      if (passedId) {
        const existing = await prisma.call.findUnique({ where: { id: passedId } });
        if (existing) this.callRowId = existing.id;
      }

      if (!this.callRowId) {
        const contact = await prisma.contact.findFirst({
          where: { phone: { in: [phone, phone.slice(-10)] } },
          select: { id: true },
        });
        const row = await prisma.call.create({
          data: {
            direction: passedId ? "outbound" : "inbound",
            phone,
            contactId: contact?.id ?? null,
            providerSid: info.callSid || null,
            streamSid: info.streamSid || null,
            status: "answered",
            startedAt: new Date(),
            answeredAt: new Date(),
          },
          select: { id: true },
        });
        this.callRowId = row.id;
      } else {
        await prisma.call.update({
          where: { id: this.callRowId },
          data: {
            status: "answered",
            answeredAt: new Date(),
            providerSid: info.callSid || null,
            streamSid: info.streamSid || null,
          },
        });
      }
    } catch (err) {
      this.log("could not create/locate Call row", err);
    }

    const callId = this.callRowId;
    if (!callId) {
      // Without a row there is nothing to attribute the call to. Better
      // to end cleanly than to run a conversation we cannot trace.
      this.log("no Call row — ending");
      await this.close("no_call_row");
      return;
    }

    await this.store.recordEvent(callId, "stream_open", {
      payload: { sampleRate: info.sampleRate, from: phone },
    });

    this.agent = new CallingAgent({
      callId,
      callerPhone: phone,
      config: loadAgentConfig(),
      store: this.store,
      onAudioOut: (pcm) => {
        if (!this.firstAudioSent) {
          this.firstAudioSent = true;
          const ms = Date.now() - this.answeredAt;
          void this.store.recordEvent(callId, "first_audio", { payload: { ms } });
          void prisma.call
            .update({ where: { id: callId }, data: { firstAudioMs: ms } })
            .catch(() => {});
          this.log(`first audio out after ${ms}ms`);
        }
        this.bridge.sendPcm(pcm);
      },
      onAudioFlush: () => this.bridge.flushAudio(),
      // Barge-in. Dropping only our own queue is not enough: Exotel has
      // already buffered some of it, so the caller would keep hearing
      // the AI for another beat. `clear` handles that side.
      onAudioCancel: () => {
        this.bridge.clearAudio();
        // The agent also cancels its in-flight run during teardown, which
        // is not a barge-in. Recording it would mean every single call
        // reported one, making the metric useless.
        if (!this.closed) void this.store.recordEvent(callId, "barge_in");
      },
      onCallEnd: (reason) => void this.close(reason || "agent_ended"),
      logger: { log: (m, ...r) => this.log(m, ...r) },
    });

    try {
      await this.agent.start();
    } catch (err) {
      this.log("agent failed to start", err);
      await prisma.call
        .update({
          where: { id: callId },
          data: {
            errorCode: "agent_start_failed",
            errorMessage: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => {});
      await this.close("agent_start_failed");
      return;
    }

    // start() can take a couple of seconds (the disclosure phrase has to
    // be synthesised), and a caller can hang up inside that window. If
    // they did, close() has already run and ended the agent — replaying
    // buffered audio into it now would be work after teardown.
    if (this.closed) {
      this.preBuffer = [];
      this.preBufferBytes = 0;
      return;
    }

    // Replay whatever the caller said while we were booting.
    this.agentReady = true;
    if (this.preBuffer.length) {
      this.log(`flushing ${this.preBufferBytes} buffered bytes into the agent`);
      for (const buf of this.preBuffer) this.agent.pushUserAudio(buf);
      this.preBuffer = [];
      this.preBufferBytes = 0;
    }
  }

  private onPcm(pcm: Buffer): void {
    if (this.closed) return;

    if (!this.agentReady || !this.agent) {
      if (this.preBufferBytes + pcm.length > MAX_PREBUFFER_BYTES) {
        // Drop the oldest rather than the newest: if start() is really
        // this slow, the recent audio is the useful part.
        while (this.preBuffer.length && this.preBufferBytes > MAX_PREBUFFER_BYTES / 2) {
          const dropped = this.preBuffer.shift();
          this.preBufferBytes -= dropped?.length ?? 0;
        }
      }
      this.preBuffer.push(pcm);
      this.preBufferBytes += pcm.length;
      return;
    }

    this.agent.pushUserAudio(pcm);
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.log(`closing: ${reason}`);

    try {
      await this.agent?.end(reason);
    } catch (err) {
      this.log("agent end error", err);
    }

    const callId = this.callRowId;
    if (callId) {
      const endedAt = new Date();
      const durationSec = this.answeredAt
        ? Math.round((endedAt.getTime() - this.answeredAt) / 1000)
        : null;

      await this.store.recordEvent(callId, "hangup", { payload: { reason } });

      // A tool may already have set an outcome (callback_scheduled,
      // resolved). Only fill one in when it did not, and never overwrite.
      const existing = await prisma.call
        .findUnique({ where: { id: callId }, select: { outcome: true, errorCode: true } })
        .catch(() => null);

      let outcome = existing?.outcome ?? null;
      if (!outcome) {
        if (existing?.errorCode) outcome = "error";
        else if (reason === "callended" || reason === "socket_closed") outcome = "caller_hangup";
        else outcome = "resolved";
      }

      await prisma.call
        .update({
          where: { id: callId },
          data: {
            status: existing?.errorCode ? "failed" : "completed",
            endedAt,
            durationSec,
            outcome,
          },
        })
        .catch((err) => this.log("final update failed", err.message));

      this.store.forget(callId);
    }

    this.bridge.close();
  }
}

/** Tracks live sessions so /health can report real concurrency — the
 *  number the inbound-scale work is judged against. */
export class SessionManager {
  private sessions = new Map<string, CallSession>();
  private seq = 0;

  create(ws: WebSocket): CallSession {
    const id = `s${++this.seq}-${Date.now().toString(36)}`;
    const session = new CallSession(ws, id);
    this.sessions.set(id, session);
    ws.on("close", () => {
      void session.close("socket_closed").finally(() => this.sessions.delete(id));
    });
    return session;
  }

  get activeCount(): number {
    return this.sessions.size;
  }
}

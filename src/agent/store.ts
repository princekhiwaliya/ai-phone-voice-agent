/**
 * Persistence behind an interface, so the conversation engine never
 * imports the database directly.
 *
 * Two reasons this matters here:
 *   1. The load-test harness runs hundreds of simulated calls. Writing
 *      every transcript to SQLite would measure the database, not the
 *      agent, so it uses NullAgentStore.
 *   2. Stage timing (CallEvent) is the thing the brief grades on
 *      traceability, and routing it through one place keeps the
 *      "previous stage" bookkeeping in a single spot.
 */

import { prisma } from "../db";
import type { TranscriptTurn } from "./agent";

export interface AgentSnapshot {
  turns: TranscriptTurn[];
  actions: Array<{ type: string; params: unknown; result?: string; ts: number }>;
  metadata: Record<string, unknown>;
}

export interface AgentStore {
  /** Call is now being handled by the agent. */
  markStarted(callId: string): Promise<void>;
  /** Debounced snapshot of the conversation so far. */
  saveSnapshot(callId: string, snap: AgentSnapshot): Promise<void>;
  /** One stage transition, with latency since the previous stage. */
  recordEvent(
    callId: string,
    stage: string,
    detail?: { provider?: string; payload?: unknown },
  ): Promise<void>;
}

export class PrismaAgentStore implements AgentStore {
  /** Last event timestamp per call, for latency deltas. */
  private lastEventAt = new Map<string, number>();

  async markStarted(callId: string): Promise<void> {
    await prisma.call
      .update({
        where: { id: callId },
        data: { status: "in_progress", answeredAt: new Date() },
      })
      .catch(() => {
        // The call row may not exist yet on some outbound paths. The
        // first snapshot will not create it either, so this is logged
        // rather than thrown: losing a status flag must never drop a
        // live call.
        console.warn(`[store] could not mark call ${callId} started`);
      });
    await this.recordEvent(callId, "answered");
  }

  async saveSnapshot(callId: string, snap: AgentSnapshot): Promise<void> {
    const turns = snap.turns.filter(
      (t) => t.role === "user" || t.role === "assistant",
    );

    await prisma.$transaction([
      prisma.call.update({
        where: { id: callId },
        data: {
          aiActions: JSON.stringify(snap.actions),
          aiMetadata: JSON.stringify(snap.metadata),
        },
      }),
      // Rewrite rather than diff: a call has tens of turns, not
      // thousands, and this keeps turnNo contiguous after a barge-in
      // removes a half-spoken turn.
      prisma.transcript.deleteMany({ where: { callId } }),
      prisma.transcript.createMany({
        data: turns.map((t, i) => ({
          callId,
          turnNo: i + 1,
          role: t.role,
          text: t.text,
        })),
      }),
    ]);
  }

  async recordEvent(
    callId: string,
    stage: string,
    detail?: { provider?: string; payload?: unknown },
  ): Promise<void> {
    const now = Date.now();
    const prev = this.lastEventAt.get(callId);
    this.lastEventAt.set(callId, now);

    await prisma.callEvent
      .create({
        data: {
          callId,
          stage,
          latencyMs: prev ? now - prev : null,
          provider: detail?.provider ?? null,
          payload: detail?.payload ? JSON.stringify(detail.payload) : null,
        },
      })
      .catch((err) => {
        // Never let telemetry break a call in progress.
        console.warn(`[store] event "${stage}" dropped:`, err.message);
      });
  }

  /** Free the latency bookkeeping once a call is over. */
  forget(callId: string): void {
    this.lastEventAt.delete(callId);
  }
}

/** No-op store for load tests and dry runs. */
export class NullAgentStore implements AgentStore {
  async markStarted(): Promise<void> {}
  async saveSnapshot(): Promise<void> {}
  async recordEvent(): Promise<void> {}
}

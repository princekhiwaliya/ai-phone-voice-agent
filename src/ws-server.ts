/**
 * WebSocket endpoint Exotel's Voicebot applet connects to.
 *
 * Exotel offers two ways to authenticate the stream: IP allow-listing,
 * or Basic credentials embedded in the URL
 * (`wss://KEY:TOKEN@host/path`), which it sends as an Authorization
 * header. We verify the header here, at the HTTP upgrade, because once
 * the socket is open we are already paying for a session.
 *
 * The socket is public by nature — anyone who finds the URL can open it
 * and make us run an LLM conversation on their audio. Auth is not
 * optional in production; EXOTEL_SKIP_AUTH exists only for local dev.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";
import { WebSocketServer } from "ws";
import { SessionManager } from "./session";

export const STREAM_PATH = "/exotel-stream";

/** Compare via fixed-length digests so the check cannot be timed, and
 *  so inputs of different lengths do not throw. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function authorized(req: IncomingMessage): boolean {
  if (process.env.EXOTEL_SKIP_AUTH === "1") return true;

  const key = process.env.EXOTEL_API_KEY || "";
  const token = process.env.EXOTEL_API_TOKEN || "";
  if (!key || !token) {
    console.warn(
      "[ws] EXOTEL_API_KEY/TOKEN not set and EXOTEL_SKIP_AUTH is not 1 — refusing all streams",
    );
    return false;
  }

  const header = req.headers.authorization || "";
  if (!header.toLowerCase().startsWith("basic ")) return false;

  const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
  return safeEqual(decoded, `${key}:${token}`);
}

export function attachWsServer(server: Server, sessions: SessionManager): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string;
    let query: URLSearchParams;
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      pathname = url.pathname;
      query = url.searchParams;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== STREAM_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!authorized(req)) {
      console.warn(`[ws] rejected unauthorized upgrade from ${req.socket.remoteAddress}`);
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    // Exotel echoes the rate it granted in the `start` event; this is
    // only what we asked for. The bridge trusts `start`, not this.
    const requested = query.get("sample-rate");
    if (requested && requested !== (process.env.AGENT_AUDIO_SAMPLE_RATE || "24000")) {
      console.warn(
        `[ws] URL asks for sample-rate=${requested} but the pipeline runs at ` +
          `${process.env.AGENT_AUDIO_SAMPLE_RATE || "24000"} — the bridge will resample.`,
      );
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = sessions.create(ws);
      console.log(`[ws] stream opened -> session ${session.id}`);
    });
  });
}

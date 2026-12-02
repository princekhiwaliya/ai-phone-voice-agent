import "dotenv/config";
import { createServer } from "http";
import express from "express";
import { SessionManager } from "./session";
import { attachWsServer, STREAM_PATH } from "./ws-server";
import { prisma } from "./db";

const PORT = parseInt(process.env.PORT || "8080", 10);
const SAMPLE_RATE = process.env.AGENT_AUDIO_SAMPLE_RATE || "24000";

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const sessions = new SessionManager();

/** activeSessions is the real concurrency figure — the number the
 *  inbound-scale testing is measured against, not an estimate. */
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    activeSessions: sessions.activeCount,
    sampleRate: Number(SAMPLE_RATE),
    streamPath: STREAM_PATH,
    uptimeSec: Math.round(process.uptime()),
  });
});

/**
 * Exotel's applet URL field accepts either a wss:// URL directly, or an
 * HTTPS endpoint that returns the WSS URL as JSON. This serves the
 * second form, which is useful when the host changes (ngrok) and you do
 * not want to edit the dashboard every time.
 */
app.get("/exotel/stream-url", (_req, res) => {
  const url =
    process.env.EXOTEL_STREAM_URL ||
    `wss://${process.env.PUBLIC_BASE_URL?.replace(/^https?:\/\//, "") || "localhost"}${STREAM_PATH}?sample-rate=${SAMPLE_RATE}`;
  res.json({ url });
});

const server = createServer(app);
attachWsServer(server, sessions);

server.listen(PORT, () => {
  console.log(`[server] listening on :${PORT}`);
  console.log(`[server] Exotel stream path: ${STREAM_PATH} (sample-rate=${SAMPLE_RATE})`);
  if (process.env.EXOTEL_SKIP_AUTH === "1") {
    console.warn("[server] EXOTEL_SKIP_AUTH=1 — stream auth DISABLED. Dev only.");
  }
});

/**
 * Drain rather than drop. A SIGTERM during a deploy would otherwise cut
 * off every live caller mid-sentence; `server.close()` stops accepting
 * new connections while existing calls finish.
 */
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} — draining ${sessions.activeCount} active call(s)`);

  server.close(() => console.log("[server] http closed"));

  const deadline = Date.now() + 30_000;
  while (sessions.activeCount > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  if (sessions.activeCount > 0) {
    console.warn(`[server] forcing exit with ${sessions.activeCount} call(s) still active`);
  }

  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

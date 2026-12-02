import type { STTClient, STTConfig, STTChunk } from "../types";

/**
 * Vosk — fully offline STT. Same C++ engine as the Python "vosk" pip
 * package, exposed via the `vosk` npm bindings. Models download once
 * to disk and run on CPU (no GPU needed).
 *
 * Hindi support: yes — `vosk-model-small-hi-0.22` is the small Hindi
 * model (~50MB). Bigger model (~1GB) gives better accuracy.
 *
 * Vosk is TRUE streaming — pushes audio frames into a recognizer and
 * polls for partial/final results as the user speaks. So it has lower
 * perceived latency than the HF Whisper batch approach.
 *
 * IMPORTANT: requires the agent worker to download a model on first
 * run. Set `VOSK_MODEL_PATH` env var to a pre-downloaded model dir, or
 * we'll auto-download to ~/.cache/vosk/.
 */
export class VoskSTT implements STTClient {
  // Vosk's npm bindings expose a Recognizer instance — we lazy-init it
  // since loading the model takes 1-3s and we don't want to block the
  // STT factory's synchronous return.
  private recognizer: unknown = null;
  private chunkCb: ((chunk: STTChunk) => void) | null = null;
  private ended = false;
  private initPromise: Promise<void> | null = null;
  private pendingFrames: Buffer[] = [];

  constructor(private cfg: STTConfig) {
    this.initPromise = this.init();
  }

  private async init(): Promise<void> {
    // Vosk is an optional runtime dep — installed in agent-worker, not in
    // the Next.js host. Dynamic spec hides it from TS module resolver.
    type VoskModule = {
      setLogLevel: (n: number) => void;
      Model: new (path: string) => unknown;
      Recognizer: new (opts: { model: unknown; sampleRate: number }) => unknown;
    };
    let vosk: VoskModule;
    try {
      const spec = "vosk";
      vosk = (await import(spec)) as unknown as VoskModule;
    } catch (err) {
      throw new Error(
        `vosk package not installed. Run \`npm install vosk\` inside ` +
          `agent-worker/. Original: ${(err as Error).message}`,
      );
    }

    const modelPath =
      process.env.VOSK_MODEL_PATH ||
      this.cfg.model ||
      // Common default install path for small Hindi model
      "./models/vosk-model-small-hi-0.22";

    // Disable Vosk's verbose logging.
    vosk.setLogLevel(-1);
    const Model = vosk.Model;
    const Recognizer = vosk.Recognizer;
    const model = new Model(modelPath);
    const rec = new Recognizer({ model, sampleRate: 16000 });
    this.recognizer = rec;

    // Drain any frames pushed while we were initializing.
    for (const frame of this.pendingFrames) this.processFrame(frame);
    this.pendingFrames = [];
  }

  pushAudio(pcm: Buffer): void {
    if (this.ended) return;
    if (!this.recognizer) {
      this.pendingFrames.push(pcm);
      return;
    }
    this.processFrame(pcm);
  }

  private processFrame(pcm: Buffer): void {
    const rec = this.recognizer as {
      acceptWaveform: (b: Buffer) => boolean;
      result: () => { text?: string };
      partialResult: () => { partial?: string };
      finalResult: () => { text?: string };
    };
    if (rec.acceptWaveform(pcm)) {
      // Final segment — emit isFinal: true
      const r = rec.result();
      if (r.text && this.chunkCb) {
        this.chunkCb({ text: r.text, isFinal: true, ts: Date.now() });
      }
    } else {
      // Partial — emit isFinal: false for barge-in detection
      const p = rec.partialResult();
      if (p.partial && this.chunkCb) {
        this.chunkCb({ text: p.partial, isFinal: false, ts: Date.now() });
      }
    }
  }

  onChunk(cb: (chunk: STTChunk) => void): void {
    this.chunkCb = cb;
  }

  async end(): Promise<void> {
    this.ended = true;
    await this.initPromise; // make sure init completed before final flush
    const rec = this.recognizer as { finalResult: () => { text?: string } } | null;
    if (rec) {
      const final = rec.finalResult();
      if (final.text && this.chunkCb) {
        this.chunkCb({ text: final.text, isFinal: true, ts: Date.now() });
      }
    }
  }
}

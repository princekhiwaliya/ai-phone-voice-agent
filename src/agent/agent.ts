import { promises as fsp } from "fs";
import { join } from "path";
import { loadAgentConfig, type AgentRuntimeConfig } from "./config";
import { PrismaAgentStore, type AgentStore } from "./store";
import { createSTT } from "./stt";
import { createLLM } from "./llm";
import { createTTS } from "./tts";
import { buildSystemPrompt } from "./kb";
import { executeTool, getAvailableTools, type ToolContext } from "./tools";
import type {
  STTChunk,
  STTClient,
  LLMClient,
  LLMMessage,
  LLMTool,
  TTSClient,
} from "./types";

/**
 * The CallingAgent is the runtime-agnostic conversation orchestrator. It
 * doesn't care about WebRTC, LiveKit, or Meta — it only deals in PCM
 * audio buffers and a small event surface. The transport layer (the
 * standalone Agent Worker for inbound calls, or the Outbound API caller)
 * wires it up to the actual media pipe.
 *
 * Lifecycle:
 *   1. `new CallingAgent(opts)` — pure constructor, no IO
 *   2. `await agent.start()` — load config, build prompt, init STT/LLM/TTS,
 *      optionally speak the disclosure phrase
 *   3. transport pushes PCM frames via `pushUserAudio(buf)` and listens
 *      for outbound PCM via `onAgentAudio(cb)`
 *   4. `await agent.end(reason)` — flush, persist transcript, close clients
 *
 * State machine (informal):
 *   listening → STT final received → thinking → speaking → listening …
 *   barge-in: STT interim during speaking → cancel TTS → listening
 *
 * Persistence: turns are appended to Call.transcript (JSON array), tool
 * calls to Call.aiActions, token tallies to Call.aiMetadata. Saves are
 * debounced (~500ms) to avoid hammering MySQL during fast turns.
 */

export interface AgentOpts {
  callId: string; // Call.id (cuid), NOT the provider-side call id
  callerPhone: string; // E.164 digits
  /** Provider/persona settings. Defaults to loadAgentConfig() (env). */
  config?: AgentRuntimeConfig;
  /** Where transcripts and stage events go. Defaults to the database;
   *  the load-test harness passes NullAgentStore instead. */
  store?: AgentStore;
  /** Outbound PCM sink — invoked with 16kHz LINEAR16 mono frames. */
  onAudioOut: (pcm: Buffer) => void;
  /** Optional: invoked AFTER each speak() utterance ends, signaling
   *  the bridge to flush carry-buffer + emit silence frames so the
   *  WebRTC encoder has a clean tail (eliminates "zzzz" buzzing
   *  artifacts at end of TTS). */
  onAudioFlush?: () => void;
  /** Optional: invoked on barge-in / cancel — bridge should DROP all
   *  pending outbound audio so the AI's stale voice doesn't continue
   *  playing while the user speaks. Different from onAudioFlush
   *  (which gracefully appends silence). This one is "stop now". */
  onAudioCancel?: () => void;
  /** Called when the agent decides the call should hang up (end_call tool). */
  onCallEnd?: (reason: string) => void;
  /** Optional logger override; defaults to console. */
  logger?: { log: (msg: string, ...rest: unknown[]) => void };
}

export interface TranscriptTurn {
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  ts: number;
  /** For tool turns: which tool ran, args + result. */
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
  /** For assistant turns: relative URL of the EXACT TTS audio that
   *  was sent to the bridge for this turn. Lets the merchant UI play
   *  back what the AI actually said (verbatim TTS output, before any
   *  WhatsApp/Plivo transcoding). Useful for debugging "AI said
   *  garble" complaints — if THIS audio sounds clean, the issue is
   *  downstream (WebRTC encode + telephony transcode); if it sounds
   *  garbled, the issue is in the TTS or our pipeline. */
  audioUrl?: string;
}

interface AgentState {
  /** Conversation history fed to the LLM each turn. */
  messages: LLMMessage[];
  /** Persisted transcript array (kept in sync with messages but richer). */
  turns: TranscriptTurn[];
  /** Tool call audit log. */
  actions: Array<{
    type: string;
    params: unknown;
    result?: string;
    ts: number;
  }>;
  /** Cumulative token tally. */
  tokens: { input: number; output: number };
  /** Provider names actually used (for aiMetadata). */
  providers: { stt: string; llm: string; tts: string };
}

const SENTENCE_END_RE = /[.!?।…]+["')\]]?\s+/; // includes Devanagari danda
/**
 * Early-flush boundary — when accumulated text crosses this regex AND
 * is ≥ 25 chars, we flush partial-utterance to TTS without waiting for
 * the full sentence to complete.
 *
 * Why: LLM tokens stream in over 1-2 seconds for a typical reply. If
 * we wait for the full sentence (typically the first period/danda),
 * the caller sits in silence the entire generation time. By flushing
 * at the FIRST comma/danda-fragment / clause-break, the caller starts
 * hearing the AI ~600-1000ms sooner — perceived latency drops from
 * "long beat" to "natural pause".
 *
 * Boundaries: comma, semicolon, colon, em-dash, Devanagari mid-pause "।"
 * Whitespace required after so we don't split mid-word (e.g. "1,000").
 *
 * Min length 25 chars: avoids flushing tiny fragments like "Haan ji,"
 * which TTS would render with awkward intonation.
 */
const EARLY_FLUSH_RE = /[,;:—–]\s+/;
// 15 chars (was 25) — aggressive early flush so AI starts speaking
// 200-400ms sooner. Anything < 12 chars sounds clipped ("Haan ji,") so
// 15 is the sweet spot — phrases like "Aapka order check kar rahi hoon,"
// are >15 chars and flush at the comma immediately.
const EARLY_FLUSH_MIN_CHARS = 15;

/**
 * Sanitize text before passing to TTS. The LLM (despite the system
 * prompt forbidding it) sometimes emits markdown / URL syntax that
 * the TTS engine reads literally — characters like brackets, slashes,
 * dashes, and parentheses get pronounced as "open bracket", "forward
 * slash", "dash" by ElevenLabs and similar engines, producing the
 * "ghzhzhz... slash collection yatra slash" garble the user heard.
 *
 * Transformations:
 *   1. Markdown links `[text](url)` → just `text`
 *   2. Bare URLs (http://… https://…) → removed (with a placeholder
 *      "the link" so the sentence stays grammatical)
 *   3. Markdown bold/italic markers (** __ etc) → stripped
 *   4. Inline code backticks → stripped
 *   5. Repeated whitespace collapsed
 *   6. Strip stray brackets/parens that survive (defensive)
 */
function sanitizeForTTS(text: string): string {
  let out = text;
  // Markdown links: [label](url) → label
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  // Bare URLs anywhere — strip and replace with "the link" so sentence
  // doesn't break syntactically.
  out = out.replace(/https?:\/\/\S+/gi, "the link");
  out = out.replace(/www\.\S+/gi, "the link");
  // Markdown emphasis: **bold**, __bold__, *italic*, _italic_
  out = out.replace(/(\*\*|__)(.*?)\1/g, "$2");
  out = out.replace(/(\*|_)(.*?)\1/g, "$2");
  // Inline code: `text`
  out = out.replace(/`([^`]+)`/g, "$1");
  // Stray brackets/parens that aren't part of natural prose — remove
  // ones with no surrounding word context (e.g. lone "[" leftovers).
  out = out.replace(/[\[\]]/g, "");
  // Collapse whitespace
  out = out.replace(/\s+/g, " ").trim();
  return out;
}

/** Map BCP-47 language code to a human-readable name for LLM hints. */
function languageDisplayName(code: string): string {
  const map: Record<string, string> = {
    "hi-IN": "Hindi (Devanagari script)",
    "en-IN": "Indian English",
    "en-US": "English",
    "ta-IN": "Tamil",
    "te-IN": "Telugu",
    "mr-IN": "Marathi (Devanagari script)",
    "gu-IN": "Gujarati",
    "bn-IN": "Bengali",
    "kn-IN": "Kannada",
    "ml-IN": "Malayalam",
    "pa-IN": "Punjabi (Gurmukhi script)",
    "od-IN": "Odia",
    "or-IN": "Odia",
  };
  return map[code] || code;
}

export class CallingAgent {
  private opts: AgentOpts;
  private logger: { log: (msg: string, ...rest: unknown[]) => void };
  private stt: STTClient | null = null;
  private llm: LLMClient | null = null;
  private tts: TTSClient | null = null;

  private state: AgentState = {
    messages: [],
    turns: [],
    actions: [],
    tokens: { input: 0, output: 0 },
    providers: { stt: "", llm: "", tts: "" },
  };

  /** Tools the LLM can call this session (filtered by connector access). */
  private tools: LLMTool[] = [];
  private toolCtx: ToolContext | null = null;
  /** Latest interim transcript text — used to detect barge-in. */
  private lastInterimText = "";
  /** Latest language code detected by STT (e.g. "hi-IN", "en-IN", "ta-IN").
   *  Set on every final STT chunk that carries one. Used to (a) inject a
   *  language-match hint into LLM calls and (b) pick the right filler
   *  phrase while a tool call runs. */
  private detectedLanguage: string | null = null;
  /** Cached merchant config — used after start() for per-turn settings
   *  (filler phrases on/off, recording, etc). */
  private cfgCache: { ttsLanguage?: string | null } | null = null;
  private store: AgentStore;
  /** Monotonic token bumped by every speakRaw / speak entry. The
   *  current speaker holds the LATEST token; older speakRaw invocations
   *  that are still mid-stream compare their own token against this
   *  and abort their inner loop if outdated. Prevents "dual voice"
   *  artifacts where an old TTS stream's tail keeps emitting frames
   *  to onAudioOut after a new TTS stream has started (race between
   *  the cancel signal and the in-flight `for await` reading the next
   *  chunk). */
  private speakerToken = 0;
  /** True once the FIRST utterance has been spoken. Used by `speak()`
   *  to decide whether to prepend warm-up silence. Without this padding
   *  the caller hears the first 1-2 syllables of the disclosure phrase
   *  clipped or garbled because WebRTC's audio path is still settling. */
  private warmedUp = false;
  /** Pure TTS audio chunks for the current assistant turn, accumulated
   *  across all speakRaw calls that fire during the turn (multiple
   *  sentences + filler + post-tool reply). Saved to disk as a single
   *  WAV per turn so the UI can play back EXACTLY what the AI said.
   *  Cleared at the start of each new turn. */
  private currentTurnAudio: Buffer[] = [];
  /** Audio sample rate of the captured TTS chunks. ElevenLabs streams
   *  at 24kHz mono LE 16-bit (matches our pipeline canonical rate).
   *  Sarvam was 22050 but resamples to 24000 in its TTS client. */
  private static readonly TTS_AUDIO_SAMPLE_RATE = 24000;
  /** Filesystem dir for per-turn TTS audio. Same root as call recordings
   *  so a single nginx/static-route can serve both. */
  private static readonly RECORDINGS_DIR =
    process.env.AGENT_RECORDINGS_DIR &&
    process.env.AGENT_RECORDINGS_DIR.toLowerCase() !== "off"
      ? process.env.AGENT_RECORDINGS_DIR
      : "/var/recordings";
  /** Whether AI is currently producing audio. Set when TTS starts, cleared on end / barge-in. */
  private speaking = false;
  /** Whether AI is in the middle of generating an utterance for a turn.
   *  Stays TRUE for the full duration of runAssistantTurn (LLM streaming
   *  + multiple sentence-level speakRaw calls + tool calls + post-tool
   *  responses). Different from `speaking` which flickers off briefly
   *  between sentences as each speakRaw resolves.
   *
   *  We use this in pushUserAudio to keep half-duplex active across the
   *  WHOLE turn — otherwise user audio leaks into STT during the
   *  ~50-100ms gap between sentences, splits their utterance into
   *  fragments, and cascades into "AI keeps interrupting me". */
  private agentInUtterance = false;
  /** Monotonic turn id; replies tagged with the id of the turn that started them.
   *  When user starts a new turn (final STT or barge-in) we bump this; in-flight
   *  LLM/TTS streams compare and abort. */
  private turnId = 0;
  /** AbortController for the currently running LLM/TTS pass. */
  private currentRun: AbortController | null = null;
  private ended = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(opts: AgentOpts) {
    this.opts = opts;
    this.logger = opts.logger || console;
    this.store = opts.store || new PrismaAgentStore();
  }

  /** Boot the agent: load merchant config, build prompt, init providers,
   *  optionally play the disclosure phrase. Throws if config is missing /
   *  inbound-disabled — the transport should auto-decline + fallback. */
  async start(): Promise<void> {
    const cfg = this.opts.config || loadAgentConfig();
    // Resolve LLM API key: prefer multi-key map (cfg.llmApiKeys[provider]),
    // fall back to legacy single-key cfg.llmApiKey. Lets the merchant store
    // multiple provider keys at once and switch via cfg.llmProvider.
    let resolvedLlmKey = cfg.llmApiKey || "";
    if (cfg.llmApiKeys) {
      try {
        const map = JSON.parse(cfg.llmApiKeys) as Record<string, string>;
        const k = map[cfg.llmProvider];
        if (k) resolvedLlmKey = k;
      } catch {
        // bad JSON — silently fall back to legacy key
      }
    }

    // STT/TTS may be FREE providers that don't need a key (edge_tts,
    // gtts, whisper_hf without HF token, vosk, google_web). Only LLM is
    // strictly required because every supported LLM needs auth.
    const sttRequiresKey = !["edge_tts", "gtts", "whisper_hf", "vosk", "google_web", "speech_recognition"].includes(cfg.sttProvider);
    const ttsRequiresKey = !["edge_tts", "edge", "gtts", "gtts_free"].includes(cfg.ttsProvider);
    if (
      (sttRequiresKey && !cfg.sttApiKey) ||
      !resolvedLlmKey ||
      (ttsRequiresKey && !cfg.ttsApiKey)
    ) {
      throw new Error(
        "Missing API key. The LLM key is always required; STT/TTS keys are " +
          "only needed for paid providers (edge, gtts, vosk, whisper_hf and " +
          "google_web are keyless). Set them in .env — see .env.example.",
      );
    }

    // ─── Build system prompt + tool list ───
    const systemPrompt = await buildSystemPrompt(cfg.systemPrompt);
    // Verification state lives on this object for the life of the call,
    // so `verified` cannot survive into a later call.
    this.toolCtx = {
      callId: this.opts.callId,
      callerPhone: this.opts.callerPhone,
      contactId: null,
      verified: false,
      verifyAttempts: 0,
    };
    this.tools = await getAvailableTools(this.toolCtx);

    // Seed conversation with system message — providers that ignore it
    // (Gemini lifts it into system_instruction) just skip; OpenAI-style
    // providers use it as the first message.
    this.state.messages = [{ role: "system", content: systemPrompt }];
    this.state.providers = {
      stt: cfg.sttProvider,
      llm: cfg.llmProvider,
      tts: cfg.ttsProvider,
    };

    // ─── Init STT / LLM / TTS clients ───
    this.stt = createSTT(cfg.sttProvider, {
      apiKey: cfg.sttApiKey || "",
      model: cfg.sttModel || undefined,
      language: cfg.sttLanguage,
    });
    this.llm = createLLM(cfg.llmProvider, {
      apiKey: resolvedLlmKey,
      // Default per-provider model. gemini-2.5-flash replaces deprecated
      // 2.0-flash-exp. Anthropic uses claude-haiku-4-5 (cheapest).
      model:
        cfg.llmModel ||
        (cfg.llmProvider === "claude" || cfg.llmProvider === "anthropic"
          ? "claude-haiku-4-5"
          : cfg.llmProvider === "gemini"
            ? "gemini-3.5-flash-lite"
            : cfg.llmProvider === "openai"
              ? "gpt-4o-mini"
              : "llama-3.3-70b-versatile"),
      temperature: cfg.llmTemperature,
      systemPrompt,
    });
    this.tts = createTTS(cfg.ttsProvider, {
      apiKey: cfg.ttsApiKey || "",
      voiceId: cfg.ttsVoiceId || undefined,
      language: cfg.ttsLanguage,
    });
    this.cfgCache = { ttsLanguage: cfg.ttsLanguage };
    this.stt.onChunk((chunk) => void this.onSTTChunk(chunk));

    // Mark Call as AI-handled. Wrap in catch so a stale Call row (the
    // webhook may not have created it yet for outbound flows) doesn't
    // brick the call — we'll create it on the first save.
    await this.store.markStarted(this.opts.callId).catch((err) => {
      this.logger.log(
        `[CallingAgent] couldn't mark call ${this.opts.callId} started:`,
        err.message,
      );
    });

    // Speak the disclosure phrase synchronously — caller hears it before
    // the conversation begins. If recordCalls is false we skip the
    // recording-related portion (operator can edit the phrase in UI).
    if (cfg.disclosurePhrase && cfg.disclosurePhrase.trim()) {
      await this.speak(cfg.disclosurePhrase, /* asAssistantTurn */ false);
    }
  }

  /** Build the message list to send to the LLM for the current turn.
   *  Splices a transient language-match hint in IF the STT detected a
   *  language. Hint is NOT appended to permanent state.messages (would
   *  bloat every subsequent turn) — built fresh per call.
   *
   *  The hint is a system-role message inserted RIGHT BEFORE the latest
   *  user turn. OpenAI/Groq accept multiple system messages (the latter
   *  scoped to recency); models apply the most recent one as the
   *  active directive. */
  private buildLLMMessages(): LLMMessage[] {
    const base = this.state.messages;
    if (!this.detectedLanguage) return base;
    const hint: LLMMessage = {
      role: "system",
      content:
        `LANGUAGE MATCH: The caller's last utterance was detected as ` +
        `${languageDisplayName(this.detectedLanguage)}. Reply in the SAME ` +
        `language using its native script. If the caller code-switches ` +
        `(mixes English with Indic), match their style. Write numbers ` +
        `as bare digits (e.g. "879754") — the TTS handles natural ` +
        `pronunciation. Do NOT hyphenate or spell digits one-by-one; ` +
        `that creates choppy speech.`,
    };
    // Find the index of the last user message and splice hint just before it.
    let lastUserIdx = -1;
    for (let i = base.length - 1; i >= 0; i--) {
      if (base[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return [...base, hint];
    return [
      ...base.slice(0, lastUserIdx),
      hint,
      ...base.slice(lastUserIdx),
    ];
  }

  /** Push a 20ms LINEAR16 PCM frame from the caller into the STT pipeline. */
  pushUserAudio(pcm: Buffer): void {
    if (this.ended) return;
    // Turn-level half-duplex: drop user audio for the WHOLE duration
    // of an active assistant turn (not just during TTS playback). This
    // is intentionally STRICTER than just `this.speaking`:
    //
    //   - `speaking` flickers off between sentences as each speakRaw
    //     resolves (50-100ms gaps). User audio reaching STT during
    //     those windows fragments the user's reply (e.g. "मेरा एक
    //     ऑर्डर ... है जिसमें प्रॉब्लम") into separate STT chunks,
    //     each triggering a NEW agent turn that interrupts the
    //     current one. Net effect: AI keeps cutting itself off.
    //   - `agentInUtterance` stays true through the entire runAssistant
    //     turn (LLM streaming + all speakRaw calls + tool runs), so
    //     STT only resumes after the AI has fully finished.
    //
    // This matches Twilio AI / Vapi's "wait until agent done" model
    // and is what the user said they want ("AI mereko bolne hi nhi
    // deri" was caused by the OLD short-window leak — paradoxically
    // it FELT like AI never paused; it was actually getting cut off
    // mid-response by mis-fragmented user audio).
    if (this.speaking || this.agentInUtterance) return;
    this.stt?.pushAudio(pcm);
  }

  // ─── Turn-taking logic ───

  private async onSTTChunk(chunk: STTChunk): Promise<void> {
    if (this.ended) return;
    if (!chunk.text) return;

    if (!chunk.isFinal) {
      // Interim transcript — used to detect barge-in. We only act if (a)
      // the AI is currently speaking and (b) the interim text is
      // meaningfully different (debounces self-echo / partial repeats).
      if (this.speaking && chunk.text.length > 2) {
        this.logger.log(
          `[CallingAgent] barge-in detected: "${chunk.text.slice(0, 40)}"`,
        );
        this.cancelCurrentRun("barge-in");
      }
      this.lastInterimText = chunk.text;
      return;
    }

    // Final transcript — start a new agent turn.
    this.turnId += 1;
    const myTurn = this.turnId;
    this.cancelCurrentRun("new-user-turn");
    // Track detected language for downstream LLM/TTS hint injection.
    if (chunk.language) {
      if (this.detectedLanguage !== chunk.language) {
        this.logger.log(
          `[CallingAgent] language detected: ${chunk.language}`,
        );
      }
      this.detectedLanguage = chunk.language;
    }
    this.appendTurn({ role: "user", text: chunk.text, ts: chunk.ts });
    this.state.messages.push({ role: "user", content: chunk.text });
    this.scheduleSave();

    // Drive the LLM → TTS pipeline for this turn.
    await this.runAssistantTurn(myTurn);
  }

  /** Run a single assistant turn — streams LLM, batches into sentences,
   *  forwards each sentence to TTS, accumulates tool calls and
   *  iteratively re-runs the LLM after tool execution. */
  private async runAssistantTurn(turnId: number): Promise<void> {
    if (!this.llm) return;
    const ac = new AbortController();
    this.currentRun = ac;
    // Mark turn-level utterance — pushUserAudio uses this to keep STT
    // muted across sentence boundaries (vs `speaking` which flickers).
    this.agentInUtterance = true;
    // Reset per-turn audio buffer so this turn's saved file contains
    // only THIS turn's audio (not leftover from a cancelled prior turn).
    this.currentTurnAudio = [];

    let accumulatedText = "";
    let pendingSentence = "";

    // Iterative loop — LLM may call a tool, which appends a "tool" message
    // and triggers a fresh stream for the model to incorporate the result.
    // Cap iterations defensively to avoid infinite tool→reply→tool cycles.
    for (let iter = 0; iter < 5; iter++) {
      if (turnId !== this.turnId || ac.signal.aborted || this.ended) return;

      let sawToolCall = false;
      try {
        // Defensive: scrub any orphan tool_calls before EVERY LLM call.
        // Race conditions in barge-in handling can leave invalid pairs;
        // cheap to clean up O(n) per turn vs the cost of a 400 cascade.
        this.cleanupOrphanToolCalls();
        // Build the message list for THIS LLM call. We inject a tiny
        // language-hint system message just before the conversation
        // history if STT detected a language. Stays out of permanent
        // state.messages so it doesn't accumulate every turn.
        const llmMessages = this.buildLLMMessages();
        // Tools enabled. LLMMessage now carries `toolCalls` on assistant
        // turns so the tool_calls/tool result pairing roundtrips through
        // OpenAI/Groq's API correctly (see groq.ts mapping).
        const t0 = Date.now();
        let firstTokenAt = 0;
        const stream = this.llm.stream({
          messages: llmMessages,
          tools: this.tools,
        });
        for await (const ev of stream) {
          if (turnId !== this.turnId || ac.signal.aborted || this.ended) return;

          if (ev.textDelta) {
            if (firstTokenAt === 0) {
              firstTokenAt = Date.now();
              this.logger.log(
                `[CallingAgent] LLM first token: ${firstTokenAt - t0}ms`,
              );
            }
            accumulatedText += ev.textDelta;
            pendingSentence += ev.textDelta;
            // Flush complete sentences to TTS so the caller hears words
            // streaming, not a blob at the end.
            const flushed = await this.flushSentencesIfReady(
              pendingSentence,
              turnId,
            );
            pendingSentence = flushed;
          }

          if (ev.toolCall) {
            sawToolCall = true;
            // Speak any text the LLM has emitted before the tool call.
            // The system prompt instructs the model to speak a filler
            // ("Theek hai, ek minute...") before invoking lookup_order
            // — that text comes through here as `pendingSentence`. If
            // the LLM didn't emit any pre-tool text, we DON'T inject a
            // hardcoded filler — the AI's output is fully driven by
            // the merchant's systemPrompt + KB, no extra agent-side
            // phrases sneaking in.
            if (pendingSentence.trim()) {
              await this.speakRaw(pendingSentence, turnId);
              pendingSentence = "";
            }
            // Persist this assistant turn (text-so-far + the toolCall
            // itself) before running the tool. The toolCalls array is
            // REQUIRED by OpenAI's protocol — the subsequent role:"tool"
            // message gets matched to it via tool_call_id.
            this.state.messages.push({
              role: "assistant",
              content: accumulatedText,
              toolCalls: [ev.toolCall],
            });
            if (accumulatedText.trim()) {
              this.appendTurn({
                role: "assistant",
                text: accumulatedText,
                ts: Date.now(),
              });
            }
            accumulatedText = "";
            await this.runTool(ev.toolCall, turnId);
            // Tool ran. Break out of stream loop so the outer iteration
            // restarts the LLM with the tool message appended.
            break;
          }

          if (ev.usage) {
            this.state.tokens.input += ev.usage.inputTokens || 0;
            this.state.tokens.output += ev.usage.outputTokens || 0;
          }

          if (ev.done) {
            // Stream over. Drain pendingSentence to TTS.
            if (pendingSentence.trim()) {
              await this.speakRaw(pendingSentence, turnId);
              pendingSentence = "";
            }
            if (accumulatedText.trim()) {
              this.state.messages.push({
                role: "assistant",
                content: accumulatedText,
              });
              this.appendTurn({
                role: "assistant",
                text: accumulatedText,
                ts: Date.now(),
              });
              accumulatedText = "";
            }
          }
        }
      } catch (err) {
        if (turnId !== this.turnId || ac.signal.aborted) return;
        this.logger.log(
          "[CallingAgent] LLM stream error:",
          (err as Error).message,
        );
        // CLEANUP: errors like "tool_calls must be followed by tool
        // messages" mean state.messages has an orphan assistant(toolCalls)
        // without a matching role:"tool" response (race condition with
        // barge-in interrupting mid-tool-execution). Strip orphans so
        // the NEXT turn can succeed instead of cascading.
        this.cleanupOrphanToolCalls();
        // No agent-side fallback phrase. If the LLM crashes the call
        // briefly stays silent and the merchant's system prompt drives
        // recovery on the caller's next utterance. This keeps the AI
        // 100% under merchant control via systemPrompt + KB.
        break;
      }

      // ── TOOL-CALL RESCUE ──────────────────────────────────────────
      // Symptom: gpt-4o-mini sometimes says filler-intent text ("ek
      // minute, main check karke batati hoon") but ENDS the stream
      // WITHOUT emitting a tool_call. The user hears the filler then
      // dead silence. aiActions array stays empty.
      //
      // Trigger detection:
      //   - sawToolCall=false (LLM didn't call any tool)
      //   - Last assistant text contains a "checking" intent keyword
      //   - Last user message contains a digit run that looks like an
      //     order ID (≥ 3 digits, ≤ 10) — strong signal of order intent
      //
      // Action: synthetically inject a lookup_order tool call with the
      // extracted order_id and continue the loop. The next iteration
      // re-runs the LLM with the tool result.
      if (!sawToolCall) {
        const fillerIntentRe =
          /\b(check\s+kar|ek\s+minute|wait\s+kij|looking\s+up|main\s+aapk|let\s+me\s+check|देख|चेक|एक मिनट)/i;
        if (fillerIntentRe.test(accumulatedText)) {
          // Find the most recent user message — extract digits if any.
          const recentUser = [...this.state.messages]
            .reverse()
            .find((m) => m.role === "user");
          const digitMatch = recentUser?.content.match(/\b(\d{3,10})\b/);
          if (
            digitMatch &&
            this.tools.some((t) => t.name === "lookup_order")
          ) {
            // CASE A: digits found — rescue with extracted order_id.
            const rescuedId = digitMatch[1];
            this.logger.log(
              `[CallingAgent] tool-rescue: LLM said "${accumulatedText.slice(0, 60)}" but skipped tool — auto-invoking lookup_order(${rescuedId})`,
            );
            const syntheticCallId = `rescue_${Date.now()}`;
            this.state.messages.push({
              role: "assistant",
              content: accumulatedText,
              toolCalls: [
                {
                  id: syntheticCallId,
                  name: "lookup_order",
                  args: { order_id: rescuedId },
                },
              ],
            });
            if (accumulatedText.trim()) {
              this.appendTurn({
                role: "assistant",
                text: accumulatedText,
                ts: Date.now(),
              });
            }
            accumulatedText = "";
            await this.runTool(
              {
                id: syntheticCallId,
                name: "lookup_order",
                args: { order_id: rescuedId },
              },
              turnId,
            );
            sawToolCall = true; // force next loop iteration
          }
          // No `else` branch — if the LLM said filler-intent without
          // digits to look up, we just persist the assistant text and
          // wait for the caller's next message. The merchant's system
          // prompt is the source of truth for what to say in such
          // states; agent-side fallbacks are intentionally NOT
          // injected (per merchant request: "andr ke prefix response
          // jitne bhi h unko remove kar do").
        }
      }

      if (!sawToolCall) break; // nothing more to do this turn
    }

    // Persist the per-turn TTS audio to disk + attach its URL to the
    // most recent assistant TranscriptTurn entry so the UI can render
    // a play button. We use the LATEST assistant turn's timestamp as
    // the file ID (stable, unique per call). If no assistant turn was
    // appended (e.g. cancelled before any text), we skip silently.
    try {
      const lastAssistant = [...this.state.turns]
        .reverse()
        .find((t) => t.role === "assistant");
      if (lastAssistant) {
        const audioUrl = await this.saveTurnAudio(lastAssistant.ts);
        if (audioUrl) {
          lastAssistant.audioUrl = audioUrl;
          this.scheduleSave();
        }
      } else {
        // No assistant turn to attach to — drop the buffer.
        this.currentTurnAudio = [];
      }
    } catch (err) {
      this.logger.log(
        "[CallingAgent] turn audio save error:",
        (err as Error).message,
      );
      this.currentTurnAudio = [];
    }

    this.scheduleSave();
    if (this.currentRun === ac) this.currentRun = null;
    // Add a small grace period after the last syllable before re-opening
    // STT. WebRTC's outbound audio queue still has frames draining (up
    // to ~200ms of pre-buffer + ~100ms of carry tail); if we open STT
    // immediately, the AI's own tail-audio leaks back as user speech
    // (echo via the caller's phone speaker → mic). 600ms cushion.
    setTimeout(() => {
      // Only release if no NEWER turn has started that would re-set
      // the flag. (turnId !== this.turnId means a new turn already
      // ran; that turn owns its own agentInUtterance lifecycle.)
      if (turnId === this.turnId) {
        this.agentInUtterance = false;
      }
    }, 600);
  }

  /** Pop full sentences out of the running buffer and send them to TTS.
   *  Returns the residual buffer (text after the last sentence boundary). */
  private async flushSentencesIfReady(
    buf: string,
    turnId: number,
  ): Promise<string> {
    let work = buf;
    while (true) {
      // Prefer full sentence boundaries (.!?।) — TTS reads these with
      // proper falling intonation. Fall back to early-flush boundaries
      // (commas/colons/dashes) if the sentence hasn't completed yet
      // AND we have enough text to sound like a natural fragment.
      // This is the difference between "AI starts speaking after 2s"
      // (full sentence wait) and "AI starts speaking after 600-800ms"
      // (early flush at first phrase break) — perceived as much more
      // human-like turn-taking.
      let m = work.match(SENTENCE_END_RE);
      let cut: number;
      if (m && m.index !== undefined) {
        cut = m.index + m[0].length;
      } else {
        // No sentence end yet — try early flush at clause boundary
        // (comma/semicolon/colon/dash + space). Only if we have a
        // meaningful chunk (>= EARLY_FLUSH_MIN_CHARS) so we don't emit
        // tiny "haan ji," fragments with awkward intonation.
        const earlyM = work.match(EARLY_FLUSH_RE);
        if (
          !earlyM ||
          earlyM.index === undefined ||
          earlyM.index + earlyM[0].length < EARLY_FLUSH_MIN_CHARS
        ) {
          break;
        }
        cut = earlyM.index + earlyM[0].length;
        m = earlyM;
      }
      const sentence = work.slice(0, cut).trim();
      work = work.slice(cut);
      if (sentence) await this.speakRaw(sentence, turnId);
      if (turnId !== this.turnId || this.ended) return "";
    }
    return work;
  }

  /** Speak text via TTS, stream PCM out to transport. Tagged with turnId so
   *  a barge-in / new turn aborts mid-utterance. Also tagged with a
   *  speakerToken to defeat the race where an OLD speakRaw is still
   *  mid-await for its next chunk when a NEW speakRaw begins — without
   *  this token, the old speakRaw's next chunk would slip through the
   *  turnId check (if turnId hasn't bumped yet) and emit AFTER the new
   *  speaker started, causing audible "dual voice" overlap. */
  private async speakRaw(text: string, turnId: number): Promise<void> {
    if (!this.tts) return;
    if (turnId !== this.turnId || this.ended) return;
    // Strip markdown/URLs before TTS — without this, ElevenLabs reads
    // "[label](https://x.com/y)" as "open-bracket label close-paren
    // h-t-t-p-s colon slash slash x dot com slash y" producing audible
    // garble. The LLM is told not to emit markdown via system prompt
    // but doesn't always comply, so we sanitize as a safety net.
    const cleanText = sanitizeForTTS(text);
    if (!cleanText) return; // entirely-link sentences become empty after strip
    this.speakerToken++;
    const myToken = this.speakerToken;
    this.speaking = true;
    try {
      for await (const pcm of this.tts.synthesize(cleanText)) {
        // Three guards: turn changed, agent ended, OR a NEWER speakRaw
        // has taken over (this one is now stale).
        if (
          turnId !== this.turnId ||
          this.ended ||
          this.speakerToken !== myToken
        ) {
          break;
        }
        this.opts.onAudioOut(pcm);
        // Capture pure TTS bytes for per-turn playback. We copy via
        // Buffer.from so the caller's Buffer can be GC'd; the captured
        // chunk lives until the turn finishes and we write the WAV.
        this.currentTurnAudio.push(Buffer.from(pcm));
      }
      // Only flush if we ARE still the active speaker — otherwise we'd
      // pad silence onto the new speaker's stream.
      if (this.speakerToken === myToken && !this.ended) {
        this.opts.onAudioFlush?.();
      }
    } catch (err) {
      this.logger.log("[CallingAgent] TTS error:", (err as Error).message);
    } finally {
      // Don't clear `speaking` if a newer token is already active — the
      // newer speakRaw owns that flag now.
      if (this.speakerToken === myToken) {
        this.speaking = false;
      }
    }
  }

  /** Public-facing speak (used for the disclosure phrase before the
   *  conversation starts). Doesn't tie to a turn; runs unconditionally.
   *
   *  Critical: this is the FIRST audio the caller hears. WebRTC's
   *  audio path (DTLS-SRTP keying, jitter buffer initialization on the
   *  caller's phone, codec handshake) often takes 300-500ms AFTER the
   *  call connects before it can faithfully play audio. If we just
   *  start streaming TTS immediately, the first 1-2 syllables get
   *  clipped or garbled. So we PREPEND ~500ms of silence — caller
   *  hears nothing for half a second, then disclosure plays cleanly. */
  private async speak(
    text: string,
    asAssistantTurn: boolean,
  ): Promise<void> {
    if (!this.tts) return;
    const cleanText = sanitizeForTTS(text);
    if (!cleanText) return;
    this.speakerToken++;
    const myToken = this.speakerToken;
    this.speaking = true;
    try {
      // Initial silence padding — only on the FIRST utterance of the
      // call (disclosure). Tracked via warmedUp flag so subsequent
      // speak() calls (rare — almost everything goes through speakRaw)
      // don't keep adding silence.
      if (!this.warmedUp) {
        const silenceSamples = 24000 * 0.5; // 500ms at 24kHz mono 16-bit
        const silence = Buffer.alloc(silenceSamples * 2); // zero-filled
        this.opts.onAudioOut(silence);
        this.warmedUp = true;
      }
      for await (const pcm of this.tts.synthesize(cleanText)) {
        if (this.ended || this.speakerToken !== myToken) break;
        this.opts.onAudioOut(pcm);
        this.currentTurnAudio.push(Buffer.from(pcm));
      }
      if (this.speakerToken === myToken && !this.ended) {
        this.opts.onAudioFlush?.();
      }
    } finally {
      if (this.speakerToken === myToken) {
        this.speaking = false;
      }
    }
    if (asAssistantTurn) {
      const ts = Date.now();
      this.state.messages.push({ role: "assistant", content: text });
      const turn: TranscriptTurn = { role: "assistant", text, ts };
      // Save the disclosure's TTS audio so the UI can play it back.
      const audioUrl = await this.saveTurnAudio(ts);
      if (audioUrl) turn.audioUrl = audioUrl;
      this.appendTurn(turn);
    } else {
      // Disclosure with asAssistantTurn=false — still drop captured
      // audio so it doesn't bleed into the first real turn.
      this.currentTurnAudio = [];
    }
  }

  /** Execute a tool call and append the result as a "tool" message. */
  private async runTool(
    toolCall: { id: string; name: string; args: Record<string, unknown> },
    turnId: number,
  ): Promise<void> {
    // CRITICAL: the assistant message with toolCalls has ALREADY been
    // pushed to state.messages by the caller (runAssistantTurn). If we
    // bail out now without pushing a matching role:"tool" response, the
    // next LLM call will fail with "tool_calls must be followed by tool
    // messages". So if anything goes wrong (no toolCtx, turn cancelled,
    // ended, executor throws), we still push a STUB tool result to
    // keep the messages array valid.
    const pushStub = (output: string) => {
      this.state.messages.push({
        role: "tool",
        content: output,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      });
    };

    if (!this.toolCtx) {
      pushStub("[no-context]");
      return;
    }
    if (turnId !== this.turnId || this.ended) {
      pushStub("[cancelled]");
      return;
    }
    this.logger.log(
      `[CallingAgent] tool call: ${toolCall.name}`,
      toolCall.args,
    );
    let result: { ok: boolean; output: string; sideEffect?: unknown };
    try {
      result = await executeTool(toolCall, this.toolCtx);
    } catch (err) {
      result = {
        ok: false,
        output: `Tool execution failed: ${(err as Error).message}`,
      };
    }

    // Special tool: end_call signals the transport to hang up after we
    // finish the closing utterance. We let the LLM speak the farewell
    // (it gets the tool output back as a tool message), then trigger
    // the transport's end hook.
    if (toolCall.name === "end_call") {
      // Save audit + queue end after the next assistant utterance.
      this.state.actions.push({
        type: toolCall.name,
        params: toolCall.args,
        result: result.output,
        ts: Date.now(),
      });
      this.appendTurn({
        role: "tool",
        text: result.output,
        ts: Date.now(),
        toolName: toolCall.name,
        toolArgs: toolCall.args,
        toolResult: result.output,
      });
      // Schedule end after current turn settles. 1500ms gives TTS a moment
      // to finish the goodbye line — transport-side teardown happens after.
      setTimeout(() => {
        this.opts.onCallEnd?.("ai_end_call_tool");
      }, 1500);
    } else {
      this.state.actions.push({
        type: toolCall.name,
        params: toolCall.args,
        result: result.output,
        ts: Date.now(),
      });
      this.appendTurn({
        role: "tool",
        text: result.output,
        ts: Date.now(),
        toolName: toolCall.name,
        toolArgs: toolCall.args,
        toolResult: result.output,
      });
    }

    // Append tool result to messages so the next LLM iteration sees it.
    // We use role: "tool" — providers that don't natively support it
    // (Gemini's functionResponse goes elsewhere) can still treat the text
    // as user-side context. For full Gemini fidelity a follow-up patch
    // can route this into a part with `functionResponse` shape.
    this.state.messages.push({
      role: "tool",
      content: result.output,
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    this.scheduleSave();
  }

  /** Bidirectional cleanup of broken tool_call ↔ tool pairs in
   *  state.messages. OpenAI/Groq's API rejects with 400 if either:
   *
   *    A. An assistant message has `tool_calls` but the matching `tool`
   *       response message(s) are missing.
   *    B. A `tool` message exists that is NOT immediately preceded by
   *       an assistant message containing the matching `tool_call_id`.
   *
   *  Both happen via race conditions during barge-in mid-tool-execution.
   *  This cleanup walks the message list and drops orphans of either
   *  type so the next LLM call has a structurally valid history.
   *
   *  Walks state.messages, building a `cleaned` list:
   *    - assistant.toolCalls + matching tools → keep both
   *    - assistant.toolCalls + missing tool   → drop assistant
   *    - bare tool message (no preceding pair) → drop tool
   *    - everything else (system/user/plain assistant) → keep
   */
  private cleanupOrphanToolCalls(): void {
    const cleaned: LLMMessage[] = [];
    let i = 0;
    let dropped = 0;
    while (i < this.state.messages.length) {
      const m = this.state.messages[i];

      if (m.role === "assistant" && m.toolCalls?.length) {
        // Look-ahead: collect tool messages responding to this
        // assistant's tool_call_ids. Tools must be IMMEDIATELY after.
        const expectedIds = new Set(m.toolCalls.map((tc) => tc.id));
        const matches: LLMMessage[] = [];
        let j = i + 1;
        while (
          j < this.state.messages.length &&
          this.state.messages[j].role === "tool" &&
          this.state.messages[j].toolCallId &&
          expectedIds.has(this.state.messages[j].toolCallId!)
        ) {
          matches.push(this.state.messages[j]);
          expectedIds.delete(this.state.messages[j].toolCallId!);
          j++;
        }
        if (expectedIds.size === 0) {
          // Pair is complete — keep both.
          cleaned.push(m, ...matches);
        } else {
          // Drop assistant + any partial tool matches (orphans).
          dropped += 1 + matches.length;
        }
        i = j;
      } else if (m.role === "tool") {
        // Bare tool message NOT consumed by the look-ahead above means
        // it's not preceded by an assistant.toolCalls referencing it.
        // Definite orphan — drop.
        dropped += 1;
        i++;
      } else {
        // System / user / plain assistant — pass through.
        cleaned.push(m);
        i++;
      }
    }
    if (dropped > 0) {
      this.logger.log(
        `[CallingAgent] cleanup: dropped ${dropped} orphan tool message(s) ` +
          `(${this.state.messages.length} → ${cleaned.length})`,
      );
    }
    this.state.messages = cleaned;
  }

  /** Cancel any in-flight LLM/TTS run. Called on barge-in or when a new
   *  user turn arrives before the AI finished speaking.
   *
   *  Three-step cancel:
   *    1. Abort the AbortController so the LLM stream's for-await
   *       breaks (no more text deltas processed).
   *    2. Bump speakerToken so any in-flight speakRaw stops emitting
   *       audio chunks (defeats the dual-voice race).
   *    3. Tell the bridge to DROP all pending outbound frames so the
   *       caller doesn't keep hearing stale AI audio for several
   *       seconds while the queue drains. */
  private cancelCurrentRun(reason: string): void {
    if (this.currentRun) {
      this.logger.log(`[CallingAgent] cancelling current run: ${reason}`);
      this.currentRun.abort();
      this.currentRun = null;
    }
    // Invalidate any in-flight speakRaw — bumps the token, so its
    // next chunk-receive comparison fails and it stops emitting.
    this.speakerToken++;
    this.speaking = false;
    // Release the turn-level utterance lock so the next user speech
    // burst can flow into STT immediately for the new turn.
    this.agentInUtterance = false;
    // Dump bridge's queued outbound frames so the caller doesn't hear
    // 1-3 seconds of stale AI voice after they barged in. Without
    // this, the user perceives the AI continuing to talk over them.
    try {
      this.opts.onAudioCancel?.();
    } catch (err) {
      this.logger.log(
        "[CallingAgent] onAudioCancel threw:",
        (err as Error).message,
      );
    }
  }

  // ─── Transcript persistence ───

  /** Concatenate all currentTurnAudio chunks, wrap in a WAV header,
   *  write to disk, return the relative URL. Returns null if there
   *  was no audio captured (e.g. turn was cancelled before any TTS).
   *
   *  File path: <RECORDINGS_DIR>/<callId>__t<ts>.wav
   *  URL:       /recordings/<callId>__t<ts>.wav (served by nginx or
   *             /api/calls/[id]/audio/[ts] route).
   */
  private async saveTurnAudio(turnTs: number): Promise<string | null> {
    if (this.currentTurnAudio.length === 0) return null;
    const audio = Buffer.concat(this.currentTurnAudio);
    this.currentTurnAudio = [];
    if (audio.length < 1000) return null; // <20ms — drop noise
    try {
      const fname = `${this.opts.callId}__t${turnTs}.wav`;
      const fpath = join(CallingAgent.RECORDINGS_DIR, fname);
      await fsp.mkdir(CallingAgent.RECORDINGS_DIR, { recursive: true });
      const wav = pcmToWav(audio, CallingAgent.TTS_AUDIO_SAMPLE_RATE);
      await fsp.writeFile(fpath, wav);
      const url = `/recordings/${fname}`;
      this.logger.log(
        `[CallingAgent] saved turn audio: ${url} (${audio.length} bytes)`,
      );
      return url;
    } catch (err) {
      this.logger.log(
        `[CallingAgent] saveTurnAudio failed: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private appendTurn(turn: TranscriptTurn): void {
    this.state.turns.push(turn);
  }

  /** Debounced save: many fast turns shouldn't write to MySQL on every
   *  delta. Coalesce into one save after 500ms idle. */
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.persist().catch((err) => {
        this.logger.log("[CallingAgent] persist error:", err.message);
      });
    }, 500);
  }

  private async persist(): Promise<void> {
    if (this.ended) return;
    await this.store.saveSnapshot(this.opts.callId, {
      turns: this.state.turns,
      actions: this.state.actions,
      metadata: {
        providers: this.state.providers,
        tokens: this.state.tokens,
        turnCount: this.state.turns.filter(
          (t) => t.role === "user" || t.role === "assistant",
        ).length,
      },
    });
  }

  /** Tear down: cancel runs, flush state to DB, close STT socket. Idempotent. */
  async end(reason?: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.logger.log(
      `[CallingAgent] ending call ${this.opts.callId}: ${reason || "transport-close"}`,
    );
    this.cancelCurrentRun(reason || "agent-end");
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      await this.stt?.end();
    } catch {
      // STT close errors are non-fatal.
    }
    // Final flush — write whatever state we have, even mid-turn.
    try {
      await this.persist();
    } catch (err) {
      this.logger.log("[CallingAgent] final persist failed:", (err as Error).message);
    }
  }

  // ─── Test / diagnostics helpers ───

  /** Snapshot of internal state (used by /api/calls/[id] for a debug view). */
  getDebugState() {
    return {
      callId: this.opts.callId,
      turnId: this.turnId,
      speaking: this.speaking,
      turns: this.state.turns,
      actions: this.state.actions,
      tokens: this.state.tokens,
      providers: this.state.providers,
      toolCount: this.tools.length,
    };
  }
}

/** Wrap raw 16-bit LE PCM mono in a minimal WAV header. Used by
 *  saveTurnAudio so per-turn TTS files are playable straight from
 *  any browser <audio> element. */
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

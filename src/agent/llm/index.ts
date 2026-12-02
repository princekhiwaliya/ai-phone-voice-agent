import type { LLMClient, LLMConfig } from "../types";
import { GeminiLLM } from "./gemini";
import { GroqLLM } from "./groq";
import { ClaudeLLM } from "./claude";

/**
 * LLM factory — picks the right client based on provider id.
 *
 * Most OpenAI-compatible providers (groq, openai, openrouter, fireworks,
 * xai, deepseek, perplexity) reuse the GroqLLM client with just a
 * different baseUrl injected via cfg.baseUrl.
 *
 * Native non-compatible APIs get their own clients:
 *   - GeminiLLM (Google's PaLM-style API)
 *   - ClaudeLLM (Anthropic's messages API)
 *
 * Adding a new provider:
 *   1. If OpenAI-compatible: just add a case mapping to GroqLLM with
 *      its baseUrl in OPENAI_COMPATIBLE_URLS below.
 *   2. If native API: create ./<provider>.ts implementing LLMClient.
 *   3. Add to LLM_PROVIDERS in calling-setup-tab.tsx for UI dropdown.
 */

/** Per-provider OpenAI-compatible chat-completions endpoints. */
const OPENAI_COMPATIBLE_URLS: Record<string, string> = {
  groq: "https://api.groq.com/openai/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  fireworks: "https://api.fireworks.ai/inference/v1/chat/completions",
  xai: "https://api.x.ai/v1/chat/completions",
  deepseek: "https://api.deepseek.com/v1/chat/completions",
  perplexity: "https://api.perplexity.ai/chat/completions",
};

export function createLLM(provider: string, cfg: LLMConfig): LLMClient {
  switch (provider) {
    case "gemini":
      return new GeminiLLM(cfg);

    case "claude":
    case "anthropic":
      return new ClaudeLLM(cfg);

    case "groq":
    case "openai":
    case "openrouter":
    case "fireworks":
    case "xai":
    case "deepseek":
    case "perplexity":
      // Same OpenAI-compatible wire protocol — just different base URL.
      return new GroqLLM({
        ...cfg,
        baseUrl: cfg.baseUrl || OPENAI_COMPATIBLE_URLS[provider],
      });

    default:
      throw new Error(
        `LLM provider "${provider}" not implemented. Supported: ` +
          `gemini, claude, groq, openai, openrouter, fireworks, xai, ` +
          `deepseek, perplexity.`,
      );
  }
}

export type {
  LLMClient,
  LLMConfig,
  LLMMessage,
  LLMTool,
  LLMStreamEvent,
  LLMToolCall,
} from "../types";

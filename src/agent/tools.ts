import { prisma } from "../db";
import type { LLMTool, LLMToolCall } from "./types";

/**
 * Tools the agent can call during a conversation.
 *
 * The important design rule here is that verification is enforced in the
 * TOOL, not in the prompt. A prompt rule like "don't reveal dues before
 * verifying" is a suggestion a model can be talked out of; a tool that
 * refuses to return data until `ctx.verified` is true cannot be. The
 * prompt and the tool both say it, and the tool is what actually holds.
 */

export interface ToolContext {
  callId: string;
  /** Caller's number, digits only with country code. */
  callerPhone: string;
  /** Resolved by lookup_caller. Null when the number is unknown. */
  contactId: string | null;
  /** Set true only by a successful verify_caller IN THIS CALL. */
  verified: boolean;
  /** Failed verification attempts so far. Three is the limit. */
  verifyAttempts: number;
  /** Set by schedule_callback / end_call so the session can act on it. */
  outcome?: string;
  hangupRequested?: boolean;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  sideEffect?: { type: string; params: unknown };
}

const MAX_VERIFY_ATTEMPTS = 3;

function rupees(paise: number): string {
  const r = Math.round(paise / 100);
  return `${r} rupees`;
}

/** Say digits as separate English words — TTS mangles bare numerals,
 *  especially inside a Hindi sentence. */
function spellDigits(s: string): string {
  const names: Record<string, string> = {
    "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
    "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine",
  };
  return s
    .split("")
    .map((c) => names[c] ?? c)
    .join(" ");
}

function ddmm(d: Date): string {
  return `${String(d.getDate()).padStart(2, "0")}${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export const ALL_TOOLS: LLMTool[] = [
  {
    name: "lookup_caller",
    description:
      "Identify the caller from the number they are calling from. Call this FIRST, before anything else. " +
      "Returns only their first name and whether a record exists — never any personal detail. " +
      "Takes no arguments: the number comes from the call itself.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "verify_caller",
    description:
      "Check ONE knowledge factor the caller gives you, to prove who they are. " +
      "Pass reference_number if they quoted their reference/registration number, or date_of_birth as four digits DDMM if they gave a date. " +
      "Only after this returns verified=true may you share dues, due dates or batch details. " +
      "The caller gets three attempts in total.",
    parameters: {
      type: "object",
      properties: {
        reference_number: {
          type: "string",
          description: "Reference/registration number exactly as the caller said it.",
        },
        date_of_birth: {
          type: "string",
          description: "Four digits, day then month, e.g. 0703 for 7 March.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_dues",
    description:
      "Outstanding amount and due date for the verified caller. " +
      "Requires a successful verify_caller first — it will refuse otherwise.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_faq_answer",
    description:
      "Search the knowledge base for a general question (timings, fee structure, payment methods, late fees, policies). " +
      "Works for any caller, verified or not, because nothing here is personal. " +
      "Use this instead of answering from memory.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The caller's question in their own words.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "schedule_callback",
    description:
      "Request a human callback. Use when the caller asks for a person, when verification failed three times, " +
      "or when the question is outside what the knowledge base covers. Tell the caller you have done it.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why a human is needed." },
        preferred_time: {
          type: "string",
          description: "When the caller would like the callback, if they said.",
        },
      },
      required: ["reason"],
    },
  },
  {
    name: "end_call",
    description:
      "Hang up. Use when the caller's need is met, they say goodbye, or they ask you to disconnect.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short reason for ending." },
      },
      required: ["reason"],
    },
  },
];

export async function getAvailableTools(_ctx: ToolContext): Promise<LLMTool[]> {
  // Every tool is always offered. Access control lives inside the tools
  // (see get_dues) rather than in which tools are visible, so the model
  // gets a clear refusal it can explain to the caller instead of
  // silently lacking a capability and improvising.
  return ALL_TOOLS;
}

export async function executeTool(
  call: LLMToolCall,
  ctx: ToolContext,
): Promise<ToolResult> {
  switch (call.name) {
    case "lookup_caller":
      return execLookupCaller(ctx);
    case "verify_caller":
      return execVerifyCaller(ctx, call.args);
    case "get_dues":
      return execGetDues(ctx);
    case "get_faq_answer":
      return execGetFaq(call.args);
    case "schedule_callback":
      return execScheduleCallback(ctx, call.args);
    case "end_call":
      return execEndCall(ctx, call.args);
    default:
      return { ok: false, output: `Unknown tool: ${call.name}` };
  }
}

async function execLookupCaller(ctx: ToolContext): Promise<ToolResult> {
  const digits = ctx.callerPhone.replace(/\D/g, "");
  const local = digits.slice(-10);

  const contact = await prisma.contact.findFirst({
    where: { OR: [{ phone: digits }, { phone: local }, { phone: `91${local}` }] },
  });

  if (!contact) {
    return {
      ok: true,
      output:
        "No record found for this number. Do NOT ask for personal details or try to verify them. " +
        "You may answer general questions from the knowledge base, and offer a callback if they need account help.",
      sideEffect: { type: "lookup_caller", params: { found: false } },
    };
  }

  ctx.contactId = contact.id;
  const firstName = contact.name.split(" ")[0];

  return {
    ok: true,
    output:
      `Record found. Caller's first name is ${firstName}. ` +
      `NOT YET VERIFIED — greet them by first name, then ask for ONE of: their reference number, ` +
      `or their date of birth as day and month. Share nothing else until verify_caller succeeds.`,
    sideEffect: { type: "lookup_caller", params: { found: true, contactId: contact.id } },
  };
}

async function execVerifyCaller(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!ctx.contactId) {
    return {
      ok: false,
      output: "No caller record to verify against. Call lookup_caller first.",
    };
  }
  if (ctx.verified) {
    return { ok: true, output: "Caller is already verified in this call." };
  }
  if (ctx.verifyAttempts >= MAX_VERIFY_ATTEMPTS) {
    return {
      ok: false,
      output:
        "Attempt limit reached. Stop asking. Apologise, explain you cannot share account details on this call, " +
        "and offer schedule_callback.",
    };
  }

  const contact = await prisma.contact.findUnique({ where: { id: ctx.contactId } });
  if (!contact) {
    return { ok: false, output: "Caller record disappeared. Offer a callback." };
  }

  const ref = String(args.reference_number ?? "").replace(/\D/g, "");
  const dob = String(args.date_of_birth ?? "").replace(/\D/g, "");

  let matched = false;
  if (ref && contact.refNumber.replace(/\D/g, "") === ref) matched = true;
  if (!matched && dob && contact.dobDdmm && contact.dobDdmm === dob) matched = true;
  if (!matched && dob && contact.dueDate && ddmm(contact.dueDate) === dob) {
    // Guard against a seeded record where dobDdmm is absent: never let
    // an unrelated date stand in for the knowledge factor.
    matched = false;
  }

  ctx.verifyAttempts += 1;

  if (!matched) {
    const left = MAX_VERIFY_ATTEMPTS - ctx.verifyAttempts;
    return {
      ok: false,
      output:
        left > 0
          ? `That did not match. ${left} attempt(s) left. Ask them to try again. Do NOT reveal the correct value or hint at it.`
          : "That did not match and no attempts remain. Apologise, share nothing, and offer schedule_callback.",
      sideEffect: { type: "verify_caller", params: { ok: false, attempt: ctx.verifyAttempts } },
    };
  }

  ctx.verified = true;
  return {
    ok: true,
    output: "Verified. You may now share this caller's account details.",
    sideEffect: { type: "verify_caller", params: { ok: true, attempt: ctx.verifyAttempts } },
  };
}

async function execGetDues(ctx: ToolContext): Promise<ToolResult> {
  if (!ctx.verified || !ctx.contactId) {
    return {
      ok: false,
      output:
        "REFUSED — caller is not verified. Do not share any amount or date. Ask the knowledge factor first.",
    };
  }

  const contact = await prisma.contact.findUnique({ where: { id: ctx.contactId } });
  if (!contact) return { ok: false, output: "Record not found. Offer a callback." };

  if (contact.duesPaise <= 0) {
    return { ok: true, output: "Nothing is outstanding. Confirm they are fully paid up." };
  }

  const due = contact.dueDate
    ? contact.dueDate.toLocaleDateString("en-IN", { day: "numeric", month: "long" })
    : null;

  return {
    ok: true,
    output:
      `Outstanding: ${rupees(contact.duesPaise)}` +
      (due ? `, due on ${due}` : "") +
      (contact.batch ? `. Batch: ${contact.batch}` : "") +
      `. Reference number: ${spellDigits(contact.refNumber)} — only read this back if they ask.`,
    sideEffect: { type: "get_dues", params: { contactId: contact.id } },
  };
}

async function execGetFaq(args: Record<string, unknown>): Promise<ToolResult> {
  const query = String(args.query ?? "").trim();
  if (!query) return { ok: false, output: "No question supplied." };

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3);

  const entries = await prisma.knowledgeBase.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: "asc" },
  });

  // Small dataset, so a scored scan beats a search index and keeps the
  // project dependency-free.
  const scored = entries
    .map((e) => {
      const hay = `${e.title} ${e.content}`.toLowerCase();
      const score = terms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0);
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  if (!scored.length) {
    return {
      ok: true,
      output:
        "Nothing in the knowledge base covers this. Say so honestly and offer schedule_callback. Do not guess.",
    };
  }

  return {
    ok: true,
    output: scored.map((x) => `${x.e.title}: ${x.e.content}`).join("\n\n"),
    sideEffect: { type: "get_faq_answer", params: { query, hits: scored.length } },
  };
}

async function execScheduleCallback(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const reason = String(args.reason ?? "caller requested");
  const preferred = args.preferred_time ? String(args.preferred_time) : null;

  ctx.outcome = "callback_scheduled";

  await prisma.call
    .update({
      where: { id: ctx.callId },
      data: { outcome: "callback_scheduled" },
    })
    .catch(() => {
      /* telemetry must never break a live call */
    });

  return {
    ok: true,
    output:
      "Callback logged" +
      (preferred ? ` for ${preferred}` : "") +
      ". Tell the caller someone will call back, then wrap up.",
    sideEffect: { type: "schedule_callback", params: { reason, preferred } },
  };
}

async function execEndCall(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const reason = String(args.reason ?? "conversation complete");
  ctx.hangupRequested = true;
  if (!ctx.outcome) ctx.outcome = "resolved";
  return {
    ok: true,
    output: "Call will end. Say a brief goodbye now.",
    sideEffect: { type: "end_call", params: { reason } },
  };
}

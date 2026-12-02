import { prisma } from "../db";
import type { LLMTool, LLMToolCall } from "./types";

/**
 * Tools the agent can call during a conversation.
 *
 * The important design rule here is that verification is enforced in the
 * TOOL, not in the prompt. A prompt rule like "don't reveal order
 * details before verifying" is a suggestion a model can be talked out
 * of; a tool that refuses until `ctx.verified` is true cannot be. The
 * prompt and the tool both say it, and the tool is what actually holds.
 *
 * These are shaped around how Coinbazzar actually works: prepaid only,
 * so there is no running balance — what exists is an order whose payment
 * never completed, and orders that split across several sellers.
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
const TRACKING_URL = "https://coinbazzar-com.shiprocket.co/";

function rupees(paise: number): string {
  return `${Math.round(paise / 100)} rupees`;
}

/** Say identifiers as separate English words — TTS mangles bare
 *  alphanumerics, especially inside a Hindi sentence. */
function spellOut(s: string): string {
  const names: Record<string, string> = {
    "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
    "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine",
  };
  return s.split("").map((c) => names[c] ?? c.toUpperCase()).join(" ");
}

function prettyDate(d: Date): string {
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "long" });
}

function daysSince(d: Date): number {
  return Math.floor((Date.now() - d.getTime()) / 86_400_000);
}

export const ALL_TOOLS: LLMTool[] = [
  {
    name: "lookup_caller",
    description:
      "Identify the caller from the number they are calling from. Call this FIRST, before anything else. " +
      "Returns only their first name and whether a record exists — never any order detail. " +
      "Takes no arguments: the number comes from the call itself.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "verify_caller",
    description:
      "Check ONE thing the caller tells you, to prove who they are. Pass order_id if they quoted an order number, " +
      "or date_of_birth as four digits DDMM. Only after this returns verified may you share order details. " +
      "The caller gets three attempts in total.",
    parameters: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: 'Order number exactly as the caller said it, e.g. "CB880141".',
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
    name: "lookup_order",
    description:
      "Status, amount, dispatch and tracking for one order. Requires a successful verify_caller first. " +
      "If the caller has mentioned ANY number that could be an order id, pass it as order_id — do not pre-judge whether it looks valid, " +
      "the tool will say if it is not found. Call without order_id only to list the caller's recent orders.",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "The order number the caller gave." },
      },
      required: [],
    },
  },
  {
    name: "get_pending_payment",
    description:
      "Any order of this caller's whose payment did not complete. Coinbazzar is prepaid-only, so such an order is not shipped until payment is done. " +
      "Requires verify_caller first. This is also the reason for outbound reminder calls.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_faq_answer",
    description:
      "Search the knowledge base for a general question (returns, refunds, COD, delivery time, selling coins, valuations, vendor payouts). " +
      "Works for any caller, verified or not, because nothing here is personal. Use this instead of answering from memory.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The caller's question in their own words." },
      },
      required: ["query"],
    },
  },
  {
    name: "send_whatsapp",
    description:
      "Queue a WhatsApp message to the caller. Use it whenever something cannot work on a voice call: a tracking link, " +
      "the Collection Yatra registration link, or asking them to send photos or a parcel-opening video for a damaged or missing item. " +
      "Tell the caller you have done it.",
    parameters: {
      type: "object",
      properties: {
        purpose: {
          type: "string",
          description: 'What to send: "tracking_link", "collection_yatra_link", "photo_request", or "payment_link".',
        },
        note: { type: "string", description: "Anything extra the human team should know." },
      },
      required: ["purpose"],
    },
  },
  {
    name: "schedule_callback",
    description:
      "Request a human callback. Use when the caller asks for a person, when verification failed three times, " +
      "when a refund or cancellation has to be actioned, or when the question is outside what the knowledge base covers.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why a human is needed." },
        preferred_time: { type: "string", description: "When the caller would like the callback, if they said." },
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
      properties: { reason: { type: "string", description: "Short reason for ending." } },
      required: ["reason"],
    },
  },
];

export async function getAvailableTools(_ctx: ToolContext): Promise<LLMTool[]> {
  // Every tool is always offered. Access control lives inside the tools
  // (see lookup_order) rather than in which tools are visible, so the
  // model gets a clear refusal it can explain to the caller instead of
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
    case "lookup_order":
      return execLookupOrder(ctx, call.args);
    case "get_pending_payment":
      return execGetPendingPayment(ctx);
    case "get_faq_answer":
      return execGetFaq(call.args);
    case "send_whatsapp":
      return execSendWhatsapp(ctx, call.args);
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
        "You may still answer general questions from the knowledge base, and offer a callback if they need order help.",
      sideEffect: { type: "lookup_caller", params: { found: false } },
    };
  }

  ctx.contactId = contact.id;
  const firstName = contact.name.split(" ")[0];

  return {
    ok: true,
    output:
      `Record found. Caller's first name is ${firstName}.` +
      (contact.isVendor ? " This caller is a VENDOR — keep replies short and direct." : "") +
      ` NOT YET VERIFIED — greet them by first name, then ask for ONE of: their order number, ` +
      `or their date of birth as day and month. Share nothing else until verify_caller succeeds.`,
    sideEffect: { type: "lookup_caller", params: { found: true, contactId: contact.id } },
  };
}

async function execVerifyCaller(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!ctx.contactId) {
    return { ok: false, output: "No caller record to verify against. Call lookup_caller first." };
  }
  if (ctx.verified) {
    return { ok: true, output: "Caller is already verified in this call." };
  }
  if (ctx.verifyAttempts >= MAX_VERIFY_ATTEMPTS) {
    return {
      ok: false,
      output:
        "Attempt limit reached. Stop asking. Apologise, explain you cannot share order details on this call, " +
        "and offer schedule_callback.",
    };
  }

  const contact = await prisma.contact.findUnique({
    where: { id: ctx.contactId },
    include: { orders: { select: { orderId: true } } },
  });
  if (!contact) {
    return { ok: false, output: "Caller record disappeared. Offer a callback." };
  }

  const given = String(args.order_id ?? "").replace(/\s/g, "").toUpperCase();
  const dob = String(args.date_of_birth ?? "").replace(/\D/g, "");

  let matched = false;
  if (given && contact.orders.some((o) => o.orderId.toUpperCase() === given)) matched = true;
  if (!matched && dob.length === 4 && contact.dobDdmm === dob) matched = true;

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
    output: "Verified. You may now share this caller's order details.",
    sideEffect: { type: "verify_caller", params: { ok: true, attempt: ctx.verifyAttempts } },
  };
}

function describeOrder(o: {
  orderId: string;
  status: string;
  amountPaise: number;
  awb: string | null;
  vendorCount: number;
  itemSummary: string;
  placedAt: Date;
  dispatchedAt: Date | null;
  deliveredAt: Date | null;
}): string {
  const parts = [
    `Order ${spellOut(o.orderId)} — ${o.itemSummary}, ${rupees(o.amountPaise)}, placed ${prettyDate(o.placedAt)}.`,
  ];

  switch (o.status) {
    case "payment_pending":
      parts.push(
        "PAYMENT NOT COMPLETED. Coinbazzar is prepaid-only, so this order has not been shipped and will not ship until payment is done. " +
          "Offer to send a payment link on WhatsApp. Never take card, UPI PIN or OTP details on the call.",
      );
      break;
    case "processing":
      parts.push("Being processed, not dispatched yet. Delivery is 3 to 7 days after dispatch.");
      break;
    case "shipped": {
      const since = o.dispatchedAt ? daysSince(o.dispatchedAt) : 0;
      parts.push(
        `Dispatched ${o.dispatchedAt ? prettyDate(o.dispatchedAt) : "recently"}, ${since} day(s) ago. Delivery is 3 to 7 days after dispatch.` +
          (o.awb ? ` Tracking number ${spellOut(o.awb)}.` : "") +
          ` Do NOT read the tracking website out loud — offer send_whatsapp with purpose tracking_link instead (${TRACKING_URL}).`,
      );
      break;
    }
    case "delivered":
      parts.push(`Delivered ${o.deliveredAt ? prettyDate(o.deliveredAt) : "already"}.`);
      break;
    case "rto":
      parts.push("Returned to origin. Shipping charges are not refunded for RTO. Offer a human callback.");
      break;
    case "cancelled":
      parts.push("Cancelled.");
      break;
  }

  if (o.vendorCount > 1) {
    parts.push(
      `This order is split across ${o.vendorCount} sellers, so it ships as ${o.vendorCount} separate parcels with their own tracking. ` +
        "If the caller says only part arrived, explain this is normal.",
    );
  }
  return parts.join(" ");
}

async function execLookupOrder(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!ctx.verified || !ctx.contactId) {
    return {
      ok: false,
      output: "REFUSED — caller is not verified. Do not share any order detail. Verify them first.",
    };
  }

  const given = String(args.order_id ?? "").replace(/\s/g, "").toUpperCase();

  if (given) {
    const order = await prisma.order.findFirst({
      where: { contactId: ctx.contactId, orderId: { equals: given } },
    });
    if (!order) {
      return {
        ok: true,
        output:
          `No order ${given} found on this caller's account. Tell them that number does not match any of their orders, ` +
          "and ask them to re-read it. Do not guess at a different order.",
      };
    }
    return {
      ok: true,
      output: describeOrder(order),
      sideEffect: { type: "lookup_order", params: { orderId: order.orderId } },
    };
  }

  const orders = await prisma.order.findMany({
    where: { contactId: ctx.contactId },
    orderBy: { placedAt: "desc" },
    take: 3,
  });
  if (!orders.length) {
    return { ok: true, output: "This caller has no orders on record." };
  }
  return {
    ok: true,
    output: orders.map(describeOrder).join("\n\n"),
    sideEffect: { type: "lookup_order", params: { listed: orders.length } },
  };
}

async function execGetPendingPayment(ctx: ToolContext): Promise<ToolResult> {
  if (!ctx.verified || !ctx.contactId) {
    return {
      ok: false,
      output: "REFUSED — caller is not verified. Do not share any order or amount. Verify them first.",
    };
  }

  const pending = await prisma.order.findMany({
    where: { contactId: ctx.contactId, status: "payment_pending" },
    orderBy: { placedAt: "desc" },
  });

  if (!pending.length) {
    return {
      ok: true,
      output:
        "No pending payments. Everything on this account is paid. " +
        "Coinbazzar is prepaid-only, so there is never an ongoing balance to collect.",
    };
  }

  return {
    ok: true,
    output: pending.map(describeOrder).join("\n\n"),
    sideEffect: { type: "get_pending_payment", params: { count: pending.length } },
  };
}

async function execGetFaq(args: Record<string, unknown>): Promise<ToolResult> {
  const query = String(args.query ?? "").trim();
  if (!query) return { ok: false, output: "No question supplied." };

  const terms = query.toLowerCase().split(/\s+/).filter((w) => w.length > 3);

  const entries = await prisma.knowledgeBase.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: "asc" },
  });

  // Small dataset, so a scored scan beats a search index and keeps the
  // project dependency-free.
  const scored = entries
    .map((e) => {
      const hay = `${e.title} ${e.content}`.toLowerCase();
      return { e, score: terms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0) };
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

async function execSendWhatsapp(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const purpose = String(args.purpose ?? "").trim();
  const note = args.note ? String(args.note) : null;

  // A tracking link only exists once something has shipped. Without this
  // check the agent cheerfully promises tracking for an order whose
  // payment has not even completed, and the caller waits for an SMS that
  // can never arrive.
  if (purpose === "tracking_link" && ctx.contactId) {
    const shipped = await prisma.order.findFirst({
      where: { contactId: ctx.contactId, status: { in: ["shipped", "delivered"] } },
      select: { orderId: true },
    });
    if (!shipped) {
      return {
        ok: false,
        output:
          "REFUSED — this caller has no dispatched order, so there is no tracking to send. " +
          "Tell them the order has not shipped yet and explain why (payment pending, or still processing). " +
          "Do not promise a tracking link.",
      };
    }
  }

  // Queued as a call action rather than sent from here: this project
  // owns the phone call, and a human or a separate worker owns outbound
  // messaging. The action log is what they work from.
  return {
    ok: true,
    output:
      `WhatsApp message queued (${purpose}). Tell the caller it is on its way to this number, ` +
      "and that they can reply there.",
    sideEffect: { type: "send_whatsapp", params: { purpose, note, to: ctx.callerPhone } },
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
    .update({ where: { id: ctx.callId }, data: { outcome: "callback_scheduled" } })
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

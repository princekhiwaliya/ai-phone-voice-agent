/**
 * `BodyInit` is a global in `lib.dom`, which this service deliberately
 * does not load — it is a Node server, not a browser, and pulling in DOM
 * would make `document`, `window` and friends type-check in code that
 * would crash at runtime.
 *
 * Node's own `fetch` types take their body type from `undici-types`
 * (@types/node re-exports it), so we alias the real thing rather than
 * widening to `any`. The STT clients use it only in
 * `buffer as unknown as BodyInit` casts, because @types/node 22 tightened
 * `BodyInit` to reject `Buffer`, which undici still unwraps correctly at
 * runtime.
 */
import type { BodyInit as UndiciBodyInit } from "undici-types";

declare global {
  type BodyInit = UndiciBodyInit;
}

export {};

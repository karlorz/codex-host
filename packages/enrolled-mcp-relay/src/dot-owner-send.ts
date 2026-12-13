import type { DotIdentity, DotStateStore } from "./dot-state.js";
import type { DotWebhook } from "./dot-webhook.js";

const targetFields = [
  "workspace",
  "principal",
  "session",
  "dot",
  "room",
  "bindingId",
  "subscriptionId",
  "generation",
] as const;
/** Host-owned, reviewed enrollment pin. No field comes from the CLI. */
export type DotSendTarget = Readonly<Record<(typeof targetFields)[number], string>>;
export type DotSendGrant = DotSendTarget & {
  readonly requestKey: string;
  readonly ownerAuthenticated: boolean;
  readonly entitled: boolean;
  readonly roomAttested: boolean;
  readonly consent: "one_event";
  /** Compare against this key's owner-approved content inside the trusted ledger.
   * Not a caller flag or a cue to log/transfer the proposed text. */
  readonly matchesApprovedText: (candidate: string) => boolean;
  readonly revoked: boolean;
  readonly expiresAt: number;
};
export interface DotSendLedger {
  /** Trusted server side, never from client claims. Look up a preauthorized opaque request key
   * permanently bound to this one subscription generation. Independently verify the local owner,
   * current entitlement, exact original room, consent and revocation at each phase. Serialize
   * changes with the synchronous operation; never release authority then run the operation later.
   * A missing or unavailable record must not invoke use. No implementation is enabled by default. */
  withAdmittedKey(
    key: string,
    phase: "create" | "attempt",
    use: (current: DotSendGrant) => void,
  ): void | Promise<void>;
}

type Delivery = "accepted" | "rejected" | "unknown";
const denied = () => new Error("Dot owner send was not admitted");
const summary = (s: string): Delivery => (s === "accepted" || s === "rejected" ? s : "unknown");

/** Compose only inside the trusted owner service. No credential reader, ledger source,
 * callback transport, endpoint, or environment fallback is constructed here. */
export function createDotOwnerSendClient(options: {
  target: DotSendTarget;
  ledger: DotSendLedger;
  store: DotStateStore;
  webhook: Pick<DotWebhook, "send">;
  now?: () => number;
}) {
  const { ledger, store, webhook, now = Date.now } = options;
  const target = Object.freeze({ ...options.target });
  if (
    !targetFields.every(
      (k) =>
        typeof target[k] === "string" &&
        target[k].length > 0 &&
        target[k].trim() === target[k] &&
        !/[\u0000-\u001f\u007f]/u.test(target[k]) &&
        Buffer.byteLength(target[k]) <= 256,
    ) ||
    typeof ledger?.withAdmittedKey !== "function" ||
    typeof webhook?.send !== "function"
  )
    throw denied();
  const identity: DotIdentity = { principal: target.principal, session: target.session };
  const fresh = (until: number) => {
    const at = now();
    return Number.isSafeInteger(at) && at >= 0 && Number.isSafeInteger(until) && until > at;
  };
  async function admitted<T>(
    key: string,
    text: string,
    phase: "create" | "attempt",
    action: (until: number) => T,
  ): Promise<T> {
    let box: { value: T } | undefined;
    let called = false,
      closed = false;
    try {
      const pending = ledger.withAdmittedKey(key, phase, (g) => {
        if (called || closed) return;
        called = true;
        if (
          !g ||
          !targetFields.every((k) => g[k] === target[k]) ||
          g.requestKey !== key ||
          g.ownerAuthenticated !== true ||
          g.entitled !== true ||
          g.roomAttested !== true ||
          g.consent !== "one_event" ||
          g.revoked !== false ||
          !fresh(g.expiresAt) ||
          typeof g.matchesApprovedText !== "function" ||
          g.matchesApprovedText(text) !== true ||
          !fresh(g.expiresAt)
        )
          return;
        box = { value: action(g.expiresAt) };
      });
      // A synchronous authority has released its grant as soon as its method returns.
      if (pending !== undefined) await pending;
    } catch {
      throw denied(); // Do not leak provider, URL or ledger diagnostics to the caller.
    } finally {
      closed = true;
    }
    if (!box) throw denied();
    return box.value;
  }

  return {
    async submit(input: { requestKey: string; text: string }): Promise<Delivery> {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((k) => k !== "requestKey" && k !== "text")
      )
        throw denied();
      const { requestKey, text } = input;
      if (
        typeof requestKey !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(requestKey) ||
        typeof text !== "string" ||
        text.length > 4096 ||
        Buffer.byteLength(text) > 4096 ||
        !text.trim() ||
        text.includes("\0")
      )
        throw denied();
      const subscription = () => {
        const sub = store.subscription(identity, target.bindingId);
        if (sub.id !== target.subscriptionId) throw denied();
        return sub;
      };
      // Requests are keyed by the store-approved binding and stable request key; changing the
      // content conflicts. Reading an existing non-pending outcome does not authorize a new send.
      const created = await admitted(requestKey, text, "create", () => {
        subscription();
        return store.createRequest(identity, target.bindingId, requestKey, text).delivery;
      });
      if (created !== "pending") return summary(created);
      type Attempt = { prior: Delivery } | { wire: Promise<Delivery> };
      let claimed = false;
      let attempt: Attempt;
      try {
        attempt = await admitted<Attempt>(requestKey, text, "attempt", (until) => {
          const sub = subscription();
          const intent = store.beginDelivery(identity, target.bindingId, requestKey);
          if (!intent)
            return {
              prior: summary(store.inspect(identity, target.bindingId, requestKey).delivery),
            };
          claimed = true;
          // The store has persisted 'attempted'. Do not initiate an outbound operation if the
          // grant expired during persistence. No await separates this guard from calling the sender.
          if (!fresh(Math.min(until, sub.expiresAt))) return { wire: Promise.resolve("unknown") };
          try {
            const wire = webhook
              .send(sub.url, sub.secret, sub.id, {
                eventId: intent.eventId,
                name: "codexhost.dot.requested",
                timestamp: new Date(now()).toISOString(),
                data: { bindingId: target.bindingId, requestId: requestKey },
                cursor: null,
              })
              .then(
                (r): Delivery =>
                  r?.accepted === true
                    ? "accepted"
                    : r?.accepted === false
                      ? "rejected"
                      : "unknown",
                () => "unknown" as const,
              );
            return { wire };
          } catch {
            return { wire: Promise.resolve("unknown") };
          }
        });
      } catch (error) {
        if (!claimed) throw error;
        // The authority failed after a persisted attempt. Do not re-enter the sender or
        // expose a misleading "not delivered" result; reopen reconciles attempted as unknown.
        return "unknown";
      }
      if ("prior" in attempt) return attempt.prior;
      const delivery = await attempt.wire;
      try {
        store.finishDelivery(identity, target.bindingId, requestKey, delivery);
      } catch {
        return "unknown";
      } // Never repeat an ambiguous attempt.
      return delivery;
    },
  };
}

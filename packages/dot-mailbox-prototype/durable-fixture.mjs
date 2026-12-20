import { createMailbox, MailboxError } from "./mailbox.mjs";
import { openReceiptStore } from "./receipt-store.mjs";
import { createAuthorizationBoundary } from "./authorization.mjs";
import { createEntryPoints } from "./entry-points.mjs";

export const syntheticTarget = Object.freeze({
  account: "synthetic-account",
  workspace: "synthetic-workspace",
  dot: "synthetic-dot",
  thread: "synthetic-thread",
  subscription: "synthetic-subscription",
});
const epoch = 1_000_000;
export function syntheticAllowlist() {
  return [
    ["owner", "synthetic-owner", ["grant", "revoke"]],
    ["requester", "synthetic-requester", ["create", "inspect", "dispatch", "wait"]],
    ["plugin", "synthetic-plugin", ["reply"]],
  ].map(([role, principal, operations]) => ({
    reference: role,
    role,
    principal,
    operations,
    target: { ...syntheticTarget },
    requester: "synthetic-requester",
    plugin: "synthetic-plugin",
    expiresAt: epoch + 600_000,
  }));
}

export function openDurableFixture({
  directory,
  create = false,
  now = epoch,
  delivery = "accepted",
  beforeReplace,
  allowlist = syntheticAllowlist(),
} = {}) {
  if (!Number.isSafeInteger(now) || now < epoch || !["accepted", "unknown"].includes(delivery))
    throw new MailboxError("INVALID_ARGUMENT");
  let time = now;
  const events = [];
  const store = openReceiptStore({ directory, create, beforeReplace });
  let core;
  try {
    core = createMailbox({
      mode: "offline_mock",
      store,
      clock: () => time,
      transport: {
        kind: "mock",
        deliver(destination, event) {
          events.push(structuredClone({ destination, event }));
          if (delivery === "unknown") throw new Error("Synthetic lost acknowledgment");
          return { accepted: true };
        },
      },
    });
    const auth = createAuthorizationBoundary(core, allowlist, { clock: () => time });
    const contexts = Object.fromEntries(
      ["owner", "requester", "plugin"].map((role) => [role, auth.resolve(role)]),
    );
    const binding = {
      id: "synthetic-binding",
      requester: "synthetic-requester",
      plugin: "synthetic-plugin",
      ...syntheticTarget,
      expiresAt: epoch + 600_000,
    };
    if (create) auth.mailbox.grant(contexts.owner, binding);
    return {
      mailbox: auth.mailbox,
      entries: createEntryPoints(auth.mailbox),
      contexts,
      auth,
      target: syntheticTarget,
      binding,
      request(requestId = "synthetic-request", extra = {}) {
        return {
          requestId,
          bindingId: binding.id,
          binding: { ...syntheticTarget },
          message: "Synthetic request marker",
          expiresAt: epoch + 60_000,
          ...extra,
        };
      },
      advance(milliseconds) {
        if (
          !Number.isSafeInteger(milliseconds) ||
          milliseconds < 0 ||
          !Number.isSafeInteger(time + milliseconds)
        )
          throw new MailboxError("INVALID_CLOCK");
        time += milliseconds;
      },
      events: () => structuredClone(events),
      close: () => core.close(),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

export async function runDurableFixture(document, options) {
  if (
    document?.mode !== "offline_mock" ||
    !Array.isArray(document.actions) ||
    document.actions.length > 100
  )
    throw new MailboxError("OFFLINE_ONLY");
  const f = openDurableFixture({ ...options, now: document.now, delivery: document.delivery });
  try {
    const results = [];
    for (const action of document.actions) {
      try {
        if (!action || typeof action !== "object" || Array.isArray(action))
          throw new MailboxError("INVALID_ARGUMENT");
        let value;
        if (action.surface === "cli")
          value = await f.entries.cli(f.contexts.requester, action.operation, action.input);
        else if (action.surface === "web")
          value = await f.entries.web(f.contexts.requester, action.request);
        else if (action.surface === "plugin")
          value = await f.entries.pluginReply(f.contexts.plugin, action.input);
        else if (action.surface === "owner" && action.operation === "revoke")
          value = f.mailbox.revoke(f.contexts.owner, action.input);
        else if (action.surface === "clock") {
          f.advance(action.milliseconds);
          value = { advanced: true };
        } else throw new MailboxError("UNSUPPORTED");
        results.push(
          action.surface === "web" && value.status >= 400
            ? { ok: false, error: value.body.error, value }
            : { ok: true, value },
        );
      } catch (error) {
        if (!(error instanceof MailboxError)) throw error;
        results.push({ ok: false, error: error.code });
      }
    }
    return {
      mode: "offline_mock",
      directConversationConnected: false,
      results,
      mockEvents: f.events(),
    };
  } finally {
    f.close();
  }
}

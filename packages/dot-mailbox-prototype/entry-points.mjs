import { createMailbox, MailboxError } from "./mailbox.mjs";

const requesterOperations = new Set(["create", "inspect", "dispatch", "wait"]);

export function createEntryPoints(mailbox) {
  function invoke(context, operation, input) {
    if (!requesterOperations.has(operation))
      throw new MailboxError("UNSUPPORTED", "Unknown requester operation");
    return mailbox[operation](context, input);
  }
  return {
    cli: invoke,
    async web(context, request) {
      if (!request || typeof request !== "object" || Array.isArray(request))
        return { status: 400, body: { error: "INVALID_ARGUMENT" } };
      if (request.method !== "POST") return { status: 405, body: { error: "METHOD_NOT_ALLOWED" } };
      const match = /^\/prototype\/dot-mailbox\/(create|inspect|dispatch|wait)$/u.exec(
        request.path,
      );
      if (!match) return { status: 404, body: { error: "NOT_FOUND" } };
      try {
        const body = await invoke(context, match[1], request.body);
        return { status: 200, body };
      } catch (error) {
        if (!(error instanceof MailboxError)) throw error;
        return { status: 400, body: { error: error.code } };
      }
    },
    pluginReply(context, input) {
      return mailbox.reply(context, input);
    },
  };
}

export function createSyntheticFixture({ now = 1_000_000, delivery = "accepted" } = {}) {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > 8_640_000_000_000_000 - 600_000 ||
    !["accepted", "unknown"].includes(delivery)
  ) {
    throw new MailboxError("INVALID_ARGUMENT", "Invalid synthetic fixture");
  }
  let time = now;
  const events = [];
  const contexts = {
    owner: { principal: "synthetic-owner", role: "owner" },
    requester: { principal: "synthetic-requester", role: "requester" },
    plugin: { principal: "synthetic-plugin", role: "plugin" },
    stranger: { principal: "synthetic-stranger", role: "requester" },
  };
  const target = {
    account: "synthetic-account",
    workspace: "synthetic-workspace",
    dot: "synthetic-dot",
    thread: "synthetic-thread",
    subscription: "synthetic-subscription",
  };
  const binding = {
    id: "synthetic-binding",
    requester: contexts.requester.principal,
    plugin: contexts.plugin.principal,
    ...target,
    expiresAt: time + 600_000,
  };
  const mailbox = createMailbox({
    mode: "offline_mock",
    clock: () => time,
    transport: {
      kind: "mock",
      async deliver(destination, event) {
        events.push(structuredClone({ destination, event }));
        if (delivery === "unknown") throw new Error("Synthetic lost acknowledgment");
        return { accepted: true };
      },
    },
  });
  mailbox.grant(contexts.owner, binding);
  return {
    mailbox,
    entries: createEntryPoints(mailbox),
    contexts,
    target,
    binding,
    events() {
      return structuredClone(events);
    },
    advance(milliseconds) {
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
        throw new MailboxError("INVALID_ARGUMENT", "Invalid clock advance");
      if (time + milliseconds > 8_640_000_000_000_000 - 600_000)
        throw new MailboxError("INVALID_ARGUMENT", "Clock exceeds supported range");
      time += milliseconds;
    },
    request(requestId = "synthetic-request", extra = {}) {
      return {
        requestId,
        bindingId: binding.id,
        binding: { ...target },
        message: "Synthetic request marker",
        expiresAt: now + 60_000,
        ...extra,
      };
    },
  };
}

export async function runFixture(document) {
  if (
    document?.mode !== "offline_mock" ||
    !Array.isArray(document.actions) ||
    document.actions.length > 100
  ) {
    throw new MailboxError("OFFLINE_ONLY", "Expected a bounded offline_mock action document");
  }
  const fixture = createSyntheticFixture({ now: document.now, delivery: document.delivery });
  const results = [];
  for (const action of document.actions) {
    try {
      if (!action || typeof action !== "object" || Array.isArray(action))
        throw new MailboxError("INVALID_ARGUMENT");
      let value;
      if (action.surface === "clock") {
        fixture.advance(action.milliseconds);
        value = { advanced: true };
      } else if (action.surface === "cli") {
        value = await fixture.entries.cli(
          fixture.contexts.requester,
          action.operation,
          action.input,
        );
      } else if (action.surface === "web") {
        value = await fixture.entries.web(fixture.contexts.requester, action.request);
      } else if (action.surface === "plugin") {
        value = await fixture.entries.pluginReply(fixture.contexts.plugin, action.input);
      } else if (action.surface === "owner" && action.operation === "revoke") {
        value = fixture.mailbox.revoke(fixture.contexts.owner, action.input);
      } else {
        throw new MailboxError("UNSUPPORTED", "Unknown fixture action");
      }
      if (action.surface === "web" && value.status >= 400)
        results.push({ ok: false, error: value.body.error, value });
      else results.push({ ok: true, value });
    } catch (error) {
      if (!(error instanceof MailboxError)) throw error;
      results.push({ ok: false, error: error.code });
    }
  }
  return {
    mode: "offline_mock",
    directConversationConnected: false,
    results,
    mockEvents: fixture.events(),
  };
}

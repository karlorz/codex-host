import { randomUUID } from "node:crypto";
import {
  equal,
  fields,
  hash,
  identifier,
  requireValue,
  text,
  validateConfig,
} from "./primitives.mjs";
import { openStore } from "./store.mjs";
import { callbackUrl, createTransport, signingKey } from "./transport.mjs";

const EVENT = "codexhost.dot.requested";
const HOUR = 3600000;
const WEEK = 7 * 24 * HOUR;

export function openConnector({
  config,
  directory,
  clock = Date.now,
  transport = createTransport(),
}) {
  config = validateConfig(config, clock());
  const configDigest = hash([
    config.scope,
    hash(config.ownerToken),
    hash(config.pluginToken),
    config.expiresAt,
  ]);
  const bindingId = `local_${hash(config.scope).slice(0, 32)}`;
  const store = openStore(directory, {
    version: 1,
    configDigest,
    bindingId,
    generation: randomUUID(),
    lastNow: clock(),
    expiresAt: config.expiresAt,
    revoked: false,
    subscription: null,
    requests: [],
  });
  let verifying = false;
  let closed = false;
  const inFlight = new Map();

  function sweep() {
    requireValue(!closed, "Connector closed");
    const now = clock();
    return store.update((s) => {
      requireValue(now >= s.lastNow, "Clock moved backwards");
      s.lastNow = now;
      const ended = s.revoked || now >= s.expiresAt;
      for (const [controller, expiresAt] of inFlight) {
        if (ended || now >= expiresAt) controller.abort();
      }
      if (ended && s.subscription) {
        delete s.subscription.secret;
        s.subscription.active = false;
      }
      for (const r of s.requests) {
        if (ended || now >= r.expiresAt) {
          r.state = s.revoked ? "revoked" : "expired";
          delete r.text;
          delete r.reply;
        }
      }
      s.requests = s.requests.filter((r) => now < r.expiresAt + WEEK);
      return s;
    });
  }

  function active(s) {
    requireValue(!s.revoked && clock() < s.expiresAt, "Binding revoked or expired");
  }

  function role(auth, expected) {
    const token = expected === "owner" ? config.ownerToken : config.pluginToken;
    requireValue(equal(auth, token), "Unauthorized");
  }

  function status(auth) {
    role(auth, "owner");
    const s = sweep();
    return {
      mode: "local-development",
      directConversationConnected: false,
      exactRoom: "unverified",
      bindingId,
      generation: s.generation,
      revoked: s.revoked,
      expiresAt: s.expiresAt,
      subscriptionId: s.subscription?.active ? s.subscription.id : null,
    };
  }

  function liveSubscription(s) {
    active(s);
    requireValue(s.subscription?.active, "No verified subscription");
    return s.subscription;
  }

  async function subscribe(auth, params) {
    role(auth, "plugin");
    fields(params, ["name", "arguments", "delivery", "cursor"]);
    fields(params.arguments, ["bindingId"]);
    fields(params.delivery, ["mode", "url", "secret"]);
    requireValue(
      params.name === EVENT &&
        params.arguments.bindingId === bindingId &&
        params.delivery.mode === "webhook" &&
        params.cursor == null,
    );
    const url = callbackUrl(params.delivery.url).href;
    signingKey(params.delivery.secret);
    const s = sweep();
    active(s);
    const id = `sub_${hash([configDigest, url, EVENT, bindingId]).slice(0, 40)}`;
    if (s.subscription) {
      requireValue(
        s.subscription.id === id && equal(s.subscription.secret, params.delivery.secret),
        "Destination or signing key changed; a new owner-approved binding is required",
      );
      if (s.subscription.active && clock() < s.subscription.verifiedUntil) {
        return {
          id,
          refreshBefore: new Date(s.expiresAt).toISOString(),
          cursor: null,
          truncated: false,
        };
      }
    }
    requireValue(!verifying, "Verification already in progress");
    verifying = true;
    const sub = { id, url, secret: params.delivery.secret, active: false, verifiedUntil: 0 };
    const controller = new AbortController();
    inFlight.set(controller, s.expiresAt);
    try {
      const challenge = randomUUID();
      const result = await transport(
        sub,
        { type: "verification", challenge },
        clock(),
        controller.signal,
      );
      requireValue(
        result.status >= 200 &&
          result.status < 300 &&
          equal(JSON.parse(result.body).challenge, challenge),
        "Callback verification failed",
      );
      const current = sweep();
      active(current);
      store.update((state) => {
        state.subscription = { ...sub, active: true, verifiedUntil: clock() + 60000 };
      });
      return {
        id,
        refreshBefore: new Date(current.expiresAt).toISOString(),
        cursor: null,
        truncated: false,
      };
    } catch {
      throw new Error("Callback verification failed");
    } finally {
      inFlight.delete(controller);
      verifying = false;
    }
  }

  function revoke(auth, expectedRole = "owner", subscriptionId) {
    role(auth, expectedRole);
    const s = sweep();
    if (expectedRole === "plugin")
      requireValue(subscriptionId === s.subscription?.id, "Unknown subscription");
    store.update((state) => {
      state.revoked = true;
    });
    sweep();
    return {};
  }

  function create(auth, input) {
    role(auth, "owner");
    fields(input, ["requestId", "bindingId", "generation", "subscriptionId", "text", "expiresAt"]);
    requireValue(identifier(input.requestId) && text(input.text));
    const s = sweep();
    const sub = liveSubscription(s);
    requireValue(
      input.bindingId === bindingId &&
        input.generation === s.generation &&
        input.subscriptionId === sub.id,
      "Binding mismatch",
    );
    requireValue(
      Number.isSafeInteger(input.expiresAt) &&
        input.expiresAt > clock() &&
        input.expiresAt <= s.expiresAt,
      "Invalid request expiry",
    );
    const fingerprint = hash([bindingId, s.generation, sub.id, input.text, input.expiresAt]);
    const prior = s.requests.find((r) => r.requestId === input.requestId);
    if (prior) {
      requireValue(prior.fingerprint === fingerprint, "Request id conflict");
      return prior;
    }
    requireValue(s.requests.length < 100, "Local trial request limit reached");
    const record = {
      ...input,
      fingerprint,
      eventId: `evt_${randomUUID()}`,
      createdAt: clock(),
      state: "pending",
    };
    return store.update((state) => {
      state.requests.push(record);
      return record;
    });
  }

  function inspect(auth, input) {
    role(auth, "owner");
    fields(input, ["requestId"]);
    requireValue(identifier(input.requestId));
    const r = sweep().requests.find((r) => r.requestId === input.requestId);
    requireValue(r, "Unknown request");
    const { fingerprint: _fingerprint, replyFingerprint: _replyFingerprint, ...receipt } = r;
    return receipt;
  }

  async function dispatch(auth, input) {
    role(auth, "owner");
    const r = inspect(auth, input);
    const s = sweep();
    const sub = liveSubscription(s);
    if (r.state !== "pending") return inspect(auth, input);
    // This commit precedes the network call. Any interruption is delivery_unknown, never retried.
    store.update((state) => {
      state.requests.find((q) => q.requestId === r.requestId).state = "delivery_unknown";
    });
    const event = {
      eventId: r.eventId,
      name: EVENT,
      timestamp: new Date(r.createdAt).toISOString(),
      data: {
        requestId: r.requestId,
        bindingId,
        generation: s.generation,
        subscriptionId: sub.id,
        text: r.text,
        expiresAt: r.expiresAt,
      },
      cursor: null,
    };
    let accepted = false;
    const controller = new AbortController();
    inFlight.set(controller, r.expiresAt);
    try {
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(Math.max(1, r.expiresAt - clock())),
      ]);
      const result = await transport(sub, event, clock(), signal);
      accepted = result.status >= 200 && result.status < 300;
    } catch {
      /* Lost acknowledgement remains unknown, with zero automatic resends. */
    } finally {
      inFlight.delete(controller);
    }
    sweep();
    store.update((state) => {
      const current = state.requests.find((q) => q.requestId === r.requestId);
      if (current?.state === "delivery_unknown" && accepted) current.state = "accepted";
    });
    return inspect(auth, input);
  }

  function reply(auth, input) {
    role(auth, "plugin");
    fields(input, [
      "requestId",
      "eventId",
      "bindingId",
      "generation",
      "subscriptionId",
      "replyId",
      "text",
    ]);
    requireValue(identifier(input.requestId) && identifier(input.replyId) && text(input.text));
    const s = sweep();
    const sub = liveSubscription(s);
    const r = s.requests.find((q) => q.requestId === input.requestId);
    requireValue(
      r &&
        ["accepted", "delivery_unknown", "replied"].includes(r.state) &&
        input.bindingId === bindingId &&
        input.generation === s.generation &&
        input.subscriptionId === sub.id &&
        input.eventId === r.eventId,
      "Reply scope mismatch",
    );
    const fingerprint = hash([input.replyId, input.text]);
    requireValue(!r.replyFingerprint || r.replyFingerprint === fingerprint, "Reply id conflict");
    store.update((state) => {
      const current = state.requests.find((q) => q.requestId === input.requestId);
      current.replyFingerprint = fingerprint;
      current.reply = { replyId: input.replyId, text: input.text };
      current.state = "replied";
    });
    return { requestId: r.requestId, eventId: r.eventId, replyId: input.replyId, state: "replied" };
  }

  async function mcp(auth, method, params = {}) {
    role(auth, "plugin");
    const s = sweep();
    active(s);
    switch (method) {
      case "initialize":
        requireValue(
          ["2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion),
          "Unsupported MCP version",
        );
        return {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {}, events: {} },
          serverInfo: { name: "codexhost-dot-local-development", version: "0.1.0" },
        };
      case "notifications/initialized":
      case "ping":
        return {};
      case "events/list":
        return {
          events: [
            {
              name: EVENT,
              description: "A local development request; destination unverified",
              delivery: ["webhook"],
              inputSchema: {
                type: "object",
                properties: { bindingId: { type: "string", const: bindingId } },
                required: ["bindingId"],
                additionalProperties: false,
              },
              payloadSchema: {
                type: "object",
                properties: Object.fromEntries(
                  [
                    "requestId",
                    "bindingId",
                    "generation",
                    "subscriptionId",
                    "text",
                    "expiresAt",
                  ].map((k) => [k, { type: k === "expiresAt" ? "integer" : "string" }]),
                ),
                required: [
                  "requestId",
                  "bindingId",
                  "generation",
                  "subscriptionId",
                  "text",
                  "expiresAt",
                ],
                additionalProperties: false,
              },
            },
          ],
        };
      case "events/subscribe":
        return subscribe(auth, params);
      case "events/unsubscribe":
        fields(params, ["id"]);
        return revoke(auth, "plugin", params.id);
      case "tools/list":
        return {
          tools: [
            {
              name: "dot_reply",
              description: "Return one reply for a matching local development request",
              inputSchema: {
                type: "object",
                properties: Object.fromEntries(
                  [
                    "requestId",
                    "eventId",
                    "bindingId",
                    "generation",
                    "subscriptionId",
                    "replyId",
                    "text",
                  ].map((k) => [k, { type: "string" }]),
                ),
                required: [
                  "requestId",
                  "eventId",
                  "bindingId",
                  "generation",
                  "subscriptionId",
                  "replyId",
                  "text",
                ],
                additionalProperties: false,
              },
            },
          ],
        };
      case "tools/call":
        fields(params, ["name", "arguments"]);
        requireValue(params.name === "dot_reply", "Unknown tool");
        return { content: [{ type: "text", text: JSON.stringify(reply(auth, params.arguments)) }] };
      default:
        throw new Error("Unknown method");
    }
  }

  try {
    sweep();
  } catch (error) {
    store.close();
    throw error;
  }
  return {
    status,
    create,
    inspect,
    dispatch,
    revoke,
    mcp,
    sweep,
    authenticate: (token) =>
      equal(token, config.ownerToken)
        ? "owner"
        : equal(token, config.pluginToken)
          ? "plugin"
          : null,
    close() {
      if (!closed) {
        for (const controller of inFlight.keys()) controller.abort();
        closed = true;
        store.close();
      }
    },
  };
}

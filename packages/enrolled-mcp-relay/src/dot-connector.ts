import type { KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { bindListeningPort } from "./listen.js";
import {
  DotStateError,
  DotStateStore,
  type DotIdentity,
  type DotSubscription,
} from "./dot-state.js";
import { sha256Hex } from "./secret.js";
import { createDotWebhook, type DotWebhook } from "./dot-webhook.js";

const EVENT = "codexhost.dot.requested";
const objectSchema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const stringSchema = { type: "string", minLength: 1, maxLength: 4096 };
const idSchema = { type: "string", minLength: 1, maxLength: 128 };
const tools = [
  {
    name: "dot_pair",
    description: "Redeem an owner-issued pairing challenge for this authenticated session.",
    inputSchema: objectSchema({ challenge: { ...idSchema } }, ["challenge"]),
  },
  {
    name: "dot_read_request",
    description: "Read one authorized request matching this binding and event.",
    inputSchema: objectSchema({ bindingId: idSchema, requestId: idSchema, eventId: idSchema }, [
      "bindingId",
      "requestId",
      "eventId",
    ]),
  },
  {
    name: "dot_reply",
    description: "Return one correlated reply to the authorized CodexHost request.",
    inputSchema: objectSchema(
      {
        bindingId: idSchema,
        requestId: idSchema,
        eventId: idSchema,
        text: stringSchema,
      },
      ["bindingId", "requestId", "eventId", "text"],
    ),
  },
];

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid input");
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > 4096) {
    throw new Error("Invalid text");
  }
  return value;
}

function fields(value: unknown, names: string[]): Record<string, unknown> {
  const result = record(value);
  if (Object.keys(result).some((key) => !names.includes(key))) throw new Error("Unknown field");
  return result;
}

function mcpFields(value: unknown, names: string[]): Record<string, unknown> {
  // MCP clients attach optional request metadata. It is not authenticated session or tool input.
  const { _meta, ...operation } = record(value);
  if (_meta !== undefined) record(_meta);
  return fields(operation, names);
}

function identity(value: DotIdentity | undefined): DotIdentity {
  if (!value) throw new Error("Authentication required");
  return { principal: text(value.principal), session: text(value.session) };
}

function write(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16 * 1024) throw new Error("Body too large");
    chunks.push(buffer);
  }
  return record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

export interface DotConnectorOptions {
  enabled?: boolean;
  directory: string;
  port?: number;
  // Adapters must validate credentials, scopes and entitlement independently of session metadata.
  authenticateMcp: (
    request: IncomingMessage,
  ) => DotIdentity | undefined | Promise<DotIdentity | undefined>;
  authenticateOwner: (
    request: IncomingMessage,
  ) => DotIdentity | undefined | Promise<DotIdentity | undefined>;
  webhook?: DotWebhook;
  /** Optional, caller-owned key dedicated to short-lived unsubscribe replay proofs. */
  unsubscribeReplayKey?: KeyObject;
}

/** An explicit, loopback-only connector for an approved isolated transport trial. */
export async function startDotConnector(options: DotConnectorOptions): Promise<{
  port: number;
  close(): Promise<void>;
}> {
  if (options.enabled !== true) throw new Error("Dot connector is disabled");
  const store = new DotStateStore(options.directory, Date.now, options.unsubscribeReplayKey);
  const webhook = options.webhook ?? createDotWebhook();
  let closing = false;
  const active = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    if (closing) {
      write(response, 503, { error: "Connector closing" });
      return;
    }
    const operation = handle(request, response).catch(() => {
      if (!response.headersSent) write(response, 400, { error: "Request refused" });
      else response.destroy();
    });
    active.add(operation);
    void operation.finally(() => active.delete(operation));
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  try {
    const port = await bindListeningPort(server, options.port ?? 0, "127.0.0.1");
    return {
      port,
      close: async () => {
        closing = true;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await Promise.allSettled([...active]);
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Browser UI requires a separately reviewed same-origin Host adapter.
    if (request.method !== "POST" || request.headers.origin) {
      write(response, 403, { error: "Request refused" });
      return;
    }
    const path = request.url;
    if (path !== "/mcp" && !path?.startsWith("/local/dot/")) {
      write(response, 404, { error: "Not found" });
      return;
    }
    let caller: DotIdentity;
    try {
      caller = identity(
        await (path === "/mcp"
          ? options.authenticateMcp(request)
          : options.authenticateOwner(request)),
      );
    } catch {
      write(response, 401, { error: "Authentication required" });
      return;
    }
    const input = await body(request);
    if (path !== "/mcp") {
      write(response, 200, await local(path!, caller, input));
      return;
    }
    if (
      input.jsonrpc === "2.0" &&
      input.method === "notifications/initialized" &&
      input.id === undefined
    ) {
      response.writeHead(202);
      response.end();
      return;
    }
    const id = input.id;
    if (
      input.jsonrpc !== "2.0" ||
      (typeof id !== "string" && typeof id !== "number") ||
      typeof input.method !== "string"
    ) {
      write(response, 400, { error: "Invalid JSON-RPC request" });
      return;
    }
    try {
      const result = await mcp(caller, input.method, input.params ?? {});
      write(response, 200, { jsonrpc: "2.0", id, result });
    } catch {
      write(response, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Dot operation refused" },
      });
    }
  }

  async function mcp(caller: DotIdentity, method: string, raw: unknown): Promise<unknown> {
    if (method === "initialize") {
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {}, events: {} },
        serverInfo: { name: "codexhost-dot-trial", version: "0.0.0" },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools };
    if (method === "events/list") {
      return {
        events: [
          {
            name: EVENT,
            description: "A request from the owner-paired CodexHost binding.",
            delivery: ["webhook"],
            inputSchema: objectSchema({ bindingId: stringSchema }, ["bindingId"]),
            payloadSchema: objectSchema({ bindingId: stringSchema, requestId: stringSchema }, [
              "bindingId",
              "requestId",
            ]),
          },
        ],
      };
    }
    if (method === "events/subscribe" || method === "events/unsubscribe") {
      const params = mcpFields(raw, ["name", "arguments", "delivery", "cursor", "ttlMs"]);
      if (params.name !== EVENT || (params.cursor !== undefined && params.cursor !== null)) {
        throw new Error("Unsupported event");
      }
      const bindingId = text(fields(params.arguments, ["bindingId"]).bindingId);
      const delivery = fields(params.delivery, ["mode", "url", "secret"]);
      if (delivery.mode !== "webhook") throw new Error("Unsupported delivery");
      const url = text(delivery.url);
      const subscriptionId = sha256Hex(JSON.stringify([caller.principal, url, EVENT, bindingId]));
      if (method === "events/unsubscribe") {
        store.unsubscribe(caller, bindingId, subscriptionId, url);
        return {};
      }
      const ttl = params.ttlMs === undefined || params.ttlMs === null ? 3_600_000 : params.ttlMs;
      if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) {
        throw new Error("Invalid lifetime");
      }
      const secret = text(delivery.secret);
      const bindingExpiresAt = store.bindingExpiry(caller, bindingId);
      let existing: DotSubscription | undefined;
      try {
        existing = store.subscription(caller, bindingId);
      } catch (error) {
        // A missing or expired subscription needs fresh callback verification.
        if (!(error instanceof DotStateError) || error.code !== "DENIED") throw error;
      }
      if (
        existing &&
        (existing.id !== subscriptionId || existing.url !== url || existing.secret !== secret)
      ) {
        throw new Error("Callback changes require a new pairing");
      }
      if (!existing) await webhook.verify(url, secret, subscriptionId);
      const expiresAt = Math.min(bindingExpiresAt, Date.now() + Math.min(ttl, 3_600_000));
      store.attachSubscription(caller, bindingId, { id: subscriptionId, url, secret, expiresAt });
      return {
        id: subscriptionId,
        refreshBefore: new Date(expiresAt).toISOString(),
        cursor: null,
        truncated: false,
      };
    }
    if (method === "tools/call") {
      const params = mcpFields(raw, ["name", "arguments"]);
      const args = record(params.arguments);
      let result: unknown;
      if (params.name === "dot_pair") {
        result = store.redeemPairing(caller, text(fields(args, ["challenge"]).challenge));
      } else {
        const names = ["bindingId", "requestId", "eventId"];
        if (params.name === "dot_reply") names.push("text");
        fields(args, names);
        const bindingId = text(args.bindingId);
        const requestId = text(args.requestId);
        const eventId = text(args.eventId);
        if (params.name === "dot_read_request") {
          result = store.readRequest(caller, bindingId, requestId, eventId);
        } else if (params.name === "dot_reply") {
          result = store.reply(caller, bindingId, requestId, eventId, text(args.text));
        } else throw new Error("Unknown tool");
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
    throw new Error("Unsupported method");
  }

  async function local(
    path: string,
    caller: DotIdentity,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    if (path === "/local/dot/pair") {
      fields(input, []);
      return store.createPairing(caller);
    }
    const names = ["bindingId"];
    if (path !== "/local/dot/revoke") names.push("requestId");
    if (path === "/local/dot/create") names.push("text");
    fields(input, names);
    const bindingId = text(input.bindingId);
    if (path === "/local/dot/revoke") {
      store.revoke(caller, bindingId);
      return { revoked: true };
    }
    const requestId = text(input.requestId);
    if (path === "/local/dot/create") {
      return store.createRequest(caller, bindingId, requestId, text(input.text));
    }
    if (path === "/local/dot/inspect") return store.inspect(caller, bindingId, requestId);
    if (path !== "/local/dot/send") throw new Error("Unknown operation");
    const subscription = store.subscription(caller, bindingId);
    const intent = store.beginDelivery(caller, bindingId, requestId);
    if (intent) {
      let outcome: "accepted" | "rejected" | "unknown" = "unknown";
      try {
        const result = await webhook.send(subscription.url, subscription.secret, subscription.id, {
          eventId: intent.eventId,
          name: EVENT,
          timestamp: new Date().toISOString(),
          data: { bindingId, requestId },
          cursor: null,
        });
        outcome = result.accepted ? "accepted" : "rejected";
      } catch {
        outcome = "unknown";
      }
      store.finishDelivery(caller, bindingId, requestId, outcome);
    }
    return store.inspect(caller, bindingId, requestId);
  }
}

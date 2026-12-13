import { createSecretKey, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { startDotConnector } from "../src/dot-connector.js";
import type { DotWebhook } from "../src/dot-webhook.js";

const trusted = { principal: "service-account-a", session: "intended-session-a" };

async function fixture(
  webhook: DotWebhook,
  requestMeta?: Record<string, unknown>,
  replayKey?: KeyObject,
) {
  const directory = mkdtempSync(join(tmpdir(), "dot-endpoint-"));
  const connector = await startDotConnector({
    enabled: true,
    directory,
    ...(replayKey ? { unsubscribeReplayKey: replayKey } : {}),
    authenticateMcp: (request) => {
      if (request.headers.authorization === "Bearer plugin-fixture") return trusted;
      if (request.headers.authorization === "Bearer other-session-fixture") {
        return { ...trusted, session: "another-authenticated-session" };
      }
      if (request.headers.authorization === "Bearer other-principal-fixture") {
        return { ...trusted, principal: "another-authenticated-principal" };
      }
      return undefined;
    },
    authenticateOwner: (request) =>
      request.headers.authorization === "Bearer owner-fixture" ? trusted : undefined,
    webhook,
  });
  const call = async (path: string, input: unknown, token = "owner-fixture") => {
    const response = await fetch(`http://127.0.0.1:${connector.port}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  const rpc = async (method: string, params = {}) =>
    call(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method, params: { _meta: requestMeta, ...params } },
      "plugin-fixture",
    );
  const pair = async () => {
    const challenge = await call("/local/dot/pair", {});
    const redeemed = await rpc("tools/call", {
      name: "dot_pair",
      arguments: { challenge: challenge.body.challenge },
    });
    expect(redeemed.body.result?.structuredContent.bindingId).toEqual(expect.any(String));
    const bindingId = redeemed.body.result.structuredContent.bindingId;
    const subscription = await rpc("events/subscribe", {
      name: "codexhost.dot.requested",
      arguments: { bindingId },
      delivery: {
        mode: "webhook",
        url: "https://callback.example/fixture",
        secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
      },
    });
    expect(subscription.body.error).toBeUndefined();
    return bindingId;
  };
  return {
    call,
    rpc,
    pair,
    close: async () => {
      await connector.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe("isolated Dot connector endpoint", () => {
  it("stays disabled by default before creating storage", async () => {
    await expect(
      startDotConnector({
        directory: "/must-not-create-dot-fixture",
        authenticateMcp: () => trusted,
        authenticateOwner: () => trusted,
      }),
    ).rejects.toThrow("disabled");
  });

  it("refuses missing authentication and exposes only scoped Dot operations", async () => {
    const f = await fixture({
      verify: async () => {},
      send: async () => ({ accepted: true, status: 202 }),
    });
    try {
      expect((await f.call("/local/dot/pair", {}, "wrong")).status).toBe(401);
      const listed = await f.rpc("tools/list");
      expect(listed.body.result.tools.map((tool: any) => tool.name)).toEqual([
        "dot_pair",
        "dot_read_request",
        "dot_reply",
      ]);
      const denied = await f.rpc("tools/call", { name: "thread_send", arguments: {} });
      expect(denied.body.error).toBeDefined();
    } finally {
      await f.close();
    }
  });

  it("records receipt and correlated reply independently with one delivery across duplicate sends", async () => {
    const events: any[] = [];
    const f = await fixture(
      {
        verify: async () => {},
        send: async (_url, _secret, _id, event) => {
          events.push(event);
          return { accepted: true, status: 202 };
        },
      },
      { "openai/locale": "en", "openai/session": "opaque-client-hint" },
    );
    try {
      const bindingId = await f.pair();
      await f.call("/local/dot/create", { bindingId, requestId: "r1", text: "one benign marker" });
      const first = await f.call("/local/dot/send", { bindingId, requestId: "r1" });
      expect(first.body.delivery).toBe("accepted");
      expect(first.body.directConversationConnected).toBe(false);
      await f.call("/local/dot/send", { bindingId, requestId: "r1" });
      expect(events).toHaveLength(1);
      expect(events[0].data).toEqual({ bindingId, requestId: "r1" });
      const read = await f.rpc("tools/call", {
        name: "dot_read_request",
        arguments: { bindingId, requestId: "r1", eventId: events[0].eventId },
      });
      expect(read.body.result.structuredContent.text).toBe("one benign marker");
      const reply = await f.rpc("tools/call", {
        name: "dot_reply",
        arguments: {
          bindingId,
          requestId: "r1",
          eventId: events[0].eventId,
          text: "correlated fixture reply",
        },
      });
      expect(reply.body.result.structuredContent.received).toBe(true);
      const receipt = await f.call("/local/dot/inspect", { bindingId, requestId: "r1" });
      expect(receipt.body.reply).toBe("correlated fixture reply");
      await f.call("/local/dot/revoke", { bindingId });
      const terminal = await f.call("/local/dot/inspect", { bindingId, requestId: "r1" });
      expect(terminal.body.text).toBeUndefined();
      expect(terminal.body.reply).toBeUndefined();
      expect((await f.call("/local/dot/send", { bindingId, requestId: "r1" })).status).toBe(400);
    } finally {
      await f.close();
    }
  });

  it("authorizes subscriptions before callbacks and refreshes the same callback idempotently", async () => {
    let verifications = 0;
    const f = await fixture({
      verify: async () => {
        verifications += 1;
      },
      send: async () => ({ accepted: true, status: 202 }),
    });
    try {
      const subscribe = (bindingId: string, secretByte = 7) =>
        f.rpc("events/subscribe", {
          name: "codexhost.dot.requested",
          arguments: { bindingId },
          delivery: {
            mode: "webhook",
            url: "https://callback.example/fixture",
            secret: `whsec_${Buffer.alloc(32, secretByte).toString("base64")}`,
          },
        });
      expect((await subscribe("unowned-binding")).body.error).toBeDefined();
      expect(verifications).toBe(0);
      const bindingId = await f.pair();
      expect(verifications).toBe(1);
      expect((await subscribe(bindingId)).body.error).toBeUndefined();
      expect(verifications).toBe(1);
      expect((await subscribe(bindingId, 8)).body.error).toBeDefined();
      expect(verifications).toBe(1);
    } finally {
      await f.close();
    }
  });

  it("does not treat MCP metadata as authentication, owner input, or tool arguments", async () => {
    const f = await fixture({
      verify: async () => {},
      send: async () => ({ accepted: true, status: 202 }),
    });
    try {
      const offer = await f.call("/local/dot/pair", {});
      const args = { challenge: offer.body.challenge };
      const meta = { "openai/subject": trusted.principal, "openai/session": trusted.session };
      const params = { name: "dot_pair", arguments: args, _meta: meta };
      const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
      expect((await f.call("/mcp", rpc, "wrong")).status).toBe(401);
      expect((await f.call("/mcp", rpc, "other-session-fixture")).body.error).toBeDefined();
      expect((await f.call("/local/dot/pair", { _meta: meta })).status).toBe(400);
      for (const malformed of [
        { ...params, _meta: null },
        { ...params, _meta: [] },
        { ...params, session: trusted.session },
        { ...params, arguments: { ...args, _meta: meta } },
      ]) {
        expect((await f.rpc("tools/call", malformed)).body.error).toBeDefined();
      }
      expect((await f.rpc("tools/call", params)).body.result?.structuredContent.bindingId).toEqual(
        expect.any(String),
      );
    } finally {
      await f.close();
    }
  });

  it("only stops delivery for the matching authenticated unsubscribe, even with MCP metadata", async () => {
    let deliveries = 0;
    const f = await fixture(
      {
        verify: async () => {},
        send: async () => {
          deliveries++;
          return { accepted: true, status: 202 };
        },
      },
      undefined,
      createSecretKey(Buffer.alloc(32, 1)),
    );
    try {
      const bindingId = await f.pair();
      const params = {
        name: "codexhost.dot.requested",
        arguments: { bindingId },
        delivery: { mode: "webhook", url: "https://callback.example/fixture" },
        _meta: { "openai/session": trusted.session },
      };
      const method = "events/unsubscribe";
      const checkMismatches = async () => {
        for (const token of ["other-session-fixture", "other-principal-fixture"]) {
          const response = await f.call("/mcp", { jsonrpc: "2.0", id: 2, method, params }, token);
          expect(response.body.error).toBeDefined();
        }
        for (const mismatch of [
          {
            ...params,
            delivery: { ...params.delivery, url: "https://callback.example/different" },
          },
          { ...params, name: "another.event" },
          { ...params, arguments: { bindingId: "another-binding" } },
        ]) {
          expect((await f.rpc(method, mismatch)).body.error).toBeDefined();
        }
      };
      await checkMismatches();

      const before = { bindingId, requestId: "before" };
      const pending = { bindingId, requestId: "pending" };
      for (const request of [before, pending]) {
        expect((await f.call("/local/dot/create", { ...request, text: "fixture" })).status).toBe(
          200,
        );
      }
      expect((await f.call("/local/dot/send", before)).body.delivery).toBe("accepted");
      expect(deliveries).toBe(1);

      expect((await f.rpc(method, params)).body.result).toEqual({});
      await checkMismatches();
      expect((await f.rpc(method, params)).body.result).toEqual({});
      expect((await f.call("/local/dot/inspect", pending)).body).toMatchObject({
        revoked: true,
        directConversationConnected: false,
      });
      expect((await f.call("/local/dot/send", pending)).status).toBe(400);
      expect(deliveries).toBe(1);
    } finally {
      await f.close();
    }
  });

  it("preserves ambiguous delivery without automatic resend", async () => {
    const events: unknown[] = [];
    const f = await fixture({
      verify: async () => {},
      send: async (...args) => {
        events.push(args);
        throw new Error("lost acknowledgement");
      },
    });
    try {
      const bindingId = await f.pair();
      await f.call("/local/dot/create", { bindingId, requestId: "r1", text: "fixture" });
      expect((await f.call("/local/dot/send", { bindingId, requestId: "r1" })).body.delivery).toBe(
        "unknown",
      );
      expect((await f.call("/local/dot/send", { bindingId, requestId: "r1" })).body.delivery).toBe(
        "unknown",
      );
      expect(events).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
});

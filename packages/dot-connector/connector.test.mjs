import assert from "node:assert/strict";
import { request } from "node:http";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openConnector } from "./connector.mjs";
import { listenLocal } from "./server.mjs";
import { echoTransport, harness, tlsReceiver, verifySignature } from "./test-helpers.mjs";
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;

test("real HTTP MCP client, signed TLS verification/event, correlated reply, reload and revoke", async (t) => {
  const receiver = await tlsReceiver(t);
  const h = await harness(t, { transport: receiver.transport });
  const client = new Client({ name: "local-fixture", version: "1" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${h.server.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${h.config.pluginToken}` } },
    }),
  );
  t.after(() => client.close());
  assert.equal((await client.listTools()).tools[0].name, "dot_reply");
  const events = (await h.mcp("events/list")).body.result.events;
  assert.equal(events[0].name, "codexhost.dot.requested");
  assert.equal(h.status.directConversationConnected, false);
  const subscriptionId = (await h.subscribe(receiver.url)).body.result.id;
  assert.equal((await h.subscribe(receiver.url)).body.result.id, subscriptionId);
  assert.equal(receiver.calls.length, 1, "cached verify does not resend challenge");
  const created = (await h.create(subscriptionId)).body;
  assert.equal((await h.create(subscriptionId)).body.eventId, created.eventId);
  assert.equal((await h.post("/local/dispatch", { requestId: "request1" })).body.state, "accepted");
  const wire = receiver.calls[1].event;
  assert.equal(wire.data.text, "! Continue this synthetic test");
  assert.equal(wire.data.generation, h.status.generation);
  receiver.calls.forEach((call) => verifySignature(call, h.secret));
  const args = { ...wire.data, eventId: wire.eventId, replyId: "reply1", text: "Fixture answer" };
  delete args.expiresAt;
  const reply = await client.callTool({ name: "dot_reply", arguments: args });
  assert.equal(JSON.parse(reply.content[0].text).state, "replied");
  assert.deepEqual(await client.callTool({ name: "dot_reply", arguments: args }), reply);
  assert.ok(
    (await h.mcp("tools/call", { name: "dot_reply", arguments: { ...args, text: "Changed" } })).body
      .error,
  );
  assert.equal((await h.post("/local/dispatch", { requestId: "request1" })).body.state, "replied");
  assert.equal(receiver.calls.length, 2, "one verification plus one event only");
  h.connector.close();
  const reopened = openConnector({
    config: h.config,
    directory: h.directory,
    transport: receiver.transport,
  });
  assert.equal(
    reopened.inspect(h.config.ownerToken, { requestId: "request1" }).reply.text,
    "Fixture answer",
  );
  assert.equal(reopened.status(h.config.ownerToken).generation, h.status.generation);
  reopened.revoke(h.config.ownerToken);
  const receipt = reopened.inspect(h.config.ownerToken, { requestId: "request1" });
  assert.equal(receipt.state, "revoked");
  assert.equal(receipt.text, undefined);
  assert.equal(receipt.reply, undefined);
  await assert.rejects(reopened.dispatch(h.config.ownerToken, { requestId: "request1" }));
  reopened.close();
  const bytes = await readFile(`${h.directory}/connector.sqlite`);
  assert.ok(
    !bytes.includes(Buffer.from(h.secret)),
    "callback secret purged from active SQLite file",
  );
  assert.ok(
    !bytes.includes(Buffer.from("Fixture answer")),
    "reply text purged from active SQLite file",
  );
});

test("authentication, browser origin, role and binding/request/reply drift are denied", async (t) => {
  const h = await harness(t, { transport: echoTransport });
  assert.equal((await h.post("/local/status", {}, "wrong")).status, 401);
  assert.equal((await h.post("/local/status", {}, h.config.pluginToken)).status, 403);
  assert.equal((await h.mcp("tools/list", {}, h.config.ownerToken)).status, 403);
  assert.equal(
    (await h.post("/local/status", {}, h.config.ownerToken, { origin: "https://evil.test" }))
      .status,
    403,
  );
  const hostStatus = await new Promise((resolve, reject) => {
    const req = request(
      `${h.server.url}/local/status`,
      {
        method: "POST",
        headers: {
          host: "evil.test",
          authorization: `Bearer ${h.config.ownerToken}`,
          "content-type": "application/json",
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(hostStatus, 403);
  await assert.rejects(listenLocal(h.connector));
  await assert.rejects(listenLocal(h.connector, { enabled: true, host: "0.0.0.0" }));
  const sub = (await h.subscribe()).body.result.id;
  const r = (await h.create(sub)).body;
  const input = {
    requestId: "request1",
    bindingId: r.bindingId,
    generation: r.generation,
    subscriptionId: sub,
    text: "Changed text",
    expiresAt: r.expiresAt,
  };
  for (const key of ["bindingId", "generation", "subscriptionId"]) {
    assert.equal(
      (await h.post("/local/create", { ...input, requestId: "another", [key]: "wrong" })).status,
      400,
    );
  }
  assert.equal((await h.post("/local/create", input)).status, 400);
  assert.equal(
    (await h.subscribe("https://other.test/callback")).body.error.message,
    "Operation refused",
  );
  await h.post("/local/dispatch", { requestId: "request1" });
  const reply = {
    requestId: "request1",
    bindingId: r.bindingId,
    generation: r.generation,
    subscriptionId: sub,
    eventId: r.eventId,
    replyId: "reply1",
    text: "Answer",
  };
  for (const key of ["bindingId", "generation", "subscriptionId", "eventId", "requestId"]) {
    assert.ok(
      (await h.mcp("tools/call", { name: "dot_reply", arguments: { ...reply, [key]: "wrong" } }))
        .body.error,
    );
  }
  assert.ok(
    (await h.mcp("tools/call", { name: "dot_reply", arguments: { ...reply, principal: "owner" } }))
      .body.error,
  );
  assert.throws(() => openConnector({ config: h.config, directory: h.directory }), /locked/u);
  h.connector.close();
  assert.throws(
    () =>
      openConnector({
        config: { ...h.config, scope: { ...h.config.scope, room: "other-room" } },
        directory: h.directory,
      }),
    /changed/u,
  );
});

test("verification failure, ambiguous delivery, in-flight revoke and expiry fail closed", async (t) => {
  const failed = await harness(t, {
    transport: async () => ({ status: 200, body: '{"challenge":"wrong"}' }),
  });
  assert.equal((await failed.subscribe()).body.error.code, -32015);
  assert.equal((await failed.create("sub_wrong")).status, 400);
  let now = 1000000;
  let finish;
  let attempts = 0;
  const h = await harness(t, {
    clock: () => now,
    transport: async (s, e) => {
      if (e.type === "verification") return echoTransport(s, e);
      attempts++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  const sub = (await h.subscribe()).body.result.id;
  await h.create(sub);
  const dispatch = h.connector.dispatch(h.config.ownerToken, { requestId: "request1" });
  assert.equal(
    h.connector.inspect(h.config.ownerToken, { requestId: "request1" }).state,
    "delivery_unknown",
  );
  await h.connector.dispatch(h.config.ownerToken, { requestId: "request1" });
  assert.equal(attempts, 1);
  assert.deepEqual((await h.mcp("events/unsubscribe", { id: sub })).body.result, {});
  finish({ status: 200, body: "{}" });
  assert.equal((await dispatch).state, "revoked");
  assert.deepEqual((await h.post("/local/revoke", {})).body, {});
  assert.ok((await h.mcp("tools/list")).body.error);
  const exp = await harness(t, { clock: () => now, transport: echoTransport });
  const exSub = (await exp.subscribe()).body.result.id;
  await exp.create(exSub);
  now = exp.config.expiresAt;
  const receipt = (await exp.post("/local/inspect", { requestId: "request1" })).body;
  assert.equal(receipt.state, "expired");
  assert.equal(receipt.text, undefined);
  exp.connector.close();
  const reopened = openConnector({
    config: exp.config,
    directory: exp.directory,
    clock: () => now,
  });
  assert.equal(reopened.inspect(exp.config.ownerToken, { requestId: "request1" }).state, "expired");
  now--;
  assert.throws(() => reopened.status(exp.config.ownerToken), /backwards/u);
  reopened.close();
});

test("a correlated in-flight reply survives a lost acknowledgement and duplicate dispatch", async (t) => {
  let complete;
  let event;
  let attempts = 0;
  const h = await harness(t, {
    transport: async (subscription, payload) => {
      if (payload.type === "verification") return echoTransport(subscription, payload);
      attempts++;
      event = payload;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
  });
  const sub = (await h.subscribe()).body.result.id;
  await h.create(sub);
  const pending = h.connector.dispatch(h.config.ownerToken, { requestId: "request1" });
  const args = {
    requestId: event.data.requestId,
    bindingId: event.data.bindingId,
    generation: event.data.generation,
    subscriptionId: sub,
    eventId: event.eventId,
    replyId: "early-reply",
    text: "Reply before acknowledgement",
  };
  const reply = await h.mcp("tools/call", { name: "dot_reply", arguments: args });
  assert.equal(JSON.parse(reply.body.result.content[0].text).state, "replied");
  complete({ status: 503, body: "Acknowledgement lost" });
  assert.equal((await pending).state, "replied");
  assert.equal(
    (await h.post("/local/dispatch", { requestId: "request1" })).body.reply.text,
    args.text,
  );
  assert.equal(attempts, 1);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createMailbox } from "./mailbox.mjs";
import { createSyntheticFixture } from "./entry-points.mjs";

const ref = { requestId: "synthetic-request", bindingId: "synthetic-binding" };
function reply(fixture, receipt, extra = {}) {
  return {
    ...ref,
    eventId: receipt.eventId,
    replyId: "synthetic-reply",
    text: "Synthetic correlated answer",
    binding: fixture.target,
    ...extra,
  };
}
function error(code) {
  return (value) => value.code === code;
}

test("CLI and Web adapters share request, receipt and correlated reply", async () => {
  const f = createSyntheticFixture();
  const created = await f.entries.cli(f.contexts.requester, "create", f.request());
  assert.equal(created.state, "pending");
  const sent = await f.entries.web(f.contexts.requester, {
    method: "POST",
    path: "/prototype/dot-mailbox/dispatch",
    body: ref,
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.state, "event_accepted");
  assert.equal(sent.body.reply, undefined);
  const event = f.events()[0];
  assert.deepEqual(Object.keys(event.event.data).sort(), ["bindingId", "requestId"]);
  assert.equal(event.destination.thread, f.target.thread);
  const answered = f.entries.pluginReply(f.contexts.plugin, reply(f, sent.body));
  const observed = await f.entries.cli(f.contexts.requester, "wait", ref);
  assert.equal(answered.state, "reply_received");
  assert.equal(observed.eventId, event.event.eventId);
  assert.equal(observed.reply.text, "Synthetic correlated answer");
  assert.equal(observed.pending, false);
});

test("same request and reply replay once; changed replay fails", async () => {
  const f = createSyntheticFixture();
  f.mailbox.create(f.contexts.requester, f.request());
  const receipt = await f.mailbox.dispatch(f.contexts.requester, ref);
  await f.mailbox.dispatch(f.contexts.requester, ref);
  assert.equal(f.events().length, 1);
  assert.equal(f.mailbox.create(f.contexts.requester, f.request()).eventId, receipt.eventId);
  assert.throws(
    () => f.mailbox.create(f.contexts.requester, f.request(undefined, { message: "different" })),
    error("ID_CONFLICT"),
  );
  const input = reply(f, receipt);
  f.mailbox.reply(f.contexts.plugin, input);
  assert.equal(f.mailbox.reply(f.contexts.plugin, input).replyId, input.replyId);
  assert.throws(
    () => f.mailbox.reply(f.contexts.plugin, { ...input, text: "different" }),
    error("REPLAY_CONFLICT"),
  );
});

test("wrong account, workspace, Dot, thread and subscription fail closed", () => {
  const f = createSyntheticFixture();
  for (const field of Object.keys(f.target)) {
    assert.throws(
      () =>
        f.mailbox.create(
          f.contexts.requester,
          f.request(undefined, { binding: { ...f.target, [field]: "wrong" } }),
        ),
      error("BINDING_MISMATCH"),
    );
  }
  f.mailbox.create(f.contexts.requester, f.request());
  assert.throws(() => f.mailbox.inspect(f.contexts.stranger, ref), error("FORBIDDEN"));
  assert.throws(() => f.mailbox.grant(f.contexts.requester, f.binding), error("FORBIDDEN"));
});

test("reply principal, event and target correlation are enforced", async () => {
  const f = createSyntheticFixture();
  f.mailbox.create(f.contexts.requester, f.request());
  const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
  assert.throws(
    () => f.mailbox.reply({ role: "plugin", principal: "wrong" }, reply(f, sent)),
    error("FORBIDDEN"),
  );
  assert.throws(
    () => f.mailbox.reply(f.contexts.plugin, reply(f, sent, { eventId: "wrong" })),
    error("EVENT_MISMATCH"),
  );
  assert.throws(
    () =>
      f.mailbox.reply(
        f.contexts.plugin,
        reply(f, sent, { binding: { ...f.target, thread: "wrong" } }),
      ),
    error("BINDING_MISMATCH"),
  );
});

test("expired request refuses send/reply and redacts retained receipt", async () => {
  const f = createSyntheticFixture();
  f.mailbox.create(f.contexts.requester, f.request());
  const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
  f.advance(60_000);
  assert.throws(() => f.mailbox.dispatch(f.contexts.requester, ref), error("REQUEST_EXPIRED"));
  assert.throws(() => f.mailbox.reply(f.contexts.plugin, reply(f, sent)), error("REQUEST_EXPIRED"));
  const expired = f.mailbox.inspect(f.contexts.requester, ref);
  assert.equal(expired.state, "expired");
  assert.equal(expired.message, undefined);
  assert.equal(expired.reply, undefined);
});

test("revocation refuses further delivery and reply; receipt is metadata only", async () => {
  const f = createSyntheticFixture();
  f.mailbox.create(f.contexts.requester, f.request());
  const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
  f.mailbox.revoke(f.contexts.owner, { bindingId: ref.bindingId });
  assert.throws(() => f.mailbox.reply(f.contexts.plugin, reply(f, sent)), error("BINDING_REVOKED"));
  assert.throws(() => f.mailbox.dispatch(f.contexts.requester, ref), error("BINDING_REVOKED"));
  const revoked = f.mailbox.wait(f.contexts.requester, ref);
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.message, undefined);
  assert.equal(revoked.pending, false);
});

test("uncertain submission reconciles same receipt without resending", async () => {
  const f = createSyntheticFixture({ delivery: "unknown" });
  f.mailbox.create(f.contexts.requester, f.request());
  const unknown = await f.mailbox.dispatch(f.contexts.requester, ref);
  assert.equal(unknown.state, "delivery_unknown");
  assert.equal(f.mailbox.wait(f.contexts.requester, ref).pending, true);
  await f.mailbox.dispatch(f.contexts.requester, ref);
  assert.equal(f.events().length, 1);
  const answered = f.mailbox.reply(f.contexts.plugin, reply(f, unknown));
  assert.equal(answered.state, "reply_received");
  assert.equal(answered.eventId, unknown.eventId);
});

test("concurrent dispatch shares one transport attempt", async () => {
  const f = createSyntheticFixture();
  f.mailbox.create(f.contexts.requester, f.request());
  const [a, b] = await Promise.all([
    f.mailbox.dispatch(f.contexts.requester, ref),
    f.mailbox.dispatch(f.contexts.requester, ref),
  ]);
  assert.equal(a.eventId, b.eventId);
  assert.equal(f.events().length, 1);
});

test("bounded capacity retains duplicate-prevention tombstones", () => {
  const f = createSyntheticFixture();
  const service = createMailbox({
    mode: "offline_mock",
    maxRequests: 1,
    clock: () => 1_000_000,
    transport: { kind: "mock", deliver: () => ({ accepted: true }) },
  });
  service.grant(f.contexts.owner, f.binding);
  service.create(f.contexts.requester, f.request());
  assert.throws(
    () => service.create(f.contexts.requester, f.request("another")),
    error("CAPACITY_EXCEEDED"),
  );
});

test("Web rejects unknown routes and unsupported methods", async () => {
  const f = createSyntheticFixture();
  assert.equal(
    (
      await f.entries.web(f.contexts.requester, {
        method: "GET",
        path: "/prototype/dot-mailbox/inspect",
      })
    ).status,
    405,
  );
  assert.equal(
    (await f.entries.web(f.contexts.requester, { method: "POST", path: "/production/send" }))
      .status,
    404,
  );
});

test("actual CLI entry executes bounded synthetic action document", () => {
  const f = createSyntheticFixture();
  const input = {
    mode: "offline_mock",
    actions: [
      { surface: "cli", operation: "create", input: f.request() },
      {
        surface: "web",
        request: { method: "POST", path: "/prototype/dot-mailbox/dispatch", body: ref },
      },
      { surface: "cli", operation: "wait", input: ref },
    ],
  };
  const run = spawnSync(
    process.execPath,
    [new URL("./cli.mjs", import.meta.url).pathname, "--offline-fixture"],
    { input: JSON.stringify(input), encoding: "utf8", timeout: 3000, maxBuffer: 128 * 1024 },
  );
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(output.directConversationConnected, false);
  assert.equal(output.mockEvents.length, 1);
  assert.equal(output.results[2].value.state, "event_accepted");
});

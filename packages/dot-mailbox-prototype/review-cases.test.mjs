import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createMailbox } from "./mailbox.mjs";
import { createSyntheticFixture, runFixture } from "./entry-points.mjs";

const ref = { requestId: "synthetic-request", bindingId: "synthetic-binding" };
const answer = (f, eventId) => ({
  ...ref,
  eventId,
  replyId: "reply",
  binding: f.target,
  text: "Synthetic answer",
});

test("correlated in-flight reply survives a later lost acknowledgment", async () => {
  const f = createSyntheticFixture();
  let settle;
  let event;
  const service = createMailbox({
    mode: "offline_mock",
    clock: () => 1_000_000,
    transport: {
      kind: "mock",
      deliver: (_, value) => {
        event = value;
        return new Promise((resolve) => {
          settle = resolve;
        });
      },
    },
  });
  service.grant(f.contexts.owner, f.binding);
  service.create(f.contexts.requester, f.request());
  const pending = service.dispatch(f.contexts.requester, ref);
  service.reply(f.contexts.plugin, answer(f, event.eventId));
  settle({ accepted: false });
  assert.equal((await pending).state, "reply_received");
});

test("binding expiry and revoke override reply replay and purge reply content", async () => {
  for (const terminal of ["expired", "revoked"]) {
    const f = createSyntheticFixture();
    f.mailbox.create(f.contexts.requester, f.request());
    const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
    const input = answer(f, sent.eventId);
    f.mailbox.reply(f.contexts.plugin, input);
    if (terminal === "expired") f.advance(600_000);
    else f.mailbox.revoke(f.contexts.owner, { bindingId: ref.bindingId });
    assert.throws(() => f.mailbox.reply(f.contexts.plugin, input), {
      code: terminal === "expired" ? "BINDING_EXPIRED" : "BINDING_REVOKED",
    });
    const receipt = f.mailbox.inspect(f.contexts.requester, ref);
    assert.equal(receipt.state, terminal);
    assert.equal(receipt.reply, undefined);
    assert.equal(f.mailbox.create(f.contexts.requester, f.request()).state, terminal);
    assert.throws(
      () => f.mailbox.create(f.contexts.requester, f.request(undefined, { message: "changed" })),
      { code: "ID_CONFLICT" },
    );
  }
});

test("checked-in action fixture proves CLI/Web correlation", async () => {
  const document = JSON.parse(
    readFileSync(new URL("./synthetic-actions.json", import.meta.url), "utf8"),
  );
  const result = await runFixture(document);
  assert.ok(result.results.every((entry) => entry.ok));
  assert.equal(result.results.at(-1).value.state, "reply_received");
  assert.equal(result.results.at(-1).value.eventId, result.mockEvents[0].event.eventId);
});

test("Web and malformed action errors remain explicit fixture failures", async () => {
  const result = await runFixture({
    mode: "offline_mock",
    actions: [
      {
        surface: "web",
        request: { method: "POST", path: "/prototype/dot-mailbox/inspect", body: ref },
      },
      { surface: "web" },
      null,
    ],
  });
  assert.equal(result.results.length, 3);
  assert.ok(result.results.every((entry) => entry.ok === false));
  assert.equal(result.results[0].error, "REQUEST_NOT_FOUND");
});

test("invalid and regressing clocks fail before changing a live request", () => {
  const f = createSyntheticFixture();
  let time = 1_000_000;
  const service = createMailbox({
    mode: "offline_mock",
    clock: () => time,
    transport: { kind: "mock", deliver: () => ({ accepted: true }) },
  });
  service.grant(f.contexts.owner, f.binding);
  service.create(f.contexts.requester, f.request());
  time = 9e15;
  assert.throws(() => service.dispatch(f.contexts.requester, ref), { code: "INVALID_CLOCK" });
  time = 999_999;
  assert.throws(() => service.inspect(f.contexts.requester, ref), { code: "INVALID_CLOCK" });
  assert.throws(() => createSyntheticFixture({ now: 9e15 }), { code: "INVALID_ARGUMENT" });
});

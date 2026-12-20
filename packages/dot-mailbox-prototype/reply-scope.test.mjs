import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticFixture } from "./entry-points.mjs";

test("plugin reply acknowledgment carries correlation without requester content", async () => {
  const f = createSyntheticFixture();
  const ref = { requestId: "synthetic-request", bindingId: "synthetic-binding" };
  f.mailbox.create(f.contexts.requester, f.request());
  const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
  const input = {
    ...ref,
    eventId: sent.eventId,
    replyId: "synthetic-reply",
    binding: f.target,
    text: "Synthetic answer",
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ack = f.mailbox.reply(f.contexts.plugin, input);
    assert.equal(ack.replyId, input.replyId);
    assert.equal(ack.state, "reply_received");
    assert.equal(ack.message, undefined);
    assert.equal(ack.reply, undefined);
  }
  assert.equal(f.mailbox.inspect(f.contexts.requester, ref).reply.text, input.text);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createMailbox } from "./mailbox.mjs";
import { createSyntheticFixture } from "./entry-points.mjs";

function setup(deliver) {
  const f = createSyntheticFixture();
  const mailbox = createMailbox({
    mode: "offline_mock",
    clock: () => 1_000_000,
    transport: { kind: "mock", deliver },
  });
  mailbox.grant(f.contexts.owner, f.binding);
  mailbox.create(f.contexts.requester, f.request());
  return { mailbox, contexts: f.contexts };
}
const ref = { requestId: "synthetic-request", bindingId: "synthetic-binding" };

test("only explicit mock acceptance establishes event_accepted", async () => {
  for (const outcome of [undefined, { accepted: false }, Promise.resolve({ accepted: false })]) {
    const f = setup(() => outcome);
    assert.equal((await f.mailbox.dispatch(f.contexts.requester, ref)).state, "delivery_unknown");
  }
});

test("control characters cannot create ambiguous identity keys", () => {
  const f = createSyntheticFixture();
  assert.throws(() => f.mailbox.create(f.contexts.requester, f.request("request\u0000binding")), {
    code: "INVALID_ARGUMENT",
  });
});

test("only granting owner may revoke a binding", () => {
  const f = createSyntheticFixture();
  assert.throws(
    () =>
      f.mailbox.revoke({ principal: "other-owner", role: "owner" }, { bindingId: ref.bindingId }),
    { code: "FORBIDDEN" },
  );
});

test("expiry and revocation override late mock acceptance", async () => {
  for (const terminal of ["expired", "revoked"]) {
    let resolve;
    const f = createSyntheticFixture();
    const mailbox = createMailbox({
      mode: "offline_mock",
      clock: () => time,
      transport: {
        kind: "mock",
        deliver: () =>
          new Promise((r) => {
            resolve = r;
          }),
      },
    });
    let time = 1_000_000;
    mailbox.grant(f.contexts.owner, f.binding);
    mailbox.create(f.contexts.requester, f.request());
    const pending = mailbox.dispatch(f.contexts.requester, ref);
    if (terminal === "expired") time += 60_000;
    else mailbox.revoke(f.contexts.owner, { bindingId: ref.bindingId });
    resolve({ accepted: true });
    const receipt = await pending;
    assert.equal(receipt.state, terminal);
    assert.equal(receipt.message, undefined);
  }
});

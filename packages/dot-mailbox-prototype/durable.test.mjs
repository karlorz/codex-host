import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openReceiptStore } from "./receipt-store.mjs";
import { openDurableFixture, syntheticAllowlist } from "./durable-fixture.mjs";

const ref = { requestId: "synthetic-request", bindingId: "synthetic-binding" };
const code = (expected) => (error) => error.code === expected;
const worker = new URL("./restart-worker.mjs", import.meta.url).pathname;
const cli = new URL("./cli.mjs", import.meta.url).pathname;
function directory(t) {
  const result = fs.mkdtempSync(path.join(os.tmpdir(), "dot-receipts-test-"));
  fs.chmodSync(result, 0o700);
  t.after(() => fs.rmSync(result, { recursive: true }));
  return result;
}
function child(mode, dir) {
  const result = spawnSync(process.execPath, [worker, mode, dir], {
    encoding: "utf8",
    timeout: 3000,
    maxBuffer: 128 * 1024,
  });
  assert.equal(result.signal, "SIGKILL", result.stderr);
}
function reply(f, receipt, extra = {}) {
  return {
    ...ref,
    eventId: receipt.eventId,
    replyId: "synthetic-reply",
    binding: f.target,
    text: "Synthetic answer",
    ...extra,
  };
}
function stored(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "receipts.json"), "utf8"));
}

test("killed owner before dispatch: retained receipt and safe ownership recovery", (t) => {
  const dir = directory(t);
  child("create", dir);
  const f = openDurableFixture({ directory: dir });
  try {
    const receipt = f.mailbox.inspect(f.contexts.requester, ref);
    assert.equal(receipt.state, "pending");
    assert.equal(receipt.message, "Synthetic request marker");
    assert.equal(f.events().length, 0);
  } finally {
    f.close();
  }
});

test("kill after persisted dispatch intent: recovery keeps event and never resends", async (t) => {
  const dir = directory(t);
  const first = openDurableFixture({ directory: dir, create: true });
  first.mailbox.create(first.contexts.requester, first.request());
  first.close();
  child("intent", dir);
  const intent = stored(dir).records[0];
  assert.equal(intent.state, "dispatching");
  const f = openDurableFixture({ directory: dir });
  try {
    const recovered = f.mailbox.inspect(f.contexts.requester, ref);
    assert.equal(recovered.state, "delivery_unknown");
    assert.equal(recovered.eventId, intent.eventId);
    assert.equal((await f.mailbox.dispatch(f.contexts.requester, ref)).eventId, intent.eventId);
    assert.equal(f.events().length, 0);
    assert.equal(f.mailbox.reply(f.contexts.plugin, reply(f, recovered)).state, "reply_received");
  } finally {
    f.close();
  }
});

test("lost acknowledgment and create/dispatch/reply replays survive process restart", async (t) => {
  const dir = directory(t);
  child("unknown", dir);
  let f = openDurableFixture({ directory: dir });
  let input;
  try {
    const recovered = f.mailbox.create(f.contexts.requester, f.request());
    assert.equal(recovered.state, "delivery_unknown");
    assert.throws(
      () => f.mailbox.create(f.contexts.requester, f.request(undefined, { message: "changed" })),
      code("ID_CONFLICT"),
    );
    await f.mailbox.dispatch(f.contexts.requester, ref);
    assert.equal(f.events().length, 0);
    input = reply(f, recovered);
    f.mailbox.reply(f.contexts.plugin, input);
  } finally {
    f.close();
  }
  f = openDurableFixture({ directory: dir });
  try {
    assert.equal(f.mailbox.reply(f.contexts.plugin, input).state, "reply_received");
    assert.throws(
      () => f.mailbox.reply(f.contexts.plugin, { ...input, text: "changed" }),
      code("REPLAY_CONFLICT"),
    );
    assert.equal(f.mailbox.wait(f.contexts.requester, ref).reply.text, input.text);
  } finally {
    f.close();
  }
});

test("request expiry and owner revocation persist purged tombstones and fingerprints", async (t) => {
  for (const terminal of ["expired", "revoked"]) {
    const dir = directory(t);
    let f = openDurableFixture({ directory: dir, create: true });
    f.mailbox.create(f.contexts.requester, f.request());
    const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
    f.mailbox.reply(f.contexts.plugin, reply(f, sent));
    if (terminal === "revoked") f.mailbox.revoke(f.contexts.owner, { bindingId: ref.bindingId });
    else {
      f.advance(60_000);
      f.mailbox.inspect(f.contexts.requester, ref);
    }
    f.close();
    const snapshot = stored(dir);
    assert.equal(snapshot.records[0].message, null);
    assert.equal(snapshot.records[0].replyText, null);
    f = openDurableFixture({ directory: dir, now: terminal === "expired" ? 1_060_000 : 1_000_000 });
    try {
      const receipt = f.mailbox.wait(f.contexts.requester, ref);
      assert.equal(receipt.state, terminal);
      assert.equal(receipt.message, undefined);
      assert.equal(receipt.reply, undefined);
      assert.equal(f.mailbox.create(f.contexts.requester, f.request()).state, terminal);
      assert.throws(
        () => f.mailbox.create(f.contexts.requester, f.request(undefined, { message: "changed" })),
        code("ID_CONFLICT"),
      );
      assert.throws(
        () => f.mailbox.dispatch(f.contexts.requester, ref),
        code(terminal === "revoked" ? "BINDING_REVOKED" : "REQUEST_EXPIRED"),
      );
    } finally {
      f.close();
    }
  }
});

test("binding expiry purges content at reopen and authorization expiry denies operations", (t) => {
  const dir = directory(t);
  const f = openDurableFixture({ directory: dir, create: true });
  f.mailbox.create(f.contexts.requester, f.request());
  f.close();
  const reopened = openDurableFixture({ directory: dir, now: 1_600_000 });
  try {
    assert.equal(stored(dir).records[0].message, null);
    assert.throws(
      () => reopened.mailbox.inspect(reopened.contexts.requester, ref),
      code("FORBIDDEN"),
    );
  } finally {
    reopened.close();
  }
});

test("server-owned identity rejects forged handles, principal, operations and every target field", (t) => {
  const dir = directory(t);
  const f = openDurableFixture({ directory: dir, create: true });
  try {
    f.mailbox.create(f.contexts.requester, f.request());
    assert.throws(
      () =>
        f.mailbox.inspect(
          { reference: "requester", role: "requester", principal: "synthetic-requester" },
          ref,
        ),
      code("FORBIDDEN"),
    );
    assert.throws(() => f.mailbox.grant(f.contexts.requester, f.binding), code("FORBIDDEN"));
    assert.throws(() => f.mailbox.inspect(f.contexts.plugin, ref), code("FORBIDDEN"));
    assert.throws(
      () => f.mailbox.inspect(f.contexts.requester, { ...ref, principal: "synthetic-owner" }),
      code("FORBIDDEN"),
    );
    for (const field of Object.keys(f.target)) {
      assert.throws(
        () =>
          f.mailbox.create(
            f.contexts.requester,
            f.request("other", { binding: { ...f.target, [field]: "wrong" } }),
          ),
        code("FORBIDDEN"),
      );
    }
    f.mailbox.revoke(f.contexts.owner, { bindingId: ref.bindingId });
    assert.throws(() => f.mailbox.dispatch(f.contexts.requester, ref), code("BINDING_REVOKED"));
  } finally {
    f.close();
  }
});

test("a changed server allowlist cannot read a retained receipt in a different scope", (t) => {
  const dir = directory(t);
  const f = openDurableFixture({ directory: dir, create: true });
  f.mailbox.create(f.contexts.requester, f.request());
  f.close();
  for (const field of [
    "principal",
    "account",
    "workspace",
    "dot",
    "thread",
    "subscription",
    "operations",
    "revokedAt",
  ]) {
    const allowlist = syntheticAllowlist();
    const grant = allowlist[1];
    if (field === "principal") grant.principal = "wrong";
    else if (field === "operations") grant.operations = ["create"];
    else if (field === "revokedAt") grant.revokedAt = 1_000_000;
    else grant.target[field] = "wrong";
    const other = openDurableFixture({ directory: dir, allowlist });
    try {
      assert.throws(() => other.mailbox.inspect(other.contexts.requester, ref), code("FORBIDDEN"));
    } finally {
      other.close();
    }
  }
});

test("exclusive ownership rejects same-process and another process owners", (t) => {
  const dir = directory(t);
  const f = openDurableFixture({ directory: dir, create: true });
  try {
    assert.throws(() => openReceiptStore({ directory: dir }), code("STORE_LOCKED"));
    const result = spawnSync(
      process.execPath,
      [cli, "--offline-fixture", "--synthetic-store", dir],
      {
        input: JSON.stringify({ mode: "offline_mock", actions: [] }),
        encoding: "utf8",
        timeout: 3000,
      },
    );
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).error, "STORE_LOCKED");
  } finally {
    f.close();
  }
});

test("ambiguous lock, corrupted/versioned/inconsistent snapshots fail closed preserving bytes", (t) => {
  for (const variant of ["lock", "json", "version", "reference", "state", "time"]) {
    const dir = directory(t);
    const f = openDurableFixture({ directory: dir, create: true });
    f.mailbox.create(f.contexts.requester, f.request());
    f.close();
    const file = path.join(dir, variant === "lock" ? "receipts.lock" : "receipts.json");
    if (variant === "lock" || variant === "json") fs.writeFileSync(file, "broken", { mode: 0o600 });
    else {
      const data = stored(dir);
      if (variant === "version") data.version = 999;
      if (variant === "reference") data.records[0].bindingId = "missing";
      if (variant === "state") data.records[0].state = "reply_received";
      if (variant === "time") data.records[0].expiresAt = -1;
      fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    }
    const before = fs.readFileSync(file);
    assert.throws(
      () => openDurableFixture({ directory: dir }),
      (error) => ["STORE_LOCKED", "INVALID_STORAGE", "STORAGE_VERSION"].includes(error.code),
    );
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test("storage failure before intent replacement refuses dispatch and leaves old receipt", (t) => {
  const dir = directory(t);
  let inject = false;
  const f = openDurableFixture({
    directory: dir,
    create: true,
    beforeReplace() {
      if (inject) throw new Error("Synthetic write failure");
    },
  });
  f.mailbox.create(f.contexts.requester, f.request());
  inject = true;
  assert.throws(() => f.mailbox.dispatch(f.contexts.requester, ref), code("STORAGE_ERROR"));
  assert.equal(f.events().length, 0);
  f.close();
  const recovered = openDurableFixture({ directory: dir });
  try {
    assert.equal(recovered.mailbox.inspect(recovered.contexts.requester, ref).state, "pending");
  } finally {
    recovered.close();
  }
});

test("any core transaction purges every expired record before persisting", (t) => {
  const dir = directory(t);
  const f = openDurableFixture({ directory: dir, create: true });
  try {
    f.mailbox.create(f.contexts.requester, f.request());
    f.advance(60_000);
    f.mailbox.grant(f.contexts.owner, { ...f.binding, id: "second-binding" });
    assert.equal(stored(dir).records[0].message, null);
    assert.throws(
      () => f.mailbox.inspect(f.contexts.requester, { ...ref, bindingId: "missing" }),
      code("FORBIDDEN"),
    );
    assert.throws(() => f.mailbox.inspect(f.contexts.owner, ref), code("FORBIDDEN"));
  } finally {
    f.close();
  }
});

test("killed lock publisher auxiliary links recover only with verified identity", (t) => {
  const dir = directory(t);
  child("create", dir);
  const lock = path.join(dir, "receipts.lock");
  const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
  fs.linkSync(lock, `${lock}.publish-${owner.pid}-${owner.id}`);
  fs.linkSync(lock, `${lock}.claim-${owner.pid}-${owner.id}`);
  const f = openDurableFixture({ directory: dir });
  try {
    assert.equal(f.mailbox.inspect(f.contexts.requester, ref).state, "pending");
  } finally {
    f.close();
  }
  assert.deepEqual(fs.readdirSync(dir), ["receipts.json"]);
});

test("write failures during create, reply and revoke return no successful receipt", async (t) => {
  for (const operation of ["create", "reply", "revoke"]) {
    const dir = directory(t);
    let inject = false;
    const f = openDurableFixture({
      directory: dir,
      create: true,
      beforeReplace() {
        if (inject) throw new Error("Synthetic write failure");
      },
    });
    let input;
    if (operation !== "create") {
      f.mailbox.create(f.contexts.requester, f.request());
      const sent = await f.mailbox.dispatch(f.contexts.requester, ref);
      input = reply(f, sent);
    }
    const before = fs.readFileSync(path.join(dir, "receipts.json"));
    inject = true;
    assert.throws(() => {
      if (operation === "create") f.mailbox.create(f.contexts.requester, f.request());
      else if (operation === "reply") f.mailbox.reply(f.contexts.plugin, input);
      else f.mailbox.revoke(f.contexts.owner, { bindingId: ref.bindingId });
    }, code("STORAGE_ERROR"));
    f.close();
    assert.deepEqual(fs.readFileSync(path.join(dir, "receipts.json")), before);
  }
});

test("persisted clock rejects reversal and a missing store requires explicit creation", (t) => {
  const dir = directory(t);
  assert.throws(() => openDurableFixture({ directory: dir }), code("STORAGE_MISSING"));
  const f = openDurableFixture({ directory: dir, create: true, now: 1_000_001 });
  f.close();
  assert.throws(
    () => openDurableFixture({ directory: dir, now: 1_000_000 }),
    code("INVALID_CLOCK"),
  );
});

test("actual CLI and headless Web share retained receipts across separate processes", (t) => {
  const dir = directory(t);
  const run = (actions, create = false) => {
    const result = spawnSync(
      process.execPath,
      [cli, "--offline-fixture", "--synthetic-store", dir, ...(create ? ["--create-store"] : [])],
      {
        input: JSON.stringify({ mode: "offline_mock", actions }),
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 128 * 1024,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.directConversationConnected, false);
    return output;
  };
  const request = {
    ...ref,
    binding: {
      account: "synthetic-account",
      workspace: "synthetic-workspace",
      dot: "synthetic-dot",
      thread: "synthetic-thread",
      subscription: "synthetic-subscription",
    },
    message: "Synthetic request marker",
    expiresAt: 1_060_000,
  };
  run([{ surface: "cli", operation: "create", input: request }], true);
  const sent = run([
    {
      surface: "web",
      request: { method: "POST", path: "/prototype/dot-mailbox/dispatch", body: ref },
    },
  ]);
  assert.equal(sent.mockEvents.length, 1);
  const receipt = sent.results[0].value.body;
  const answer = {
    ...ref,
    eventId: receipt.eventId,
    replyId: "synthetic-reply",
    binding: request.binding,
    text: "Synthetic answer",
  };
  const finished = run([
    { surface: "plugin", input: answer },
    { surface: "cli", operation: "wait", input: ref },
    { surface: "web", request: { method: "POST", path: "/prototype/dot-mailbox/wait", body: ref } },
  ]);
  assert.equal(finished.mockEvents.length, 0);
  assert.deepEqual(finished.results[1].value, finished.results[2].value.body);
  assert.equal(finished.results[1].value.state, "reply_received");
});

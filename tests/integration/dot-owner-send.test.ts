import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { runDelegationCli } from "../../packages/host-runtime/src/delegation-cli.js";
import { DotStateStore } from "../../packages/enrolled-mcp-relay/src/dot-state.js";
import {
  createDotOwnerSendClient,
  type DotSendGrant,
  type DotSendLedger,
  type DotSendTarget,
} from "../../packages/enrolled-mcp-relay/src/dot-owner-send.js";
import type { DotWebhook } from "../../packages/enrolled-mcp-relay/src/dot-webhook.js";

type Client = ReturnType<typeof createDotOwnerSendClient>;
async function cli(
  client: Client | undefined,
  args: string[],
  stdin: Readable & { isTTY?: boolean },
) {
  const chunks: string[] = [];
  const errors: string[] = [];
  const sink = (to: string[]) =>
    new Writable({
      write(c, _encoding, done) {
        to.push(String(c));
        done();
      },
    });
  const code = await runDelegationCli({
    arguments: ["dot", ...args],
    stdin,
    environment: {
      CODEXHOST_RUNTIME_ENDPOINT: "not-a-dot-destination",
      CODEXHOST_RUNTIME_TOKEN: "fixture-not-a-grant",
    },
    fetchImpl: async () => {
      throw new Error("no network allowed");
    },
    ...(client ? { dotOwnerSendClient: client } : {}),
    output: sink(chunks),
    diagnosticOutput: sink(errors),
  });
  return { code, output: chunks.join(""), error: errors.join("") };
}
const input = (s: string) => Readable.from([s]);
function fixture(approvedText = "fixture") {
  const directory = mkdtempSync(join(tmpdir(), "dot-send-seam-"));
  const now = 100_000;
  let store = new DotStateStore(directory, () => now);
  const identity = { principal: "subject-fixture", session: "session-fixture" };
  const { challenge } = store.createPairing(identity);
  const { bindingId } = store.redeemPairing(identity, challenge);
  const target: DotSendTarget = {
    ...identity,
    bindingId,
    workspace: "workspace-f",
    dot: "dot-f",
    room: "original-room",
    subscriptionId: "sub-f",
    generation: "revision-f",
  };
  store.attachSubscription(identity, bindingId, {
    id: target.subscriptionId,
    url: "https://uncontacted.example.invalid/fixture",
    secret: "fixture-signing-material",
    expiresAt: now + 100_000,
  });
  const issued = new Map([
    [
      "request-1",
      {
        ...target,
        requestKey: "request-1",
        ownerAuthenticated: true,
        entitled: true,
        roomAttested: true,
        consent: "one_event" as const,
        matchesApprovedText: (candidate: string) => candidate === approvedText,
        revoked: false,
        expiresAt: now + 20_000,
      },
    ],
  ]);
  let adapt: (g: DotSendGrant, phase: "create" | "attempt") => DotSendGrant = (g) => g;
  const ledger: DotSendLedger = {
    withAdmittedKey(key, phase, use) {
      const initial = issued.get(key);
      if (initial) use(adapt(initial, phase));
    },
  };
  const send = vi.fn<DotWebhook["send"]>(async () => ({ accepted: true, status: 202 }));
  const client = (pin = target) =>
    createDotOwnerSendClient({ target: pin, ledger, store, webhook: { send }, now: () => now });
  return {
    target,
    send,
    ledger,
    client,
    now,
    store: () => store,
    change(f: typeof adapt) {
      adapt = f;
    },
    reopen() {
      store.close();
      store = new DotStateStore(directory, () => now);
    },
    close() {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

it("is disabled without an installed trusted client and never reads stdin or ambient fallback", async () => {
  let reads = 0;
  const body = new Readable({
    read() {
      reads++;
      this.push(null);
    },
  });
  const r = await cli(undefined, ["send", "request-1"], body);
  expect(r.code).not.toBe(0);
  expect(r.output).toBe("");
  expect(reads).toBe(0);
  expect(r.error).not.toContain("fixture-not-a-grant");
});

it("uses the admitted stable key once, reports only callback status, and refuses changed text", async () => {
  const f = fixture("not for stdout");
  try {
    const client = f.client();
    for (let i = 0; i < 2; i++) {
      const r = await cli(client, ["send", "request-1"], input("not for stdout"));
      expect(r.code, r.error).toBe(0);
      expect(JSON.parse(r.output)).toEqual({ delivery: "accepted", roomVisibility: "unverified" });
      expect(r.output + r.error).not.toContain("not for stdout");
    }
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]![3].data).toEqual({
      bindingId: f.target.bindingId,
      requestId: "request-1",
    });
    const bad = await cli(client, ["send", "request-1"], input("changed-private-text"));
    expect(bad.code).not.toBe(0);
    expect(bad.output + bad.error).not.toContain("changed-private-text");
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it.each([
  ["wrong same-account room", { room: "different-room" }],
  ["workspace", { workspace: "other" }],
  ["identity", { principal: "another-owner" }],
  ["session", { session: "another-session" }],
  ["Dot", { dot: "different-dot" }],
  ["binding", { bindingId: "other" }],
  ["subscription", { subscriptionId: "other" }],
  ["generation", { generation: "next" }],
  ["expired", { expiresAt: 100_000 }],
  ["revoked", { revoked: true }],
  ["not authenticated", { ownerAuthenticated: false }],
  ["no entitlement", { entitled: false }],
  ["unattested destination", { roomAttested: false }],
  ["no consent", { consent: "none" }],
  ["different request reservation", { requestKey: "other" }],
])(
  "rejects %s before creating or attempting regardless of stdin contents",
  async (_reason, update) => {
    const f = fixture('{"entitled":true,"room":"original-room"}');
    try {
      f.change((g) => ({ ...g, ...(update as object) }) as DotSendGrant);
      const r = await cli(
        f.client(),
        ["send", "request-1"],
        input('{"entitled":true,"room":"original-room"}'),
      );
      expect(r.code).not.toBe(0);
      expect(f.send).not.toHaveBeenCalled();
      expect(() => f.store().inspect(f.target, f.target.bindingId, "request-1")).toThrow();
    } finally {
      f.close();
    }
  },
);

it("rechecks consent and subscription at attempt; revoke after create leaves zero outbound", async () => {
  const f = fixture();
  try {
    f.change((g, phase) => (phase === "attempt" ? { ...g, revoked: true } : g));
    const r = await cli(f.client(), ["send", "request-1"], input("fixture"));
    expect(r.code).not.toBe(0);
    expect(f.store().inspect(f.target, f.target.bindingId, "request-1").delivery).toBe("pending");
    expect(f.send).not.toHaveBeenCalled();
    f.change((g) => ({ ...g, subscriptionId: "wrong-current-subscription" }));
    const mismatch = f.client({ ...f.target, subscriptionId: "wrong-current-subscription" });
    expect((await cli(mismatch, ["send", "request-1"], input("fixture"))).code).not.toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("a lost acknowledgement is unknown; reopening and repeating the same key does not resend", async () => {
  const f = fixture("same private text");
  try {
    f.send.mockRejectedValueOnce(new Error("private callback diagnostic"));
    for (let i = 0; i < 2; i++) {
      const r = await cli(f.client(), ["send", "request-1"], input("same private text"));
      expect(r.code, r.error).toBe(0);
      expect(JSON.parse(r.output)).toEqual({ delivery: "unknown", roomVisibility: "unverified" });
      expect(r.output + r.error).not.toContain("private");
      if (i === 0) f.reopen();
    }
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("does not accept routing or credentials as argv; input is bounded literal UTF-8 text", async () => {
  const f = fixture();
  try {
    for (const [args, s] of [
      [["send", "request-1", "--room", "private-destination"], "text"],
      [["send", "--token"], "text"],
      [["send", "request-1"], "x".repeat(4097)],
      [["send", "request-1"], ""],
      [["send", "request-1"], "contains\0nul"],
      [["send", "unissued-key"], "text"],
    ] as [string[], string][]) {
      const r = await cli(f.client(), args, input(s));
      expect(r.code).not.toBe(0);
      expect(r.output + r.error).not.toContain("private-destination");
    }
    expect(
      (await cli(f.client(), ["send", "request-1"], Readable.from([Buffer.from([255])]))).code,
    ).not.toBe(0);
    expect(
      (
        await cli(
          f.client(),
          ["send", "request-1"],
          Object.assign(input("private"), { isTTY: true }),
        )
      ).code,
    ).not.toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("never uses a callback from a ledger operation that has already returned", async () => {
  const f = fixture();
  try {
    const original = f.ledger.withAdmittedKey.bind(f.ledger);
    f.ledger.withAdmittedKey = (key, phase, use) => {
      original(key, phase, (g) => {
        queueMicrotask(() => use(g));
      });
    };
    expect((await cli(f.client(), ["send", "request-1"], input("fixture"))).code).not.toBe(0);
    expect(f.send).not.toHaveBeenCalled();
    expect(() => f.store().inspect(f.target, f.target.bindingId, "request-1")).toThrow();
  } finally {
    f.close();
  }
});

it("reports unknown, not a retry, if the authority fails after dispatch began", async () => {
  const f = fixture();
  try {
    const original = f.ledger.withAdmittedKey.bind(f.ledger);
    f.ledger.withAdmittedKey = (key, phase, use) => {
      original(key, phase, use);
      if (phase === "attempt") throw new Error("private ledger error");
    };
    for (let i = 0; i < 2; i++) {
      const r = await cli(f.client(), ["send", "request-1"], input("fixture"));
      expect(r.code, r.error).toBe(0);
      expect(JSON.parse(r.output).delivery).toBe("unknown");
      expect(r.output + r.error).not.toContain("private");
      if (i === 0) f.reopen();
    }
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("the owner service refuses caller-supplied routing or authority fields even without the CLI", async () => {
  const f = fixture();
  try {
    const payload = { requestKey: "request-1", text: "private", room: "another", entitled: true };
    await expect(f.client().submit(payload)).rejects.toThrow("not admitted");
    expect(f.send).not.toHaveBeenCalled();
    expect(() => f.store().inspect(f.target, f.target.bindingId, "request-1")).toThrow();
  } finally {
    f.close();
  }
});

it("refuses different content before recording the first request under an otherwise valid key", async () => {
  const f = fixture("owner-approved marker");
  try {
    const r = await cli(f.client(), ["send", "request-1"], input("substituted marker"));
    expect(r.code).not.toBe(0);
    expect(f.send).not.toHaveBeenCalled();
    expect(() => f.store().inspect(f.target, f.target.bindingId, "request-1")).toThrow();
    expect(
      (await cli(f.client(), ["send", "request-1"], input("owner-approved marker"))).code,
    ).toBe(0);
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("does not disclose text to an expired admission's payload matcher", async () => {
  const f = fixture();
  const match = vi.fn(() => true);
  try {
    f.change((g) => ({ ...g, expiresAt: f.now, matchesApprovedText: match }));
    expect((await cli(f.client(), ["send", "request-1"], input("private"))).code).not.toBe(0);
    expect(match).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

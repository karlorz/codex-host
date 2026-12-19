import { Readable, Writable } from "node:stream";
import { expect, it } from "vitest";

import { runDelegationCli } from "../../packages/host-runtime/src/delegation-cli.js";

async function cli(args: string[], body = "", isTTY = false) {
  let output = "";
  let error = "";
  const sink = (append: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, done) {
        append(String(chunk));
        done();
      },
    });
  const code = await runDelegationCli({
    arguments: ["dot", ...args],
    environment: new Proxy(
      {},
      {
        get() {
          throw new Error("unexpected Host environment lookup");
        },
      },
    ),
    stdin: Object.assign(Readable.from([body]), { isTTY }),
    now: () => 1_000,
    output: sink((s) => {
      output += s;
    }),
    diagnosticOutput: sink((s) => {
      error += s;
    }),
    fetchImpl: async () => {
      throw new Error("unexpected network");
    },
  });
  expect(error).not.toMatch(/unexpected Host environment lookup|unexpected network|private/u);
  return { code, output, error };
}

const ids = {
  bindingId: "private-binding",
  requestId: "private-request",
  eventId: "private-event",
};
const inspect = ["inspect-receipt", ids.bindingId, ids.requestId, ids.eventId];
const offline = {
  directConversationConnected: false,
  sendAvailable: false,
  exactRoom: "unverified",
};
const receipt = {
  ...ids,
  directConversationConnected: false,
  delivery: "accepted",
  expiresAt: 2_000,
  revoked: false,
  expired: false,
  text: "private request text",
};

it("reports disconnected status and distinguishes offline inspection from verified delivery in help", async () => {
  const status = await cli(["status"]);
  expect(status.code, status.error).toBe(0);
  expect(JSON.parse(status.output)).toMatchObject(offline);
  const help = await cli(["--help"]);
  expect(help.code, help.error).toBe(0);
  expect(help.output).toContain("does not verify delivery or a reply in the Dot room");
});

it.each([["send"], ["pair"], ["register"], ["status", "--endpoint"]])(
  "refuses Dot operation %s before Host discovery",
  async (verb, flag) => {
    const result = await cli(flag ? [verb, flag, "private-endpoint"] : [verb]);
    expect(result.code).toBe(1);
    expect(result.output).toBe("");
    expect(result.error).toContain("INVALID_ARGUMENT");
  },
);

it.each([
  ["callback only", {}, false, false, false],
  ["claimed reply", { reply: "private reply" }, true, false, false],
  ["expired", { reply: "private reply", expiresAt: 1_000 }, false, true, false],
  ["revoked", { reply: "private reply", revoked: true }, false, false, true],
] as const)(
  "inspects a matching %s receipt without granting authority",
  async (_name, patch, replyPresent, expired, revoked) => {
    const result = await cli(inspect, JSON.stringify({ ...receipt, ...patch }));
    expect(result.code, result.error).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      ...offline,
      source: "unverified_stdin",
      matchesExpectedIds: true,
      delivery: "accepted",
      replyPresent,
      expired,
      revoked,
    });
    expect(result.output).not.toContain("private");
  },
);

it.each([
  ["binding", { bindingId: "private-mismatch" }],
  ["request", { requestId: "private-mismatch" }],
  ["event", { eventId: "private-mismatch" }],
  ["connected claim", { directConversationConnected: true }],
  ["room claim", { roomId: "private-room" }],
  ["delivery", { delivery: "private-unknown" }],
  ["reply", { reply: { value: "private-reply" } }],
] as const)("rejects an unsupported %s receipt without echoing input", async (_name, patch) => {
  const result = await cli(inspect, JSON.stringify({ ...receipt, ...patch }));
  expect(result.code).toBe(1);
  expect(result.output).toBe("");
  expect(result.error).toContain("INVALID_ARGUMENT");
});

it.each([
  ["oversized", inspect, "X".repeat(64 * 1024 + 1), false],
  ["malformed", inspect, "private malformed input", false],
  ["interactive", inspect, "private terminal input", true],
  ["incomplete", inspect.slice(0, -1), "private partial input", false],
] as const)("rejects %s input without echoing it", async (_name, args, body, tty) => {
  const result = await cli(args, body, tty);
  expect(result.code).toBe(1);
  expect(result.output).toBe("");
  expect(result.error).toContain("INVALID_ARGUMENT");
});

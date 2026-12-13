import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { expect, it } from "vitest";

import { startDotConnector } from "../../packages/enrolled-mcp-relay/src/dot-connector.js";
import { runDelegationCli } from "../../packages/host-runtime/src/delegation-cli.js";

async function cli(args: string[], input = "", tty = false) {
  let output = "",
    error = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _encoding, done) {
        append(String(chunk));
        done();
      },
    });
  const code = await runDelegationCli({
    arguments: ["dot", ...args],
    environment: {},
    stdin: Object.assign(Readable.from([input]), { isTTY: tty }),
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
  return { code, output, error };
}
const status = {
  directConversationConnected: false,
  sendAvailable: false,
  exactRoom: "unverified",
};

it("Dot CLI status is offline, does not grant send, and refuses registration or endpoint inputs", async () => {
  const result = await cli(["status"]);
  expect(result.code, result.error).toBe(0);
  expect(JSON.parse(result.output)).toMatchObject(status);
  for (const args of [
    ["send", "x"],
    ["pair", "x"],
    ["status", "--endpoint", "private-marker"],
  ]) {
    const invalid = await cli(args);
    expect(invalid.code).not.toBe(0);
    expect(invalid.output).toBe("");
    expect(invalid.error).not.toContain("private-marker");
  }
});

it("Dot CLI inspects only the matching existing owner receipt; webhook acknowledgement is not a reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-cli-receipt-"));
  let sent = 0;
  const owner = { principal: "test-owner", session: "test-session" };
  const connector = await startDotConnector({
    enabled: true,
    directory: dir,
    authenticateOwner: (r) => (r.headers.authorization === "owner-test" ? owner : undefined),
    authenticateMcp: (r) => (r.headers.authorization === "mcp-test" ? owner : undefined),
    webhook: {
      verify: async () => {},
      send: async () => {
        sent++;
        return { accepted: true, status: 202 };
      },
    },
  });
  const request = async <T extends object = Record<string, unknown>>(
    path: string,
    value: unknown,
    token = "owner-test",
  ) => {
    const response = await fetch(`http://127.0.0.1:${connector.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: token },
      body: JSON.stringify(value),
    });
    return { status: response.status, body: (await response.json()) as T };
  };
  const rpc = async <T extends object = Record<string, unknown>>(method: string, params: unknown) =>
    (await request<{ result: T }>("/mcp", { jsonrpc: "2.0", id: 1, method, params }, "mcp-test"))
      .body.result;
  try {
    const { challenge } = (await request<{ challenge: string }>("/local/dot/pair", {})).body;
    const { bindingId } = (
      await rpc<{ structuredContent: { bindingId: string } }>("tools/call", {
        name: "dot_pair",
        arguments: { challenge },
      })
    ).structuredContent;
    await rpc("events/subscribe", {
      name: "codexhost.dot.requested",
      arguments: { bindingId },
      delivery: {
        mode: "webhook",
        url: "https://callback.example/uncontacted",
        secret: `whsec_${Buffer.alloc(32, 5).toString("base64")}`,
      },
    });
    const ids = { bindingId, requestId: "request-one" };
    const created = await request<{ eventId: string }>("/local/dot/create", {
      ...ids,
      text: "private payload",
    });
    const { eventId } = created.body;
    const args = ["inspect-receipt", bindingId, ids.requestId, eventId];
    await request("/local/dot/send", ids);
    const receipt = async () => (await request("/local/dot/inspect", ids)).body;
    let result = await cli(args, JSON.stringify(await receipt()));
    expect(result.code, result.error).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      ...status,
      source: "unverified_stdin",
      delivery: "accepted",
      replyPresent: false,
    });
    const reply = await rpc<{ structuredContent: { received: boolean } }>("tools/call", {
      name: "dot_reply",
      arguments: { ...ids, eventId, text: "private reply" },
    });
    expect(reply.structuredContent.received).toBe(true);
    const saved = await receipt();
    result = await cli(args, JSON.stringify(saved));
    expect(result.code, result.error).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      ...status,
      source: "unverified_stdin",
      delivery: "accepted",
      replyPresent: true,
    });
    for (const sensitive of [
      "private payload",
      "private reply",
      bindingId,
      ids.requestId,
      eventId,
    ]) {
      expect(result.output + result.error).not.toContain(sensitive);
    }
    for (const key of ["bindingId", "requestId", "eventId"]) {
      const rejected = await cli(args, JSON.stringify({ ...saved, [key]: "wrong-private-marker" }));
      expect(rejected.code).not.toBe(0);
      expect(rejected.output).toBe("");
      expect(rejected.error).not.toContain("wrong-private-marker");
    }
    const stale = await cli(args, JSON.stringify({ ...saved, expiresAt: 1 }));
    expect(JSON.parse(stale.output)).toMatchObject({
      ...status,
      expired: true,
      replyPresent: false,
    });
    for (const falsified of [
      { ...saved, directConversationConnected: true },
      { ...saved, roomId: "private-room" },
      { ...saved, delivery: "unknown-enum" },
      { ...saved, reply: {} },
    ])
      expect((await cli(args, JSON.stringify(falsified))).code).not.toBe(0);
    const refused = await request("/local/dot/inspect", ids, "wrong-token");
    expect(refused.status).toBe(401);
    expect((await cli(args, JSON.stringify(refused.body))).code).not.toBe(0);
    await request("/local/dot/revoke", { bindingId });
    const terminal = await cli(args, JSON.stringify(await receipt()));
    expect(terminal.code).toBe(0);
    expect(JSON.parse(terminal.output)).toMatchObject({
      ...status,
      revoked: true,
      replyPresent: false,
    });
    expect(sent).toBe(1);
  } finally {
    await connector.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("Dot CLI refuses unbounded, interactive or incomplete receipt input without disclosing it", async () => {
  const args = ["inspect-receipt", "b", "r", "e"];
  for (const [params, body, tty] of [
    [args, "X".repeat(64 * 1024), false],
    [args, "private malformed input", false],
    [args, "private terminal input", true],
    [args.slice(0, -1), "private partial input", false],
  ] as const) {
    const invalid = await cli([...params], body, tty);
    expect(invalid.code).not.toBe(0);
    expect(invalid.output).toBe("");
    expect(invalid.error).not.toContain("private");
  }
});

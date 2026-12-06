import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { EnrollmentAuthority } from "../src/client-enrollment-authority.js";
import { createStubEnrollmentConsent } from "../src/client-enrollment-consent.js";
import { handleRelayLinkRequest } from "../src/client-enrollment-relay-link.js";
import { delegationControlHandler } from "../src/delegation-control-server.js";
import type { DelegationControlApi } from "../src/delegation-types.js";
import { ExternalClientRegistry } from "../src/external-clients.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "control-boundary-fixture-"));
  const allowed = await mkdtemp(path.join(os.tmpdir(), "control-boundary-allowed-"));
  const other = await mkdtemp(path.join(os.tmpdir(), "control-boundary-other-"));
  cleanup.push(directory, allowed, other);
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  await clients.create("muse", { access: "selected-workspaces", workspaces: [allowed] });
  await clients.create("other-client", { access: "all-threads", dispatchGrant: "full-dispatch" });
  const authority = new EnrollmentAuthority({
    hostToken: "fixture-host",
    dataDirectory: directory,
    consent: createStubEnrollmentConsent("approve"),
    createThread: async () => "enrolled-fixture",
    createId: () => "enrollment-fixture",
    createToken: () => "fixture-enrollment-token",
  });
  await authority.publishBootstrap("http://127.0.0.1:9");
  const record = await authority.enroll({
    clientId: "muse",
    executablePath: "/fixture",
    pairing: "machine",
    allowlist: [
      { threadId: "inside", verbs: ["read", "send"] },
      { threadId: "outside", verbs: ["read", "send"] },
    ],
  });
  const read = vi.fn(async (input: { threadId: string }) => ({
    threadId: input.threadId,
    result: { availability: "available", text: "fixture" },
  }));
  const dispatch = vi.fn(async () => ({ ok: true }));
  const answer = vi.fn(async () => ({ ok: true }));
  const api = { read, answer } as unknown as DelegationControlApi;
  const handler = delegationControlHandler({
    token: "fixture-host",
    api,
    enrollment: authority,
    externalClients: clients,
    externalDispatch: dispatch,
    externalWorkspaceOf: async (threadId: string) =>
      threadId === "inside" || threadId === "unlisted" || threadId === "enrolled-fixture"
        ? allowed
        : other,
  });
  const request = (token: string, route: string, body: object) =>
    new Promise<{ status: number; body: unknown }>((resolve) => {
      const stream = Readable.from([Buffer.from(JSON.stringify(body))]);
      const req = Object.assign(stream, {
        method: "POST",
        url: route,
        headers: { authorization: `Bearer ${token}` },
      });
      let status = 0;
      const res = {
        writeHead(code: number) {
          status = code;
        },
        end(text: string) {
          resolve({ status, body: JSON.parse(text) });
        },
      };
      handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    });
  return { authority, clients, record, dispatch, read, answer, request };
}

it("does not let an enrolled credential claim a named full-dispatch client", async () => {
  const { authority, record, dispatch, request } = await fixture();
  const body = { client: "other-client", route: "/v1/harness/list", body: {} };
  expect((await request(record.token, "/v1/external/dispatch", body)).status).toBe(403);
  expect(dispatch).not.toHaveBeenCalled();
  await authority.revoke(`Bearer ${record.token}`);
  expect((await request(record.token, "/v1/external/dispatch", body)).status).toBe(403);
  expect(dispatch).not.toHaveBeenCalled();
  expect((await request("fixture-host", "/v1/external/dispatch", body)).status).toBe(200);
  expect(dispatch).toHaveBeenCalledTimes(1);
  await authority.close();
});

it("intersects a named selected-workspace policy with the legacy thread allowlist", async () => {
  const { authority, clients, record, read, answer, request } = await fixture();
  expect((await request(record.token, "/v1/thread/read", { threadId: "outside" })).status).toBe(
    403,
  );
  expect((await request(record.token, "/v1/thread/read", { threadId: "unlisted" })).status).toBe(
    403,
  );
  expect(
    (
      await request(record.token, "/v1/thread/read", {
        threadId: "inside",
        hostId: "remote-fixture",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(record.token, "/v1/thread/read", {
        threadId: "inside",
        callerThreadId: "forged",
      })
    ).status,
  ).toBe(200);
  expect(read).toHaveBeenLastCalledWith(
    expect.objectContaining({ threadId: "inside", callerThreadId: "enrolled-fixture" }),
  );
  const question = { interactionId: "synthetic-question", result: { answer: "ok" } };
  expect(
    (await request(record.token, "/v1/thread/answer", { ...question, threadId: "inside" })).status,
  ).toBe(200);
  expect(
    (await request(record.token, "/v1/thread/answer", { ...question, threadId: "outside" })).status,
  ).toBe(403);
  expect(
    (await request(record.token, "/v1/thread/answer", { ...question, threadId: "unlisted" }))
      .status,
  ).toBe(403);
  expect(answer).toHaveBeenCalledTimes(1);
  await clients.update("muse", { access: "all-threads" });
  expect((await request(record.token, "/v1/thread/read", { threadId: "outside" })).status).toBe(
    200,
  );
  expect((await request(record.token, "/v1/thread/read", { threadId: "unlisted" })).status).toBe(
    403,
  );
  await authority.close();
});

it("does not restore legacy access when the matching named client is removed", async () => {
  const { authority, clients, record, read, request } = await fixture();
  await clients.remove("muse");
  expect((await request(record.token, "/v1/thread/read", { threadId: "inside" })).status).toBe(403);
  expect(read).not.toHaveBeenCalled();
  expect((await request(record.token, "/v1/enroll/status", {})).status).toBe(200);
  expect((await request(record.token, "/v1/enroll/revoke", {})).status).toBe(200);
  await authority.close();
});

it("enforces the legacy and workspace policies through a synthetic in-process relay", async () => {
  const { authority, clients, record, request } = await fixture();
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const route = new URL(String(url)).pathname;
    const result = await request(record.token, route, JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(result.body), { status: result.status });
  });
  const relay = (threadId: string) =>
    handleRelayLinkRequest({
      record,
      clients,
      request: {
        requestId: "fixture",
        deadlineMs: Date.now() + 5_000,
        route: "/v1/thread/read",
        body: { threadId },
      },
      resolveUpstream: async () => "http://127.0.0.1:9/",
      fetchImpl,
    });
  expect((await relay("inside")).status).toBe(200);
  expect((await relay("outside")).status).toBe(403);
  expect((await relay("unlisted")).status).toBe(403);
  await authority.close();
});

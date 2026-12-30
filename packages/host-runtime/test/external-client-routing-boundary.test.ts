import { EventEmitter } from "node:events";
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
import type { DelegationControlApi, DelegationWatchApi } from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type { PersistedWatch } from "../src/delegation-watch-store.js";
import { ExternalClientRegistry } from "../src/external-clients.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(watchApi?: DelegationWatchApi) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "control-boundary-fixture-"));
  const allowed = await mkdtemp(path.join(os.tmpdir(), "control-boundary-allowed-"));
  const other = await mkdtemp(path.join(os.tmpdir(), "control-boundary-other-"));
  cleanup.push(directory, allowed, other);
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  await clients.create("muse", { access: "selected-workspaces", workspaces: [allowed] });
  await clients.create("other-client", { access: "all-threads", dispatchGrant: "full-dispatch" });
  let serial = 0;
  const authority = new EnrollmentAuthority({
    hostToken: "fixture-host",
    dataDirectory: directory,
    consent: createStubEnrollmentConsent("approve"),
    createThread: async (clientId) =>
      clientId === "muse" ? "enrolled-fixture" : `enrolled-${clientId}`,
    createId: () => `enrollment-fixture-${++serial}`,
    createToken: () => `fixture-enrollment-token-${serial}`,
  });
  await authority.publishBootstrap("http://127.0.0.1:9");
  const record = await authority.enroll({
    clientId: "muse",
    executablePath: "/fixture",
    pairing: "machine",
    allowlist: [
      { threadId: "inside", verbs: ["read", "send", "watch"] },
      { threadId: "outside", verbs: ["read", "send", "watch"] },
      { threadId: "read-only", verbs: ["read"] },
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
    ...(watchApi ? { watchApi } : {}),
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
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        writeHead(code: number) {
          status = code;
        },
        end(text: string) {
          this.writableEnded = true;
          resolve({ status, body: JSON.parse(text) });
        },
      });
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

/** Persisted ordinary watches, including unrelated receivers and a remote homonym. */
async function enrolledWatches(queuedMail?: PersistedWatch) {
  const now = Date.now();
  const rows = [
    ["own", "inside", "enrolled-fixture"],
    ["peer", "inside", "enrolled-other-client"],
    ["different-thread", "another", "enrolled-fixture"],
    ["different-host", "inside", "enrolled-fixture", "remote-peer:fixture"],
  ] as const;
  const records = new Map<string, PersistedWatch>(
    rows.map(([id, threadId, notifyThreadId, hostId]) => [
      id,
      {
        id,
        threadId,
        notifyThreadId,
        ...(hostId ? { hostId } : {}),
        registeredAt: new Date(now).toISOString(),
        state: "watching",
        timeoutMs: 60_000,
        deadline: now + 60_000,
      },
    ]),
  );
  if (queuedMail) records.set(queuedMail.id, queuedMail);
  const initial = structuredClone(records);
  const mutation = vi.fn();
  const service = new DelegationWatchService(
    {
      read: async ({ threadId }) => ({
        threadId,
        harnessId: "codex",
        status: "running",
        turn: { turnId: "running-turn", status: "running" },
        progress: [],
        result: { availability: "pending" },
      }),
      send: mutation,
    },
    {
      store: {
        adopt: async () => structuredClone([...records.values()]),
        save: async (row) => {
          records.set(row.id, structuredClone(row));
        },
        remove: async (id) => {
          records.delete(id);
        },
      },
    },
  );
  const { authority, clients, record, request } = await fixture({
    unwatch: (input) => service.unwatch(input),
  } as DelegationWatchApi);
  return { authority, clients, record, request, records, initial, mutation, service };
}

it("removes only the enrolled dispatch receiver's exact local watch from storage", async () => {
  const f = await enrolledWatches();
  try {
    // HTTP omission means authenticated self; the user-facing CLI still requires --notify.
    const own = await f.request(f.record.token, "/v1/thread/unwatch", { threadId: "inside" });
    expect(own).toEqual({
      status: 200,
      body: {
        notifyThreadId: f.record.threadId,
        threadId: "inside",
        removed: [{ threadId: "inside", state: "watching" }],
        inFlight: [],
      },
    });
    const expected = new Map(f.initial);
    expected.delete("own");
    expect(f.records).toEqual(expected);
    const retry = await f.request(f.record.token, "/v1/thread/unwatch", {
      threadId: "inside",
      notifyThreadId: f.record.threadId,
    });
    expect(retry).toMatchObject({ status: 200, body: { removed: [], inFlight: [] } });
    expect(f.records).toEqual(expected);
    expect(f.mutation).not.toHaveBeenCalled();
  } finally {
    f.service.close();
    await f.authority.close();
  }
});

it("preserves a queued mailbox follow-up when enrolled Unwatch removes the ordinary watch", async () => {
  // Exercise only the Unwatch request, not the background delivery timer.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let f: Awaited<ReturnType<typeof enrolledWatches>> | undefined;
  try {
    const now = Date.now();
    f = await enrolledWatches({
      id: "queued-mail",
      threadId: "inside",
      notifyThreadId: "inside",
      from: "enrolled-fixture",
      message: "synthetic queued message",
      registeredAt: new Date(now).toISOString(),
      state: "pendingDelivery",
      timeoutMs: 60_000,
      deadline: now + 60_000,
      deliveryDeadline: now + 60_000,
      watchAfterDelivery: { notifyThreadId: "enrolled-fixture", timeoutMs: 60_000 },
    });
    const result = await f.request(f.record.token, "/v1/thread/unwatch", { threadId: "inside" });
    expect(result).toMatchObject({
      status: 200,
      body: { removed: [{ threadId: "inside", state: "watching" }], inFlight: [] },
    });
    const expected = new Map(f.initial);
    expected.delete("own");
    expect(f.records).toStrictEqual(expected);
    expect(f.mutation).not.toHaveBeenCalled();
  } finally {
    f?.service.close();
    vi.useRealTimers();
    await f?.authority.close();
  }
});

it("leaves all watches intact when watch authority, receiver, target or named scope do not match", async () => {
  const f = await enrolledWatches();
  try {
    const second = await f.authority.enroll({
      clientId: "other-client",
      executablePath: "/fixture",
      pairing: "session",
      allowlist: [{ threadId: "inside", verbs: ["watch"] }],
    });
    const unwatch = (token: string, body: object) => f.request(token, "/v1/thread/unwatch", body);
    expect(
      (await unwatch(second.token, { threadId: "inside", notifyThreadId: f.record.threadId }))
        .status,
    ).toBe(403);
    expect((await unwatch(f.record.token, { threadId: "unlisted" })).status).toBe(403);
    expect((await unwatch(f.record.token, { threadId: "read-only" })).status).toBe(403);
    expect((await unwatch(f.record.token, { threadId: "outside" })).status).toBe(403);
    expect((await unwatch(f.record.token, { notifyThreadId: f.record.threadId })).status).toBe(400);
    expect(
      await unwatch(f.record.token, { threadId: "inside", hostId: "remote-peer:fixture" }),
    ).toMatchObject({ body: { error: { code: "UNSUPPORTED" } } });
    expect(
      (await f.request(f.record.token, "/v1/thread/unwatch-all", { watchSetId: "sample" })).status,
    ).toBe(403);
    await f.clients.update("muse", { scope: "read", access: "all-threads" });
    expect(await unwatch(f.record.token, { threadId: "inside" })).toMatchObject({
      status: 403,
      body: { error: { code: "FORBIDDEN" } },
    });
    await f.clients.remove("muse");
    expect((await unwatch(f.record.token, { threadId: "inside" })).status).toBe(403);
    expect(f.records).toEqual(f.initial);
    expect(f.mutation).not.toHaveBeenCalled();
  } finally {
    f.service.close();
    await f.authority.close();
  }
});

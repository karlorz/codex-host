import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import {
  ENROLLMENT_APPEND_METHOD,
  ENROLLMENT_LIST_METHOD,
  ENROLLMENT_REVOKE_METHOD,
} from "@codexhost/shared-contracts";
import { EnrollmentAuthority } from "../src/client-enrollment-authority.js";
import { createStubEnrollmentConsent } from "../src/client-enrollment-consent.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import { sharedDelegationRegistration } from "../src/shared-delegation.js";
import type { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

it("lists and revokes enrollments on Desktop and console without returning tokens", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "enrollment-rpc-"));
  const enrollment = new EnrollmentAuthority({
    hostToken: "host-token",
    dataDirectory: directory,
    consent: createStubEnrollmentConsent("approve"),
    now: () => Date.parse("2026-11-07T00:00:00.000Z"),
    createId: () => "enroll-host",
    createThread: async () => "thread-host",
    createToken: () => "host-listed-token",
  });
  const desktop = createFixture({
    environment: { CODEXHOST_DATA_DIR: directory },
    enrollment,
  });
  const consoleHost = createFixture({
    environment: { CODEXHOST_DATA_DIR: directory },
    enrollment,
  });
  try {
    await enrollment.publishBootstrap("http://127.0.0.1:9");
    await enrollment.enroll({
      clientId: "cursor-box-grok",
      executablePath: "/synthetic/grok",
      pairing: "machine",
      attendedHostApprove: true,
    });
    const listed = await consoleHost.host.handleConsoleRequest(ENROLLMENT_LIST_METHOD, {});
    expect(listed).toMatchObject({
      result: {
        enrollments: [
          {
            enrollmentId: "enroll-host",
            clientId: "cursor-box-grok",
            pairing: "machine",
          },
        ],
      },
    });
    expect(JSON.stringify(listed)).not.toContain("host-listed-token");
    expect(JSON.stringify(listed)).not.toMatch(/"token"/u);
    writeRequest(desktop.desktopInput, { id: 801, method: ENROLLMENT_LIST_METHOD, params: {} });
    expect(await desktop.collector.waitFor((message) => requestId(message, 801))).toMatchObject({
      result: { enrollments: [{ enrollmentId: "enroll-host" }] },
    });
    expect(
      await consoleHost.host.handleConsoleRequest(ENROLLMENT_APPEND_METHOD, {
        enrollmentId: "enroll-host",
        threadId: "thread-extra",
      }),
    ).toMatchObject({
      result: {
        enrollments: [
          {
            enrollmentId: "enroll-host",
            allowlist: expect.arrayContaining([{ threadId: "thread-extra", verbs: ["read"] }]),
          },
        ],
      },
    });
    expect(
      JSON.stringify(
        await consoleHost.host.handleConsoleRequest(ENROLLMENT_APPEND_METHOD, {
          enrollmentId: "enroll-host",
          threadId: "thread-extra",
        }),
      ),
    ).not.toContain("host-listed-token");
    expect(
      await consoleHost.host.handleConsoleRequest(ENROLLMENT_APPEND_METHOD, {
        enrollmentId: "enroll-host",
      }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(
      await consoleHost.host.handleConsoleRequest(ENROLLMENT_REVOKE_METHOD, {
        enrollmentId: "enroll-host",
      }),
    ).toEqual({ result: { enrollmentId: "enroll-host", revoked: true } });
    expect(await consoleHost.host.handleConsoleRequest(ENROLLMENT_LIST_METHOD, {})).toEqual({
      result: { enrollments: [] },
    });
    expect(
      await consoleHost.host.handleConsoleRequest(ENROLLMENT_LIST_METHOD, { extra: true }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(await consoleHost.host.handleConsoleRequest(ENROLLMENT_REVOKE_METHOD, {})).toMatchObject(
      { error: { code: -32602 } },
    );
  } finally {
    await stopFixture(desktop);
    await stopFixture(consoleHost);
    await enrollment.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects enrollment RPCs when the Host has no enrollment authority", async () => {
  const fixture = createFixture();
  try {
    expect(await fixture.host.handleConsoleRequest(ENROLLMENT_LIST_METHOD, {})).toMatchObject({
      error: { code: -32000, message: "Enrollment is unavailable on this Host" },
    });
  } finally {
    await stopFixture(fixture);
  }
});

it.each([false, true])(
  "issues only a native readable idle own Thread (creation fails=%s)",
  async (fail) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "enrollment-native-"));
    const registry = new DelegationControlRegistry();
    const enrollment = new EnrollmentAuthority({
      hostToken: "host-token",
      dataDirectory: directory,
      createThread: (clientId) => registry.createEnrollmentThread(clientId),
    });
    const fixture = createFixture({
      environment: { CODEXHOST_DATA_DIR: directory },
      enrollment,
      onDelegationApi: (api, extras) => registry.register(api, extras),
    });
    const nativeId = "11111111-1111-4111-8111-111111111111";
    const methods: string[] = [];
    let created = false;
    let buffer = "";
    fixture.official.stdin.on("data", (chunk) => {
      buffer += String(chunk);
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const request = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        methods.push(request.method);
        if (request.id === undefined) continue;
        const thread = { id: nativeId, cwd: directory, status: { type: "idle" }, turns: [] };
        if (request.method === "thread/start") {
          created = !fail;
          writeRequest(fixture.official.stdout, {
            id: request.id,
            ...(fail
              ? { error: { code: -32603, message: "Synthetic native creation failure" } }
              : { result: { thread } }),
          });
        } else if (request.method === "thread/read") {
          expect(created).toBe(true);
          expect(request.params.threadId).toBe(nativeId);
          writeRequest(fixture.official.stdout, { id: request.id, result: { thread } });
        } else {
          writeRequest(fixture.official.stdout, {
            id: request.id,
            result: { userAgent: "fixture" },
          });
        }
      }
    });
    const server = await startDelegationControlServer({
      token: "host-token",
      api: registry,
      enrollment,
    });
    try {
      await fixture.ready;
      await enrollment.publishBootstrap(server.endpoint);
      const output = new PassThrough();
      const diagnostics = new PassThrough();
      expect(
        await runDelegationCli({
          arguments: ["enroll", "--client", "muse", "--machine"],
          environment: {
            CODEXHOST_DATA_DIR: directory,
            CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
            CODEXHOST_RUNTIME_TOKEN: "host-token",
          },
          output,
          diagnosticOutput: diagnostics,
        }),
      ).toBe(fail ? 1 : 0);
      if (fail) {
        expect(enrollment.listPublic()).toEqual([]);
        expect(JSON.parse(String(diagnostics.read())).error.code).toBe("INTERNAL_ERROR");
      } else {
        expect(JSON.parse(String(output.read())).threadId).toBe(nativeId);
        const readOutput = new PassThrough();
        expect(
          await runDelegationCli({
            arguments: ["thread", "read", nativeId, "--enrolled-client", "muse"],
            environment: { CODEXHOST_DATA_DIR: directory },
            output: readOutput,
          }),
        ).toBe(0);
        expect(JSON.parse(String(readOutput.read()))).toMatchObject({
          threadId: nativeId,
          harnessId: "codex",
          turn: null,
        });
      }
      expect(methods.filter((method) => method === "thread/start")).toHaveLength(1);
      expect(methods).not.toContain("turn/start");
    } finally {
      await server.close();
      registry.close();
      await enrollment.close();
      await stopFixture(fixture);
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("appends a native Codex Thread from official workspace metadata and fails closed otherwise", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "enrollment-native-append-"));
  const allowed = await mkdtemp(path.join(os.tmpdir(), "enrollment-native-allowed-"));
  const registry = new DelegationControlRegistry();
  const enrollment = new EnrollmentAuthority({
    hostToken: "host-token",
    dataDirectory: directory,
    createThread: (clientId) => registry.createEnrollmentThread(clientId),
  });
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  const fixture = createFixture({
    environment: { CODEXHOST_DATA_DIR: directory },
    enrollment,
    onDelegationApi: (api, extras) => registry.register(api, extras),
  });
  const nativeOwnId = "11111111-1111-4111-8111-111111111111";
  const nativeCwdId = "01fixture-native-cwd";
  const nativeNoCwdId = "01fixture-native-nocwd";
  let created = false;
  let buffer = "";
  fixture.official.stdin.on("data", (chunk) => {
    buffer += String(chunk);
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const request = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (request.id === undefined) continue;
      const reply = (result: unknown, error?: unknown) =>
        writeRequest(fixture.official.stdout, {
          id: request.id,
          ...(error ? { error } : { result }),
        });
      if (request.method === "thread/start") {
        created = true;
        reply({
          thread: { id: nativeOwnId, cwd: directory, status: { type: "idle" }, turns: [] },
        });
        continue;
      }
      if (request.method === "thread/read") {
        const threadId = request.params.threadId;
        if (threadId === nativeCwdId) {
          reply({ thread: { id: threadId, cwd: directory, status: { type: "idle" }, turns: [] } });
        } else if (threadId === nativeNoCwdId) {
          reply({ thread: { id: threadId, status: { type: "idle" }, turns: [] } });
        } else if (threadId === nativeOwnId && created) {
          reply({
            thread: { id: nativeOwnId, cwd: directory, status: { type: "idle" }, turns: [] },
          });
        } else {
          reply(undefined, { code: -32602, message: "Thread not found" });
        }
        continue;
      }
      reply({ userAgent: "fixture" });
    }
  });
  const server = await startDelegationControlServer({
    token: "host-token",
    api: registry,
    enrollment,
    externalClients: clients,
    externalWorkspaceOf: (threadId) => registry.threadWorkspace(threadId),
  });
  const post = async (body: object) =>
    fetch(`${server.endpoint}/v1/enroll/append`, {
      method: "POST",
      headers: { authorization: "Bearer host-token" },
      body: JSON.stringify(body),
    });
  try {
    await fixture.ready;
    await enrollment.publishBootstrap(server.endpoint);
    const issued = await enrollment.enroll({
      clientId: "muse",
      executablePath: "/synthetic/muse",
      pairing: "machine",
      attendedHostApprove: true,
    });
    expect(await registry.threadWorkspace(nativeCwdId)).toBe(directory);
    expect(await registry.threadWorkspace(nativeNoCwdId)).toBeUndefined();
    expect(await registry.threadWorkspace("01fixture-missing")).toBeUndefined();
    const grant = {
      clientId: "muse",
      enrollmentId: issued.enrollmentId,
      threadId: nativeCwdId,
      verbs: ["read", "send"],
      approved: true,
    };
    await clients.create("muse", { access: "selected-workspaces", workspaces: [allowed] });
    expect((await post(grant)).status).toBe(403);
    expect(await (await post(grant)).json()).toMatchObject({
      error: { code: "UNAUTHORIZED_TARGET" },
    });
    await clients.update("muse", { access: "selected-workspaces", workspaces: [directory] });
    expect((await post(grant)).status).toBe(200);
    expect(enrollment.status(`Bearer ${issued.token}`).allowlist).toEqual(
      expect.arrayContaining([{ threadId: nativeCwdId, verbs: ["read", "send"] }]),
    );
    expect((await post({ ...grant, threadId: "01fixture-missing" })).status).toBe(400);
    expect(await (await post({ ...grant, threadId: "01fixture-missing" })).json()).toMatchObject({
      error: { code: "THREAD_NOT_FOUND", message: "No matching local Thread" },
    });
    expect((await post({ ...grant, threadId: nativeNoCwdId })).status).toBe(400);
    expect(await (await post({ ...grant, threadId: nativeNoCwdId })).json()).toMatchObject({
      error: { code: "THREAD_NOT_FOUND" },
    });
  } finally {
    await server.close();
    registry.close();
    await enrollment.close();
    await stopFixture(fixture);
    await rm(directory, { recursive: true, force: true });
    await rm(allowed, { recursive: true, force: true });
  }
});

it("appends a native Codex Thread through the shared-host catalog and Desktop ownership split", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "enrollment-native-shared-"));
  const registry = new DelegationControlRegistry();
  const enrollment = new EnrollmentAuthority({
    hostToken: "host-token",
    dataDirectory: directory,
    createThread: async () => "enroll-own",
  });
  let catalogApi: DelegationControlRegistration | undefined;
  const catalog = createFixture({
    externalOnly: true,
    environment: { CODEXHOST_DATA_DIR: directory },
    enrollment,
    onDelegationApi: (api, extras) => {
      catalogApi = api;
      return registry.register(api, { ...extras, harnessCatalog: true });
    },
  });
  const nativeCwdId = "01fixture-shared-native-cwd";
  const nativeMissingId = "01fixture-shared-native-missing";
  let buffer = "";
  catalog.official.stdin.on("data", (chunk) => {
    buffer += String(chunk);
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const request = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (request.id === undefined) continue;
      const reply = (result: unknown, error?: unknown) =>
        writeRequest(catalog.official.stdout, {
          id: request.id,
          ...(error ? { error } : { result }),
        });
      if (request.method === "thread/read" && request.params.threadId === nativeCwdId) {
        reply({
          thread: { id: nativeCwdId, cwd: directory, status: { type: "running" }, turns: [] },
        });
        continue;
      }
      if (request.method === "thread/read") {
        reply(undefined, { code: -32602, message: "Thread not found" });
        continue;
      }
      reply({ userAgent: "fixture" });
    }
  });
  registry.register(
    sharedDelegationRegistration(
      {
        ownsThread: async (threadId) => threadId === nativeCwdId,
        canHandleStart: () => false,
        threadWorkspace: async () => "/desktop-must-not-win",
      } as unknown as DelegationControlRegistration,
      {
        options: { delegateCreates: true },
        ownership: async () => new Map(),
      } as unknown as SharedThreadBridge,
    ),
  );
  const server = await startDelegationControlServer({
    token: "host-token",
    api: registry,
    enrollment,
    externalWorkspaceOf: (threadId) => registry.threadWorkspace(threadId),
  });
  try {
    writeRequest(catalog.desktopInput, {
      id: "ready-check",
      method: "codexhost/thread/ownership/list",
      params: { threadIds: [] },
    });
    await catalog.collector.waitFor((message) => message.id === "ready-check");
    expect(catalogApi).toBeDefined();
    const catalogOwns = catalogApi!.ownsThread.bind(catalogApi);
    catalogApi!.ownsThread = async (threadId) =>
      threadId === nativeCwdId || (await catalogOwns(threadId));
    expect(await catalogApi!.ownsThread(nativeCwdId)).toBe(true);
    expect(await registry.threadWorkspace(nativeCwdId)).toBe(directory);
    expect(await registry.threadWorkspace(nativeMissingId)).toBeUndefined();
    await enrollment.publishBootstrap(server.endpoint);
    const issued = await enrollment.enroll({
      clientId: "muse",
      executablePath: "/synthetic/muse",
      pairing: "machine",
      attendedHostApprove: true,
    });
    const response = await fetch(`${server.endpoint}/v1/enroll/append`, {
      method: "POST",
      headers: { authorization: "Bearer host-token" },
      body: JSON.stringify({
        clientId: "muse",
        enrollmentId: issued.enrollmentId,
        threadId: nativeCwdId,
        verbs: ["read", "send"],
        approved: true,
      }),
    });
    expect(response.status).toBe(200);
    expect(enrollment.status(`Bearer ${issued.token}`).allowlist).toEqual(
      expect.arrayContaining([{ threadId: nativeCwdId, verbs: ["read", "send"] }]),
    );
    const missing = await fetch(`${server.endpoint}/v1/enroll/append`, {
      method: "POST",
      headers: { authorization: "Bearer host-token" },
      body: JSON.stringify({
        clientId: "muse",
        enrollmentId: issued.enrollmentId,
        threadId: nativeMissingId,
        verbs: ["read"],
        approved: true,
      }),
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({
      error: { code: "THREAD_NOT_FOUND", message: "No matching local Thread" },
    });
  } finally {
    await server.close();
    registry.close();
    await enrollment.close();
    await stopFixture(catalog);
    await rm(directory, { recursive: true, force: true });
  }
});

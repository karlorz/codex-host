import { rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";

import {
  OfficialRuntimeClient,
  OfficialRuntimeScope,
  type OfficialRuntimeRecoveryOptions,
} from "../src/codex-runtime/official-runtime-scope.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import { createOwnedLoopbackBackend } from "../src/codex-runtime/owned-official-backends.js";
import { OfficialStartupError } from "../src/official-process-lifecycle.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/official-app-server-connection.js";
import { createFixture, writeRequest } from "./app-server-host-fixture.js";

function connection() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const closed = Promise.withResolvers<OfficialAppServerExit>();
  let input = "";
  stdin.on("data", (chunk: Buffer) => {
    input += chunk.toString();
    let newline: number;
    while ((newline = input.indexOf("\n")) >= 0) {
      const request = JSON.parse(input.slice(0, newline)) as JsonObject;
      input = input.slice(newline + 1);
      if (request.id === undefined) continue;
      const result =
        request.method === "initialize" ? { userAgent: "synthetic-native" } : { data: [] };
      stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
    }
  });
  const finish = (exit: OfficialAppServerExit): void => {
    stdin.end();
    stdout.end();
    stderr.end();
    closed.resolve(exit);
  };
  const value: OfficialAppServerConnection & { dropAbnormally(): void } = {
    stdin,
    stdout,
    stderr,
    closed: closed.promise,
    close: () => finish({ code: 0, signal: null }),
    // The shared app-server drops one client connection while its process stays alive.
    dropAbnormally: () =>
      finish({ code: 1, signal: null, error: new Error("WebSocket closed (1006)") }),
  };
  return value;
}

/** A synthetic shared stock listener; each createBackend call is one process generation. */
function officialProcesses() {
  const events: string[] = [];
  const generations: {
    exit: PromiseWithResolvers<OfficialAppServerExit>;
    connections: ReturnType<typeof connection>[];
    stop: ReturnType<typeof vi.fn>;
  }[] = [];
  let failingStarts = 0;
  const createBackend = vi.fn((): OwnedOfficialBackend => {
    const index = generations.length;
    const exit = Promise.withResolvers<OfficialAppServerExit>();
    const connections: ReturnType<typeof connection>[] = [];
    const stop = vi.fn(async () => {
      events.push(`stop:${String(index)}`);
      for (const value of connections) value.close();
      exit.resolve({ code: 0, signal: null });
    });
    generations.push({ exit, connections, stop });
    return {
      closed: exit.promise,
      async start() {
        events.push(`start:${String(index)}`);
        if (failingStarts > 0) {
          failingStarts--;
          throw new Error("Synthetic official startup failure");
        }
      },
      async connect() {
        const value = connection();
        connections.push(value);
        return value;
      },
      stop,
    };
  });
  const generation = (index: number) => {
    const value = generations[index];
    if (!value) throw new Error(`Missing synthetic generation ${String(index)}`);
    return value;
  };
  return {
    events,
    createBackend,
    generation,
    failNextStarts: (count: number) => {
      failingStarts = count;
    },
  };
}

function scopeWith(recovery?: OfficialRuntimeRecoveryOptions) {
  const official = officialProcesses();
  const diagnostics: string[] = [];
  const scope = new OfficialRuntimeScope({
    permanentHome: "/synthetic/home",
    createBackend: official.createBackend,
    diagnosticOutput: new PassThrough().on("data", (chunk: Buffer) => {
      diagnostics.push(chunk.toString());
    }),
    ...(recovery ? { recovery } : {}),
  });
  const client = () => new OfficialRuntimeClient({ scope, output: async () => {} });
  return { ...official, scope, client, diagnostics };
}

const params = { clientInfo: { name: "codex_desktop", version: "synthetic" } };

describe("official Runtime Scope recovery", () => {
  it("replaces an unexpectedly exited generation and reattaches existing clients", async () => {
    const f = scopeWith({ delaysMs: [5] });
    const desktop = f.client();
    try {
      await f.scope.start();
      await desktop.initializeProtocol(params);
      await expect(desktop.request("model/list", {})).resolves.toBeDefined();

      f.generation(0).exit.resolve({ code: 1, signal: null });
      await vi.waitFor(() => expect(f.createBackend).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("ready"));

      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
      expect(f.scope.owner.generation).toBe(2);
      // The same native client reconnects and reinitializes on the replacement.
      await expect(desktop.request("model/list", {})).resolves.toBeDefined();
      expect(f.diagnostics.join("")).toContain("restarting in 5ms");
    } finally {
      await desktop.close();
      await f.scope.close();
    }
  });

  it("proves a live generation exited before replacing it after a transport failure", async () => {
    const f = scopeWith({ delaysMs: [5] });
    const first = f.client();
    const second = f.client();
    try {
      await f.scope.start();
      await first.initializeProtocol(params);
      await second.initializeProtocol(params);

      f.generation(0).connections[0]?.dropAbnormally();
      await vi.waitFor(() => expect(f.createBackend).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("ready"));

      expect(f.generation(0).stop).toHaveBeenCalledOnce();
      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
      await expect(first.request("model/list", {})).resolves.toBeDefined();
      await expect(second.request("model/list", {})).resolves.toBeDefined();
    } finally {
      await first.close();
      await second.close();
      await f.scope.close();
    }
  });

  it("starts the replacement immediately for a reconnecting client", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    try {
      await f.scope.start();
      f.generation(0).exit.resolve({ code: 1, signal: null });
      await vi.waitFor(() => expect(f.events).toContain("stop:0"));
      expect(f.createBackend).toHaveBeenCalledOnce();

      const reconnected = f.client();
      await reconnected.initialize();
      expect(f.createBackend).toHaveBeenCalledTimes(2);
      expect(f.scope.gate.phase).toBe("ready");
      await reconnected.initializeProtocol(params);
      await expect(reconnected.request("model/list", {})).resolves.toBeDefined();
      await reconnected.close();
    } finally {
      await f.scope.close();
    }
  });

  it("backs off across consecutive failed replacements", async () => {
    const f = scopeWith({ delaysMs: [5, 10, 20], stableMs: 60_000 });
    try {
      await f.scope.start();
      f.failNextStarts(3);
      f.generation(0).exit.resolve({ code: 1, signal: null });

      await vi.waitFor(() => expect(f.createBackend).toHaveBeenCalledTimes(5), {
        timeout: 2_000,
      });
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("ready"));
      const delays = [...f.diagnostics.join("").matchAll(/restarting in (\d+)ms/gu)].map((match) =>
        Number(match[1]),
      );
      expect(delays).toEqual([5, 10, 20, 20]);
      // Every failed start still proved its exit before the next generation.
      for (const index of [1, 2, 3]) expect(f.generation(index).stop).toHaveBeenCalledOnce();
    } finally {
      await f.scope.close();
    }
  });

  it("does not start a replacement after the Scope closes", async () => {
    const f = scopeWith({ delaysMs: [100] });
    await f.scope.start();
    f.generation(0).exit.resolve({ code: 1, signal: null });
    await vi.waitFor(() => expect(f.events).toContain("stop:0"), { interval: 5 });
    expect(f.diagnostics.join("")).toContain("restarting in 100ms");
    await f.scope.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(f.createBackend).toHaveBeenCalledOnce();
    await expect(f.scope.start()).rejects.toThrow("unavailable");
  });

  it("without recovery stops a failed live generation once and never replaces it", async () => {
    const f = scopeWith();
    const first = f.client();
    try {
      await f.scope.start();
      await first.initializeProtocol(params);
      f.generation(0).connections[0]?.dropAbnormally();
      await vi.waitFor(() => expect(f.generation(0).stop).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 30));

      await expect(f.scope.start()).resolves.toBeUndefined();
      expect(f.createBackend).toHaveBeenCalledOnce();
      expect(f.scope.gate.phase).toBe("unavailable");
      expect(f.diagnostics.join("")).not.toContain("restarting");
    } finally {
      await first.close();
      await f.scope.close();
    }
  });

  it("skips automatic recovery loop when no compatible Codex executable is configured", async () => {
    const diagnostics: string[] = [];
    const createBackend = vi.fn((): OwnedOfficialBackend => {
      throw new OfficialStartupError("no compatible Codex executable found");
    });
    const scope = new OfficialRuntimeScope({
      permanentHome: "/synthetic/home",
      createBackend,
      diagnosticOutput: new PassThrough().on("data", (chunk: Buffer) => {
        diagnostics.push(chunk.toString());
      }),
      recovery: { delaysMs: [5, 10] },
    });
    try {
      await expect(scope.start()).rejects.toThrow("unavailable");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(createBackend).toHaveBeenCalledOnce();
      const log = diagnostics.join("");
      expect(log).toContain("no compatible Codex executable found");
      expect(log).toContain("automatic restart skipped");
      expect(log).not.toContain("restarting in");
    } finally {
      await scope.close();
    }
  });

  it("suppresses repeated identical recovery logs at terminal backoff until reason changes", async () => {
    const diagnostics: string[] = [];
    let attempt = 0;
    const createBackend = vi.fn((): OwnedOfficialBackend => {
      const exit = Promise.withResolvers<OfficialAppServerExit>();
      return {
        closed: exit.promise,
        async start() {
          attempt += 1;
          if (attempt <= 5) throw new OfficialStartupError("app-server readiness timed out");
          if (attempt === 6) throw new OfficialStartupError("ENOENT");
        },
        async connect() {
          return connection();
        },
        async stop() {
          exit.resolve({ code: 0, signal: null });
        },
      };
    });
    const scope = new OfficialRuntimeScope({
      permanentHome: "/synthetic/home",
      createBackend,
      diagnosticOutput: new PassThrough().on("data", (chunk: Buffer) => {
        diagnostics.push(chunk.toString());
      }),
      recovery: { delaysMs: [5] },
    });
    try {
      await expect(scope.start()).rejects.toThrow("unavailable");
      await vi.waitFor(() => expect(scope.gate.phase).toBe("ready"), { timeout: 2_000 });
      const log = diagnostics.join("");
      const timeoutLines = log
        .split("\n")
        .filter((line) => line.includes("restarting in 5ms") && line.includes("timed out"));
      // 5 consecutive identical failures at terminal delay log at most twice.
      expect(timeoutLines).toHaveLength(2);
      // Reason change (ENOENT) is immediately logged.
      expect(log).toContain("official Codex is unavailable (ENOENT)");
    } finally {
      await scope.close();
    }
  });

  it("retries a missing executable in the same start but does not rediscover on EACCES", async () => {
    const official = officialProcesses();
    const recoverMissingExecutable = vi.fn(async () => true);
    let failure: "ENOENT" | "EACCES" | undefined = "ENOENT";
    const scope = new OfficialRuntimeScope({
      permanentHome: "/synthetic/home",
      diagnosticOutput: new PassThrough(),
      recoverMissingExecutable,
      createBackend: () => {
        const backend = official.createBackend();
        const code = failure;
        failure = undefined;
        if (code)
          backend.start = async () => {
            throw Object.assign(new Error(`spawn ${code}`), { code });
          };
        return backend;
      },
    });
    try {
      await scope.start();
      expect(scope.gate.phase).toBe("ready");
      expect(official.events).toEqual(["stop:0", "start:1"]);
      expect(recoverMissingExecutable).toHaveBeenCalledOnce();

      await scope.stop();
      failure = "EACCES";
      await expect(scope.start()).rejects.toThrow("unavailable");
      expect(recoverMissingExecutable).toHaveBeenCalledOnce();
    } finally {
      await scope.close();
    }
  });

  it("classifies protocol initialization failure and sanitized loopback stderr without leaking tokens", async () => {
    const { EventEmitter } = await import("node:events");
    const spawnOfficial = vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & {
        pid?: number;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      child.pid = 42424;
      child.stderr = new PassThrough();
      child.kill = vi.fn(() => true);
      queueMicrotask(() => {
        child.stderr.write("Error: Not logged in (Bearer sk-secret-token-12345)\n");
        child.stderr.end();
        child.emit("exit", 1, null);
      });
      return child;
    });
    const backend = createOwnedLoopbackBackend({
      stockCodexPath: "/synthetic/codex",
      arguments: ["app-server"],
      environment: {},
      spawnOfficial: spawnOfficial as unknown as Parameters<
        typeof createOwnedLoopbackBackend
      >[0]["spawnOfficial"],
    });
    const diagnostics: string[] = [];
    const scope = new OfficialRuntimeScope({
      permanentHome: "/synthetic/home",
      createBackend: () => backend,
      diagnosticOutput: new PassThrough().on("data", (chunk: Buffer) => {
        diagnostics.push(chunk.toString());
      }),
    });
    try {
      await expect(scope.start()).rejects.toThrow("unavailable");
      const log = diagnostics.join("");
      expect(log).toContain("app-server exited before ready with code 1 (not logged in)");
      expect(log).not.toContain("sk-secret-token-12345");
    } finally {
      await scope.close();
    }

    // Protocol initialization error is classified distinctly as protocol initialization failed.
    const initDiagnostics: string[] = [];
    const initScope = new OfficialRuntimeScope({
      permanentHome: "/synthetic/home",
      diagnosticOutput: new PassThrough().on("data", (chunk: Buffer) => {
        initDiagnostics.push(chunk.toString());
      }),
      createBackend: () => {
        const exit = Promise.withResolvers<OfficialAppServerExit>();
        return {
          closed: exit.promise,
          async start() {},
          async connect() {
            const stdin = new PassThrough();
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            const closed = Promise.withResolvers<OfficialAppServerExit>();
            let input = "";
            stdin.on("data", (chunk: Buffer) => {
              input += chunk.toString();
              const nl = input.indexOf("\n");
              if (nl >= 0) {
                const req = JSON.parse(input.slice(0, nl)) as JsonObject;
                input = input.slice(nl + 1);
                stdout.write(
                  `${JSON.stringify({ id: req.id, error: { code: -32000, message: "secret token" } })}\n`,
                );
              }
            });
            return {
              stdin,
              stdout,
              stderr,
              closed: closed.promise,
              close: () => {
                stdin.end();
                stdout.end();
                stderr.end();
                closed.resolve({ code: 0, signal: null });
              },
            };
          },
          async stop() {
            exit.resolve({ code: 0, signal: null });
          },
        };
      },
    });
    const mgmt = initScope.owner.attachManagement(async () => {});
    mgmt.configure({ clientInfo: { name: "test", version: "1" } });
    try {
      await expect(initScope.start()).rejects.toThrow("unavailable");
      const log = initDiagnostics.join("");
      expect(log).toContain("protocol initialization failed");
      expect(log).not.toContain("secret token");
    } finally {
      mgmt.close();
      await initScope.close();
    }
  });
});

describe("local Desktop initialize on the stdio shim", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function stopDesktop(
    desktop: ReturnType<typeof createFixture>,
    scope: OfficialRuntimeScope,
  ) {
    desktop.host.close();
    await desktop.running;
    rmSync(desktop.mappingStoreDirectory, { recursive: true, force: true });
    await scope.close();
  }

  it("delivers one native initialize result to Desktop after pending admission", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    f.failNextStarts(1);
    const desktop = createFixture({
      officialRuntimeScope: f.scope,
      awaitNativeInitialize: true,
    });
    const waiting = Promise.withResolvers<void>();
    const awaitReady = OfficialRuntimeScope.prototype.awaitReady;
    const waiter = vi
      .spyOn(OfficialRuntimeScope.prototype, "awaitReady")
      .mockImplementation(function (this: OfficialRuntimeScope, timeoutMs: number) {
        waiting.resolve();
        return awaitReady.call(this, timeoutMs);
      });
    try {
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("unavailable"));
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await waiting.promise;
      expect(f.scope.gate.phase).toBe("unavailable");
      await f.scope.start();
      await desktop.collector.waitFor((message) => message.id === 901);
      writeRequest(desktop.desktopInput, { method: "initialized" });
      writeRequest(desktop.desktopInput, { id: 903, method: "model/list", params: {} });
      await desktop.collector.waitFor((message) => message.id === 903);
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toEqual([
        { id: 901, result: { userAgent: "synthetic-native" } },
      ]);
    } finally {
      waiter.mockRestore();
      await stopDesktop(desktop, f.scope);
    }
  });

  it("keeps Host-only fallback when the local-shim wait is not enabled", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    f.failNextStarts(1);
    const desktop = createFixture({ officialRuntimeScope: f.scope });
    try {
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("unavailable"));
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await expect(
        desktop.collector.waitFor((message) => message.id === 901),
      ).resolves.toMatchObject({
        id: 901,
        result: { userAgent: "codexhost" },
      });
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toHaveLength(1);
    } finally {
      await stopDesktop(desktop, f.scope);
    }
  });

  it("writes one timeout error when native admission never becomes ready", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    f.failNextStarts(1);
    const desktop = createFixture({
      officialRuntimeScope: f.scope,
      awaitNativeInitialize: true,
      nativeInitializeDeadlineMs: 40,
    });
    try {
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await expect(desktop.collector.waitFor((message) => message.id === 901)).resolves.toEqual({
        id: 901,
        error: { code: -32087, message: "Native initialize timed out" },
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toHaveLength(1);
    } finally {
      await stopDesktop(desktop, f.scope);
    }
  });

  it("does not write an initialize reply after the Desktop stream closes", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    f.failNextStarts(1);
    const desktop = createFixture({
      officialRuntimeScope: f.scope,
      awaitNativeInitialize: true,
      nativeInitializeDeadlineMs: 5_000,
    });
    const waiting = Promise.withResolvers<void>();
    const awaitReady = OfficialRuntimeScope.prototype.awaitReady;
    const waiter = vi
      .spyOn(OfficialRuntimeScope.prototype, "awaitReady")
      .mockImplementation(function (this: OfficialRuntimeScope, timeoutMs: number) {
        waiting.resolve();
        return awaitReady.call(this, timeoutMs);
      });
    try {
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("unavailable"));
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await waiting.promise;
      desktop.host.close();
      await f.scope.start().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toEqual([]);
      await desktop.running;
    } finally {
      waiter.mockRestore();
      rmSync(desktop.mappingStoreDirectory, { recursive: true, force: true });
      await f.scope.close();
    }
  });

  it("shares one deadline across admission wait and native initialize", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    f.failNextStarts(1);
    const desktop = createFixture({
      officialRuntimeScope: f.scope,
      awaitNativeInitialize: true,
      nativeInitializeDeadlineMs: 2_000,
    });
    const waiting = Promise.withResolvers<void>();
    const awaitReady = OfficialRuntimeScope.prototype.awaitReady;
    const waiter = vi
      .spyOn(OfficialRuntimeScope.prototype, "awaitReady")
      .mockImplementation(function (this: OfficialRuntimeScope, timeoutMs: number) {
        waiting.resolve();
        return awaitReady.call(this, timeoutMs);
      });
    const initialize = OfficialRuntimeClient.prototype.initializeProtocol;
    const delayed = vi
      .spyOn(OfficialRuntimeClient.prototype, "initializeProtocol")
      .mockImplementation(async function (this: OfficialRuntimeClient, input) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return initialize.call(this, input);
      });
    try {
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("unavailable"));
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await waiting.promise;
      await new Promise((resolve) => setTimeout(resolve, 40));
      await f.scope.start();
      await expect(desktop.collector.waitFor((message) => message.id === 901)).resolves.toEqual({
        id: 901,
        result: { userAgent: "synthetic-native" },
      });
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toHaveLength(1);
    } finally {
      waiter.mockRestore();
      delayed.mockRestore();
      await stopDesktop(desktop, f.scope);
    }
  });

  it("times out while native initialize is in flight and ignores late completion", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    const desktop = createFixture({
      officialRuntimeScope: f.scope,
      awaitNativeInitialize: true,
      nativeInitializeDeadlineMs: 50,
    });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<JsonObject>();
    const delayed = vi
      .spyOn(OfficialRuntimeClient.prototype, "initializeProtocol")
      .mockImplementation(async () => {
        started.resolve();
        return finish.promise;
      });
    try {
      await f.scope.start();
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await started.promise;
      await expect(desktop.collector.waitFor((message) => message.id === 901)).resolves.toEqual({
        id: 901,
        error: { code: -32087, message: "Native initialize timed out" },
      });
      finish.resolve({ result: { userAgent: "synthetic-native" } });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toEqual([
        { id: 901, error: { code: -32087, message: "Native initialize timed out" } },
      ]);
    } finally {
      delayed.mockRestore();
      await stopDesktop(desktop, f.scope);
    }
  });

  it("rejects a stale generation instead of writing a second initialize", async () => {
    const f = scopeWith({ delaysMs: [5] });
    const desktop = createFixture({
      officialRuntimeScope: f.scope,
      awaitNativeInitialize: true,
    });
    const initialize = OfficialRuntimeClient.prototype.initializeProtocol;
    const observer = vi
      .spyOn(OfficialRuntimeClient.prototype, "initializeProtocol")
      .mockImplementation(async function (this: OfficialRuntimeClient, input) {
        const generation = f.scope.owner.generation;
        f.generation(0).exit.resolve({ code: 1, signal: null });
        await vi.waitFor(() => expect(f.scope.owner.generation).not.toBe(generation));
        return initialize.call(this, input);
      });
    try {
      await f.scope.start();
      writeRequest(desktop.desktopInput, { id: 901, method: "initialize", params });
      await expect(
        desktop.collector.waitFor((message) => message.id === 901),
      ).resolves.toMatchObject({
        id: 901,
        error: { code: -32087 },
      });
      expect(desktop.collector.messages.filter((message) => message.id === 901)).toHaveLength(1);
    } finally {
      observer.mockRestore();
      await stopDesktop(desktop, f.scope);
    }
  });
});

describe("remote Host sessions during official recovery", () => {
  it("does not let a reconnecting Desktop session stop the replacement generation", async () => {
    const f = scopeWith({ delaysMs: [60_000] });
    await f.scope.start();
    const before = createFixture({ officialRuntimeScope: f.scope });
    let after: ReturnType<typeof createFixture> | undefined;
    try {
      writeRequest(before.desktopInput, { id: 901, method: "initialize", params });
      await before.collector.waitFor((message) => message.id === 901);
      writeRequest(before.desktopInput, { method: "initialized" });

      f.generation(0).exit.resolve({ code: 1, signal: null });
      await vi.waitFor(() => expect(f.events).toContain("stop:0"));
      expect(f.scope.gate.phase).toBe("unavailable");

      // Desktop reconnects: the new Host session starts the replacement at once.
      after = createFixture({ officialRuntimeScope: f.scope });
      writeRequest(after.desktopInput, { id: 902, method: "initialize", params });
      await after.collector.waitFor((message) => message.id === 902);
      writeRequest(after.desktopInput, { method: "initialized" });
      await vi.waitFor(() => expect(f.scope.gate.phase).toBe("ready"));

      writeRequest(after.desktopInput, { id: 903, method: "model/list", params: {} });
      await expect(after.collector.waitFor((message) => message.id === 903)).resolves.toMatchObject(
        { result: { data: [] } },
      );
      writeRequest(before.desktopInput, { id: 904, method: "model/list", params: {} });
      await expect(
        before.collector.waitFor((message) => message.id === 904),
      ).resolves.toMatchObject({ result: { data: [] } });

      expect(f.createBackend).toHaveBeenCalledTimes(2);
      expect(f.generation(1).stop).not.toHaveBeenCalled();
      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
    } finally {
      for (const fixture of [before, after]) {
        if (!fixture) continue;
        fixture.host.close();
        await fixture.running;
        rmSync(fixture.mappingStoreDirectory, { recursive: true, force: true });
      }
      await f.scope.close();
    }
  });
});

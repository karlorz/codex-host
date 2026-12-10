import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GrokAcpTransport,
  GrokTransportError,
  closeGrokProcess,
  signalProcessTree,
  waitForExit,
  type GrokProcessSignalOutcome,
  type GrokShutdownChild,
} from "../src/acp-transport.js";

const mocked = vi.hoisted(() => ({
  children: [] as FakeChild[],
  spawnSync: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: () => {
    const child = mocked.children.shift();
    if (!child) throw new Error("No fake child configured for spawn");
    queueMicrotask(() => child.emit("error", new Error("fake spawn failure")));
    return child;
  },
  spawnSync: mocked.spawnSync,
}));

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: { writable: boolean; destroyed: boolean; end: ReturnType<typeof vi.fn> };
  stdout: { destroyed: boolean };
  stderr: EventEmitter & { destroyed: boolean };
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid: number): FakeChild {
  const stderr = Object.assign(new EventEmitter(), { destroyed: false });
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: { writable: true, destroyed: false, end: vi.fn() },
    stdout: { destroyed: false },
    stderr,
    kill: vi.fn(() => true),
  }) as FakeChild;
}

function asShutdownChild(child: FakeChild): GrokShutdownChild {
  return child as unknown as GrokShutdownChild;
}

function signalOutcome(child: FakeChild, signal: NodeJS.Signals): GrokProcessSignalOutcome {
  return {
    pid: child.pid,
    signal,
    delivered: true,
    status: 0,
    resultSignal: null,
    errorCode: null,
  };
}

function exitAndClose(child: FakeChild, code = 0): void {
  child.exitCode = code;
  child.stdin.destroyed = true;
  child.stdout.destroyed = true;
  child.stderr.destroyed = true;
  child.emit("exit", code, null);
  child.emit("close", code, null);
}

beforeEach(() => {
  mocked.spawnSync.mockReturnValue({ status: 0, signal: null, error: undefined });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mocked.children.length = 0;
  mocked.spawnSync.mockReset();
});

describe("waitForExit", () => {
  it("waits for stdio close after the child exits", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(3101);
    const waiting = waitForExit(asShutdownChild(child), 100);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });

    child.exitCode = 1;
    child.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    child.stdin.destroyed = true;
    child.stdout.destroyed = true;
    child.stderr.destroyed = true;
    child.emit("close", 1, null);
    await expect(waiting).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts an already terminal child with closed stdio", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(3102);
    child.exitCode = 0;
    child.stdin.destroyed = true;
    child.stdout.destroyed = true;
    child.stderr.destroyed = true;
    await expect(waitForExit(asShutdownChild(child), 100)).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the wait and removes its listeners", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(3103);
    const waiting = waitForExit(asShutdownChild(child), 100);
    expect(child.listenerCount("exit")).toBe(1);
    expect(child.listenerCount("close")).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    await expect(waiting).resolves.toBe(false);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("signalProcessTree", () => {
  const restore: (() => void)[] = [];

  beforeEach(() => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    restore.push(() => {
      if (original) Object.defineProperty(process, "platform", original);
    });
  });

  afterEach(() => {
    for (const cleanup of restore.splice(0).reverse()) cleanup();
  });

  it("reports a failed taskkill without stderr", () => {
    mocked.spawnSync.mockReturnValue({ status: 5, signal: null, error: undefined });
    const outcome = signalProcessTree(asShutdownChild(createFakeChild(3201)), "SIGKILL");
    expect(outcome).toMatchObject({
      pid: 3201,
      signal: "SIGKILL",
      delivered: false,
      status: 5,
      resultSignal: null,
      errorCode: null,
    });
    expect(outcome).not.toHaveProperty("stderr");
    expect(mocked.spawnSync).toHaveBeenCalledWith(
      "taskkill.exe",
      ["/pid", "3201", "/t", "/f"],
      { stdio: "ignore", windowsHide: true },
    );
  });

  it("captures the taskkill error code and termination signal", () => {
    mocked.spawnSync.mockReturnValue({
      status: null,
      signal: "SIGTERM",
      error: Object.assign(new Error("denied"), { code: "EACCES" }),
    });
    const outcome = signalProcessTree(asShutdownChild(createFakeChild(3202)), "SIGKILL");
    expect(outcome).toMatchObject({
      delivered: false,
      status: null,
      resultSignal: "SIGTERM",
      errorCode: "EACCES",
    });
  });

  it("confirms a successful taskkill", () => {
    mocked.spawnSync.mockReturnValue({ status: 0, signal: null, error: undefined });
    expect(signalProcessTree(asShutdownChild(createFakeChild(3203)), "SIGKILL").delivered).toBe(
      true,
    );
  });
});

describe("closeGrokProcess", () => {
  it("returns after graceful shutdown without signalling", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(3301);
    const signalTree = vi.fn((_child: GrokShutdownChild, signal: NodeJS.Signals) =>
      signalOutcome(child, signal),
    );
    const closing = closeGrokProcess(asShutdownChild(child), 100, signalTree);
    exitAndClose(child);
    await expect(closing).resolves.toBeUndefined();
    expect(signalTree).not.toHaveBeenCalled();
  });

  it("escalates SIGTERM then SIGKILL until close is confirmed", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(3302);
    const signals: NodeJS.Signals[] = [];
    const signalTree = vi.fn((_child: GrokShutdownChild, signal: NodeJS.Signals) => {
      signals.push(signal);
      return signalOutcome(child, signal);
    });
    const closing = closeGrokProcess(asShutdownChild(child), 100, signalTree);

    await vi.advanceTimersByTimeAsync(100);
    expect(signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);

    child.exitCode = 1;
    child.stdin.destroyed = true;
    child.stdout.destroyed = true;
    child.stderr.destroyed = true;
    child.emit("close", 1, null);
    await expect(closing).resolves.toBeUndefined();
  });

  it("rejects with an unavailable cleanup error when confirmation fails", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(3303);
    const signalTree = vi.fn((_child: GrokShutdownChild, signal: NodeJS.Signals) => ({
      pid: child.pid,
      signal,
      delivered: false,
      status: 5,
      resultSignal: null,
      errorCode: "EACCES",
    }));
    const closing = closeGrokProcess(asShutdownChild(child), 100, signalTree);
    const settled = closing.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(300);

    const error = await settled;
    expect(error).toBeInstanceOf(GrokTransportError);
    if (!(error instanceof GrokTransportError)) throw new Error("Expected a GrokTransportError");
    expect(error.kind).toBe("unavailable");
    expect(error.message).toContain("pid=3303");
    expect(error.message).toContain("lastSignal=SIGKILL");
    expect(error.message).toContain("taskkillStatus=5");
    expect(error.message).toContain("errorCode=EACCES");
    expect(error.message).not.toContain("stderr");
  });
});

describe("GrokAcpTransport close", () => {
  function newTransport(): GrokAcpTransport {
    return new GrokAcpTransport({
      command: process.execPath,
      cwd: process.cwd(),
      environment: { PATH: process.env.PATH ?? "" },
      commandTimeoutMs: 100,
      closeTimeoutMs: 100,
    });
  }

  it("resolves close once exit and stdio close are confirmed", async () => {
    const child = createFakeChild(3401);
    mocked.children.push(child);
    const transport = newTransport();
    await expect(transport.deleteSession("missing")).rejects.toThrow("fake spawn failure");

    const first = transport.close();
    const second = transport.close();
    expect(second).toBe(first);

    exitAndClose(child);
    await expect(first).resolves.toBeUndefined();
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it("keeps a rejected close promise and never reports closed", async () => {
    const child = createFakeChild(3402);
    mocked.children.push(child);
    const transport = newTransport();
    await expect(transport.deleteSession("missing")).rejects.toThrow("fake spawn failure");

    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const first = transport.close();
      const second = transport.close();
      expect(second).toBe(first);
      const settled = first.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300);

      const error = await settled;
      expect(error).toBeInstanceOf(GrokTransportError);
      if (!(error instanceof GrokTransportError)) throw new Error("Expected a GrokTransportError");
      expect(error.kind).toBe("unavailable");
      expect(error.message).toContain("pid=3402");
      expect(error.message).toContain("lastSignal=SIGKILL");
      await expect(transport.close()).rejects.toBe(error);
    } finally {
      kill.mockRestore();
    }
  });
});

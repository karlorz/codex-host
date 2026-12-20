import { afterEach, describe, expect, it, vi } from "vitest";

import { DelegationControlError } from "../src/delegation-types.js";
import type { DelegationThreadSnapshot, ThreadSendInput } from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type { DelegationWatchStore, PersistedWatch } from "../src/delegation-watch-store.js";

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

/** setImmediate after IO entered; Promise.resolve only flushes microtasks. */
function eventLoopCheckpoint(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

class Entered {
  count = 0;
  #seen = 0;
  #pending: Array<PromiseWithResolvers<void>> = [];

  enter(): void {
    this.count += 1;
    this.#pending.shift()?.resolve();
  }

  wait(): Promise<void> {
    if (this.count > this.#seen) {
      this.#seen += 1;
      return Promise.resolve();
    }
    const waiter = Promise.withResolvers<void>();
    this.#pending.push(waiter);
    return waiter.promise.then(() => {
      this.#seen += 1;
    });
  }

  waitNext(): Promise<void> {
    const waiter = Promise.withResolvers<void>();
    this.#pending.push(waiter);
    return waiter.promise;
  }
}

function snapshot(
  threadId: string,
  status: DelegationThreadSnapshot["status"],
): DelegationThreadSnapshot {
  return {
    threadId,
    harnessId: "pi",
    status,
    turn: { turnId: `turn-${threadId}`, status },
    progress: [],
    result: { availability: "pending" },
  };
}

function gatedStore() {
  const saveGate = Promise.withResolvers<void>();
  const removeGate = Promise.withResolvers<void>();
  const adoptGate = Promise.withResolvers<void>();
  const saveEntered = new Entered();
  const removeEntered = new Entered();
  const adoptEntered = new Entered();
  const store: DelegationWatchStore & {
    saveGate: PromiseWithResolvers<void>;
    removeGate: PromiseWithResolvers<void>;
    adoptGate: PromiseWithResolvers<void>;
    saveEntered: Entered;
    removeEntered: Entered;
    adoptEntered: Entered;
    saved: PersistedWatch[];
    saves: number;
    removes: number;
    adopts: number;
    release(): void;
  } = {
    saveGate,
    removeGate,
    adoptGate,
    saveEntered,
    removeEntered,
    adoptEntered,
    saved: [],
    saves: 0,
    removes: 0,
    adopts: 0,
    async adopt() {
      this.adopts += 1;
      this.adoptEntered.enter();
      await this.adoptGate.promise;
      return [];
    },
    async save(watch: PersistedWatch) {
      this.saved.push(structuredClone(watch));
      this.saves += 1;
      this.saveEntered.enter();
      await this.saveGate.promise;
    },
    async remove() {
      this.removes += 1;
      this.removeEntered.enter();
      await this.removeGate.promise;
    },
    release() {
      this.saveGate.resolve();
      this.removeGate.resolve();
      this.adoptGate.resolve();
    },
  };
  return store;
}

describe("DelegationWatchService close store drain", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  function track(
    service: DelegationWatchService,
    store: ReturnType<typeof gatedStore>,
    extra?: () => void,
  ) {
    cleanups.push(() => service.close());
    cleanups.push(() => {
      extra?.();
      store.release();
    });
  }

  it("keeps close pending until a gated store save releases", async () => {
    const store = gatedStore();
    store.adoptGate.resolve();
    const service = new DelegationWatchService(api(), {
      store,
      pollIntervalMs: 60_000,
      quietMs: 0,
    });
    track(service, store);
    const watch = service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    await store.saveEntered.wait();
    expect(store.saves).toBeGreaterThan(0);
    const closed = service.close();
    let closedDone = false;
    const closedTracked = closed.then(() => {
      closedDone = true;
    });
    await eventLoopCheckpoint();
    expect(closedDone).toBe(false);
    store.saveGate.resolve();
    store.removeGate.resolve();
    await expect(closedTracked).resolves.toBeUndefined();
    expect(closedDone).toBe(true);
    await watch;
  });

  it("keeps close pending until a gated store remove releases", async () => {
    const store = gatedStore();
    store.adoptGate.resolve();
    store.saveGate.resolve();
    const service = new DelegationWatchService(api(), {
      store,
      pollIntervalMs: 60_000,
      quietMs: 0,
    });
    track(service, store);
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    const unwatch = service.unwatch({ threadId: "child", notifyThreadId: "parent" });
    await store.removeEntered.wait();
    expect(store.removes).toBeGreaterThan(0);
    const closed = service.close();
    let closedDone = false;
    const closedTracked = closed.then(() => {
      closedDone = true;
    });
    await eventLoopCheckpoint();
    expect(closedDone).toBe(false);
    store.removeGate.resolve();
    await expect(closedTracked).resolves.toBeUndefined();
    expect(closedDone).toBe(true);
    await unwatch;
  });

  it("keeps close pending until restore adopt releases", async () => {
    const store = gatedStore();
    store.saveGate.resolve();
    store.removeGate.resolve();
    const service = new DelegationWatchService(api(), {
      store,
      pollIntervalMs: 60_000,
      quietMs: 0,
    });
    track(service, store);
    await store.adoptEntered.wait();
    expect(store.adopts).toBe(1);
    const closed = service.close();
    let closedDone = false;
    const closedTracked = closed.then(() => {
      closedDone = true;
    });
    await eventLoopCheckpoint();
    expect(closedDone).toBe(false);
    store.adoptGate.resolve();
    await expect(closedTracked).resolves.toBeUndefined();
    expect(closedDone).toBe(true);
  });

  it("does not hang close on a scheduled never-resolving observation read", async () => {
    const store = gatedStore();
    store.adoptGate.resolve();
    store.saveGate.resolve();
    store.removeGate.resolve();
    const observationEntered = new Entered();
    let childReads = 0;
    const service = new DelegationWatchService(
      api({
        read: async ({ threadId }) => {
          if (threadId !== "child") return snapshot(threadId, "running");
          childReads += 1;
          if (childReads === 1) return snapshot("child", "running");
          observationEntered.enter();
          return never();
        },
      }),
      { store, pollIntervalMs: 0, quietMs: 0 },
    );
    track(service, store);
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    await observationEntered.wait();
    await expect(service.close()).resolves.toBeUndefined();
    expect(observationEntered.count).toBeGreaterThan(0);
  });

  it("does not hang close on a background watch send and still writes the required receipt", async () => {
    const store = gatedStore();
    store.adoptGate.resolve();
    const sendGate = Promise.withResolvers<void>();
    const sendEntered = new Entered();
    const sendFinished = Promise.withResolvers<void>();
    let sendRejected = false;
    let sends = 0;
    const service = new DelegationWatchService(
      api({
        send: async (input) => {
          sends += 1;
          if (sends === 1) {
            throw new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");
          }
          sendEntered.enter();
          try {
            await sendGate.promise;
            return { threadId: input.threadId, turnId: "notified-turn" };
          } catch (error) {
            sendRejected = true;
            throw error;
          } finally {
            sendFinished.resolve();
          }
        },
      }),
      { store, pollIntervalMs: 0, quietMs: 0 },
    );
    track(service, store, () => sendGate.resolve());
    store.saveGate.resolve();
    await service.mail({
      threadId: "parent",
      message: "hello",
      watch: { notifyThreadId: "child", timeoutMs: 60_000 },
    });
    await sendEntered.wait();
    const original = store.saved.find((record) => record.message === "hello");
    expect(original).toBeDefined();
    const receiptSave = store.saveEntered.waitNext();
    await expect(service.close()).resolves.toBeUndefined();
    expect(sendRejected).toBe(false);
    sendGate.resolve();
    await receiptSave;
    await sendFinished.promise;
    expect(sendRejected).toBe(false);
    const receipt = store.saved.find((record) => record.mailDelivered === true);
    expect(receipt).toBeDefined();
    expect(receipt?.mailDelivered).toBe(true);
    expect(receipt?.id).toBe(original?.id);
    expect(receipt?.threadId).toBe(original?.threadId);
    expect(receipt?.message).toBe(original?.message);
    expect(receipt?.watchAfterDelivery?.notifyThreadId).toBe(
      original?.watchAfterDelivery?.notifyThreadId,
    );
    expect(original?.watchAfterDelivery?.notifyThreadId).toBe("child");
    expect(typeof original?.deadline).toBe("number");
    expect(receipt?.deadline).toBe(original?.deadline);
  });

  it("does not enter optional remove after close while a pending delivery send returns", async () => {
    const store = gatedStore();
    store.adoptGate.resolve();
    store.saveGate.resolve();
    const sendGate = Promise.withResolvers<void>();
    const sendEntered = new Entered();
    const sendFinished = Promise.withResolvers<void>();
    let childReads = 0;
    const service = new DelegationWatchService(
      api({
        read: async ({ threadId }) => {
          if (threadId !== "child") return snapshot(threadId, "running");
          childReads += 1;
          if (childReads === 1) return snapshot("child", "running");
          return snapshot("child", "completed");
        },
        send: async (input) => {
          sendEntered.enter();
          try {
            await sendGate.promise;
            return { threadId: input.threadId, turnId: "notified-turn" };
          } finally {
            sendFinished.resolve();
          }
        },
      }),
      { store, pollIntervalMs: 0, quietMs: 0 },
    );
    track(service, store, () => sendGate.resolve());
    const watched = await service.watch({
      threadId: "child",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
    });
    expect(watched.state).toBe("watching");
    expect(childReads).toBeGreaterThanOrEqual(1);
    await sendEntered.wait();
    expect(childReads).toBeGreaterThan(1);
    const removesAtClose = store.removeEntered.count;
    await expect(service.close()).resolves.toBeUndefined();
    sendGate.resolve();
    await sendFinished.promise;
    await eventLoopCheckpoint();
    expect(store.removeEntered.count).toBe(removesAtClose);
  });

  it("lets a second close stay pending before the gate and settle after it", async () => {
    const store = gatedStore();
    store.adoptGate.resolve();
    const service = new DelegationWatchService(api(), {
      store,
      pollIntervalMs: 60_000,
      quietMs: 0,
    });
    track(service, store);
    const watch = service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    await store.saveEntered.wait();
    const first = service.close();
    const second = service.close();
    let firstDone = false;
    let secondDone = false;
    const firstTracked = first.then(() => {
      firstDone = true;
    });
    const secondTracked = second.then(() => {
      secondDone = true;
    });
    await eventLoopCheckpoint();
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);
    store.saveGate.resolve();
    store.removeGate.resolve();
    await expect(Promise.all([firstTracked, secondTracked])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    await watch;
  });

  it("does not start a later timer persist after close", async () => {
    vi.useFakeTimers();
    try {
      const store = gatedStore();
      store.adoptGate.resolve();
      store.saveGate.resolve();
      store.removeGate.resolve();
      const service = new DelegationWatchService(api(), { store, pollIntervalMs: 10, quietMs: 0 });
      track(service, store);
      await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
      const saves = store.saves;
      await service.close();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.saves).toBe(saves);
    } finally {
      vi.useRealTimers();
    }
  });
});

function api(
  options: {
    read?: (input: { threadId: string }) => Promise<DelegationThreadSnapshot>;
    send?: (input: ThreadSendInput) => Promise<{ threadId: string; turnId: string }>;
  } = {},
) {
  return {
    read:
      options.read ?? (async ({ threadId }: { threadId: string }) => snapshot(threadId, "running")),
    send:
      options.send ??
      (async (input: ThreadSendInput) => ({ threadId: input.threadId, turnId: "notified-turn" })),
  };
}

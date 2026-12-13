import { createSecretKey, type KeyObject } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DotStateError,
  DotStateStore,
  type DotIdentity,
  type DotStateErrorCode,
} from "../src/dot-state.js";

const SNAPSHOT_FILE = "dot-state-v1.json";
const LOCK_FILE = ".dot-state-v1.lock";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const START = 1_700_000_000_000;
const IDENTITY: DotIdentity = { principal: "plugin:dot-prototype", session: "session-alpha" };
const CALLBACK_URL = "https://connector.example/dot/callback";

const directories: string[] = [];
const stores: DotStateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0).reverse()) store.close();
  for (const directory of directories.splice(0).reverse()) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function freshDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "codexhost-dot-state-"));
  directories.push(directory);
  return directory;
}

function openStore(directory: string, now: () => number, replayKey?: KeyObject): DotStateStore {
  const store = new DotStateStore(directory, now, replayKey);
  stores.push(store);
  return store;
}

function mutableClock(start = START): {
  now: () => number;
  set: (value: number) => void;
  advance: (ms: number) => void;
} {
  let value = start;
  return {
    now: () => value,
    set: (next) => {
      value = next;
    },
    advance: (ms) => {
      value += ms;
    },
  };
}

function expectCode(operation: () => unknown, code: DotStateErrorCode): void {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(DotStateError);
    expect((error as DotStateError).code).toBe(code);
    return;
  }
  throw new Error(`expected DotStateError ${code}`);
}

function provision(
  store: DotStateStore,
  identity: DotIdentity = IDENTITY,
  secret = "callback-secret-1",
): { bindingId: string; expiresAt: number } {
  const pairing = store.createPairing(identity);
  const grant = store.redeemPairing(identity, pairing.challenge);
  store.attachSubscription(identity, grant.bindingId, {
    id: "callback-1",
    url: CALLBACK_URL,
    secret,
    expiresAt: grant.expiresAt,
  });
  return grant;
}

function snapshotText(directory: string): string {
  return readFileSync(join(directory, SNAPSHOT_FILE), "utf8");
}

function writeSnapshot(directory: string, value: string): void {
  const snapshotPath = join(directory, SNAPSHOT_FILE);
  writeFileSync(snapshotPath, value, { mode: 0o600 });
  chmodSync(snapshotPath, 0o600);
}

describe("DotStateStore pairing", () => {
  it("issues single-use ten-minute pairings and one-hour pending bindings", () => {
    const clock = mutableClock();
    const store = openStore(freshDirectory(), clock.now);
    const pairing = store.createPairing(IDENTITY);
    expect(pairing.expiresAt - clock.now()).toBe(10 * MINUTE_MS);

    const grant = store.redeemPairing(IDENTITY, pairing.challenge);
    expect(grant.expiresAt - clock.now()).toBe(HOUR_MS);
    expect(store.bindingExpiry(IDENTITY, grant.bindingId)).toBe(grant.expiresAt);
    expectCode(() => store.redeemPairing(IDENTITY, pairing.challenge), "DENIED");
    expectCode(
      () => store.createRequest(IDENTITY, grant.bindingId, "request-1", "hello"),
      "DENIED",
    );

    const otherSession: DotIdentity = { principal: IDENTITY.principal, session: "session-beta" };
    expectCode(
      () =>
        store.attachSubscription(otherSession, grant.bindingId, {
          id: "callback-1",
          url: CALLBACK_URL,
          secret: "callback-secret-1",
          expiresAt: grant.expiresAt,
        }),
      "DENIED",
    );
  });

  it("rejects pairings after ten minutes and for another principal or session", () => {
    const clock = mutableClock();
    const store = openStore(freshDirectory(), clock.now);
    const pairing = store.createPairing(IDENTITY);
    const otherPrincipal: DotIdentity = { principal: "plugin:other", session: IDENTITY.session };
    const otherSession: DotIdentity = { principal: IDENTITY.principal, session: "session-beta" };

    expectCode(() => store.redeemPairing(otherPrincipal, pairing.challenge), "DENIED");
    expectCode(() => store.redeemPairing(otherSession, pairing.challenge), "DENIED");
    clock.advance(10 * MINUTE_MS);
    expectCode(() => store.redeemPairing(IDENTITY, pairing.challenge), "DENIED");
  });

  it("denies every binding operation for a drifted principal or session", () => {
    const clock = mutableClock();
    const store = openStore(freshDirectory(), clock.now);
    const { bindingId } = provision(store);
    const receipt = store.createRequest(IDENTITY, bindingId, "request-1", "question");
    expect(store.beginDelivery(IDENTITY, bindingId, "request-1")).toEqual({
      eventId: receipt.eventId,
      requestId: "request-1",
      bindingId,
    });

    const drifted: DotIdentity[] = [
      { principal: IDENTITY.principal, session: "session-beta" },
      { principal: "plugin:other", session: IDENTITY.session },
    ];
    for (const identity of drifted) {
      expectCode(() => store.bindingExpiry(identity, bindingId), "DENIED");
      expectCode(() => store.subscription(identity, bindingId), "DENIED");
      expectCode(() => store.createRequest(identity, bindingId, "request-2", "text"), "DENIED");
      expectCode(() => store.beginDelivery(identity, bindingId, "request-1"), "DENIED");
      expectCode(
        () => store.finishDelivery(identity, bindingId, "request-1", "accepted"),
        "DENIED",
      );
      expectCode(() => store.inspect(identity, bindingId, "request-1"), "DENIED");
      expectCode(
        () => store.readRequest(identity, bindingId, "request-1", receipt.eventId),
        "DENIED",
      );
      expectCode(
        () => store.reply(identity, bindingId, "request-1", receipt.eventId, "answer"),
        "DENIED",
      );
      expectCode(() => store.revoke(identity, bindingId), "DENIED");
      expectCode(
        () =>
          store.attachSubscription(identity, bindingId, {
            id: "callback-1",
            url: CALLBACK_URL,
            secret: "callback-secret-2",
            expiresAt: clock.now() + MINUTE_MS,
          }),
        "DENIED",
      );
    }
    expect(store.inspect(IDENTITY, bindingId, "request-1").delivery).toBe("attempted");
  });
});

describe("DotStateStore delivery persistence", () => {
  it("turns an unfinished delivery into unknown on reopen and never resends", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const first = openStore(directory, clock.now);
    const { bindingId } = provision(first);
    const receipt = first.createRequest(IDENTITY, bindingId, "request-1", "hello");
    expect(receipt.delivery).toBe("pending");
    expect(receipt.directConversationConnected).toBe(false);

    const delivery = first.beginDelivery(IDENTITY, bindingId, "request-1");
    expect(delivery).toEqual({ eventId: receipt.eventId, requestId: "request-1", bindingId });
    expect(first.beginDelivery(IDENTITY, bindingId, "request-1")).toBeUndefined();
    first.close();

    const second = openStore(directory, clock.now);
    expect(second.inspect(IDENTITY, bindingId, "request-1")).toMatchObject({
      delivery: "unknown",
      directConversationConnected: false,
    });
    expect(second.beginDelivery(IDENTITY, bindingId, "request-1")).toBeUndefined();
    expectCode(
      () => second.finishDelivery(IDENTITY, bindingId, "request-1", "accepted"),
      "CONFLICT",
    );
    second.close();

    const third = openStore(directory, clock.now);
    expect(third.inspect(IDENTITY, bindingId, "request-1").delivery).toBe("unknown");
    expect(third.beginDelivery(IDENTITY, bindingId, "request-1")).toBeUndefined();
  });
});

describe("DotStateStore replies", () => {
  it("correlates replies to the delivered event and rejects conflicting duplicates", () => {
    const store = openStore(freshDirectory(), mutableClock().now);
    const { bindingId, expiresAt } = provision(store);
    const receipt = store.createRequest(IDENTITY, bindingId, "request-1", "question");
    expect(receipt.expiresAt).toBeLessThanOrEqual(expiresAt);

    expectCode(
      () => store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "early"),
      "DENIED",
    );
    expect(store.beginDelivery(IDENTITY, bindingId, "request-1")).toBeDefined();
    expectCode(
      () => store.reply(IDENTITY, bindingId, "request-1", "wrong-event", "answer"),
      "DENIED",
    );
    expectCode(() => store.readRequest(IDENTITY, bindingId, "request-1", "wrong-event"), "DENIED");
    expect(store.readRequest(IDENTITY, bindingId, "request-1", receipt.eventId)).toEqual({
      requestId: "request-1",
      bindingId,
      eventId: receipt.eventId,
      text: "question",
    });
    expect(store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "answer")).toEqual({
      requestId: "request-1",
      eventId: receipt.eventId,
      received: true,
    });
    expect(store.inspect(IDENTITY, bindingId, "request-1").reply).toBe("answer");
    expect(store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "answer")).toEqual({
      requestId: "request-1",
      eventId: receipt.eventId,
      received: true,
    });
    expectCode(
      () => store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "different"),
      "CONFLICT",
    );

    expect(store.createRequest(IDENTITY, bindingId, "request-1", "question").eventId).toBe(
      receipt.eventId,
    );
    expectCode(
      () => store.createRequest(IDENTITY, bindingId, "request-1", "different"),
      "CONFLICT",
    );

    store.finishDelivery(IDENTITY, bindingId, "request-1", "accepted");
    expect(store.inspect(IDENTITY, bindingId, "request-1")).toMatchObject({
      delivery: "accepted",
      reply: "answer",
    });
    store.finishDelivery(IDENTITY, bindingId, "request-1", "accepted");
    expectCode(
      () => store.finishDelivery(IDENTITY, bindingId, "request-1", "rejected"),
      "CONFLICT",
    );
    expect(store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "answer")).toEqual({
      requestId: "request-1",
      eventId: receipt.eventId,
      received: true,
    });
    expectCode(
      () => store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "a".repeat(4097)),
      "LIMIT",
    );
  });
});

describe("DotStateStore revocation and expiry", () => {
  it("accepts only an exact authenticated replay across reopen, with a fixed short expiry and no redacted data restored", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const keyBytes = Buffer.from("only-for-test-unsubscribe-replay-key");
    let store = openStore(directory, clock.now, createSecretKey(keyBytes));
    const { bindingId } = provision(store, IDENTITY, "test-callback-secret");
    store.createRequest(IDENTITY, bindingId, "unsub-request", "discarded-request-body");
    const closeSubscription = () =>
      store.unsubscribe(IDENTITY, bindingId, "callback-1", CALLBACK_URL);
    closeSubscription();
    const persisted = snapshotText(directory);
    for (const value of [
      CALLBACK_URL,
      "test-callback-secret",
      "discarded-request-body",
      keyBytes.toString(),
      keyBytes.toString("hex"),
      keyBytes.toString("base64"),
    ]) {
      expect(persisted).not.toContain(value);
    }
    const proof = JSON.parse(persisted).tombstones[0].unsubscribe;
    expect(proof).toEqual({
      tag: expect.stringMatching(/^[a-f0-9]{64}$/),
      until: START + 5 * MINUTE_MS,
    });
    store.close();
    for (const wrongKey of [undefined, createSecretKey(Buffer.alloc(32, 8))]) {
      store = openStore(directory, clock.now, wrongKey);
      expectCode(closeSubscription, "DENIED");
      store.close();
    }
    store = openStore(directory, clock.now, createSecretKey(keyBytes));
    const reopened = snapshotText(directory);
    clock.advance(5 * MINUTE_MS - 1);
    closeSubscription();
    expect(snapshotText(directory)).toBe(reopened);
    expectCode(() => store.unsubscribe(IDENTITY, bindingId, "wrong-id", CALLBACK_URL), "DENIED");
    clock.advance(1);
    expectCode(closeSubscription, "DENIED");
    expect(snapshotText(directory)).not.toContain(proof.tag);
    expect(store.inspect(IDENTITY, bindingId, "unsub-request").revoked).toBe(true);
  });

  it("does not mint or backfill a proof on owner revoke, expiry, or unkeyed unsubscribe", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    let store = openStore(directory, clock.now);
    const legacy = provision(store);
    store.unsubscribe(IDENTITY, legacy.bindingId, "callback-1", CALLBACK_URL);
    store.close();
    store = openStore(directory, clock.now, createSecretKey(Buffer.alloc(32, 2)));
    const owner = provision(store);
    const expired = provision(store);
    store.revoke(IDENTITY, owner.bindingId);
    clock.advance(HOUR_MS);
    for (const { bindingId } of [legacy, owner, expired]) {
      expectCode(
        () => store.unsubscribe(IDENTITY, bindingId, "callback-1", CALLBACK_URL),
        "DENIED",
      );
    }
    expect(snapshotText(directory)).not.toContain('"unsubscribe"');
  });

  it("caps replay at the subscription expiry and refuses invalid proof snapshots", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const key = createSecretKey(Buffer.alloc(32, 3));
    const store = openStore(directory, clock.now, key);
    const { bindingId } = provision(store);
    store.attachSubscription(IDENTITY, bindingId, {
      id: "callback-1",
      url: CALLBACK_URL,
      secret: "callback-secret-1",
      expiresAt: START + MINUTE_MS,
    });
    store.unsubscribe(IDENTITY, bindingId, "callback-1", CALLBACK_URL);
    const snapshot = JSON.parse(snapshotText(directory));
    expect(snapshot.tombstones[0].unsubscribe.until).toBe(START + MINUTE_MS);
    clock.advance(MINUTE_MS);
    expectCode(() => store.unsubscribe(IDENTITY, bindingId, "callback-1", CALLBACK_URL), "DENIED");
    store.close();
    snapshot.tombstones[0].unsubscribe.until = START + 2 * MINUTE_MS;
    writeSnapshot(directory, JSON.stringify(snapshot));
    const tampered = openStore(directory, clock.now, key);
    expectCode(
      () => tampered.unsubscribe(IDENTITY, bindingId, "callback-1", CALLBACK_URL),
      "DENIED",
    );
    tampered.close();
    snapshot.tombstones[0].unsubscribe.until = START + HOUR_MS;
    writeSnapshot(directory, JSON.stringify(snapshot));
    expectCode(() => openStore(directory, clock.now, key), "STATE_CORRUPT");
    expectCode(
      () => openStore(freshDirectory(), clock.now, createSecretKey(Buffer.alloc(16))),
      "INVALID_ARGUMENT",
    );
  });

  it("does not acknowledge unsubscribe or expose its proof when the atomic state write fails", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now, createSecretKey(Buffer.alloc(32, 4)));
    const { bindingId } = provision(store);
    const before = snapshotText(directory);
    const unsubscribe = () => store.unsubscribe(IDENTITY, bindingId, "callback-1", CALLBACK_URL);
    chmodSync(directory, 0o500);
    try {
      expectCode(unsubscribe, "STATE_WRITE_FAILED");
      expect(snapshotText(directory)).toBe(before);
      expect(store.subscription(IDENTITY, bindingId).id).toBe("callback-1");
    } finally {
      chmodSync(directory, 0o700);
    }
    unsubscribe();
  });

  it("deletes secrets and text on revocation and keeps only a timed tombstone", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    const { bindingId } = provision(store, IDENTITY, "revocation-secret-value");
    store.createRequest(IDENTITY, bindingId, "request-1", "revocation-request-text");
    store.beginDelivery(IDENTITY, bindingId, "request-1");
    store.reply(
      IDENTITY,
      bindingId,
      "request-1",
      store.inspect(IDENTITY, bindingId, "request-1").eventId,
      "revocation-reply-text",
    );

    store.revoke(IDENTITY, bindingId);
    const terminal = store.inspect(IDENTITY, bindingId, "request-1");
    expect(terminal).toMatchObject({
      revoked: true,
      delivery: "unknown",
      directConversationConnected: false,
    });
    expect(terminal.text).toBeUndefined();
    expect(terminal.reply).toBeUndefined();
    expectCode(() => store.subscription(IDENTITY, bindingId), "DENIED");
    expectCode(() => store.createRequest(IDENTITY, bindingId, "request-2", "text"), "DENIED");
    expectCode(() => store.beginDelivery(IDENTITY, bindingId, "request-1"), "DENIED");
    expectCode(() => store.finishDelivery(IDENTITY, bindingId, "request-1", "accepted"), "DENIED");
    expectCode(
      () => store.readRequest(IDENTITY, bindingId, "request-1", terminal.eventId),
      "DENIED",
    );
    expectCode(
      () => store.reply(IDENTITY, bindingId, "request-1", terminal.eventId, "text"),
      "DENIED",
    );
    store.revoke(IDENTITY, bindingId);

    const persisted = snapshotText(directory);
    expect(persisted).not.toContain("revocation-secret-value");
    expect(persisted).not.toContain("revocation-request-text");
    expect(persisted).not.toContain("revocation-reply-text");
    expect(persisted).toContain(bindingId);

    clock.advance(6 * DAY_MS);
    expect(store.inspect(IDENTITY, bindingId, "request-1").revoked).toBe(true);
    clock.advance(DAY_MS + 1);
    expectCode(() => store.inspect(IDENTITY, bindingId, "request-1"), "NOT_FOUND");
  });

  it("deletes request content at request expiry while the binding stays live", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    const { bindingId } = provision(store);
    const receipt = store.createRequest(IDENTITY, bindingId, "request-1", "short-lived-text");
    store.beginDelivery(IDENTITY, bindingId, "request-1");
    store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "short-lived-reply");

    clock.advance(10 * MINUTE_MS);
    const expired = store.inspect(IDENTITY, bindingId, "request-1");
    expect(expired).toMatchObject({ expired: true, delivery: "unknown", revoked: false });
    expect(expired.text).toBeUndefined();
    expect(expired.reply).toBeUndefined();
    expectCode(
      () => store.readRequest(IDENTITY, bindingId, "request-1", receipt.eventId),
      "DENIED",
    );
    expectCode(() => store.beginDelivery(IDENTITY, bindingId, "request-1"), "DENIED");
    expectCode(() => store.finishDelivery(IDENTITY, bindingId, "request-1", "accepted"), "DENIED");
    expectCode(
      () => store.createRequest(IDENTITY, bindingId, "request-1", "short-lived-text"),
      "DENIED",
    );

    const persisted = snapshotText(directory);
    expect(persisted).not.toContain("short-lived-text");
    expect(persisted).not.toContain("short-lived-reply");
    expect(persisted).toContain("callback-secret-1");
  });

  it("deletes binding content at binding expiry and removes the tombstone after seven days", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    const { bindingId, expiresAt } = provision(store);
    const receipt = store.createRequest(IDENTITY, bindingId, "request-1", "expiring-request-text");
    store.beginDelivery(IDENTITY, bindingId, "request-1");
    store.reply(IDENTITY, bindingId, "request-1", receipt.eventId, "expiring-reply-text");

    clock.set(expiresAt);
    const terminal = store.inspect(IDENTITY, bindingId, "request-1");
    expect(terminal).toMatchObject({ expired: true, revoked: false, delivery: "unknown" });
    expect(terminal.text).toBeUndefined();
    expect(terminal.reply).toBeUndefined();
    expectCode(() => store.subscription(IDENTITY, bindingId), "DENIED");
    expectCode(
      () => store.readRequest(IDENTITY, bindingId, "request-1", receipt.eventId),
      "DENIED",
    );

    const persisted = snapshotText(directory);
    expect(persisted).not.toContain("callback-secret-1");
    expect(persisted).not.toContain("expiring-request-text");
    expect(persisted).not.toContain("expiring-reply-text");
    expect(persisted).toContain(bindingId);

    clock.advance(7 * DAY_MS);
    expectCode(() => store.inspect(IDENTITY, bindingId, "request-1"), "NOT_FOUND");
    expect(snapshotText(directory)).not.toContain(bindingId);
  });

  it("scrubs subscription secrets at expiry and allows only same-callback refresh", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    const pairing = store.createPairing(IDENTITY);
    const grant = store.redeemPairing(IDENTITY, pairing.challenge);
    store.attachSubscription(IDENTITY, grant.bindingId, {
      id: "callback-1",
      url: CALLBACK_URL,
      secret: "short-lived-secret",
      expiresAt: clock.now() + MINUTE_MS,
    });
    const receipt = store.createRequest(IDENTITY, grant.bindingId, "request-1", "queued");

    expectCode(
      () =>
        store.attachSubscription(IDENTITY, grant.bindingId, {
          id: "callback-2",
          url: CALLBACK_URL,
          secret: "other-secret",
          expiresAt: clock.now() + MINUTE_MS,
        }),
      "CONFLICT",
    );
    expectCode(
      () =>
        store.attachSubscription(IDENTITY, grant.bindingId, {
          id: "callback-1",
          url: "https://other.example/callback",
          secret: "other-secret",
          expiresAt: clock.now() + MINUTE_MS,
        }),
      "CONFLICT",
    );
    expectCode(
      () =>
        store.attachSubscription(IDENTITY, grant.bindingId, {
          id: "callback-1",
          url: CALLBACK_URL,
          secret: "other-secret",
          expiresAt: clock.now(),
        }),
      "INVALID_ARGUMENT",
    );
    expectCode(
      () =>
        store.attachSubscription(IDENTITY, grant.bindingId, {
          id: "callback-1",
          url: CALLBACK_URL,
          secret: "other-secret",
          expiresAt: clock.now() + HOUR_MS + 1,
        }),
      "INVALID_ARGUMENT",
    );
    expectCode(
      () =>
        store.attachSubscription(IDENTITY, grant.bindingId, {
          id: "callback-1",
          url: CALLBACK_URL,
          secret: "other-secret",
          expiresAt: grant.expiresAt + 1,
        }),
      "INVALID_ARGUMENT",
    );

    clock.advance(MINUTE_MS);
    expectCode(() => store.subscription(IDENTITY, grant.bindingId), "DENIED");
    expectCode(() => store.beginDelivery(IDENTITY, grant.bindingId, "request-1"), "DENIED");
    expect(snapshotText(directory)).not.toContain("short-lived-secret");

    expectCode(
      () =>
        store.attachSubscription(IDENTITY, grant.bindingId, {
          id: "callback-2",
          url: CALLBACK_URL,
          secret: "other-secret",
          expiresAt: clock.now() + MINUTE_MS,
        }),
      "CONFLICT",
    );
    store.attachSubscription(IDENTITY, grant.bindingId, {
      id: "callback-1",
      url: CALLBACK_URL,
      secret: "rotated-secret",
      expiresAt: clock.now() + MINUTE_MS,
    });
    expect(store.subscription(IDENTITY, grant.bindingId).secret).toBe("rotated-secret");
    expect(store.beginDelivery(IDENTITY, grant.bindingId, "request-1")?.eventId).toBe(
      receipt.eventId,
    );
  });
});

describe("DotStateStore durability", () => {
  it("refuses malformed or unknown snapshots without resetting them", () => {
    const directory = freshDirectory();
    const malformed = "{not json";
    writeSnapshot(directory, malformed);
    expectCode(() => new DotStateStore(directory, () => START), "STATE_CORRUPT");
    expect(snapshotText(directory)).toBe(malformed);

    const unknownSchema = JSON.stringify({
      schema: "codexhost.dot-state.v2",
      clockHighWater: 0,
      pairings: [],
      bindings: [],
      tombstones: [],
    });
    writeSnapshot(directory, unknownSchema);
    expectCode(() => new DotStateStore(directory, () => START), "STATE_CORRUPT");
    expect(snapshotText(directory)).toBe(unknownSchema);

    const invalidShape = JSON.stringify({
      schema: "codexhost.dot-state.v1",
      clockHighWater: 0,
      pairings: "nope",
      bindings: [],
      tombstones: [],
    });
    writeSnapshot(directory, invalidShape);
    expectCode(() => new DotStateStore(directory, () => START), "STATE_CORRUPT");
    expect(snapshotText(directory)).toBe(invalidShape);

    const valid = JSON.stringify({
      schema: "codexhost.dot-state.v1",
      clockHighWater: 0,
      pairings: [],
      bindings: [],
      tombstones: [],
    });
    writeSnapshot(directory, valid);
    const store = openStore(directory, () => START);
    expect(store.createPairing(IDENTITY).challenge).toBeTypeOf("string");
  });

  it("refuses a second owner and never reclaims a stale lock", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    expectCode(() => new DotStateStore(directory, clock.now), "STATE_LOCKED");
    expect(store.createPairing(IDENTITY).challenge).toBeTypeOf("string");
    store.close();
    const reopened = openStore(directory, clock.now);
    expect(reopened.createPairing(IDENTITY).challenge).toBeTypeOf("string");

    const staleDirectory = freshDirectory();
    writeFileSync(
      join(staleDirectory, LOCK_FILE),
      JSON.stringify({ pid: 999_999, acquiredAt: 1 }),
      { mode: 0o600 },
    );
    expectCode(() => new DotStateStore(staleDirectory, clock.now), "STATE_LOCKED");
  });

  it("keeps in-memory state unchanged when persistence fails", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    const { bindingId } = provision(store);

    chmodSync(directory, 0o500);
    try {
      expectCode(
        () => store.createRequest(IDENTITY, bindingId, "request-1", "failed-write-text"),
        "STATE_WRITE_FAILED",
      );
    } finally {
      chmodSync(directory, 0o700);
    }
    expectCode(() => store.inspect(IDENTITY, bindingId, "request-1"), "NOT_FOUND");
    expect(snapshotText(directory)).not.toContain("failed-write-text");
    expect(store.createRequest(IDENTITY, bindingId, "request-1", "hello").delivery).toBe("pending");
  });

  it("rejects relative, shared, and symlinked state directories", () => {
    expectCode(() => new DotStateStore("relative/dot-state", () => START), "INVALID_DIRECTORY");
    if (process.platform === "win32") return;

    const shared = freshDirectory();
    chmodSync(shared, 0o755);
    try {
      expectCode(() => new DotStateStore(shared, () => START), "INVALID_DIRECTORY");
    } finally {
      chmodSync(shared, 0o700);
    }

    const target = freshDirectory();
    const link = join(freshDirectory(), "state-link");
    symlinkSync(target, link, "dir");
    expectCode(() => new DotStateStore(link, () => START), "INVALID_DIRECTORY");
  });
});

describe("DotStateStore limits and clock", () => {
  it("enforces request, text, binding, and pairing limits", () => {
    const clock = mutableClock();
    const requestStore = openStore(freshDirectory(), clock.now);
    const { bindingId } = provision(requestStore);
    for (let index = 0; index < 100; index += 1) {
      requestStore.createRequest(IDENTITY, bindingId, `request-${index}`, `text-${index}`);
    }
    expectCode(
      () => requestStore.createRequest(IDENTITY, bindingId, "request-100", "text-100"),
      "LIMIT",
    );
    expect(requestStore.createRequest(IDENTITY, bindingId, "request-0", "text-0").requestId).toBe(
      "request-0",
    );

    const textStore = openStore(freshDirectory(), clock.now);
    const textBinding = provision(textStore);
    expect(
      textStore.createRequest(IDENTITY, textBinding.bindingId, "max", "a".repeat(4096)).requestId,
    ).toBe("max");
    expectCode(
      () => textStore.createRequest(IDENTITY, textBinding.bindingId, "over", "a".repeat(4097)),
      "LIMIT",
    );

    const bindingStore = openStore(freshDirectory(), clock.now);
    const bindingIds: string[] = [];
    for (let index = 0; index < 100; index += 1) {
      const pairing = bindingStore.createPairing(IDENTITY);
      bindingIds.push(bindingStore.redeemPairing(IDENTITY, pairing.challenge).bindingId);
    }
    const blocked = bindingStore.createPairing(IDENTITY);
    expectCode(() => bindingStore.redeemPairing(IDENTITY, blocked.challenge), "LIMIT");
    const firstBinding = bindingIds[0];
    if (!firstBinding) throw new Error("missing binding");
    bindingStore.revoke(IDENTITY, firstBinding);
    expect(bindingStore.redeemPairing(IDENTITY, blocked.challenge).bindingId).toBeTypeOf("string");

    const pairingStore = openStore(freshDirectory(), clock.now);
    for (let index = 0; index < 100; index += 1) pairingStore.createPairing(IDENTITY);
    expectCode(() => pairingStore.createPairing(IDENTITY), "LIMIT");
    clock.advance(10 * MINUTE_MS);
    expect(pairingStore.createPairing(IDENTITY).challenge).toBeTypeOf("string");
  });

  it("refuses wall-clock reversal across reopen and within a session", () => {
    const clock = mutableClock();
    const directory = freshDirectory();
    const store = openStore(directory, clock.now);
    const pairing = store.createPairing(IDENTITY);

    clock.set(START - 1);
    expectCode(() => store.createPairing(IDENTITY), "CLOCK_REVERSED");
    clock.set(START);
    store.close();

    clock.set(START - 1);
    expectCode(() => new DotStateStore(directory, clock.now), "CLOCK_REVERSED");
    clock.set(START + 1);
    const reopened = openStore(directory, clock.now);
    expect(reopened.redeemPairing(IDENTITY, pairing.challenge).bindingId).toBeTypeOf("string");
  });

  it("closes idempotently and denies further operations", () => {
    const directory = freshDirectory();
    const store = openStore(directory, () => START);
    const pairing = store.createPairing(IDENTITY);
    store.close();
    store.close();
    expectCode(() => store.redeemPairing(IDENTITY, pairing.challenge), "STATE_CLOSED");

    const reopened = openStore(directory, () => START);
    expect(reopened.redeemPairing(IDENTITY, pairing.challenge).bindingId).toBeTypeOf("string");
  });
});

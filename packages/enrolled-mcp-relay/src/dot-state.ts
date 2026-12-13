import { createHmac, KeyObject, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const SNAPSHOT_FILE = "dot-state-v1.json";
const LOCK_FILE = ".dot-state-v1.lock";
const SNAPSHOT_SCHEMA = "codexhost.dot-state.v1";

const MAX_IDENTITY_BYTES = 256;
const MAX_CHALLENGE_BYTES = 128;
const MAX_BINDING_ID_BYTES = 128;
const MAX_REQUEST_ID_BYTES = 128;
const MAX_EVENT_ID_BYTES = 128;
const MAX_SUBSCRIPTION_ID_BYTES = 256;
const MAX_SUBSCRIPTION_URL_BYTES = 2048;
const MAX_SECRET_BYTES = 512;
const MAX_TEXT_BYTES = 4096;

const MAX_PAIRINGS = 100;
const MAX_BINDINGS = 100;
const MAX_REQUESTS_PER_BINDING = 100;
const MAX_TOMBSTONES = 4096;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;

const PAIRING_TTL_MS = 10 * 60_000;
const BINDING_TTL_MS = 60 * 60_000;
const REQUEST_TTL_MS = 10 * 60_000;
const MAX_LIFETIME_MS = 60 * 60_000;
const TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const UNSUBSCRIBE_REPLAY_MS = 5 * 60_000;

/**
 * Values are authenticated by the adapter before they reach this store.
 * `session` correlates one authenticated session; it never grants authority.
 */
export interface DotIdentity {
  principal: string;
  session: string;
}

export interface DotPairingOffer {
  challenge: string;
  expiresAt: number;
}

export interface DotBindingGrant {
  bindingId: string;
  expiresAt: number;
}

export interface DotSubscription {
  id: string;
  url: string;
  secret: string;
  expiresAt: number;
}

export type DotDeliveryState = "pending" | "attempted" | "accepted" | "rejected" | "unknown";

export interface DotRequestReceipt {
  requestId: string;
  bindingId: string;
  eventId: string;
  delivery: DotDeliveryState;
  reply?: string;
  text?: string;
  expiresAt: number;
  revoked: boolean;
  expired: boolean;
  directConversationConnected: false;
}

export interface DotRequestDelivery {
  eventId: string;
  requestId: string;
  bindingId: string;
}

export interface DotRequestContent {
  requestId: string;
  bindingId: string;
  eventId: string;
  text: string;
}

export interface DotReplyReceipt {
  requestId: string;
  eventId: string;
  received: true;
}

export type DotStateErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_DIRECTORY"
  | "STATE_LOCKED"
  | "STATE_CORRUPT"
  | "STATE_CLOSED"
  | "STATE_WRITE_FAILED"
  | "CLOCK_INVALID"
  | "CLOCK_REVERSED"
  | "NOT_FOUND"
  | "DENIED"
  | "CONFLICT"
  | "LIMIT";

export class DotStateError extends Error {
  readonly code: DotStateErrorCode;

  constructor(code: DotStateErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DotStateError";
    this.code = code;
  }
}

interface PairingRecord {
  challenge: string;
  principal: string;
  session: string;
  createdAt: number;
  expiresAt: number;
}

interface SubscriptionRecord {
  id: string;
  url: string;
  /** Cleared when the subscription expires; the callback identity stays pinned. */
  secret: string | null;
  expiresAt: number;
}

interface RequestRecord {
  requestId: string;
  eventId: string;
  text?: string;
  createdAt: number;
  expiresAt: number;
  delivery: DotDeliveryState;
  reply?: string;
  replyAt?: number;
}

interface BindingRecord {
  bindingId: string;
  principal: string;
  session: string;
  createdAt: number;
  expiresAt: number;
  subscription?: SubscriptionRecord;
  requests: Map<string, RequestRecord>;
}

interface TombstoneRequest {
  requestId: string;
  eventId: string;
  createdAt: number;
  expiresAt: number;
  delivery: DotDeliveryState;
  replyReceived: boolean;
  replyAt?: number;
}

interface TombstoneRecord {
  bindingId: string;
  principal: string;
  session: string;
  createdAt: number;
  expiresAt: number;
  terminalAt: number;
  revoked: boolean;
  unsubscribe?: { tag: string; until: number };
  requests: Map<string, TombstoneRequest>;
}

interface State {
  pairings: Map<string, PairingRecord>;
  bindings: Map<string, BindingRecord>;
  tombstones: Map<string, TombstoneRecord>;
}

interface SnapshotPairing {
  challenge: string;
  principal: string;
  session: string;
  createdAt: number;
  expiresAt: number;
}

interface SnapshotSubscription {
  id: string;
  url: string;
  secret: string | null;
  expiresAt: number;
}

interface SnapshotRequest {
  requestId: string;
  eventId: string;
  text?: string;
  createdAt: number;
  expiresAt: number;
  delivery: DotDeliveryState;
  reply?: string;
  replyAt?: number;
}

interface SnapshotBinding {
  bindingId: string;
  principal: string;
  session: string;
  createdAt: number;
  expiresAt: number;
  subscription?: SnapshotSubscription;
  requests: SnapshotRequest[];
}

interface SnapshotTombstoneRequest {
  requestId: string;
  eventId: string;
  createdAt: number;
  expiresAt: number;
  delivery: DotDeliveryState;
  replyReceived: boolean;
  replyAt?: number;
}

interface SnapshotTombstone {
  bindingId: string;
  principal: string;
  session: string;
  createdAt: number;
  expiresAt: number;
  terminalAt: number;
  revoked: boolean;
  unsubscribe?: TombstoneRecord["unsubscribe"];
  requests: SnapshotTombstoneRequest[];
}

interface SnapshotV1 {
  schema: typeof SNAPSHOT_SCHEMA;
  clockHighWater: number;
  pairings: SnapshotPairing[];
  bindings: SnapshotBinding[];
  tombstones: SnapshotTombstone[];
}

type JsonRecord = Record<string, unknown>;

const TERMINAL_DELIVERIES: ReadonlySet<DotDeliveryState> = new Set<DotDeliveryState>([
  "accepted",
  "rejected",
  "unknown",
]);

function emptyState(): State {
  return { pairings: new Map(), bindings: new Map(), tombstones: new Map() };
}

function denied(message: string): DotStateError {
  return new DotStateError("DENIED", message);
}

function notFound(message: string): DotStateError {
  return new DotStateError("NOT_FOUND", message);
}

function conflict(message: string): DotStateError {
  return new DotStateError("CONFLICT", message);
}

function corrupt(message: string): DotStateError {
  return new DotStateError("STATE_CORRUPT", message);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounded(value: unknown, label: string, maxBytes: number, code: DotStateErrorCode): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new DotStateError(code, `${label} must be a non-empty string`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new DotStateError(code, `${label} exceeds ${maxBytes} bytes`);
  }
  return value;
}

function requireIdentity(identity: DotIdentity): DotIdentity {
  if (!isRecord(identity)) throw new DotStateError("INVALID_ARGUMENT", "identity is required");
  return {
    principal: bounded(identity.principal, "principal", MAX_IDENTITY_BYTES, "INVALID_ARGUMENT"),
    session: bounded(identity.session, "session", MAX_IDENTITY_BYTES, "INVALID_ARGUMENT"),
  };
}

function requireBindingId(value: unknown): string {
  return bounded(value, "bindingId", MAX_BINDING_ID_BYTES, "INVALID_ARGUMENT");
}

function requireRequestId(value: unknown): string {
  return bounded(value, "requestId", MAX_REQUEST_ID_BYTES, "INVALID_ARGUMENT");
}

function requireEventId(value: unknown): string {
  return bounded(value, "eventId", MAX_EVENT_ID_BYTES, "INVALID_ARGUMENT");
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new DotStateError("INVALID_ARGUMENT", `${label} must be a non-empty string`);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) {
    throw new DotStateError("LIMIT", `${label} exceeds ${MAX_TEXT_BYTES} bytes`);
  }
  return value;
}

function requireTimestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new DotStateError("INVALID_ARGUMENT", `${label} must be a non-negative safe integer`);
  }
  return value;
}

function requireSubscription(value: unknown): DotSubscription {
  if (!isRecord(value)) throw new DotStateError("INVALID_ARGUMENT", "subscription is required");
  return {
    id: bounded(value.id, "subscription.id", MAX_SUBSCRIPTION_ID_BYTES, "INVALID_ARGUMENT"),
    url: bounded(value.url, "subscription.url", MAX_SUBSCRIPTION_URL_BYTES, "INVALID_ARGUMENT"),
    secret: bounded(value.secret, "subscription.secret", MAX_SECRET_BYTES, "INVALID_ARGUMENT"),
    expiresAt: requireTimestamp(value.expiresAt, "subscription.expiresAt"),
  };
}

function requireOutcome(value: unknown): "accepted" | "rejected" | "unknown" {
  if (value === "accepted" || value === "rejected" || value === "unknown") return value;
  throw new DotStateError(
    "INVALID_ARGUMENT",
    "delivery outcome must be accepted, rejected, or unknown",
  );
}

function secretsEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function randomToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

function terminalDelivery(delivery: DotDeliveryState): DotDeliveryState {
  if (delivery === "pending") return "rejected";
  if (delivery === "attempted") return "unknown";
  return delivery;
}

function readDelivery(value: unknown): DotDeliveryState {
  if (
    value === "pending" ||
    value === "attempted" ||
    value === "accepted" ||
    value === "rejected" ||
    value === "unknown"
  ) {
    return value;
  }
  throw corrupt("delivery state is invalid");
}

function readTimestamp(record: JsonRecord, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw corrupt(`${key} must be a non-negative safe integer`);
  }
  return value;
}

function readArray(record: JsonRecord, key: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw corrupt(`${key} must be an array`);
  return value;
}

function readStoredText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw corrupt(`${label} is invalid`);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) {
    throw corrupt(`${label} exceeds ${MAX_TEXT_BYTES} bytes`);
  }
  return value;
}

function parsePairing(value: unknown): PairingRecord {
  if (!isRecord(value)) throw corrupt("pairing entry must be an object");
  const challenge = bounded(
    value.challenge,
    "pairing.challenge",
    MAX_CHALLENGE_BYTES,
    "STATE_CORRUPT",
  );
  const principal = bounded(
    value.principal,
    "pairing.principal",
    MAX_IDENTITY_BYTES,
    "STATE_CORRUPT",
  );
  const session = bounded(value.session, "pairing.session", MAX_IDENTITY_BYTES, "STATE_CORRUPT");
  const createdAt = readTimestamp(value, "createdAt");
  const expiresAt = readTimestamp(value, "expiresAt");
  if (expiresAt < createdAt || expiresAt - createdAt > PAIRING_TTL_MS) {
    throw corrupt("pairing lifetime is invalid");
  }
  return { challenge, principal, session, createdAt, expiresAt };
}

function parseSubscription(value: unknown, bindingExpiresAt: number): SubscriptionRecord {
  if (!isRecord(value)) throw corrupt("subscription must be an object");
  const id = bounded(value.id, "subscription.id", MAX_SUBSCRIPTION_ID_BYTES, "STATE_CORRUPT");
  const url = bounded(value.url, "subscription.url", MAX_SUBSCRIPTION_URL_BYTES, "STATE_CORRUPT");
  const expiresAt = readTimestamp(value, "expiresAt");
  if (expiresAt > bindingExpiresAt) throw corrupt("subscription outlives its binding");
  const secret =
    value.secret === null
      ? null
      : bounded(value.secret, "subscription.secret", MAX_SECRET_BYTES, "STATE_CORRUPT");
  return { id, url, secret, expiresAt };
}

function parseRequest(value: unknown, bindingExpiresAt: number): RequestRecord {
  if (!isRecord(value)) throw corrupt("request must be an object");
  const requestId = bounded(
    value.requestId,
    "request.requestId",
    MAX_REQUEST_ID_BYTES,
    "STATE_CORRUPT",
  );
  const eventId = bounded(value.eventId, "request.eventId", MAX_EVENT_ID_BYTES, "STATE_CORRUPT");
  const createdAt = readTimestamp(value, "createdAt");
  const expiresAt = readTimestamp(value, "expiresAt");
  if (
    expiresAt < createdAt ||
    expiresAt - createdAt > REQUEST_TTL_MS ||
    expiresAt > bindingExpiresAt
  ) {
    throw corrupt("request lifetime is invalid");
  }
  const request: RequestRecord = {
    requestId,
    eventId,
    createdAt,
    expiresAt,
    delivery: readDelivery(value.delivery),
  };
  if (value.text !== undefined) request.text = readStoredText(value.text, "request.text");
  if (value.reply !== undefined) {
    request.reply = readStoredText(value.reply, "request.reply");
    request.replyAt = readTimestamp(value, "replyAt");
  } else if (value.replyAt !== undefined) {
    throw corrupt("request replyAt has no reply");
  }
  return request;
}

function parseBinding(value: unknown): BindingRecord {
  if (!isRecord(value)) throw corrupt("binding must be an object");
  const bindingId = bounded(
    value.bindingId,
    "binding.bindingId",
    MAX_BINDING_ID_BYTES,
    "STATE_CORRUPT",
  );
  const principal = bounded(
    value.principal,
    "binding.principal",
    MAX_IDENTITY_BYTES,
    "STATE_CORRUPT",
  );
  const session = bounded(value.session, "binding.session", MAX_IDENTITY_BYTES, "STATE_CORRUPT");
  const createdAt = readTimestamp(value, "createdAt");
  const expiresAt = readTimestamp(value, "expiresAt");
  if (expiresAt < createdAt || expiresAt - createdAt > BINDING_TTL_MS) {
    throw corrupt("binding lifetime is invalid");
  }
  const requestValues = readArray(value, "requests");
  if (requestValues.length > MAX_REQUESTS_PER_BINDING)
    throw corrupt("binding has too many requests");
  const requests = new Map<string, RequestRecord>();
  for (const entry of requestValues) {
    const request = parseRequest(entry, expiresAt);
    if (requests.has(request.requestId)) throw corrupt("duplicate request id");
    requests.set(request.requestId, request);
  }
  const binding: BindingRecord = { bindingId, principal, session, createdAt, expiresAt, requests };
  if (value.subscription !== undefined) {
    binding.subscription = parseSubscription(value.subscription, expiresAt);
  }
  return binding;
}

function parseTombstoneRequest(value: unknown, bindingExpiresAt: number): TombstoneRequest {
  if (!isRecord(value)) throw corrupt("tombstone request must be an object");
  const requestId = bounded(
    value.requestId,
    "tombstone.requestId",
    MAX_REQUEST_ID_BYTES,
    "STATE_CORRUPT",
  );
  const eventId = bounded(value.eventId, "tombstone.eventId", MAX_EVENT_ID_BYTES, "STATE_CORRUPT");
  const createdAt = readTimestamp(value, "createdAt");
  const expiresAt = readTimestamp(value, "expiresAt");
  if (
    expiresAt < createdAt ||
    expiresAt - createdAt > REQUEST_TTL_MS ||
    expiresAt > bindingExpiresAt
  ) {
    throw corrupt("tombstone request lifetime is invalid");
  }
  const delivery = readDelivery(value.delivery);
  if (!TERMINAL_DELIVERIES.has(delivery)) throw corrupt("tombstone request is not terminal");
  if (typeof value.replyReceived !== "boolean") throw corrupt("replyReceived must be a boolean");
  const replyReceived = value.replyReceived;
  const request: TombstoneRequest = {
    requestId,
    eventId,
    createdAt,
    expiresAt,
    delivery,
    replyReceived,
  };
  if (value.replyAt !== undefined) request.replyAt = readTimestamp(value, "replyAt");
  return request;
}

function parseTombstone(value: unknown): TombstoneRecord {
  if (!isRecord(value)) throw corrupt("tombstone must be an object");
  const bindingId = bounded(
    value.bindingId,
    "tombstone.bindingId",
    MAX_BINDING_ID_BYTES,
    "STATE_CORRUPT",
  );
  const principal = bounded(
    value.principal,
    "tombstone.principal",
    MAX_IDENTITY_BYTES,
    "STATE_CORRUPT",
  );
  const session = bounded(value.session, "tombstone.session", MAX_IDENTITY_BYTES, "STATE_CORRUPT");
  const createdAt = readTimestamp(value, "createdAt");
  const expiresAt = readTimestamp(value, "expiresAt");
  const terminalAt = readTimestamp(value, "terminalAt");
  if (expiresAt < createdAt || expiresAt - createdAt > BINDING_TTL_MS) {
    throw corrupt("tombstone binding lifetime is invalid");
  }
  if (terminalAt < createdAt || terminalAt > expiresAt) {
    throw corrupt("tombstone terminal time is invalid");
  }
  if (typeof value.revoked !== "boolean") throw corrupt("revoked must be a boolean");
  const revoked = value.revoked;
  let unsubscribe: TombstoneRecord["unsubscribe"];
  if (value.unsubscribe !== undefined) {
    const proof = value.unsubscribe;
    if (
      !revoked ||
      !isRecord(proof) ||
      Object.keys(proof).some((key) => key !== "tag" && key !== "until") ||
      typeof proof.tag !== "string" ||
      !/^[a-f0-9]{64}$/u.test(proof.tag)
    ) {
      throw corrupt("invalid unsubscribe proof");
    }
    const until = readTimestamp(proof, "until");
    if (until <= terminalAt || until > Math.min(expiresAt, terminalAt + UNSUBSCRIBE_REPLAY_MS)) {
      throw corrupt("invalid unsubscribe replay window");
    }
    unsubscribe = { tag: proof.tag, until };
  }
  const requestValues = readArray(value, "requests");
  if (requestValues.length > MAX_REQUESTS_PER_BINDING) {
    throw corrupt("tombstone has too many requests");
  }
  const requests = new Map<string, TombstoneRequest>();
  for (const entry of requestValues) {
    const request = parseTombstoneRequest(entry, expiresAt);
    if (requests.has(request.requestId)) throw corrupt("duplicate tombstone request id");
    requests.set(request.requestId, request);
  }
  return {
    bindingId,
    principal,
    session,
    createdAt,
    expiresAt,
    terminalAt,
    revoked,
    ...(unsubscribe ? { unsubscribe } : {}),
    requests,
  };
}

function parseSnapshot(value: unknown): { state: State; clockHighWater: number } {
  if (!isRecord(value) || value.schema !== SNAPSHOT_SCHEMA) {
    throw corrupt("unsupported dot state schema");
  }
  const clockHighWater = readTimestamp(value, "clockHighWater");
  const pairingValues = readArray(value, "pairings");
  const bindingValues = readArray(value, "bindings");
  const tombstoneValues = readArray(value, "tombstones");
  if (pairingValues.length > MAX_PAIRINGS) throw corrupt("too many pairings");
  if (bindingValues.length > MAX_BINDINGS) throw corrupt("too many bindings");
  if (tombstoneValues.length > MAX_TOMBSTONES) throw corrupt("too many tombstones");
  const state = emptyState();
  for (const entry of pairingValues) {
    const pairing = parsePairing(entry);
    if (state.pairings.has(pairing.challenge)) throw corrupt("duplicate pairing challenge");
    state.pairings.set(pairing.challenge, pairing);
  }
  for (const entry of bindingValues) {
    const binding = parseBinding(entry);
    if (state.bindings.has(binding.bindingId)) throw corrupt("duplicate binding id");
    state.bindings.set(binding.bindingId, binding);
  }
  for (const entry of tombstoneValues) {
    const tombstone = parseTombstone(entry);
    if (state.bindings.has(tombstone.bindingId) || state.tombstones.has(tombstone.bindingId)) {
      throw corrupt("duplicate tombstone id");
    }
    state.tombstones.set(tombstone.bindingId, tombstone);
  }
  return { state, clockHighWater };
}

function liveReceipt(bindingId: string, request: RequestRecord, now: number): DotRequestReceipt {
  const receipt: DotRequestReceipt = {
    requestId: request.requestId,
    bindingId,
    eventId: request.eventId,
    delivery: request.delivery,
    expiresAt: request.expiresAt,
    revoked: false,
    expired: now >= request.expiresAt,
    directConversationConnected: false,
  };
  if (request.text !== undefined) receipt.text = request.text;
  if (request.reply !== undefined) receipt.reply = request.reply;
  return receipt;
}

function terminalReceipt(
  tombstone: TombstoneRecord,
  request: TombstoneRequest,
  now: number,
): DotRequestReceipt {
  return {
    requestId: request.requestId,
    bindingId: tombstone.bindingId,
    eventId: request.eventId,
    delivery: request.delivery,
    expiresAt: request.expiresAt,
    revoked: tombstone.revoked,
    expired: now >= request.expiresAt,
    directConversationConnected: false,
  };
}

function ensurePrivateDirectory(directory: string): string {
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw new DotStateError("INVALID_DIRECTORY", "state directory must be absolute");
  }
  const resolved = resolve(directory);
  try {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new DotStateError("INVALID_DIRECTORY", "state directory could not be created", {
      cause: error,
    });
  }
  let metadata: Stats;
  try {
    metadata = lstatSync(resolved);
  } catch (error) {
    throw new DotStateError("INVALID_DIRECTORY", "state directory could not be inspected", {
      cause: error,
    });
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new DotStateError("INVALID_DIRECTORY", "state directory must not be a symlink");
  }
  const owner = process.getuid?.();
  if (owner !== undefined) {
    if (metadata.uid !== owner) {
      throw new DotStateError("INVALID_DIRECTORY", "state directory must be owned by this user");
    }
    if ((metadata.mode & 0o777) !== 0o700) {
      throw new DotStateError("INVALID_DIRECTORY", "state directory must have mode 700");
    }
  }
  return resolved;
}

/**
 * Durable, single-owner state for one isolated Dot connector.
 * All mutations are synchronous and fail closed: the in-memory state advances
 * only after the snapshot rename succeeds.
 */
export class DotStateStore {
  private readonly directory: string;
  private readonly snapshotPath: string;
  private readonly now: () => number;
  private readonly unsubscribeReplayKey: KeyObject | undefined;
  private state: State = emptyState();
  private clockHighWater = 0;
  private persistedClockHighWater = 0;
  private lockPath: string | undefined = undefined;
  private closed = false;

  constructor(directory: string, now: () => number = Date.now, unsubscribeReplayKey?: KeyObject) {
    if (
      unsubscribeReplayKey !== undefined &&
      (!(unsubscribeReplayKey instanceof KeyObject) ||
        unsubscribeReplayKey.type !== "secret" ||
        (unsubscribeReplayKey.symmetricKeySize ?? 0) < 32)
    ) {
      throw new DotStateError(
        "INVALID_ARGUMENT",
        "unsubscribe replay requires a dedicated secret key of at least 32 bytes",
      );
    }
    this.unsubscribeReplayKey = unsubscribeReplayKey;
    this.now = now;
    this.directory = ensurePrivateDirectory(directory);
    this.snapshotPath = join(this.directory, SNAPSHOT_FILE);
    this.acquireLock();
    try {
      const loaded = this.loadSnapshot();
      this.state = loaded.state;
      this.clockHighWater = loaded.clockHighWater;
      this.persistedClockHighWater = loaded.clockHighWater;
      const observed = this.readNow();
      const swept = this.sweep(this.state, observed);
      if (loaded.dirty || swept || observed > loaded.clockHighWater) this.persist(this.state);
    } catch (error) {
      this.releaseLock();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.clockHighWater > this.persistedClockHighWater) {
      try {
        this.persist(this.state);
      } catch {
        // The previous watermark stays authoritative; closing still releases ownership.
      }
    }
    this.releaseLock();
    this.state = emptyState();
  }

  createPairing(identityInput: DotIdentity): DotPairingOffer {
    const identity = requireIdentity(identityInput);
    return this.run<DotPairingOffer>(true, (state, now) => {
      if (state.pairings.size >= MAX_PAIRINGS) {
        throw new DotStateError("LIMIT", "too many outstanding pairings");
      }
      const challenge = randomToken(32);
      const expiresAt = now + PAIRING_TTL_MS;
      state.pairings.set(challenge, {
        challenge,
        principal: identity.principal,
        session: identity.session,
        createdAt: now,
        expiresAt,
      });
      return { challenge, expiresAt };
    });
  }

  redeemPairing(identityInput: DotIdentity, challengeInput: string): DotBindingGrant {
    const identity = requireIdentity(identityInput);
    const challenge = bounded(challengeInput, "challenge", MAX_CHALLENGE_BYTES, "INVALID_ARGUMENT");
    return this.run<DotBindingGrant>(true, (state, now) => {
      const pairing = state.pairings.get(challenge);
      if (!pairing) throw denied("pairing is not valid");
      if (pairing.principal !== identity.principal || pairing.session !== identity.session) {
        throw denied("pairing identity does not match");
      }
      if (now >= pairing.expiresAt) throw denied("pairing has expired");
      if (state.bindings.size >= MAX_BINDINGS) {
        throw new DotStateError("LIMIT", "too many active bindings");
      }
      state.pairings.delete(challenge);
      const bindingId = randomToken(24);
      const expiresAt = now + BINDING_TTL_MS;
      state.bindings.set(bindingId, {
        bindingId,
        principal: identity.principal,
        session: identity.session,
        createdAt: now,
        expiresAt,
        requests: new Map(),
      });
      return { bindingId, expiresAt };
    });
  }

  attachSubscription(
    identityInput: DotIdentity,
    bindingIdInput: string,
    subscriptionInput: DotSubscription,
  ): void {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const subscription = requireSubscription(subscriptionInput);
    this.run<void>(true, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      if (subscription.expiresAt <= now) {
        throw new DotStateError("INVALID_ARGUMENT", "subscription is already expired");
      }
      if (subscription.expiresAt > now + MAX_LIFETIME_MS) {
        throw new DotStateError("INVALID_ARGUMENT", "subscription lifetime exceeds one hour");
      }
      if (subscription.expiresAt > binding.expiresAt) {
        throw new DotStateError("INVALID_ARGUMENT", "subscription cannot outlive its binding");
      }
      const existing = binding.subscription;
      if (existing) {
        if (existing.id !== subscription.id || existing.url !== subscription.url) {
          throw conflict("binding already has a different callback");
        }
        existing.secret = subscription.secret;
        existing.expiresAt = subscription.expiresAt;
        return;
      }
      binding.subscription = {
        id: subscription.id,
        url: subscription.url,
        secret: subscription.secret,
        expiresAt: subscription.expiresAt,
      };
    });
  }

  /** Binding expiry for a live identity-bound record; used to cap subscription lifetime. */
  bindingExpiry(identityInput: DotIdentity, bindingIdInput: string): number {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    return this.run<number>(false, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      return binding.expiresAt;
    });
  }

  /** Internal endpoint credential lookup. Public receipts never include these values. */
  subscription(identityInput: DotIdentity, bindingIdInput: string): DotSubscription {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    return this.run<DotSubscription>(false, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      return this.activeSubscription(binding, now);
    });
  }

  revoke(identityInput: DotIdentity, bindingIdInput: string): void {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    this.run<void>(true, (state, now) => {
      const binding = state.bindings.get(bindingId);
      if (binding) {
        this.assertBindingIdentity(binding, identity);
        this.terminalizeBinding(state, binding, now, true);
        return;
      }
      const tombstone = state.tombstones.get(bindingId);
      if (tombstone) {
        this.assertTombstoneIdentity(tombstone, identity);
        return;
      }
      throw notFound("binding does not exist");
    });
  }

  /** Explicit MCP unsubscribe only. Owner revoke and passive expiry never mint a replay proof. */
  unsubscribe(
    identityInput: DotIdentity,
    bindingIdInput: string,
    idInput: string,
    urlInput: string,
  ): void {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const id = bounded(idInput, "subscription.id", MAX_SUBSCRIPTION_ID_BYTES, "INVALID_ARGUMENT");
    const url = bounded(
      urlInput,
      "subscription.url",
      MAX_SUBSCRIPTION_URL_BYTES,
      "INVALID_ARGUMENT",
    );
    const tag = (key: KeyObject, until: number): string =>
      createHmac("sha256", key)
        .update(
          JSON.stringify([
            "codexhost.dot.unsubscribe.v1",
            identity.principal,
            identity.session,
            bindingId,
            id,
            url,
            until,
          ]),
        )
        .digest("hex");
    this.run(!this.state.tombstones.has(bindingId), (state, now) => {
      const tombstone = state.tombstones.get(bindingId);
      if (tombstone) {
        this.assertTombstoneIdentity(tombstone, identity);
        const proof = tombstone.unsubscribe;
        if (
          !this.unsubscribeReplayKey ||
          !proof ||
          now >= proof.until ||
          !secretsEqual(proof.tag, tag(this.unsubscribeReplayKey, proof.until))
        ) {
          throw denied("subscription does not match");
        }
        return;
      }
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      const subscription = this.activeSubscription(binding, now);
      if (subscription.id !== id || subscription.url !== url) {
        throw denied("subscription does not match");
      }
      const until = Math.min(
        now + UNSUBSCRIBE_REPLAY_MS,
        binding.expiresAt,
        subscription.expiresAt,
      );
      const proof = this.unsubscribeReplayKey
        ? { tag: tag(this.unsubscribeReplayKey, until), until }
        : undefined;
      this.terminalizeBinding(state, binding, now, true, proof);
    });
  }

  createRequest(
    identityInput: DotIdentity,
    bindingIdInput: string,
    requestIdInput: string,
    textInput: string,
  ): DotRequestReceipt {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const requestId = requireRequestId(requestIdInput);
    const text = requireText(textInput, "request text");
    return this.run<DotRequestReceipt>(true, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      const existing = binding.requests.get(requestId);
      if (existing) {
        if (existing.text === undefined) throw denied("request is no longer readable");
        if (existing.text !== text) throw conflict("request id was used with different text");
        return liveReceipt(binding.bindingId, existing, now);
      }
      this.activeSubscription(binding, now);
      if (binding.requests.size >= MAX_REQUESTS_PER_BINDING) {
        throw new DotStateError("LIMIT", "binding has too many requests");
      }
      const eventId = randomToken(24);
      const expiresAt = Math.min(now + REQUEST_TTL_MS, binding.expiresAt);
      const request: RequestRecord = {
        requestId,
        eventId,
        text,
        createdAt: now,
        expiresAt,
        delivery: "pending",
      };
      binding.requests.set(requestId, request);
      return liveReceipt(binding.bindingId, request, now);
    });
  }

  beginDelivery(
    identityInput: DotIdentity,
    bindingIdInput: string,
    requestIdInput: string,
  ): DotRequestDelivery | undefined {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const requestId = requireRequestId(requestIdInput);
    return this.run<DotRequestDelivery | undefined>(true, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      const request = binding.requests.get(requestId);
      if (!request) throw notFound("request does not exist");
      if (now >= request.expiresAt) throw denied("request has expired");
      if (request.delivery !== "pending") return undefined;
      this.activeSubscription(binding, now);
      request.delivery = "attempted";
      return { eventId: request.eventId, requestId: request.requestId, bindingId };
    });
  }

  finishDelivery(
    identityInput: DotIdentity,
    bindingIdInput: string,
    requestIdInput: string,
    outcomeInput: "accepted" | "rejected" | "unknown",
  ): void {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const requestId = requireRequestId(requestIdInput);
    const outcome = requireOutcome(outcomeInput);
    this.run<void>(true, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      const request = binding.requests.get(requestId);
      if (!request) throw notFound("request does not exist");
      if (now >= request.expiresAt) throw denied("request has expired");
      if (request.delivery === outcome) return;
      if (request.delivery !== "attempted") {
        throw conflict("delivery was already finalized with another outcome");
      }
      request.delivery = outcome;
    });
  }

  inspect(
    identityInput: DotIdentity,
    bindingIdInput: string,
    requestIdInput: string,
  ): DotRequestReceipt {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const requestId = requireRequestId(requestIdInput);
    return this.run<DotRequestReceipt>(false, (state, now) => {
      const binding = state.bindings.get(bindingId);
      if (binding) {
        this.assertBindingIdentity(binding, identity);
        const request = binding.requests.get(requestId);
        if (!request) throw notFound("request does not exist");
        return liveReceipt(binding.bindingId, request, now);
      }
      const tombstone = state.tombstones.get(bindingId);
      if (tombstone) {
        this.assertTombstoneIdentity(tombstone, identity);
        const request = tombstone.requests.get(requestId);
        if (!request) throw notFound("request does not exist");
        return terminalReceipt(tombstone, request, now);
      }
      throw notFound("binding does not exist");
    });
  }

  readRequest(
    identityInput: DotIdentity,
    bindingIdInput: string,
    requestIdInput: string,
    eventIdInput: string,
  ): DotRequestContent {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const requestId = requireRequestId(requestIdInput);
    const eventId = requireEventId(eventIdInput);
    return this.run<DotRequestContent>(false, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      const request = binding.requests.get(requestId);
      if (!request) throw notFound("request does not exist");
      const text = request.text;
      if (now >= request.expiresAt || text === undefined) {
        throw denied("request has expired");
      }
      this.activeSubscription(binding, now);
      if (!secretsEqual(request.eventId, eventId)) throw denied("event correlation does not match");
      return {
        requestId: request.requestId,
        bindingId: binding.bindingId,
        eventId: request.eventId,
        text,
      };
    });
  }

  reply(
    identityInput: DotIdentity,
    bindingIdInput: string,
    requestIdInput: string,
    eventIdInput: string,
    textInput: string,
  ): DotReplyReceipt {
    const identity = requireIdentity(identityInput);
    const bindingId = requireBindingId(bindingIdInput);
    const requestId = requireRequestId(requestIdInput);
    const eventId = requireEventId(eventIdInput);
    const text = requireText(textInput, "reply text");
    return this.run<DotReplyReceipt>(true, (state, now) => {
      const binding = this.requireLiveBinding(state, identity, bindingId, now);
      const request = binding.requests.get(requestId);
      if (!request) throw notFound("request does not exist");
      if (now >= request.expiresAt) throw denied("request has expired");
      this.activeSubscription(binding, now);
      if (!secretsEqual(request.eventId, eventId)) throw denied("event correlation does not match");
      if (request.delivery === "pending" || request.delivery === "rejected") {
        throw denied("request has no accepted delivery");
      }
      if (request.reply !== undefined) {
        if (request.reply !== text) throw conflict("reply was already recorded with other text");
        return { requestId: request.requestId, eventId: request.eventId, received: true };
      }
      request.reply = text;
      request.replyAt = now;
      return { requestId: request.requestId, eventId: request.eventId, received: true };
    });
  }

  private run<T>(mutating: boolean, operation: (state: State, now: number) => T): T {
    this.assertOpen();
    const now = this.readNow();
    const next = structuredClone(this.state);
    const swept = this.sweep(next, now);
    let result: T;
    try {
      result = operation(next, now);
    } catch (error) {
      if (swept) {
        const sweptState = structuredClone(this.state);
        this.sweep(sweptState, now);
        this.commit(sweptState);
      }
      throw error;
    }
    if (mutating || swept) this.commit(next);
    return result;
  }

  private commit(next: State): void {
    this.persist(next);
    this.state = next;
  }

  private assertOpen(): void {
    if (this.closed) throw new DotStateError("STATE_CLOSED", "dot state store is closed");
  }

  private readNow(): number {
    const value = this.now();
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new DotStateError("CLOCK_INVALID", "clock must return a non-negative safe integer");
    }
    if (value < this.clockHighWater) {
      throw new DotStateError("CLOCK_REVERSED", "clock moved backwards");
    }
    this.clockHighWater = value;
    return value;
  }

  private requireLiveBinding(
    state: State,
    identity: DotIdentity,
    bindingId: string,
    now: number,
  ): BindingRecord {
    const binding = state.bindings.get(bindingId);
    if (binding) {
      this.assertBindingIdentity(binding, identity);
      if (now >= binding.expiresAt) throw denied("binding has expired");
      return binding;
    }
    const tombstone = state.tombstones.get(bindingId);
    if (tombstone) {
      this.assertTombstoneIdentity(tombstone, identity);
      throw denied("binding is no longer active");
    }
    throw notFound("binding does not exist");
  }

  private assertBindingIdentity(binding: BindingRecord, identity: DotIdentity): void {
    if (binding.principal !== identity.principal || binding.session !== identity.session) {
      throw denied("identity does not match this binding");
    }
  }

  private assertTombstoneIdentity(tombstone: TombstoneRecord, identity: DotIdentity): void {
    if (tombstone.principal !== identity.principal || tombstone.session !== identity.session) {
      throw denied("identity does not match this binding");
    }
  }

  private activeSubscription(binding: BindingRecord, now: number): DotSubscription {
    const subscription = binding.subscription;
    if (!subscription) throw denied("subscription is not active");
    const secret = subscription.secret;
    if (secret === null || now >= subscription.expiresAt) {
      throw denied("subscription is not active");
    }
    return {
      id: subscription.id,
      url: subscription.url,
      secret,
      expiresAt: subscription.expiresAt,
    };
  }

  private sweep(state: State, now: number): boolean {
    let changed = false;
    for (const [challenge, pairing] of state.pairings) {
      if (now >= pairing.expiresAt) {
        state.pairings.delete(challenge);
        changed = true;
      }
    }
    for (const binding of state.bindings.values()) {
      if (now >= binding.expiresAt) {
        this.terminalizeBinding(state, binding, binding.expiresAt, false);
        changed = true;
        continue;
      }
      const subscription = binding.subscription;
      if (subscription && subscription.secret !== null && now >= subscription.expiresAt) {
        subscription.secret = null;
        changed = true;
      }
      for (const request of binding.requests.values()) {
        if (now < request.expiresAt) continue;
        if (request.text !== undefined) {
          delete request.text;
          changed = true;
        }
        if (request.reply !== undefined) {
          delete request.reply;
          changed = true;
        }
        if (request.replyAt !== undefined) {
          delete request.replyAt;
          changed = true;
        }
        const terminal = terminalDelivery(request.delivery);
        if (terminal !== request.delivery) {
          request.delivery = terminal;
          changed = true;
        }
      }
    }
    for (const [bindingId, tombstone] of state.tombstones) {
      if (now >= tombstone.terminalAt + TOMBSTONE_RETENTION_MS) {
        state.tombstones.delete(bindingId);
        changed = true;
      } else if (tombstone.unsubscribe && now >= tombstone.unsubscribe.until) {
        delete tombstone.unsubscribe;
        changed = true;
      }
    }
    return changed;
  }

  private terminalizeBinding(
    state: State,
    binding: BindingRecord,
    terminalAt: number,
    revoked: boolean,
    unsubscribe?: TombstoneRecord["unsubscribe"],
  ): void {
    const requests = new Map<string, TombstoneRequest>();
    for (const request of binding.requests.values()) {
      const tombstoneRequest: TombstoneRequest = {
        requestId: request.requestId,
        eventId: request.eventId,
        createdAt: request.createdAt,
        expiresAt: request.expiresAt,
        delivery: terminalDelivery(request.delivery),
        replyReceived: request.reply !== undefined,
      };
      if (request.replyAt !== undefined) tombstoneRequest.replyAt = request.replyAt;
      requests.set(request.requestId, tombstoneRequest);
    }
    state.bindings.delete(binding.bindingId);
    state.tombstones.set(binding.bindingId, {
      bindingId: binding.bindingId,
      principal: binding.principal,
      session: binding.session,
      createdAt: binding.createdAt,
      expiresAt: binding.expiresAt,
      terminalAt,
      revoked,
      ...(unsubscribe ? { unsubscribe } : {}),
      requests,
    });
    this.evictTombstones(state);
  }

  private evictTombstones(state: State): void {
    while (state.tombstones.size > MAX_TOMBSTONES) {
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, tombstone] of state.tombstones) {
        if (tombstone.terminalAt < oldestAt) {
          oldestAt = tombstone.terminalAt;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) return;
      state.tombstones.delete(oldestKey);
    }
  }

  private acquireLock(): void {
    const lockPath = join(this.directory, LOCK_FILE);
    let fd: number;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new DotStateError("STATE_LOCKED", "state directory is owned by another store");
      }
      throw new DotStateError("STATE_WRITE_FAILED", "state lock could not be created", {
        cause: error,
      });
    }
    const payload = Buffer.from(
      `${JSON.stringify({ pid: process.pid, acquiredAt: Date.now() })}\n`,
      "utf8",
    );
    let written = false;
    try {
      let offset = 0;
      while (offset < payload.length) {
        offset += writeSync(fd, payload, offset, payload.length - offset);
      }
      fsyncSync(fd);
      written = true;
    } catch (error) {
      throw new DotStateError("STATE_WRITE_FAILED", "state lock could not be written", {
        cause: error,
      });
    } finally {
      closeSync(fd);
      if (!written) {
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // A retained lock keeps the directory fail-closed for the next owner.
        }
      }
    }
    this.lockPath = lockPath;
  }

  private releaseLock(): void {
    const lockPath = this.lockPath;
    this.lockPath = undefined;
    if (!lockPath) return;
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // A retained lock keeps the directory fail-closed for the next owner.
    }
  }

  private loadSnapshot(): { state: State; clockHighWater: number; dirty: boolean } {
    let text: string;
    try {
      const metadata = lstatSync(this.snapshotPath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw corrupt("snapshot must be a regular file");
      }
      if (metadata.size > MAX_SNAPSHOT_BYTES) throw corrupt("snapshot is too large");
      const owner = process.getuid?.();
      if (owner !== undefined && (metadata.uid !== owner || (metadata.mode & 0o777) !== 0o600)) {
        throw corrupt("snapshot must be owned by this user with mode 600");
      }
      text = readFileSync(this.snapshotPath, "utf8");
    } catch (error) {
      if (error instanceof DotStateError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { state: emptyState(), clockHighWater: 0, dirty: true };
      }
      throw new DotStateError("STATE_CORRUPT", "snapshot could not be read", { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw corrupt("snapshot is not valid JSON");
    }
    const loaded = parseSnapshot(parsed);
    let dirty = false;
    for (const binding of loaded.state.bindings.values()) {
      for (const request of binding.requests.values()) {
        if (request.delivery === "attempted") {
          request.delivery = "unknown";
          dirty = true;
        }
      }
    }
    return { state: loaded.state, clockHighWater: loaded.clockHighWater, dirty };
  }

  private persist(state: State): void {
    const serialized = Buffer.from(`${JSON.stringify(this.toSnapshot(state))}\n`, "utf8");
    const temporary = join(
      this.directory,
      `.dot-state-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
    );
    let fd: number | undefined;
    try {
      fd = openSync(temporary, "wx", 0o600);
      let offset = 0;
      while (offset < serialized.length) {
        offset += writeSync(fd, serialized, offset, serialized.length - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, this.snapshotPath);
      this.persistedClockHighWater = this.clockHighWater;
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // The descriptor is already unusable.
        }
      }
      try {
        rmSync(temporary, { force: true });
      } catch {
        // A leftover temporary file is inert and never read as state.
      }
      throw new DotStateError("STATE_WRITE_FAILED", "dot state could not be persisted", {
        cause: error,
      });
    }
  }

  private toSnapshot(state: State): SnapshotV1 {
    const pairings: SnapshotPairing[] = [];
    for (const pairing of state.pairings.values()) {
      pairings.push({
        challenge: pairing.challenge,
        principal: pairing.principal,
        session: pairing.session,
        createdAt: pairing.createdAt,
        expiresAt: pairing.expiresAt,
      });
    }
    const bindings: SnapshotBinding[] = [];
    for (const binding of state.bindings.values()) {
      const requests: SnapshotRequest[] = [];
      for (const request of binding.requests.values()) {
        const snapshotRequest: SnapshotRequest = {
          requestId: request.requestId,
          eventId: request.eventId,
          createdAt: request.createdAt,
          expiresAt: request.expiresAt,
          delivery: request.delivery,
        };
        if (request.text !== undefined) snapshotRequest.text = request.text;
        if (request.reply !== undefined) {
          snapshotRequest.reply = request.reply;
          if (request.replyAt !== undefined) snapshotRequest.replyAt = request.replyAt;
        }
        requests.push(snapshotRequest);
      }
      const snapshotBinding: SnapshotBinding = {
        bindingId: binding.bindingId,
        principal: binding.principal,
        session: binding.session,
        createdAt: binding.createdAt,
        expiresAt: binding.expiresAt,
        requests,
      };
      if (binding.subscription) {
        snapshotBinding.subscription = {
          id: binding.subscription.id,
          url: binding.subscription.url,
          secret: binding.subscription.secret,
          expiresAt: binding.subscription.expiresAt,
        };
      }
      bindings.push(snapshotBinding);
    }
    const tombstones: SnapshotTombstone[] = [];
    for (const tombstone of state.tombstones.values()) {
      const requests: SnapshotTombstoneRequest[] = [];
      for (const request of tombstone.requests.values()) {
        const snapshotRequest: SnapshotTombstoneRequest = {
          requestId: request.requestId,
          eventId: request.eventId,
          createdAt: request.createdAt,
          expiresAt: request.expiresAt,
          delivery: request.delivery,
          replyReceived: request.replyReceived,
        };
        if (request.replyAt !== undefined) snapshotRequest.replyAt = request.replyAt;
        requests.push(snapshotRequest);
      }
      tombstones.push({
        bindingId: tombstone.bindingId,
        principal: tombstone.principal,
        session: tombstone.session,
        createdAt: tombstone.createdAt,
        expiresAt: tombstone.expiresAt,
        terminalAt: tombstone.terminalAt,
        revoked: tombstone.revoked,
        ...(tombstone.unsubscribe ? { unsubscribe: tombstone.unsubscribe } : {}),
        requests,
      });
    }
    return {
      schema: SNAPSHOT_SCHEMA,
      clockHighWater: this.clockHighWater,
      pairings,
      bindings,
      tombstones,
    };
  }
}

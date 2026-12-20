import { createHash } from "node:crypto";

// Offline synthetic mailbox domain service. No MCP, webhook, network, or server.
// Trusted adapter contexts: owner grants/revokes, requester creates/inspects/
// dispatches/waits, plugin replies.
//
// State: pending -> dispatching -> event_accepted | delivery_unknown
// -> reply_received. Expiry/revocation override state. Expired or revoked
// requests remain readable as metadata-only tombstones (state `expired` or
// `revoked`, pending false, message/reply text purged); writes are denied.
// `pending` is true until reply_received or terminal expiry/revocation.
//
// Persistence is optional. Every mutation is saved before its result is
// returned; a failed save rolls memory back and fails closed.

const MAX_ID_BYTES = 256;
const MAX_TEXT_BYTES = 4096;
const MAX_TTL_MS = 10 * 60 * 1000;
const MAX_REQUESTS_LIMIT = 1000;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_CLOCK = 8_640_000_000_000_000 - MAX_TTL_MS;
const SNAPSHOT_VERSION = 1;
const EVENT_NAME = "chief.mailbox.requested";
const BINDING_FIELDS = ["account", "workspace", "dot", "thread", "subscription"];
const PENDING_STATES = new Set(["pending", "dispatching", "event_accepted", "delivery_unknown"]);
const RECORD_STATES = new Set([
  "pending",
  "dispatching",
  "event_accepted",
  "delivery_unknown",
  "reply_received",
]);
const SNAPSHOT_FIELDS = ["version", "maxRequests", "lastTime", "sequence", "bindings", "records"];
const STORED_BINDING_FIELDS = [
  "id",
  "owner",
  "requester",
  "plugin",
  ...BINDING_FIELDS,
  "createdAt",
  "expiresAt",
  "revokedAt",
];
const STORED_RECORD_FIELDS = [
  "requestId",
  "bindingId",
  "requester",
  "binding",
  "message",
  "messageHash",
  "expiresAt",
  "createdAt",
  "state",
  "dispatchAttempted",
  "eventId",
  "replyId",
  "replyText",
  "replyTextHash",
];
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const EVENT_ID_PATTERN = /^evt_([0-9a-z]+)_([0-9a-z]+)$/u;
const encoder = new TextEncoder();

export class MailboxError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "MailboxError";
    this.code = code;
  }
}

function fail(code, message = code) {
  throw new MailboxError(code, message);
}

function invalid(message) {
  fail("INVALID_STORAGE", message);
}

function versionFail(message) {
  fail("STORAGE_VERSION", message);
}

function object(value, field) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_ARGUMENT", `${field} must be an object`);
  }
  return value;
}

function text(value, field, maxBytes = MAX_ID_BYTES) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    encoder.encode(value).byteLength > maxBytes
  ) {
    fail("INVALID_ARGUMENT", `${field} must be a non-empty string of at most ${maxBytes} bytes`);
  }
  return value;
}

function storageText(value, field, maxBytes = MAX_ID_BYTES) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    encoder.encode(value).byteLength > maxBytes
  ) {
    invalid(`${field} must be a non-empty string of at most ${maxBytes} bytes`);
  }
  return value;
}

function storageContent(value, field, maxBytes = MAX_TEXT_BYTES) {
  if (typeof value !== "string" || encoder.encode(value).byteLength > maxBytes) {
    invalid(`${field} must be a string of at most ${maxBytes} bytes`);
  }
  return value;
}

function storageHash(value, field) {
  if (typeof value !== "string" || !HASH_PATTERN.test(value))
    invalid(`${field} must be a SHA-256 hex digest`);
  return value;
}

function storageInteger(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${field} must be a safe integer between ${min} and ${max}`);
  }
  return value;
}

function storageBoolean(value, field) {
  if (typeof value !== "boolean") invalid(`${field} must be a boolean`);
  return value;
}

function storageObject(value, field, fields) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    invalid(`${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    invalid(`${field} must be a plain object`);
  const keys = Object.keys(value);
  if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
    invalid(`${field} must contain exactly ${fields.join(", ")}`);
  }
  return value;
}

function future(value, field, now, ceiling) {
  if (!Number.isSafeInteger(value) || value <= now || value > Math.min(ceiling, MAX_CLOCK)) {
    fail("INVALID_EXPIRY", `${field} must be finite, after now, and at most ${ceiling}`);
  }
  return value;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function snapshot(value) {
  const source = object(value, "binding");
  const copy = {};
  for (const field of BINDING_FIELDS) copy[field] = text(source[field], `binding.${field}`);
  return copy;
}

function targetCopy(source) {
  const copy = {};
  for (const field of BINDING_FIELDS) copy[field] = source[field];
  return copy;
}

const sameBinding = (left, right) => BINDING_FIELDS.every((field) => left[field] === right[field]);

function bindingView(binding, includeRevocation = false) {
  const view = { id: binding.id, requester: binding.requester, plugin: binding.plugin };
  for (const field of BINDING_FIELDS) view[field] = binding[field];
  view.expiresAt = binding.expiresAt;
  if (includeRevocation) view.revokedAt = binding.revokedAt;
  return view;
}

function clockMillis(clock) {
  const value = clock();
  const millis = value instanceof Date ? value.getTime() : value;
  if (!Number.isSafeInteger(millis) || millis < 0 || millis > MAX_CLOCK) fail("INVALID_CLOCK");
  return millis;
}

// Explicit store MailboxError codes are preserved. Unexpected store failures
// become STORAGE_ERROR; a corrupt snapshot becomes INVALID_STORAGE.
function storeFailure(error) {
  if (error instanceof MailboxError) return error;
  return new MailboxError("STORAGE_ERROR", "store operation failed");
}

function loadFailure(error) {
  if (error instanceof MailboxError) return error;
  if (error instanceof SyntaxError)
    return new MailboxError("INVALID_STORAGE", "stored snapshot is not valid JSON");
  return new MailboxError("STORAGE_ERROR", "store load failed");
}

export function createMailbox(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail("INVALID_ARGUMENT", "options must be an object");
  }
  const { mode, clock = Date.now, transport, maxRequests = 100, store } = options;
  if (mode !== "offline_mock") fail("INVALID_MODE", "mode must be offline_mock");
  if (
    transport === null ||
    typeof transport !== "object" ||
    transport.kind !== "mock" ||
    typeof transport.deliver !== "function"
  ) {
    fail("INVALID_TRANSPORT", "transport must be { kind: 'mock', deliver }");
  }
  if (typeof clock !== "function") fail("INVALID_CLOCK");
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_REQUESTS_LIMIT) {
    fail("INVALID_ARGUMENT", `maxRequests must be an integer between 1 and ${MAX_REQUESTS_LIMIT}`);
  }
  if (
    store !== undefined &&
    (store === null ||
      typeof store !== "object" ||
      Array.isArray(store) ||
      typeof store.load !== "function" ||
      typeof store.save !== "function" ||
      (store.close !== undefined && typeof store.close !== "function"))
  ) {
    fail("INVALID_ARGUMENT", "store must be { load, save, close? }");
  }

  let lastTime = -1;
  let sequence = 0;
  let dirty = false;
  let checkpoint = null;
  const bindings = new Map();
  const records = new Map();
  const routes = new Map();
  const key = (requestId, bindingId) => JSON.stringify([requestId, bindingId]);
  const requestKey = (requester, requestId) => JSON.stringify([requester, requestId]);

  const now = () => {
    const at = clockMillis(clock);
    if (at < lastTime) fail("INVALID_CLOCK");
    if (at !== lastTime) markDirty();
    lastTime = at;
    for (const record of records.values()) {
      const binding = bindings.get(record.bindingId);
      if (binding.revokedAt !== null || at >= binding.expiresAt || at >= record.expiresAt)
        purge(record);
    }
    return at;
  };

  function markDirty() {
    if (dirty) return;
    dirty = true;
    if (store) checkpoint = captureState();
  }

  function captureState() {
    return {
      lastTime,
      sequence,
      bindings: new Map([...bindings].map(([id, binding]) => [id, { ...binding }])),
      records: new Map(
        [...records].map(([recordKey, record]) => [
          recordKey,
          { ...record, binding: { ...record.binding } },
        ]),
      ),
    };
  }

  function restoreState(state) {
    lastTime = state.lastTime;
    sequence = state.sequence;
    bindings.clear();
    for (const [id, binding] of state.bindings) bindings.set(id, { ...binding });
    const liveRecords = new Map(records);
    records.clear();
    for (const [recordKey, saved] of state.records) {
      const current = liveRecords.get(recordKey);
      if (!current) {
        records.set(recordKey, { ...saved, binding: { ...saved.binding }, inFlight: null });
        continue;
      }
      const inFlight = current.inFlight;
      Object.assign(current, saved);
      current.binding = { ...saved.binding };
      current.inFlight = inFlight;
      records.set(recordKey, current);
    }
    routes.clear();
    for (const record of records.values())
      routes.set(key(record.requestId, record.bindingId), record);
  }

  function toSnapshot() {
    const bindingList = [...bindings.values()].map((binding) => ({
      id: binding.id,
      owner: binding.owner,
      requester: binding.requester,
      plugin: binding.plugin,
      ...targetCopy(binding),
      createdAt: binding.createdAt,
      expiresAt: binding.expiresAt,
      revokedAt: binding.revokedAt,
    }));
    bindingList.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const recordList = [...records.values()].map((record) => ({
      requestId: record.requestId,
      bindingId: record.bindingId,
      requester: record.requester,
      binding: targetCopy(record.binding),
      message: record.message,
      messageHash: record.messageHash,
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
      state: record.state,
      dispatchAttempted: record.dispatchAttempted,
      eventId: record.eventId,
      replyId: record.replyId,
      replyText: record.replyText,
      replyTextHash: record.replyTextHash,
    }));
    recordList.sort((left, right) => {
      if (left.requester !== right.requester) return left.requester < right.requester ? -1 : 1;
      return left.requestId < right.requestId ? -1 : left.requestId > right.requestId ? 1 : 0;
    });
    return {
      version: SNAPSHOT_VERSION,
      maxRequests,
      lastTime,
      sequence,
      bindings: bindingList,
      records: recordList,
    };
  }

  function persist() {
    if (!store) return;
    const state = toSnapshot();
    let json;
    try {
      json = JSON.stringify(state);
    } catch {
      fail("STORAGE_ERROR", "snapshot serialization failed");
    }
    if (typeof json !== "string" || encoder.encode(json).byteLength > MAX_SNAPSHOT_BYTES) {
      fail("STORAGE_ERROR", "snapshot exceeds 2 MiB");
    }
    try {
      store.save(state);
    } catch (error) {
      throw storeFailure(error);
    }
  }

  function transaction(action) {
    dirty = false;
    checkpoint = null;
    let result;
    try {
      result = action();
    } catch (error) {
      if (dirty && store) {
        try {
          persist();
        } catch (saveError) {
          restoreState(checkpoint);
          dirty = false;
          checkpoint = null;
          throw saveError;
        }
      }
      dirty = false;
      checkpoint = null;
      throw error;
    }
    if (dirty && store) {
      try {
        persist();
      } catch (error) {
        restoreState(checkpoint);
        dirty = false;
        checkpoint = null;
        throw error;
      }
    }
    dirty = false;
    checkpoint = null;
    return result;
  }

  function context(value, expected) {
    const principal = text(object(value, "context").principal, "context.principal");
    if (!["requester", "plugin", "owner"].includes(value.role)) fail("INVALID_CONTEXT");
    if (value.role !== expected) fail("FORBIDDEN", `${expected} role required`);
    return principal;
  }

  function route(value) {
    object(value, "request");
    return {
      requestId: text(value.requestId, "requestId"),
      bindingId: text(value.bindingId, "bindingId"),
    };
  }

  function findRequest(requester, requestId, bindingId) {
    const record = routes.get(key(requestId, bindingId));
    if (!record) fail("REQUEST_NOT_FOUND");
    if (record.requester !== requester) fail("FORBIDDEN");
    return record;
  }

  const purge = (record) => {
    if (record.message !== null || record.replyText !== null) {
      markDirty();
      record.message = null;
      record.replyText = null;
    }
  };

  function requestView(record, at) {
    const binding = bindings.get(record.bindingId);
    const state =
      !binding || binding.revokedAt !== null
        ? "revoked"
        : at >= binding.expiresAt || at >= record.expiresAt
          ? "expired"
          : record.state;
    const view = {
      requestId: record.requestId,
      bindingId: record.bindingId,
      state,
      pending: PENDING_STATES.has(state),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      eventId: record.eventId,
      replyId: record.replyId,
    };
    if (state === "expired" || state === "revoked") {
      purge(record);
      return view;
    }
    view.binding = { ...record.binding };
    view.message = record.message;
    if (record.replyId !== null) view.reply = { replyId: record.replyId, text: record.replyText };
    return view;
  }

  function replyAcknowledgment(record, at) {
    const view = requestView(record, at);
    delete view.message;
    delete view.reply;
    return view;
  }

  function finishDelivery(record, outcome) {
    return transaction(() => {
      const at = now();
      if (record.state === "dispatching") {
        markDirty();
        record.state = outcome === "accepted" ? "event_accepted" : "delivery_unknown";
      }
      return requestView(record, at);
    });
  }

  function requireLive(binding, record, at) {
    if (binding.revokedAt !== null) {
      purge(record);
      fail("BINDING_REVOKED");
    }
    if (at >= binding.expiresAt) {
      purge(record);
      fail("BINDING_EXPIRED");
    }
    if (at >= record.expiresAt) {
      purge(record);
      fail("REQUEST_EXPIRED");
    }
  }

  function grant(ctx, input) {
    return transaction(() => {
      const owner = context(ctx, "owner");
      const at = now();
      const source = object(input, "binding");
      const id = text(source.id, "binding.id");
      if (bindings.has(id)) fail("BINDING_EXISTS");
      if (bindings.size >= maxRequests) fail("CAPACITY_EXCEEDED");
      const binding = {
        id,
        owner,
        requester: text(source.requester, "binding.requester"),
        plugin: text(source.plugin, "binding.plugin"),
        ...snapshot(source),
        createdAt: at,
        expiresAt: future(source.expiresAt, "binding.expiresAt", at, at + MAX_TTL_MS),
        revokedAt: null,
      };
      markDirty();
      bindings.set(id, binding);
      return bindingView(binding);
    });
  }

  function revoke(ctx, input) {
    return transaction(() => {
      const owner = context(ctx, "owner");
      const at = now();
      const source = object(input, "revocation");
      const bindingId = text(source.bindingId, "bindingId");
      const binding = bindings.get(bindingId);
      if (!binding) fail("BINDING_NOT_FOUND");
      if (binding.owner !== owner) fail("FORBIDDEN");
      if (binding.revokedAt !== null) return bindingView(binding, true);
      if (at >= binding.expiresAt) {
        for (const record of records.values()) if (record.bindingId === bindingId) purge(record);
        fail("BINDING_EXPIRED");
      }
      markDirty();
      binding.revokedAt = at;
      for (const record of records.values()) if (record.bindingId === bindingId) purge(record);
      return bindingView(binding, true);
    });
  }

  function create(ctx, input) {
    return transaction(() => {
      const requester = context(ctx, "requester");
      const at = now();
      const source = object(input, "request");
      const requestId = text(source.requestId, "requestId");
      const bindingId = text(source.bindingId, "bindingId");
      const bindingInput = snapshot(source.binding);
      if (typeof source.message !== "string") fail("INVALID_ARGUMENT", "message must be a string");
      if (encoder.encode(source.message).byteLength > MAX_TEXT_BYTES) fail("MESSAGE_TOO_LARGE");
      if (typeof source.expiresAt !== "number" || !Number.isFinite(source.expiresAt))
        fail("INVALID_EXPIRY");
      const existing = records.get(requestKey(requester, requestId));
      if (existing) {
        const view = requestView(existing, at);
        const sameMessage =
          existing.message !== null
            ? existing.message === source.message
            : existing.messageHash === hash(source.message);
        if (
          existing.bindingId !== bindingId ||
          !sameBinding(existing.binding, bindingInput) ||
          existing.expiresAt !== source.expiresAt ||
          !sameMessage
        )
          fail("ID_CONFLICT");
        return view;
      }
      const binding = bindings.get(bindingId);
      if (!binding) fail("BINDING_NOT_FOUND");
      if (binding.requester !== requester) fail("FORBIDDEN");
      if (binding.revokedAt !== null) fail("BINDING_REVOKED");
      if (at >= binding.expiresAt) fail("BINDING_EXPIRED");
      if (!sameBinding(binding, bindingInput)) fail("BINDING_MISMATCH");
      future(
        source.expiresAt,
        "request.expiresAt",
        at,
        Math.min(binding.expiresAt, at + MAX_TTL_MS),
      );
      if (records.size >= maxRequests) fail("CAPACITY_EXCEEDED");
      const record = {
        requestId,
        bindingId,
        requester,
        binding: Object.freeze({ ...bindingInput }),
        message: source.message,
        messageHash: hash(source.message),
        expiresAt: source.expiresAt,
        createdAt: at,
        state: "pending",
        dispatchAttempted: false,
        eventId: null,
        replyId: null,
        replyText: null,
        replyTextHash: null,
        inFlight: null,
      };
      markDirty();
      records.set(requestKey(requester, requestId), record);
      routes.set(key(requestId, bindingId), record);
      return requestView(record, at);
    });
  }

  function inspect(ctx, input) {
    return transaction(() => {
      const requester = context(ctx, "requester");
      const at = now();
      const { requestId, bindingId } = route(input);
      return requestView(findRequest(requester, requestId, bindingId), at);
    });
  }

  function wait(ctx, input) {
    return inspect(ctx, input);
  }

  function dispatch(ctx, input) {
    const prepared = transaction(() => {
      const requester = context(ctx, "requester");
      const at = now();
      const { requestId, bindingId } = route(input);
      const record = findRequest(requester, requestId, bindingId);
      const binding = bindings.get(record.bindingId);
      if (!binding) fail("BINDING_NOT_FOUND");
      requireLive(binding, record, at);
      if (record.dispatchAttempted) {
        return {
          record,
          existing: true,
          result: record.inFlight !== null ? record.inFlight : requestView(record, at),
        };
      }
      markDirty();
      sequence += 1;
      const eventId = `evt_${at.toString(36)}_${sequence.toString(36)}`;
      const event = Object.freeze({
        eventId,
        name: EVENT_NAME,
        timestamp: new Date(at).toISOString(),
        cursor: null,
        data: Object.freeze({ requestId: record.requestId, bindingId: record.bindingId }),
      });
      record.dispatchAttempted = true;
      record.state = "dispatching";
      record.eventId = eventId;
      return { record, existing: false, event, binding: Object.freeze(bindingView(binding)) };
    });
    if (prepared.existing) return prepared.result;
    let result;
    try {
      result = transport.deliver(prepared.binding, prepared.event);
    } catch {
      return finishDelivery(prepared.record, "unknown");
    }
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof result.then === "function"
    ) {
      const inFlight = Promise.resolve(result).then(
        (value) =>
          finishDelivery(prepared.record, value?.accepted === true ? "accepted" : "unknown"),
        () => finishDelivery(prepared.record, "unknown"),
      );
      prepared.record.inFlight = inFlight;
      const clear = () => {
        if (prepared.record.inFlight === inFlight) prepared.record.inFlight = null;
      };
      inFlight.then(clear, clear);
      return inFlight;
    }
    return finishDelivery(prepared.record, result?.accepted === true ? "accepted" : "unknown");
  }

  function reply(ctx, input) {
    return transaction(() => {
      const principal = context(ctx, "plugin");
      const at = now();
      const source = object(input, "reply");
      const requestId = text(source.requestId, "requestId");
      const bindingId = text(source.bindingId, "bindingId");
      const eventId = text(source.eventId, "eventId");
      const replyId = text(source.replyId, "replyId");
      if (typeof source.text !== "string") fail("INVALID_ARGUMENT", "text must be a string");
      if (encoder.encode(source.text).byteLength > MAX_TEXT_BYTES) fail("REPLY_TOO_LARGE");
      const bindingInput = snapshot(source.binding);
      const record = routes.get(key(requestId, bindingId));
      if (!record) fail("REQUEST_NOT_FOUND");
      const binding = bindings.get(record.bindingId);
      if (!binding) fail("BINDING_NOT_FOUND");
      if (binding.plugin !== principal) fail("FORBIDDEN");
      requireLive(binding, record, at);
      if (!sameBinding(binding, bindingInput)) fail("BINDING_MISMATCH");
      if (record.replyId !== null) {
        const sameReply =
          record.replyText !== null
            ? record.replyText === source.text
            : record.replyTextHash === hash(source.text);
        if (record.replyId === replyId && record.eventId === eventId && sameReply)
          return replyAcknowledgment(record, at);
        fail("REPLAY_CONFLICT");
      }
      if (!record.dispatchAttempted) fail("INVALID_STATE");
      if (record.eventId !== eventId) fail("EVENT_MISMATCH");
      if (!["event_accepted", "delivery_unknown", "dispatching"].includes(record.state))
        fail("INVALID_STATE");
      markDirty();
      record.replyId = replyId;
      record.replyText = source.text;
      record.replyTextHash = hash(source.text);
      record.state = "reply_received";
      return replyAcknowledgment(record, at);
    });
  }

  function close() {
    if (!store || typeof store.close !== "function") return;
    try {
      store.close();
    } catch (error) {
      throw storeFailure(error);
    }
  }

  function bindingTarget(bindingId) {
    const id = text(bindingId, "bindingId");
    const binding = bindings.get(id);
    if (!binding) fail("BINDING_NOT_FOUND");
    return {
      id: binding.id,
      owner: binding.owner,
      requester: binding.requester,
      plugin: binding.plugin,
      ...targetCopy(binding),
      expiresAt: binding.expiresAt,
      revokedAt: binding.revokedAt,
    };
  }

  function validateSnapshot(value) {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    ) {
      invalid("snapshot must be a plain object");
    }
    if (!Object.hasOwn(value, "version")) invalid("snapshot.version is required");
    if (!Number.isInteger(value.version)) invalid("snapshot.version must be an integer");
    if (value.version !== SNAPSHOT_VERSION) versionFail("unsupported snapshot version");
    let json;
    try {
      json = JSON.stringify(value);
    } catch {
      invalid("snapshot is not serializable");
    }
    if (typeof json !== "string" || encoder.encode(json).byteLength > MAX_SNAPSHOT_BYTES) {
      invalid("snapshot exceeds 2 MiB");
    }
    const state = storageObject(value, "snapshot", SNAPSHOT_FIELDS);
    const limit = storageInteger(state.maxRequests, "snapshot.maxRequests", 1, MAX_REQUESTS_LIMIT);
    const storedLastTime = storageInteger(state.lastTime, "snapshot.lastTime", -1, MAX_CLOCK);
    const storedSequence = storageInteger(
      state.sequence,
      "snapshot.sequence",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    if (!Array.isArray(state.bindings)) invalid("snapshot.bindings must be an array");
    if (!Array.isArray(state.records)) invalid("snapshot.records must be an array");
    if (state.bindings.length > limit || state.records.length > limit)
      invalid("snapshot count exceeds maxRequests");
    if (state.bindings.length > maxRequests || state.records.length > maxRequests) {
      invalid("snapshot exceeds the configured maxRequests");
    }

    const loadedBindings = new Map();
    for (const [index, raw] of state.bindings.entries()) {
      const field = `snapshot.bindings[${index}]`;
      const source = storageObject(raw, field, STORED_BINDING_FIELDS);
      const id = storageText(source.id, `${field}.id`);
      if (loadedBindings.has(id)) invalid(`${field}.id is duplicated`);
      const owner = storageText(source.owner, `${field}.owner`);
      const requester = storageText(source.requester, `${field}.requester`);
      const plugin = storageText(source.plugin, `${field}.plugin`);
      const target = {};
      for (const name of BINDING_FIELDS)
        target[name] = storageText(source[name], `${field}.${name}`);
      const createdAt = storageInteger(source.createdAt, `${field}.createdAt`, 0, MAX_CLOCK);
      const expiresAt = storageInteger(source.expiresAt, `${field}.expiresAt`, 0, MAX_CLOCK);
      if (expiresAt <= createdAt || expiresAt > createdAt + MAX_TTL_MS) {
        invalid(`${field}.expiresAt is inconsistent with createdAt`);
      }
      let revokedAt = null;
      if (source.revokedAt !== null) {
        revokedAt = storageInteger(source.revokedAt, `${field}.revokedAt`, 0, MAX_CLOCK);
        if (revokedAt < createdAt || revokedAt >= expiresAt)
          invalid(`${field}.revokedAt is inconsistent`);
      }
      if (storedLastTime < createdAt || (revokedAt !== null && storedLastTime < revokedAt)) {
        invalid(`${field} is newer than snapshot.lastTime`);
      }
      loadedBindings.set(id, {
        id,
        owner,
        requester,
        plugin,
        ...target,
        createdAt,
        expiresAt,
        revokedAt,
      });
    }

    const loadedRecords = new Map();
    const requestKeys = new Set();
    const routeKeys = new Set();
    const eventIds = new Set();
    const eventSequences = new Set();
    let dispatched = 0;
    for (const [index, raw] of state.records.entries()) {
      const field = `snapshot.records[${index}]`;
      const source = storageObject(raw, field, STORED_RECORD_FIELDS);
      const requestId = storageText(source.requestId, `${field}.requestId`);
      const bindingId = storageText(source.bindingId, `${field}.bindingId`);
      const requester = storageText(source.requester, `${field}.requester`);
      const binding = loadedBindings.get(bindingId);
      if (!binding) invalid(`${field}.bindingId does not reference a stored binding`);
      const targetSource = storageObject(source.binding, `${field}.binding`, BINDING_FIELDS);
      const target = {};
      for (const name of BINDING_FIELDS) {
        target[name] = storageText(targetSource[name], `${field}.binding.${name}`);
        if (target[name] !== binding[name])
          invalid(`${field}.binding.${name} does not match the stored binding`);
      }
      if (requester !== binding.requester)
        invalid(`${field}.requester does not match the stored binding`);
      const requestKeyValue = requestKey(requester, requestId);
      if (requestKeys.has(requestKeyValue)) invalid(`${field} duplicates a request key`);
      const routeKeyValue = key(requestId, bindingId);
      if (routeKeys.has(routeKeyValue)) invalid(`${field} duplicates a route key`);
      const createdAt = storageInteger(source.createdAt, `${field}.createdAt`, 0, MAX_CLOCK);
      const expiresAt = storageInteger(source.expiresAt, `${field}.expiresAt`, 0, MAX_CLOCK);
      if (
        expiresAt <= createdAt ||
        expiresAt > binding.expiresAt ||
        expiresAt > createdAt + MAX_TTL_MS
      ) {
        invalid(`${field}.expiresAt is inconsistent`);
      }
      if (storedLastTime < createdAt || createdAt < binding.createdAt)
        invalid(`${field}.createdAt is inconsistent`);
      const message =
        source.message === null ? null : storageContent(source.message, `${field}.message`);
      const messageHash = storageHash(source.messageHash, `${field}.messageHash`);
      if (message !== null && hash(message) !== messageHash)
        invalid(`${field}.messageHash does not match`);
      if (!RECORD_STATES.has(source.state)) invalid(`${field}.state is unknown`);
      const recordState = source.state;
      const dispatchAttempted = storageBoolean(
        source.dispatchAttempted,
        `${field}.dispatchAttempted`,
      );
      const eventId =
        source.eventId === null ? null : storageText(source.eventId, `${field}.eventId`);
      const replyId =
        source.replyId === null ? null : storageText(source.replyId, `${field}.replyId`);
      const replyText =
        source.replyText === null ? null : storageContent(source.replyText, `${field}.replyText`);
      const replyTextHash =
        source.replyTextHash === null
          ? null
          : storageHash(source.replyTextHash, `${field}.replyTextHash`);
      if (recordState === "pending") {
        if (dispatchAttempted || eventId !== null)
          invalid(`${field} has dispatch data in pending state`);
      } else if (!dispatchAttempted || eventId === null) {
        invalid(`${field} is missing dispatch data`);
      }
      if (replyId === null) {
        if (recordState === "reply_received" || replyText !== null || replyTextHash !== null) {
          invalid(`${field} has reply data without a reply id`);
        }
      } else {
        if (recordState !== "reply_received" || replyTextHash === null)
          invalid(`${field} has inconsistent reply state`);
        if (replyText !== null && hash(replyText) !== replyTextHash)
          invalid(`${field}.replyTextHash does not match`);
      }
      if (message === null && replyText !== null) invalid(`${field} has inconsistent purge state`);
      if (replyId !== null && replyText === null && message !== null)
        invalid(`${field} has inconsistent purge state`);
      if (eventId !== null) {
        const match = EVENT_ID_PATTERN.exec(eventId);
        if (!match) invalid(`${field}.eventId is malformed`);
        const at = parseInt(match[1], 36);
        const seq = parseInt(match[2], 36);
        if (
          !Number.isSafeInteger(at) ||
          at.toString(36) !== match[1] ||
          !Number.isSafeInteger(seq) ||
          seq.toString(36) !== match[2]
        ) {
          invalid(`${field}.eventId is malformed`);
        }
        if (
          at < createdAt ||
          at >= expiresAt ||
          at >= binding.expiresAt ||
          (binding.revokedAt !== null && at > binding.revokedAt) ||
          at > storedLastTime
        ) {
          invalid(`${field}.eventId time is inconsistent`);
        }
        if (seq < 1 || seq > storedSequence || eventIds.has(eventId) || eventSequences.has(seq))
          invalid(`${field}.eventId is inconsistent`);
        eventIds.add(eventId);
        eventSequences.add(seq);
        dispatched += 1;
      }
      const terminal =
        binding.revokedAt !== null ||
        storedLastTime >= binding.expiresAt ||
        storedLastTime >= expiresAt;
      if ((message === null || (replyId !== null && replyText === null)) && !terminal) {
        invalid(`${field} has purged content outside a terminal state`);
      }
      loadedRecords.set(requestKeyValue, {
        requestId,
        bindingId,
        requester,
        binding: Object.freeze({ ...target }),
        message,
        messageHash,
        expiresAt,
        createdAt,
        state: recordState,
        dispatchAttempted,
        eventId,
        replyId,
        replyText,
        replyTextHash,
        inFlight: null,
      });
      requestKeys.add(requestKeyValue);
      routeKeys.add(routeKeyValue);
    }
    if (dispatched !== storedSequence)
      invalid("snapshot.sequence does not match stored dispatch events");
    return {
      lastTime: storedLastTime,
      sequence: storedSequence,
      bindings: loadedBindings,
      records: loadedRecords,
    };
  }

  function applySnapshot(state) {
    lastTime = state.lastTime;
    sequence = state.sequence;
    bindings.clear();
    for (const [id, binding] of state.bindings) bindings.set(id, { ...binding });
    records.clear();
    routes.clear();
    let recovered = false;
    for (const [recordKey, record] of state.records) {
      if (record.state === "dispatching") {
        record.state = "delivery_unknown";
        recovered = true;
      }
      records.set(recordKey, record);
      routes.set(key(record.requestId, record.bindingId), record);
    }
    return recovered;
  }

  if (store) {
    let loaded;
    try {
      loaded = store.load();
    } catch (error) {
      throw loadFailure(error);
    }
    const validated = loaded === null ? null : validateSnapshot(loaded);
    if (validated && clockMillis(clock) < validated.lastTime) fail("INVALID_CLOCK");
    const recovered = validated !== null && applySnapshot(validated);
    transaction(() => {
      if (recovered || loaded === null) markDirty();
      now();
    });
  }

  return Object.freeze({
    grant,
    revoke,
    create,
    inspect,
    dispatch,
    reply,
    wait,
    close,
    bindingTarget,
  });
}

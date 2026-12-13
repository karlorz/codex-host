import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { checkServerIdentity, type DetailedPeerCertificate } from "node:tls";

const BODY_LIMIT_BYTES = 256 * 1024;
const RESPONSE_LIMIT_BYTES = 16 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const SECRET_PREFIX = "whsec_";
const SECRET_MIN_BYTES = 24;
const SECRET_MAX_BYTES = 64;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const HEADER_VALUE = /^[\x21-\x7e]{1,256}$/u;

// Non-public, local, documentation and special-purpose IPv4 ranges.
const privateIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  privateIpv4.addSubnet(network, prefix, "ipv4");
}

// Public IPv6 is limited to global unicast 2000::/3.
const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");

// IPv4-mapped, Teredo, 6to4, documentation, benchmarking and other special ranges.
const reservedIpv6 = new BlockList();
for (const [network, prefix] of [
  ["::ffff:0:0", 96],
  ["2001::", 32],
  ["2001:2::", 48],
  ["2001:10::", 28],
  ["2001:20::", 28],
  ["2001:30::", 28],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  reservedIpv6.addSubnet(network, prefix, "ipv6");
}

type DotWebhookEvent = {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: null;
};

export type DotWebhook = {
  verify(url: string, secret: string, subscriptionId: string): Promise<void>;
  send(
    url: string,
    secret: string,
    subscriptionId: string,
    event: DotWebhookEvent,
  ): Promise<{ accepted: boolean; status: number }>;
};

type ResolvedAddress = { address: string; family: 4 | 6 };
type PostResult = { status: number; body: Buffer; overflowed: boolean };

/** True only for globally routable unicast addresses; accepts bare or bracketed literals. */
export function publicCallbackAddress(address: string): boolean {
  if (typeof address !== "string") return false;
  const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  if (bare.includes("%")) return false;
  const family = isIP(bare);
  if (family === 4) return !privateIpv4.check(bare, "ipv4");
  if (family === 6) {
    return publicIpv6.check(bare, "ipv6") && !reservedIpv6.check(bare, "ipv6");
  }
  return false;
}

export function createDotWebhook(): DotWebhook {
  return {
    async verify(url, secret, subscriptionId) {
      const key = decodeSecret(secret);
      validateHeaderValue(subscriptionId, "subscription id");
      const challenge = randomBytes(32).toString("base64url");
      const webhookId = `msg_${randomBytes(16).toString("hex")}`;
      const timestamp = unixNow();
      const body = JSON.stringify({ type: "verification", challenge });
      const response = await withTimeout((signal) =>
        post(url, key, subscriptionId, webhookId, timestamp, body, signal),
      );
      if (response.status < 200 || response.status >= 300) {
        throw new Error("webhook verification was rejected");
      }
      if (response.overflowed) throw new Error("webhook response body is too large");
      const echoed = echoedChallenge(response.body.toString("utf8"));
      if (echoed === undefined || !constantTimeEqual(echoed, challenge)) {
        throw new Error("webhook verification challenge did not match");
      }
    },
    async send(url, secret, subscriptionId, event) {
      const key = decodeSecret(secret);
      validateHeaderValue(subscriptionId, "subscription id");
      const body = eventBody(event);
      const timestamp = unixTimestamp(event.timestamp);
      const response = await withTimeout((signal) =>
        post(url, key, subscriptionId, event.eventId, timestamp, body, signal),
      );
      return {
        accepted: response.status >= 200 && response.status < 300,
        status: response.status,
      };
    },
  };
}

function decodeSecret(secret: string): Buffer {
  if (typeof secret !== "string" || !secret.startsWith(SECRET_PREFIX)) {
    throw new Error("invalid webhook secret");
  }
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!BASE64.test(encoded)) throw new Error("invalid webhook secret");
  const key = Buffer.from(encoded, "base64");
  if (key.length < SECRET_MIN_BYTES || key.length > SECRET_MAX_BYTES) {
    throw new Error("invalid webhook secret");
  }
  if (key.toString("base64") !== encoded) throw new Error("invalid webhook secret");
  return key;
}

function validateHeaderValue(value: string, label: string): void {
  if (typeof value !== "string" || !HEADER_VALUE.test(value)) {
    throw new Error(`invalid ${label}`);
  }
}

function eventBody(event: DotWebhookEvent): string {
  if (!event || typeof event !== "object") throw new Error("invalid webhook event");
  validateHeaderValue(event.eventId, "event id");
  if (typeof event.name !== "string" || event.name.length === 0) {
    throw new Error("invalid event name");
  }
  if (typeof event.timestamp !== "string" || event.timestamp.length === 0) {
    throw new Error("invalid event timestamp");
  }
  if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
    throw new Error("invalid event data");
  }
  if (event.cursor !== null) throw new Error("invalid event cursor");
  let body: string;
  try {
    body = JSON.stringify({
      eventId: event.eventId,
      name: event.name,
      timestamp: event.timestamp,
      data: event.data,
      cursor: null,
    });
  } catch {
    throw new Error("invalid webhook event");
  }
  if (Buffer.byteLength(body, "utf8") > BODY_LIMIT_BYTES) {
    throw new Error("webhook event body is too large");
  }
  return body;
}

function unixNow(): string {
  return Math.floor(Date.now() / 1000).toString();
}

function unixTimestamp(value: string): string {
  if (/^\d{1,12}$/u.test(value)) return value;
  const milliseconds = Date.parse(value);
  const seconds = Math.floor(milliseconds / 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    throw new Error("invalid event timestamp");
  }
  return seconds.toString();
}

function signature(key: Buffer, webhookId: string, timestamp: string, body: string): string {
  return createHmac("sha256", key)
    .update(`${webhookId}.${timestamp}.${body}`, "utf8")
    .digest("base64");
}

function parseTarget(raw: string): { host: string; path: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("invalid webhook URL");
  }
  if (url.protocol !== "https:") throw new Error("webhook URL must use HTTPS");
  if (url.username || url.password) throw new Error("webhook URL must not contain credentials");
  if (raw.includes("#")) throw new Error("webhook URL must not contain a fragment");
  if (url.port !== "" && url.port !== "443") throw new Error("webhook URL must use port 443");
  const host =
    url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
  if (!host || host.includes("%")) throw new Error("invalid webhook URL");
  return { host, path: `${url.pathname}${url.search}` };
}

async function resolvePublicAddresses(
  host: string,
  signal: AbortSignal,
): Promise<ResolvedAddress[]> {
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!publicCallbackAddress(host)) throw new Error("webhook destination is not public");
    return [{ address: host, family: literalFamily }];
  }
  const answers = await raceAbort(lookupAll(host), signal);
  if (answers.length === 0) throw new Error("webhook destination did not resolve");
  const addresses: ResolvedAddress[] = [];
  for (const answer of answers) {
    const family = isIP(answer.address);
    if ((family !== 4 && family !== 6) || family !== answer.family) {
      throw new Error("webhook destination returned an invalid address");
    }
    if (!publicCallbackAddress(answer.address)) {
      throw new Error("webhook destination is not public");
    }
    addresses.push({ address: answer.address, family });
  }
  return addresses;
}

function lookupAll(host: string): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(addresses);
    });
  });
}

function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const lookupOptions = (options ?? {}) as { all?: boolean; family?: number } | number;
    const family = typeof lookupOptions === "number" ? lookupOptions : lookupOptions.family;
    const matches =
      family === 4 || family === 6
        ? addresses.filter((entry) => entry.family === family)
        : addresses;
    if (matches.length === 0) {
      setImmediate(() => {
        callback(
          Object.assign(new Error("No validated address for the requested family"), {
            code: "ENOTFOUND",
          }),
          "",
          4,
        );
      });
      return;
    }
    if (typeof lookupOptions === "object" && lookupOptions.all === true) {
      setImmediate(() => {
        callback(
          null,
          matches.map((entry) => ({ address: entry.address, family: entry.family })),
        );
      });
      return;
    }
    setImmediate(() => callback(null, matches[0]!.address, matches[0]!.family));
  };
}

async function post(
  rawUrl: string,
  key: Buffer,
  subscriptionId: string,
  webhookId: string,
  timestamp: string,
  body: string,
  signal: AbortSignal,
): Promise<PostResult> {
  const target = parseTarget(rawUrl);
  const addresses = await resolvePublicAddresses(target.host, signal);
  if (signal.aborted) throw abortReason(signal);
  const headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body, "utf8")),
    "webhook-id": webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature(key, webhookId, timestamp, body)}`,
    "X-MCP-Subscription-Id": subscriptionId,
  };
  const options: RequestOptions = {
    method: "POST",
    hostname: target.host,
    port: 443,
    path: target.path,
    headers,
    agent: false,
    lookup: createPinnedLookup(addresses),
    signal,
    rejectUnauthorized: true,
    servername: isIP(target.host) === 0 ? target.host : "",
    checkServerIdentity: (_servername: string, cert: DetailedPeerCertificate) =>
      checkServerIdentity(target.host, cert),
  };
  const result = await raceAbort(requestOnce(options, body), signal);
  if (result.status >= 300 && result.status < 400) {
    throw new Error("webhook redirect refused");
  }
  return result;
}

function requestOnce(options: RequestOptions, body: string): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      callback();
    };
    const request = httpsRequest(options, (response) => {
      const chunks: Buffer[] = [];
      let received = 0;
      let overflowed = false;
      response.on("data", (chunk: Buffer | string) => {
        if (overflowed) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buffer.length;
        if (received > RESPONSE_LIMIT_BYTES) {
          overflowed = true;
          chunks.length = 0;
          response.destroy();
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.alloc(0),
              overflowed: true,
            }),
          );
          return;
        }
        chunks.push(buffer);
      });
      response.on("end", () => {
        finish(() =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks),
            overflowed,
          }),
        );
      });
      response.on("error", (error: Error) => finish(() => reject(error)));
    });
    request.on("error", (error: Error) => finish(() => reject(error)));
    request.end(body);
  });
}

async function withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError()), REQUEST_TIMEOUT_MS);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error("webhook request timed out"), { code: "ETIMEDOUT" });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : timeoutError();
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function echoedChallenge(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).challenge;
      if (typeof value === "string") return value;
    }
  } catch {
    // A plain-text challenge echo is also accepted.
  }
  const text = body.trim();
  return text.length > 0 ? text : undefined;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

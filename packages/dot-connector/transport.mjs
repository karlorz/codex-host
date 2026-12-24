import { createHmac, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIPv4 } from "node:net";
import { requireValue } from "./primitives.mjs";

// Deliberately IPv4-only until an IPv6 public-address policy is reviewed.
export function publicAddress(address) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

export function callbackUrl(value) {
  requireValue(typeof value === "string" && value.length <= 2048, "Invalid callback");
  const url = new URL(value);
  requireValue(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.hostname.startsWith("["),
    "HTTPS DNS/IPv4 callback required",
  );
  if (isIPv4(url.hostname)) requireValue(publicAddress(url.hostname), "Non-public callback");
  return url;
}

export function signingKey(secret) {
  requireValue(
    typeof secret === "string" && /^whsec_[A-Za-z0-9+/]+={0,2}$/u.test(secret),
    "Invalid signing secret",
  );
  const key = Buffer.from(secret.slice(6), "base64");
  requireValue(
    key.length >= 24 && key.length <= 64 && key.toString("base64") === secret.slice(6),
    "Invalid signing secret",
  );
  return key;
}

export function signedRequest(subscription, event, now) {
  const body = JSON.stringify(event);
  requireValue(Buffer.byteLength(body) <= 16384, "Event too large");
  const id = event.eventId ?? `verify_${randomUUID()}`;
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac("sha256", signingKey(subscription.secret))
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
      "X-MCP-Subscription-Id": subscription.id,
    },
  };
}

// Dependency injection is for local receiver tests; the CLI exposes no transport override.
export function createTransport({
  resolve = lookup,
  httpsRequest = request,
  deadline = 5000,
} = {}) {
  return async (subscription, event, now, cancellation) => {
    const signal = AbortSignal.any([
      AbortSignal.timeout(deadline),
      ...(cancellation ? [cancellation] : []),
    ]);
    signal.throwIfAborted();
    const url = callbackUrl(subscription.url);
    const addresses = await Promise.race([
      resolve(url.hostname, { all: true, family: 4 }),
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("Callback timeout")), {
          once: true,
        }),
      ),
    ]);
    requireValue(
      addresses.length > 0 && addresses.every((r) => r.family === 4 && publicAddress(r.address)),
      "Non-public DNS answer",
    );
    signal.throwIfAborted();
    const address = addresses[0].address;
    const { body, headers } = signedRequest(subscription, event, now);
    return new Promise((resolveResponse, reject) => {
      const req = httpsRequest(
        url,
        {
          method: "POST",
          agent: false,
          family: 4,
          signal,
          rejectUnauthorized: true,
          // Preserve URL hostname for Host and TLS verification; never re-resolve at dial time.
          lookup: (_host, options, done) =>
            options.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4),
          headers: { ...headers, "content-length": Buffer.byteLength(body) },
        },
        (res) => {
          let received = 0;
          const chunks = [];
          res.on("error", reject);
          res.on("data", (chunk) => {
            received += chunk.length;
            if (received > 16384) res.destroy(new Error("Callback response too large"));
            else chunks.push(chunk);
          });
          res.on("end", () => {
            // Node HTTPS does not follow redirects.
            resolveResponse({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  };
}

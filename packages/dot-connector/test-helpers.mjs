import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnector } from "./connector.mjs";
import { listenLocal } from "./server.mjs";
import { createTransport } from "./transport.mjs";

export function configuration(now = Date.now()) {
  return {
    ownerToken: randomBytes(32).toString("hex"),
    pluginToken: randomBytes(32).toString("hex"),
    expiresAt: now + 600000,
    scope: {
      account: "fixture-account",
      workspace: "fixture-workspace",
      dot: "fixture-dot",
      room: "fixture-room",
      consentId: "fixture-consent",
    },
  };
}

export async function harness(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "dot-local-test-"));
  const config = options.config ?? configuration(options.clock?.());
  const connector = openConnector({ config, directory, ...options });
  const server = await listenLocal(connector, { enabled: true });
  t.after(async () => {
    await server.close();
    connector.close();
    await rm(directory, { recursive: true, force: true });
  });
  let id = 0;
  async function post(path, body, token = config.ownerToken, extraHeaders = {}) {
    const r = await fetch(`${server.url}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  async function mcp(method, params, token = config.pluginToken) {
    return post("/mcp", { jsonrpc: "2.0", id: ++id, method, params }, token);
  }
  const status = (await post("/local/status", {})).body;
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const subscribe = (url = "https://receiver.test/callback") =>
    mcp("events/subscribe", {
      name: "codexhost.dot.requested",
      arguments: { bindingId: status.bindingId },
      delivery: { mode: "webhook", url, secret },
      cursor: null,
    });
  async function create(subscriptionId, requestId = "request1") {
    return post("/local/create", {
      requestId,
      bindingId: status.bindingId,
      generation: status.generation,
      subscriptionId,
      text: "! Continue this synthetic test",
      expiresAt: config.expiresAt - 1,
    });
  }
  return { directory, config, connector, server, post, mcp, status, subscribe, create, secret };
}

export const echoTransport = async (_subscription, event) => ({
  status: 200,
  body: event.type === "verification" ? JSON.stringify({ challenge: event.challenge }) : "{}",
});

export async function tlsReceiver(t, behavior) {
  const directory = await mkdtemp(join(tmpdir(), "dot-tls-test-"));
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=receiver.test",
      "-addext",
      "subjectAltName=DNS:receiver.test",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const ca = await readFile(cert);
  const calls = [];
  const receiver = createServer({ key: await readFile(key), cert: ca }, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const event = JSON.parse(body);
    calls.push({ event, headers: req.headers, body });
    if (behavior) return behavior(event, req, res);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ challenge: event.challenge }));
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => {
      receiver.close(resolve);
      receiver.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  });
  const transport = createTransport({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    httpsRequest(url, options, callback) {
      assert.equal(options.rejectUnauthorized, true);
      // Assert production pinning, then dial only the fixture. TLS hostname/CA checks stay enabled.
      options.lookup(url.hostname, { all: true }, (error, answers) => {
        assert.equal(error, null);
        assert.deepEqual(answers, [{ address: "93.184.216.34", family: 4 }]);
      });
      return request(
        url,
        {
          ...options,
          ca,
          lookup: (_host, opts, cb) =>
            opts.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4),
        },
        callback,
      );
    },
  });
  return { url: `https://receiver.test:${receiver.address().port}/callback`, transport, calls, ca };
}

export function verifySignature(call, secret) {
  const id = call.headers["webhook-id"];
  const timestamp = call.headers["webhook-timestamp"];
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${timestamp}.${call.body}`)
    .digest("base64");
  assert.equal(call.headers["webhook-signature"], `v1,${signature}`);
  if (call.event.eventId) assert.equal(id, call.event.eventId);
}

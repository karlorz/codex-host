import assert from "node:assert/strict";
import { request } from "node:https";
import { randomBytes } from "node:crypto";
import nodeTest from "node:test";
import { callbackUrl, createTransport, publicAddress, signingKey } from "./transport.mjs";
import { harness, tlsReceiver } from "./test-helpers.mjs";
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;

test("callback policy denies private/reserved addresses, alternate schemes, credentials and IPv6", () => {
  for (const ip of [
    "0.0.0.0",
    "10.1.2.3",
    "100.100.100.200",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "192.0.2.4",
    "198.18.1.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::ffff:127.0.0.1",
  ]) {
    assert.equal(publicAddress(ip), false, ip);
  }
  for (const url of [
    "http://public.test",
    "file:///tmp/data",
    "https://user:pass@public.test",
    "https://public.test/#frag",
    "https://[::1]",
    "https://2130706433",
    "https://0x7f000001",
  ])
    assert.throws(() => callbackUrl(url), url);
  assert.equal(publicAddress("93.184.216.34"), true);
  assert.throws(() => signingKey("whsec_AAAA"));
});

test("DNS rechecked per delivery, mixed answers and DNS deadline deny before dial", async () => {
  let lookups = 0;
  const send = createTransport({
    resolve: async () => {
      lookups++;
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ];
    },
    httpsRequest: () => {
      assert.fail("must not dial");
    },
  });
  for (let i = 0; i < 2; i++)
    await assert.rejects(send({ url: "https://receiver.test" }, {}, Date.now()), /DNS/u);
  assert.equal(lookups, 2);
  const hung = createTransport({ resolve: () => new Promise(() => {}), deadline: 30 });
  // Keep this test alive while AbortSignal's unref'ed timeout runs.
  const hold = setInterval(() => {}, 100);
  try {
    await assert.rejects(hung({ url: "https://receiver.test" }, {}, Date.now()), /timeout/u);
  } finally {
    clearInterval(hold);
  }
  const controller = new AbortController();
  let answer;
  const cancelled = createTransport({
    resolve: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
    httpsRequest: () => {
      assert.fail("revoked request must not dial");
    },
  });
  const pending = cancelled({ url: "https://receiver.test" }, {}, Date.now(), controller.signal);
  controller.abort();
  answer([{ address: "93.184.216.34", family: 4 }]);
  await assert.rejects(pending);
});

test("redirect and oversized verification responses do not activate a subscription", async (t) => {
  for (const kind of ["redirect", "oversize"]) {
    await t.test(kind, async (t) => {
      const receiver = await tlsReceiver(t, (_event, _req, res) => {
        if (kind === "redirect") {
          res.writeHead(302, { location: "https://127.0.0.1/secret" });
          res.end();
        } else res.end("x".repeat(17000));
      });
      const h = await harness(t, { transport: receiver.transport });
      assert.equal((await h.subscribe(receiver.url)).body.error.code, -32015);
      assert.equal((await h.post("/local/status", {})).body.subscriptionId, null);
      assert.equal(receiver.calls.length, 1);
    });
  }
});

test("production TLS rejects an untrusted certificate without a verification bypass", async (t) => {
  const receiver = await tlsReceiver(t);
  const send = createTransport({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    httpsRequest: (url, options, cb) =>
      request(
        url,
        {
          ...options,
          lookup: (_host, opts, done) =>
            opts.all
              ? done(null, [{ address: "127.0.0.1", family: 4 }])
              : done(null, "127.0.0.1", 4),
        },
        cb,
      ),
  });
  await assert.rejects(
    send(
      { id: "sub", url: receiver.url, secret: `whsec_${randomBytes(32).toString("base64")}` },
      { type: "verification", challenge: "test" },
      Date.now(),
    ),
    /certificate/u,
  );
  assert.equal(receiver.calls.length, 0);
});

import { createHmac } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import type { RequestOptions } from "node:https";
import type { DetailedPeerCertificate } from "node:tls";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDotWebhook, publicCallbackAddress } from "../src/dot-webhook.js";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  request: vi.fn(),
}));

vi.mock("node:dns", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ request: mocks.request }));

const SECRET = "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const KEY = Buffer.from("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "base64");
const SUBSCRIPTION = "a".repeat(64);
const EVENT = {
  eventId: "msg_test_01",
  name: "codexhost.dot.requested",
  timestamp: "2026-12-12T00:00:00.000Z",
  data: { bindingId: "b1", requestId: "r1" },
  cursor: null,
};

type ResponseCallback = (response: FakeResponse) => void;
type FakeRequest = EventEmitter & {
  body: string;
  end: (body?: string) => void;
  destroy: () => void;
};
type Captured = {
  options: RequestOptions;
  onResponse: ResponseCallback;
  request: FakeRequest;
};

class FakeResponse extends EventEmitter {
  statusCode: number;
  headers: IncomingHttpHeaders;
  destroyed = false;

  constructor(statusCode: number, headers: IncomingHttpHeaders = {}) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
  }

  destroy(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

let requests: Captured[];

function installTransport(): void {
  requests = [];
  mocks.request.mockImplementation(
    (options: RequestOptions, onResponse: ResponseCallback): FakeRequest => {
      const request = new EventEmitter() as FakeRequest;
      request.body = "";
      request.end = (body?: string) => {
        request.body = body ?? "";
      };
      request.destroy = vi.fn();
      requests.push({ options, onResponse, request });
      return request;
    },
  );
}

function answerWith(addresses: LookupAddress[]): void {
  mocks.lookup.mockImplementation(
    (
      _hostname: string,
      _options: unknown,
      callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
    ) => {
      callback(null, addresses);
    },
  );
}

async function awaitRequest(): Promise<Captured> {
  for (let attempt = 0; attempt < 100 && requests.length === 0; attempt += 1) {
    await Promise.resolve();
  }
  expect(requests).toHaveLength(1);
  return requests[0]!;
}

function respond(
  index: number,
  status: number,
  body: string,
  headers: IncomingHttpHeaders = {},
): FakeResponse {
  const captured = requests[index];
  if (!captured) throw new Error("request was not created");
  const response = new FakeResponse(status, headers);
  captured.onResponse(response);
  if (body.length > 0) response.emit("data", Buffer.from(body));
  response.emit("end");
  return response;
}

function headersOf(captured: Captured): Record<string, string> {
  return captured.options.headers as Record<string, string>;
}

beforeEach(() => {
  mocks.lookup.mockReset();
  mocks.request.mockReset();
  installTransport();
  answerWith([{ address: "93.184.216.34", family: 4 }]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("publicCallbackAddress", () => {
  it.each([
    ["8.8.8.8", true],
    ["1.1.1.1", true],
    ["93.184.216.34", true],
    ["172.32.0.1", true],
    ["192.0.1.1", true],
    ["198.17.255.255", true],
    ["198.20.0.0", true],
    ["223.255.255.255", true],
    ["0.0.0.0", false],
    ["10.1.2.3", false],
    ["100.64.0.1", false],
    ["127.0.0.1", false],
    ["169.254.169.254", false],
    ["172.16.0.1", false],
    ["172.31.255.255", false],
    ["192.0.0.9", false],
    ["192.0.2.1", false],
    ["192.88.99.1", false],
    ["192.168.1.1", false],
    ["198.18.0.1", false],
    ["198.51.100.1", false],
    ["203.0.113.1", false],
    ["224.0.0.1", false],
    ["240.0.0.1", false],
    ["255.255.255.255", false],
    ["2606:4700:4700::1111", true],
    ["2001:4860:4860::8888", true],
    ["::", false],
    ["::1", false],
    ["fc00::1", false],
    ["fe80::1", false],
    ["ff02::1", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:8.8.8.8", false],
    ["2001:2::1", false],
    ["2001:10::1", false],
    ["2001:20::1", false],
    ["2001:30::1", false],
    ["2001:db8::1", false],
    ["2002:7f00:1::", false],
    ["3fff::1", false],
    ["64:ff9b::808:808", false],
    ["[2606:4700:4700::1111]", true],
    ["[::1]", false],
    ["not-an-address", false],
    ["", false],
  ])("classifies %s as public=%s", (address, expected) => {
    expect(publicCallbackAddress(address)).toBe(expected);
  });
});

describe("signing key", () => {
  it.each([24, 64])("accepts a %i-byte whsec key", async (size) => {
    const webhook = createDotWebhook();
    const secret = `whsec_${Buffer.alloc(size, 7).toString("base64")}`;
    const promise = webhook.verify("https://example.com/hook", secret, SUBSCRIPTION);
    const captured = await awaitRequest();
    const body = JSON.parse(captured.request.body) as { challenge: string };
    respond(0, 200, JSON.stringify({ challenge: body.challenge }));
    await expect(promise).resolves.toBeUndefined();
  });

  it.each([
    "whsec_",
    "whsec_AAAA",
    `whsec_${Buffer.alloc(23).toString("base64")}`,
    `whsec_${Buffer.alloc(65).toString("base64")}`,
    "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGAB=",
    "whsec_****",
    "nope_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
    "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  ])("rejects %s", async (secret) => {
    const webhook = createDotWebhook();
    await expect(webhook.verify("https://example.com/hook", secret, SUBSCRIPTION)).rejects.toThrow(
      /webhook secret/,
    );
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });
});

describe("verify", () => {
  it("sends a signed verification and requires the exact challenge echo", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.verify("https://example.com:443/hook?x=1", SECRET, SUBSCRIPTION);
    const captured = await awaitRequest();
    const body = JSON.parse(captured.request.body) as { type: string; challenge: string };
    const headers = headersOf(captured);

    expect(body.type).toBe("verification");
    expect(body.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(captured.options.hostname).toBe("example.com");
    expect(captured.options.port).toBe(443);
    expect(captured.options.path).toBe("/hook?x=1");
    expect(captured.options.method).toBe("POST");
    expect(captured.options.agent).toBe(false);
    expect(captured.options.servername).toBe("example.com");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["content-length"]).toBe(String(Buffer.byteLength(captured.request.body)));
    expect(headers["webhook-id"]).toMatch(/^msg_[0-9a-f]{32}$/u);
    expect(headers["webhook-timestamp"]).toMatch(/^\d+$/u);
    expect(headers["X-MCP-Subscription-Id"]).toBe(SUBSCRIPTION);
    expect(headers["webhook-signature"]).toBe(
      `v1,${createHmac("sha256", KEY)
        .update(
          `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${captured.request.body}`,
          "utf8",
        )
        .digest("base64")}`,
    );
    expect(mocks.lookup).toHaveBeenCalledWith("example.com", { all: true }, expect.any(Function));

    respond(0, 200, JSON.stringify({ challenge: body.challenge }));
    await expect(promise).resolves.toBeUndefined();
  });

  it("accepts a plain-text challenge echo", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    const captured = await awaitRequest();
    const body = JSON.parse(captured.request.body) as { challenge: string };
    respond(0, 200, body.challenge);
    await expect(promise).resolves.toBeUndefined();
  });

  it("rejects a mismatched challenge", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    await awaitRequest();
    const assertion = expect(promise).rejects.toThrow(/challenge/);
    respond(0, 200, JSON.stringify({ challenge: "wrong" }));
    await assertion;
  });

  it("rejects a non-2xx verification response without retrying", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    await awaitRequest();
    const assertion = expect(promise).rejects.toThrow(/verification/);
    respond(0, 401, "no");
    await assertion;
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it("refuses a verification redirect", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    await awaitRequest();
    const assertion = expect(promise).rejects.toThrow(/redirect/);
    respond(0, 302, "");
    await assertion;
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized verification response", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    await awaitRequest();
    const assertion = expect(promise).rejects.toThrow(/too large/);
    const response = respond(0, 200, "a".repeat(16 * 1024 + 1));
    await assertion;
    expect(response.destroyed).toBe(true);
  });

  it("uses a fresh challenge for each verification", async () => {
    const webhook = createDotWebhook();
    const first = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    const firstCaptured = await awaitRequest();
    const firstBody = JSON.parse(firstCaptured.request.body) as { challenge: string };
    respond(0, 200, JSON.stringify({ challenge: firstBody.challenge }));
    await expect(first).resolves.toBeUndefined();

    requests.length = 0;
    const second = webhook.verify("https://example.com/hook", SECRET, SUBSCRIPTION);
    const secondCaptured = await awaitRequest();
    const secondBody = JSON.parse(secondCaptured.request.body) as { challenge: string };
    respond(0, 200, JSON.stringify({ challenge: secondBody.challenge }));
    await expect(second).resolves.toBeUndefined();
    expect(secondBody.challenge).not.toBe(firstBody.challenge);
  });
});

describe("send", () => {
  it("sends the exact event body with an independently computed signature", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    const captured = await awaitRequest();
    const headers = headersOf(captured);

    expect(captured.request.body).toBe(
      '{"eventId":"msg_test_01","name":"codexhost.dot.requested","timestamp":"2026-12-12T00:00:00.000Z","data":{"bindingId":"b1","requestId":"r1"},"cursor":null}',
    );
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["webhook-id"]).toBe("msg_test_01");
    expect(headers["webhook-timestamp"]).toBe("1797033600");
    expect(headers["webhook-signature"]).toBe("v1,kB1zp0+b9SEMwSS9Cdf5055wDaEGU1tFg/jOlbVF7tk=");
    expect(headers["X-MCP-Subscription-Id"]).toBe(SUBSCRIPTION);

    respond(0, 202, "");
    await expect(promise).resolves.toEqual({ accepted: true, status: 202 });
  });

  it("accepts a numeric Unix event timestamp", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, {
      ...EVENT,
      timestamp: "1797033600",
    });
    const captured = await awaitRequest();
    expect(headersOf(captured)["webhook-timestamp"]).toBe("1797033600");
    respond(0, 202, "");
    await expect(promise).resolves.toEqual({ accepted: true, status: 202 });
  });

  it("returns accepted=false for a non-2xx response without retrying", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    await awaitRequest();
    respond(0, 500, "no");
    await expect(promise).resolves.toEqual({ accepted: false, status: 500 });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    await awaitRequest();
    const assertion = expect(promise).rejects.toThrow(/redirect/);
    respond(0, 307, "");
    await assertion;
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it("bounds an oversized response body but keeps the accepted status", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    await awaitRequest();
    const response = respond(0, 202, "a".repeat(16 * 1024 + 1));
    await expect(promise).resolves.toEqual({ accepted: true, status: 202 });
    expect(response.destroyed).toBe(true);
  });

  it("rejects an event body over 256 KiB before any network call", async () => {
    const webhook = createDotWebhook();
    await expect(
      webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, {
        ...EVENT,
        data: { text: "a".repeat(256 * 1024) },
      }),
    ).rejects.toThrow(/too large/);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("rejects an unparseable event timestamp before any network call", async () => {
    const webhook = createDotWebhook();
    await expect(
      webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, {
        ...EVENT,
        timestamp: "not-a-time",
      }),
    ).rejects.toThrow(/timestamp/);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("does not log request details", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const webhook = createDotWebhook();
    const promise = webhook.send(
      "https://example.com/hook?token=secret",
      SECRET,
      SUBSCRIPTION,
      EVENT,
    );
    await awaitRequest();
    respond(0, 500, "body");
    await expect(promise).resolves.toEqual({ accepted: false, status: 500 });
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("URL and destination policy", () => {
  it.each([
    "http://example.com/hook",
    "https://user@example.com/hook",
    "https://user:pass@example.com/hook",
    "https://example.com/hook#frag",
    "https://example.com/hook#",
    "https://example.com:8443/hook",
  ])("rejects %s before DNS", async (url) => {
    const webhook = createDotWebhook();
    await expect(webhook.send(url, SECRET, SUBSCRIPTION, EVENT)).rejects.toThrow();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    "https://127.0.0.1/hook",
    "https://10.0.0.1/hook",
    "https://169.254.169.254/hook",
    "https://192.168.1.1/hook",
    "https://100.64.0.1/hook",
    "https://[::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://[2001:db8::1]/hook",
  ])("rejects private literal %s before DNS", async (url) => {
    const webhook = createDotWebhook();
    await expect(webhook.send(url, SECRET, SUBSCRIPTION, EVENT)).rejects.toThrow(/public/);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    ["10.0.0.1", 4],
    ["2001:db8::1", 6],
    ["::ffff:127.0.0.1", 6],
    ["::ffff:8.8.8.8", 6],
  ] as const)("rejects a non-public DNS answer %s", async (address, family) => {
    answerWith([{ address, family }]);
    const webhook = createDotWebhook();
    await expect(
      webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT),
    ).rejects.toThrow(/public/);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("rejects when any DNS answer is non-public", async () => {
    answerWith([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    const webhook = createDotWebhook();
    await expect(
      webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT),
    ).rejects.toThrow(/public/);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("rejects an empty DNS answer", async () => {
    answerWith([]);
    const webhook = createDotWebhook();
    await expect(
      webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT),
    ).rejects.toThrow(/did not resolve/);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("pins every validated DNS address and never re-resolves", async () => {
    answerWith([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    const captured = await awaitRequest();
    const lookup = captured.options.lookup;
    expect(lookup).toBeTypeOf("function");

    const all = await new Promise<LookupAddress[]>((resolve, reject) => {
      lookup!("example.com", { all: true }, (error, addresses) => {
        if (error) reject(error);
        else resolve(addresses as LookupAddress[]);
      });
    });
    expect(all).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);

    const v4 = await new Promise<string>((resolve, reject) => {
      lookup!("example.com", { family: 4 }, (error, address) => {
        if (error) reject(error);
        else resolve(address as string);
      });
    });
    expect(v4).toBe("93.184.216.34");

    const v6Only = await new Promise<LookupAddress[]>((resolve, reject) => {
      lookup!("example.com", { all: true, family: 6 }, (error, addresses) => {
        if (error) reject(error);
        else resolve(addresses as LookupAddress[]);
      });
    });
    expect(v6Only).toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);

    answerWith([{ address: "10.0.0.1", family: 4 }]);
    const again = await new Promise<LookupAddress[]>((resolve, reject) => {
      lookup!("example.com", { all: true }, (error, addresses) => {
        if (error) reject(error);
        else resolve(addresses as LookupAddress[]);
      });
    });
    expect(again).toEqual(all);
    expect(mocks.lookup).toHaveBeenCalledTimes(1);

    respond(0, 202, "");
    await expect(promise).resolves.toEqual({ accepted: true, status: 202 });
  });

  it("validates the original hostname, not the pinned address", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    const captured = await awaitRequest();
    const check = captured.options.checkServerIdentity;
    expect(captured.options.servername).toBe("example.com");
    expect(captured.options.agent).toBe(false);
    expect(captured.options.rejectUnauthorized).toBe(true);
    expect(check).toBeTypeOf("function");
    const cert = {
      subjectaltname: "DNS:example.com",
      subject: { CN: "example.com" },
    } as unknown as DetailedPeerCertificate;
    expect(check?.("93.184.216.34", cert)).toBeUndefined();
    const other = {
      subjectaltname: "DNS:other.test",
      subject: { CN: "other.test" },
    } as unknown as DetailedPeerCertificate;
    expect(check?.("93.184.216.34", other)).toBeInstanceOf(Error);
    respond(0, 202, "");
    await expect(promise).resolves.toEqual({ accepted: true, status: 202 });
  });

  it("uses an IP certificate check and no SNI for a public IPv6 literal", async () => {
    const webhook = createDotWebhook();
    const promise = webhook.send(
      "https://[2606:4700:4700::1111]/hook",
      SECRET,
      SUBSCRIPTION,
      EVENT,
    );
    const captured = await awaitRequest();
    expect(captured.options.hostname).toBe("2606:4700:4700::1111");
    expect(captured.options.servername).toBe("");
    expect(mocks.lookup).not.toHaveBeenCalled();
    const cert = {
      subjectaltname: "IP Address:2606:4700:4700::1111",
      subject: { CN: "2606:4700:4700::1111" },
    } as unknown as DetailedPeerCertificate;
    expect(captured.options.checkServerIdentity?.("", cert)).toBeUndefined();
    respond(0, 202, "");
    await expect(promise).resolves.toEqual({ accepted: true, status: 202 });
  });
});

describe("timeout", () => {
  it("bounds a pending DNS lookup", async () => {
    vi.useFakeTimers();
    mocks.lookup.mockImplementation(() => {});
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    const assertion = expect(promise).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("does not create a request after DNS resolves past the deadline", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    mocks.lookup.mockImplementation(
      (
        _hostname: string,
        _options: unknown,
        callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
      ) => {
        release = () => callback(null, [{ address: "8.8.8.8", family: 4 }]);
      },
    );
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    const assertion = expect(promise).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    release?.();
    await Promise.resolve();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("bounds a pending response", async () => {
    vi.useFakeTimers();
    const webhook = createDotWebhook();
    const promise = webhook.send("https://example.com/hook", SECRET, SUBSCRIPTION, EVENT);
    const captured = await awaitRequest();
    const assertion = expect(promise).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(captured.options.signal?.aborted).toBe(true);
  });
});

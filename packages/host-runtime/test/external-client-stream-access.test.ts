import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it } from "vitest";

import type { ClientEventLog } from "../src/external-client-events.js";
import { externalClientEventStream } from "../src/external-client-routes.js";
import type { ExternalClientCall } from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("filters replay and live events using current workspace access while advancing the cursor", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "client-stream-fixture-"));
  const allowed = await mkdtemp(path.join(os.tmpdir(), "client-stream-allowed-"));
  const other = await mkdtemp(path.join(os.tmpdir(), "client-stream-other-"));
  cleanup.push(directory, allowed, other);
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  const created = await clients.create("fixture-client", {
    access: "selected-workspaces",
    workspaces: [allowed],
  });
  const request = Object.assign(new EventEmitter(), {
    method: "GET",
    headers: { authorization: `Bearer ${created.token}` },
  });
  let output = "";
  let ended = false;
  const response = {
    writeHead() {},
    write(text: string) {
      output += text;
    },
    end() {
      ended = true;
    },
  };
  const event = (id: number, threadId: string) => ({ id, type: "watch", threadId });
  const afterValues: number[] = [];
  let waitCount = 0;
  const events = {
    async read(_client: string, after: number) {
      afterValues.push(after);
      if (after === 0)
        return { events: [event(1, "in"), event(2, "out"), event(3, "unknown")], cursor: 3 };
      return { events: [event(4, "in"), event(5, "out")], cursor: 5 };
    },
    async waitForEvent() {
      if (++waitCount === 1) await clients.update("fixture-client", { workspaces: [other] });
      else request.emit("close");
    },
  } as unknown as ClientEventLog;
  const workspaceOf = async (id: string) =>
    id === "in" ? allowed : id === "out" ? other : undefined;
  const stream = externalClientEventStream(events, clients, workspaceOf);
  await stream(
    { client: "fixture-client", request, response } as unknown as ExternalClientCall,
    new URL("http://fixture/v1/events"),
  );
  expect(output).toContain('"threadId":"in"');
  expect(output).toContain('"id":5');
  expect(output).not.toContain('"id":2');
  expect(output).not.toContain('"id":3');
  expect(output).not.toContain('"id":4');
  expect(output).toContain("id: 3\n\n");
  expect(afterValues).toEqual([0, 3]);
  expect(ended).toBe(true);
});

it("stops an established stream when the client is revoked and recreated during workspace resolution", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "client-stream-revoked-"));
  const allowed = await mkdtemp(path.join(os.tmpdir(), "client-stream-allowed-"));
  cleanup.push(directory, allowed);
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  const created = await clients.create("fixture-client", {
    access: "selected-workspaces",
    workspaces: [allowed],
  });
  const request = Object.assign(new EventEmitter(), {
    method: "GET",
    headers: { authorization: `Bearer ${created.token}` },
  });
  let output = "";
  let ended = false;
  const response = {
    writeHead() {},
    write(text: string) {
      output += text;
    },
    end() {
      ended = true;
    },
  };
  const events = {
    async read() {
      return { events: [{ id: 1, type: "watch", threadId: "in" }], cursor: 1 };
    },
    async waitForEvent() {
      throw new Error("revoked stream must stop");
    },
  } as unknown as ClientEventLog;
  const stream = externalClientEventStream(events, clients, async () => {
    await clients.remove("fixture-client");
    await clients.create("fixture-client", {
      access: "selected-workspaces",
      workspaces: [allowed],
    });
    return allowed;
  });
  await stream(
    { client: "fixture-client", request, response } as unknown as ExternalClientCall,
    new URL("http://fixture/v1/events"),
  );
  expect(output).not.toContain('"threadId":"in"');
  expect(ended).toBe(true);
});

it("preserves event delivery for an all-threads client when workspace is unknown", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "client-stream-open-"));
  cleanup.push(directory);
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  const created = await clients.create("fixture-client", { access: "all-threads" });
  const request = Object.assign(new EventEmitter(), {
    method: "GET",
    headers: { authorization: `Bearer ${created.token}` },
  });
  let output = "";
  const response = {
    writeHead() {},
    write(text: string) {
      output += text;
    },
    end() {},
  };
  const events = {
    async read() {
      return { events: [{ id: 1, type: "watch", threadId: "unknown" }], cursor: 1 };
    },
    async waitForEvent() {
      request.emit("close");
    },
  } as unknown as ClientEventLog;
  const stream = externalClientEventStream(events, clients, async () => undefined);
  await stream(
    { client: "fixture-client", request, response } as unknown as ExternalClientCall,
    new URL("http://fixture/v1/events"),
  );
  expect(output).toContain('"threadId":"unknown"');
});

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it } from "vitest";
import { ExternalClientRegistry } from "../src/external-clients.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("serializes independent registry instances and rejects a stale conditional scope update", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "client-registry-fixture-"));
  cleanup.push(directory);
  const file = path.join(directory, "clients.json");
  const a = new ExternalClientRegistry(file);
  const b = new ExternalClientRegistry(file);
  const workspace = path.join(directory, "workspace");
  const otherWorkspace = path.join(directory, "other-workspace");
  await mkdir(workspace);
  await mkdir(otherWorkspace);
  const created = await a.create("muse", {
    oauthClientId: "fixture-oauth",
    dispatchGrant: "full-dispatch",
  });
  await Promise.all(
    Array.from({ length: 8 }, (_, index) => (index % 2 ? a : b).create(`fixture-${index}`)),
  );
  expect((await a.listRecords()).map((record) => record.name).sort()).toEqual([
    "fixture-0",
    "fixture-1",
    "fixture-2",
    "fixture-3",
    "fixture-4",
    "fixture-5",
    "fixture-6",
    "fixture-7",
    "muse",
  ]);
  const snapshot = await a.snapshot("muse");
  const results = await Promise.allSettled([
    a.update("muse", { access: "selected-workspaces", workspaces: [workspace] }, snapshot.revision),
    b.update(
      "muse",
      { access: "selected-workspaces", workspaces: [otherWorkspace] },
      snapshot.revision,
    ),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect(await b.authenticate(created.token)).toEqual({ name: "muse", scope: "dispatch" });
  expect(await b.record("muse")).toMatchObject({
    oauthClientId: "fixture-oauth",
    dispatchGrant: "full-dispatch",
  });
  await Promise.all([a.remove("fixture-0"), b.remove("fixture-1")]);
  expect((await a.listRecords()).map((record) => record.name)).not.toContain("fixture-0");
  expect((await a.listRecords()).map((record) => record.name)).not.toContain("fixture-1");
});

it("serializes cooperating writers in separate processes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "client-registry-process-fixture-"));
  cleanup.push(directory);
  const file = path.join(directory, "clients.json");
  const program = `
    import { ExternalClientRegistry } from "./packages/host-runtime/src/external-clients.ts";
    const registry = new ExternalClientRegistry(process.argv[1]);
    await Promise.all(Array.from({length: 4}, (_, i) => registry.create(process.argv[2] + "-" + i)));
  `;
  const run = (prefix: string) =>
    new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", program, file, prefix],
        {
          cwd: process.cwd(),
          stdio: "ignore",
        },
      );
      child.once("error", reject);
      child.once("exit", resolve);
    });
  expect(await Promise.all([run("alpha"), run("bravo")])).toEqual([0, 0]);
  const names = (await new ExternalClientRegistry(file).listRecords())
    .map(({ name }) => name)
    .sort();
  expect(names).toEqual([
    "alpha-0",
    "alpha-1",
    "alpha-2",
    "alpha-3",
    "bravo-0",
    "bravo-1",
    "bravo-2",
    "bravo-3",
  ]);
});

it("fails closed when a previous writer's lock remains", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "client-registry-lock-fixture-"));
  cleanup.push(directory);
  const file = path.join(directory, "clients.json");
  await mkdir(`${file}.lock`);
  const registry = new ExternalClientRegistry(file);
  await expect(registry.create("fixture")).rejects.toThrow("registry is locked");
  expect(await registry.listRecords()).toEqual([]);
  // A potentially live writer's lock is not removed automatically.
  await expect(mkdir(`${file}.lock`)).rejects.toMatchObject({ code: "EEXIST" });
}, 6_000);

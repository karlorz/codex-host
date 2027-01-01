import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it } from "vitest";
import { HarnessEnablementStore, isHarnessPersistedEnabled } from "../src/index.js";

it("serializes single-file writes across store instances and preserves v1 fields", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "harness-enablement-"));
  const file = path.join(data, "harness-enablement.json");
  const environment = { CODEXHOST_DATA_DIR: data };
  const store = new HarnessEnablementStore(environment);
  try {
    expect(await store.read()).toEqual({ version: 1, disabledIds: [], enabledIds: [] });
    await writeFile(file, JSON.stringify({ version: 1, disabledIds: [], future: ["kept"] }));
    await Promise.all([
      store.set("sample-agent", false),
      new HarnessEnablementStore(environment).set("other-agent", false),
    ]);
    expect((await store.read()).disabledIds).toEqual(["other-agent", "sample-agent"]);
    await store.set("sample-agent", true);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      disabledIds: ["other-agent"],
      enabledIds: [],
      future: ["kept"],
    });
    const unsupported = '{"version":2,"disabledIds":[]}';
    await writeFile(file, unsupported);
    await expect(store.set("other-agent", true)).rejects.toThrow("unsupported version");
    expect(await readFile(file, "utf8")).toBe(unsupported);
    expect(await readdir(data)).toEqual(["harness-enablement.json"]);
  } finally {
    await unlink(file);
    await rmdir(data);
  }
});

it("keeps cloud grok-bot/muse/muse-app off until an explicit persisted enablement", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "harness-enablement-optin-"));
  const file = path.join(data, "harness-enablement.json");
  const store = new HarnessEnablementStore({ CODEXHOST_DATA_DIR: data });
  try {
    const missing = await store.read();
    expect(isHarnessPersistedEnabled(missing, "grok")).toBe(true);
    expect(isHarnessPersistedEnabled(missing, "grok-bot")).toBe(false);
    expect(isHarnessPersistedEnabled(missing, "muse")).toBe(false);
    expect(isHarnessPersistedEnabled(missing, "muse-app")).toBe(false);
    expect(isHarnessPersistedEnabled({ version: 1, disabledIds: [] }, "grok-bot")).toBe(false);
    await store.set("grok-bot", true);
    const enabled = JSON.parse(await readFile(file, "utf8"));
    expect(enabled.enabledIds).toEqual(["grok-bot"]);
    expect(isHarnessPersistedEnabled(enabled, "grok-bot")).toBe(true);
    expect(isHarnessPersistedEnabled(enabled, "muse-app")).toBe(false);
    await store.set("grok-bot", false);
    const disabled = await store.read();
    expect(disabled.disabledIds).toEqual(["grok-bot"]);
    expect(disabled.enabledIds).toEqual([]);
    expect(isHarnessPersistedEnabled(disabled, "grok-bot")).toBe(false);
  } finally {
    await unlink(file);
    await rmdir(data);
  }
});

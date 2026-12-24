import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  hostTurnIdSchema,
  hostInteractionIdSchema,
  harnessPermissionModeIdSchema,
  harnessInspectionSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { CursorAdapter, CursorSession } from "../src/adapter.js";
import { CursorTransport, type CursorCallbacks } from "../src/transport.js";
import {
  cursorModelRef,
  cursorCatalog,
  cursorModes,
  cursorNativeModel,
  cursorHostPermissionModes,
  cursorCurrentPermissionModeId,
  cursorUsesNativeSessionModes,
  CURSOR_MODES,
  HOST_RUN_EVERYTHING_MODE_ID,
} from "../src/models.js";
import { CursorInteractions } from "../src/interactions.js";
import { cursorSnapshot } from "../src/projection.js";
import * as forkSupport from "../src/fork-support.js";

const native = vi.hoisted(() => ({
  turns: [] as Array<{ id: string; text: string; notification?: true; rewindRoot?: string }>,
  storeExists: true,
  unrestricted: false,
  acpOnly: new Map<
    string,
    Array<{ id: string; text: string; assistantText?: string; itemId?: string }>
  >(),
}));
vi.mock("../src/native-history.js", () => ({
  readCursorNativeTurns: () => structuredClone(native.turns),
  readCursorNativeHistory: () => ({
    revision: JSON.stringify(native.turns),
    turns: structuredClone(native.turns),
  }),
  cursorNativeStoreExists: () => native.storeExists,
  cursorCliApprovalModeIsUnrestricted: () => native.unrestricted,
  readCursorAcpOnlyTurns: (sessionId: string) =>
    structuredClone(native.acpOnly.get(sessionId) ?? []),
  writeCursorAcpOnlyTurns: (
    sessionId: string,
    _environment: NodeJS.ProcessEnv,
    turns: Array<{ id: string; text: string; assistantText?: string; itemId?: string }>,
  ) => {
    native.acpOnly.set(sessionId, structuredClone(turns));
  },
}));
const info = {
  sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  configOptions: [
    {
      id: "model",
      name: "Model",
      type: "select" as const,
      currentValue: "model[effort=high]",
      options: [{ value: "model[effort=high]", name: "Model" }],
    },
  ],
};
const grokInfo = {
  ...info,
  modes: {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
  },
};
const turnId = hostTurnIdSchema.parse("turn-one");
const start = {
  type: "turn.start" as const,
  turnId,
  input: [{ type: "text" as const, text: "hello" }],
};
const secondNativeId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const reopenedChildId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
function mockSequentialAcpOpens(...sessionIds: string[]) {
  let next = 0;
  return vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
    this: CursorTransport,
  ) {
    const sessionId = sessionIds[next++];
    if (!sessionId) throw new Error("unexpected ACP open");
    this.sessionId = sessionId;
    return { ...structuredClone(info), sessionId };
  });
}
function spyOwnClose(transport: CursorTransport) {
  const spy = vi.fn(async () => undefined);
  transport.close = spy;
  return spy;
}

class FakeTransport extends CursorTransport {
  override sessionId = info.sessionId;
  action: (
    text: string,
    callbacks: CursorCallbacks,
  ) => Promise<{ stopReason: "end_turn" | "cancelled" }> = async (text, callbacks) => {
    callbacks.update({
      sessionId: this.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
    });
    native.turns.push({ id: randomUUID(), text });
    return { stopReason: "end_turn" };
  };
  override async prompt(text: string, callbacks: CursorCallbacks) {
    return this.action(text, callbacks);
  }
  override async close() {}
  override async cancel() {}
  override async configure(configId: string, value: string) {
    return {
      configOptions: [
        {
          id: configId,
          name: configId,
          type: "select" as const,
          currentValue: value,
          options: [{ value, name: value }],
        },
      ],
    };
  }
  override async setMode(modeId: string) {
    void modeId;
    return {};
  }
}
function session(
  executionPolicy?: "unattended-full-access",
  options?: { hostRunEverything?: boolean },
) {
  const transport = new FakeTransport({
    cwd: process.cwd(),
    environment: {},
    ...(executionPolicy ? { executionPolicy } : {}),
    ...(options?.hostRunEverything ? { hostRunEverything: true } : {}),
  });
  const session = new CursorSession(transport, info, () => {});
  const output: HarnessOutput[] = [];
  const done = (async () => {
    for await (const item of session.outputs) output.push(item);
  })();
  return { transport, session, output, done };
}
afterEach(() => {
  vi.restoreAllMocks();
  native.turns = [];
  native.storeExists = true;
  native.unrestricted = false;
  native.acpOnly.clear();
});

describe("Cursor native configuration", () => {
  it("forwards model variants while a Turn is active", async () => {
    const f = session();
    const currentModel = f.session.info.configOptions?.find((option) => option.id === "model");
    if (!currentModel) throw new Error("Missing model");
    currentModel.currentValue = "model[effort=low]";
    const gate = Promise.withResolvers<{ stopReason: "end_turn" }>();
    f.transport.action = () => gate.promise;
    const configure = vi.spyOn(f.transport, "configure");
    try {
      await f.session.execute(start);
      const model = cursorModelRef("model[effort=high]");
      expect(await f.session.execute({ type: "model.select", model })).toMatchObject({ ok: true });
      expect(configure).toHaveBeenCalledWith("model", "model[effort=high]");
      expect(
        await f.session.execute({ ...start, turnId: hostTurnIdSchema.parse("duplicate") }),
      ).toMatchObject({ error: { code: "sessionBusy" } });
    } finally {
      gate.resolve({ stopReason: "end_turn" });
      await f.session.close();
      await f.done;
    }
  });
  it("retains inspection without expiry and only refreshes explicitly, merging pending requests", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0),
      gate = Promise.withResolvers<typeof info>();
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(() => gate.promise);
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const first = adapter.inspect();
      const concurrentRefresh = adapter.inspect({ refresh: true });
      expect(open).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(400_000);
      gate.resolve(info);
      await Promise.all([first, concurrentRefresh]);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(699_999);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(7 * 24 * 60 * 60_000);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(1);
      await adapter.inspect({ cwd: "/project", refresh: true });
      expect(open).toHaveBeenCalledTimes(2);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      await adapter.close();
    }
  });
  it.each([
    {
      label: "ready inspection when probe close fails",
      openResult: async () => info,
      expected: { status: "ready" },
    },
    {
      label: "unavailable inspection when both open and close fail",
      openResult: async () => {
        throw new Error("Authentication required");
      },
      expected: { status: "unavailable", error: { code: "authenticationRequired" } },
    },
  ])("preserves $label without emitting unhandledRejection", async ({ openResult, expected }) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(openResult);
    vi.spyOn(CursorTransport.prototype, "close").mockRejectedValue(
      new Error("taskkill failed (code=128, killed=false)"),
    );
    const adapter = new CursorAdapter();
    try {
      await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject(expected);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      await adapter.close();
    }
  });
  it.each([false, true])(
    "does not mutate a previously returned snapshot after mode changes (history=%s)",
    async (history) => {
      const f = session();
      vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
        this: CursorTransport,
      ) {
        vi.spyOn(this, "replay", "get").mockReturnValue(
          native.turns.map((turn) => ({
            sessionId: info.sessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: turn.text },
            },
          })),
        );
        return info;
      });
      try {
        if (history) {
          await f.session.execute(start);
          await vi.waitFor(() =>
            expect(
              f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed"),
            ).toBe(true),
          );
        }
        const snapshot = await f.session.readSnapshot();
        if (!snapshot.ok) throw Error(snapshot.error.message);
        await f.session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        });
        expect(snapshot.value.state?.effectivePermissionModeId).toBe("agent");
      } finally {
        await f.session.close();
        await f.done;
      }
    },
  );
  it.each(["model[effort=high]", "系列/模型.v1~高[effort=high]"])(
    "preserves the complete parameterized native model verbatim in Host refs: %s",
    (value) => {
      const selected = structuredClone(info);
      const model = selected.configOptions?.find((option) => option.id === "model");
      if (model?.type !== "select") throw new Error("Expected a Cursor Model selector");
      model.currentValue = value;
      model.options = [{ value, name: "Model" }];
      const catalog = cursorCatalog(selected);
      expect(catalog.defaultModel).toEqual({ id: value });
      expect(catalog.models[0]?.ref).toEqual({ id: value });
      expect(cursorNativeModel(selected, catalog.defaultModel!.id)).toBe(value);
      expect(() => cursorNativeModel(selected, "unknown")).toThrow();
      expect(catalog.thinkingOptions).toEqual([]);
    },
  );
  it("reuses a live session catalog instead of opening a second ACP inspect", async () => {
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = info.sessionId;
      return info;
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const opened = await adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      expect(opened.ok).toBe(true);
      expect(open).toHaveBeenCalledTimes(1);
      expect(await adapter.inspect({ cwd: "/tmp/host-process-cwd" })).toMatchObject({
        status: "ready",
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(await adapter.inspect({ cwd: "/tmp/host-process-cwd", refresh: true })).toMatchObject({
        status: "ready",
      });
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });
  it("does not start a second ACP inspect while a session is opening", async () => {
    native.storeExists = false;
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstOpen = true;
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      if (firstOpen) {
        firstOpen = false;
        await blocked;
      }
      this.sessionId = info.sessionId;
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const created = adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
      const second = await adapter.open({ kind: "create", cwd: "/tmp/cursor-second-session" });
      expect(second).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
      const inspected = await adapter.inspect({ cwd: "/tmp/host-process-cwd" });
      expect(open).toHaveBeenCalledTimes(1);
      expect(inspected).toMatchObject({
        status: "unavailable",
        error: { retryable: true },
      });
      release();
      expect((await created).ok).toBe(true);
      expect(await adapter.inspect({ cwd: "/tmp/host-process-cwd" })).toMatchObject({
        status: "ready",
      });
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });
  it("releases stdio after a failed ACP open so the next create can run", async () => {
    native.storeExists = false;
    const open = vi
      .spyOn(CursorTransport.prototype, "open")
      .mockRejectedValueOnce(new Error("ACP child failed"));
    open.mockImplementation(async function (this: CursorTransport) {
      this.sessionId = info.sessionId;
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const first = await adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      expect(first).toMatchObject({ ok: false });
      const second = await adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      expect(second.ok).toBe(true);
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      await adapter.close();
    }
  });
  it("starts a second create in its own child while the first ACP session is idle", async () => {
    native.storeExists = false;
    const open = mockSequentialAcpOpens(info.sessionId, secondNativeId, reopenedChildId);
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    let firstClose: ReturnType<typeof spyOwnClose> | undefined;
    let secondClose: ReturnType<typeof spyOwnClose> | undefined;
    let reopenedClose: ReturnType<typeof spyOwnClose> | undefined;
    try {
      const first = await adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.error.message);
      if (!(first.value instanceof CursorSession)) throw new Error("Unexpected Session");
      const second = await adapter.open({ kind: "create", cwd: "/tmp/cursor-second-session" });
      expect(second.ok).toBe(true);
      if (!second.ok) throw new Error(second.error.message);
      if (!(second.value instanceof CursorSession)) throw new Error("Unexpected Session");
      expect(open).toHaveBeenCalledTimes(2);
      expect(second.value).not.toBe(first.value);
      const firstRef = first.value.initialState.nativeRef;
      const secondRef = second.value.initialState.nativeRef;
      if (!firstRef || !secondRef) throw new Error("Missing Native Session Ref");
      expect(firstRef.nativeSessionId).toBe(info.sessionId);
      expect(secondRef.nativeSessionId).toBe(secondNativeId);
      firstClose = spyOwnClose(first.value.transport);
      secondClose = spyOwnClose(second.value.transport);
      const resumeFirst = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-live-session",
        nativeRef: firstRef,
      });
      expect(resumeFirst.ok).toBe(true);
      if (resumeFirst.ok) expect(resumeFirst.value).toBe(first.value);
      const resumeSecond = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-second-session",
        nativeRef: secondRef,
      });
      expect(resumeSecond.ok).toBe(true);
      if (resumeSecond.ok) expect(resumeSecond.value).toBe(second.value);
      expect(open).toHaveBeenCalledTimes(2);
      expect(firstClose).not.toHaveBeenCalled();
      expect(secondClose).not.toHaveBeenCalled();
      await first.value.close();
      expect(firstClose).toHaveBeenCalledTimes(1);
      expect(secondClose).not.toHaveBeenCalled();
      const resumeSecondAfterClose = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-second-session",
        nativeRef: secondRef,
      });
      expect(resumeSecondAfterClose.ok).toBe(true);
      if (resumeSecondAfterClose.ok) expect(resumeSecondAfterClose.value).toBe(second.value);
      expect(secondClose).not.toHaveBeenCalled();
      const reopened = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-live-session",
        nativeRef: firstRef,
      });
      expect(reopened.ok).toBe(true);
      if (!reopened.ok) throw new Error(reopened.error.message);
      if (!(reopened.value instanceof CursorSession)) throw new Error("Unexpected Session");
      expect(reopened.value).not.toBe(first.value);
      expect(reopened.value.initialState.nativeRef?.nativeSessionId).toBe(info.sessionId);
      expect(reopened.value.transport).not.toBe(first.value.transport);
      expect(reopened.value.transport.sessionId).toBe(reopenedChildId);
      expect(open).toHaveBeenCalledTimes(3);
      expect(open.mock.calls[2]?.[0]).toBeUndefined();
      reopenedClose = spyOwnClose(reopened.value.transport);
      expect(await second.value.readSnapshot()).toMatchObject({ ok: true });
    } finally {
      await adapter.close();
    }
    expect(firstClose).toHaveBeenCalledTimes(1);
    expect(secondClose).toHaveBeenCalledTimes(1);
    expect(reopenedClose).toHaveBeenCalledTimes(1);
  });
  it("starts a second ACP create while a Grok stdio turn is running", async () => {
    native.storeExists = false;
    const gate = Promise.withResolvers<{ stopReason: "end_turn" }>();
    mockSequentialAcpOpens(info.sessionId, secondNativeId);
    vi.spyOn(CursorTransport.prototype, "prompt").mockImplementation(() => gate.promise);
    const close = vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const first = await adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.error.message);
      if (!(first.value instanceof CursorSession)) throw new Error("Unexpected Session");
      expect(await first.value.execute(start)).toMatchObject({ ok: true });
      const second = await adapter.open({ kind: "create", cwd: "/tmp/cursor-second-session" });
      expect(second.ok).toBe(true);
      if (!second.ok) throw new Error(second.error.message);
      if (!(second.value instanceof CursorSession)) throw new Error("Unexpected Session");
      const firstRef = first.value.initialState.nativeRef;
      const secondRef = second.value.initialState.nativeRef;
      if (!firstRef || !secondRef) throw new Error("Missing Native Session Ref");
      expect(firstRef.nativeSessionId).toBe(info.sessionId);
      expect(secondRef.nativeSessionId).toBe(secondNativeId);
      const resumeFirst = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-live-session",
        nativeRef: firstRef,
      });
      const resumeSecond = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-second-session",
        nativeRef: secondRef,
      });
      const firstClose = spyOwnClose(first.value.transport);
      const secondClose = spyOwnClose(second.value.transport);
      expect(resumeFirst.ok).toBe(true);
      if (resumeFirst.ok) expect(resumeFirst.value).toBe(first.value);
      expect(resumeSecond.ok).toBe(true);
      if (resumeSecond.ok) expect(resumeSecond.value).toBe(second.value);
      // The running Turn keeps its child; the new Thread gets a separate one.
      expect(close).not.toHaveBeenCalled();
      expect(firstClose).not.toHaveBeenCalled();
      expect(secondClose).not.toHaveBeenCalled();
      expect(first.value.turnRunningForFork()).toBe(true);
      expect(second.value.turnRunningForFork()).toBe(false);
    } finally {
      gate.resolve({ stopReason: "end_turn" });
      await adapter.close();
    }
  });
  it("reuses the live ACP-only session instead of opening a second stdio child", async () => {
    native.storeExists = false;
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = info.sessionId;
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const first = await adapter.open({ kind: "create", cwd: "/tmp/cursor-live-session" });
      expect(first.ok).toBe(true);
      const resumed = await adapter.open({
        kind: "resume",
        cwd: "/tmp/cursor-live-session",
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: info.sessionId,
          formatVersion: 1,
        }),
      });
      expect(resumed.ok).toBe(true);
      if (first.ok && resumed.ok) expect(resumed.value).toBe(first.value);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });
  it.each([
    ["foo~fast", "cursor-native:foo%7Efast"],
    ["foo~ultrafast", "cursor-native:foo%7Eultrafast"],
    ["cursor.YWxwaGE", "cursor-native:cursor.YWxwaGE"],
    ["cursor-native:foo", "cursor-native:cursor-native%3Afoo"],
    ["模型~fast", "cursor-native:%E6%A8%A1%E5%9E%8B%7Efast"],
  ])("escapes reserved Cursor native model %s reversibly as %s", (nativeValue, expectedRefId) => {
    const selected = structuredClone(info);
    const model = selected.configOptions?.find((option) => option.id === "model");
    if (model?.type !== "select") throw new Error("Expected a Cursor Model selector");
    model.currentValue = nativeValue;
    model.options = [{ value: nativeValue, name: "Reserved" }];
    const catalog = cursorCatalog(selected);
    expect(catalog.defaultModel).toEqual({ id: expectedRefId });
    expect(cursorModelRef(nativeValue)).toEqual({ id: expectedRefId });
    expect(cursorNativeModel(selected, expectedRefId)).toBe(nativeValue);
  });
  it("caches failed inspection without expiry and retries only on explicit refresh", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const open = vi
      .spyOn(CursorTransport.prototype, "open")
      .mockRejectedValue(new Error("not logged in"));
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    const first = await adapter.inspect();
    expect(harnessInspectionSchema.safeParse(first).success).toBe(true);
    clock.mockReturnValue(7 * 24 * 60 * 60_000);
    expect(await adapter.inspect()).toEqual(first);
    expect(open).toHaveBeenCalledTimes(1);
    await adapter.inspect({ refresh: true });
    expect(open).toHaveBeenCalledTimes(2);
    await adapter.close();
  });
  it("falls back to Cursor CLI modes when ACP does not advertise session modes", () => {
    expect(cursorModes(info)).toBe(CURSOR_MODES);
    expect(cursorUsesNativeSessionModes(info)).toBe(false);
    expect(cursorModes(info).defaultModeId).toBe("agent");
    expect(cursorModes(info).modes.map((mode) => mode.id)).toEqual(["agent", "plan", "ask"]);
    expect(cursorHostPermissionModes(info).modes.map((mode) => mode.id)).toEqual([
      "agent",
      "plan",
      "ask",
      "always-approve",
    ]);
    expect(
      cursorModes({
        ...info,
        modes: { currentModeId: "default", availableModes: [] },
      }).defaultModeId,
    ).toBe("default");
    expect(cursorUsesNativeSessionModes(grokInfo)).toBe(true);
    expect(cursorHostPermissionModes(grokInfo, { unrestricted: true }).defaultModeId).toBe(
      "always-approve",
    );
    expect(
      cursorHostPermissionModes(grokInfo, {
        unrestricted: true,
        effectiveHostModeId: harnessPermissionModeIdSchema.parse("plan"),
      }).defaultModeId,
    ).toBe("plan");
    expect(
      cursorHostPermissionModes(
        { ...grokInfo, modes: { ...grokInfo.modes, currentModeId: "plan" } },
        { unrestricted: true, effectiveHostModeId: HOST_RUN_EVERYTHING_MODE_ID },
      ).defaultModeId,
    ).toBe("plan");
  });
  it("inspect advertises native ACP default when the session reports it", async () => {
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = grokInfo.sessionId;
      return structuredClone(grokInfo);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      expect(await adapter.inspect({ cwd: "/tmp/cursor-grok-modes", refresh: true })).toMatchObject(
        {
          status: "ready",
          permissionModes: {
            defaultModeId: "default",
            modes: [{ id: "default" }, { id: "plan" }, { id: "always-approve", dangerous: true }],
          },
        },
      );
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });
  it("live inspect reuses native ACP default instead of Cursor agent/ask", async () => {
    native.storeExists = false;
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = grokInfo.sessionId;
      return structuredClone(grokInfo);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const created = await adapter.open({ kind: "create", cwd: "/tmp/cursor-grok-live" });
      expect(created.ok).toBe(true);
      const inspected = await adapter.inspect({ cwd: "/tmp/host-process-cwd" });
      expect(inspected).toMatchObject({
        status: "ready",
        permissionModes: { defaultModeId: "default" },
      });
      if (inspected.status === "ready")
        expect(inspected.permissionModes?.modes.map((mode) => mode.id)).toEqual([
          "default",
          "plan",
          "always-approve",
        ]);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });
  it("treats current native ACP default as a no-op and uses session/set_mode for plan", async () => {
    const transport = new FakeTransport({ cwd: process.cwd(), environment: {} });
    const session = new CursorSession(transport, grokInfo, () => {});
    const done = (async () => {
      for await (const item of session.outputs) void item;
    })();
    const configure = vi.spyOn(transport, "configure");
    const setMode = vi.spyOn(transport, "setMode");
    try {
      expect(session.initialState.effectivePermissionModeId).toBe("default");
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("default"),
        }),
      ).toMatchObject({ ok: true });
      expect(configure).not.toHaveBeenCalled();
      expect(setMode).not.toHaveBeenCalled();
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        }),
      ).toMatchObject({ ok: true });
      expect(setMode).toHaveBeenCalledWith("plan");
      expect(configure).not.toHaveBeenCalled();
      expect(session.initialState.effectivePermissionModeId).toBe("plan");
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("agent"),
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    } finally {
      await session.close();
      await done;
    }
  });
  it("selects Host Run everything without setMode and emits Host state", async () => {
    const transport = new FakeTransport({ cwd: process.cwd(), environment: {} });
    const session = new CursorSession(transport, structuredClone(grokInfo), () => {});
    const output: HarnessOutput[] = [];
    const done = (async () => {
      for await (const item of session.outputs) output.push(item);
    })();
    const setMode = vi.spyOn(transport, "setMode");
    const configure = vi.spyOn(transport, "configure");
    try {
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
        }),
      ).toMatchObject({ ok: true });
      expect(setMode).not.toHaveBeenCalled();
      expect(configure).not.toHaveBeenCalled();
      expect(session.initialState.effectivePermissionModeId).toBe("always-approve");
      expect(output).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "session.state.changed",
            state: expect.objectContaining({ effectivePermissionModeId: "always-approve" }),
          }),
        }),
      );
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("default"),
        }),
      ).toMatchObject({ ok: true });
      expect(setMode).not.toHaveBeenCalled();
      expect(session.initialState.effectivePermissionModeId).toBe("default");
    } finally {
      await session.close();
      await done;
    }
  });
  it("moves native plan to default before Host Run everything", async () => {
    const transport = new FakeTransport({ cwd: process.cwd(), environment: {} });
    const session = new CursorSession(
      transport,
      {
        ...structuredClone(grokInfo),
        modes: { ...grokInfo.modes, currentModeId: "plan" },
      },
      () => {},
    );
    const done = (async () => {
      for await (const item of session.outputs) void item;
    })();
    const setMode = vi.spyOn(transport, "setMode");
    try {
      expect(session.initialState.effectivePermissionModeId).toBe("plan");
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
        }),
      ).toMatchObject({ ok: true });
      expect(setMode).toHaveBeenCalledWith("default");
      expect(session.initialState.effectivePermissionModeId).toBe("always-approve");
      expect(cursorCurrentPermissionModeId(session.info)).toBe("default");
    } finally {
      await session.close();
      await done;
    }
  });
  it("keeps the previous Host selection when leaving plan for Run everything fails", async () => {
    const transport = new FakeTransport({ cwd: process.cwd(), environment: {} });
    const session = new CursorSession(
      transport,
      {
        ...structuredClone(grokInfo),
        modes: { ...grokInfo.modes, currentModeId: "plan" },
      },
      () => {},
    );
    const done = (async () => {
      for await (const item of session.outputs) void item;
    })();
    vi.spyOn(transport, "setMode").mockRejectedValue(new Error("ACP set_mode failed"));
    try {
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
        }),
      ).toMatchObject({ ok: false });
      expect(session.initialState.effectivePermissionModeId).toBe("plan");
    } finally {
      await session.close();
      await done;
    }
  });
  it("preserves Host Run everything across model selection", async () => {
    const transport = new FakeTransport({ cwd: process.cwd(), environment: {} });
    const session = new CursorSession(transport, structuredClone(info), () => {});
    const done = (async () => {
      for await (const item of session.outputs) void item;
    })();
    const currentModel = session.info.configOptions?.find((option) => option.id === "model");
    if (!currentModel) throw new Error("Missing model");
    currentModel.currentValue = "model[effort=low]";
    try {
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await session.execute({
          type: "model.select",
          model: cursorModelRef("model[effort=high]"),
        }),
      ).toMatchObject({ ok: true });
      expect(session.initialState.effectivePermissionModeId).toBe("always-approve");
    } finally {
      await session.close();
      await done;
    }
  });
  it("does not claim unconfirmed mode selection", async () => {
    const f = session();
    vi.spyOn(f.transport, "configure").mockResolvedValue({ configOptions: [] });
    expect(
      (
        await f.session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        })
      ).ok,
    ).toBe(false);
    expect(f.session.initialState.effectivePermissionModeId).toBe("agent");
    await f.session.close();
    await f.done;
  });
});

describe("Cursor turn lifecycle", () => {
  it("faults and closes a dead ACP session instead of accepting further turns", async () => {
    const f = session();
    f.transport.action = async () => {
      throw new Error("Cursor ACP process exited (1)");
    };
    const close = vi.spyOn(f.transport, "close");
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(
      (await f.session.execute({ ...start, turnId: hostTurnIdSchema.parse("after-exit") })).ok,
    ).toBe(false);
    expect(f.output.some((x) => x.kind === "event" && x.event.type === "session.faulted")).toBe(
      true,
    );
    expect(close).toHaveBeenCalled();
    await f.session.close();
    await f.done;
  });
  it("emits a single terminal with durable native identity and refuses duplicate submission", async () => {
    const f = session();
    expect((await f.session.execute(start)).ok).toBe(true);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect((await f.session.execute(start)).ok).toBe(false);
    await f.session.close();
    await f.done;
    const terminal = f.output.filter(
      (x) => x.kind === "event" && x.event.type === "turn.completed",
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      event: {
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeTurnKey: native.turns[0]?.id },
      },
    });
  });
  it.each([0, 2])("fails a nominal success when native history added %i turns", async (count) => {
    const f = session();
    f.transport.action = async (text) => {
      for (let index = 0; index < count; index++) native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: expect.objectContaining({ status: "failed" }),
        }),
      }),
    );
  });
  it.each([true, false])(
    "keeps prompt identity with notifications (rewind anchor=%s)",
    async (hasRewindRoot) => {
      vi.spyOn(forkSupport, "cursorForkAvailable").mockReturnValue(true);
      const f = session();
      const notification = (id: string) =>
        native.turns.push({
          id: randomUUID(),
          text: `<system_notification>\n<task>\ntask_id: ${id}\n</task>\n</system_notification>`,
          notification: true,
          ...(hasRewindRoot ? { rewindRoot: "a".repeat(64) } : {}),
        });
      notification("before");
      f.transport.action = async (text, callbacks) => {
        callbacks.update({
          sessionId: info.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        });
        native.turns.push({ id: randomUUID(), text });
        notification("one");
        notification("two");
        return { stopReason: "end_turn" };
      };
      await f.session.execute(start);
      await vi.waitFor(() =>
        expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
          true,
        ),
      );
      await f.session.close();
      await f.done;
      const terminal = f.output.filter(
        (x) => x.kind === "event" && x.event.type === "turn.completed",
      );
      expect(terminal[0]).toMatchObject({
        event: {
          outcome: { status: "succeeded" },
          nativeTurnRef: { nativeTurnKey: native.turns[1]?.id },
        },
      });
      if (hasRewindRoot) {
        expect(terminal[0]).toHaveProperty("event.outcome.checkpoint", {
          harnessId: "cursor-cli",
          nativeSessionId: info.sessionId,
          checkpointId: native.turns[1]?.id,
          locator: { kind: "cursor-turn" },
          formatVersion: 1,
        });
      } else {
        expect(terminal[0]).not.toHaveProperty("event.outcome.checkpoint");
      }
    },
  );
  it("still fails when only background task notifications were added", async () => {
    const f = session();
    f.transport.action = async () => {
      native.turns.push({ id: randomUUID(), text: "<system_notification/>", notification: true });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: expect.objectContaining({ status: "failed" }),
        }),
      }),
    );
  });
  it("rejects a concurrent turn and closes pending approval on cancel", async () => {
    const f = session();
    f.transport.action = async (text, callbacks) => {
      const response = await callbacks.permission({
        sessionId: info.sessionId,
        toolCall: { toolCallId: "p", title: "shell" },
        options: [{ kind: "allow_once", optionId: "yes", name: "Allow" }],
      });
      expect(response).toEqual({ outcome: { outcome: "cancelled" } });
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "cancelled" };
    };
    await f.session.execute(start);
    expect((await f.session.execute({ ...start, turnId: hostTurnIdSchema.parse("two") })).ok).toBe(
      false,
    );
    expect((await f.session.execute({ type: "turn.cancel", turnId })).ok).toBe(true);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ type: "interaction.closed", reason: "cancelled" }),
      }),
    );
    expect(
      f.output.filter((x) => x.kind === "event" && x.event.type === "turn.completed"),
    ).toHaveLength(1);
  });
  it("reports process failure without a guessed native turn ID", async () => {
    const f = session();
    f.transport.action = async () => {
      throw new Error("Cursor ACP process exited");
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    const terminal = f.output.find((x) => x.kind === "event" && x.event.type === "turn.completed");
    expect(terminal).toMatchObject({
      event: { outcome: { status: "failed", error: { code: "processExited" } } },
    });
    expect(terminal && "event" in terminal && "nativeTurnRef" in terminal.event).toBe(false);
  });
});

describe("Cursor execution policy", () => {
  const sessionId = info.sessionId;
  function stubNativeSession() {
    vi.spyOn(CursorTransport.prototype, "prepare").mockResolvedValue();
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = sessionId;
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
  }
  it("records delegated unattended full access and continues it on resume", async () => {
    stubNativeSession();
    const adapter = new CursorAdapter();
    try {
      const created = await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        executionPolicy: "unattended-full-access",
      });
      if (!created.ok) throw Error(created.error.message);
      if (!(created.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(created.value.transport.options.executionPolicy).toBe("unattended-full-access");
      const ref = created.value.initialState.nativeRef;
      if (!ref) throw Error("Missing Native Session Ref");
      expect(ref.locator).toEqual({ executionPolicy: "unattended-full-access" });
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: ref,
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      if (!(resumed.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(resumed.value.transport.options.executionPolicy).toBe("unattended-full-access");
      expect(resumed.value.initialState.nativeRef?.locator).toEqual({
        executionPolicy: "unattended-full-access",
      });
    } finally {
      await adapter.close();
    }
  });
  it("keeps ordinary sessions and refs without a recorded policy unforced", async () => {
    stubNativeSession();
    const adapter = new CursorAdapter();
    try {
      const created = await adapter.open({ kind: "create", cwd: process.cwd() });
      if (!created.ok) throw Error(created.error.message);
      if (!(created.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(created.value.transport.options.executionPolicy).toBe("default");
      expect(created.value.initialState.nativeRef?.locator).toEqual({ executionPolicy: "default" });
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: sessionId,
          formatVersion: 1,
        }),
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      if (!(resumed.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(resumed.value.transport.options.executionPolicy).toBe("default");
    } finally {
      await adapter.close();
    }
  });
  it("resumes ACP-only threads without store.db and keeps the Host session id", async () => {
    native.storeExists = false;
    const persisted = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const live = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
      sessionId?: string,
    ) {
      if (sessionId) throw new Error("ACP session is gone");
      this.sessionId = live;
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: persisted,
          formatVersion: 1,
        }),
        permissionModeId: harnessPermissionModeIdSchema.parse("default"),
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      expect(open.mock.calls.every((call) => call[0] === undefined)).toBe(true);
      expect(resumed.value.initialState.nativeRef?.nativeSessionId).toBe(persisted);
      expect(await resumed.value.readSnapshot()).toMatchObject({
        ok: true,
        value: { turns: [] },
      });
    } finally {
      await adapter.close();
    }
  });
  it("resumes Host default against native ACP modes without rewriting agent", async () => {
    native.storeExists = false;
    const persisted = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const configure = vi.spyOn(CursorTransport.prototype, "configure");
    const setMode = vi.spyOn(CursorTransport.prototype, "setMode").mockResolvedValue({});
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
      return structuredClone(grokInfo);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: persisted,
          formatVersion: 1,
        }),
        permissionModeId: harnessPermissionModeIdSchema.parse("default"),
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      expect(configure).not.toHaveBeenCalled();
      expect(setMode).not.toHaveBeenCalled();
      expect(resumed.value.initialState.effectivePermissionModeId).toBe("default");
      expect(cursorModes(grokInfo).modes.some((mode) => mode.id === "default")).toBe(true);
    } finally {
      await adapter.close();
    }
  });
  it("restores persisted Host Run everything without setMode", async () => {
    native.storeExists = false;
    const persisted = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const configure = vi.spyOn(CursorTransport.prototype, "configure");
    const setMode = vi.spyOn(CursorTransport.prototype, "setMode").mockResolvedValue({});
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
      return structuredClone(grokInfo);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: persisted,
          formatVersion: 1,
        }),
        permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      if (!(resumed.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(configure).not.toHaveBeenCalled();
      expect(setMode).not.toHaveBeenCalled();
      expect(resumed.value.initialState.effectivePermissionModeId).toBe("always-approve");
      expect(resumed.value.transport.options.hostRunEverything).toBe(true);
    } finally {
      await adapter.close();
    }
  });
  it("resumes ACP-only snapshot turns so Host refresh cannot wipe mappings", async () => {
    native.storeExists = false;
    const persisted = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    native.acpOnly.set(persisted, [{ id: "turn-one", text: "pong" }]);
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: persisted,
          formatVersion: 1,
        }),
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      expect(await resumed.value.readSnapshot()).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              nativeTurnRef: {
                nativeSessionId: persisted,
                nativeTurnKey: "turn-one",
              },
              input: [{ type: "text", text: "pong" }],
            },
          ],
        },
      });
    } finally {
      await adapter.close();
    }
  });
  it("restores ACP-only assistant items from the sidecar", async () => {
    native.storeExists = false;
    const persisted = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    native.acpOnly.set(persisted, [
      {
        id: "turn-one",
        text: "test from home, reply pong",
        assistantText: "pong",
        itemId: "cursor-turn-one-1",
      },
    ]);
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: persisted,
          formatVersion: 1,
        }),
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      expect(await resumed.value.readSnapshot()).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              nativeTurnRef: {
                nativeSessionId: persisted,
                nativeTurnKey: "turn-one",
              },
              input: [{ type: "text", text: "test from home, reply pong" }],
              items: [
                {
                  item: {
                    type: "agentMessage",
                    itemId: "cursor-turn-one-1",
                    text: "pong",
                  },
                  outcome: { status: "succeeded" },
                },
              ],
              outcome: { status: "succeeded" },
            },
          ],
        },
      });
    } finally {
      await adapter.close();
    }
  });
  it("rejects a Native Session Ref whose recorded policy is unknown", async () => {
    const open = vi.spyOn(CursorTransport.prototype, "open");
    const adapter = new CursorAdapter();
    try {
      expect(
        await adapter.open({
          kind: "resume",
          cwd: process.cwd(),
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: "cursor-cli",
            nativeSessionId: sessionId,
            locator: { executionPolicy: "everything" },
            formatVersion: 1,
          }),
        }),
      ).toMatchObject({ error: { code: "invalidRequest" } });
      expect(open).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });
  it("auto-allows an unattended tool prompt that still offers an allow option under --force", async () => {
    const f = session("unattended-full-access");
    const cancel = vi.spyOn(f.transport, "cancel");
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.permission({
          sessionId: info.sessionId,
          toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
          options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
        }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }]);
    expect(cancel).not.toHaveBeenCalled();
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: expect.objectContaining({ status: "succeeded" }),
        }),
      }),
    );
    await f.session.close();
    await f.done;
  });
  it("fails an unattended Turn that offers no allow option", async () => {
    const f = session("unattended-full-access");
    const cancel = vi.spyOn(f.transport, "cancel");
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.permission({
          sessionId: info.sessionId,
          toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
          options: [{ kind: "reject_once", optionId: "reject", name: "Reject" }],
        }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(cancel).toHaveBeenCalled();
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: "Cursor requested approval during unattended full access",
              retryable: false,
            },
          },
        }),
      }),
    );
    await f.session.close();
    await f.done;
  });
  it.each(["cancel-first", "approval-first"] as const)(
    "keeps an explicit user cancel that races an unattended approval request (%s)",
    async (order) => {
      const f = session("unattended-full-access");
      const answers: unknown[] = [];
      const approval = (): Parameters<CursorCallbacks["permission"]>[0] => ({
        sessionId: info.sessionId,
        toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
        options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
      });
      f.transport.action = async (text, callbacks) => {
        if (order === "cancel-first") {
          expect(await f.session.execute({ type: "turn.cancel", turnId })).toMatchObject({
            ok: true,
          });
          answers.push(await callbacks.permission(approval()));
        } else {
          const pending = callbacks.permission(approval());
          expect(await f.session.execute({ type: "turn.cancel", turnId })).toMatchObject({
            ok: true,
          });
          answers.push(await pending);
        }
        native.turns.push({ id: randomUUID(), text });
        return { stopReason: "cancelled" };
      };
      await f.session.execute(start);
      await vi.waitFor(() =>
        expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
          true,
        ),
      );
      expect(answers).toEqual([
        order === "cancel-first"
          ? { outcome: { outcome: "cancelled" } }
          : { outcome: { outcome: "selected", optionId: "allow" } },
      ]);
      expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
      expect(f.output).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "turn.completed",
            outcome: { status: "cancelled" },
          }),
        }),
      );
      await f.session.close();
      await f.done;
    },
  );
  it("cancels an unattended native plan request instead of accepting it", async () => {
    const f = session("unattended-full-access");
    const cancel = vi.spyOn(f.transport, "cancel");
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.extension("cursor/create_plan", { name: "Plan", plan: "Do a thing" }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(cancel).toHaveBeenCalled();
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    await f.session.close();
    await f.done;
  });
  it("keeps interactive approvals for ordinary sessions", async () => {
    const f = session();
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      const pending = callbacks.permission({
        sessionId: info.sessionId,
        toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
        options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
      });
      await vi.waitFor(() => expect(f.output.some((x) => x.kind === "interaction")).toBe(true));
      const interaction = f.output.find((x) => x.kind === "interaction");
      if (interaction?.kind !== "interaction") throw new Error("Missing interaction");
      expect(
        await f.session.execute({
          type: "interaction.respond",
          interactionId: interaction.interaction.interactionId,
          response: { type: "approval", actionId: "allow" },
        }),
      ).toMatchObject({ ok: true });
      answers.push(await pending);
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }]);
    await f.session.close();
    await f.done;
  });
  it("auto-selects allow_always without a Host approval card when Run everything is selected", async () => {
    const f = session();
    expect(
      await f.session.execute({
        type: "permissionMode.select",
        permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
      }),
    ).toMatchObject({ ok: true });
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.permission({
          sessionId: info.sessionId,
          toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
          options: [
            { kind: "allow_always", optionId: "allow-always", name: "Always" },
            { kind: "allow_once", optionId: "allow", name: "Allow" },
          ],
        }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow-always" } }]);
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    await f.session.close();
    await f.done;
  });
  it("fails a Run everything Turn that offers no allow option", async () => {
    const f = session();
    const cancel = vi.spyOn(f.transport, "cancel");
    expect(
      await f.session.execute({
        type: "permissionMode.select",
        permissionModeId: HOST_RUN_EVERYTHING_MODE_ID,
      }),
    ).toMatchObject({ ok: true });
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.permission({
          sessionId: info.sessionId,
          toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
          options: [{ kind: "reject_once", optionId: "reject-once", name: "Reject" }],
        }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(cancel).toHaveBeenCalled();
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: "Cursor requested approval without an allow option during Run everything",
              retryable: false,
            },
          },
        }),
      }),
    );
    await f.session.close();
    await f.done;
  });
  it("auto-allows unattended tool prompts even when Host Run everything is also set", async () => {
    const f = session("unattended-full-access", { hostRunEverything: true });
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.permission({
          sessionId: info.sessionId,
          toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
          options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
        }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }]);
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: expect.objectContaining({ status: "succeeded" }),
        }),
      }),
    );
    await f.session.close();
    await f.done;
  });
});

describe("Cursor interactions", () => {
  it("binds permissions to the exact interaction and rejects unknown or repeated decisions", async () => {
    const outputs: HarnessOutput[] = [];
    const interactions = new CursorInteractions((x) => outputs.push(x));
    const waiting = interactions.permission(turnId, {
      sessionId: info.sessionId,
      toolCall: { toolCallId: "p", title: "shell" },
      options: [{ kind: "reject_once", optionId: "reject-once", name: "Reject" }],
    });
    const first = outputs[0];
    if (first?.kind !== "interaction") throw new Error("missing interaction");
    expect(
      interactions.respond({
        type: "interaction.respond",
        interactionId: hostInteractionIdSchema.parse("wrong"),
        response: { type: "approval", actionId: "reject-once" },
      }).ok,
    ).toBe(false);
    const command = {
      type: "interaction.respond" as const,
      interactionId: first.interaction.interactionId,
      response: { type: "approval" as const, actionId: "reject-once" },
    };
    expect(interactions.respond(command).ok).toBe(true);
    expect(interactions.respond(command).ok).toBe(false);
    expect(await waiting).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
  });
  it("auto-selects allow_once when allow_always is absent and emits no Host card", async () => {
    const outputs: HarnessOutput[] = [];
    const interactions = new CursorInteractions(
      (x) => outputs.push(x),
      undefined,
      () => true,
    );
    await expect(
      interactions.permission(turnId, {
        sessionId: info.sessionId,
        toolCall: { toolCallId: "p", title: "shell" },
        options: [
          { kind: "reject_once", optionId: "reject-once", name: "Reject" },
          { kind: "allow_once", optionId: "allow", name: "Allow" },
        ],
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(outputs).toEqual([]);
  });
  it("does not auto-answer plans under Host Run everything", async () => {
    const outputs: HarnessOutput[] = [];
    const interactions = new CursorInteractions(
      (x) => outputs.push(x),
      undefined,
      () => true,
    );
    const plan = interactions.extension(turnId, "cursor/create_plan", { plan: "Do a thing" });
    expect(outputs.filter((x) => x.kind === "interaction")).toHaveLength(1);
    interactions.cancelAll();
    expect(await plan).toEqual({ outcome: { outcome: "cancelled" } });
  });
  it("requires an explicit response for plans and questions, and cancels both on close", async () => {
    const outputs: HarnessOutput[] = [];
    const interactions = new CursorInteractions((x) => outputs.push(x));
    const plan = interactions.extension(turnId, "cursor/create_plan", { plan: "Do a thing" });
    const question = interactions.extension(turnId, "cursor/ask_question", {
      questions: [{ id: "q", prompt: "Which?", options: [{ id: "a", label: "A" }] }],
    });
    expect(outputs.filter((x) => x.kind === "interaction")).toHaveLength(2);
    interactions.cancelAll();
    expect(await plan).toEqual({ outcome: { outcome: "cancelled" } });
    expect(await question).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("Cursor replay identity", () => {
  const identity = { id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", text: "hello" };
  const replay = [
    {
      sessionId: info.sessionId,
      update: {
        sessionUpdate: "user_message_chunk" as const,
        content: { type: "text" as const, text: "hello" },
      },
    },
    {
      sessionId: info.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk" as const,
        content: { type: "text" as const, text: "ok" },
      },
    },
  ];
  it("uses native identity and preserves unknown historical outcome", () => {
    const snapshot = cursorSnapshot(info.sessionId, [identity], replay);
    expect(snapshot.turns[0]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: identity.id },
      outcome: { status: "unknown" },
    });
  });
  it("fails closed on count, prompt and session mismatch", () => {
    expect(() => cursorSnapshot(info.sessionId, [], replay)).toThrow();
    expect(() =>
      cursorSnapshot(info.sessionId, [{ ...identity, text: "other" }], replay),
    ).toThrow();
    expect(() => cursorSnapshot("other", [identity], replay)).toThrow();
  });
});

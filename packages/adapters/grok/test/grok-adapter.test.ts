import type {
  InitializeResponse,
  PromptResponse,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import {
  GROK_CLOCK_ELICIT_FIXTURE,
  GROK_CLOCK_ELICIT_PERSIST_FIXTURE,
  grokMcpElicitAccept,
  grokMcpElicitCancel,
  grokMcpElicitDecline,
  type GrokMcpElicitFormRequest,
  type GrokMcpElicitResponse,
} from "../src/grok-elicitation.js";
import type { GrokQuestionRequest, GrokQuestionResponse } from "../src/grok-questions.js";
import type {
  GrokPlanApprovalRequest,
  GrokPlanApprovalResponse,
} from "../src/grok-plan-approval.js";
import type { HarnessOutput, HostEvent } from "@codexhost/harness-adapter";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path, { resolve } from "node:path";
import {
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import type { GrokCompactResult } from "../src/grok-manual-compaction.js";
import {
  GrokAdapter,
  GrokSteerMissedTurnError,
  GrokTransportError,
  GROK_SESSION_FORK_METHOD,
  grokNativeSessionDirectory,
  readGrokNativeHistory,
  type GrokAcpTransportLike,
  type GrokOpenInput,
  type GrokOpenResult,
  type GrokPermissionRequest,
  type GrokTransportEvent,
} from "../src/index.js";

import { parseGrokQuestionRequest } from "../src/grok-questions.js";
import * as quota from "../src/grok-credits.js";
import { unifiedFixture } from "./unified-quota-fixture.js";
import { writeUnifiedGrokSession } from "./unified-storage-fixture.js";

const initialize: InitializeResponse = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true },
  _meta: {
    modelState: {
      currentModelId: "grok-4.6",
      availableModels: [
        {
          modelId: "grok-4.6",
          name: "Grok 4.6",
          _meta: {
            reasoningEffort: "high",
            reasoningEfforts: [
              { id: "high", label: "High" },
              { id: "low", label: "Low" },
            ],
            totalContextTokens: 500000,
          },
        },
      ],
    },
  },
};

const nativeGatewayModel = "magpie/grok-2/grok-4.7";
const gatewayAliasModel = "magpie-grok47";
const gatewayModelIds = [nativeGatewayModel, gatewayAliasModel, "grok-4.6", "grok-4.5"];

function gatewayModelInitialize(currentModelId = nativeGatewayModel): InitializeResponse {
  return {
    ...initialize,
    _meta: {
      modelState: {
        currentModelId,
        availableModels: gatewayModelIds.map((modelId) => ({
          modelId,
          name: modelId,
          _meta: {
            totalContextTokens:
              modelId === nativeGatewayModel
                ? 500000
                : modelId === gatewayAliasModel
                  ? 272000
                  : 256000,
            ...(modelId === nativeGatewayModel ? { contextWindows: [256000, 500000] } : {}),
            reasoningEffort: "high",
            reasoningEfforts: [{ id: "high", label: "High" }],
          },
        })),
      },
    },
  };
}

const nativeResponseUsage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  reasoning_tokens: 0,
};

class FakeGrokTransport implements GrokAcpTransportLike {
  sessionId = "grok-session";
  initializeResponse: InitializeResponse = initialize;
  readonly openCalls: GrokOpenInput[] = [];
  readonly compactCalls: Array<string | undefined> = [];
  readonly interjectCalls: Array<{ text: string; interjectionId?: string }> = [];
  interjectUnsupported = false;
  readonly getUsage = vi.fn<() => Promise<unknown>>(async () => undefined);
  readonly cancel = vi.fn(async () => undefined);
  readonly close = vi.fn(async () => undefined);
  readonly setModel = vi.fn(async () => undefined);
  readonly setPermissionMode = vi.fn<GrokAcpTransportLike["setPermissionMode"]>(
    async () => undefined,
  );
  readonly setSessionMode = vi.fn<NonNullable<GrokAcpTransportLike["setSessionMode"]>>(
    async () => undefined,
  );
  readonly deleteSession = vi.fn(async (sessionId: string) => {
    this.histories.delete(sessionId);
  });
  readonly forkCalls: Extract<GrokOpenInput, { kind: "fork" }>[] = [];
  readonly rewindCalls: Extract<GrokOpenInput, { kind: "rewind" }>[] = [];
  histories = new Map<string, GrokTransportEvent[]>();
  sessionLocations = new Map<string, { cwd: string; sourceWorkspaceDir?: string }>();
  replay: GrokTransportEvent[] = [];
  signals: unknown;
  methodNotFound = false;
  forkImpl?: (input: Extract<GrokOpenInput, { kind: "fork" }>) => Promise<{ sessionId: string }>;
  rewindImpl?: (input: Extract<GrokOpenInput, { kind: "rewind" }>) => Promise<void>;
  #activePromptEvents: GrokTransportEvent[] = [];
  #activePromptText: string | null = null;
  #onEvent: ((event: GrokTransportEvent) => void) | null = null;
  #onPermission: ((request: GrokPermissionRequest) => Promise<RequestPermissionResponse>) | null =
    null;
  #onElicitation: ((request: GrokMcpElicitFormRequest) => Promise<GrokMcpElicitResponse>) | null =
    null;
  #onQuestion: ((request: GrokQuestionRequest) => Promise<GrokQuestionResponse>) | null = null;
  #onPlanApproval:
    ((request: GrokPlanApprovalRequest) => Promise<GrokPlanApprovalResponse>) | null = null;
  #background?: Parameters<NonNullable<GrokAcpTransportLike["observeBackground"]>>[0];
  readonly killTask = vi.fn(async () => "killed" as const);
  readonly deleteScheduledTask = vi.fn(async () => true);
  #resolve: ((response: PromptResponse) => void) | null = null;
  #compactResolve: ((result: GrokCompactResult) => void) | null = null;
  #compactOnEvent: ((event: GrokTransportEvent) => void) | null = null;

  async inspect(): Promise<InitializeResponse> {
    return this.initializeResponse;
  }

  async open(input: GrokOpenInput): Promise<GrokOpenResult> {
    this.openCalls.push(input);
    if (input.kind === "resume") {
      this.sessionId = input.sessionId;
      const stored = this.histories.get(input.sessionId);
      if (stored) this.replay = [...stored];
    } else if (input.kind === "fork") {
      this.forkCalls.push(input);
      if (this.methodNotFound) {
        throw new GrokTransportError(
          "protocolError",
          `Grok ACP Method Not Found: ${GROK_SESSION_FORK_METHOD}`,
        );
      }
      if (this.forkImpl) {
        const forked = await this.forkImpl(input);
        this.sessionId = forked.sessionId;
        this.replay = [...(this.histories.get(forked.sessionId) ?? [])];
      } else {
        throw new GrokTransportError("unavailable", "Grok Native Fork failed");
      }
    } else if (input.kind === "rewind") {
      this.rewindCalls.push(input);
      if (this.methodNotFound) {
        throw new GrokTransportError(
          "protocolError",
          "Grok ACP Method Not Found: _x.ai/rewind/execute",
        );
      }
      this.sessionId = input.sessionId;
      if (this.rewindImpl) {
        await this.rewindImpl(input);
        this.replay = [...(this.histories.get(input.sessionId) ?? [])];
      } else {
        throw new GrokTransportError("unavailable", "Grok Native Rewind failed");
      }
    }
    return {
      initialize: this.initializeResponse,
      session: { sessionId: this.sessionId },
      sessionId: this.sessionId,
      replay: [...this.replay],
      ...(this.signals !== undefined ? { signals: this.signals } : {}),
    };
  }

  async getHistory(): Promise<GrokTransportEvent[]> {
    return this.readHistory(this.sessionId);
  }

  async readHistory(sessionId: string): Promise<GrokTransportEvent[]> {
    const stored = this.histories.get(sessionId);
    if (stored) return [...stored];
    return sessionId === this.sessionId ? [...this.replay] : [];
  }

  async locateSession(
    sessionId: string,
  ): Promise<{ cwd: string; sourceWorkspaceDir?: string } | null> {
    const explicit = this.sessionLocations.get(sessionId);
    if (explicit) return explicit;
    if (this.histories.has(sessionId) || sessionId === this.sessionId) {
      return { cwd: "/synthetic" };
    }
    return null;
  }

  onQuestion!: Parameters<GrokAcpTransportLike["runTurn"]>[4];
  onPlanApproval!: NonNullable<Parameters<GrokAcpTransportLike["runTurn"]>[5]>;
  onFault: ((error: GrokTransportError) => void) | undefined;
  lastPromptText: string | null = null;
  runTurn(
    text: string,
    onEvent: (event: GrokTransportEvent) => void,
    onPermission: (request: GrokPermissionRequest) => Promise<RequestPermissionResponse>,
    onElicitation: (request: GrokMcpElicitFormRequest) => Promise<GrokMcpElicitResponse>,
    onQuestion: (request: GrokQuestionRequest) => Promise<GrokQuestionResponse>,
    onPlanApproval?: (request: GrokPlanApprovalRequest) => Promise<GrokPlanApprovalResponse>,
  ): Promise<PromptResponse> {
    this.onQuestion = onQuestion;
    this.onPlanApproval = onPlanApproval ?? (async () => ({ outcome: "cancelled" }));
    this.lastPromptText = text;
    this.#activePromptText = text;
    this.#activePromptEvents = [];
    this.#onEvent = onEvent;
    this.#onPermission = onPermission;
    this.#onElicitation = onElicitation;
    this.#onQuestion = onQuestion;
    this.#onPlanApproval = this.onPlanApproval;
    return new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  observeBackground(
    observer: Parameters<NonNullable<GrokAcpTransportLike["observeBackground"]>>[0],
  ): void {
    this.#background = observer;
  }

  backgroundEvent(event: GrokTransportEvent): void {
    this.#background?.onEvent(event);
  }

  event(event: GrokTransportEvent): void {
    this.#activePromptEvents.push(event);
    this.#onEvent?.(event);
  }

  compactEvent(event: GrokTransportEvent): void {
    this.#compactOnEvent?.(event);
  }

  finishCompact(result: GrokCompactResult = { outcome: "succeeded" }): void {
    this.#compactResolve?.(result);
    this.#compactResolve = null;
    this.#compactOnEvent = null;
  }

  async interject(text: string, interjectionId?: string): Promise<{ status: "queued" }> {
    if (!this.#resolve) throw new GrokSteerMissedTurnError();
    if (this.interjectUnsupported) {
      throw new GrokTransportError("protocolError", "Grok ACP Method Not Found: x.ai/interject");
    }
    this.interjectCalls.push({ text, ...(interjectionId ? { interjectionId } : {}) });
    return { status: "queued" };
  }

  compact(
    userContext: string | undefined,
    onEvent: (event: GrokTransportEvent) => void,
  ): Promise<GrokCompactResult> {
    this.compactCalls.push(userContext);
    this.#compactOnEvent = onEvent;
    return new Promise((resolve) => {
      this.#compactResolve = resolve;
    });
  }

  permission(
    options: GrokPermissionRequest["options"] = [
      { optionId: "native-allow", name: "Allow once", kind: "allow_once" },
      { optionId: "native-deny", name: "Reject", kind: "reject_once" },
    ],
  ): Promise<RequestPermissionResponse> {
    if (!this.#onPermission) throw new Error("No active Grok Prompt");
    return this.#onPermission({
      request: {
        sessionId: this.sessionId,
        toolCall: { toolCallId: "tool-1", title: "Run tests" },
        options,
      },
      options,
    });
  }

  planApproval(planContent: string | null = "# Plan"): Promise<GrokPlanApprovalResponse> {
    if (!this.#onPlanApproval) throw new Error("No active Grok Prompt");
    return this.#onPlanApproval({
      sessionId: this.sessionId,
      toolCallId: "exit-plan-1",
      planContent,
    });
  }

  backgroundPlanApproval(planContent: string | null = "# Plan"): Promise<GrokPlanApprovalResponse> {
    const ask = this.#background?.onPlanApproval;
    if (!ask) throw new Error("No Grok background observer");
    return ask({
      sessionId: this.sessionId,
      toolCallId: "exit-plan-parked",
      planContent,
    });
  }

  question(timeout?: GrokQuestionRequest["timeout"]): Promise<GrokQuestionResponse> {
    if (!this.#onQuestion) throw new Error("No active Grok Prompt");
    return this.#onQuestion({
      sessionId: this.sessionId,
      toolCallId: "native-question",
      mode: "default",
      ...(timeout ? { timeout } : {}),
      questions: [
        { question: "Which letter?", options: [{ label: "Alpha", description: "First" }] },
      ],
    });
  }

  elicit(
    request: GrokMcpElicitFormRequest = { ...GROK_CLOCK_ELICIT_FIXTURE, sessionId: this.sessionId },
  ): Promise<GrokMcpElicitResponse> {
    if (!this.#onElicitation) throw new Error("No active Grok Prompt");
    return this.#onElicitation(request);
  }

  finish(response: PromptResponse = { stopReason: "end_turn" }, historyUsage?: unknown): void {
    if (this.#activePromptText !== null) {
      const ordinal = this.replay.filter(({ type }) => type === "turn.completed").length + 1;
      this.replay.push(
        {
          type: "user.text",
          text: this.#activePromptText,
          metadata: { eventId: `grok-session-user-${ordinal}` },
        },
        ...this.#activePromptEvents,
        {
          type: "turn.completed",
          nativeTurnKey: `grok-prompt-${ordinal}`,
          stopReason: response.stopReason,
          ...(historyUsage !== undefined ? { usage: historyUsage } : {}),
          ...(response._meta ? { metadata: response._meta as Record<string, unknown> } : {}),
        },
      );
    }
    this.#activePromptText = null;
    this.#activePromptEvents = [];
    this.#resolve?.(response);
    this.#resolve = null;
  }

  finishWithoutHistory(response: PromptResponse): void {
    this.#activePromptText = null;
    this.finish(response);
  }
}

async function openedSession(
  transport: FakeGrokTransport,
  kind: "create" | "resume" = "create",
  knownTurnRefs?: NativeTurnRef[],
  environment?: NodeJS.ProcessEnv,
) {
  let uuid = 0;
  const adapter = new GrokAdapter(
    { ...(environment ? { environment } : {}) },
    {
      randomUUID: () => `grok-id-${++uuid}`,
      createTransport: (options) => {
        transport.onFault = options.onFault;
        return transport;
      },
      fetchCredits: async () => null,
    },
  );
  const opened = await adapter.open(
    kind === "create"
      ? { kind: "create", cwd: "/synthetic" }
      : {
          kind: "resume",
          cwd: "/synthetic",
          nativeRef: {
            harnessId: adapter.harnessId,
            nativeSessionId: transport.sessionId,
            formatVersion: 1,
          },
          ...(knownTurnRefs ? { knownTurnRefs } : {}),
        },
  );
  if (!opened.ok) throw new Error(opened.error.message);
  return { adapter, session: opened.value };
}

async function nextOutput(iterator: AsyncIterator<HarnessOutput>): Promise<HarnessOutput> {
  const result = await iterator.next();
  if (result.done) throw new Error("Grok output ended unexpectedly");
  return result.value;
}

async function nextEvent(
  iterator: AsyncIterator<HarnessOutput>,
): Promise<Extract<HarnessOutput, { kind: "event" }>["event"]> {
  const output = await nextOutput(iterator);
  if (output.kind !== "event") throw new Error("Expected Grok Event");
  return output.event;
}

describe("Grok native goal commands", () => {
  it.each(["", "write a report --budget 5000", "status", "pause", "resume", "clear"])(
    "executes native /goal %s with a stable Turn identity",
    async (text) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      const turnId = hostTurnIdSchema.parse("goal-command");
      expect(
        await session.commands?.execute({ turnId, commandId: "grok.goal", arguments: { text } }),
      ).toMatchObject({ ok: true });
      expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
      transport.finish();
      for (;;) {
        const event = await nextEvent(iterator);
        if (event.type === "turn.completed") {
          expect(event).toMatchObject({
            outcome: { status: "succeeded" },
            nativeTurnRef: { nativeTurnKey: "grok-prompt-1" },
          });
          break;
        }
      }
      const snapshot = await session.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: { turns: [{ input: [{ type: "text", text: text ? `/goal ${text}` : "/goal" }] }] },
      });
      await adapter.close();
    },
  );

  it("requires explicit native host-Turn evidence for a command without a durable conversation Turn", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("goal-status");
    await session.commands?.execute({
      turnId,
      commandId: "grok.goal",
      arguments: { text: "status" },
    });
    await nextEvent(iterator);
    transport.replay.push({
      type: "user.text",
      text: "/goal status",
      metadata: { host_turn: true },
    });
    transport.finishWithoutHistory({ stopReason: "end_turn", _meta: { totalTokens: 0 } });
    for (;;) {
      const event = await nextEvent(iterator);
      if (event.type === "turn.completed") {
        expect(event).toMatchObject({ ephemeral: true, outcome: { status: "succeeded" } });
        expect(event).not.toHaveProperty("nativeTurnRef");
        break;
      }
    }
    expect(await session.readSnapshot()).toMatchObject({ ok: true, value: { turns: [] } });
    await adapter.close();
  });

  it("runs native /goal status through a normal Turn with its actual output", async () => {
    const transport = new FakeGrokTransport();
    const goalControl = vi.fn(async () => ({ stopReason: "end_turn" as const }));
    Object.assign(transport, { goalControl, observeBackground: vi.fn() });
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      expect(session.goals).toBeDefined();
      const turnId = hostTurnIdSchema.parse("goal-status-native");
      await expect(
        session.commands?.execute({
          turnId,
          commandId: "grok.goal",
          arguments: { text: "status" },
        }),
      ).resolves.toEqual({ ok: true, value: { turnId } });
      expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
      expect(transport.lastPromptText).toBe("/goal status");
      await expect(
        session.commands?.execute({
          turnId: hostTurnIdSchema.parse("goal-status-busy"),
          commandId: "grok.goal",
          arguments: { text: "status" },
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });

      const nativeText =
        "Goal: ship the status fix\nStatus: active\nGoal tokens used: 1200\nElapsed seconds: 90";
      transport.event({ type: "agent.text", text: nativeText });
      transport.finish();

      const events: HostEvent[] = [];
      for (;;) {
        const event = await nextEvent(iterator);
        events.push(event);
        if (event.type === "turn.completed") {
          expect(event).toMatchObject({
            outcome: { status: "succeeded" },
            nativeTurnRef: { nativeTurnKey: "grok-prompt-1" },
          });
          break;
        }
      }
      const messages = events.flatMap((event) =>
        event.type === "item.completed" && event.snapshot.item.type === "agentMessage"
          ? [event.snapshot.item.text]
          : [],
      );
      expect(messages).toEqual([nativeText]);
      expect(goalControl).not.toHaveBeenCalled();
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: { turns: [{ input: [{ type: "text", text: "/goal status" }] }] },
      });
    } finally {
      await adapter.close();
    }
  });
});

describe("Grok Adapter steering", () => {
  it.each([false, true])(
    "declares live native steer with goals=%s and inserts without cancelling",
    async (goals) => {
      const transport = new FakeGrokTransport();
      if (goals) Object.assign(transport, { goalControl: vi.fn(), observeBackground: vi.fn() });
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      try {
        expect(session.capabilities.steer).toBe(false);
        await session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("steer-1"),
          input: [{ type: "text", text: "run" }],
        });
        expect(await nextEvent(iterator)).toMatchObject({
          type: "turn.started",
          turnId: "steer-1",
        });
        expect(session.capabilities.steer).toBe(true);
        if (!session.readCapabilities) throw new Error("Grok capability reader is unavailable");
        await expect(session.readCapabilities()).resolves.toMatchObject({ steer: true });
        await expect(
          session.execute({
            type: "turn.steer",
            turnId: hostTurnIdSchema.parse("steer-1"),
            input: [{ type: "text", text: "skip the rest" }],
          }),
        ).resolves.toEqual({ ok: true, value: { accepted: true } });
        expect(transport.interjectCalls).toEqual([
          expect.objectContaining({ text: "skip the rest" }),
        ]);
        expect(transport.interjectCalls[0]?.interjectionId).toMatch(/^grok-id-/);
        expect(transport.cancel).not.toHaveBeenCalled();
        transport.event({ type: "agent.text", text: "STEER_ACK" });
        transport.finish();
        for (;;) {
          const event = await nextEvent(iterator);
          if (event.type === "turn.completed") {
            expect(event).toMatchObject({
              turnId: "steer-1",
              outcome: { status: "succeeded" },
            });
            break;
          }
        }
      } finally {
        await adapter.close();
      }
    },
  );

  it("refuses steer when idle, empty, mismatched, cancelled, or native interject is missing", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await expect(
        session.execute({
          type: "turn.steer",
          turnId: hostTurnIdSchema.parse("idle"),
          input: [{ type: "text", text: "too early" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("steer-2"),
        input: [{ type: "text", text: "run" }],
      });
      await nextEvent(iterator);
      await expect(
        session.execute({
          type: "turn.steer",
          turnId: hostTurnIdSchema.parse("steer-2"),
          input: [{ type: "text", text: "" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      await expect(
        session.execute({
          type: "turn.steer",
          turnId: hostTurnIdSchema.parse("other"),
          input: [{ type: "text", text: "wrong turn" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
      transport.interjectUnsupported = true;
      await expect(
        session.execute({
          type: "turn.steer",
          turnId: hostTurnIdSchema.parse("steer-2"),
          input: [{ type: "text", text: "native missing" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
      expect(transport.interjectCalls).toEqual([]);
      expect(transport.cancel).not.toHaveBeenCalled();
      transport.finish();
      await nextEvent(iterator);
    } finally {
      await adapter.close();
    }
  });
});

describe("Grok Adapter questions", () => {
  const request = parseGrokQuestionRequest({
    sessionId: "grok-session",
    toolCallId: "question-1",
    mode: "default",
    questions: [
      {
        question: "Choose",
        multiSelect: true,
        options: [
          { label: "A", description: "First" },
          { label: "B", description: "Second" },
        ],
      },
    ],
  });

  it("round-trips multi-select through Session.execute without touching approvals", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("questions"),
        input: [{ type: "text", text: "ask" }],
      });
      await nextEvent(iterator);
      const pending = transport.onQuestion(request);
      const output = await nextOutput(iterator);
      if (output.kind !== "interaction") throw new Error("Missing question");
      expect(output.interaction).toMatchObject({
        type: "question",
        questions: [{ multiple: true }],
      });
      const interactionId = output.interaction.interactionId;
      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId,
          response: { type: "approval", actionId: "allow-once" },
        }),
      ).toMatchObject({ ok: false });
      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId,
          response: { type: "question", answers: { q0: ["A", "B"] } },
        }),
      ).toMatchObject({ ok: true });
      await expect(pending).resolves.toEqual({
        outcome: "accepted",
        answers: { Choose: ["A", "B"] },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "interaction.closed",
        reason: "responded",
      });
      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId,
          response: { type: "question", answers: {} },
        }),
      ).toMatchObject({ ok: false });
      transport.finish();
      while ((await nextEvent(iterator)).type !== "turn.completed") {
        /* drain usage */
      }
    } finally {
      await adapter.close();
    }
  });

  it.each(["withdraw", "cancel", "finish", "close", "fault"] as const)(
    "retires pending questions on %s and rejects stale callbacks",
    async (cause) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      const turnId = hostTurnIdSchema.parse("questions");
      try {
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "ask" }],
        });
        await nextEvent(iterator);
        const ask = transport.onQuestion;
        const pending = ask(request);
        const output = await nextOutput(iterator);
        if (output.kind !== "interaction") throw new Error("Missing question");
        const interactionId = output.interaction.interactionId;
        if (cause === "withdraw")
          transport.event({ type: "interaction.resolved", toolCallId: request.toolCallId });
        if (cause === "cancel") await session.execute({ type: "turn.cancel", turnId });
        if (cause === "finish") transport.finish();
        if (cause === "fault")
          transport.onFault?.(new GrokTransportError("processExited", "fixture failure"));
        if (cause === "close") {
          transport.cancel.mockImplementation(async () => {
            transport.finish({ stopReason: "cancelled" });
            return undefined;
          });
          await session.close();
        }
        await expect(pending).resolves.toEqual({ outcome: "cancelled" });
        expect(await nextEvent(iterator)).toMatchObject({
          type: "interaction.closed",
          interactionId,
          reason: "cancelled",
        });
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId,
            response: { type: "question", answers: { q0: ["A"] } },
          }),
        ).toMatchObject({ ok: false });
        if (cause === "withdraw" || cause === "cancel")
          transport.finish({ stopReason: "cancelled" });
        while ((await nextEvent(iterator)).type !== "turn.completed") {
          /* drain usage */
        }
        await expect(ask({ ...request, toolCallId: "late" })).resolves.toEqual({
          outcome: "cancelled",
        });
        if (cause !== "close" && cause !== "fault") {
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse("next-turn"),
            input: [{ type: "text", text: "next" }],
          });
          expect((await nextEvent(iterator)).type).toBe("turn.started");
          await expect(ask({ ...request, toolCallId: "stale-turn" })).resolves.toEqual({
            outcome: "cancelled",
          });
          const nextPending = transport.onQuestion(request);
          expect((await nextOutput(iterator)).kind).toBe("interaction");
          transport.finish();
          await expect(nextPending).resolves.toEqual({ outcome: "cancelled" });
          while ((await nextEvent(iterator)).type !== "turn.completed") {
            /* drain closure/usage */
          }
        }
      } finally {
        await adapter.close();
      }
    },
  );
});

describe("Grok Adapter plan review", () => {
  it.each(["approved", "cancelled", "abandoned"] as const)(
    "projects ExitPlanMode as a Review plan card and maps %s to the native outcome",
    async (choice) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      try {
        await session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("plan-review"),
          input: [{ type: "text", text: "plan" }],
        });
        await nextEvent(iterator);
        const plan = `# Implementation plan\n${"Read, edit, verify.\n".repeat(40)}`;
        const pending = transport.planApproval(plan);
        const output = await nextOutput(iterator);
        if (output.kind !== "interaction") throw new Error("Missing plan review");
        expect(output.interaction).toMatchObject({
          type: "question",
          title: "Review plan",
          questions: [
            {
              id: "plan-decision",
              type: "choice",
              multiple: false,
              allowOther: false,
              optional: false,
              options: [
                { value: "cancelled", label: "Stay in plan mode" },
                { value: "approved", label: "Approve plan and start implementation" },
                { value: "abandoned", label: "Exit plan mode without implementing" },
              ],
            },
            { id: "plan-feedback", type: "text", optional: true },
          ],
        });
        if (output.interaction.type !== "question") throw new Error("Expected a plan review");
        expect(output.interaction.questions[0]?.prompt).toContain(plan);
        const interactionId = output.interaction.interactionId;
        for (const response of [
          { type: "approval" as const, actionId: "allowOnce" },
          { type: "question" as const, answers: { "plan-decision": ["allowOnce"] } },
          { type: "question" as const, answers: { "plan-decision": ["approved", "cancelled"] } },
          { type: "question" as const, answers: {} },
        ]) {
          await expect(
            session.execute({
              type: "interaction.respond",
              interactionId,
              response,
            }),
          ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
        }
        await expect(
          session.execute({
            type: "interaction.respond",
            interactionId,
            response: { type: "question", answers: { "plan-decision": [choice] } },
          }),
        ).resolves.toMatchObject({ ok: true });
        await expect(pending).resolves.toEqual({ outcome: choice });
        expect(transport.setSessionMode).not.toHaveBeenCalled();
        expect(await nextEvent(iterator)).toMatchObject({
          type: "interaction.closed",
          interactionId,
          reason: "responded",
        });
        transport.finish();
        while ((await nextEvent(iterator)).type !== "turn.completed") {
          /* drain usage */
        }
      } finally {
        await adapter.close();
      }
    },
  );

  it("returns stay-in-plan feedback and still offers approve when the plan body is empty", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("empty-plan"),
        input: [{ type: "text", text: "plan" }],
      });
      await nextEvent(iterator);
      const pending = transport.planApproval(null);
      const output = await nextOutput(iterator);
      if (output.kind !== "interaction" || output.interaction.type !== "question")
        throw new Error("Missing plan review");
      expect(output.interaction.questions[0]?.prompt).toContain("No plan written yet");
      expect(
        output.interaction.questions[0]?.type === "choice" &&
          output.interaction.questions[0].options,
      ).toHaveLength(3);
      await expect(
        session.execute({
          type: "interaction.respond",
          interactionId: output.interaction.interactionId,
          response: {
            type: "question",
            answers: {
              "plan-decision": ["cancelled"],
              "plan-feedback": ["Please add error handling"],
            },
          },
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(pending).resolves.toEqual({
        outcome: "cancelled",
        feedback: "Please add error handling",
      });
      transport.finish();
      while ((await nextEvent(iterator)).type !== "turn.completed") {
        /* drain */
      }
    } finally {
      await adapter.close();
    }
  });

  it("treats dismissing the Review plan card as stay in plan mode", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("dismiss-plan"),
        input: [{ type: "text", text: "plan" }],
      });
      await nextEvent(iterator);
      const pending = transport.planApproval("# Plan");
      const output = await nextOutput(iterator);
      if (output.kind !== "interaction") throw new Error("Missing plan review");
      await expect(
        session.execute({
          type: "interaction.respond",
          interactionId: output.interaction.interactionId,
          response: { type: "question", answers: {}, cancelled: true },
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(pending).resolves.toEqual({ outcome: "cancelled" });
      expect(transport.setSessionMode).not.toHaveBeenCalled();
      expect(await nextEvent(iterator)).toMatchObject({
        type: "interaction.closed",
        interactionId: output.interaction.interactionId,
        reason: "cancelled",
      });
      transport.finish();
      while ((await nextEvent(iterator)).type !== "turn.completed") {
        /* drain */
      }
    } finally {
      await adapter.close();
    }
  });

  it("follows native CurrentModeUpdate after plan approval", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const plan = harnessPermissionModeIdSchema.parse("plan");
    try {
      await session.execute({ type: "permissionMode.select", permissionModeId: plan });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.state.changed",
        state: { effectivePermissionModeId: "plan" },
      });
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("mode-update"),
        input: [{ type: "text", text: "plan" }],
      });
      await nextEvent(iterator);
      transport.event({ type: "session.mode", modeId: "default" });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.state.changed",
        state: { effectivePermissionModeId: "ask" },
      });
      expect(transport.setSessionMode).toHaveBeenCalledTimes(1);
      transport.finish();
      while ((await nextEvent(iterator)).type !== "turn.completed") {
        /* drain */
      }
    } finally {
      await adapter.close();
    }
  });
});

describe("Grok Adapter ACP projection", () => {
  it("does not spawn a session with stale Computer Use config after an apply failure", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grok-cua-apply-"));
    try {
      const data = path.join(root, "data");
      await mkdir(data);
      await writeFile(path.join(data, "grok-computer-use.json"), "invalid-json");
      const createTransport = vi.fn(() => new FakeGrokTransport());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const adapter = new GrokAdapter(
          { environment: { CODEXHOST_DATA_DIR: data, GROK_HOME: path.join(root, "grok") } },
          {
            randomUUID: () => "grok-apply-failure",
            createTransport,
            fetchCredits: async () => null,
          },
        );
        await expect(adapter.open({ kind: "create", cwd: root })).resolves.toMatchObject({
          ok: false,
          error: { code: "unavailable", retryable: true },
        });
        expect(createTransport).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("Could not apply Grok Computer Use settings");
        await adapter.close();
      } finally {
        warn.mockRestore();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps pending characters when media appears during an append-only message", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "grok-media-stream-"));
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => crypto.randomUUID(),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    try {
      const opened = await adapter.open({ kind: "create", cwd });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      const iterator = session.outputs[Symbol.asyncIterator]();
      const turnId = hostTurnIdSchema.parse("grok-media-stream");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "show" }],
      });
      expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
      const first = "![missing](later.png) and `";
      transport.event({ type: "agent.text", messageId: "first", text: first });
      const started = await nextEvent(iterator);
      const update = await nextEvent(iterator);
      expect(started).toMatchObject({ type: "item.started", item: { type: "agentMessage" } });
      expect(update).toMatchObject({
        type: "item.updated",
        update: { type: "text.append", text: first.slice(0, -1) },
      });
      await writeFile(path.join(cwd, "later.png"), "synthetic image");
      transport.event({ type: "agent.text", messageId: "first", text: "later.png`。done" });
      // A new message gets a fresh file-check cache; the earlier message keeps its decision.
      transport.event({
        type: "agent.text",
        messageId: "second",
        text: "![ready](later.png) `unfinished",
      });
      transport.finish();
      const events: HostEvent[] = [started, update];
      for (;;) {
        const output = await nextOutput(iterator);
        if (output.kind !== "event") continue;
        events.push(output.event);
        if (output.event.type === "turn.completed") break;
      }
      const completed = events.flatMap((event) =>
        event.type === "item.completed" && event.snapshot.item.type === "agentMessage"
          ? [event.snapshot.item]
          : [],
      );
      expect(completed.map(({ text }) => text)).toEqual([
        first + "later.png`。done",
        `![ready](${path.join(cwd, "later.png").replaceAll("\\", "/")}) \`unfinished`,
      ]);
      for (const item of completed) {
        expect(
          events
            .flatMap((event) =>
              event.type === "item.updated" &&
              event.itemId === item.itemId &&
              event.update.type === "text.append"
                ? [event.update.text]
                : [],
            )
            .join(""),
        ).toBe(item.text);
      }
    } finally {
      await adapter.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("passes per-Session delegation environment to the ACP transport", async () => {
    const transport = new FakeGrokTransport();
    const createTransport = vi.fn(() => transport);
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-environment",
        createTransport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      environment: {
        CODEXHOST_CLI_PATH: "/opt/codexhost",
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
        CODEXHOST_RUNTIME_TOKEN: "token",
        CODEXHOST_THREAD_ID: "thread-1",
      },
    });
    expect(opened.ok).toBe(true);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          CODEXHOST_CLI_PATH: "/opt/codexhost",
          CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
          CODEXHOST_RUNTIME_TOKEN: "token",
          CODEXHOST_THREAD_ID: "thread-1",
        }),
      }),
    );
    await adapter.close();
  });
  it("reports a single available Grok Model as selectable", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );

    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toMatchObject({
      status: "ready",
      catalog: { models: [{ ref: { id: "grok-4.6" } }] },
      permissionModes: {
        modes: [
          { id: "plan", label: "Plan" },
          { id: "ask", label: "Ask" },
          { id: "auto", label: "Auto" },
          { id: "always-approve", label: "Always approve", dangerous: true },
        ],
        defaultModeId: "ask",
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectPermissionMode: true,
          permissionModeScope: "live",
        },
      },
    });

    await adapter.close();
  });

  it.each(["expiry", "explicit refresh", "different cwd"])(
    "reloads the native Model catalog after %s",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const transport = new FakeGrokTransport();
      const adapter = new GrokAdapter(
        {},
        {
          randomUUID: () => "grok-id",
          createTransport: () => transport,
          fetchCredits: async () => null,
        },
      );
      try {
        const initial = await adapter.inspect({ cwd: "/synthetic" });
        transport.initializeResponse = {
          ...initialize,
          _meta: {
            modelState: {
              currentModelId: "grok-4.7-build-fast",
              availableModels: [{ modelId: "grok-4.7-build-fast", name: "Grok 4.7 Fast" }],
            },
          },
        };
        vi.setSystemTime(29_999);
        expect(await adapter.inspect({ cwd: "/synthetic" })).toEqual(initial);
        if (reason === "expiry") vi.setSystemTime(30_000);
        await expect(
          adapter.inspect({
            cwd: reason === "different cwd" ? "/other" : "/synthetic",
            ...(reason === "explicit refresh" ? { refresh: true } : {}),
          }),
        ).resolves.toMatchObject({
          status: "ready",
          catalog: {
            models: [{ ref: { id: "grok-4.7-build-fast" } }],
            defaultModel: { id: "grok-4.7-build-fast" },
          },
        });
      } finally {
        await adapter.close();
        vi.useRealTimers();
      }
    },
  );

  it("uses always-approve for unattended full-access sessions", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const alwaysApprove = harnessPermissionModeIdSchema.parse("always-approve");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      executionPolicy: "unattended-full-access",
    });
    if (!opened.ok) throw new Error(opened.error.message);

    expect(transport.openCalls).toContainEqual({
      kind: "create",
      permissionModeId: alwaysApprove,
    });
    expect(opened.value.initialState.effectivePermissionModeId).toBe(alwaysApprove);
    await adapter.close();
  });

  it("seeds the native Grok Permission Mode at Session creation", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const auto = harnessPermissionModeIdSchema.parse("auto");
    const alwaysApprove = harnessPermissionModeIdSchema.parse("always-approve");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      permissionModeId: auto,
    });
    if (!opened.ok) throw new Error(opened.error.message);

    expect(transport.openCalls).toContainEqual({ kind: "create", permissionModeId: auto });
    expect(opened.value.initialState.effectivePermissionModeId).toBe(auto);
    expect(opened.value.capabilities.configuration.permissionModeScope).toBe("live");
    expect(transport.setPermissionMode).toHaveBeenCalledWith(auto);
    await expect(
      opened.value.execute({ type: "permissionMode.select", permissionModeId: alwaysApprove }),
    ).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(transport.setPermissionMode).toHaveBeenLastCalledWith(alwaysApprove);
    expect(opened.value.initialState.effectivePermissionModeId).toBe(auto);
    const snapshot = await opened.value.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: { state: { effectivePermissionModeId: alwaysApprove } },
    });

    await adapter.close();
  });

  it.each(["auto", "always-approve"] as const)(
    "restores %s Permission Mode when resuming a Native Session",
    async (permissionMode) => {
      const transport = new FakeGrokTransport();
      const adapter = new GrokAdapter(
        {},
        {
          randomUUID: () => "grok-id",
          createTransport: () => transport,
          fetchCredits: async () => null,
        },
      );
      const permissionModeId = harnessPermissionModeIdSchema.parse(permissionMode);
      const opened = await adapter.open({
        kind: "resume",
        cwd: "/synthetic",
        nativeRef: {
          harnessId: adapter.harnessId,
          nativeSessionId: transport.sessionId,
          formatVersion: 1,
        },
        permissionModeId,
      });
      if (!opened.ok) throw new Error(opened.error.message);

      expect(transport.openCalls).toContainEqual({
        kind: "resume",
        sessionId: transport.sessionId,
        permissionModeId,
      });
      expect(opened.value.initialState.effectivePermissionModeId).toBe(permissionModeId);
      expect(transport.setPermissionMode).toHaveBeenCalledWith(permissionModeId);

      await adapter.close();
    },
  );

  it("publishes permission state only after native confirmation and serializes configuration", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const confirmation = Promise.withResolvers<undefined>();
    transport.setPermissionMode.mockReturnValueOnce(confirmation.promise);
    const events: HostEvent[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs)
        if (output.kind === "event") events.push(output.event);
    })();
    const auto = harnessPermissionModeIdSchema.parse("auto");
    try {
      const selection = session.execute({ type: "permissionMode.select", permissionModeId: auto });
      await Promise.resolve();
      expect(events.filter((e) => e.type === "session.state.changed")).toEqual([]);
      await expect(
        session.execute({ type: "permissionMode.select", permissionModeId: auto }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
      await expect(
        session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("permission-pending"),
          input: [{ type: "text", text: "wait" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
      confirmation.resolve(undefined);
      await expect(selection).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(events.filter((e) => e.type === "session.state.changed")).toMatchObject([
        { state: { effectivePermissionModeId: auto } },
      ]);
    } finally {
      confirmation.resolve(undefined);
      await adapter.close();
      await collecting;
    }
  });

  it("does not publish unconfirmed permissions or accept invalid modes", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    try {
      transport.setPermissionMode.mockRejectedValueOnce(new Error("confirmation failed"));
      await expect(
        session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("auto"),
        }),
      ).resolves.toMatchObject({ ok: false, error: { message: "confirmation failed" } });
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: { state: { effectivePermissionModeId: "ask" } },
      });
      const calls = transport.setPermissionMode.mock.calls.length;
      await expect(
        session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("foreign"),
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      expect(transport.setPermissionMode).toHaveBeenCalledTimes(calls);
    } finally {
      await adapter.close();
    }
  });

  it("does not open a Session when its startup permissions cannot be confirmed", async () => {
    const transport = new FakeGrokTransport();
    transport.setPermissionMode.mockRejectedValue(
      new GrokTransportError("protocolError", "not confirmed"),
    );
    const adapter = new GrokAdapter(
      {},
      {
        createTransport: () => transport,
        randomUUID: () => "grok-id",
        fetchCredits: async () => null,
      },
    );
    await expect(adapter.open({ kind: "create", cwd: "/synthetic" })).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError" },
    });
    expect(transport.close).toHaveBeenCalled();
    await adapter.close();
  });

  it("rejects permission changes during a Turn and does not publish after close", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const mode = harnessPermissionModeIdSchema.parse("auto");
    const events: HostEvent[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs)
        if (output.kind === "event") events.push(output.event);
    })();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("permission-busy"),
        input: [{ type: "text", text: "work" }],
      });
      await expect(
        session.execute({ type: "permissionMode.select", permissionModeId: mode }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
      expect(transport.setPermissionMode).toHaveBeenCalledTimes(1);
      transport.finish();
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.completed")).toBe(true));
      const confirmation = Promise.withResolvers<undefined>();
      transport.setPermissionMode.mockReturnValueOnce(confirmation.promise);
      const selection = session.execute({ type: "permissionMode.select", permissionModeId: mode });
      await session.close();
      confirmation.resolve(undefined);
      await expect(selection).resolves.toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
      expect(
        events.some(
          (e) => e.type === "session.state.changed" && e.state.effectivePermissionModeId === mode,
        ),
      ).toBe(false);
    } finally {
      transport.finish();
      await adapter.close();
      await collecting;
    }
  });

  it("selects Plan through session/set_mode and restores the permission policy on exit", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const plan = harnessPermissionModeIdSchema.parse("plan");
    const alwaysApprove = harnessPermissionModeIdSchema.parse("always-approve");
    try {
      await expect(
        session.execute({ type: "permissionMode.select", permissionModeId: plan }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(transport.setSessionMode).toHaveBeenCalledWith("plan");
      expect(transport.setPermissionMode).toHaveBeenCalledTimes(1);
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: { state: { effectivePermissionModeId: "plan" } },
      });
      await expect(
        session.execute({ type: "permissionMode.select", permissionModeId: alwaysApprove }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(transport.setSessionMode).toHaveBeenLastCalledWith("default");
      expect(transport.setPermissionMode).toHaveBeenLastCalledWith(alwaysApprove);
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: { state: { effectivePermissionModeId: "always-approve" } },
      });
    } finally {
      await adapter.close();
    }
  });

  it("opens a Plan Session without sending Plan as a YOLO policy", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const plan = harnessPermissionModeIdSchema.parse("plan");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      permissionModeId: plan,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.openCalls).toContainEqual({ kind: "create", permissionModeId: plan });
    expect(transport.setSessionMode).toHaveBeenCalledWith("plan");
    expect(transport.setPermissionMode).not.toHaveBeenCalled();
    expect(opened.value.initialState.effectivePermissionModeId).toBe("plan");
    await adapter.close();
  });

  it("resumes a Plan Session without sending Plan as a YOLO policy", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const plan = harnessPermissionModeIdSchema.parse("plan");
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: {
        harnessId: adapter.harnessId,
        nativeSessionId: transport.sessionId,
        formatVersion: 1,
      },
      permissionModeId: plan,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.openCalls).toContainEqual({
      kind: "resume",
      sessionId: transport.sessionId,
      permissionModeId: plan,
    });
    expect(transport.setSessionMode).toHaveBeenCalledWith("plan");
    expect(transport.setPermissionMode).not.toHaveBeenCalled();
    expect(opened.value.initialState.effectivePermissionModeId).toBe("plan");
    await adapter.close();
  });

  it("overlays Plan from the last native session.mode when Host stored Ask", async () => {
    const transport = new FakeGrokTransport();
    transport.replay = [{ type: "session.mode", modeId: "plan" }];
    const { adapter, session } = await openedSession(transport, "resume");
    try {
      expect(session.initialState.effectivePermissionModeId).toBe("plan");
      expect(transport.setPermissionMode).toHaveBeenCalledWith(
        harnessPermissionModeIdSchema.parse("ask"),
      );
      expect(transport.setSessionMode).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("cancels a parked plan approval when no Turn is active", async () => {
    const transport = new FakeGrokTransport();
    const { adapter } = await openedSession(transport);
    try {
      await expect(transport.backgroundPlanApproval()).resolves.toEqual({
        outcome: "cancelled",
      });
    } finally {
      await adapter.close();
    }
  });

  it("passes the requested Model into Grok Session creation", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: harnessModelRefSchema.parse({ id: "grok-4.6" }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.openCalls).toContainEqual({
      kind: "create",
      permissionModeId: "ask",
      modelId: "grok-4.6",
    });
    await adapter.close();
  });

  it("round-trips a native slash Model ID through inspection, creation, and selection", async () => {
    const transport = new FakeGrokTransport();
    transport.initializeResponse = gatewayModelInitialize();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const inspection = await adapter.inspect({ cwd: "/synthetic" });
    if (inspection.status !== "ready") throw new Error("Expected a ready Grok inspection");
    expect(inspection.catalog.models.map(({ ref }) => ref.id)).toEqual(gatewayModelIds);

    const nativeRef = harnessModelRefSchema.parse({ id: nativeGatewayModel });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic", model: nativeRef });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.openCalls).toContainEqual({
      kind: "create",
      permissionModeId: "ask",
      modelId: nativeGatewayModel,
    });
    expect(opened.value.initialState.effectiveModel).toEqual(nativeRef);

    await expect(
      opened.value.execute({
        type: "model.select",
        model: harnessModelRefSchema.parse({ id: gatewayAliasModel }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.setModel).toHaveBeenLastCalledWith(gatewayAliasModel, "high", undefined);
    await expect(
      opened.value.execute({ type: "model.select", model: nativeRef }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.setModel).toHaveBeenLastCalledWith(nativeGatewayModel, "high", 500000);
    await adapter.close();
  });

  it("restores the saved native slash Model when cold resume returns no Model state", async () => {
    const transport = new FakeGrokTransport();
    transport.initializeResponse = gatewayModelInitialize(gatewayAliasModel);
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => "grok-id",
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const model = harnessModelRefSchema.parse({ id: nativeGatewayModel });

    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: "/synthetic",
        nativeRef: {
          harnessId: adapter.harnessId,
          nativeSessionId: transport.sessionId,
          formatVersion: 1,
        },
        model,
      });
      if (!resumed.ok) throw new Error(resumed.error.message);
      expect(transport.setModel).toHaveBeenCalledWith(nativeGatewayModel, "high", 500000);
      expect(resumed.value.initialState.effectiveModel).toEqual(model);
    } finally {
      await adapter.close();
    }
  });

  it("passes user input unchanged without injecting Model identity instructions", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    await session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("turn-identity"),
      input: [{ type: "text", text: "你係咩模型" }],
    });
    expect(transport.lastPromptText).toBe("你係咩模型");
    transport.finish();
    await adapter.close();
  });

  it("keeps Native Turn identity stable across live completion and resume", async () => {
    const liveTransport = new FakeGrokTransport();
    const live = await openedSession(liveTransport);
    const liveIterator = live.session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-stable");

    await live.session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "before" }],
    });
    expect((await nextEvent(liveIterator)).type).toBe("turn.started");
    liveTransport.event({ type: "agent.text", text: "answer", messageId: "agent-1" });
    expect((await nextEvent(liveIterator)).type).toBe("item.started");
    expect((await nextEvent(liveIterator)).type).toBe("item.updated");
    liveTransport.finish();
    const liveItem = await nextEvent(liveIterator);
    if (liveItem.type !== "item.completed") throw new Error("Expected completed Agent Item");
    const completed = await nextEvent(liveIterator);
    if (completed.type !== "turn.completed" || !completed.nativeTurnRef) {
      throw new Error("Live Grok Turn has no Native identity");
    }
    await live.adapter.close();

    const resumedTransport = new FakeGrokTransport();
    resumedTransport.replay = [...liveTransport.replay];
    const resumed = await openedSession(resumedTransport, "resume");
    const snapshot = await resumed.session.readSnapshot();
    if (!snapshot.ok || !snapshot.value.turns[0]) {
      throw new Error("Resumed Grok Snapshot has no Turn");
    }
    expect(snapshot.value.turns[0].nativeTurnRef).toEqual(completed.nativeTurnRef);
    expect(snapshot.value.turns[0].items[0]?.item).toEqual(liveItem.snapshot.item);
    await resumed.adapter.close();
  });

  it("binds the matching prompt when a Loop subagent Turn also persisted", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-with-loop");
    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "send the packet" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.event({ type: "agent.text", text: "Sent to eggbot.", messageId: "agent-1" });
    transport.replay.push(
      {
        type: "user.text",
        text: "send the packet",
        metadata: { eventId: "user-1", promptIndex: 0 },
      },
      { type: "agent.text", text: "Sent to eggbot.", messageId: "agent-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-user", stopReason: "end_turn" },
      {
        type: "user.text",
        text: "<system-reminder> While you were idle, 1 background subagent completed: - [general-purpose] loop</system-reminder>",
        metadata: { promptIndex: 1, hideFromScrollback: true },
      },
      { type: "agent.text", text: "Loop aligned live=stamp=e82e4d0" },
      {
        type: "turn.completed",
        nativeTurnKey: "subagent-completed-loop-1",
        stopReason: "end_turn",
      },
    );
    transport.finishWithoutHistory({
      stopReason: "end_turn",
      _meta: { promptId: "prompt-user" },
    });
    let completed: HostEvent | undefined;
    for (;;) {
      const event = await nextEvent(iterator);
      if (event.type === "turn.completed") {
        completed = event;
        break;
      }
    }
    expect(completed).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "prompt-user" },
      outcome: { status: "succeeded" },
    });
    await expect(session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          { nativeTurnRef: { nativeTurnKey: "prompt-user" } },
          { nativeTurnRef: { nativeTurnKey: "subagent-completed-loop-1" } },
        ],
      },
    });
    await adapter.close();
  });

  it("does not close a user Turn from a Loop completion notification", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-loop-notify");
    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "send the packet" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.backgroundEvent({
      type: "user.text",
      text: "<system-reminder> While you were idle, 1 background subagent completed: - [general-purpose] loop</system-reminder>",
      metadata: { promptIndex: 1, hideFromScrollback: true },
    });
    transport.backgroundEvent({
      type: "agent.text",
      text: "Loop aligned live=stamp=e82e4d0",
      metadata: { promptId: "subagent-completed-loop-1" },
    });
    transport.backgroundEvent({
      type: "turn.completed",
      nativeTurnKey: "subagent-completed-loop-1",
      stopReason: "end_turn",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    transport.event({ type: "agent.text", text: "Sent to eggbot.", messageId: "agent-1" });
    transport.finish({ stopReason: "end_turn", _meta: { promptId: "grok-prompt-1" } });
    let completed: HostEvent | undefined;
    for (;;) {
      const event = await nextEvent(iterator);
      if (event.type === "turn.completed") {
        completed = event;
        break;
      }
    }
    expect(completed).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "grok-prompt-1" },
      outcome: { status: "succeeded" },
    });
    await adapter.close();
  });

  it.each([
    { withMessageIds: true, withTool: false },
    { withMessageIds: true, withTool: true },
    { withMessageIds: false, withTool: true },
  ])(
    "keeps streamed text Item identities when history is loaded ($withMessageIds, $withTool)",
    async ({ withMessageIds, withTool }) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-live-history"),
        input: [{ type: "text", text: "Repeat the answer in two separate messages." }],
      });
      const identity = (id: string) => (withMessageIds ? { messageId: id } : {});
      transport.event({ type: "agent.thought", text: "checking", ...identity("a") });
      transport.event({ type: "agent.text", text: "same ", ...identity("a") });
      transport.event({ type: "agent.text", text: "answer", ...identity("a") });
      if (withTool) {
        transport.event({ type: "tool.call", callId: "tool", title: "Check", status: "completed" });
      }
      transport.event({ type: "agent.text", text: "same answer", ...identity("b") });
      transport.finish();
      if (withTool) {
        // Native saved history may omit the optional IDs attached to streamed chunks.
        transport.replay = transport.replay.map((event) => {
          if (event.type !== "agent.text" && event.type !== "agent.thought") return event;
          const saved = { ...event };
          delete saved.messageId;
          return saved;
        });
      }

      const live: Array<{ itemId: string; type: string; text: string }> = [];
      for (;;) {
        const event = await nextEvent(iterator);
        if (event.type === "item.completed") {
          const item = event.snapshot.item;
          if (item.type === "agentMessage" || item.type === "reasoning") live.push(item);
        }
        if (event.type === "turn.completed") break;
      }
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok || !snapshot.value.turns[0]) throw new Error("Expected history snapshot");
      const history = snapshot.value.turns[0].items
        .map(({ item }) => item)
        .filter((item) => item.type === "agentMessage" || item.type === "reasoning");
      expect(history).toEqual(live);
      // Desktop upserts live completions by ID after hydrating saved history.
      const visible = new Map<string, { type: string }>(history.map((item) => [item.itemId, item]));
      for (const item of live) visible.set(item.itemId, item);
      expect([...visible.values()].filter((item) => item.type === "agentMessage")).toHaveLength(2);
      await adapter.close();
    },
  );

  it("omits background-task control records without shifting persisted Turn identities", async () => {
    const transport = new FakeGrokTransport();
    transport.replay = [
      {
        type: "user.text",
        text: "first",
        metadata: { eventId: "grok-session-user-1" },
      },
      { type: "agent.text", text: "answer-1", messageId: "agent-1" },
      {
        type: "turn.completed",
        nativeTurnKey: "grok-prompt-1",
        stopReason: "end_turn",
      },
      {
        type: "user.text",
        text: '<system-reminder>\nBackground task "call-1" completed.\n</system-reminder>',
        metadata: { eventId: "grok-session-user-bg" },
      },
      {
        type: "turn.completed",
        nativeTurnKey: "task-completed-call-1",
        stopReason: "end_turn",
      },
      {
        type: "user.text",
        text: "second",
        metadata: { eventId: "grok-session-user-2" },
      },
      { type: "agent.text", text: "answer-2", messageId: "agent-2" },
      {
        type: "turn.completed",
        nativeTurnKey: "grok-prompt-2",
        stopReason: "end_turn",
      },
      {
        type: "user.text",
        text: "third",
        metadata: { eventId: "grok-session-user-3" },
      },
      { type: "agent.text", text: "answer-3", messageId: "agent-3" },
      {
        type: "turn.completed",
        nativeTurnKey: "grok-prompt-3",
        stopReason: "end_turn",
      },
    ];
    const known = [
      nativeTurnRefSchema.parse({
        harnessId: "grok",
        nativeSessionId: transport.sessionId,
        nativeTurnKey: "grok-prompt-1",
        formatVersion: 1,
      }),
      nativeTurnRefSchema.parse({
        harnessId: "grok",
        nativeSessionId: transport.sessionId,
        nativeTurnKey: "grok-prompt-2",
        formatVersion: 1,
      }),
    ];
    const { adapter, session } = await openedSession(transport, "resume", known);
    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: known[0],
            input: [{ type: "text", text: "first" }],
          },
          {
            nativeTurnRef: known[1],
            input: [{ type: "text", text: "second" }],
          },
          {
            nativeTurnRef: {
              nativeTurnKey: "grok-prompt-3",
            },
            input: [{ type: "text", text: "third" }],
          },
        ],
      },
    });
    await adapter.close();
  });

  it("projects Thinking, Tool, Approval, Text, Usage, and terminal in order", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-1");

    await expect(
      session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "test" }] }),
    ).resolves.toEqual({ ok: true, value: { turnId } });
    expect((await nextEvent(iterator)).type).toBe("turn.started");

    transport.event({ type: "agent.thought", text: "checking", messageId: "message-1" });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect((await nextEvent(iterator)).type).toBe("item.updated");

    transport.event({
      type: "tool.call",
      callId: "tool-1",
      title: "Run tests",
      name: "bash",
      rawInput: { command: "npm test" },
      status: "in_progress",
    });
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "commandExecution", command: "npm test", cwd: resolve("/synthetic") },
    });

    const permission = transport.permission();
    const interactionOutput = await nextOutput(iterator);
    if (interactionOutput.kind !== "interaction") throw new Error("Expected Grok Approval");
    expect(interactionOutput.interaction).toMatchObject({
      type: "approval",
      title: "Run tests",
      actions: [
        { id: "allow-once", effect: "allowOnce" },
        { id: "deny", effect: "deny" },
      ],
    });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interactionOutput.interaction.interactionId,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "native-allow" },
    });
    expect((await nextEvent(iterator)).type).toBe("interaction.closed");

    transport.event({
      type: "tool.update",
      callId: "tool-1",
      status: "completed",
      rawOutput: "passed",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "output.append", text: "passed" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "commandExecution", command: "npm test", output: "passed" },
        outcome: { status: "succeeded" },
      },
    });
    transport.event({ type: "agent.text", text: "done", messageId: "message-2" });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect((await nextEvent(iterator)).type).toBe("item.updated");
    transport.finish({
      stopReason: "end_turn",
      usage: { totalTokens: 8, inputTokens: 5, outputTokens: 3 },
    });
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      usage: { totalTokens: 8, inputTokens: 5, outputTokens: 3 },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });

    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            items: [
              { item: { type: "reasoning", text: "checking" } },
              {
                item: { type: "commandExecution", command: "npm test", output: "passed" },
                outcome: { status: "succeeded" },
              },
              { item: { type: "agentMessage", text: "done" } },
            ],
          },
        ],
      },
    });
    await adapter.close();
  });

  it("projects only actionable Grok Approval options", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-grok-approval-options");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "run" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");

    const permission = transport.permission([
      { optionId: "always-allow", name: "Always approve everything", kind: "allow_always" },
      { optionId: "allow-command", name: "Always allow this command", kind: "allow_always" },
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-always", name: "Never allow this command", kind: "reject_always" },
      { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
    ]);
    const output = await nextOutput(iterator);
    if (output.kind !== "interaction" || output.interaction.type !== "approval") {
      throw new Error("Expected Grok Approval");
    }
    expect(output.interaction.actions).toEqual([
      { id: "allow-once", label: "Allow once", effect: "allowOnce" },
      { id: "allow-always", label: "Always allow", effect: "allowAlways" },
      { id: "deny", label: "Deny", effect: "deny" },
    ]);

    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: output.interaction.interactionId,
        response: { type: "approval", actionId: "allow-always" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-command" },
    });

    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it.each([false, true])(
    "routes native questions through the public Session after permission resolution=%s",
    async (permissionResolved) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      try {
        await session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("question-turn"),
          input: [{ type: "text", text: "Ask me" }],
        });
        expect((await nextEvent(iterator)).type).toBe("turn.started");
        if (permissionResolved)
          transport.event({ type: "interaction.resolved", toolCallId: "native-question" });
        const timeout = {
          deadlineUnixMs: Date.now() + 120000,
          action: "recommended" as const,
          resetOnActivity: true,
        };
        const reset = vi.fn(async () => timeout);
        Object.assign(transport, { questionActivity: reset });
        const answer = transport.question(timeout);
        const output = await nextOutput(iterator);
        if (output.kind !== "interaction" || output.interaction.type !== "question")
          throw new Error("Expected Question");
        expect(await session.questionActivity?.(output.interaction.interactionId)).toEqual({
          ok: true,
          value: timeout,
        });
        expect(reset).toHaveBeenCalledWith("native-question");
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId: output.interaction.interactionId,
            response: { type: "approval", actionId: "allow-once" },
          }),
        ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId: output.interaction.interactionId,
            response: { type: "question", answers: { q0: ["Alpha"] } },
          }),
        ).toMatchObject({ ok: true });
        await expect(answer).resolves.toEqual({
          outcome: "accepted",
          answers: { "Which letter?": ["Alpha"] },
        });
        expect(await nextEvent(iterator)).toMatchObject({
          type: "interaction.closed",
          reason: "responded",
        });
        transport.finish();
        while ((await nextEvent(iterator)).type !== "turn.completed") {
          /* drain native settlement */
        }
      } finally {
        await adapter.close();
      }
    },
  );

  it.each(["withdraw", "cancel", "close", "finish", "fault"] as const)(
    "closes native questions once on %s and rejects a late answer",
    async (action) => {
      const transport = new FakeGrokTransport();
      let fault: ((error: GrokTransportError) => void) | undefined;
      const adapter = new GrokAdapter(
        { closeTimeoutMs: 5 },
        {
          randomUUID: (() => {
            let id = 0;
            return () => `question-${++id}`;
          })(),
          createTransport: (options) => {
            fault = options.onFault;
            return transport;
          },
          fetchCredits: async () => null,
        },
      );
      try {
        const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
        if (!opened.ok) throw new Error(opened.error.message);
        const session = opened.value;
        const iterator = session.outputs[Symbol.asyncIterator]();
        const turnId = hostTurnIdSchema.parse("question-turn");
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "Ask me" }],
        });
        await nextEvent(iterator);
        const answer = transport.question();
        const output = await nextOutput(iterator);
        if (output.kind !== "interaction") throw new Error("Expected Question");
        if (action === "withdraw")
          transport.event({ type: "interaction.resolved", toolCallId: "native-question" });
        else if (action === "cancel") await session.execute({ type: "turn.cancel", turnId });
        else if (action === "close") await session.close();
        else if (action === "fault")
          fault?.(new GrokTransportError("processExited", "synthetic fault"));
        else transport.finish();
        await expect(answer).resolves.toEqual({ outcome: "cancelled" });
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId: output.interaction.interactionId,
            response: { type: "question", answers: { q0: ["Alpha"] } },
          }),
        ).toMatchObject({ ok: false });
        const events: HostEvent[] = [];
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          if (next.value.kind === "event") events.push(next.value.event);
          if (action === "withdraw" || action === "cancel") {
            transport.finish();
          }
          if (next.value.kind === "event" && next.value.event.type === "turn.completed") break;
        }
        expect(events.filter((event) => event.type === "interaction.closed")).toHaveLength(1);
      } finally {
        await adapter.close();
      }
    },
  );

  it("projects Clock MCP elicitation as allow-once/deny and accepts with empty content", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-elicit-clock");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "open clock" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");

    const elicit = transport.elicit();
    const output = await nextOutput(iterator);
    if (output.kind !== "interaction" || output.interaction.type !== "approval") {
      throw new Error("Expected Grok MCP elicitation Approval");
    }
    expect(output.interaction.actions).toEqual([
      { id: "allow-once", label: "Allow once", effect: "allowOnce" },
      { id: "deny", label: "Deny", effect: "deny" },
    ]);
    expect(output.interaction.title).toContain("cua_repl");
    expect(output.interaction.title).toContain("Clock");
    expect(output.interaction.description).toBe(GROK_CLOCK_ELICIT_FIXTURE.message);

    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: output.interaction.interactionId,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    await expect(elicit).resolves.toEqual(grokMcpElicitAccept());
    expect((await nextEvent(iterator)).type).toBe("interaction.closed");

    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("maps Always allow of persist-capable MCP elicitation to scalar persist always", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-elicit-always");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "open clock" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    const elicit = transport.elicit({
      ...GROK_CLOCK_ELICIT_PERSIST_FIXTURE,
      sessionId: transport.sessionId,
    });
    const output = await nextOutput(iterator);
    if (output.kind !== "interaction" || output.interaction.type !== "approval") {
      throw new Error("Expected persist-capable Grok MCP elicitation");
    }
    expect(output.interaction.actions.map(({ effect }) => effect)).toEqual([
      "allowOnce",
      "allowAlways",
      "deny",
    ]);
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: output.interaction.interactionId,
        response: { type: "approval", actionId: "allow-always" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    await expect(elicit).resolves.toEqual(grokMcpElicitAccept("always"));
    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("maps Desktop deny of MCP elicitation to native decline", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-elicit-deny");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "open clock" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    const elicit = transport.elicit();
    const output = await nextOutput(iterator);
    if (output.kind !== "interaction") throw new Error("Expected Grok MCP elicitation Approval");
    await session.execute({
      type: "interaction.respond",
      interactionId: output.interaction.interactionId,
      response: { type: "approval", actionId: "deny" },
    });
    await expect(elicit).resolves.toEqual(grokMcpElicitDecline());
    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("cancels MCP elicitation on native interaction_resolved and ignores a late Desktop answer", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-elicit-withdraw");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "open clock" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    const elicit = transport.elicit({
      ...GROK_CLOCK_ELICIT_FIXTURE,
      sessionId: transport.sessionId,
      toolCallId: "elicit-clock-withdraw",
    });
    const output = await nextOutput(iterator);
    if (output.kind !== "interaction") throw new Error("Expected Grok MCP elicitation Approval");
    transport.event({ type: "interaction.resolved", toolCallId: "elicit-clock-withdraw" });
    await expect(elicit).resolves.toEqual(grokMcpElicitCancel());
    expect((await nextEvent(iterator)).type).toBe("interaction.closed");
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: output.interaction.interactionId,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toMatchObject({ ok: false });
    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("keeps MCP elicitation distinct from tool permission response shape", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-elicit-vs-permission");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "run" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    const elicit = transport.elicit();
    const elicitOutput = await nextOutput(iterator);
    if (elicitOutput.kind !== "interaction") throw new Error("Expected elicitation");
    expect(elicitOutput.interaction).toMatchObject({
      type: "approval",
      actions: [
        { id: "allow-once", effect: "allowOnce" },
        { id: "deny", effect: "deny" },
      ],
    });
    const permission = transport.permission();
    const permissionOutput = await nextOutput(iterator);
    if (
      permissionOutput.kind !== "interaction" ||
      permissionOutput.interaction.type !== "approval"
    ) {
      throw new Error("Expected tool permission");
    }
    expect(permissionOutput.interaction.actions.map(({ effect }) => effect)).toEqual([
      "allowOnce",
      "deny",
    ]);
    await session.execute({
      type: "interaction.respond",
      interactionId: elicitOutput.interaction.interactionId,
      response: { type: "approval", actionId: "allow-once" },
    });
    await expect(elicit).resolves.toEqual(grokMcpElicitAccept());
    await session.execute({
      type: "interaction.respond",
      interactionId: permissionOutput.interaction.interactionId,
      response: { type: "approval", actionId: "allow-once" },
    });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "native-allow" },
    });
    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("projects Generic Tool arguments and readable results, including raw_output-only tools", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-generic-tools");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "inspect" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.event({
      type: "tool.call",
      callId: "read-1",
      title: "Read a.txt",
      name: "read_file",
      rawInput: { target_file: "/synthetic/a.txt" },
      status: "in_progress",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "toolExecution",
        toolName: "read_file",
        arguments: { target_file: "/synthetic/a.txt" },
      },
    });
    transport.event({
      type: "tool.update",
      callId: "read-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file body" } }],
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: {
        type: "output.replace",
        output: { content: [{ type: "text", text: "file body" }] },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "toolExecution",
          output: { content: [{ type: "text", text: "file body" }] },
        },
        outcome: { status: "succeeded" },
      },
    });
    transport.event({
      type: "tool.call",
      callId: "list-1",
      title: "List /synthetic",
      name: "list_dir",
      rawInput: { target_directory: "/synthetic" },
      status: "in_progress",
    });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transport.event({
      type: "tool.update",
      callId: "list-1",
      status: "completed",
      rawOutput: { type: "ListDir", content: "a.ts\nb.ts" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: {
        type: "output.replace",
        output: { content: [{ type: "text", text: "a.ts\nb.ts" }] },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "toolExecution", toolName: "list_dir" },
        outcome: { status: "succeeded" },
      },
    });
    transport.finish();
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });

    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            items: [
              {
                item: {
                  type: "toolExecution",
                  toolName: "read_file",
                  output: { content: [{ type: "text", text: "file body" }] },
                },
              },
              {
                item: {
                  type: "toolExecution",
                  toolName: "list_dir",
                  output: { content: [{ type: "text", text: "a.ts\nb.ts" }] },
                },
              },
            ],
          },
        ],
      },
    });
    await adapter.close();
  });

  it("projects only successful terminal ACP Diff Content and restores it from history", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-file-change");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "edit" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.event({
      type: "tool.call",
      callId: "edit-1",
      title: "Edit sample.txt",
      name: "search_replace",
      status: "in_progress",
      rawInput: { file_path: "/synthetic/sample.txt" },
    });
    expect((await nextEvent(iterator)).type).toBe("item.started");

    transport.event({
      type: "tool.update",
      callId: "edit-1",
      kind: "edit",
      content: [
        {
          type: "diff",
          path: "/synthetic/sample.txt",
          oldText: "",
          newText: "final\n",
        },
      ],
    });
    transport.event({
      type: "tool.update",
      callId: "edit-1",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "/synthetic/sample.txt",
          oldText: "before\n",
          newText: "final\n",
        },
      ],
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "toolExecution" }, outcome: { status: "succeeded" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "fileChange",
        changes: [
          {
            path: "sample.txt",
            kind: "update",
            unifiedDiff: expect.stringMatching(/-before[\s\S]*\+final/u),
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "fileChange" }, outcome: { status: "succeeded" } },
    });
    transport.finish();
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });

    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            items: [
              { item: { type: "toolExecution" }, outcome: { status: "succeeded" } },
              {
                item: {
                  type: "fileChange",
                  changes: [
                    {
                      path: "sample.txt",
                      kind: "update",
                      unifiedDiff: expect.stringMatching(/-before[\s\S]*\+final/u),
                    },
                  ],
                },
                outcome: { status: "succeeded" },
              },
            ],
          },
        ],
      },
    });
    await adapter.close();
  });

  it("projects ImageGen files as generatedImage items and restores them from history", async () => {
    const imageRoot = await mkdtemp(path.join(os.tmpdir(), "codexhost-grok-image-"));
    const imagePath = path.join(imageRoot, "1.jpg");
    await writeFile(imagePath, "jpeg");
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-generated-image");
    try {
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "draw" }],
      });
      expect((await nextEvent(iterator)).type).toBe("turn.started");
      transport.event({
        type: "tool.call",
        callId: "img-1",
        title: "image_gen",
        name: "image_gen",
        status: "in_progress",
        rawInput: { prompt: "cat" },
      });
      expect((await nextEvent(iterator)).type).toBe("item.started");
      transport.event({
        type: "tool.update",
        callId: "img-1",
        status: "completed",
        rawOutput: {
          type: "ImageGen",
          path: imagePath,
          filename: "1.jpg",
          session_folder: "images",
        },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { item: { type: "toolExecution" }, outcome: { status: "succeeded" } },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.started",
        item: {
          type: "generatedImage",
          savedPath: imagePath,
          revisedPrompt: "1.jpg",
        },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { item: { type: "generatedImage" }, outcome: { status: "succeeded" } },
      });
      transport.finish();
      expect(await nextEvent(iterator)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
    } finally {
      await adapter.close();
      await rm(imageRoot, { recursive: true, force: true });
    }
  });

  it("keeps failed terminal ACP Diff Content Tool-only", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-failed-file-change");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "edit" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.event({
      type: "tool.call",
      callId: "edit-1",
      title: "Edit sample.txt",
      status: "in_progress",
    });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transport.event({
      type: "tool.update",
      callId: "edit-1",
      status: "failed",
      content: [
        {
          type: "diff",
          path: "/synthetic/sample.txt",
          oldText: "before\n",
          newText: "after\n",
        },
      ],
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "toolExecution" }, outcome: { status: "failed" } },
    });
    transport.finish();
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed" });

    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            items: [{ item: { type: "toolExecution" }, outcome: { status: "failed" } }],
          },
        ],
      },
    });
    await adapter.close();
  });

  it("publishes Grok turn_completed Usage without dropping context", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-usage");

    await expect(
      session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "test" }] }),
    ).resolves.toEqual({ ok: true, value: { turnId } });
    expect((await nextEvent(iterator)).type).toBe("turn.started");

    transport.event({
      type: "agent.text",
      text: "working",
      messageId: "message-1",
      metadata: { totalTokens: 7734 },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: turnId,
      usage: { contextUsedTokens: 7734, contextWindowTokens: 500000 },
    });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect((await nextEvent(iterator)).type).toBe("item.updated");

    transport.event({
      type: "turn.completed",
      nativeTurnKey: "grok-prompt-1",
      stopReason: "end_turn",
      usage: {
        inputTokens: 330555,
        outputTokens: 3737,
        totalTokens: 334292,
        cachedReadTokens: 296448,
        cacheCreationTokens: 0,
        reasoningTokens: 2189,
        modelCalls: 9,
        apiDurationMs: 82160,
        costUsdTicks: 2388600000,
        numTurns: 9,
      },
    });
    transport.finish();
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      usage: {
        contextUsedTokens: 7734,
        contextWindowTokens: 500000,
        inputTokens: 330555,
        outputTokens: 3737,
        totalTokens: 334292,
        cachedInputTokens: 296448,
        cacheWriteInputTokens: 0,
        reasoningOutputTokens: 2189,
        totalCostUsd: 0.23886,
        sessionCacheUsage: { inputTokens: 330555, cachedInputTokens: 296448 },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await adapter.close();
  });

  it("keeps native costs without publishing API-derived speeds across Turns", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      for (const [index, duration] of [19057, 0].entries()) {
        const turnId = hostTurnIdSchema.parse(`api-speed-${index}`);
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "test" }],
        });
        expect((await nextEvent(iterator)).type).toBe("turn.started");
        transport.finish(
          { stopReason: "end_turn" },
          {
            inputTokens: 78636,
            outputTokens: 1571,
            totalTokens: 80207,
            cachedReadTokens: 23680,
            cacheCreationTokens: 0,
            reasoningTokens: 925,
            modelCalls: 3,
            apiDurationMs: duration,
            costUsdTicks: 992010400,
          },
        );
        const events: HostEvent[] = [];
        for (;;) {
          const event = await nextEvent(iterator);
          events.push(event);
          if (event.type === "turn.completed") break;
        }
        const usage = events.find((e) => e.type === "session.usage.changed")?.usage;
        expect(usage?.apiOutputTokensPerSecond).toBeUndefined();
        expect(usage?.totalCostUsd).toBeCloseTo(0.09920104 * (index + 1), 8);
        expect(usage?.outputTokensPerSecond).toBeUndefined();
        expect(events.some((e) => e.type === "usage.history" || e.type === "usage.request")).toBe(
          false,
        );
      }
    } finally {
      await adapter.close();
    }
  });

  it("preserves usage and publishes text-window TPS when native reasoning is not streamed", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      const turnId = hostTurnIdSchema.parse("unstreamed-thinking");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "test" }],
      });
      clock.mockReturnValue(22000);
      transport.event({
        type: "agent.text",
        text: "answer",
        metadata: { promptId: "grok-prompt-1", streamStartMs: 1000 },
      });
      clock.mockReturnValue(24000);
      transport.event({
        type: "response.completed",
        usage: {
          input_tokens: 26222,
          output_tokens: 104,
          reasoning_tokens: 54,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });
      transport.finish(
        { stopReason: "end_turn" },
        {
          inputTokens: 26222,
          outputTokens: 104,
          reasoningTokens: 54,
          cachedReadTokens: 0,
          cacheCreationTokens: 0,
          costUsdTicks: 100000000,
          modelCalls: 1,
        },
      );
      const events: HostEvent[] = [];
      for (;;) {
        const event = await nextEvent(iterator);
        events.push(event);
        if (event.type === "turn.completed") break;
      }
      const snapshots = events.filter((event) => event.type === "session.usage.changed");
      expect(snapshots.length).toBeGreaterThan(0);
      expect(snapshots.at(-1)?.usage).toMatchObject({
        inputTokens: 26222,
        outputTokens: 104,
        reasoningOutputTokens: 54,
        outputTokensPerSecond: 25,
        totalCostUsd: 0.01,
        sessionCacheUsage: { inputTokens: 26222, cachedInputTokens: 0 },
      });
    } finally {
      await adapter.close();
      clock.mockRestore();
    }
  });

  it.each(["create", "resume"] as const)(
    "selects native 500K on %s and keeps model changes at 500K",
    async (kind) => {
      const transport = new FakeGrokTransport();
      const ids = ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"];
      transport.initializeResponse = {
        ...initialize,
        _meta: {
          modelState: {
            currentModelId: ids[0],
            availableModels: ids.map((id) => ({
              modelId: id,
              name: id,
              _meta: {
                totalContextTokens: 256000,
                contextWindows: [256000, 500000],
                reasoningEffort: "high",
                reasoningEfforts: [{ id: "high", label: "High" }],
              },
            })),
          },
        },
      };
      transport.signals = { contextTokensUsed: 123, contextWindowTokens: 256000 };
      const { adapter, session } = await openedSession(transport, kind);
      const events: HostEvent[] = [];
      const collecting = (async () => {
        for await (const out of session.outputs) if (out.kind === "event") events.push(out.event);
      })();
      try {
        expect(transport.setModel).toHaveBeenCalledExactlyOnceWith(ids[0], "high", 500000);
        expect(session.initialUsage?.contextWindowTokens).toBe(
          kind === "resume" ? 500000 : undefined,
        );
        if (kind === "resume") expect(session.initialUsage?.contextUsedTokens).toBe(123);
        for (const id of ids) {
          expect(
            (
              await session.execute({
                type: "model.select",
                model: harnessModelRefSchema.parse({ id }),
              })
            ).ok,
          ).toBe(true);
          expect(transport.setModel).toHaveBeenLastCalledWith(id, "high", 500000);
        }
        await session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("large-context"),
          input: [{ type: "text", text: "test" }],
        });
        transport.event({ type: "agent.text", text: "test", metadata: { totalTokens: 1000 } });
        await vi.waitFor(() =>
          expect(events.findLast((e) => e.type === "session.usage.changed")?.usage).toMatchObject({
            contextUsedTokens: 1000,
            contextWindowTokens: 500000,
          }),
        );
      } finally {
        transport.finish();
        await adapter.close();
        await collecting;
      }
    },
  );

  it.each([false, true])(
    "does not force an unsupported window or report a rejected selection (supports500K=%s)",
    async (supports500K) => {
      const transport = new FakeGrokTransport();
      transport.initializeResponse = {
        ...initialize,
        _meta: {
          modelState: {
            currentModelId: "fixture",
            availableModels: [
              {
                modelId: "fixture",
                name: "Fixture",
                _meta: {
                  totalContextTokens: 256000,
                  contextWindows: supports500K ? [256000, 500000] : [256000],
                },
              },
            ],
          },
        },
      };
      if (supports500K) {
        transport.setModel.mockRejectedValueOnce(new Error("Window rejected"));
        await expect(openedSession(transport)).rejects.toThrow("Window rejected");
        expect(transport.close).toHaveBeenCalled();
      } else {
        const { adapter, session } = await openedSession(transport);
        try {
          expect(transport.setModel).not.toHaveBeenCalled();
          expect(session.initialUsage).toBeNull();
        } finally {
          await adapter.close();
        }
      }
    },
  );

  it.each(["create", "resume"] as const)(
    "refreshes native fees per response across Turns after %s",
    async (kind) => {
      const transport = new FakeGrokTransport();
      const baseline = kind === "resume" ? 0.05 : 0;
      if (kind === "resume")
        transport.replay = [
          { type: "user.text", text: "past", metadata: { eventId: "past-user" } },
          {
            type: "turn.completed",
            nativeTurnKey: "past",
            stopReason: "end_turn",
            usage: { costUsdTicks: 500000000 },
          },
        ];
      transport.getUsage
        .mockResolvedValueOnce({ costUsdTicks: 100000000 })
        .mockResolvedValueOnce({ costUsdTicks: 300000000 })
        .mockResolvedValueOnce({ costUsdTicks: 500000000 });
      const { adapter, session } = await openedSession(transport, kind);
      const events: HostEvent[] = [];
      const collecting = (async () => {
        for await (const out of session.outputs) if (out.kind === "event") events.push(out.event);
      })();
      const lastCost = () =>
        events.findLast((e) => e.type === "session.usage.changed")?.usage?.totalCostUsd;
      try {
        expect(transport.getUsage).not.toHaveBeenCalled(); // No live refresh for replay.
        for (const turn of [1, 2]) {
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse(`cost-${turn}`),
            input: [{ type: "text", text: "test" }],
          });
          transport.event({
            type: "response.completed",
            messageId: `cost-response-${turn}`,
            usage: nativeResponseUsage,
          });
          await vi.waitFor(() =>
            expect(lastCost()).toBeCloseTo(baseline + (turn === 1 ? 0.01 : 0.05)),
          );
          expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(turn - 1);
          if (turn === 1) {
            transport.event({
              type: "response.completed",
              messageId: "cost-response-1",
              usage: nativeResponseUsage,
            });
            expect(transport.getUsage).toHaveBeenCalledTimes(1);
            transport.event({
              type: "response.completed",
              messageId: "cost-response-next",
              usage: nativeResponseUsage,
            });
            await vi.waitFor(() => expect(lastCost()).toBeCloseTo(baseline + 0.03));
          }
          transport.finish(
            { stopReason: "end_turn" },
            { costUsdTicks: turn === 1 ? 300000000 : 200000000 },
          );
          await vi.waitFor(() =>
            expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(turn),
          );
          expect(lastCost()).toBeCloseTo(baseline + (turn === 1 ? 0.03 : 0.05));
        }
        expect(transport.getUsage).toHaveBeenCalledTimes(3);
        expect(events.some((e) => e.type === "usage.request" || e.type === "usage.history")).toBe(
          false,
        );
      } finally {
        transport.finish();
        await adapter.close();
        await collecting;
      }
    },
  );

  it("ignores out-of-order and post-settlement native fee responses", async () => {
    const transport = new FakeGrokTransport();
    const old = Promise.withResolvers<unknown>();
    const late = Promise.withResolvers<unknown>();
    transport.getUsage
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ costUsdTicks: 300000000 })
      .mockReturnValueOnce(late.promise);
    const { adapter, session } = await openedSession(transport);
    const events: HostEvent[] = [];
    const collecting = (async () => {
      for await (const out of session.outputs) if (out.kind === "event") events.push(out.event);
    })();
    const lastCost = () =>
      events.findLast((e) => e.type === "session.usage.changed")?.usage?.totalCostUsd;
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("cost-race"),
        input: [{ type: "text", text: "test" }],
      });
      transport.event({ type: "response.completed", usage: nativeResponseUsage });
      transport.event({ type: "response.completed", usage: nativeResponseUsage });
      await vi.waitFor(() => expect(lastCost()).toBe(0.03));
      old.resolve({ costUsdTicks: 100000000 });
      await new Promise(setImmediate);
      expect(lastCost()).toBe(0.03);
      transport.event({ type: "response.completed", usage: nativeResponseUsage });
      transport.finish({ stopReason: "end_turn" }, { costUsdTicks: 500000000 });
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.completed")).toBe(true));
      // The old Turn's query must not overwrite settlement or the next Turn.
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("cost-next"),
        input: [{ type: "text", text: "test" }],
      });
      late.resolve({ costUsdTicks: 400000000 });
      await new Promise(setImmediate);
      expect(lastCost()).toBe(0.05);
    } finally {
      old.resolve(undefined);
      late.resolve(undefined);
      transport.finish();
      await adapter.close();
      await collecting;
    }
  });

  it("falls back to native Turn fees when live usage queries fail", async () => {
    const transport = new FakeGrokTransport();
    transport.getUsage.mockRejectedValue(new Error("Method not found"));
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("cost-unavailable"),
        input: [{ type: "text", text: "test" }],
      });
      transport.event({ type: "response.completed", usage: nativeResponseUsage });
      await Promise.resolve();
      expect(transport.getUsage).toHaveBeenCalledTimes(1);
      transport.finish({ stopReason: "end_turn" }, { costUsdTicks: 200000000 });
      const events: HostEvent[] = [];
      for (;;) {
        const event = await nextEvent(iterator);
        events.push(event);
        if (event.type === "turn.completed") break;
      }
      expect(events.findLast((e) => e.type === "session.usage.changed")?.usage?.totalCostUsd).toBe(
        0.02,
      );
      expect(events.some((e) => e.type === "session.faulted")).toBe(false);
    } finally {
      transport.finish();
      await adapter.close();
    }
  });

  it("publishes TPS when a thinking/tool request is followed by a text-only answer", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      const turnId = hostTurnIdSchema.parse("mixed-thinking");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "test" }],
      });
      const metadata = { promptId: "grok-prompt-1", streamStartMs: 1 };
      transport.event({ type: "agent.thought", text: "thinking", metadata });
      clock.mockReturnValue(2000);
      transport.event({
        type: "response.completed",
        messageId: "one",
        usage: {
          input_tokens: 16000,
          cache_read_input_tokens: 10000,
          cache_creation_input_tokens: 0,
          output_tokens: 202,
          reasoning_tokens: 131,
        },
      });
      // The first request's metrics arrive while the Turn is still running, before tools.
      for (;;) {
        const event = await nextEvent(iterator);
        expect(event.type).not.toBe("turn.completed");
        if (event.type === "session.usage.changed") {
          expect(event.usage).toMatchObject({
            inputTokens: 26000,
            outputTokens: 202,
            outputTokensPerSecond: 202,
            cacheHitRatePercent: (10000 / 26000) * 100,
            sessionCacheUsage: { inputTokens: 26000, cachedInputTokens: 10000 },
          });
          break;
        }
      }
      transport.event({ type: "tool.call", callId: "tool", title: "Fixture", metadata });
      clock.mockReturnValue(9000);
      transport.event({ type: "tool.update", callId: "tool", status: "completed" });
      clock.mockReturnValue(10000);
      transport.event({
        type: "agent.text",
        text: "answer",
        metadata: { ...metadata, streamStartMs: 2 },
      });
      clock.mockReturnValue(11000);
      transport.event({
        type: "response.completed",
        messageId: "two",
        usage: {
          input_tokens: 10783,
          cache_read_input_tokens: 15000,
          cache_creation_input_tokens: 0,
          output_tokens: 25,
          reasoning_tokens: 0,
        },
      });
      transport.finish(
        { stopReason: "end_turn" },
        {
          inputTokens: 51783,
          cachedReadTokens: 25000,
          outputTokens: 227,
          reasoningTokens: 131,
          modelCalls: 2,
          costUsdTicks: 226848000,
        },
      );
      const events: HostEvent[] = [];
      for (;;) {
        const event = await nextEvent(iterator);
        events.push(event);
        if (event.type === "turn.completed") break;
      }
      expect(events.findLast((e) => e.type === "session.usage.changed")?.usage).toMatchObject({
        outputTokensPerSecond: 113.5,
        outputTokens: 227,
        reasoningOutputTokens: 131,
        totalCostUsd: 0.0226848,
        cacheHitRatePercent: (15000 / 25783) * 100,
        sessionCacheUsage: { inputTokens: 51783, cachedInputTokens: 25000 },
      });
    } finally {
      await adapter.close();
      clock.mockRestore();
    }
  });

  it.each(["untimed", "cancelled", "missing-usage", "cancelled-after-response"] as const)(
    "publishes live TPS without repricing, then clears it on a %s Turn",
    async (next) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      const nativeUsage = {
        inputTokens: 100,
        outputTokens: 60,
        reasoningTokens: 10,
        modelCalls: 1,
        apiDurationMs: 9000,
        costUsdTicks: 100000000,
      };
      try {
        for (const index of [1, 2]) {
          const turnId = hostTurnIdSchema.parse(`timed-${index}`);
          await session.execute({
            type: "turn.start",
            turnId,
            input: [{ type: "text", text: "test" }],
          });
          expect((await nextEvent(iterator)).type).toBe("turn.started");
          clock.mockReturnValue(10000 * index);
          if (index === 1 || next.startsWith("cancelled")) {
            transport.event({
              type: "agent.thought",
              text: "thinking",
              metadata: { promptId: `grok-prompt-${index}`, streamStartMs: index },
            });
          }
          clock.mockReturnValue(10000 * index + 2000);
          if (index === 1 || next === "cancelled-after-response") {
            transport.event({
              type: "response.completed",
              usage: {
                input_tokens: 100,
                output_tokens: 60,
                reasoning_tokens: 10,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
            });
          }
          if (index === 1) {
            const readHistory = transport.readHistory.bind(transport);
            vi.spyOn(transport, "readHistory").mockImplementationOnce(async (id) => {
              clock.mockReturnValue(999999); // Must not include settlement I/O in generation time.
              return readHistory(id);
            });
          }
          const cancelled = index === 2 && next.startsWith("cancelled");
          if (cancelled) await session.execute({ type: "turn.cancel", turnId });
          transport.finish(
            { stopReason: cancelled ? "cancelled" : "end_turn" },
            index === 2 && next === "missing-usage" ? undefined : nativeUsage,
          );
          const events: HostEvent[] = [];
          for (;;) {
            const event = await nextEvent(iterator);
            events.push(event);
            if (event.type === "turn.completed") break;
          }
          const usage = events.findLast((e) => e.type === "session.usage.changed")?.usage;
          expect(usage?.outputTokensPerSecond).toBe(
            index === 1 || next === "cancelled-after-response" ? 30 : undefined,
          );
          expect(usage?.apiOutputTokensPerSecond).toBeUndefined();
          expect(usage?.totalCostUsd).toBeCloseTo(next === "missing-usage" ? 0.01 : 0.01 * index);
          expect(events.some((e) => e.type === "usage.history" || e.type === "usage.request")).toBe(
            false,
          );
          if (index === 1) {
            const replay = new FakeGrokTransport();
            replay.replay = [...transport.replay];
            const resumed = await openedSession(replay, "resume");
            expect(resumed.session.initialUsage?.outputTokensPerSecond).toBeUndefined();
            expect(resumed.session.initialUsage?.totalCostUsd).toBe(0.01);
            await resumed.adapter.close();
          }
        }
      } finally {
        await adapter.close();
        vi.restoreAllMocks();
      }
    },
  );

  it("publishes session cache facts and cost, not request cache hit, from persisted Turn Usage", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-history-usage");

    await expect(
      session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "test" }] }),
    ).resolves.toEqual({ ok: true, value: { turnId } });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.finish(
      { stopReason: "end_turn" },
      {
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        cachedReadTokens: 80,
        cacheCreationTokens: 0,
        reasoningTokens: 4,
        costUsdTicks: 126890500,
      },
    );
    const events = [];
    for (;;) {
      const event = await nextEvent(iterator);
      events.push(event);
      if (event.type === "turn.completed") break;
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.usage.changed",
        usage: {
          inputTokens: 100,
          cachedInputTokens: 80,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
          reasoningOutputTokens: 4,
          totalTokens: 110,
          totalCostUsd: 0.01268905,
          sessionCacheUsage: { inputTokens: 100, cachedInputTokens: 80 },
        },
      }),
    );
    await adapter.close();
  });

  it("restores resume Usage from Native history and signals", async () => {
    const transport = new FakeGrokTransport();
    transport.replay = [
      { type: "user.text", text: "before", metadata: { eventId: "grok-session-user-1" } },
      { type: "agent.text", text: "answer", messageId: "agent-1" },
      {
        type: "turn.completed",
        nativeTurnKey: "grok-prompt-1",
        stopReason: "end_turn",
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 80,
          cacheCreationTokens: 0,
          reasoningTokens: 4,
          costUsdTicks: 126890500,
        },
      },
    ];
    transport.signals = {
      contextTokensUsed: 52322,
      contextWindowTokens: 500000,
      turnCount: 1,
    };
    const { adapter, session } = await openedSession(transport, "resume");
    expect(session.initialUsage).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 4,
      totalCostUsd: 0.01268905,
      sessionCacheUsage: { inputTokens: 100, cachedInputTokens: 80 },
      contextUsedTokens: 52322,
      contextWindowTokens: 500000,
    });
    await adapter.close();
  });

  it("sums persisted turn_completed Usage across the Native Session", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();

    const firstTurnId = hostTurnIdSchema.parse("turn-history-sum-1");
    await expect(
      session.execute({
        type: "turn.start",
        turnId: firstTurnId,
        input: [{ type: "text", text: "first" }],
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: firstTurnId } });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.finish(
      { stopReason: "end_turn" },
      {
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        cachedReadTokens: 80,
        cacheCreationTokens: 0,
        reasoningTokens: 4,
        costUsdTicks: 126890500,
      },
    );
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }

    const secondTurnId = hostTurnIdSchema.parse("turn-history-sum-2");
    await expect(
      session.execute({
        type: "turn.start",
        turnId: secondTurnId,
        input: [{ type: "text", text: "second" }],
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: secondTurnId } });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.finish(
      { stopReason: "end_turn" },
      {
        inputTokens: 50,
        outputTokens: 5,
        totalTokens: 55,
        cachedReadTokens: 45,
        cacheCreationTokens: 2,
        reasoningTokens: 1,
        costUsdTicks: 2388600000,
      },
    );
    const events = [];
    for (;;) {
      const event = await nextEvent(iterator);
      events.push(event);
      if (event.type === "turn.completed") break;
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.usage.changed",
        usage: {
          inputTokens: 150,
          cachedInputTokens: 125,
          cacheWriteInputTokens: 2,
          outputTokens: 15,
          reasoningOutputTokens: 5,
          totalTokens: 165,
          totalCostUsd: 0.25154905,
          sessionCacheUsage: { inputTokens: 150, cachedInputTokens: 125 },
        },
      }),
    );
    await adapter.close();
  });

  it("restores resume Usage by summing Native history", async () => {
    const transport = new FakeGrokTransport();
    transport.replay = [
      { type: "user.text", text: "first", metadata: { eventId: "grok-session-user-1" } },
      { type: "agent.text", text: "one", messageId: "agent-1" },
      {
        type: "turn.completed",
        nativeTurnKey: "grok-prompt-1",
        stopReason: "end_turn",
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 80,
          cacheCreationTokens: 0,
          reasoningTokens: 4,
          costUsdTicks: 126890500,
        },
      },
      { type: "user.text", text: "second", metadata: { eventId: "grok-session-user-2" } },
      { type: "agent.text", text: "two", messageId: "agent-2" },
      {
        type: "turn.completed",
        nativeTurnKey: "grok-prompt-2",
        stopReason: "end_turn",
        usage: {
          inputTokens: 50,
          outputTokens: 5,
          totalTokens: 55,
          cachedReadTokens: 45,
          cacheCreationTokens: 2,
          reasoningTokens: 1,
          costUsdTicks: 2388600000,
        },
      },
    ];
    transport.signals = {
      contextTokensUsed: 52322,
      contextWindowTokens: 500000,
      turnCount: 2,
    };
    const { adapter, session } = await openedSession(transport, "resume");
    expect(session.initialUsage).toEqual({
      inputTokens: 150,
      outputTokens: 15,
      totalTokens: 165,
      cachedInputTokens: 125,
      cacheWriteInputTokens: 2,
      reasoningOutputTokens: 5,
      totalCostUsd: 0.25154905,
      sessionCacheUsage: { inputTokens: 150, cachedInputTokens: 125 },
      contextUsedTokens: 52322,
      contextWindowTokens: 500000,
    });
    await adapter.close();
  });

  it("cancels the active ACP Prompt and maps replay into a resumable Snapshot", async () => {
    const transport = new FakeGrokTransport();
    transport.replay = [
      { type: "user.text", text: "before", messageId: "user-1" },
      { type: "agent.thought", text: "thought", messageId: "agent-1" },
      { type: "agent.text", text: "answer", messageId: "agent-1" },
    ];
    const { adapter, session } = await openedSession(transport, "resume");
    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            input: [{ type: "text", text: "before" }],
            items: [
              { item: { type: "reasoning", text: "thought" } },
              { item: { type: "agentMessage", text: "answer" } },
            ],
          },
        ],
      },
    });

    const turnId = hostTurnIdSchema.parse("turn-cancel");
    await session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "stop" }] });
    await expect(session.execute({ type: "turn.cancel", turnId })).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(transport.cancel).toHaveBeenCalledOnce();
    transport.finish({ stopReason: "cancelled" });
    await adapter.close();
  });

  it("rejects unsupported history mutation and invalid create Model selection", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    await expect(
      adapter.open({
        kind: "create",
        cwd: "/synthetic",
        model: harnessModelRefSchema.parse({ id: "missing" }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    await expect(
      adapter.open({
        kind: "rollbackLastTurn",
        cwd: "/synthetic",
        sourceRef: { harnessId: adapter.harnessId, nativeSessionId: "missing", formatVersion: 1 },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
    await adapter.close();
  });

  it("caches Grok account credits on the Adapter without changing Session Usage", async () => {
    const snapshot = {
      usedPercent: 33,
      resetsAt: "2026-08-20T03:32:07.498525+00:00",
      periodType: "weekly" as const,
      fetchedAt: "2026-08-15T00:00:00.000Z",
    };
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => snapshot,
      },
    );
    expect(adapter.credits()).toBeNull();
    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toMatchObject({
      status: "ready",
      capabilities: {
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
      },
    });
    await expect(adapter.refreshCredits()).resolves.toEqual(snapshot);
    expect(adapter.credits()).toEqual(snapshot);
    await adapter.close();
  });

  it("refreshes Grok account credits without delaying Turn completion", async () => {
    const pending = Promise.withResolvers<void>();
    let fetches = 0;
    let uuid = 0;
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: () => `grok-id-${++uuid}`,
        createTransport: () => transport,
        fetchCredits: async () => {
          fetches += 1;
          if (fetches > 1) await pending.promise;
          return {
            usedPercent: Math.min(fetches * 10, 100),
            periodType: "weekly",
            fetchedAt: "2026-08-15T00:00:00.000Z",
          };
        },
      },
    );
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    await adapter.refreshCredits();
    const fetchesAfterOpen = fetches;
    expect(fetchesAfterOpen).toBeGreaterThan(0);

    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-credits-refresh");
    await expect(
      session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "hello" }] }),
    ).resolves.toEqual({ ok: true, value: { turnId } });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.finish(
      { stopReason: "end_turn" },
      {
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: 12,
        costUsdTicks: 1000,
      },
    );
    try {
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
      await vi.waitFor(() => expect(fetches).toBeGreaterThan(fetchesAfterOpen));
      pending.resolve();
      expect((await nextEvent(iterator)).type).toBe("session.accountCredits.changed");
      expect(adapter.credits()?.usedPercent).toBe(fetches * 10);
    } finally {
      pending.resolve();
      await adapter.close();
    }
  });

  it("clears Composer quota when the native Grok login changes between turns", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grok-login-"));
    const fixture = await unifiedFixture(
      root,
      `console.log(JSON.stringify({
      status: "ok", period: "weekly", usedPercent: 21, resetsAt: "2099-09-08T00:00:00Z"
    }));`,
    );
    const adapter = new GrokAdapter(fixture, {
      createTransport: () => new FakeGrokTransport(),
      randomUUID: () => "login-test",
    });
    try {
      const opened = await adapter.open({ kind: "create", cwd: root });
      if (!opened.ok) throw new Error(opened.error.message);
      expect((await adapter.refreshCredits())?.usedPercent).toBe(21);
      const iterator = opened.value.outputs[Symbol.asyncIterator]();
      const changed = nextEvent(iterator);
      await writeFile(path.join(root, "auth.json"), "{}");
      expect((await changed).type).toBe("session.accountCredits.changed");
      expect(adapter.credits()).toBeNull();
    } finally {
      await adapter.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["expiry", "overlap", "overlap failure"])(
    "notifies after post-Turn quota %s",
    async (mode) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "grok-notify-"));
      const fixture = await unifiedFixture(root, "console.log(process.env.USAGE);");
      const usage = (usedPercent: number) =>
        JSON.stringify({
          status: "ok",
          period: "weekly",
          usedPercent,
          resetsAt: "2099-09-08T00:00:00Z",
        });
      const environment = { ...fixture.environment, USAGE: usage(21) };
      const transport = new FakeGrokTransport();
      const adapter = new GrokAdapter(
        { command: fixture.command, environment },
        {
          createTransport: () => transport,
          randomUUID: () => "quota-test",
        },
      );
      const started = Promise.withResolvers<void>();
      const releaseTurn = Promise.withResolvers<void>();
      const releaseAccount = Promise.withResolvers<void>();
      const fetch = quota.fetchGrokAccount;
      const spy = vi.spyOn(quota, "fetchGrokAccount");
      try {
        const opened = await adapter.open({ kind: "create", cwd: root });
        if (!opened.ok) throw new Error(opened.error.message);
        expect((await adapter.refreshCredits())?.usedPercent).toBe(21);
        const session = opened.value;
        const iterator = session.outputs[Symbol.asyncIterator]();
        const turnId = hostTurnIdSchema.parse("turn-notify");
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "hello" }],
        });
        if (mode === "expiry") vi.setSystemTime(Date.now() + 13 * 60_000);
        spy.mockImplementation((input) =>
          fetch({
            ...input,
            environment: { ...environment, USAGE: mode === "overlap" ? usage(42) : "invalid" },
            readAuthFile: async (file) => {
              if (input?.includePlan === false) await releaseTurn.promise;
              else {
                started.resolve();
                await releaseAccount.promise;
              }
              return readFile(file, "utf8");
            },
          }),
        );
        transport.finish({ stopReason: "end_turn" });
        while ((await nextEvent(iterator)).type !== "turn.completed") {
          // Drain the Turn before allowing the background quota request to finish.
        }
        const refresh = adapter.refreshCredits();
        const changed = nextEvent(iterator).then((event) => ({
          type: event.type,
          used: adapter.credits()?.usedPercent,
        }));
        const account = mode === "expiry" ? null : adapter.inspectAccount();
        if (account) await started.promise;
        releaseTurn.resolve();
        await refresh;
        releaseAccount.resolve();
        await account;
        expect(await changed).toEqual({
          type: "session.accountCredits.changed",
          used: mode === "overlap" ? 42 : undefined,
        });
      } finally {
        releaseTurn.resolve();
        releaseAccount.resolve();
        spy.mockRestore();
        vi.useRealTimers();
        await adapter.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("forks an exact Native prefix at the requested Prompt Index", async () => {
    const transport = new FakeGrokTransport();
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
      { type: "user.text", text: "second", metadata: { eventId: "user-2" } },
      { type: "agent.text", text: "answer-2" },
      { type: "turn.completed", nativeTurnKey: "prompt-2", stopReason: "end_turn" },
      { type: "user.text", text: "third", metadata: { eventId: "user-3" } },
      { type: "agent.text", text: "answer-3" },
      { type: "turn.completed", nativeTurnKey: "prompt-3", stopReason: "end_turn" },
    ];
    transport.histories.set("source-session", sourceHistory);
    transport.forkImpl = async () => {
      const prefix = sourceHistory.slice(0, 3);
      transport.histories.set("child-session", prefix);
      return { sessionId: "child-session" };
    };
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: "source-session",
      checkpointId: "0",
      formatVersion: 1,
    });
    const opened = await adapter.open({
      kind: "fork",
      cwd: "/synthetic",
      sourceRef,
      checkpoint,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.initialState).toMatchObject({
      nativeRef: { nativeSessionId: "child-session" },
    });
    expect(opened.value.capabilities.history).toEqual({
      fork: true,
      forkAcrossCwd: true,
      rollbackLastTurn: true,
      rollbackToCheckpoint: true,
    });
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: { nativeSessionId: "child-session", nativeTurnKey: "prompt-1" },
            checkpoint: { nativeSessionId: "child-session", checkpointId: "0" },
            input: [{ text: "first" }],
          },
        ],
      },
    });
    expect(transport.forkCalls).toEqual([
      {
        kind: "fork",
        sourceSessionId: "source-session",
        sourceCwd: resolve("/synthetic"),
        targetPromptIndex: 0,
        sessionKind: "fork",
      },
    ]);
    expect(transport.deleteSession).not.toHaveBeenCalled();
    await opened.value.close();
  });

  it("preserves the active source Permission Mode when forking", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const alwaysApprove = harnessPermissionModeIdSchema.parse("always-approve");
    const source = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
    });
    if (!source.ok) throw new Error(source.error.message);
    expect(
      await source.value.execute({
        type: "permissionMode.select",
        permissionModeId: alwaysApprove,
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    const sourceRef = source.value.initialState.nativeRef;
    if (!sourceRef) throw new Error("Created Session is missing its Native reference");
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
    ];
    transport.histories.set(sourceRef.nativeSessionId, sourceHistory);
    transport.forkImpl = async () => {
      transport.histories.set("child-session", sourceHistory);
      return { sessionId: "child-session" };
    };

    const forked = await adapter.open({
      kind: "fork",
      cwd: "/synthetic",
      sourceRef,
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: sourceRef.nativeSessionId,
        checkpointId: "0",
        formatVersion: 1,
      }),
    });
    if (!forked.ok) throw new Error(forked.error.message);

    expect(forked.value.initialState.effectivePermissionModeId).toBe(alwaysApprove);
    expect(transport.setPermissionMode).toHaveBeenLastCalledWith(alwaysApprove);
    await source.value.close();
    await forked.value.close();
  });

  it("forks into a caller-selected cwd as a Worktree Session", async () => {
    const transport = new FakeGrokTransport();
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
    ];
    transport.histories.set("source-session", sourceHistory);
    transport.sessionLocations.set("source-session", { cwd: "/source-project" });
    transport.forkImpl = async () => {
      transport.histories.set("child-session", sourceHistory);
      return { sessionId: "child-session" };
    };
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "fork",
      cwd: "/worktree/fork-1",
      sourceRef: nativeSessionRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        formatVersion: 1,
      }),
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        checkpointId: "0",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.forkCalls).toEqual([
      {
        kind: "fork",
        sourceSessionId: "source-session",
        sourceCwd: resolve("/source-project"),
        targetPromptIndex: 0,
        sessionKind: "worktree",
        sourceWorkspaceDir: resolve("/source-project"),
      },
    ]);
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [{ input: [{ text: "first" }] }],
      },
    });
    await opened.value.close();
  });

  it("keeps the original workspace when the source is already a Worktree", async () => {
    const transport = new FakeGrokTransport();
    transport.histories.set("source-session", [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
    ]);
    transport.sessionLocations.set("source-session", {
      cwd: "/worktree/first",
      sourceWorkspaceDir: "/source-project",
    });
    transport.forkImpl = async () => {
      transport.histories.set("child-session", transport.histories.get("source-session") ?? []);
      return { sessionId: "child-session" };
    };
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "fork",
      cwd: "/worktree/second",
      sourceRef: nativeSessionRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        formatVersion: 1,
      }),
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        checkpointId: "0",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.forkCalls[0]).toMatchObject({
      sourceCwd: resolve("/worktree/first"),
      sessionKind: "worktree",
      sourceWorkspaceDir: "/source-project",
    });
    await opened.value.close();
  });

  it("maps Host Turn past a synthetic Prompt to the Native Prompt Index", async () => {
    const transport = new FakeGrokTransport();
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
      {
        type: "user.text",
        text: "<system-reminder>\nBackground task done.\n</system-reminder>",
        metadata: { eventId: "user-bg" },
      },
      { type: "turn.completed", nativeTurnKey: "task-completed-1", stopReason: "end_turn" },
      { type: "user.text", text: "second", metadata: { eventId: "user-2" } },
      { type: "agent.text", text: "answer-2" },
      { type: "turn.completed", nativeTurnKey: "prompt-2", stopReason: "end_turn" },
    ];
    transport.histories.set("source-session", sourceHistory);
    transport.forkImpl = async () => {
      transport.histories.set("child-session", sourceHistory);
      return { sessionId: "child-session" };
    };
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "fork",
      cwd: "/synthetic",
      sourceRef: nativeSessionRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        formatVersion: 1,
      }),
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        checkpointId: "2",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.forkCalls[0]?.targetPromptIndex).toBe(2);
    await opened.value.close();
  });

  it("rejects a stale Checkpoint before calling Grok Fork", async () => {
    const transport = new FakeGrokTransport();
    transport.histories.set("source-session", [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
    ]);
    transport.forkImpl = async () => ({ sessionId: "child-session" });
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    await expect(
      adapter.open({
        kind: "fork",
        cwd: "/synthetic",
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: adapter.harnessId,
          nativeSessionId: "source-session",
          formatVersion: 1,
        }),
        checkpoint: nativeCheckpointRefSchema.parse({
          harnessId: adapter.harnessId,
          nativeSessionId: "source-session",
          checkpointId: "9",
          formatVersion: 1,
        }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "checkpointNotFound" } });
    expect(transport.forkCalls).toEqual([]);
    await adapter.close();
  });

  it("maps Method Not Found to unsupported Fork and deletes an inexact child", async () => {
    const transport = new FakeGrokTransport();
    transport.histories.set("source-session", [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
    ]);
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: "source-session",
      checkpointId: "0",
      formatVersion: 1,
    });
    transport.methodNotFound = true;
    await expect(
      adapter.open({ kind: "fork", cwd: "/synthetic", sourceRef, checkpoint }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });

    transport.methodNotFound = false;
    transport.forkImpl = async () => {
      transport.histories.set("child-session", [
        { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
        { type: "agent.text", text: "answer-1" },
        { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
        { type: "user.text", text: "extra", metadata: { eventId: "user-x" } },
        { type: "agent.text", text: "too-much" },
        { type: "turn.completed", nativeTurnKey: "prompt-x", stopReason: "end_turn" },
      ]);
      return { sessionId: "child-session" };
    };
    await expect(
      adapter.open({ kind: "fork", cwd: "/synthetic", sourceRef, checkpoint }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    expect(transport.deleteSession).toHaveBeenCalledWith("child-session");
    await adapter.close();
  });

  it("rewinds the last Native Turn in place", async () => {
    const transport = new FakeGrokTransport();
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
      { type: "user.text", text: "second", metadata: { eventId: "user-2" } },
      { type: "agent.text", text: "answer-2" },
      { type: "turn.completed", nativeTurnKey: "prompt-2", stopReason: "end_turn" },
    ];
    transport.histories.set("source-session", sourceHistory);
    transport.rewindImpl = async (input) => {
      transport.histories.set("source-session", [
        ...sourceHistory,
        { type: "rewind.marker", targetPromptIndex: input.targetPromptIndex },
      ]);
    };
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "rollbackLastTurn",
      cwd: "/synthetic",
      sourceRef: nativeSessionRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.initialState).toMatchObject({
      nativeRef: { nativeSessionId: "source-session" },
    });
    expect(opened.value.capabilities.history).toEqual({
      fork: true,
      forkAcrossCwd: true,
      rollbackLastTurn: true,
      rollbackToCheckpoint: true,
    });
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: { nativeSessionId: "source-session", nativeTurnKey: "prompt-1" },
            checkpoint: { nativeSessionId: "source-session", checkpointId: "0" },
            input: [{ text: "first" }],
          },
        ],
      },
    });
    expect(transport.rewindCalls).toEqual([
      { kind: "rewind", sessionId: "source-session", targetPromptIndex: 1 },
    ]);
    expect(transport.setPermissionMode).toHaveBeenLastCalledWith("ask");
    await opened.value.close();
  });

  it("forwards Model and Thinking selection while a prompt is running", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    await session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("active-config"),
      input: [{ type: "text", text: "go" }],
    });
    await expect(
      session.execute({
        type: "model.select",
        model: harnessModelRefSchema.parse({ id: "grok-4.6" }),
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.setModel).toHaveBeenLastCalledWith("grok-4.6", "low", undefined);
    transport.setModel.mockRejectedValueOnce(new Error("Native rejected selection"));
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toMatchObject({ ok: false, error: { message: "Native rejected selection" } });
    transport.finish();
    await session.close();
    await adapter.close();
  });

  it.each(["fork", "rollbackLastTurn"] as const)(
    "restores a native slash Model ID after %s",
    async (kind) => {
      const transport = new FakeGrokTransport();
      transport.initializeResponse = gatewayModelInitialize();
      const adapter = new GrokAdapter(
        {},
        {
          randomUUID: vi.fn(() => "id"),
          createTransport: () => transport,
          fetchCredits: async () => null,
        },
      );
      const created = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        model: harnessModelRefSchema.parse({ id: nativeGatewayModel }),
      });
      if (!created.ok) throw new Error(created.error.message);
      const sourceRef = created.value.initialState.nativeRef;
      if (!sourceRef) throw new Error("Created Session is missing its Native reference");
      const sourceHistory: GrokTransportEvent[] = [
        { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
        { type: "agent.text", text: "answer-1" },
        { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
        { type: "user.text", text: "second", metadata: { eventId: "user-2" } },
        { type: "agent.text", text: "answer-2" },
        { type: "turn.completed", nativeTurnKey: "prompt-2", stopReason: "end_turn" },
      ];
      transport.histories.set(sourceRef.nativeSessionId, sourceHistory);
      transport.forkImpl = async () => {
        transport.histories.set("child-session", sourceHistory.slice(0, 3));
        return { sessionId: "child-session" };
      };
      transport.rewindImpl = async (input) => {
        transport.histories.set(input.sessionId, [
          ...sourceHistory,
          { type: "rewind.marker", targetPromptIndex: input.targetPromptIndex },
        ]);
      };
      transport.setModel.mockClear();
      transport.initializeResponse = gatewayModelInitialize(gatewayAliasModel);

      const opened = await adapter.open(
        kind === "fork"
          ? {
              kind,
              cwd: "/synthetic",
              sourceRef,
              checkpoint: nativeCheckpointRefSchema.parse({
                harnessId: adapter.harnessId,
                nativeSessionId: sourceRef.nativeSessionId,
                checkpointId: "0",
                formatVersion: 1,
              }),
            }
          : { kind, cwd: "/synthetic", sourceRef },
      );
      if (!opened.ok) throw new Error(opened.error.message);
      expect(transport.setModel).toHaveBeenCalledWith(nativeGatewayModel, "high", 500000);
      expect(opened.value.initialState.effectiveModel).toEqual({ id: nativeGatewayModel });
      await created.value.close();
      await opened.value.close();
    },
  );

  it("restores the source Session Model and Thinking after Rewind", async () => {
    const transport = new FakeGrokTransport();
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const created = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
    });
    if (!created.ok) throw new Error(created.error.message);
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
      { type: "user.text", text: "second", metadata: { eventId: "user-2" } },
      { type: "agent.text", text: "answer-2" },
      { type: "turn.completed", nativeTurnKey: "prompt-2", stopReason: "end_turn" },
    ];
    const sourceRef = created.value.initialState.nativeRef;
    if (!sourceRef) throw new Error("Created Session is missing its Native reference");
    transport.histories.set(sourceRef.nativeSessionId, sourceHistory);
    transport.rewindImpl = async (input) => {
      transport.histories.set(input.sessionId, [
        ...sourceHistory,
        { type: "rewind.marker", targetPromptIndex: input.targetPromptIndex },
      ]);
    };
    transport.setModel.mockClear();
    const opened = await adapter.open({
      kind: "rollbackLastTurn",
      cwd: "/synthetic",
      sourceRef,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(transport.setModel).toHaveBeenCalledWith("grok-4.6", "low", undefined);
    expect(opened.value.initialState).toMatchObject({
      effectiveModel: { id: "grok-4.6" },
      effectiveThinkingOptionId: "low",
    });
    await created.value.close();
    await opened.value.close();
  });

  it("rewinds the only Native Turn to empty history", async () => {
    const transport = new FakeGrokTransport();
    transport.histories.set("source-session", [
      { type: "user.text", text: "only", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
    ]);
    transport.rewindImpl = async (input) => {
      transport.histories.set("source-session", [
        { type: "user.text", text: "only", metadata: { eventId: "user-1" } },
        { type: "agent.text", text: "answer" },
        { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
        { type: "rewind.marker", targetPromptIndex: input.targetPromptIndex },
      ]);
    };
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const opened = await adapter.open({
      kind: "rollbackLastTurn",
      cwd: "/synthetic",
      sourceRef: nativeSessionRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: "source-session",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [] },
    });
    expect(transport.rewindCalls).toEqual([
      { kind: "rewind", sessionId: "source-session", targetPromptIndex: 0 },
    ]);
    await opened.value.close();
  });

  it("exposes Grok compact as a command backed by native compact and a temporary Turn", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("manual-grok-compact");

    if (!session.commands) throw new Error("Grok Session did not expose commands");
    await expect(session.commands.list()).resolves.toMatchObject({
      ok: true,
      value: {
        commands: [
          { id: "grok.compact", invocation: "/compact", argumentMode: "text" },
          { id: "grok.desktop-goal", invocation: "/goal", argumentMode: "text" },
          { id: "grok.goal", invocation: "/grok-goal", argumentMode: "text" },
          { id: "grok.loop", invocation: "/loop", argumentMode: "text" },
        ],
      },
    });
    await expect(
      session.commands.execute({
        turnId,
        commandId: "grok.compact",
        arguments: { text: "Keep implementation details" },
      }),
    ).resolves.toEqual({ ok: true, value: { turnId } });

    expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
    transport.compactEvent({
      type: "compaction.started",
      tokensUsed: 401965,
      contextWindowTokens: 500000,
    });
    const started = await nextEvent(iterator);
    if (started.type !== "item.started" || started.item.type !== "contextCompaction") {
      throw new Error("Manual Grok compact did not start a Context Compaction Item");
    }
    transport.compactEvent({
      type: "compaction.completed",
      outcome: "succeeded",
      tokensBefore: 401965,
      tokensAfter: 10820,
      contextWindowTokens: 500000,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { type: "contextCompaction", itemId: started.item.itemId },
        outcome: { status: "succeeded" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      observedForTurnId: turnId,
      usage: { contextUsedTokens: 10820, contextWindowTokens: 500000 },
    });
    transport.finishCompact();
    expect(await nextEvent(iterator)).toEqual({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(transport.compactCalls).toEqual(["Keep implementation details"]);
    expect(transport.replay).toEqual([]);
    await adapter.close();
  });

  it("uses the native terminal compact outcome over the RPC result", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("manual-grok-compact-conflict");
    if (!session.commands) throw new Error("Grok Session did not expose commands");

    await session.commands.execute({ turnId, commandId: "grok.compact" });
    expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
    transport.compactEvent({ type: "compaction.started" });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transport.compactEvent({
      type: "compaction.completed",
      outcome: "failed",
      errorMessage: "native compact failed",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction" },
        outcome: { status: "failed", error: { message: "native compact failed" } },
      },
    });
    transport.finishCompact({ outcome: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      turnId,
      outcome: { status: "failed", error: { message: "native compact failed" } },
    });
    await adapter.close();
  });
  it("validates Grok compact arguments and rejects it while busy", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const commands = session.commands;
    if (!commands) throw new Error("Grok Session did not expose commands");
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("invalid-compact"),
        commandId: "grok.compact",
        arguments: { text: 1 },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("unknown-command"),
        commandId: "grok.unknown",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });

    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("busy-compact");
    await session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "busy" }] });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("rejected-compact"),
        commandId: "grok.compact",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("cancels a running Grok compact temporary Turn", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("cancel-grok-compact");
    if (!session.commands) throw new Error("Grok Session did not expose commands");

    await session.commands.execute({ turnId, commandId: "grok.compact" });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect(await session.execute({ type: "turn.cancel", turnId })).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(transport.cancel).toHaveBeenCalledOnce();
    transport.finishCompact({ outcome: "cancelled" });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction" },
        outcome: { status: "cancelled" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      turnId,
      outcome: { status: "cancelled" },
    });
    await adapter.close();
  });
  it("projects native auto-compaction before continuing the Assistant reply", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-auto-compact");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "continue" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.event({
      type: "agent.thought",
      text: "before compact",
      messageId: "thought-1",
    });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect((await nextEvent(iterator)).type).toBe("item.updated");

    transport.event({
      type: "compaction.started",
      tokensUsed: 401965,
      contextWindowTokens: 500000,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "reasoning" }, outcome: { status: "succeeded" } },
    });
    const started = await nextEvent(iterator);
    if (started.type !== "item.started" || started.item.type !== "contextCompaction") {
      throw new Error("Grok auto-compact did not start a Context Compaction Item");
    }

    transport.event({
      type: "compaction.completed",
      outcome: "succeeded",
      tokensBefore: 401965,
      tokensAfter: 10820,
      contextWindowTokens: 500000,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction", itemId: started.item.itemId },
        outcome: { status: "succeeded" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      observedForTurnId: turnId,
      usage: { contextUsedTokens: 10820, contextWindowTokens: 500000 },
    });

    transport.event({ type: "agent.text", text: "after compact", messageId: "agent-1" });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect((await nextEvent(iterator)).type).toBe("item.updated");
    transport.finish();
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect((await nextEvent(iterator)).type).toBe("turn.completed");

    const snapshot = await session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            items: [
              { item: { type: "reasoning" }, outcome: { status: "succeeded" } },
              { item: { type: "contextCompaction" }, outcome: { status: "succeeded" } },
              { item: { type: "agentMessage" }, outcome: { status: "succeeded" } },
            ],
          },
        ],
      },
    });
    await adapter.close();
  });

  it("completes a failed auto-compact Item without closing the Turn", async () => {
    const transport = new FakeGrokTransport();
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const turnId = hostTurnIdSchema.parse("turn-auto-compact-failed");

    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "continue" }],
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    transport.event({ type: "compaction.started" });
    const started = await nextEvent(iterator);
    if (started.type !== "item.started" || started.item.type !== "contextCompaction") {
      throw new Error("Grok auto-compact did not start a Context Compaction Item");
    }
    transport.event({
      type: "compaction.completed",
      outcome: "failed",
      errorMessage: "quota exceeded",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction" },
        outcome: {
          status: "failed",
          error: { code: "nativeFailure", message: "quota exceeded" },
        },
      },
    });
    transport.event({ type: "agent.text", text: "still going", messageId: "agent-1" });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    expect((await nextEvent(iterator)).type).toBe("item.updated");
    transport.finish();
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await adapter.close();
  });

  it("rejects last-Turn Rewind when Grok ACP is missing or history is unchanged", async () => {
    const transport = new FakeGrokTransport();
    const sourceHistory: GrokTransportEvent[] = [
      { type: "user.text", text: "first", metadata: { eventId: "user-1" } },
      { type: "agent.text", text: "answer-1" },
      { type: "turn.completed", nativeTurnKey: "prompt-1", stopReason: "end_turn" },
      { type: "user.text", text: "second", metadata: { eventId: "user-2" } },
      { type: "agent.text", text: "answer-2" },
      { type: "turn.completed", nativeTurnKey: "prompt-2", stopReason: "end_turn" },
    ];
    transport.histories.set("source-session", sourceHistory);
    const adapter = new GrokAdapter(
      {},
      {
        randomUUID: vi.fn(() => "id"),
        createTransport: () => transport,
        fetchCredits: async () => null,
      },
    );
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    transport.methodNotFound = true;
    await expect(
      adapter.open({ kind: "rollbackLastTurn", cwd: "/synthetic", sourceRef }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });

    transport.methodNotFound = false;
    transport.rewindImpl = async () => undefined;
    await expect(
      adapter.open({ kind: "rollbackLastTurn", cwd: "/synthetic", sourceRef }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    await adapter.close();
  });

  it.each(
    [
      { model: undefined, reportedModel: undefined, effort: undefined },
      { model: "grok-4.5", reportedModel: undefined, effort: undefined },
      { model: "grok-4.5", reportedModel: "grok-4.6", effort: undefined },
      { model: undefined, reportedModel: "provider/child-model", effort: "low" },
    ].flatMap((configuration) =>
      [false, true].map((identityFromSpawned) => ({ ...configuration, identityFromSpawned })),
    ),
  )(
    "projects Grok Subagents using native configuration before parent defaults: %j",
    async ({ model, reportedModel, effort, identityFromSpawned }) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      expect(session.capabilities.subagents).toEqual({ observe: true, readTranscript: true });
      const iterator = session.outputs[Symbol.asyncIterator]();
      const turnId = hostTurnIdSchema.parse("turn-grok-subagent");

      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "delegate" }],
      });
      expect((await nextEvent(iterator)).type).toBe("turn.started");

      transport.event({
        type: "tool.call",
        callId: "spawn-1",
        title: "spawn_subagent",
        name: "spawn_subagent",
        rawInput: {
          description: "Inspect implementation",
          prompt: "Look at the repo",
          subagent_type: "explore",
          ...(model ? { model } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          background: true,
        },
        status: "in_progress",
      });
      transport.event({
        type: "tool.update",
        callId: "spawn-1",
        title: "Inspect implementation",
        rawInput: {
          variant: "Task",
          task_id: identityFromSpawned ? null : "child-session",
          run_in_background: true,
        },
      });
      if (identityFromSpawned) {
        transport.event({
          type: "subagent.spawned",
          nativeSubagentId: "child-session",
          description: "Inspect implementation",
        });
      }
      const started = await nextEvent(iterator);
      expect(started).toMatchObject({
        type: "item.started",
        item: {
          type: "subagentDelegation",
          operation: "spawn",
          prompt: "Look at the repo",
          subagents: [
            {
              nativeSubagentId: "child-session",
              subagentId: "child-session",
              description: "Inspect implementation",
              role: "explore",
              background: true,
              status: "running",
            },
          ],
        },
      });

      if (started.type !== "item.started" || started.item.type !== "subagentDelegation") {
        throw new Error("Expected Subagent delegation");
      }
      expect(started.item.subagents[0]?.model).toBe(
        model ?? session.initialState.effectiveModel?.id,
      );
      expect(started.item.subagents[0]?.reasoningEffort).toBe(
        effort ?? session.initialState.effectiveThinkingOptionId,
      );

      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId: "child-session",
        status: "running",
      });

      transport.event({
        type: "tool.update",
        callId: "spawn-1",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Subagent started in background.\nsubagent_id: child-session\n",
            },
          },
        ],
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.updated",
        update: {
          type: "subagents.replace",
          subagents: [{ nativeSubagentId: "child-session", status: "running" }],
        },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId: "child-session",
        status: "running",
      });

      if (reportedModel) {
        transport.event({
          type: "subagent.spawned",
          nativeSubagentId: "child-session",
          model: reportedModel,
        });
        expect(await nextEvent(iterator)).toMatchObject({
          type: "item.updated",
          update: {
            type: "subagents.replace",
            subagents: [{ model: reportedModel }],
          },
        });
        expect((await nextEvent(iterator)).type).toBe("subagent.state.changed");
      }

      transport.event({
        type: "subagent.finished",
        nativeSubagentId: "child-session",
        status: "completed",
        resultSummary: "Inspection done",
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.updated",
        update: {
          type: "subagents.replace",
          subagents: [{ nativeSubagentId: "child-session", status: "completed" }],
        },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: {
          item: { type: "subagentDelegation", subagents: [{ status: "completed" }] },
          outcome: { status: "succeeded" },
        },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId: "child-session",
        status: "completed",
        resultSummary: "Inspection done",
      });

      transport.event({
        type: "tool.call",
        callId: "wait-1",
        title: "Wait for child",
        name: "get_command_or_subagent_output",
        rawInput: { task_ids: ["child-session"], timeout_ms: 30_000 },
        status: "in_progress",
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.started",
        item: { type: "toolExecution", toolName: "get_command_or_subagent_output" },
      });
      transport.event({
        type: "tool.update",
        callId: "wait-1",
        status: "completed",
        rawOutput: {
          type: "TaskOutput",
          MultiResult: {
            mode: "wait_all",
            results: [{ task_id: "child-session", status: "completed", output: "Inspection done" }],
          },
        },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { item: { type: "toolExecution" }, outcome: { status: "succeeded" } },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId: "child-session",
        status: "completed",
      });

      transport.finish();
      expect((await nextEvent(iterator)).type).toBe("turn.completed");
      await adapter.close();
    },
  );

  it.each(["completed", "failed"] as const)(
    "projects %s kill results without inventing child termination",
    async (status) => {
      const transport = new FakeGrokTransport();
      const { adapter, session } = await openedSession(transport);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-kill"),
        input: [{ type: "text", text: "delegate and stop" }],
      });
      transport.event({
        type: "tool.call",
        callId: "spawn-1",
        title: "spawn_subagent",
        name: "spawn_subagent",
        rawInput: { subagent_id: "child-1", background: true },
        status: "completed",
      });
      transport.event({
        type: "tool.call",
        callId: "kill-1",
        title: "kill_task",
        name: "kill_task",
        rawInput: { task_id: "child-1" },
        status,
      });
      transport.finish();
      const events = [];
      while (true) {
        const event = await nextEvent(iterator);
        events.push(event);
        if (event.type === "turn.completed") break;
      }
      const expectedStatus = status === "completed" ? "interrupted" : "running";
      const childStates = events.filter((event) => event.type === "subagent.state.changed");
      expect(childStates.at(-1)).toMatchObject({
        nativeSubagentId: "child-1",
        status: expectedStatus,
      });
      if (status === "failed") {
        expect(childStates.every((event) => event.status === "running")).toBe(true);
      }
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      const child = snapshot.value.turns[0]?.items.find(
        ({ item }) => item.type === "subagentDelegation",
      );
      expect(child?.item).toMatchObject({ subagents: [{ status: expectedStatus }] });
      await adapter.close();
    },
  );

  it("reads a Grok Subagent transcript from the child Native Session", async () => {
    const grokHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-grok-subagent-"));
    const cwd = "/workspace";
    const childId = "01a0child-0000-7000-8000-000000000001";
    const sessionDir = path.join(
      grokHome,
      "sessions",
      encodeURIComponent(path.resolve(cwd)),
      childId,
    );
    try {
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        path.join(sessionDir, "summary.json"),
        JSON.stringify({ info: { id: childId, cwd } }),
      );
      await writeFile(
        path.join(sessionDir, "updates.jsonl"),
        [
          {
            method: "session/update",
            params: {
              sessionId: childId,
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: "Look at the repo" },
              },
              _meta: { eventId: "user-1" },
            },
          },
          {
            method: "session/update",
            params: {
              sessionId: childId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "I inspected it." },
              },
            },
          },
          {
            method: "session/update",
            params: {
              sessionId: childId,
              update: {
                sessionUpdate: "turn_completed",
                prompt_id: "prompt-1",
                stop_reason: "end_turn",
              },
            },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n"),
      );

      const transport = new FakeGrokTransport();
      const adapter = new GrokAdapter(
        { environment: { GROK_HOME: grokHome } },
        {
          randomUUID: () => "grok-id",
          createTransport: () => transport,
          fetchCredits: async () => null,
        },
      );
      const result = await adapter.subagents.readSnapshot({
        parent: nativeSessionRefSchema.parse({
          harnessId: adapter.harnessId,
          nativeSessionId: "parent-session",
          formatVersion: 1,
        }),
        nativeSubagentId: childId,
        cwd,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.turns).toHaveLength(1);
        expect(result.value.turns[0]?.nativeTurnRef.nativeSessionId).toBe("parent-session");
        expect(result.value.turns[0]?.input).toEqual([{ type: "text", text: "Look at the repo" }]);
        expect(result.value.turns[0]?.items).toContainEqual({
          item: expect.objectContaining({ type: "agentMessage", text: "I inspected it." }),
          outcome: { status: "succeeded" },
        });
      }
      await adapter.close();
    } finally {
      await rm(grokHome, { recursive: true, force: true });
    }
  });

  it("settles turns, resumes usage, and reads subagents from Grok 2.0.x unified storage", async () => {
    const grokHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-grok-unified-adapter-"));
    const cwd = "/workspace/unified";
    const sessionId = "01a0unified-2000-7000-8000-000000000001";
    const childId = "01a0unified-child-7000-8000-000000000002";
    try {
      await writeUnifiedGrokSession(grokHome, {
        cwd,
        sessionId,
        turns: [],
      });
      const env = { GROK_HOME: grokHome };
      const createTransport = new FakeGrokTransport();
      createTransport.sessionId = sessionId;
      createTransport.getHistory = async () =>
        readGrokNativeHistory({ cwd, environment: env }, sessionId);
      createTransport.runTurn = async (_text, onEvent) => {
        await writeUnifiedGrokSession(grokHome, {
          cwd,
          sessionId,
          title: "Hello unified",
          turns: [
            {
              promptId: "prompt-u1",
              requestId: "req-u1",
              userText: "Hello unified",
              reasoningText: "Step 1",
              assistantText: "Unified reply",
              toolCall: {
                callId: "call-shell-1",
                toolName: "Shell",
                args: { command: "echo hi" },
                resultText: "hi\n",
              },
            },
          ],
          usage: {
            sessionId,
            updatedAt: "2026-12-14T05:00:00.000Z",
            turns: [
              {
                turnNumber: 1,
                endedAt: "2026-12-14T05:00:00.000Z",
                turnId: "req-u1",
                inputTokens: 120,
                outputTokens: 30,
                cachedReadTokens: 40,
                cacheCreationTokens: 0,
                reasoningTokens: 5,
                totalTokens: 150,
              },
            ],
          },
        });
        onEvent({ type: "agent.text", text: "Unified reply" });
        onEvent({
          type: "turn.completed",
          nativeTurnKey: "prompt-u1",
          stopReason: "end_turn",
        });
        return { stopReason: "end_turn" };
      };

      const resumeTransport = new FakeGrokTransport();
      resumeTransport.sessionId = sessionId;
      resumeTransport.getHistory = async () =>
        readGrokNativeHistory({ cwd, environment: env }, sessionId);

      let calls = 0;
      const adapter = new GrokAdapter(
        { environment: env },
        {
          randomUUID: () => "grok-unified-id",
          createTransport: () => (calls++ === 0 ? createTransport : resumeTransport),
          fetchCredits: async () => null,
        },
      );

      const opened = await adapter.open({ kind: "create", cwd });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const turnId = hostTurnIdSchema.parse("turn-unified-1");
      const completedPromise = (async () => {
        for await (const output of opened.value.outputs) {
          if (
            output.kind === "event" &&
            output.event.type === "turn.completed" &&
            output.event.turnId === turnId
          ) {
            return output.event;
          }
        }
        return undefined;
      })();
      expect(
        await opened.value.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "Hello unified" }],
        }),
      ).toEqual({ ok: true, value: { turnId } });
      const completed = await completedPromise;
      expect(completed).toMatchObject({
        type: "turn.completed",
        nativeTurnRef: { nativeSessionId: sessionId, nativeTurnKey: "prompt-u1" },
        outcome: { status: "succeeded", checkpoint: { checkpointId: "0" } },
      });
      await opened.value.close();

      // Cold resume reads persisted turns + usage from unified store.
      const resumed = await adapter.open({
        kind: "resume",
        cwd,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: adapter.harnessId,
          nativeSessionId: sessionId,
          formatVersion: 1,
        }),
      });
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      expect(resumed.value.initialUsage).toMatchObject({
        inputTokens: 120,
        cachedInputTokens: 40,
        outputTokens: 30,
        totalTokens: 150,
      });
      const snapshot = await resumed.value.readSnapshot();
      expect(snapshot.ok).toBe(true);
      if (snapshot.ok) {
        expect(snapshot.value.turns).toHaveLength(1);
        expect(snapshot.value.turns[0]?.items.map(({ item }) => item.type)).toEqual([
          "reasoning",
          "commandExecution",
          "agentMessage",
        ]);
      }

      // Unified subagent transcript readSnapshot.
      await writeUnifiedGrokSession(grokHome, {
        cwd,
        sessionId: childId,
        subagentParentId: sessionId,
        turns: [
          {
            promptId: "subagent-task-call_1",
            userText: "Inspect child",
            assistantText: "Child inspected.",
            isSubagent: true,
          },
        ],
      });
      const subSnapshot = await adapter.subagents.readSnapshot({
        parent: nativeSessionRefSchema.parse({
          harnessId: adapter.harnessId,
          nativeSessionId: sessionId,
          formatVersion: 1,
        }),
        nativeSubagentId: childId,
        cwd,
      });
      expect(subSnapshot.ok).toBe(true);
      if (subSnapshot.ok) {
        expect(subSnapshot.value.turns).toHaveLength(1);
        expect(subSnapshot.value.turns[0]?.input).toEqual([
          { type: "text", text: "Inspect child" },
        ]);
      }

      // Empty unified directory falls back cleanly to 1.0.x legacy updates.jsonl.
      const fallbackId = "01a0fallback-1000-7000-8000-000000000003";
      await mkdir(path.join(grokHome, "agent-host", "sessions", fallbackId), { recursive: true });
      const legacyDir = path.join(
        grokHome,
        "sessions",
        encodeURIComponent(path.resolve(cwd)),
        fallbackId,
      );
      await mkdir(legacyDir, { recursive: true });
      await writeFile(
        path.join(legacyDir, "updates.jsonl"),
        [
          {
            method: "session/update",
            params: {
              sessionId: fallbackId,
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: "Legacy" },
              },
              _meta: { eventId: "u-legacy" },
            },
          },
          {
            method: "session/update",
            params: {
              sessionId: fallbackId,
              update: {
                sessionUpdate: "turn_completed",
                prompt_id: "p-legacy",
                stop_reason: "end_turn",
              },
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n"),
      );
      const fallbackHistory = await readGrokNativeHistory({ cwd, environment: env }, fallbackId);
      expect(fallbackHistory.some((event) => event.type === "turn.completed")).toBe(true);

      await adapter.close();
    } finally {
      await rm(grokHome, { recursive: true, force: true });
    }
  });
});

it("observes independent native goal worker rounds without admitting a command Turn", async () => {
  const transport = new FakeGrokTransport();
  let observer: Parameters<NonNullable<GrokAcpTransportLike["observeBackground"]>>[0] | undefined;
  Object.assign(transport, {
    observeBackground: (value: NonNullable<typeof observer>) => {
      observer = value;
    },
    goalControl: async () => ({ stopReason: "end_turn" }),
  });
  const { adapter, session } = await openedSession(transport);
  const events: HostEvent[] = [];
  const output = (async () => {
    for await (const o of session.outputs) if (o.kind === "event") events.push(o.event);
  })();
  try {
    expect(session.capabilities.autonomousTurns?.observe).toBe(true);
    const user: GrokTransportEvent = {
      type: "user.text",
      text: "<system-reminder>A goal has been set</system-reminder>",
      metadata: { promptIndex: 0 },
    };
    const agent: GrokTransportEvent = {
      type: "agent.text",
      text: "Done.",
      messageId: "native-answer",
    };
    const terminal: GrokTransportEvent = {
      type: "turn.completed",
      nativeTurnKey: "native-goal-worker",
      stopReason: "end_turn",
    };
    if (!observer) throw new Error("Missing native observer");
    // Native goal inputs persist without a live user notification.
    transport.replay.push(user);
    observer.onEvent({ type: "goal.changed", update: null });
    observer.onEvent(agent);
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "turn.autonomous.started")).toBe(true),
    );
    const workerStart = events.findIndex((e) => e.type === "turn.autonomous.started");
    expect(events[workerStart + 1]).toMatchObject({
      type: "turn.started",
      turnId:
        events[workerStart]?.type === "turn.autonomous.started"
          ? events[workerStart].turnId
          : undefined,
    });
    // Native notifications can precede the persistence actor's append.
    observer.onEvent(terminal);
    await new Promise((resolve) => setTimeout(resolve, 30));
    transport.replay.push(agent, terminal);
    await vi.waitFor(() => expect(events.some((e) => e.type === "turn.completed")).toBe(true));
    expect(events.find((e) => e.type === "turn.completed")).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "native-goal-worker" },
      outcome: { status: "succeeded" },
    });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: { turns: [{ nativeTurnRef: { nativeTurnKey: "native-goal-worker" } }] },
    });
  } finally {
    await adapter.close();
    await output;
  }
});

it.each(["event", "list"])(
  "retains short native-truncated background completion through %s",
  async (source) => {
    const transport = new FakeGrokTransport();
    let tasks: unknown[] = [];
    Object.assign(transport, { listTasks: async () => ({ tasks }) });
    const { adapter, session } = await openedSession(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("clipped-run"),
        input: [{ type: "text", text: "run" }],
      });
      await nextEvent(iterator);
      transport.event({
        type: "tool.call",
        callId: "clipped-call",
        name: "run_terminal_command",
        title: "run",
        rawInput: { command: "test" },
        status: "in_progress",
      });
      await nextEvent(iterator);
      transport.event({
        type: "task.backgrounded",
        toolCallId: "clipped-call",
        taskId: "clipped-task",
        command: "test",
        kind: "run",
      });
      await nextEvent(iterator);
      transport.finish();
      await nextEvent(iterator);
      if (source === "event")
        transport.backgroundEvent({
          type: "task.completed",
          taskId: "clipped-task",
          output: "short",
          exitCode: 0,
          truncated: true,
        });
      else {
        tasks = [
          {
            task_id: "clipped-task",
            command: "test",
            output: "short",
            exit_code: 0,
            completed: true,
            truncated: true,
            is_backgrounded: true,
            owner_session_id: transport.sessionId,
          },
        ];
        expect(await session.backgroundActivity?.list()).toMatchObject({ ok: true });
      }
      expect(await nextEvent(iterator)).toMatchObject({ type: "item.updated" });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { item: { output: "short", outputTruncated: true, exitCode: 0 } },
      });
    } finally {
      await adapter.close();
    }
  },
);

it("detaches native Run output and keeps idle Loop children separate from parent Turns", async () => {
  const transport = new FakeGrokTransport();
  const tasks: unknown[] = [];
  Object.assign(transport, { listTasks: async () => ({ tasks }) });
  const { adapter, session } = await openedSession(transport);
  const iterator = session.outputs[Symbol.asyncIterator]();
  const turnId = hostTurnIdSchema.parse("turn-bg-run");
  await session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "watch" }] });
  expect((await nextEvent(iterator)).type).toBe("turn.started");
  transport.event({
    type: "tool.call",
    callId: "bash-1",
    title: "run_terminal_command",
    name: "run_terminal_command",
    rawInput: { command: "sleep 30" },
    status: "in_progress",
  });
  const started = await nextEvent(iterator);
  expect(started).toMatchObject({
    type: "item.started",
    item: { type: "commandExecution", command: "sleep 30" },
  });
  transport.event({
    type: "task.backgrounded",
    toolCallId: "bash-1",
    taskId: "task-run-1",
    command: "sleep 30",
    kind: "run",
    description: "Disposable task",
  });
  expect(await nextEvent(iterator)).toMatchObject({ type: "item.detached" });
  tasks.push({
    task_id: "task-run-1",
    command: "sleep 30",
    output: "",
    completed: false,
    truncated: false,
    is_backgrounded: true,
  });
  expect(await session.backgroundActivity?.list()).toMatchObject({
    ok: true,
    value: [
      expect.objectContaining({
        id: "task:task-run-1",
        commandItemId: started.type === "item.started" ? started.item.itemId : undefined,
      }),
    ],
  });
  expect(session.hasBackgroundWork?.()).toBe(true);
  transport.finish();
  expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed", turnId });
  transport.backgroundEvent({
    type: "subagent.spawned",
    nativeSubagentId: "loop-child-1",
    description: "Disposable check",
  });
  transport.backgroundEvent({
    type: "scheduled.created",
    taskId: "loop-1",
    prompt: "Disposable check",
    humanSchedule: "every 15 minutes",
    nextFireAt: "2026-11-01T05:15:00Z",
  });
  transport.backgroundEvent({
    type: "scheduled.fired",
    taskId: "loop-1",
    prompt: "Disposable check",
    humanSchedule: "every 15 minutes",
    nextFireAt: "2026-11-01T05:30:00Z",
    subagentId: "loop-child-1",
  });
  const listed = await session.backgroundActivity?.list();
  expect(listed).toMatchObject({
    ok: true,
    value: expect.arrayContaining([
      {
        id: "loop:loop-1",
        kind: "loop",
        label: "Disposable check",
        status: "scheduled",
        canStop: true,
        schedule: "every 15 minutes",
        nextRunAt: "2026-11-01T05:30:00Z",
        relatedActivityId: "subagent:loop-child-1",
      },
      {
        id: "subagent:loop-child-1",
        kind: "subagent",
        label: "Disposable check",
        status: "running",
        canStop: false,
      },
    ]),
  });
  expect(await session.readSnapshot()).toMatchObject({
    ok: true,
    value: { turns: expect.any(Array) },
  });
  await expect(session.stopBackgroundWork?.()).resolves.toMatchObject({ ok: true });
  expect(transport.killTask).toHaveBeenCalledWith("task-run-1", "teardown");
  expect(transport.killTask).toHaveBeenCalledTimes(1);
  expect(await session.backgroundActivity?.list()).toMatchObject({
    ok: true,
    value: expect.arrayContaining([
      expect.objectContaining({ id: "loop:loop-1", kind: "loop", status: "scheduled" }),
    ]),
  });
  transport.backgroundEvent({
    type: "task.completed",
    taskId: "task-run-1",
    exitCode: 0,
    output: "done",
  });
  expect(await nextEvent(iterator)).toMatchObject({
    type: "item.updated",
    update: { type: "output.append", text: "done" },
  });
  expect(await nextEvent(iterator)).toMatchObject({
    type: "item.completed",
    snapshot: { item: { exitCode: 0 }, outcome: { status: "succeeded" } },
  });
  await adapter.close();
});

it("tags live scheduled.fired children and leaves ordinary Subagents untagged", async () => {
  const transport = new FakeGrokTransport();
  const { adapter, session } = await openedSession(transport);
  transport.backgroundEvent({
    type: "subagent.spawned",
    nativeSubagentId: "helper",
    description: "general-purpose helper",
  });
  transport.backgroundEvent({
    type: "subagent.spawned",
    nativeSubagentId: "spawned-first",
    description: "loop: spawned first",
  });
  transport.backgroundEvent({
    type: "scheduled.created",
    taskId: "loop-1",
    prompt: "Disposable check",
    humanSchedule: "every minute",
  });
  transport.backgroundEvent({
    type: "scheduled.fired",
    taskId: "loop-1",
    prompt: "Disposable check",
    humanSchedule: "every minute",
    subagentId: "fired-first",
  });
  transport.backgroundEvent({
    type: "subagent.spawned",
    nativeSubagentId: "fired-first",
    description: "loop: fired first",
  });
  transport.backgroundEvent({
    type: "scheduled.fired",
    taskId: "loop-1",
    prompt: "Disposable check",
    humanSchedule: "every minute",
    subagentId: "spawned-first",
  });
  const children = session.backgroundActivity?.subagents?.() ?? [];
  const origin = (id: string) =>
    children.find((entry) => entry.state.nativeSubagentId === id)?.state.origin;
  expect(origin("fired-first")).toBe("scheduled");
  expect(origin("spawned-first")).toBe("scheduled");
  expect(origin("helper")).toBeUndefined();
  await adapter.close();
});

it("restores scheduled origin from native meta.json when scheduled.fired is absent from history", async () => {
  const grokHome = await mkdtemp(path.join(os.tmpdir(), "grok-scheduled-origin-"));
  const transport = new FakeGrokTransport();
  try {
    const sessionDirectory = grokNativeSessionDirectory(
      { cwd: "/synthetic", environment: { GROK_HOME: grokHome } },
      transport.sessionId,
    );
    await mkdir(path.join(sessionDirectory, "subagents", "loop-child"), { recursive: true });
    await writeFile(
      path.join(sessionDirectory, "subagents", "loop-child", "meta.json"),
      JSON.stringify({
        prompt:
          "<system-reminder>\nScheduled task task-1 (every minute). Earlier iterations, if any, appear above.\nRun the task below.",
      }),
    );
    await mkdir(path.join(sessionDirectory, "subagents", "helper"), { recursive: true });
    await writeFile(
      path.join(sessionDirectory, "subagents", "helper", "meta.json"),
      JSON.stringify({ prompt: "Investigate the helper task.", subagent_type: "general-purpose" }),
    );
    transport.replay = [
      {
        type: "scheduled.created",
        taskId: "task-1",
        prompt: "Disposable check",
        humanSchedule: "every minute",
      },
      {
        type: "subagent.spawned",
        nativeSubagentId: "loop-child",
        description: "loop: Disposable check",
      },
      {
        type: "subagent.spawned",
        nativeSubagentId: "helper",
        description: "general-purpose helper",
      },
    ];
    const { adapter, session } = await openedSession(transport, "create", undefined, {
      GROK_HOME: grokHome,
    });
    const children = session.backgroundActivity?.subagents?.() ?? [];
    const origin = (id: string) =>
      children.find((entry) => entry.state.nativeSubagentId === id)?.state.origin;
    expect(origin("loop-child")).toBe("scheduled");
    expect(origin("helper")).toBeUndefined();
    await adapter.close();
  } finally {
    await rm(grokHome, { recursive: true, force: true });
  }
});

it.each([
  { key: "subagent-completed-child", output: true, ephemeral: false },
  { key: "task-completed-child", output: true, ephemeral: false },
  { key: "fresh-empty", output: false, ephemeral: true },
  { key: "old", output: false, ephemeral: true },
  { key: "old", output: true, ephemeral: false, failed: true },
  { key: "old", output: true, ephemeral: false, failed: true, stopReason: "cancelled" },
  { key: "zero-item-worker", output: false, ephemeral: false, stopReason: "cancelled", goal: true },
])(
  "settles background occurrence $key with output=$output",
  async ({ key, output: hasOutput, ephemeral, failed, stopReason, goal }) => {
    const transport = new FakeGrokTransport();
    transport.replay = [
      { type: "user.text", text: "old prompt", metadata: { promptIndex: 0 } },
      { type: "turn.completed", nativeTurnKey: "old", stopReason: "end_turn" },
    ];
    let observer: Parameters<NonNullable<GrokAcpTransportLike["observeBackground"]>>[0] | undefined;
    Object.assign(transport, {
      observeBackground: (o: NonNullable<typeof observer>) => {
        observer = o;
      },
      goalControl: async () => ({ stopReason: "end_turn" }),
    });
    const { adapter, session } = await openedSession(transport);
    const events: HostEvent[] = [];
    const reading = (async () => {
      for await (const o of session.outputs) if (o.kind === "event") events.push(o.event);
    })();
    try {
      if (!observer) throw new Error("No observer");
      const user: GrokTransportEvent = {
        type: "user.text",
        text: "<system-reminder>Reminder</system-reminder>",
        metadata: { promptIndex: 1 },
      };
      const terminal: GrokTransportEvent = {
        type: "turn.completed",
        nativeTurnKey: key,
        stopReason: stopReason ?? "end_turn",
      };
      if (goal)
        transport.replay.push({
          type: "goal.changed",
          update: { goal_id: "goal", status: "active" },
        });
      transport.replay.push(user);
      observer.onEvent(user);
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.started")).toBe(true));
      const agent: GrokTransportEvent = { type: "agent.text", text: "Observed" };
      if (hasOutput) observer.onEvent(agent);
      observer.onEvent(terminal);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events.some((e) => e.type === "turn.completed")).toBe(false);
      if (hasOutput) transport.replay.push(agent);
      transport.replay.push(terminal);
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.completed")).toBe(true));
      const end = events.find((e) => e.type === "turn.completed");
      expect(end).toMatchObject({
        outcome: {
          status: failed ? "failed" : stopReason === "cancelled" ? "cancelled" : "succeeded",
        },
      });
      if (ephemeral) expect(end).toMatchObject({ ephemeral: true });
      else if (!failed) expect(end).toMatchObject({ nativeTurnRef: { nativeTurnKey: key } });
      if (failed)
        expect(end).toMatchObject({
          outcome: { error: { message: expect.stringMatching(/reused.*old/i) } },
        });
      else
        expect(await session.readSnapshot()).toMatchObject({
          ok: true,
          value: {
            turns: ephemeral
              ? [expect.anything()]
              : [
                  expect.anything(),
                  expect.objectContaining({
                    nativeTurnRef: expect.objectContaining({ nativeTurnKey: key }),
                  }),
                ],
          },
        });
    } finally {
      await adapter.close();
      await reading;
    }
  },
);

it.each(["complete", "active"])(
  "clears a %s goal with an active worker using native completion semantics",
  async (status) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grok-clear-worker-"));
    const environment = { GROK_HOME: root };
    const transport = new FakeGrokTransport();
    const directory = grokNativeSessionDirectory(
      { cwd: "/synthetic", environment },
      transport.sessionId,
    );
    await mkdir(path.join(directory, "goal"), { recursive: true });
    const state = {
      goal_id: "goal",
      objective: "smoke",
      status,
      token_budget: null,
      tokens_used_high_water: 1,
      elapsed_ms: 1000,
      created_at: new Date().toISOString(),
    };
    await writeFile(path.join(directory, "goal/state.json"), JSON.stringify(state));
    let observer: Parameters<NonNullable<GrokAcpTransportLike["observeBackground"]>>[0] | undefined;
    const nativeControl = vi.fn(async () => {
      await rm(path.join(directory, "goal/state.json"));
      return { stopReason: "end_turn" };
    });
    Object.assign(transport, {
      observeBackground: (o: NonNullable<typeof observer>) => {
        observer = o;
      },
      goalControl: nativeControl,
    });
    const { adapter, session } = await openedSession(transport, "create", undefined, environment);
    const events: HostEvent[] = [];
    const reading = (async () => {
      for await (const o of session.outputs) if (o.kind === "event") events.push(o.event);
    })();
    try {
      if (!observer) throw new Error("No observer");
      const user: GrokTransportEvent = {
        type: "user.text",
        text: "<system-reminder>Goal</system-reminder>",
        metadata: { promptIndex: 0 },
      };
      const agent: GrokTransportEvent = { type: "agent.text", text: "Worker finished" };
      transport.replay.push(user, agent);
      observer.onEvent(agent);
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.started")).toBe(true));
      if (!session.goals) throw new Error("Missing goals");
      const clearing = session.goals.clear({ origin: null });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(transport.cancel).toHaveBeenCalledTimes(status === "complete" ? 0 : 1);
      expect(nativeControl).not.toHaveBeenCalled();
      const terminal: GrokTransportEvent = {
        type: "turn.completed",
        nativeTurnKey: "worker",
        stopReason: status === "complete" ? "end_turn" : "cancelled",
      };
      transport.replay.push(terminal);
      observer.onEvent(terminal);
      expect(await clearing).toMatchObject({ ok: true, value: { cleared: true } });
      expect(events.find((e) => e.type === "turn.completed")).toMatchObject({
        outcome: { status: status === "complete" ? "succeeded" : "cancelled" },
        nativeTurnRef: { nativeTurnKey: "worker" },
      });
      expect(nativeControl).toHaveBeenCalledOnce();
    } finally {
      await adapter.close();
      await reading;
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  "projects native goal helpers by confirmed parent identity, post-terminal=%s",
  async (postTerminal) => {
    const transport = new FakeGrokTransport();
    let observer: Parameters<NonNullable<GrokAcpTransportLike["observeBackground"]>>[0] | undefined;
    Object.assign(transport, {
      observeBackground: (o: NonNullable<typeof observer>) => {
        observer = o;
      },
      goalControl: async () => ({ stopReason: "end_turn" }),
    });
    const { adapter, session } = await openedSession(transport);
    const events: HostEvent[] = [];
    const reading = (async () => {
      for await (const o of session.outputs) if (o.kind === "event") events.push(o.event);
    })();
    try {
      if (!observer) throw new Error("No observer");
      const nativeObserver = observer;
      const emit = (e: GrokTransportEvent) => {
        transport.replay.push(e);
        nativeObserver.onEvent(e);
      };
      const spawn = (id: string, parentPromptId = "worker"): GrokTransportEvent => ({
        type: "subagent.spawned",
        nativeSubagentId: id,
        parentPromptId,
        childSessionId: id,
        attemptId: `attempt-${id}`,
        description: id,
        model: id === "planner" ? "grok-4.6" : "sonnet",
      });
      const finish = (id: string): GrokTransportEvent => ({
        type: "subagent.finished",
        nativeSubagentId: id,
        status: "completed",
      });
      emit(spawn("planner"));
      emit(finish("planner"));
      emit({
        type: "user.text",
        text: "<system-reminder>Goal</system-reminder>",
        metadata: { promptIndex: 0 },
      });
      emit({ type: "agent.text", text: "Done" });
      for (const id of ["skeptic-1", "skeptic-2", "skeptic-3"]) {
        emit(spawn(id));
        emit(finish(id));
      }
      emit(spawn("wrong-parent", "not-worker"));
      emit(finish("wrong-parent"));
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.started")).toBe(true));
      expect(
        events.filter((e) => e.type === "item.started" && e.item.type === "subagentDelegation"),
      ).toHaveLength(0);
      if (!postTerminal) {
        emit(spawn("summarizer"));
        emit(finish("summarizer"));
      }
      emit({
        type: "turn.completed",
        nativeTurnKey: "worker",
        stopReason: postTerminal ? "cancelled" : "end_turn",
      });
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.completed")).toBe(true));
      if (postTerminal) {
        emit(spawn("summarizer"));
        emit(finish("summarizer"));
      }
      const cards = events
        .filter((e) => e.type === "item.started")
        .flatMap((e) => (e.item.type === "subagentDelegation" ? e.item.subagents : []));
      expect(cards.map((c) => c.nativeSubagentId)).toEqual(
        postTerminal
          ? ["planner", "skeptic-1", "skeptic-2", "skeptic-3"]
          : ["planner", "skeptic-1", "skeptic-2", "skeptic-3", "summarizer"],
      );
      const reopened = await session.readSnapshot();
      expect(reopened.ok).toBe(true);
      if (reopened.ok)
        expect(
          reopened.value.turns[0]?.items
            .flatMap((s) => (s.item.type === "subagentDelegation" ? s.item.subagents : []))
            .map((c) => c.nativeSubagentId),
        ).toEqual(["planner", "skeptic-1", "skeptic-2", "skeptic-3", "summarizer"]);
    } finally {
      await adapter.close();
      await reading;
    }
  },
);

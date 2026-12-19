import { GrokGoals, readGrokGoal } from "./grok-goals.js";
import {
  configureSubagentEvent,
  configureSubagentSnapshot,
  type SubagentConfiguration,
} from "@codexhost/harness-adapter";
import { subagentConfiguration } from "@codexhost/harness-adapter";
import { createGrokUsageStatistics } from "./usage-statistics.js";
import { grokCommandCatalog, grokGoalPrompt } from "./grok-commands.js";
import { randomUUID } from "node:crypto";
import { grokTextItemId } from "./grok-text-item-id.js";
import { grokPromptStopError } from "./grok-stop-diagnostic.js";
import { settledGrokAgentMessages } from "./grok-agent-messages.js";
import { readGrokCredentials } from "./grok-credential-export.js";
import path from "node:path";
import { applyGrokComputerUsePreference } from "@codexhost/harness-plugin-files";

import type {
  PermissionOption,
  PromptResponse,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import {
  unsupportedSteer,
  HarnessOutputChannel,
  liveHarnessCommandPrompt,
  mergeLiveHarnessCommands,
  validateHostApprovalResponse,
  type HarnessAdapter,
  type HarnessAuthCapability,
  type HarnessBackgroundActivityCapability,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessInspection,
  type HarnessModelRef,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HarnessSubagentCapability,
  type HostAgentMessageItem,
  type HostApprovalInteraction,
  type HostCommand,
  type HostCommandExecutionItem,
  type HostContextCompactionItem,
  type HostEvent,
  type HostFileChangeItem,
  type HostItem,
  type HostItemOutcome,
  type HostSubagentState,
  type HostItemSnapshot,
  type HostReasoningItem,
  type HostThreadSnapshot,
  type HostUsage,
  type InspectHarnessInput,
  type HarnessModelUsability,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type OpenSessionInput,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import { LocalMediaMarkdownStream } from "@codexhost/harness-adapter/local-media-markdown";
import {
  type HarnessCommandCatalog,
  harnessIdSchema,
  type HarnessPermissionModeId,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  nativeSessionRefSchema,
  type HarnessId,
  type HarnessThinkingOptionId,
  type HostInteractionId,
  type HostTurnId,
  type NativeCheckpointRef,
  type NativeSessionRef,
  type NativeTurnRef,
  type QuestionAutoResolution,
} from "@codexhost/shared-contracts";

import {
  GrokAcpTransport,
  GrokTransportError,
  grokNativeSessionDirectory,
  locateGrokNativeSession,
  readGrokNativeHistory,
  type GrokAcpTransportOptions,
  type GrokNativeSessionLocation,
  type GrokOpenInput,
  type GrokOpenResult,
  type GrokPermissionRequest,
  type GrokTransportEvent,
} from "./acp-transport.js";
import { GrokSteerMissedTurnError } from "./grok-interject.js";
import {
  grokMcpElicitCancel,
  grokMcpElicitResponseForAction,
  projectGrokMcpElicitApproval,
  type GrokMcpElicitFormRequest,
  type GrokMcpElicitResponse,
} from "./grok-elicitation.js";
import {
  GrokQuestions,
  type GrokQuestionRequest,
  type GrokQuestionResponse,
} from "./grok-questions.js";
import {
  GrokPlanApprovals,
  type GrokPlanApprovalRequest,
  type GrokPlanApprovalResponse,
} from "./grok-plan-approval.js";
import { GrokSessionImport } from "./session-import.js";
import { grokMediaResolveRoots } from "./local-media-markdown.js";
import { GrokSubagentLifecycle } from "./grok-subagent-lifecycle.js";
import {
  grokNativeSubagentId,
  grokSubagentBackground,
  grokSubagentDescription,
  grokSubagentModel,
  grokSubagentOperation,
  grokSubagentPrompt,
  grokSubagentResultSummary,
  grokSubagentRole,
  grokSubagentWaitSettlements,
} from "./grok-subagent.js";
import type { GrokCompactResult } from "./grok-manual-compaction.js";
import { projectGrokFileChanges } from "./grok-file-change.js";
import {
  grokGeneratedImageItem,
  mergeGrokGeneratedImage,
  projectGrokGeneratedImage,
  type GrokGeneratedImage,
} from "./grok-generated-image.js";
import { forkGrokSession } from "./grok-fork.js";
import { mapGrokReplay } from "./grok-history.js";
import {
  classifyGrokHistory,
  grokBackgroundOwnedTurn,
  grokForeignBackgroundEvent,
  grokPromptIndex,
  GrokNativeIdentityReuseError,
  selectGrokSettledTurn,
} from "./grok-history-groups.js";
import { rewindGrokSession } from "./grok-rewind.js";
import {
  GROK_DEFAULT_PERMISSION_MODE_ID,
  GROK_PERMISSION_MODE_CATALOG,
  GROK_PLAN_MODE_ID,
  grokCatalogPermissionModeId,
  isGrokPlanModeId,
} from "./permission-modes.js";
import {
  applyGrokToolProjection,
  DEFAULT_GROK_TOOL_OUTPUT_LIMIT,
  grokToolLabel,
  hasGrokToolProjection,
  projectGrokToolOutput,
  startGrokToolItem,
  type GrokProjectedToolItem,
} from "./grok-tool-output.js";
import {
  applyGrokScheduledEvent,
  collectGrokScheduledLoops,
  collectGrokScheduledTaskIds,
  grokBackgroundCompletionOutcome,
  grokBackgroundTaskId,
  grokToolIsBackgrounded,
  type GrokScheduledLoop,
} from "./grok-background.js";
import { createGrokActivity } from "./grok-activity.js";
import { GrokBackgroundItems } from "./grok-background-items.js";
import {
  normalizeStoredGrokModelRef,
  modelStateFromInitialize,
  modelStateFromSessionResponse,
  stateForGrokModel,
  type GrokModelState,
} from "./grok-models.js";
import { fetchGrokAccount, fetchGrokCredits, type GrokCreditsSnapshot } from "./grok-credits.js";
import { GrokAuthCapability } from "./auth.js";
import { resolveGrokExecutable } from "./command.js";
import type { HarnessAccountSnapshot } from "@codexhost/shared-contracts";
import {
  combineUsage,
  GrokTurnUsage,
  sessionCostFromNative,
  sessionUsageFromHistory,
  usageFromCompact,
  usageFromSignals,
  usageFromUpdate,
} from "./grok-usage.js";
import {
  GROK_LIVE_COMMAND_ID_PREFIX,
  grokLiveCommands,
  type GrokAvailableCommand,
} from "./grok-slash-commands.js";

export interface GrokAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  closeTimeoutMs?: number;
  toolOutputLimit?: number;
  authSlotsDir?: string;
  loginTimeoutMs?: number;
}

export interface GrokAdapterDependencies {
  createTransport(options: GrokAcpTransportOptions): GrokAcpTransportLike;
  randomUUID(): string;
  fetchCredits?(input: { environment?: NodeJS.ProcessEnv }): Promise<GrokCreditsSnapshot | null>;
  fetchAccount?(input: {
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<HarnessAccountSnapshot | null>;
}

export interface GrokAcpTransportLike {
  readonly sessionId: string;
  readonly stderrTail?: string;
  inspect(): Promise<GrokOpenResult["initialize"]>;
  open(input: GrokOpenInput): Promise<GrokOpenResult>;
  getHistory(): Promise<GrokTransportEvent[]>;
  getUsage(): Promise<unknown>;
  readHistory(sessionId: string, cwd?: string): Promise<GrokTransportEvent[]>;
  locateSession(sessionId: string): Promise<GrokNativeSessionLocation | null>;
  deleteSession(sessionId: string): Promise<void>;
  questionActivity?(toolCallId: string): Promise<QuestionAutoResolution | null>;
  runTurn(
    text: string,
    onEvent: (event: GrokTransportEvent) => void,
    onPermission: (request: GrokPermissionRequest) => Promise<RequestPermissionResponse>,
    onElicitation: (request: GrokMcpElicitFormRequest) => Promise<GrokMcpElicitResponse>,
    onQuestion: (request: GrokQuestionRequest) => Promise<GrokQuestionResponse>,
    onPlanApproval?: (request: GrokPlanApprovalRequest) => Promise<GrokPlanApprovalResponse>,
  ): Promise<PromptResponse>;
  compact(
    userContext: string | undefined,
    onEvent: (event: GrokTransportEvent) => void,
  ): Promise<GrokCompactResult>;
  interject?(text: string, interjectionId?: string): Promise<{ status: "queued" }>;
  setModel(modelId: string, reasoningEffort?: string, contextWindowTokens?: number): Promise<void>;
  setPermissionMode(permissionModeId: HarnessPermissionModeId): Promise<void>;
  setSessionMode?(modeId: "plan" | "default"): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  /** Latest native command list of the open Session; absent on older transports. */
  readonly availableCommands?: readonly GrokAvailableCommand[] | null;
  goalControl?(text: string): Promise<PromptResponse>;
  observeBackground?(observer: {
    onEvent(event: GrokTransportEvent): void;
    onPermission(request: GrokPermissionRequest): Promise<RequestPermissionResponse>;
    onElicitation(request: GrokMcpElicitFormRequest): Promise<GrokMcpElicitResponse>;
    onQuestion(request: GrokQuestionRequest): Promise<GrokQuestionResponse>;
    onPlanApproval?(request: GrokPlanApprovalRequest): Promise<GrokPlanApprovalResponse>;
  }): void;
  killTask?(
    taskId: string,
    source?: "clientUi" | "teardown",
  ): Promise<"killed" | "already_exited" | "not_found">;
  listTasks?(): Promise<unknown>;
  getSubagent?(id: string): Promise<unknown>;
  deleteScheduledTask?(taskId: string): Promise<boolean>;
}

interface ActiveTool {
  item: GrokProjectedToolItem;
  status?: string;
  generatedImage?: GrokGeneratedImage;
  rawInput?: unknown;
}

interface ActiveApproval {
  kind: "permission";
  interaction: HostApprovalInteraction;
  options: Map<string, PermissionOption>;
  resolve(response: RequestPermissionResponse): void;
}

interface ActiveElicitation {
  kind: "elicitation";
  nativeToolCallId: string;
  interaction: HostApprovalInteraction;
  resolve(response: GrokMcpElicitResponse): void;
}

interface ActiveTurn {
  command: TurnStartCommand;
  textIdentity: { turnIndex: number; agentMessage: number; reasoning: number };
  usage?: GrokTurnUsage;
  agent: HostAgentMessageItem | null;
  agentMessageId: string | null;
  agentMedia: LocalMediaMarkdownStream | null;
  reasoning: HostReasoningItem | null;
  reasoningMessageId: string | null;
  compactionItem: HostContextCompactionItem | null;
  compactionContextWindow: number | undefined;
  compactionTerminal: Extract<GrokTransportEvent, { type: "compaction.completed" }> | null;
  tools: Map<string, ActiveTool>;
  subagents: GrokSubagentLifecycle;
  completedItems: HostItemSnapshot[];
  approvals: Map<HostInteractionId, ActiveApproval>;
  elicitations: Map<HostInteractionId, ActiveElicitation>;
  questions: GrokQuestions;
  planApprovals: GrokPlanApprovals;
  cancellationRequested: boolean;
  beforeNativeTurnKeys: Set<string>;
  historyStart: number;
  backgroundPromptIndex?: number | undefined;
  catalogCommand: boolean;
  completion: Promise<void>;
  resolveCompletion(): void;
}

type SessionPhase = "open" | "closing" | "closed" | "faulted";

const grokHarnessId = harnessIdSchema.parse("grok");
function capabilitiesForModels(modelState: GrokModelState): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: modelState.catalog.models.length > 0,
      selectThinkingOption: modelState.catalog.thinkingOptions.length > 0,
      selectPermissionMode: true,
      permissionModeScope: "live",
    },
    history: {
      fork: true,
      forkAcrossCwd: true,
      rollbackLastTurn: true,
      rollbackToCheckpoint: true,
    },
    subagents: { observe: true, readTranscript: true },
  };
}
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const INSPECTION_CACHE_TTL_MS = 30_000;

function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

function normalizeError(error: unknown, fallback: HarnessError["code"]): HarnessError {
  if (error instanceof GrokTransportError) {
    return {
      code: error.kind,
      message: error.message,
      retryable: !["notInstalled", "protocolError"].includes(error.kind),
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    };
  }
  return {
    code: fallback,
    message: error instanceof Error ? error.message : String(error),
    retryable: fallback === "unavailable" || fallback === "nativeFailure",
  };
}

function nativeRef(sessionId: string): NativeSessionRef {
  return nativeSessionRefSchema.parse({
    harnessId: grokHarnessId,
    nativeSessionId: sessionId,
    formatVersion: 1,
  });
}

const grokGlobalAlwaysApproveOptionIds = new Set(["always-allow", "enable-always-approve"]);

function projectGrokPermissionOptions(options: PermissionOption[]): Array<{
  id: string;
  label: string;
  effect: "allowOnce" | "allowAlways" | "deny";
  option: PermissionOption;
}> {
  const allowOnce = options.find(({ kind }) => kind === "allow_once");
  const deny = options.find(({ kind }) => kind === "reject_once");
  if (!allowOnce || !deny) return [];

  const allowAlways = options.find(
    ({ kind, optionId }) =>
      kind === "allow_always" && !grokGlobalAlwaysApproveOptionIds.has(optionId),
  );
  return [
    { id: "allow-once", label: "Allow once", effect: "allowOnce", option: allowOnce },
    ...(allowAlways
      ? [
          {
            id: "allow-always",
            label: "Always allow",
            effect: "allowAlways" as const,
            option: allowAlways,
          },
        ]
      : []),
    { id: "deny", label: "Deny", effect: "deny", option: deny },
  ];
}

function terminalOutcome(response: PromptResponse, cancelled: boolean): TurnOutcome {
  if (response.stopReason === "cancelled" || cancelled) {
    return { status: "cancelled", reason: "Cancelled by user" };
  }
  if (response.stopReason === "end_turn") return { status: "succeeded" };
  return {
    status: "failed",
    error: grokPromptStopError(response),
  };
}

class GrokHarnessSession implements HarnessSession {
  readonly harnessId: HarnessId = grokHarnessId;
  readonly capabilities: HarnessSessionCapabilities;
  readonly readCapabilities: () => Promise<HarnessSessionCapabilities>;
  readonly commands: HarnessCommandCapability;
  readonly goals?: GrokGoals;
  #backgroundQueue: Promise<void> = Promise.resolve();
  #goalCommand: Promise<void> | null = null;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #closeTimeoutMs: number;
  readonly #cwd: string;
  readonly #mediaRoots: readonly string[];
  readonly #sessionDirectory: string;
  readonly #modelState: GrokModelState;
  readonly #onClosed: () => void;
  readonly #refreshCredits: () => Promise<unknown>;
  readonly #randomUUID: () => string;
  readonly #snapshot: HostThreadSnapshot;
  readonly #toolOutputLimit: number;
  readonly #transport: GrokAcpTransportLike;
  #active: ActiveTurn | null = null;
  #closePromise: Promise<void> | null = null;
  #configuring = false;
  #phase: SessionPhase = "open";
  #state: HarnessSessionState;
  #permissionPolicyId: HarnessPermissionModeId;
  #usage: HostUsage | null = null;
  readonly #initialCostUsd: number;
  #costRequest = 0;
  #historyLength: number;
  #goalHelpers: Array<
    Extract<GrokTransportEvent, { type: "subagent.spawned" | "subagent.finished" }>
  > = [];
  readonly backgroundActivity: HarnessBackgroundActivityCapability;
  #nativeTasksRunning = false;
  readonly #backgroundItems: GrokBackgroundItems;
  readonly #loops: Map<string, GrokScheduledLoop>;
  readonly #observedLoopIds = new Set<string>();
  readonly #scheduledTaskIds: Set<string>;
  readonly #scheduledChildIds = new Set<string>();
  readonly #activityChildren = new Map<string, HostSubagentState>();
  readonly #earlyBackground = new Map<
    string,
    Extract<GrokTransportEvent, { type: "task.backgrounded" }>
  >();
  readonly #pendingBackground = new Map<
    string,
    { turnId: HostTurnId; item: HostCommandExecutionItem }
  >();

  constructor(
    cwd: string,
    transport: GrokAcpTransportLike,
    opened: GrokOpenResult,
    modelState: GrokModelState,
    onClosed: () => void,
    options: {
      closeTimeoutMs: number;
      history: GrokTransportEvent[];
      initialUsage?: HostUsage | null;
      initialPermissionModeId: HarnessPermissionModeId;
      knownTurnRefs?: NativeTurnRef[];
      randomUUID: () => string;
      refreshCredits: () => Promise<unknown>;
      sessionDirectory: string;
      readChild(id: string): Promise<HarnessResult<HostThreadSnapshot>>;
      toolOutputLimit: number;
    },
  ) {
    this.#cwd = cwd;
    this.#historyLength = options.history.length;
    this.#sessionDirectory = options.sessionDirectory;
    this.#mediaRoots = grokMediaResolveRoots(cwd, options.sessionDirectory);
    this.#transport = transport;
    this.#modelState = modelState;
    this.#onClosed = onClosed;
    this.#refreshCredits = options.refreshCredits;
    this.#closeTimeoutMs = options.closeTimeoutMs;
    this.#randomUUID = options.randomUUID;
    this.#toolOutputLimit = options.toolOutputLimit;
    this.#backgroundItems = new GrokBackgroundItems({
      outputLimit: options.toolOutputLimit,
      emit: (event) => this.#event(event),
    });
    this.#loops = collectGrokScheduledLoops(options.history);
    this.#scheduledTaskIds = collectGrokScheduledTaskIds(options.history);
    for (const event of options.history) {
      if (event.type === "scheduled.fired" && event.subagentId) {
        this.#scheduledChildIds.add(event.subagentId);
      }
      this.#observeActivityChild(event);
    }
    this.backgroundActivity = createGrokActivity({
      sessionId: opened.sessionId,
      directory: options.sessionDirectory,
      loops: this.#loops,
      observedLoopIds: this.#observedLoopIds,
      children: this.#activityChildren,
      scheduledTaskIds: this.#scheduledTaskIds,
      scheduledChildIds: this.#scheduledChildIds,
      outputLimit: options.toolOutputLimit,
      commandItemId: (taskId) => this.#backgroundItems.commandItemId(taskId),
      observeTasks: (tasks) => {
        this.#nativeTasksRunning = tasks.some((task) => !task.completed);
        for (const task of tasks)
          if (task.completed)
            this.#backgroundItems.settle(
              task.task_id,
              grokBackgroundCompletionOutcome({
                ...(task.exit_code !== undefined ? { exitCode: task.exit_code } : {}),
                ...(task.signal ? { signal: task.signal } : {}),
                ...(task.explicitly_killed ? { explicitlyKilled: true } : {}),
              }),
              task.output,
              undefined,
              task.exit_code,
              task.truncated,
            );
      },
      readChild: options.readChild,
      isOpen: () => this.#phase === "open",
      ...(transport.getSubagent ? { getChild: transport.getSubagent.bind(transport) } : {}),
      ...(transport.listTasks ? { listTasks: transport.listTasks.bind(transport) } : {}),
      ...(transport.killTask ? { killTask: transport.killTask.bind(transport) } : {}),
      ...(transport.deleteScheduledTask
        ? { deleteLoop: transport.deleteScheduledTask.bind(transport) }
        : {}),
    });
    this.initialUsage = options.initialUsage ?? null;
    this.#usage = this.initialUsage;
    this.#initialCostUsd = this.initialUsage?.totalCostUsd ?? 0;
    this.capabilities = ((session) => ({
      ...capabilitiesForModels(modelState),
      ...(transport.observeBackground ? { autonomousTurns: { observe: true as const } } : {}),
      get steer(): boolean {
        return session.#canSteerActiveTurn();
      },
    }))(this);
    this.commands = {
      list: async () => ({ ok: true, value: this.#liveCommandCatalog() }),
      execute: (command) => this.#executeHarnessCommand(command),
    };
    this.readCapabilities = async () => ({
      ...this.capabilities,
      ...capabilitiesForModels(this.#modelState),
      steer: this.#canSteerActiveTurn(),
    });
    this.#permissionPolicyId = isGrokPlanModeId(options.initialPermissionModeId)
      ? GROK_DEFAULT_PERMISSION_MODE_ID
      : options.initialPermissionModeId;
    const restoredPlan =
      options.history.findLast(
        (event): event is Extract<GrokTransportEvent, { type: "session.mode" }> =>
          event.type === "session.mode",
      )?.modeId === "plan";
    this.#state = stateForGrokModel(
      modelState,
      { nativeRef: nativeRef(opened.sessionId) },
      modelState.currentModel,
      modelState.currentThinkingOptionId,
      isGrokPlanModeId(options.initialPermissionModeId) || restoredPlan
        ? GROK_PLAN_MODE_ID
        : options.initialPermissionModeId,
    );
    this.initialState = this.#state;
    this.#snapshot = {
      ...mapGrokReplay(
        options.history,
        this.harnessId,
        opened.sessionId,
        cwd,
        options.knownTurnRefs,
        this.#toolOutputLimit,
        options.sessionDirectory,
      ),
      state: this.#state,
    };
    this.outputs = this.#channel.outputs;
    const goalControl = transport.goalControl?.bind(transport);
    if (goalControl && transport.observeBackground) {
      const goals = new GrokGoals(
        options.sessionDirectory,
        async (prompt, signal) => {
          if (this.#phase !== "open" || this.#configuring)
            throw new Error("Grok Session cannot control goals during configuration");
          const active = this.#active;
          if (active) {
            if (!["/goal pause", "/goal clear"].includes(prompt))
              throw new Error("Pause the active Grok worker before changing its goal");
            const before = await readGrokGoal(this.#sessionDirectory);
            const current = await goals.read();
            if (!current.ok) throw new Error(current.error.message);
            signal.throwIfAborted();
            if (prompt !== "/goal clear" || current.value?.status !== "complete") {
              const cancelled = await this.#cancel({
                type: "turn.cancel",
                turnId: active.command.turnId,
              });
              if (!cancelled.ok) throw new Error(cancelled.error.message);
            }
            await new Promise<void>((resolve, reject) => {
              const aborted = () =>
                reject(new Error("Grok goal control timed out waiting for its worker"));
              signal.addEventListener("abort", aborted, { once: true });
              if (signal.aborted) aborted();
              void active.completion.then(() => {
                signal.removeEventListener("abort", aborted);
                resolve();
              });
            });
            const after = await readGrokGoal(this.#sessionDirectory);
            if (before?.state.goal_id !== after?.state.goal_id)
              throw new Error("Grok goal changed while waiting for its worker");
          }
          signal.throwIfAborted();
          if (this.#phase !== "open" || this.#active)
            throw new Error("Grok Session changed while controlling its goal");
          return goalControl(prompt);
        },
        (goal) => this.#event({ type: "goal.changed", goal }),
        30_000,
        () => transport.getHistory(),
      );
      this.goals = goals;
    }
    if (transport.observeBackground) {
      const goals = this.goals;
      transport.observeBackground({
        onEvent: (event) => {
          if (event.type === "goal.changed") {
            if (!goals) return;
            void goals
              .observe(event.update)
              .catch((error) =>
                this.handleTransportFault(new GrokTransportError("protocolError", String(error))),
              );
            return;
          }
          if (this.#applyBackgroundLifecycle(event)) return;
          this.#backgroundQueue = this.#backgroundQueue
            .then(() => this.#backgroundEvent(event))
            .catch((error) =>
              this.handleTransportFault(new GrokTransportError("protocolError", String(error))),
            );
        },
        onPermission: async (request) => {
          await this.#backgroundQueue;
          return this.#active
            ? this.#requestPermission(this.#active, request)
            : { outcome: { outcome: "cancelled" } };
        },
        onElicitation: async (request) => {
          await this.#backgroundQueue;
          return this.#active
            ? this.#requestElicitation(this.#active, request)
            : grokMcpElicitCancel();
        },
        onQuestion: async (request) => {
          await this.#backgroundQueue;
          return this.#active ? this.#active.questions.ask(request) : { outcome: "cancelled" };
        },
        onPlanApproval: async (request) => {
          await this.#backgroundQueue;
          return this.#active ? this.#active.planApprovals.ask(request) : { outcome: "cancelled" };
        },
      });
      void goals?.read();
    }
  }

  async questionActivity(
    interactionId: HostInteractionId,
  ): Promise<HarnessResult<QuestionAutoResolution | null>> {
    const active = this.#active;
    if (this.#phase !== "open" || !active || active.cancellationRequested)
      return { ok: true, value: null };
    try {
      const timeout = await active.questions.activity(
        interactionId,
        (toolCallId) => this.#transport.questionActivity?.(toolCallId) ?? Promise.resolve(null),
      );
      return {
        ok: true,
        value: this.#active === active && !active.cancellationRequested ? timeout : null,
      };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
  }

  currentConfiguration(): {
    model: HarnessModelRef;
    thinkingOptionId?: HarnessThinkingOptionId;
    permissionModeId?: HarnessPermissionModeId;
  } {
    return {
      model: this.#state.effectiveModel ?? this.#modelState.currentModel,
      ...(this.#state.effectiveThinkingOptionId
        ? { thinkingOptionId: this.#state.effectiveThinkingOptionId }
        : {}),
      ...(this.#state.effectivePermissionModeId
        ? { permissionModeId: this.#state.effectivePermissionModeId }
        : {}),
    };
  }

  #subagentConfiguration(): SubagentConfiguration {
    const state = this.#state;
    const model = state.effectiveModel ? state.effectiveModel.id : undefined;
    return {
      ...(model ? { model } : {}),
      ...(state.effectiveThinkingOptionId
        ? { reasoningEffort: state.effectiveThinkingOptionId }
        : {}),
    };
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    const result = await this.#readSnapshot();
    return result.ok
      ? { ok: true, value: configureSubagentSnapshot(result.value, this.#subagentConfiguration()) }
      : result;
  }

  async #readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Grok Session is not open") };
    }
    if (this.#active || this.#configuring || this.#goalCommand || this.goals?.busy) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session cannot read history during another operation",
          retryable: true,
        },
      };
    }
    try {
      await this.#refreshSnapshot();
      return { ok: true, value: { ...this.#snapshot, state: this.#state } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
  }

  execute(command: HarnessCommandInvocation): Promise<HarnessResult<HarnessCommandAccepted>>;
  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(
    command: HostCommand | HarnessCommandInvocation,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
      | HarnessCommandAccepted
    >
  > {
    if (this.#phase !== "open")
      return { ok: false, error: invalidState("Grok Session is not open") };
    if ("commandId" in command) return this.#executeHarnessCommand(command);
    if (command.type === "turn.steer") return this.#steer(command);
    if (command.type === "turn.cancel") return this.#cancel(command);
    if (command.type === "interaction.respond") return this.#respond(command);
    if (command.type === "model.select") return this.#selectModel(command);
    if (command.type === "thinking.select") return this.#selectThinking(command);
    if (command.type === "permissionMode.select") return this.#selectPermissionMode(command);
    return this.#startTurn(command);
  }

  async #startTurn(
    command: TurnStartCommand,
    catalogCommand = false,
  ): Promise<HarnessResult<TurnStartAccepted>> {
    if (this.#active || this.#configuring || this.#goalCommand || this.goals?.busy) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session already has an active operation",
          retryable: true,
        },
      };
    }
    if (this.goals?.active)
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Pause the native Grok goal before starting a user Turn",
          retryable: true,
        },
      };
    const text = command.input.map(({ text }) => text).join("\n");
    if (text.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok text Turn must not be empty",
          retryable: false,
        },
      };
    }
    try {
      await this.#refreshSnapshot();
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
    const active = this.#newActive(command, catalogCommand);
    this.#active = active;
    this.#event({ type: "turn.started", turnId: command.turnId });
    void this.#transport
      .runTurn(
        text,
        (event) => this.#handleEvent(active, event),
        (request) => this.#requestPermission(active, request),
        (request) => this.#requestElicitation(active, request),
        (request) =>
          this.#active === active && this.#phase === "open" && !active.cancellationRequested
            ? active.questions.ask(request)
            : Promise.resolve({ outcome: "cancelled" }),
        (request) =>
          this.#active === active && this.#phase === "open" && !active.cancellationRequested
            ? active.planApprovals.ask(request)
            : Promise.resolve({ outcome: "cancelled" }),
      )
      .finally(() => {
        active.questions.cancel();
        active.planApprovals.cancel();
      })
      .then(
        (response) =>
          this.#settleFromHistory(
            active,
            terminalOutcome(response, active.cancellationRequested),
            response,
          ),
        (error) =>
          this.#settleFromHistory(active, {
            status: "failed",
            error: normalizeError(error, "nativeFailure"),
          }),
      );
    return { ok: true, value: { turnId: command.turnId } };
  }

  #canSteerActiveTurn(): boolean {
    const active = this.#active;
    return (
      this.#phase === "open" &&
      active != null &&
      !active.cancellationRequested &&
      !active.catalogCommand &&
      !active.command.turnId.startsWith("grok-autonomous-") &&
      typeof this.#transport.interject === "function"
    );
  }

  async #steer(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    const active = this.#active;
    if (!this.#canSteerActiveTurn() || !active || active.command.turnId !== command.turnId) {
      if (typeof this.#transport.interject !== "function") return unsupportedSteer("Grok");
      return { ok: false, error: invalidState("Grok steer target is not the active Turn") };
    }
    const text = command.input.map((input) => input.text).join("\n");
    if (text.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok steer text must not be empty",
          retryable: false,
        },
      };
    }
    const interject = this.#transport.interject;
    if (!interject) return unsupportedSteer("Grok");
    try {
      await interject.call(this.#transport, text, this.#randomUUID());
    } catch (error) {
      if (error instanceof GrokSteerMissedTurnError) {
        return { ok: false, error: invalidState("Grok steer missed the active Turn") };
      }
      if (
        error instanceof GrokTransportError &&
        error.kind === "protocolError" &&
        /method not found/iu.test(error.message)
      ) {
        return unsupportedSteer("Grok");
      }
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
    return { ok: true, value: { accepted: true } };
  }

  #newActive(command: TurnStartCommand, catalogCommand = false): ActiveTurn {
    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const active: ActiveTurn = {
      command,
      textIdentity: { turnIndex: this.#snapshot.turns.length, agentMessage: 0, reasoning: 0 },
      usage: new GrokTurnUsage(this.#usage, this.#snapshot.turns.length === 0),
      agent: null,
      agentMessageId: null,
      agentMedia: null,
      reasoning: null,
      reasoningMessageId: null,
      compactionItem: null,
      compactionContextWindow: undefined,
      compactionTerminal: null,
      tools: new Map(),
      subagents: this.#createSubagents(),
      completedItems: [],
      approvals: new Map(),
      elicitations: new Map(),
      questions: new GrokQuestions(command.turnId, this.#randomUUID, (output) =>
        this.#channel.emit(output),
      ),
      planApprovals: new GrokPlanApprovals(command.turnId, this.#randomUUID, (output) =>
        this.#channel.emit(output),
      ),
      cancellationRequested: false,
      beforeNativeTurnKeys: new Set(
        this.#snapshot.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey),
      ),
      historyStart: this.#historyLength,
      catalogCommand,
      completion,
      resolveCompletion,
    };
    return active;
  }

  hasBackgroundWork(): boolean {
    return (
      this.goals?.active === true ||
      this.#backgroundItems.taskIds().length > 0 ||
      this.#nativeTasksRunning ||
      this.#loops.size > 0 ||
      this.#pendingBackground.size > 0 ||
      [...this.#activityChildren.values()].some(
        (child) => child.status === "running" || child.status === "pending",
      )
    );
  }

  async stopBackgroundWork(): Promise<HarnessResult<void>> {
    const listed = await this.backgroundActivity.list();
    if (!listed.ok) return listed;
    const ids = [
      ...new Set([
        ...this.#backgroundItems.taskIds(),
        ...listed.value
          .filter(
            (entry) =>
              (entry.kind === "task" || entry.kind === "monitor") && entry.status === "running",
          )
          .map((entry) => entry.id.slice("task:".length)),
      ]),
    ];
    if (ids.length === 0) return { ok: true, value: undefined };
    const kill = this.#transport.killTask?.bind(this.#transport);
    if (!kill) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Grok cannot stop background tasks on this transport",
          retryable: false,
        },
      };
    }
    try {
      await Promise.all(ids.map((taskId) => kill(taskId, "teardown")));
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
  }

  #observeActivityChild(event: GrokTransportEvent): void {
    if (event.type === "subagent.spawned") {
      const existing = this.#activityChildren.get(event.nativeSubagentId);
      const scheduled =
        existing?.origin === "scheduled" || this.#scheduledChildIds.has(event.nativeSubagentId);
      this.#activityChildren.set(event.nativeSubagentId, {
        ...existing,
        subagentId: event.nativeSubagentId,
        nativeSubagentId: event.nativeSubagentId,
        description: event.description ?? existing?.description ?? "Grok Subagent",
        background: true,
        status: "running",
        ...(event.role ? { role: event.role } : {}),
        ...(event.model ? { model: event.model } : {}),
        ...(scheduled ? { origin: "scheduled" as const } : {}),
      });
    }
    if (event.type === "subagent.finished") {
      const child = this.#activityChildren.get(event.nativeSubagentId);
      if (child)
        this.#activityChildren.set(event.nativeSubagentId, {
          ...child,
          status: event.status,
          ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
        });
    }
  }

  #applyBackgroundLifecycle(event: GrokTransportEvent): boolean {
    this.#observeActivityChild(event);
    if (event.type === "task.backgrounded") {
      this.#nativeTasksRunning = true;
      this.#acceptBackgrounded(event);
      return true;
    }
    if (event.type === "task.completed") {
      const outcome = grokBackgroundCompletionOutcome(event);
      this.#backgroundItems.settle(
        event.taskId,
        outcome,
        event.output,
        event.outputFile,
        event.exitCode,
        event.truncated,
      );
      void this.backgroundActivity.list();
      return true;
    }
    if (event.type === "monitor.event") {
      this.#backgroundItems.append(
        event.taskId,
        event.text.endsWith("\n") ? event.text : `${event.text}\n`,
      );
      return true;
    }
    if (
      event.type === "scheduled.created" ||
      event.type === "scheduled.fired" ||
      event.type === "scheduled.deleted"
    ) {
      if (event.type === "scheduled.created" || event.type === "scheduled.fired") {
        this.#scheduledTaskIds.add(event.taskId);
      }
      if (event.type === "scheduled.fired" && event.subagentId) {
        this.#scheduledChildIds.add(event.subagentId);
        const existing = this.#activityChildren.get(event.subagentId);
        this.#activityChildren.set(event.subagentId, {
          ...(existing ?? {
            subagentId: event.subagentId,
            nativeSubagentId: event.subagentId,
            description: event.prompt,
            background: true,
            status: "running" as const,
          }),
          origin: "scheduled",
        });
      }
      applyGrokScheduledEvent(this.#loops, event, this.#observedLoopIds);
      return true;
    }
    return false;
  }

  #holdBackgroundCommand(
    active: ActiveTurn,
    callId: string,
    item: HostCommandExecutionItem,
    rawOutput?: unknown,
  ): void {
    active.tools.delete(callId);
    this.#event({ type: "item.detached", turnId: active.command.turnId, itemId: item.itemId });
    const taskId = grokBackgroundTaskId(rawOutput);
    const held = { turnId: active.command.turnId, item };
    if (taskId) {
      this.#followBackground(callId, held, {
        taskId,
        kind: "run",
        description: item.command,
      });
      return;
    }
    const early = this.#earlyBackground.get(callId);
    if (early) {
      this.#earlyBackground.delete(callId);
      this.#followBackground(callId, held, early);
    } else this.#pendingBackground.set(callId, held);
  }

  #acceptBackgrounded(event: Extract<GrokTransportEvent, { type: "task.backgrounded" }>): void {
    const active = this.#active;
    const tool = active?.tools.get(event.toolCallId);
    if (tool?.item.type === "commandExecution" && active) {
      active.tools.delete(event.toolCallId);
      this.#event({
        type: "item.detached",
        turnId: active.command.turnId,
        itemId: tool.item.itemId,
      });
      this.#followBackground(
        event.toolCallId,
        { turnId: active.command.turnId, item: tool.item },
        event,
      );
      return;
    }
    const pending = this.#pendingBackground.get(event.toolCallId);
    if (pending) this.#followBackground(event.toolCallId, pending, event);
    else if (!this.#backgroundItems.hasCallId(event.toolCallId))
      this.#earlyBackground.set(event.toolCallId, event);
    else {
      const running = this.#backgroundItems.running().find((r) => r.callId === event.toolCallId);
      if (running) this.#followBackground(event.toolCallId, running, event);
    }
  }

  #followBackground(
    callId: string,
    held: { turnId: HostTurnId; item: HostCommandExecutionItem },
    event: {
      taskId: string;
      kind: "run" | "monitor";
      description?: string;
      command?: string;
      outputFile?: string;
    },
  ): void {
    this.#pendingBackground.delete(callId);
    this.#backgroundItems.follow({
      turnId: held.turnId,
      callId,
      taskId: event.taskId,
      item: held.item,
      kind: event.kind,
      description: event.description ?? event.command ?? held.item.command,
      ...(event.outputFile ? { outputFile: event.outputFile } : {}),
    });
  }

  async #backgroundEvent(event: GrokTransportEvent): Promise<void> {
    await this.#goalCommand;
    if (this.#phase !== "open") return;
    if (event.type === "session.mode") {
      this.#applyNativeSessionMode(event.modeId);
      return;
    }
    if (this.#bufferGoalHelper(event)) return;
    if (!this.#active && event.type === "subagent.finished") {
      this.#event({
        type: "subagent.state.changed",
        nativeSubagentId: event.nativeSubagentId,
        status: event.status,
        ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
      });
      return;
    }
    let user = event.type === "user.text" ? event : undefined;
    if (
      !this.#active &&
      this.goals &&
      !user &&
      ["agent.text", "agent.thought", "tool.call", "tool.update", "turn.completed"].includes(
        event.type,
      )
    ) {
      // GoalSummary echoes are PersistOnly in native Grok. Hydrate their real prompt
      // boundary before attributing live worker output; planning alone has no such boundary.
      const history = await this.#transport.getHistory();
      const candidate = history.findLast(
        (entry) =>
          entry.type === "user.text" &&
          entry.metadata?.host_turn !== true &&
          entry.metadata?.hostTurn !== true,
      );
      const latestIndex = Math.max(
        -1,
        ...this.#snapshot.turns.map((turn) => Number(turn.checkpoint?.checkpointId ?? -1)),
      );
      if (
        candidate?.type === "user.text" &&
        typeof candidate.metadata?.promptIndex === "number" &&
        candidate.metadata.promptIndex > latestIndex
      )
        user = candidate;
    }
    if (
      user &&
      !this.#active &&
      user.metadata?.host_turn !== true &&
      user.metadata?.hostTurn !== true &&
      (this.goals?.active === true || typeof user.metadata?.promptIndex === "number")
    ) {
      const command: TurnStartCommand = {
        type: "turn.start",
        turnId: hostTurnIdSchema.parse(`grok-autonomous-${this.#randomUUID()}`),
        input: [{ type: "text", text: user.text }],
      };
      const active = this.#newActive(command);
      const promptIndex = grokPromptIndex(user);
      if (promptIndex !== null) active.backgroundPromptIndex = promptIndex;
      this.#active = active;
      this.#event({
        type: "turn.autonomous.started",
        turnId: command.turnId,
        input: /^\s*<system-reminder>/u.test(user.text) ? [] : command.input,
      });
      this.#event({ type: "turn.started", turnId: command.turnId });
    }
    const active = this.#active;
    if (!active) return;
    const backgroundOwned = grokBackgroundOwnedTurn({
      turnId: active.command.turnId,
      backgroundPromptIndex: active.backgroundPromptIndex,
    });
    if (!backgroundOwned && grokForeignBackgroundEvent(event)) return;
    this.#handleEvent(active, event);
    if (event.type === "turn.completed") {
      if (!backgroundOwned) return;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && this.#phase === "open") {
        const history = await this.#transport.getHistory();
        if (
          history
            .slice(active.historyStart)
            .some(
              (entry) =>
                entry.type === "turn.completed" && entry.nativeTurnKey === event.nativeTurnKey,
            )
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await this.#settleFromHistory(
        active,
        terminalOutcome(
          { stopReason: event.stopReason } as PromptResponse,
          active.cancellationRequested,
        ),
        undefined,
        event.nativeTurnKey,
      );
    }
  }

  /** Built-ins plus the commands, workflows and skills the open Session advertises. */
  #liveCommandCatalog(): HarnessCommandCatalog {
    const native = this.#transport.availableCommands ?? null;
    return mergeLiveHarnessCommands(
      grokCommandCatalog,
      GROK_LIVE_COMMAND_ID_PREFIX,
      native ? grokLiveCommands(native) : null,
    );
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    if (this.#phase !== "open")
      return { ok: false, error: invalidState("Grok Session is not open") };
    if (command.commandId === "grok.loop") {
      if (
        command.arguments &&
        (Object.keys(command.arguments).some((key) => key !== "text") ||
          (command.arguments.text !== undefined && typeof command.arguments.text !== "string"))
      )
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Grok loop accepts a text argument",
            retryable: false,
          },
        };
      const text = String(command.arguments?.text ?? "").trim();
      return this.#startTurn(
        {
          type: "turn.start",
          turnId: command.turnId,
          input: [{ type: "text", text: text ? `/loop ${text}` : "/loop" }],
        },
        true,
      );
    }
    if (command.commandId === "grok.goal" || command.commandId === "grok.desktop-goal") {
      const prompt = grokGoalPrompt(command.arguments);
      if (!prompt.ok) return prompt;
      if (prompt.value === "/goal status") {
        // Preserve the native status response through the ordinary prompt path.
        return this.#startTurn(
          {
            type: "turn.start",
            turnId: command.turnId,
            input: [{ type: "text", text: prompt.value }],
          },
          true,
        );
      }
      const goals = this.goals;
      const goalControl = this.#transport.goalControl?.bind(this.#transport);
      if (goals && goalControl) {
        if (this.#active || this.#goalCommand || this.#configuring || this.goals?.busy)
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Grok Session already has an active operation",
              retryable: true,
            },
          };
        const argument = prompt.value.slice("/goal ".length).trim();
        this.#event({ type: "turn.started", turnId: command.turnId });
        this.#goalCommand = (async () => {
          const budget = /^(.*) --budget (\d+)$/su.exec(argument);
          const existing = await goals.read();
          const emptyControl =
            existing.ok && existing.value === null && ["pause", "resume"].includes(argument);
          const result = emptyControl
            ? await goalControl(prompt.value).then(
                () => ({ ok: true as const, value: null }),
                (error: unknown) => ({
                  ok: false as const,
                  error: normalizeError(error, "nativeFailure"),
                }),
              )
            : argument === "clear"
              ? await goals.clear()
              : argument === "status" || !argument
                ? await goals.read()
                : argument === "pause" || argument === "resume"
                  ? await goals.set({
                      status: argument === "pause" ? "paused" : "active",
                      origin: "user",
                    })
                  : await goals.set({
                      objective: budget?.[1] ?? argument,
                      ...(budget ? { tokenBudget: Number(budget[2]) } : {}),
                      origin: "user",
                    });
          if (result.ok && command.commandId !== "grok.desktop-goal") {
            const value = result.value;
            const text =
              value && typeof value === "object" && "objective" in value
                ? `Goal: ${value.objective}\nStatus: ${value.status}\nGoal tokens used: ${value.tokensUsed}\nElapsed seconds: ${value.timeUsedSeconds}`
                : argument === "clear"
                  ? "Goal cleared."
                  : "No goal is currently set.";
            const item: HostAgentMessageItem = {
              type: "agentMessage",
              itemId: hostItemIdSchema.parse(this.#randomUUID()),
              text,
            };
            this.#event({ type: "item.started", turnId: command.turnId, item });
            this.#event({
              type: "item.completed",
              turnId: command.turnId,
              snapshot: { item, outcome: { status: "succeeded" } },
            });
          }
          this.#event({
            type: "turn.completed",
            turnId: command.turnId,
            ephemeral: true,
            outcome: result.ok
              ? { status: "succeeded" }
              : { status: "failed", error: result.error },
          });
        })()
          .catch((error: unknown) => {
            this.#event({
              type: "turn.completed",
              turnId: command.turnId,
              ephemeral: true,
              outcome: { status: "failed", error: normalizeError(error, "nativeFailure") },
            });
          })
          .finally(() => {
            this.#goalCommand = null;
          });
        return { ok: true, value: { turnId: command.turnId } };
      }
      return this.#startTurn(
        {
          type: "turn.start",
          turnId: command.turnId,
          input: [{ type: "text", text: prompt.value }],
        },
        true,
      );
    }
    const livePrompt = liveHarnessCommandPrompt(
      this.#liveCommandCatalog(),
      GROK_LIVE_COMMAND_ID_PREFIX,
      command.commandId,
      command.arguments?.text,
    );
    if (livePrompt !== null) {
      // ACP invokes advertised commands as prompt text starting with `/name`.
      const started = await this.#startTurn(
        {
          type: "turn.start",
          turnId: command.turnId,
          input: [{ type: "text", text: livePrompt }],
        },
        true,
      );
      return started.ok ? { ok: true, value: { turnId: command.turnId } } : started;
    }
    if (command.commandId !== "grok.compact") {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: `Grok does not expose Harness command '${command.commandId}'`,
          retryable: false,
        },
      };
    }
    if (
      this.#active ||
      this.#configuring ||
      this.#goalCommand ||
      this.goals?.busy ||
      this.goals?.active
    ) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session already has an active operation",
          retryable: true,
        },
      };
    }
    const arguments_ = command.arguments;
    const userContext = arguments_?.text;
    if (userContext !== undefined && typeof userContext !== "string") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok compact command argument 'text' must be a string",
          retryable: false,
        },
      };
    }
    if (arguments_ && Object.keys(arguments_).some((key) => key !== "text")) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok compact command has an unknown argument",
          retryable: false,
        },
      };
    }

    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const active: ActiveTurn = {
      command: { type: "turn.start", turnId: command.turnId, input: [] },
      textIdentity: { turnIndex: this.#snapshot.turns.length, agentMessage: 0, reasoning: 0 },
      agent: null,
      agentMessageId: null,
      agentMedia: null,
      reasoning: null,
      reasoningMessageId: null,
      compactionItem: null,
      compactionContextWindow: undefined,
      compactionTerminal: null,
      tools: new Map(),
      subagents: this.#createSubagents(),
      completedItems: [],
      approvals: new Map(),
      elicitations: new Map(),
      questions: new GrokQuestions(command.turnId, this.#randomUUID, (output) =>
        this.#channel.emit(output),
      ),
      planApprovals: new GrokPlanApprovals(command.turnId, this.#randomUUID, (output) =>
        this.#channel.emit(output),
      ),
      cancellationRequested: false,
      beforeNativeTurnKeys: new Set(),
      historyStart: this.#historyLength,
      catalogCommand: true,
      completion,
      resolveCompletion,
    };
    this.#active = active;
    this.#event({ type: "turn.started", turnId: command.turnId });
    void this.#transport
      .compact(userContext, (event) => this.#handleEvent(active, event))
      .then(
        (result) => this.#settleManualCompact(active, result),
        (error) =>
          this.#finish(
            active,
            active.compactionTerminal
              ? this.#turnOutcomeFromCompaction(active.compactionTerminal)
              : {
                  status: "failed",
                  error: normalizeError(error, "nativeFailure"),
                },
          ),
      );
    return { ok: true, value: { turnId: command.turnId } };
  }

  #settleManualCompact(active: ActiveTurn, result: GrokCompactResult): void {
    if (this.#active !== active) return;
    const terminal = active.compactionTerminal;
    if (!terminal) {
      this.#completeCompaction(active, {
        type: "compaction.completed",
        outcome: result.outcome,
        ...(result.tokensBefore !== undefined ? { tokensBefore: result.tokensBefore } : {}),
        ...(result.tokensAfter !== undefined ? { tokensAfter: result.tokensAfter } : {}),
        ...(result.contextWindowTokens !== undefined
          ? { contextWindowTokens: result.contextWindowTokens }
          : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      });
    }
    this.#finish(
      active,
      terminal
        ? this.#turnOutcomeFromCompaction(terminal)
        : result.outcome === "succeeded"
          ? { status: "succeeded" }
          : result.outcome === "cancelled"
            ? { status: "cancelled", reason: "Context compaction was cancelled" }
            : {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: result.errorMessage ?? "Grok context compaction failed",
                  retryable: true,
                },
              },
    );
  }

  #turnOutcomeFromCompaction(
    event: Extract<GrokTransportEvent, { type: "compaction.completed" }>,
  ): TurnOutcome {
    return event.outcome === "succeeded"
      ? { status: "succeeded" }
      : event.outcome === "cancelled"
        ? { status: "cancelled", reason: "Context compaction was cancelled" }
        : {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: event.errorMessage ?? "Grok context compaction failed",
              retryable: true,
            },
          };
  }

  get hasActiveTurn(): boolean {
    return this.#active !== null;
  }

  close(): Promise<void> {
    if (!this.#closePromise) this.#closePromise = this.#close().finally(this.#onClosed);
    return this.#closePromise;
  }

  handleTransportFault(error: GrokTransportError): void {
    queueMicrotask(() => this.#fault(error));
  }

  async #refreshSnapshot(): Promise<GrokTransportEvent[]> {
    const history = await this.#transport.getHistory();
    const knownTurnRefs = this.#snapshot.turns.map((turn) => turn.nativeTurnRef);
    const refreshed = mapGrokReplay(
      history,
      this.harnessId,
      this.#transport.sessionId,
      this.#cwd,
      knownTurnRefs,
      this.#toolOutputLimit,
      this.#sessionDirectory,
    );
    this.#snapshot.turns = refreshed.turns;
    this.#historyLength = history.length;
    return history;
  }

  async #selectModel(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    const available = this.#modelState.catalog.models.find(
      ({ ref }) => ref.id === command.model.id,
    );
    if (!available) {
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Grok Model is unavailable", retryable: false },
      };
    }
    return this.#configure(command.model, this.#state.effectiveThinkingOptionId);
  }

  async #selectThinking(
    command: ThinkingSelectCommand,
  ): Promise<HarnessResult<ThinkingSelectCompleted>> {
    const parsed = harnessThinkingOptionIdSchema.safeParse(command.thinkingOptionId);
    const model = this.#state.effectiveModel;
    const available = this.#modelState.catalog.models.find(({ ref }) => ref.id === model?.id);
    if (
      !parsed.success ||
      !model ||
      !available?.supportedThinkingOptionIds?.includes(parsed.data)
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Thinking option is unavailable",
          retryable: false,
        },
      };
    }
    return this.#configure(model, parsed.data);
  }

  async #configure(
    model: HarnessModelRef,
    thinkingOptionId?: HarnessThinkingOptionId,
  ): Promise<HarnessResult<ModelSelectCompleted | ThinkingSelectCompleted>> {
    if (this.#configuring || this.#goalCommand || this.goals?.busy || this.goals?.active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session cannot configure during another operation",
          retryable: true,
        },
      };
    }
    this.#configuring = true;
    try {
      const contextWindow = this.#modelState.defaultContextWindowTokensByModel.get(model.id);
      await this.#transport.setModel(model.id, thinkingOptionId, contextWindow);
      if (contextWindow !== undefined) {
        this.#modelState.contextWindowTokensByModel = new Map([
          ...this.#modelState.contextWindowTokensByModel,
          [model.id, contextWindow],
        ]);
      }
      this.#state = stateForGrokModel(
        this.#modelState,
        { nativeRef: nativeRef(this.#transport.sessionId) },
        model,
        thinkingOptionId,
        this.#state.effectivePermissionModeId,
      );
      this.#event({ type: "session.state.changed", state: this.#state });
      const selectedWindow = this.#modelState.contextWindowTokensByModel.get(model.id);
      if (selectedWindow !== undefined && this.#usage?.contextUsedTokens !== undefined) {
        this.#publishUsage({ contextWindowTokens: selectedWindow });
      }
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    } finally {
      this.#configuring = false;
    }
  }

  async #selectPermissionMode(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>> {
    try {
      grokCatalogPermissionModeId(command.permissionModeId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Permission Mode is unavailable",
          retryable: false,
        },
      };
    }
    if (
      this.#active ||
      this.#configuring ||
      this.#goalCommand ||
      this.goals?.busy ||
      this.goals?.active
    ) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session cannot configure permissions during another operation",
          retryable: true,
        },
      };
    }
    const wantPlan = isGrokPlanModeId(command.permissionModeId);
    const inPlan = isGrokPlanModeId(this.#state.effectivePermissionModeId);
    if (wantPlan && !this.#transport.setSessionMode) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Grok Session Mode is unavailable",
          retryable: false,
        },
      };
    }
    this.#configuring = true;
    try {
      if (wantPlan) {
        if (!inPlan) await this.#transport.setSessionMode?.("plan");
      } else {
        if (inPlan) {
          try {
            await this.#transport.setSessionMode?.("default");
          } catch (error) {
            return { ok: false, error: normalizeError(error, "nativeFailure") };
          }
        }
        try {
          await this.#transport.setPermissionMode(command.permissionModeId);
        } catch (error) {
          if (inPlan) {
            try {
              await this.#transport.setSessionMode?.("plan");
            } catch {
              // Report the permission failure; native plan may already have left.
            }
          }
          throw error;
        }
        this.#permissionPolicyId = command.permissionModeId;
      }
      if (this.#phase !== "open")
        return { ok: false, error: invalidState("Grok Session is closed") };
      this.#state = {
        ...this.#state,
        effectivePermissionModeId: wantPlan ? GROK_PLAN_MODE_ID : command.permissionModeId,
      };
      this.#event({ type: "session.state.changed", state: this.#state });
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    } finally {
      this.#configuring = false;
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return { ok: false, error: invalidState("Grok Turn Cancel must reference the active Turn") };
    }
    if (active.cancellationRequested) return { ok: true, value: { cancellationRequested: true } };
    active.cancellationRequested = true;
    for (const approval of active.approvals.values()) {
      approval.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.#cancelActiveElicitations(active);
    active.questions.cancel();
    active.planApprovals.cancel();
    try {
      await this.#transport.cancel();
      return { ok: true, value: { cancellationRequested: true } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
  }

  async #respond(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const active = this.#active;
    const permission = active?.approvals.get(command.interactionId);
    const elicitation = active?.elicitations.get(command.interactionId);
    if (active?.questions.has(command.interactionId)) return active.questions.respond(command);
    if (active?.planApprovals.has(command.interactionId))
      return active.planApprovals.respond(command);
    if (!active || (!permission && !elicitation))
      return { ok: false, error: invalidState("Grok Interaction is not pending") };
    if (command.response.type !== "approval") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Approval requires an Approval Response",
          retryable: false,
        },
      };
    }
    const response = command.response;
    if (elicitation) {
      const validation = validateHostApprovalResponse(elicitation.interaction, response);
      if (validation) return { ok: false, error: validation };
      const action = elicitation.interaction.actions.find(({ id }) => id === response.actionId);
      if (!action)
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Grok Approval action is unavailable",
            retryable: false,
          },
        };
      this.#settleElicitation(
        active,
        elicitation,
        grokMcpElicitResponseForAction(
          action.effect === "allowOnce" || action.effect === "allowAlways" ? action.effect : "deny",
        ),
        "responded",
      );
      return { ok: true, value: { accepted: true } };
    }
    if (!permission) return { ok: false, error: invalidState("Grok Approval is not pending") };
    const validation = validateHostApprovalResponse(permission.interaction, response);
    if (validation) return { ok: false, error: validation };
    const option = permission.options.get(response.actionId);
    if (!option)
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Approval action is unavailable",
          retryable: false,
        },
      };
    active.approvals.delete(command.interactionId);
    permission.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    this.#event({
      type: "interaction.closed",
      interactionId: command.interactionId,
      turnId: active.command.turnId,
      reason: "responded",
    });
    return { ok: true, value: { accepted: true } };
  }

  #requestPermission(
    active: ActiveTurn,
    request: GrokPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (this.#active !== active || active.cancellationRequested) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const projectedOptions = projectGrokPermissionOptions(request.options);
    if (projectedOptions.length === 0) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const interactionId = hostInteractionIdSchema.parse(this.#randomUUID());
    const options = new Map(projectedOptions.map(({ id, option }) => [id, option] as const));
    const actions = projectedOptions.map(({ id, label, effect }) => ({ id, label, effect }));
    const interaction: HostApprovalInteraction = {
      type: "approval",
      interactionId,
      turnId: active.command.turnId,
      title: request.request.toolCall.title ?? "Grok Tool",
      subject: { type: "nativeAction" },
      actions,
    };
    return new Promise<RequestPermissionResponse>((resolve) => {
      active.approvals.set(interactionId, {
        kind: "permission",
        interaction,
        options,
        resolve,
      });
      this.#channel.emit({ kind: "interaction", interaction });
    });
  }

  #requestElicitation(
    active: ActiveTurn,
    request: GrokMcpElicitFormRequest,
  ): Promise<GrokMcpElicitResponse> {
    if (this.#active !== active || this.#phase !== "open" || active.cancellationRequested) {
      return Promise.resolve(grokMcpElicitCancel());
    }
    for (const pending of active.elicitations.values()) {
      if (pending.nativeToolCallId === request.toolCallId) {
        return Promise.resolve(grokMcpElicitCancel());
      }
    }
    const interactionId = hostInteractionIdSchema.parse(this.#randomUUID());
    const interaction = projectGrokMcpElicitApproval({
      interactionId,
      turnId: active.command.turnId,
      request,
    });
    return new Promise<GrokMcpElicitResponse>((resolve) => {
      active.elicitations.set(interactionId, {
        kind: "elicitation",
        nativeToolCallId: request.toolCallId,
        interaction,
        resolve,
      });
      this.#channel.emit({ kind: "interaction", interaction });
    });
  }

  #settleElicitation(
    active: ActiveTurn,
    pending: ActiveElicitation,
    response: GrokMcpElicitResponse,
    reason: "responded" | "cancelled",
  ): void {
    if (!active.elicitations.has(pending.interaction.interactionId)) return;
    active.elicitations.delete(pending.interaction.interactionId);
    pending.resolve(response);
    this.#event({
      type: "interaction.closed",
      interactionId: pending.interaction.interactionId,
      turnId: active.command.turnId,
      reason,
    });
  }

  #cancelActiveElicitations(active: ActiveTurn): void {
    for (const pending of [...active.elicitations.values()]) {
      this.#settleElicitation(active, pending, grokMcpElicitCancel(), "cancelled");
    }
  }

  #applyNativeSessionMode(modeId: string): void {
    const next = modeId === "plan" ? GROK_PLAN_MODE_ID : this.#permissionPolicyId;
    if (this.#state.effectivePermissionModeId === next) return;
    this.#state = { ...this.#state, effectivePermissionModeId: next };
    this.#event({ type: "session.state.changed", state: this.#state });
  }

  #handleEvent(active: ActiveTurn, event: GrokTransportEvent): void {
    if (this.#active !== active || this.#phase !== "open") return;
    if (event.type === "session.mode") {
      this.#applyNativeSessionMode(event.modeId);
      return;
    }
    const requestUsage = active.usage?.observe(event);
    if (requestUsage) {
      this.#publishUsage(requestUsage, active.command.turnId, true);
      void this.#refreshCost(active);
    }
    const contextUsage = usageFromUpdate(
      event.type === "usage" ? event.update : undefined,
      event.metadata,
      this.#state.effectiveModel
        ? this.#modelState.contextWindowTokensByModel.get(this.#state.effectiveModel.id)
        : undefined,
    );
    if (contextUsage) this.#publishUsage(contextUsage, active.command.turnId);
    if (this.#applyBackgroundLifecycle(event)) return;
    if (event.type === "agent.text") this.#appendAgent(active, event.text, event.messageId);
    else if (event.type === "agent.thought")
      this.#appendReasoning(active, event.text, event.messageId);
    else if (event.type === "tool.call") this.#startTool(active, event);
    else if (event.type === "tool.update") this.#updateTool(active, event);
    else if (event.type === "subagent.spawned") this.#bindSpawnedSubagent(active, event);
    else if (event.type === "subagent.finished") this.#finishNativeSubagent(active, event);
    else if (event.type === "compaction.started") this.#startCompaction(active, event);
    else if (event.type === "compaction.completed") {
      active.compactionTerminal = event;
      this.#completeCompaction(active, event);
    } else if (event.type === "interaction.resolved") {
      active.questions.withdraw(event.toolCallId);
      active.planApprovals.withdraw(event.toolCallId);
      for (const pending of [...active.elicitations.values()]) {
        if (pending.nativeToolCallId === event.toolCallId) {
          this.#settleElicitation(active, pending, grokMcpElicitCancel(), "cancelled");
        }
      }
    } else if (event.type === "usage" || event.type === "turn.completed") return;
  }

  async #refreshCost(active: ActiveTurn): Promise<void> {
    const request = ++this.#costRequest;
    try {
      const totalCostUsd = sessionCostFromNative(
        await this.#transport.getUsage(),
        this.#initialCostUsd,
      );
      if (this.#active !== active || this.#phase !== "open" || request !== this.#costRequest)
        return;
      if (totalCostUsd !== undefined) this.#publishUsage({ totalCostUsd }, active.command.turnId);
    } catch {
      // Older native versions or failed queries retain the last fee; settlement reconciles it.
    }
  }

  #startCompaction(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "compaction.started" }>,
  ): void {
    if (active.compactionItem) return;
    this.#completeReasoning(active, { status: "succeeded" });
    this.#completeAgent(active, { status: "succeeded" });
    if (event.contextWindowTokens !== undefined) {
      active.compactionContextWindow = event.contextWindowTokens;
    }
    const item: HostContextCompactionItem = {
      type: "contextCompaction",
      itemId: hostItemIdSchema.parse(this.#randomUUID()),
    };
    active.compactionItem = item;
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
  }

  #completeCompaction(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "compaction.completed" }>,
  ): void {
    if (!active.compactionItem) {
      this.#startCompaction(active, {
        type: "compaction.started",
        ...(event.contextWindowTokens !== undefined
          ? { contextWindowTokens: event.contextWindowTokens }
          : {}),
      });
    }
    const item = active.compactionItem;
    if (!item) return;
    active.compactionItem = null;
    const contextWindowTokens =
      event.contextWindowTokens ??
      active.compactionContextWindow ??
      (this.#state.effectiveModel
        ? this.#modelState.contextWindowTokensByModel.get(this.#state.effectiveModel.id)
        : undefined);
    active.compactionContextWindow = undefined;
    const outcome: HostItemOutcome =
      event.outcome === "succeeded"
        ? { status: "succeeded" }
        : event.outcome === "cancelled"
          ? { status: "cancelled", reason: "Context compaction was cancelled" }
          : {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: event.errorMessage ?? "Grok context compaction failed",
                retryable: true,
              },
            };
    this.#completeItem(active, item, outcome);
    if (event.outcome !== "succeeded") return;
    const usage = usageFromCompact(event.tokensAfter, contextWindowTokens);
    if (usage) this.#publishUsage(usage, active.command.turnId);
  }

  #appendAgent(active: ActiveTurn, text: string, messageId?: string): void {
    const identity = messageId ?? "agent";
    if (active.agentMessageId !== identity) {
      this.#completeReasoning(active, { status: "succeeded" });
      this.#completeAgent(active, { status: "succeeded" });
      active.agentMessageId = identity;
    }
    if (!active.agent) {
      active.agent = {
        type: "agentMessage",
        itemId: grokTextItemId(
          this.#transport.sessionId,
          active.textIdentity.turnIndex,
          "agentMessage",
          ++active.textIdentity.agentMessage,
        ),
        text: "",
      };
      active.agentMedia = new LocalMediaMarkdownStream(this.#mediaRoots);
      this.#event({ type: "item.started", turnId: active.command.turnId, item: active.agent });
    }
    const delta = active.agentMedia?.append(text) ?? "";
    this.#publishAgent(active, delta);
  }

  #publishAgent(active: ActiveTurn, delta: string): void {
    if (!active.agent || !active.agentMedia || !delta) return;
    active.agent = { ...active.agent, text: active.agentMedia.text };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.agent.itemId,
      update: { type: "text.append", text: delta },
    });
  }

  #appendReasoning(active: ActiveTurn, text: string, messageId?: string): void {
    const identity = messageId ?? "thought";
    if (active.reasoningMessageId !== identity) {
      this.#completeReasoning(active, { status: "succeeded" });
      active.reasoningMessageId = identity;
    }
    if (!active.reasoning) {
      active.reasoning = {
        type: "reasoning",
        itemId: grokTextItemId(
          this.#transport.sessionId,
          active.textIdentity.turnIndex,
          "reasoning",
          ++active.textIdentity.reasoning,
        ),
        text: "",
      };
      this.#event({ type: "item.started", turnId: active.command.turnId, item: active.reasoning });
    }
    active.reasoning = { ...active.reasoning, text: active.reasoning.text + text };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.reasoning.itemId,
      update: { type: "text.append", text },
    });
  }

  #createSubagents(): GrokSubagentLifecycle {
    return new GrokSubagentLifecycle({
      newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
      emit: (event) => this.#event(event),
    });
  }

  #startTool(active: ActiveTurn, event: Extract<GrokTransportEvent, { type: "tool.call" }>): void {
    this.#completeReasoning(active, { status: "succeeded" });
    this.#completeAgent(active, { status: "succeeded" });
    const operation = grokSubagentOperation(event.name, event.title, event.rawInput);
    if (operation) {
      const prompt = grokSubagentPrompt(event.rawInput);
      const role = grokSubagentRole(event.rawInput);
      const nativeSubagentId = grokNativeSubagentId(event.rawInput);
      const model = grokSubagentModel(event.rawInput);
      active.subagents.start(active.command.turnId, {
        callId: event.callId,
        operation,
        description: grokSubagentDescription(event.rawInput, event.title),
        ...(prompt ? { prompt } : {}),
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        ...subagentConfiguration(event.rawInput),
        background: grokSubagentBackground(event.rawInput),
        ...(nativeSubagentId ? { nativeSubagentId } : {}),
      });
      if (event.status === "completed" || event.status === "failed") {
        this.#completeSubagentTool(active, event.callId, event.status, event);
      }
      return;
    }
    let item = startGrokToolItem({
      itemId: hostItemIdSchema.parse(this.#randomUUID()),
      name: event.name,
      title: event.title,
      kind: event.kind,
      rawInput: event.rawInput,
      cwd: this.#cwd,
    });
    const projection = projectGrokToolOutput(event.content, event.rawOutput, this.#toolOutputLimit);
    if (hasGrokToolProjection(projection)) item = applyGrokToolProjection(item, projection);
    const generatedImage = projectGrokGeneratedImage(event.content, event.rawOutput);
    active.tools.set(event.callId, {
      item,
      ...(event.status ? { status: event.status } : {}),
      ...(generatedImage ? { generatedImage } : {}),
      ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
    });
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
    const background = this.#earlyBackground.get(event.callId);
    if (background) {
      this.#earlyBackground.delete(event.callId);
      this.#acceptBackgrounded(background);
      return;
    }
    if (event.status === "completed" || event.status === "failed") {
      this.#completeTool(active, event.callId, event.status, event.content, event.rawOutput);
    }
  }

  #updateTool(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "tool.update" }>,
  ): void {
    if (
      !active.subagents.has(event.callId) &&
      !active.tools.has(event.callId) &&
      grokSubagentOperation(event.name, event.title, event.rawInput)
    ) {
      this.#startTool(active, {
        type: "tool.call",
        callId: event.callId,
        title: event.title ?? "Grok Subagent",
        ...(event.name ? { name: event.name } : {}),
        ...(event.kind ? { kind: event.kind } : {}),
        ...(event.status ? { status: event.status } : {}),
        ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
        ...(event.rawOutput !== undefined ? { rawOutput: event.rawOutput } : {}),
        ...(event.content ? { content: event.content } : {}),
      });
      return;
    }
    if (active.subagents.has(event.callId)) {
      if (event.status === "completed" || event.status === "failed") {
        this.#completeSubagentTool(active, event.callId, event.status, event);
        return;
      }
      const role = grokSubagentRole(event.rawInput);
      const nativeSubagentId = grokNativeSubagentId(event.rawInput, event.rawOutput, event.content);
      active.subagents.update(active.command.turnId, event.callId, {
        ...subagentConfiguration(event.rawInput),
        ...subagentConfiguration(event.rawOutput),
        ...(event.title
          ? { description: grokSubagentDescription(event.rawInput, event.title) }
          : {}),
        ...(role ? { role } : {}),
        ...(nativeSubagentId ? { nativeSubagentId } : {}),
      });
      return;
    }
    if (
      this.#backgroundItems.hasCallId(event.callId) ||
      this.#pendingBackground.has(event.callId)
    ) {
      const projection = projectGrokToolOutput(
        event.content,
        event.rawOutput,
        this.#toolOutputLimit,
      );
      const text =
        projection.output?.content
          .flatMap((entry) => (entry.type === "text" ? [entry.text] : []))
          .join("") ?? "";
      if (text) this.#backgroundItems.replaceSnapshot(event.callId, text);
      return;
    }
    const tool = active.tools.get(event.callId);
    if (!tool) return;
    const projection = projectGrokToolOutput(event.content, event.rawOutput, this.#toolOutputLimit);
    if (hasGrokToolProjection(projection)) {
      const previous = tool.item.type === "commandExecution" ? (tool.item.output ?? "") : undefined;
      tool.item = applyGrokToolProjection(tool.item, projection);
      if (tool.item.type === "commandExecution" && projection.output) {
        const next = tool.item.output ?? "";
        if (previous !== undefined && next.startsWith(previous)) {
          const delta = next.slice(previous.length);
          if (delta.length > 0) {
            this.#event({
              type: "item.updated",
              turnId: active.command.turnId,
              itemId: tool.item.itemId,
              update: { type: "output.append", text: delta },
            });
          }
        }
      } else if (tool.item.type === "toolExecution" && projection.output) {
        this.#event({
          type: "item.updated",
          turnId: active.command.turnId,
          itemId: tool.item.itemId,
          update: { type: "output.replace", output: projection.output },
        });
      }
    }
    if (event.status) tool.status = event.status;
    const generatedImage = mergeGrokGeneratedImage(
      tool.generatedImage,
      projectGrokGeneratedImage(event.content, event.rawOutput),
    );
    if (generatedImage) tool.generatedImage = generatedImage;
    if (event.status === "completed" || event.status === "failed") {
      this.#completeTool(active, event.callId, event.status, event.content, event.rawOutput);
    }
  }

  #completeTool(
    active: ActiveTurn,
    callId: string,
    status: string,
    content?: unknown[] | null,
    rawOutput?: unknown,
  ): void {
    const tool = active.tools.get(callId);
    if (!tool) return;
    const projection = projectGrokToolOutput(content, rawOutput, this.#toolOutputLimit);
    if (hasGrokToolProjection(projection)) {
      tool.item = applyGrokToolProjection(tool.item, projection);
    }
    if (
      tool.item.type === "commandExecution" &&
      status !== "failed" &&
      grokToolIsBackgrounded(rawOutput, tool.rawInput)
    ) {
      this.#holdBackgroundCommand(active, callId, tool.item, rawOutput);
      return;
    }
    active.tools.delete(callId);
    const outcome: HostItemOutcome =
      status === "failed"
        ? {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: `Grok Tool '${grokToolLabel(tool.item)}' failed`,
              retryable: false,
            },
          }
        : { status: "succeeded" };
    this.#completeItem(active, tool.item, outcome);
    if (status !== "completed") return;
    this.#completeWatchedSubagents(active, tool.item, content, rawOutput);
    const changes = projectGrokFileChanges(content, this.#cwd);
    if (changes) {
      const fileItem: HostFileChangeItem = {
        type: "fileChange",
        itemId: hostItemIdSchema.parse(this.#randomUUID()),
        sourceItemIds: [tool.item.itemId],
        changes,
      };
      this.#event({ type: "item.started", turnId: active.command.turnId, item: fileItem });
      this.#completeItem(active, fileItem, { status: "succeeded" });
    }
    if (!tool.generatedImage) return;
    const imageItem = grokGeneratedImageItem(
      tool.generatedImage,
      hostItemIdSchema.parse(this.#randomUUID()),
      tool.item.itemId,
    );
    this.#event({ type: "item.started", turnId: active.command.turnId, item: imageItem });
    this.#completeItem(active, imageItem, { status: "succeeded" });
  }

  #completeSubagentTool(
    active: ActiveTurn,
    callId: string,
    status: string,
    event: {
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown[] | null;
      title?: string | null;
    },
  ): void {
    const nativeSubagentId = grokNativeSubagentId(event.rawInput, event.rawOutput, event.content);
    const resultSummary = grokSubagentResultSummary(event.content, event.rawOutput);
    active.subagents.completeSpawn(active.command.turnId, callId, {
      failed: status === "failed",
      cancellationRequested: active.cancellationRequested,
      ...(nativeSubagentId ? { nativeSubagentId } : {}),
      ...(resultSummary ? { resultSummary } : {}),
    });
  }

  #completeWatchedSubagents(
    active: ActiveTurn,
    item: ActiveTool["item"],
    content?: unknown[] | null,
    rawOutput?: unknown,
  ): void {
    const name = item.type === "toolExecution" ? item.toolName : item.command;
    const rawInput = item.type === "toolExecution" ? item.arguments : undefined;
    const resultSummary = grokSubagentResultSummary(content, rawOutput);
    for (const settlement of grokSubagentWaitSettlements({
      name,
      title: name,
      rawInput,
      content,
      rawOutput,
    })) {
      active.subagents.completeByNativeId(active.command.turnId, settlement.id, {
        failed: settlement.status === "failed",
        cancellationRequested: active.cancellationRequested || settlement.status === "interrupted",
        status: settlement.status,
        ...(settlement.resultSummary
          ? { resultSummary: settlement.resultSummary }
          : resultSummary
            ? { resultSummary }
            : {}),
      });
    }
  }

  #bindSpawnedSubagent(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "subagent.spawned" }>,
  ): void {
    if (this.#bufferGoalHelper(event)) return;
    active.subagents.bindNativeId(active.command.turnId, {
      nativeSubagentId: event.nativeSubagentId,
      ...(event.description ? { description: event.description } : {}),
      ...(event.role ? { role: event.role } : {}),
      ...(event.model ? { model: event.model } : {}),
    });
  }

  #finishNativeSubagent(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "subagent.finished" }>,
  ): void {
    if (this.#bufferGoalHelper(event)) return;
    active.subagents.completeByNativeId(active.command.turnId, event.nativeSubagentId, {
      failed: event.status === "failed",
      cancellationRequested: active.cancellationRequested || event.status === "interrupted",
      status: event.status,
      ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
    });
  }

  #bufferGoalHelper(event: GrokTransportEvent): boolean {
    if (event.type === "subagent.spawned" && event.parentPromptId) {
      if (!this.#snapshot.turns.some((t) => t.nativeTurnRef.nativeTurnKey === event.parentPromptId))
        this.#goalHelpers.push(event);
      return true;
    }
    if (
      event.type === "subagent.finished" &&
      this.#goalHelpers.some(
        (e) => e.type === "subagent.spawned" && e.nativeSubagentId === event.nativeSubagentId,
      )
    ) {
      this.#goalHelpers.push(event);
      return true;
    }
    return false;
  }

  #publishGoalHelpers(active: ActiveTurn, key: string): void {
    const ids = new Set(
      this.#goalHelpers
        .filter((e) => e.type === "subagent.spawned" && e.parentPromptId === key)
        .map((e) => e.nativeSubagentId),
    );
    const events = this.#goalHelpers.filter((e) => ids.has(e.nativeSubagentId));
    this.#goalHelpers = this.#goalHelpers.filter((e) => !ids.has(e.nativeSubagentId));
    for (const event of events) {
      if (event.type === "subagent.spawned")
        active.subagents.bindNativeId(active.command.turnId, event);
      else this.#finishNativeSubagent(active, event);
    }
  }

  #completeAgent(active: ActiveTurn, outcome: HostItemOutcome): void {
    const item = active.agent;
    if (item && active.agentMedia) this.#publishAgent(active, active.agentMedia.flush());
    const completed = active.agent ?? item;
    active.agent = null;
    active.agentMessageId = null;
    active.agentMedia = null;
    if (completed) this.#completeItem(active, completed, outcome);
  }

  #completeReasoning(active: ActiveTurn, outcome: HostItemOutcome): void {
    const item = active.reasoning;
    active.reasoning = null;
    active.reasoningMessageId = null;
    if (item) this.#completeItem(active, item, outcome);
  }

  #completeItem(active: ActiveTurn, item: HostItem, outcome: HostItemOutcome): void {
    const snapshot = { item, outcome };
    active.completedItems.push(snapshot);
    this.#event({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot,
    });
  }

  async #settleFromHistory(
    active: ActiveTurn,
    outcome: TurnOutcome,
    response?: PromptResponse,
    terminalKey?: string,
  ): Promise<void> {
    let history: GrokTransportEvent[] = [];
    let nativeTurnRef: NativeTurnRef | undefined;
    let checkpoint: NativeCheckpointRef | undefined;
    let ephemeral = false;
    let persistedItems: readonly HostItemSnapshot[] | undefined;
    try {
      history = await this.#refreshSnapshot();
      const expectedKey =
        terminalKey ??
        (typeof response?._meta?.promptId === "string" ? response._meta.promptId : undefined);
      const group = expectedKey
        ? classifyGrokHistory(history).findLast(
            (g) =>
              g.terminalIndex >= active.historyStart &&
              g.terminal.nativeTurnKey === expectedKey &&
              (active.backgroundPromptIndex === undefined ||
                (g.user && grokPromptIndex(g.user) === active.backgroundPromptIndex)),
          )
        : undefined;
      const created = this.#snapshot.turns.filter(
        (turn) => !active.beforeNativeTurnKeys.has(turn.nativeTurnRef.nativeTurnKey),
      );
      const settled = selectGrokSettledTurn(created, expectedKey, active.backgroundPromptIndex);
      const lastUser = history.findLast((event) => event.type === "user.text");
      ephemeral =
        (terminalKey !== undefined && group?.disposition === "ephemeral" && created.length === 0) ||
        (created.length === 0 &&
          active.catalogCommand &&
          outcome.status === "succeeded" &&
          response?.stopReason === "end_turn" &&
          response._meta?.totalTokens === 0 &&
          lastUser?.type === "user.text" &&
          lastUser.text === active.command.input.map(({ text }) => text).join("\n") &&
          (lastUser?.metadata?.hostTurn === true || lastUser?.metadata?.host_turn === true));
      if (!settled && !ephemeral) {
        throw new Error(
          `Grok Turn persisted ${created.length} new Native Turns; exactly one is required`,
        );
      }
      if (
        !ephemeral &&
        expectedKey &&
        (settled?.nativeTurnRef.nativeTurnKey !== expectedKey || (terminalKey && !group))
      )
        throw new Error("Grok persisted terminal does not match the live Turn occurrence");
      nativeTurnRef = settled?.nativeTurnRef;
      checkpoint = settled?.checkpoint;
      if (nativeTurnRef) this.#publishGoalHelpers(active, nativeTurnRef.nativeTurnKey);
      if (active.backgroundPromptIndex !== undefined && !ephemeral) persistedItems = settled?.items;
    } catch (error) {
      if (outcome.status === "succeeded" || error instanceof GrokNativeIdentityReuseError) {
        outcome = { status: "failed", error: normalizeError(error, "protocolError") };
      }
    }
    const promptUsage = response?.usage ?? response?._meta?.usage;
    if (
      nativeTurnRef &&
      promptUsage !== undefined &&
      !history.some(
        (event) =>
          event.type === "turn.completed" &&
          event.nativeTurnKey === nativeTurnRef.nativeTurnKey &&
          event.usage !== undefined,
      )
    ) {
      history.push({
        type: "turn.completed",
        nativeTurnKey: nativeTurnRef.nativeTurnKey,
        stopReason: response?.stopReason ?? "end_turn",
        usage: promptUsage,
      });
    }
    const usage = sessionUsageFromHistory(history);
    await this.#refreshCredits().catch(() => undefined);
    this.#finish(
      active,
      checkpoint ? { ...outcome, checkpoint } : outcome,
      usage,
      nativeTurnRef,
      ephemeral,
      outcome.status === "succeeded" ? persistedItems : undefined,
    );
  }

  #finish(
    active: ActiveTurn,
    outcome: TurnOutcome,
    usage: HostUsage | null = null,
    nativeTurnRef?: NativeTurnRef,
    ephemeral = false,
    persistedItems?: readonly HostItemSnapshot[],
  ): void {
    if (this.#active !== active) return;
    const itemOutcome: HostItemOutcome = outcome;
    const persistedMessages = persistedItems
      ? settledGrokAgentMessages(persistedItems, active.completedItems)
      : [];
    const pendingId = active.agent?.itemId;
    const pendingMessage = persistedMessages.find((item) => item.itemId === pendingId);
    if (pendingMessage && active.agent) {
      // Streaming is append-only. Retain bytes already shown when native persistence
      // uses a different boundary; newly persisted messages still keep their own IDs.
      const text = pendingMessage.text.startsWith(active.agent.text)
        ? pendingMessage.text
        : active.agent.text;
      const delta = text.slice(active.agent.text.length);
      if (delta)
        this.#event({
          type: "item.updated",
          turnId: active.command.turnId,
          itemId: pendingMessage.itemId,
          update: { type: "text.append", text: delta },
        });
      active.agent = { ...pendingMessage, text };
      active.agentMedia = null;
    }
    this.#completeReasoning(active, itemOutcome);
    this.#completeAgent(active, itemOutcome);
    active.subagents.finalize(active.command.turnId, itemOutcome);
    if (active.compactionItem) {
      this.#completeItem(active, active.compactionItem, itemOutcome);
      active.compactionItem = null;
    }
    for (const [callId, tool] of active.tools) {
      if (this.#pendingBackground.has(callId) || this.#backgroundItems.hasCallId(callId)) continue;
      this.#completeItem(active, tool.item, itemOutcome);
    }
    active.tools.clear();
    for (const item of persistedMessages) {
      if (item.itemId === pendingId) continue;
      this.#event({ type: "item.started", turnId: active.command.turnId, item });
      this.#completeItem(active, item, itemOutcome);
    }
    for (const [interactionId, pending] of active.approvals) {
      active.approvals.delete(interactionId);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.#event({
        type: "interaction.closed",
        interactionId,
        turnId: active.command.turnId,
        reason: "cancelled",
      });
    }
    this.#cancelActiveElicitations(active);
    active.questions.cancel();
    active.planApprovals.cancel();
    this.#active = null;
    if (usage || this.#usage)
      this.#publishUsage({ ...usage, ...active.usage?.metrics() }, active.command.turnId, true);
    this.#event({
      type: "turn.completed",
      turnId: active.command.turnId,
      ...(nativeTurnRef ? { nativeTurnRef } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
      outcome,
    });
    active.resolveCompletion();
  }

  #publishUsage(
    usage: HostUsage,
    observedForTurnId?: TurnStartCommand["turnId"],
    replaceMetrics = false,
  ): void {
    const base = this.#usage ? { ...this.#usage } : null;
    if (base && replaceMetrics) {
      delete base.outputTokensPerSecond;
      delete base.cacheHitRatePercent;
      delete base.sessionCacheUsage;
    }
    const merged = combineUsage(base, usage);
    if (merged === null || JSON.stringify(merged) === JSON.stringify(this.#usage)) return;
    this.#usage = merged;
    this.#event({
      type: "session.usage.changed",
      usage: merged,
      ...(observedForTurnId ? { observedForTurnId } : {}),
    });
  }

  async #close(): Promise<void> {
    if (this.#phase === "closed") return;
    this.#phase = "closing";
    this.goals?.close();
    this.#backgroundItems.abandonAll("Grok Session closed");
    this.#pendingBackground.clear();
    this.#loops.clear();
    const active = this.#active;
    if (active) {
      active.cancellationRequested = true;
      for (const approval of active.approvals.values())
        approval.resolve({ outcome: { outcome: "cancelled" } });
      this.#cancelActiveElicitations(active);
      active.questions.cancel();
      active.planApprovals.cancel();
      await this.#transport.cancel().catch(() => undefined);
      await Promise.race([
        active.completion,
        new Promise((resolve) => setTimeout(resolve, this.#closeTimeoutMs)),
      ]);
    }
    await this.#transport.close();
    if (this.#active)
      this.#finish(this.#active, {
        status: "failed",
        error: invalidState("Grok Session closed during active Turn"),
      });
    this.#phase = "closed";
    this.#channel.end();
  }

  #fault(error: GrokTransportError): void {
    if (this.#phase !== "open") return;
    const normalized = normalizeError(error, "processExited");
    this.goals?.close();
    this.#backgroundItems.abandonAll(normalized.message);
    this.#pendingBackground.clear();
    this.#loops.clear();
    if (this.#active) this.#finish(this.#active, { status: "failed", error: normalized });
    this.#phase = "faulted";
    this.#event({ type: "session.faulted", error: normalized });
    this.#channel.end();
    void this.#transport.close().catch(() => undefined);
    this.#onClosed();
  }

  #event(event: HostEvent): void {
    event = configureSubagentEvent(event, this.#subagentConfiguration());
    this.#channel.emit({ kind: "event", event });
  }
}

export class GrokAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredGrokModelRef;
  readonly credentialExport = {
    read: async () =>
      this.#closePromise
        ? []
        : readGrokCredentials((await this.#effectiveEnvironment()) ?? process.env),
  };
  readonly commandCatalog = grokCommandCatalog;
  readonly liveCommandCatalog = true;
  readonly harnessId: HarnessId = grokHarnessId;
  readonly sessionImport: GrokSessionImport;
  readonly usageStatistics: ReturnType<typeof createGrokUsageStatistics>;
  readonly auth: HarnessAuthCapability;
  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async (input) => {
      if (input.parent.harnessId !== this.harnessId || input.nativeSubagentId.trim().length === 0) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Grok Subagent reference is invalid",
            retryable: false,
          },
        };
      }
      try {
        const location = await locateGrokNativeSession(
          this.#environment ? { environment: this.#environment } : {},
          input.nativeSubagentId,
        );
        const cwd = location?.cwd ?? input.cwd;
        const history = await readGrokNativeHistory(
          this.#environment ? { cwd, environment: this.#environment } : { cwd },
          input.nativeSubagentId,
        );
        return {
          ok: true,
          value: mapGrokReplay(
            history,
            this.harnessId,
            // Host Subagent records keep the parent Native Session identity.
            input.parent.nativeSessionId,
            cwd,
            [],
            this.#toolOutputLimit,
          ),
        };
      } catch (error) {
        return { ok: false, error: normalizeError(error, "protocolError") };
      }
    },
  };
  readonly #authCapability: GrokAuthCapability;
  readonly #closeTimeoutMs: number;
  readonly #dependencies: GrokAdapterDependencies;
  readonly #environment: NodeJS.ProcessEnv | undefined;
  readonly #fetchCredits: (input: {
    environment?: NodeJS.ProcessEnv;
  }) => Promise<GrokCreditsSnapshot | null>;
  readonly #inspectionCache = new Map<
    string,
    { inspection: Extract<HarnessInspection, { status: "ready" }>; expiresAt: number }
  >();
  readonly #sessions = new Set<GrokHarnessSession>();
  readonly #toolOutputLimit: number;
  #closePromise: Promise<void> | null = null;
  #credits: GrokCreditsSnapshot | null = null;
  #creditsRefresh: Promise<GrokCreditsSnapshot | null> | null = null;
  #creditsGeneration = 0;
  readonly #accountAbort = new AbortController();

  constructor(options: GrokAdapterOptions = {}, dependencies?: GrokAdapterDependencies) {
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#environment = options.environment;
    this.sessionImport = new GrokSessionImport(options.environment);
    this.usageStatistics = createGrokUsageStatistics(options.environment ?? process.env);
    this.#toolOutputLimit = options.toolOutputLimit ?? DEFAULT_GROK_TOOL_OUTPUT_LIMIT;
    this.#dependencies = dependencies ?? {
      randomUUID,
      createTransport: (transportOptions) =>
        new GrokAcpTransport({ ...options, ...transportOptions }),
    };
    this.#fetchCredits =
      this.#dependencies.fetchCredits ??
      ((input) =>
        fetchGrokCredits(
          input.environment
            ? { environment: input.environment }
            : this.#environment
              ? { environment: this.#environment }
              : {},
        ));
    this.#authCapability = new GrokAuthCapability({
      environment: () => ({ ...process.env, ...this.#environment }),
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      ...(options.loginTimeoutMs ? { loginTimeoutMs: options.loginTimeoutMs } : {}),
      resolveExecutable: (environment) =>
        resolveGrokExecutable({
          ...(options.command ? { command: options.command } : {}),
          environment,
        }),
      prepareForAuthMutation: () => this.#prepareForAuthMutation(),
      invalidateAfterAuthMutation: () => this.#invalidateAfterAuthMutation(),
    });
    this.auth = this.#authCapability;
  }

  async #effectiveEnvironment(
    overrides?: NodeJS.ProcessEnv,
  ): Promise<NodeJS.ProcessEnv | undefined> {
    const overlay = await this.#authCapability.resolveRuntimeOverlay();
    if (!overlay.apiKey && !overlay.suppressEnvApiKeys) {
      return overrides ?? this.#environment;
    }
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.#environment,
      ...overrides,
    };
    if (overlay.apiKey) {
      merged.XAI_API_KEY = overlay.apiKey;
      merged.GROK_API_KEY = undefined;
      merged.GROK_TOKEN = undefined;
    } else if (overlay.suppressEnvApiKeys) {
      merged.XAI_API_KEY = undefined;
      merged.GROK_API_KEY = undefined;
      merged.GROK_TOKEN = undefined;
    }
    return merged;
  }

  async #prepareForAuthMutation(): Promise<void> {
    const idleSessions = [...this.#sessions].filter((session) => !session.hasActiveTurn);
    for (const session of idleSessions) {
      this.#sessions.delete(session);
      await session.close().catch(() => undefined);
    }
  }

  #invalidateAfterAuthMutation(): void {
    this.#credits = null;
    this.#creditsRefresh = null;
    this.#creditsGeneration++;
    this.#inspectionCache.clear();
    this.#inspectionGeneration++;
  }

  async inspectAccount(): Promise<HarnessAccountSnapshot | null> {
    if (this.#closePromise) return null;
    const effectiveEnv = await this.#effectiveEnvironment();
    const account = await (this.#dependencies.fetchAccount ?? fetchGrokAccount)({
      ...(effectiveEnv ? { environment: effectiveEnv } : {}),
      signal: this.#accountAbort.signal,
    });
    // The account overview reports the shared plan cap. Product breakdowns
    // remain available through credits(), not a Renderer Harness-ID filter.
    if (!account?.credits) return account;
    const credits = { ...account.credits };
    delete credits.productUsage;
    return { ...account, credits };
  }

  async isModelUsable(input: {
    model: HarnessModelRef;
    cwd?: string;
  }): Promise<HarnessModelUsability> {
    void input;
    return {
      usable: true,
      checked: false,
      reason:
        "Grok does not expose per-model entitlement before spawn; catalog membership is necessary, not sufficient.",
    };
  }

  credits(): GrokCreditsSnapshot | null {
    return this.#credits;
  }

  refreshCredits(): Promise<GrokCreditsSnapshot | null> {
    if (this.#closePromise) return Promise.resolve(this.#credits);
    if (this.#creditsRefresh) return this.#creditsRefresh;
    const task = this.#loadCredits().finally(() => {
      if (this.#creditsRefresh === task) {
        this.#creditsRefresh = null;
      }
    });
    this.#creditsRefresh = task;
    return task;
  }

  #scheduleCreditsRefresh(): void {
    void this.refreshCredits();
  }

  async #loadCredits(): Promise<GrokCreditsSnapshot | null> {
    const generation = this.#creditsGeneration;
    try {
      const effectiveEnv = await this.#effectiveEnvironment();
      const snapshot = await this.#fetchCredits(effectiveEnv ? { environment: effectiveEnv } : {});
      if (snapshot && generation === this.#creditsGeneration && !this.#closePromise) {
        this.#credits = snapshot;
      }
    } catch {
      // Credits are optional account telemetry; keep the last good snapshot.
    }
    return this.#credits;
  }

  #inspectionGeneration = 0;

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closePromise)
      return { status: "unavailable", error: invalidState("Grok Adapter is closed") };
    const cwd = path.resolve(input.cwd ?? process.cwd());
    if (input.refresh) {
      this.#inspectionCache.clear();
      this.#inspectionGeneration++;
    }
    const cached = this.#inspectionCache.get(cwd);
    if (cached && Date.now() < cached.expiresAt) return cached.inspection;
    const generation = this.#inspectionGeneration;
    let transport: GrokAcpTransportLike | null = null;
    const startedAt = Date.now();
    let stage = "spawn";
    try {
      const effectiveEnv = await this.#effectiveEnvironment();
      transport = this.#createTransport(cwd, () => undefined, effectiveEnv);
      stage = "startup";
      const initialize = await transport.inspect();
      stage = "model-catalog";
      const modelState = modelStateFromInitialize(initialize);
      if (!modelState)
        throw new GrokTransportError("protocolError", "Grok returned an invalid Model catalog");
      await transport.close();
      const ready: Extract<HarnessInspection, { status: "ready" }> = {
        status: "ready",
        catalog: modelState.catalog,
        permissionModes: GROK_PERMISSION_MODE_CATALOG,
        capabilities: capabilitiesForModels(modelState),
      };
      if (!this.#closePromise && generation === this.#inspectionGeneration) {
        this.#inspectionCache.set(cwd, {
          inspection: ready,
          expiresAt: Date.now() + INSPECTION_CACHE_TTL_MS,
        });
      }
      this.#scheduleCreditsRefresh();
      return ready;
    } catch (error) {
      await transport?.close().catch(() => undefined);
      const normalized = normalizeError(error, "unavailable");
      return {
        status: normalized.code === "notInstalled" ? "notInstalled" : "error",
        error: {
          ...normalized,
          stage,
          durationMs: Date.now() - startedAt,
          ...(normalized.diagnostic || !transport?.stderrTail
            ? {}
            : { stderrTail: transport.stderrTail }),
        },
      };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closePromise) return { ok: false, error: invalidState("Grok Adapter is closed") };
    if (input.cwd.length === 0)
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Grok Adapter requires cwd", retryable: false },
      };
    const requestedPermissionModeId =
      input.kind === "create"
        ? (input.permissionModeId ??
          (input.executionPolicy === "unattended-full-access"
            ? harnessPermissionModeIdSchema.parse("always-approve")
            : GROK_DEFAULT_PERMISSION_MODE_ID))
        : input.kind === "resume"
          ? (input.permissionModeId ?? GROK_DEFAULT_PERMISSION_MODE_ID)
          : GROK_DEFAULT_PERMISSION_MODE_ID;
    try {
      grokCatalogPermissionModeId(requestedPermissionModeId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Permission Mode is invalid",
          retryable: false,
        },
      };
    }
    try {
      await applyGrokComputerUsePreference(this.#environment ?? process.env);
    } catch {
      console.warn("Could not apply Grok Computer Use settings");
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: "Could not apply Grok Computer Use settings. Retry after fixing Grok config.",
          retryable: true,
        },
      };
    }
    const cwd = path.resolve(input.cwd);
    const parsedRef =
      input.kind === "resume" ? nativeSessionRefSchema.safeParse(input.nativeRef) : null;
    if (parsedRef && (!parsedRef.success || parsedRef.data.harnessId !== this.harnessId)) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok cannot resume another Harness's Native Session",
          retryable: false,
        },
      };
    }
    let session: GrokHarnessSession | null = null;
    const effectiveEnv = await this.#effectiveEnvironment(input.environment);
    const transport = this.#createTransport(
      cwd,
      (error) => session?.handleTransportFault(error),
      effectiveEnv,
    );
    let sourceConfiguration:
      | {
          model: HarnessModelRef;
          thinkingOptionId?: HarnessThinkingOptionId;
          permissionModeId?: HarnessPermissionModeId;
        }
      | undefined;
    let initialPermissionModeId = requestedPermissionModeId;
    try {
      let opened: GrokOpenResult | undefined;
      if (input.kind === "rollbackLastTurn" || input.kind === "rollbackToCheckpoint") {
        const sourceRef = nativeSessionRefSchema.safeParse(input.sourceRef);
        if (!sourceRef.success || sourceRef.data.harnessId !== this.harnessId) {
          await transport.close().catch(() => undefined);
          return {
            ok: false,
            error: {
              code: "invalidRequest",
              message: "Grok cannot rewind another Harness's Native Session",
              retryable: false,
            },
          };
        }
        const sourceSession = [...this.#sessions].find(
          (entry) =>
            entry.initialState.nativeRef?.nativeSessionId === sourceRef.data.nativeSessionId,
        );
        sourceConfiguration = sourceSession?.currentConfiguration();
        const rewound = await rewindGrokSession({
          cwd,
          harnessId: this.harnessId,
          sourceRef: sourceRef.data,
          ...(input.kind === "rollbackToCheckpoint" ? { checkpoint: input.checkpoint } : {}),
          locateSource: (sessionId) => transport.locateSession(sessionId),
          readHistory: (historyCwd, sessionId) => transport.readHistory(sessionId, historyCwd),
          rewindAndLoad: async (params) => {
            opened = await transport.open({
              kind: "rewind",
              sessionId: params.sessionId,
              targetPromptIndex: params.targetPromptIndex,
            });
            return { sessionId: opened.sessionId };
          },
        });
        if (!rewound.ok) {
          await transport.close().catch(() => undefined);
          return rewound;
        }
      } else if (input.kind === "fork") {
        const sourceSession = [...this.#sessions].find(
          (entry) =>
            input.sourceRef.harnessId === this.harnessId &&
            entry.initialState.nativeRef?.nativeSessionId === input.sourceRef.nativeSessionId,
        );
        sourceConfiguration = sourceSession?.currentConfiguration();
        const forked = await forkGrokSession({
          checkpoint: input.checkpoint,
          cwd,
          harnessId: this.harnessId,
          sourceRef: input.sourceRef,
          locateSource: (sessionId) => transport.locateSession(sessionId),
          readHistory: (historyCwd, sessionId) => transport.readHistory(sessionId, historyCwd),
          forkAndLoad: async (params) => {
            opened = await transport.open({
              kind: "fork",
              sourceSessionId: params.sourceSessionId,
              sourceCwd: params.sourceCwd,
              targetPromptIndex: params.targetPromptIndex,
              ...(params.sessionKind ? { sessionKind: params.sessionKind } : {}),
              ...(params.sourceWorkspaceDir
                ? { sourceWorkspaceDir: params.sourceWorkspaceDir }
                : {}),
            });
            return { sessionId: opened.sessionId };
          },
          deleteSession: async (_historyCwd, sessionId) => transport.deleteSession(sessionId),
        });
        if (!forked.ok) {
          await transport.close().catch(() => undefined);
          return forked;
        }
      } else {
        opened = await transport.open(
          parsedRef?.success
            ? {
                kind: "resume",
                sessionId: parsedRef.data.nativeSessionId,
                permissionModeId: requestedPermissionModeId,
              }
            : {
                kind: "create",
                permissionModeId: requestedPermissionModeId,
                ...(input.kind === "create" && input.model ? { modelId: input.model.id } : {}),
              },
        );
      }
      if (!opened) {
        await transport.close().catch(() => undefined);
        return {
          ok: false,
          error: {
            code: "nativeFailure",
            message:
              input.kind === "rollbackLastTurn" || input.kind === "rollbackToCheckpoint"
                ? "Grok Native Rewind did not open a Session"
                : "Grok Native Fork did not open a Session",
            retryable: true,
          },
        };
      }
      const sessionModelState = modelStateFromSessionResponse(opened.session);
      const modelState = sessionModelState ?? modelStateFromInitialize(opened.initialize);
      if (!modelState)
        throw new GrokTransportError("protocolError", "Grok returned an invalid Model catalog");
      const nativeModelId = modelState.currentModel.id;
      const nativeThinkingOptionId = modelState.currentThinkingOptionId;
      const retainedConfiguration = sourceConfiguration;
      if (
        (input.kind === "rollbackLastTurn" ||
          input.kind === "rollbackToCheckpoint" ||
          input.kind === "fork") &&
        retainedConfiguration
      ) {
        const operation = input.kind === "fork" ? "Fork" : "Rewind";
        initialPermissionModeId =
          retainedConfiguration.permissionModeId ?? GROK_DEFAULT_PERMISSION_MODE_ID;
        const catalogModel = modelState.catalog.models.find(
          ({ ref }) => ref.id === retainedConfiguration.model.id,
        );
        if (!catalogModel) {
          throw new GrokTransportError(
            "protocolError",
            `Grok Model is unavailable after ${operation}`,
          );
        }
        if (
          retainedConfiguration.thinkingOptionId &&
          !catalogModel.supportedThinkingOptionIds?.includes(retainedConfiguration.thinkingOptionId)
        ) {
          throw new GrokTransportError(
            "protocolError",
            `Grok Thinking option is unavailable after ${operation}`,
          );
        }
        if (
          retainedConfiguration.model.id !== modelState.currentModel.id ||
          retainedConfiguration.thinkingOptionId !== modelState.currentThinkingOptionId
        ) {
          modelState.currentModel = retainedConfiguration.model;
          if (retainedConfiguration.thinkingOptionId) {
            modelState.currentThinkingOptionId = retainedConfiguration.thinkingOptionId;
          } else {
            delete modelState.currentThinkingOptionId;
          }
        }
      }
      if (input.kind === "create") {
        const selectedModel = input.model ?? modelState.currentModel;
        const selectedThinking = input.thinkingOptionId ?? modelState.currentThinkingOptionId;
        const catalogModel = modelState.catalog.models.find(
          ({ ref }) => ref.id === selectedModel.id,
        );
        if (!catalogModel)
          throw new GrokTransportError("protocolError", "Requested Grok Model is unavailable");
        if (
          selectedThinking &&
          !catalogModel.supportedThinkingOptionIds?.includes(selectedThinking)
        ) {
          throw new GrokTransportError(
            "protocolError",
            "Requested Grok Thinking option is unavailable",
          );
        }
        if (
          selectedModel.id !== modelState.currentModel.id ||
          selectedThinking !== modelState.currentThinkingOptionId
        ) {
          modelState.currentModel = selectedModel;
          if (selectedThinking) modelState.currentThinkingOptionId = selectedThinking;
          else delete modelState.currentThinkingOptionId;
        }
      }
      const savedModel =
        input.kind === "resume" && !sessionModelState && input.model
          ? modelState.catalog.models.find(({ ref }) => ref.id === input.model?.id)
          : undefined;
      if (savedModel) {
        modelState.currentModel = savedModel.ref;
        const thinking = modelState.currentThinkingOptionId;
        if (thinking && !savedModel.supportedThinkingOptionIds?.includes(thinking)) {
          delete modelState.currentThinkingOptionId;
        }
      }
      const contextWindow = modelState.defaultContextWindowTokensByModel.get(
        modelState.currentModel.id,
      );
      if (
        savedModel ||
        modelState.currentModel.id !== nativeModelId ||
        modelState.currentThinkingOptionId !== nativeThinkingOptionId ||
        (contextWindow !== undefined &&
          modelState.contextWindowTokensByModel.get(modelState.currentModel.id) !== contextWindow)
      ) {
        await transport.setModel(
          modelState.currentModel.id,
          modelState.currentThinkingOptionId,
          contextWindow,
        );
        if (contextWindow !== undefined) {
          modelState.contextWindowTokensByModel = new Map([
            ...modelState.contextWindowTokensByModel,
            [modelState.currentModel.id, contextWindow],
          ]);
        }
      }
      if (isGrokPlanModeId(initialPermissionModeId)) {
        if (!transport.setSessionMode) {
          await transport.close().catch(() => undefined);
          return {
            ok: false,
            error: {
              code: "unsupported",
              message: "Grok Session Mode is unavailable",
              retryable: false,
            },
          };
        }
        await transport.setSessionMode("plan");
      } else {
        await transport.setPermissionMode(initialPermissionModeId);
      }
      const history = await transport.getHistory();
      let initialUsage =
        input.kind === "resume" ||
        input.kind === "fork" ||
        input.kind === "rollbackLastTurn" ||
        input.kind === "rollbackToCheckpoint"
          ? combineUsage(sessionUsageFromHistory(history), usageFromSignals(opened.signals))
          : null;
      if (contextWindow !== undefined && initialUsage?.contextUsedTokens !== undefined) {
        initialUsage = combineUsage(initialUsage, { contextWindowTokens: contextWindow });
      }
      const environment = input.environment ?? this.#environment;
      const sessionDirectory = grokNativeSessionDirectory(
        environment ? { cwd, environment } : { cwd },
        opened.sessionId,
      );
      const openedSession = new GrokHarnessSession(
        cwd,
        transport,
        opened,
        modelState,
        () => this.#sessions.delete(openedSession),
        {
          closeTimeoutMs: this.#closeTimeoutMs,
          history,
          initialUsage,
          initialPermissionModeId,
          ...(input.kind === "resume" && input.knownTurnRefs
            ? { knownTurnRefs: input.knownTurnRefs }
            : {}),
          randomUUID: this.#dependencies.randomUUID,
          refreshCredits: () => this.refreshCredits(),
          sessionDirectory,
          readChild: (id) =>
            this.subagents.readSnapshot({
              parent: nativeRef(transport.sessionId),
              nativeSubagentId: id,
              cwd,
            }),
          toolOutputLimit: this.#toolOutputLimit,
        },
      );
      session = openedSession;
      await openedSession.backgroundActivity.list();
      this.#sessions.add(openedSession);
      this.#scheduleCreditsRefresh();
      return { ok: true, value: openedSession };
    } catch (error) {
      await transport.close().catch(() => undefined);
      return { ok: false, error: normalizeError(error, "unavailable") };
    }
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#accountAbort.abort();
      this.#credits = null;
      this.#creditsRefresh = null;
      this.#creditsGeneration++;
      this.#inspectionCache.clear();
      this.#inspectionGeneration++;
      this.#closePromise = Promise.all([
        Promise.resolve(this.auth.dispose?.()),
        this.sessionImport.close(),
        ...[...this.#sessions].map((session) => session.close()),
      ]).then(() => undefined);
    }
    return this.#closePromise;
  }

  #createTransport(
    cwd: string,
    onFault: (error: GrokTransportError) => void,
    environment?: NodeJS.ProcessEnv,
  ): GrokAcpTransportLike {
    return this.#dependencies.createTransport({
      cwd,
      onFault,
      ...(environment ? { environment } : {}),
    });
  }
}

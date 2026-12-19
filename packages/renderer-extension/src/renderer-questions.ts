import {
  THREAD_QUESTIONS_LIST_METHOD,
  THREAD_QUESTION_RESPOND_METHOD,
  THREAD_QUESTION_ACTIVITY_METHOD,
  THREAD_QUESTION_RECORDS_LIST_METHOD,
  threadQuestionActivityResultSchema,
  threadQuestionRecordsResultSchema,
  threadQuestionsResultSchema,
  threadQuestionRespondResultSchema,
  type ThreadQuestion,
  type ThreadQuestionPendingAnchor,
  type ThreadQuestionRecord,
} from "@codexhost/shared-contracts";
import { createQuestionCard } from "./renderer-question-card.js";
import { installQuestionActivity } from "./renderer-question-activity.js";
import {
  ensureQuestionHistorySlot,
  findLiveQuestionMount,
  findVisibleHistoryMount,
} from "./renderer-question-anchors.js";
import { jumpRevealsQuestionRow } from "./renderer-question-jump.js";
import {
  HARNESS_QUESTION_HISTORY_CHANGE_EVENT,
  readHarnessQuestionHistory,
} from "./renderer-question-history-preference.js";
import {
  HARNESS_QUESTION_PLACEMENT_CHANGE_EVENT,
  readHarnessQuestionPlacement,
} from "./renderer-question-placement-preference.js";
import {
  coverNativeComposerRequest,
  uncoverNativeComposerRequest,
} from "./renderer-composer-request.js";
import { isUnsupportedMethod, type RendererRequestOptions } from "./renderer-request-sender.js";

const ACTIVE_POLL_MS = 750;
const IDLE_POLL_MS = 10_000;
const ACTIVITY_WINDOW_MS = 15_000;

export interface QuestionContext {
  hostId: string;
  threadId: string;
  composer: Element;
  route: {
    sendRequest(method: string, params: unknown, options?: RendererRequestOptions): unknown;
  };
  active?: boolean;
  isThreadRunning?: () => boolean | Promise<boolean>;
}
function sameOwner(a: QuestionContext | null, b: QuestionContext | null): boolean {
  if (!a || !b) return a === b;
  return a.hostId === b.hostId && a.threadId === b.threadId && a.route === b.route;
}

function same(a: QuestionContext | null, b: QuestionContext | null): boolean {
  return sameOwner(a, b) && a?.composer === b?.composer;
}

function sharedCard(question: ThreadQuestion | undefined): question is ThreadQuestion {
  return Boolean(
    question?.questions.some(
      (field) => field.type === "choice" && (field.multiple || field.allowOther),
    ),
  );
}

function createJumpPill(document: Document, onJump: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.codexhostQuestionJump = "";
  button.textContent = "Question waiting — Jump";
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onJump();
  });
  Object.assign(button.style, {
    display: "block",
    position: "relative",
    zIndex: "4",
    pointerEvents: "auto",
    width: "100%",
    margin: "0 0 8px",
    minHeight: "28px",
    border: "1px solid color-mix(in srgb, currentColor 12%, transparent)",
    borderRadius: "999px",
    background: "transparent",
    color: "inherit",
    font: "13px/1.4 system-ui, sans-serif",
    cursor: "pointer",
  });
  return button;
}

/** Only the unambiguous visible external Composer can own a card. */
export function installRendererQuestions(
  window: Window,
  readContext: () => QuestionContext | null,
  readAlertSurface: (
    context: QuestionContext,
  ) => "pending" | "legacy" | "renderer" | "upstream" = () => "legacy",
) {
  let disposed = false;
  let inFlight = false;
  let pendingRefresh = false;
  let revision = 0;
  let placement = readHarnessQuestionPlacement(window);
  let historyMode = readHarnessQuestionHistory(window);
  let runningProbeSeq = 0;
  let runningProbeInFlight = false;
  let threadRunning = false;
  let context: QuestionContext | null = null;
  let card: ReturnType<typeof createQuestionCard> | null = null;
  let cardKey: string | null = null;
  let layoutKey: string | null = null;
  let jump: HTMLButtonElement | null = null;
  let stopActivity: (() => void) | undefined;
  let lastActivityAt = Date.now();
  let timer: number | null = null;
  let scheduledDelayMs: number | null = null;
  const unsupported = new WeakSet<object>();
  const unsupportedRecords = new WeakSet<object>();
  const listUnobserved = (current: QuestionContext) => {
    const alertSurface = readAlertSurface(current);
    if (
      alertSurface === "upstream" ||
      alertSurface === "pending" ||
      unsupported.has(current.route)
    ) {
      return;
    }
    void Promise.resolve(
      current.route.sendRequest(
        THREAD_QUESTIONS_LIST_METHOD,
        {
          threadId: current.threadId,
          unobserved: true,
          ...(alertSurface === "renderer" ? { alertSurface } : {}),
        },
        { priority: "background", timeoutMs: 4000 },
      ),
    ).catch((error: unknown) => {
      if (isUnsupportedMethod(error, THREAD_QUESTIONS_LIST_METHOD)) unsupported.add(current.route);
    });
  };
  const drafts = new Map<string, Record<string, string[]>>();
  const records = new Map<string, ReturnType<typeof createQuestionCard>>();
  const clearJump = () => {
    jump?.remove();
    jump = null;
  };
  const clear = (retain = true) => {
    stopActivity?.();
    stopActivity = undefined;
    if (retain && card && cardKey) {
      drafts.set(cardKey, card.readAnswers());
      const oldest = drafts.keys().next().value;
      if (drafts.size > 50 && oldest !== undefined) drafts.delete(oldest);
    }
    card?.dispose();
    card = null;
    cardKey = null;
    layoutKey = null;
    clearJump();
  };
  const clearRecords = () => {
    for (const view of records.values()) view.dispose();
    records.clear();
  };
  const syncNativeCover = (current: QuestionContext, live: boolean) => {
    if (live) coverNativeComposerRequest(current.composer);
    else uncoverNativeComposerRequest(current.composer.ownerDocument);
  };
  const applyPlacement = (mode: "in-chat" | "overlay") => {
    if (!card) return;
    card.root.dataset.placement = mode;
  };
  const placeLive = (
    current: QuestionContext,
    anchor: ThreadQuestionPendingAnchor | undefined,
  ): void => {
    if (!card) return;
    const document = current.composer.ownerDocument;
    if (placement === "in-chat" && anchor?.itemId) {
      const mount = findLiveQuestionMount(document, anchor.itemId, anchor.turnId);
      if (mount) {
        clearJump();
        const host = ensureQuestionHistorySlot(document, mount);
        if (card.root.parentElement !== host) host.append(card.root);
        applyPlacement("in-chat");
        return;
      }
    }
    if (placement === "in-chat" && anchor?.itemId) {
      if (card.root.isConnected) card.root.remove();
      if (jump?.isConnected) {
        if (jump.nextElementSibling !== current.composer) current.composer.before(jump);
      } else {
        jump?.remove();
        jump = createJumpPill(document, () => {
          void jumpRevealsQuestionRow(
            document,
            current.hostId,
            current.threadId,
            anchor?.itemId,
          ).then(() => {
            if (!disposed) void refresh();
          });
        });
        current.composer.before(jump);
      }
      return;
    }
    clearJump();
    if (card.root.nextElementSibling !== current.composer) current.composer.before(card.root);
    applyPlacement("overlay");
  };
  const syncRecords = (
    current: QuestionContext,
    closed: ThreadQuestionRecord[],
    liveId: string | undefined,
  ) => {
    const document = current.composer.ownerDocument;
    const visible = new Set<string>();
    for (const record of closed) {
      if (record.interactionId === liveId) continue;
      const mount = findVisibleHistoryMount(document, record.itemId, record.turnId);
      if (!mount) continue;
      const host = ensureQuestionHistorySlot(document, mount);
      visible.add(record.interactionId);
      const existing = records.get(record.interactionId);
      if (
        existing?.root.isConnected &&
        existing.root.parentElement === host &&
        existing.historyMode === historyMode
      )
        continue;
      existing?.dispose();
      const view = createQuestionCard(
        document,
        {
          interactionId: record.interactionId,
          turnId: record.turnId,
          ...(record.title !== undefined ? { title: record.title } : {}),
          questions: record.questions,
        },
        async () => undefined,
        record.answers,
        { outcome: record.outcome, history: historyMode },
      );
      host.append(view.root);
      records.set(record.interactionId, view);
    }
    for (const [id, view] of records) {
      if (visible.has(id) && view.root.isConnected) continue;
      view.dispose();
      records.delete(id);
    }
    while (records.size > 50) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.get(oldest)?.dispose();
      records.delete(oldest);
    }
  };
  const syncRecordsSafe = (
    current: QuestionContext,
    closed: ThreadQuestionRecord[],
    liveId: string | undefined,
  ) => {
    try {
      syncRecords(current, closed, liveId);
    } catch {
      return;
    }
  };
  const pollDelayMs = (): number =>
    card !== null ||
    context?.active === true ||
    threadRunning ||
    Date.now() - lastActivityAt < ACTIVITY_WINDOW_MS
      ? ACTIVE_POLL_MS
      : IDLE_POLL_MS;
  const clearPollTimer = (): void => {
    if (timer === null) return;
    window.clearTimeout(timer);
    timer = null;
    scheduledDelayMs = null;
  };
  const schedulePoll = (): void => {
    clearPollTimer();
    if (disposed) return;
    const delay = pollDelayMs();
    scheduledDelayMs = delay;
    timer = window.setTimeout(() => {
      timer = null;
      scheduledDelayMs = null;
      if (disposed) return;
      if (window.document?.visibilityState !== "hidden") {
        void refresh();
      }
      schedulePoll();
    }, delay);
  };
  const markActive = (): void => {
    lastActivityAt = Date.now();
  };
  const applyThreadRunning = (
    running: boolean,
    probeSeq: number,
    expectedRevision: number,
    owner: QuestionContext,
  ): void => {
    if (
      disposed ||
      probeSeq !== runningProbeSeq ||
      revision !== expectedRevision ||
      !same(owner, context)
    )
      return;
    if (threadRunning === running) return;
    threadRunning = running;
    if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
  };
  const probeThreadRunning = (owner: QuestionContext, expectedRevision: number): void => {
    if (!owner.isThreadRunning) {
      runningProbeSeq++;
      runningProbeInFlight = false;
      applyThreadRunning(false, runningProbeSeq, expectedRevision, owner);
      return;
    }
    if (runningProbeInFlight) return;
    const probeSeq = ++runningProbeSeq;
    try {
      const result = owner.isThreadRunning();
      if (typeof result === "boolean") {
        applyThreadRunning(result, probeSeq, expectedRevision, owner);
      } else {
        runningProbeInFlight = true;
        void Promise.resolve(result).then(
          (running) => {
            if (probeSeq === runningProbeSeq) runningProbeInFlight = false;
            applyThreadRunning(running === true, probeSeq, expectedRevision, owner);
          },
          () => {
            if (probeSeq === runningProbeSeq) runningProbeInFlight = false;
            applyThreadRunning(false, probeSeq, expectedRevision, owner);
          },
        );
      }
    } catch {
      applyThreadRunning(false, probeSeq, expectedRevision, owner);
    }
  };
  const syncContext = (next: QuestionContext | null): boolean => {
    if (!same(context, next)) {
      if (context && !sameOwner(context, next)) listUnobserved(context);
      if (!sameOwner(context, next)) {
        if (context) syncNativeCover(context, false);
        clear();
        clearRecords();
        revision++;
      } else if (context && next && context.composer !== next.composer) {
        syncNativeCover(context, false);
      }
      context = next;
      threadRunning = false;
      runningProbeSeq++;
      runningProbeInFlight = false;
      revision++;
      markActive();
      return true;
    }
    if (next) {
      const becameActive =
        Boolean(context?.active) !== Boolean(next.active) && next.active === true;
      context = next;
      if (becameActive) markActive();
    }
    return false;
  };
  const refresh = async () => {
    if (disposed) return;
    syncContext(readContext());
    const currentContext = context;
    if (!currentContext || inFlight || unsupported.has(currentContext.route)) {
      if (!disposed && scheduledDelayMs !== pollDelayMs()) schedulePoll();
      return;
    }
    let current: QuestionContext = currentContext;
    const startedRevision = revision;
    inFlight = true;
    probeThreadRunning(current, startedRevision);
    try {
      const alertSurface = readAlertSurface(current);
      if (alertSurface === "pending") return;
      const listParams = {
        threadId: current.threadId,
        ...(alertSurface === "renderer" ? { alertSurface } : {}),
      };
      const listOptions = { priority: "background" as const, timeoutMs: 5000 };
      const recordsPromise = unsupportedRecords.has(current.route)
        ? Promise.resolve(undefined)
        : Promise.resolve(
            current.route.sendRequest(
              THREAD_QUESTION_RECORDS_LIST_METHOD,
              { threadId: current.threadId },
              listOptions,
            ),
          ).catch((error: unknown) => {
            if (isUnsupportedMethod(error, THREAD_QUESTION_RECORDS_LIST_METHOD)) {
              unsupportedRecords.add(current.route);
            }
            return undefined;
          });
      const [raw, recordRaw] = await Promise.all([
        current.route.sendRequest(THREAD_QUESTIONS_LIST_METHOD, listParams, listOptions),
        recordsPromise,
      ]);
      const latest = readContext();
      if (disposed || revision !== startedRevision || !sameOwner(current, latest) || !latest)
        return;
      current = latest;
      const question = threadQuestionsResultSchema.parse(raw).questions[0];
      const live = sharedCard(question) ? question : undefined;
      let closed: ThreadQuestionRecord[] = [];
      let pendingAnchors: ThreadQuestionPendingAnchor[] = [];
      if (recordRaw !== undefined) {
        const parsed = threadQuestionRecordsResultSchema.safeParse(recordRaw);
        if (parsed.success) {
          closed = parsed.data.records;
          pendingAnchors = parsed.data.pendingAnchors;
        }
      }
      if (!live) {
        if (cardKey) drafts.delete(cardKey);
        clear(false);
        syncNativeCover(current, false);
        syncRecordsSafe(current, closed, undefined);
        return;
      }
      const key = JSON.stringify([
        current.hostId,
        current.threadId,
        live.turnId,
        live.interactionId,
      ]);
      const nextLayout = JSON.stringify([live.title ?? "", live.questions]);
      const anchor = pendingAnchors.find(
        (candidate) => candidate.interactionId === live.interactionId,
      );
      if (cardKey === key && layoutKey === nextLayout && card) {
        const scrollTop = card.bodyScrollTop();
        const restore = !card.root.isConnected;
        const previousParent = card.root.parentElement;
        card.updateAutoResolution(live.autoResolution);
        placeLive(current, anchor);
        if (restore || card.root.parentElement !== previousParent) {
          if (restore) card.restoreFocus();
          card.setBodyScrollTop(scrollTop);
        }
        syncNativeCover(current, true);
        syncRecordsSafe(current, closed, live.interactionId);
        return;
      }
      clear(cardKey === key);
      cardKey = key;
      layoutKey = nextLayout;
      card = createQuestionCard(
        current.composer.ownerDocument,
        live,
        async (answers, cancelled) => {
          if (disposed || !sameOwner(current, readContext()) || cardKey !== key)
            throw new Error("Question owner changed");
          const raw = await current.route.sendRequest(
            THREAD_QUESTION_RESPOND_METHOD,
            {
              threadId: current.threadId,
              turnId: live.turnId,
              interactionId: live.interactionId,
              answers,
              cancelled,
            },
            { priority: "interactive", timeoutMs: 10000 },
          );
          threadQuestionRespondResultSchema.parse(raw);
          drafts.delete(key);
          if (sameOwner(current, context)) {
            // An older in-flight list must not resurrect an already answered card.
            revision++;
            runningProbeSeq++;
            runningProbeInFlight = false;
            if (cardKey === key) clear(false);
            markActive();
            void refresh();
          }
        },
        drafts.get(key),
      );
      placeLive(current, anchor);
      syncNativeCover(current, true);
      const mounted = card;
      stopActivity = installQuestionActivity(
        window,
        card.root,
        () =>
          sameOwner(current, readContext()) &&
          card === mounted &&
          mounted.autoResolution?.resetOnActivity === true,
        async () => {
          const raw = await current.route.sendRequest(
            THREAD_QUESTION_ACTIVITY_METHOD,
            {
              threadId: current.threadId,
              turnId: live.turnId,
              interactionId: live.interactionId,
            },
            { priority: "background", timeoutMs: 4000 },
          );
          if (disposed || card !== mounted || !sameOwner(current, readContext())) return;
          const ack = threadQuestionActivityResultSchema.parse(raw).autoResolution;
          if (ack) mounted.updateAutoResolution(ack);
        },
      );
      syncRecordsSafe(current, closed, live.interactionId);
    } catch (error) {
      if (isUnsupportedMethod(error, THREAD_QUESTIONS_LIST_METHOD)) unsupported.add(current.route);
      if (revision === startedRevision && sameOwner(current, context)) {
        clear();
        syncNativeCover(current, false);
      }
    } finally {
      inFlight = false;
      if (!disposed && pendingRefresh) {
        pendingRefresh = false;
        if (window.document?.visibilityState !== "hidden") {
          void refresh();
        } else if (scheduledDelayMs !== pollDelayMs()) {
          schedulePoll();
        }
      } else if (!disposed && scheduledDelayMs !== pollDelayMs()) {
        schedulePoll();
      }
    }
  };
  const onVisibilityOrFocus = (): void => {
    if (disposed || window.document?.visibilityState === "hidden") return;
    if (inFlight) {
      pendingRefresh = true;
      return;
    }
    void refresh();
  };
  const onPlacement = () => {
    placement = readHarnessQuestionPlacement(window);
    void refresh();
  };
  const onHistory = () => {
    historyMode = readHarnessQuestionHistory(window);
    clearRecords();
    void refresh();
  };
  const onVisibility = () => {
    if (disposed || window.document.visibilityState !== "hidden") return;
    const current = context ?? readContext();
    if (current) listUnobserved(current);
  };
  const doc = window.document;
  if (typeof doc?.addEventListener === "function") {
    doc.addEventListener("visibilitychange", onVisibilityOrFocus);
    doc.addEventListener("visibilitychange", onVisibility);
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("focus", onVisibilityOrFocus);
  }
  window.addEventListener(HARNESS_QUESTION_PLACEMENT_CHANGE_EVENT, onPlacement);
  window.addEventListener(HARNESS_QUESTION_HISTORY_CHANGE_EVENT, onHistory);
  schedulePoll();
  if (window.document?.visibilityState !== "hidden") {
    void refresh();
  }
  return {
    refresh,
    notifyActivity() {
      if (disposed) return;
      markActive();
      schedulePoll();
      if (window.document?.visibilityState === "hidden") return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      void refresh();
    },
    refreshContext() {
      if (disposed) return;
      if (context && (card || jump)) coverNativeComposerRequest(context.composer);
      else if (context) uncoverNativeComposerRequest(context.composer.ownerDocument);
      // Streaming DOM mutations must not turn the background poll into a request per token.
      const next = readContext();
      const changed = syncContext(next);
      const disconnected = card !== null && !card.root.isConnected;
      if (changed || disconnected) {
        if (disconnected) clear();
        if (!context || unsupported.has(context.route)) {
          if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
          return;
        }
        if (window.document?.visibilityState === "hidden") {
          if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
          return;
        }
        if (inFlight) {
          pendingRefresh = true;
          if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
          return;
        }
        void refresh();
        return;
      }
      if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
    },
    dispose() {
      disposed = true;
      pendingRefresh = false;
      threadRunning = false;
      runningProbeSeq++;
      runningProbeInFlight = false;
      clearPollTimer();
      if (typeof doc?.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibilityOrFocus);
        doc.removeEventListener("visibilitychange", onVisibility);
      }
      if (typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onVisibilityOrFocus);
      }
      window.removeEventListener(HARNESS_QUESTION_PLACEMENT_CHANGE_EVENT, onPlacement);
      window.removeEventListener(HARNESS_QUESTION_HISTORY_CHANGE_EVENT, onHistory);
      if (context) syncNativeCover(context, false);
      clear(false);
      clearRecords();
      drafts.clear();
    },
  };
}

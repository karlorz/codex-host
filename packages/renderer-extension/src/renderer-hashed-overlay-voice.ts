import {
  loadedAssetNames,
  readCpaLiveVoiceHookConfig,
  type CpaLiveVoiceHookConfig,
} from "./renderer-cpa-live-voice-config.js";
import { nativeChatVoicePreferenceAllowsStart } from "./renderer-voice-routes-cache.js";
import {
  rememberVoiceProductExperience,
  wrapClientOwnedVoiceFetch,
  type NativeVoiceBridge,
  type NativeVoiceFetch,
} from "./renderer-voice-gateway-wrap.js";
import { isWorkComposerSurface } from "./renderer-work-composer-surface.js";

import {
  chatVoiceQualifiedOnOwner,
  chatVoiceUserFacingUnavailable,
  isolatedVoicePathEnabled,
  workVoiceLaneEnabled,
  workVoiceUserFacingUnavailable,
} from "./renderer-voice-evidence.js";
import {
  HASHED_OVERLAY_VOICE_ROLES,
  HASHED_OVERLAY_WRAP_DESKTOP_VERSION,
  HASHED_OVERLAY_WRAP_FETCH_FACTORY_ID,
  HASHED_OVERLAY_WRAP_RUNTIME_ASSET,
  HASHED_WEBPACK_VOICE_RUNTIME_ASSET,
  HASHED_WEBPACK_VOICE_VERSION,
  hashedOverlayWrapDesktopSupported,
  hashedVoiceCandidateOwner,
  hashedVoiceProfileSupported,
} from "./renderer-voice-profiles.js";

export {
  HASHED_OVERLAY_WRAP_DESKTOP_VERSION,
  HASHED_WEBPACK_VOICE_RUNTIME_ASSET,
  HASHED_WEBPACK_VOICE_VERSION,
};

const HOOK_GLOBAL = "__codexhostClientOwnedVoiceV1";
const SHARED_VOICE_CACHE = "codexhost.voice-routes-cache.v1";
const WORK_GATEWAY_FLAG = "codexhost.cpa-live-voice.v1";
const CHAT_GATEWAY_FLAG = "codexhost.chat-live-voice.v1";

type RecordValue = Record<string, unknown>;

function object(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object";
}

export interface ClientOwnedVoiceActivation {
  assetSeen: boolean;
  importStarted: boolean;
  importResolved: boolean;
  importFailed?: string;
  factoryHooked?: boolean;
  wrapperActive: boolean;
}

interface VoiceTarget {
  [key: string]: unknown;
  document?: ParentNode;
  location?: { href?: string };
  performance?: Pick<Performance, "getEntriesByType">;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

function overlayCompactVoiceDocument(target: VoiceTarget): boolean {
  try {
    const href =
      target.location?.href ??
      (globalThis as { location?: { href?: string } }).location?.href ??
      "";
    return href.includes("avatar-overlay");
  } catch {
    return false;
  }
}

/** Named-asset overlays remember productExperience from wrapGatewayVoiceStarter.
 * 26.1106 hashed overlay start has no productExperience, so the primary
 * Composer surface is persisted for the overlay wrap to read.
 */
function visibleComposerLaunchExperience(target: VoiceTarget): "chat" | "work" | undefined {
  const document = target.document as Document | undefined;
  if (!document?.querySelectorAll) return;
  const visible = (element: Element) => {
    const box = element.getBoundingClientRect?.() ?? { width: 0 };
    return box.width > 0 && !element.closest?.("[hidden], [inert]");
  };
  const chat = [...document.querySelectorAll("[data-chatgpt-composer]")].some(visible);
  const work = [...document.querySelectorAll("[data-codex-composer-root]")].some(visible);
  if (chat && !work) return "chat";
  if (work && !chat) return "work";
}

function publishComposerLaunchExperience(target: VoiceTarget): void {
  if (overlayCompactVoiceDocument(target)) return;
  rememberVoiceProductExperience(
    {
      productExperience:
        visibleComposerLaunchExperience(target) ??
        (isWorkComposerSurface(target) ? "work" : "chat"),
    },
    target,
  );
}

interface VoiceHook {
  status: "disabled" | "pending" | "active" | "unsupported";
  activation?: ClientOwnedVoiceActivation;
  dispose(): void;
}

export function hashedOverlayVoiceSupported(config: CpaLiveVoiceHookConfig): boolean {
  if (hashedVoiceProfileSupported(config)) return true;
  if (hashedOverlayWrapDesktopSupported(config)) return true;
  if (!hashedVoiceCandidateOwner(config)) return false;
  return (
    isolatedVoicePathEnabled(config, "work-codex") || isolatedVoicePathEnabled(config, "work-grok")
  );
}

function hashedWebpackVoiceSupported(config: CpaLiveVoiceHookConfig): boolean {
  return hashedOverlayVoiceSupported(config);
}

function cachedConnection(owner: object, field: "workConnection" | "chatConnection"): unknown {
  try {
    const parsed = JSON.parse(
      (owner as { localStorage?: Storage }).localStorage?.getItem(SHARED_VOICE_CACHE) ?? "null",
    ) as RecordValue | null;
    return object(parsed) ? parsed[field] : undefined;
  } catch {
    return undefined;
  }
}

function cachedChatExperience(owner: object): unknown {
  try {
    const parsed = JSON.parse(
      (owner as { localStorage?: Storage }).localStorage?.getItem(SHARED_VOICE_CACHE) ?? "null",
    ) as RecordValue | null;
    return object(parsed) ? parsed.chatExperience : undefined;
  } catch {
    return undefined;
  }
}

function storageFlag(owner: object, key: string, enabledWhenUnset: boolean): boolean {
  const storage = (owner as { localStorage?: Storage }).localStorage;
  if (!storage) return enabledWhenUnset;
  try {
    const value = storage.getItem(key);
    return enabledWhenUnset ? value !== "0" : value === "1";
  } catch {
    return enabledWhenUnset;
  }
}

function workGatewayPreference(owner: object): boolean {
  const connection = cachedConnection(owner, "workConnection");
  return connection !== undefined
    ? connection === "gateway"
    : storageFlag(owner, WORK_GATEWAY_FLAG, true);
}

function chatGatewayEnabled(owner: object): boolean {
  const experience = cachedChatExperience(owner);
  const connection = cachedConnection(owner, "chatConnection");
  if (experience !== undefined || connection !== undefined)
    return experience === "codex" && connection === "gateway";
  return storageFlag(owner, CHAT_GATEWAY_FLAG, false);
}

function nativeVoiceOwner(value: unknown): object | undefined {
  return value !== null && (typeof value === "object" || typeof value === "function")
    ? (value as object)
    : undefined;
}

function nativeVoiceInstance(value: unknown): unknown {
  const owner = nativeVoiceOwner(value);
  if (!owner) return value;
  const getInstance = Reflect.get(owner, "getInstance");
  return typeof getInstance === "function" ? getInstance.call(owner) : owner;
}

function nativeVoiceFetch(value: unknown): NativeVoiceFetch | undefined {
  const instance = nativeVoiceInstance(value);
  if (!object(instance) || typeof instance.fetch !== "function") return undefined;
  return instance as unknown as NativeVoiceFetch;
}

function nativeVoiceBridge(value: unknown): NativeVoiceBridge | undefined {
  const instance = nativeVoiceInstance(value);
  if (
    !object(instance) ||
    typeof instance.dispatchMessage !== "function" ||
    typeof instance.subscribe !== "function"
  ) {
    return undefined;
  }
  return instance as unknown as NativeVoiceBridge;
}

interface WebpackModule {
  exports?: unknown;
}

interface WebpackFactory {
  (this: unknown, module?: WebpackModule, exports?: unknown, require?: unknown): unknown;
  __codexhostVoiceFactory?: boolean;
  __codexhostVoiceOriginal?: WebpackFactory;
  __codexhostVoiceSubscriber?: (exports: unknown) => void;
}

interface WebpackRequire {
  (id: string): unknown;
  m?: Record<string, WebpackFactory | undefined>;
  c?: Record<string, WebpackModule | undefined>;
}

function isWebpackRequire(value: unknown): value is WebpackRequire {
  return typeof value === "function";
}

function peekWebpackExport(req: WebpackRequire, id: string): unknown {
  return req.c?.[id]?.exports;
}

function unpoisonIncompleteWebpackModule(
  req: WebpackRequire,
  id: string,
  usable: (value: unknown) => boolean,
): void {
  const cache = req.c;
  const cached = cache?.[id];
  if (!cache || !cached || usable(cached.exports)) return;
  try {
    Reflect.deleteProperty(cache, id);
  } catch {
    /* Native Voice Chat cannot start from an empty GDNt cache entry. */
  }
}

function safeWebpackRequire(req: WebpackRequire, id: string): unknown {
  const existing = peekWebpackExport(req, id);
  if (object(existing) && Object.keys(existing).length > 0) return existing;
  try {
    return req(id);
  } catch {
    unpoisonIncompleteWebpackModule(
      req,
      id,
      (value) => object(value) && Object.keys(value).length > 0,
    );
    return undefined;
  }
}

function overlayFetchFromExports(exports: unknown): NativeVoiceFetch | undefined {
  return object(exports)
    ? nativeVoiceFetch(exports[HASHED_OVERLAY_VOICE_ROLES.fetchExport])
    : undefined;
}

function readFetchExports(req: WebpackRequire, factoryId: string): unknown {
  const peeked = peekWebpackExport(req, factoryId);
  if (overlayFetchFromExports(peeked)) return peeked;
  unpoisonIncompleteWebpackModule(req, factoryId, (value) =>
    Boolean(overlayFetchFromExports(value)),
  );
  if (typeof req.m?.[factoryId] !== "function") return safeWebpackRequire(req, factoryId);
  return undefined;
}

/** Subscribe to the pinned WebFetch factory exports without nesting wrappers. A later install
 * replaces the previous subscriber, and dispose restores the exact factory this
 * subscription replaced, so a disposed hook never serves a later client.
 */
function hookWebpackVoiceFactory(
  req: WebpackRequire,
  factoryId: string,
  onExports: (exports: unknown) => void,
): (() => void) | undefined {
  const modules = req.m;
  const installed = modules?.[factoryId];
  if (!modules || typeof installed !== "function") return undefined;
  const owned =
    installed.__codexhostVoiceFactory === true &&
    typeof installed.__codexhostVoiceOriginal === "function";
  const original = owned ? (installed.__codexhostVoiceOriginal as WebpackFactory) : installed;
  const wrapped: WebpackFactory = owned
    ? installed
    : function (this: unknown, module, exports, webpackRequire) {
        try {
          return original.apply(this, [module, exports, webpackRequire]);
        } finally {
          try {
            wrapped.__codexhostVoiceSubscriber?.(exports ?? module?.exports);
          } catch {
            /* A hook failure must not change the native factory outcome. */
          }
        }
      };
  wrapped.__codexhostVoiceFactory = true;
  wrapped.__codexhostVoiceOriginal = original;
  wrapped.__codexhostVoiceSubscriber = onExports;
  if (!owned) modules[factoryId] = wrapped;
  return () => {
    if (wrapped.__codexhostVoiceSubscriber !== onExports) return;
    Reflect.deleteProperty(wrapped, "__codexhostVoiceSubscriber");
    if (modules[factoryId] === wrapped) modules[factoryId] = original;
  };
}

/** Instant Connect Host MCP client for hashed 26.1106. Does not wrap fetch. */
export async function resolveHashedVoiceHostBridge(
  importModule: (url: string) => Promise<RecordValue> = (url) => import(url),
): Promise<NativeVoiceBridge | undefined> {
  try {
    return (await resolveHashedWebpackVoice(importModule))?.bridge;
  } catch {
    return undefined;
  }
}

async function resolveHashedWebpackVoice(
  importModule: (url: string) => Promise<RecordValue>,
  runtimeAsset: string = HASHED_WEBPACK_VOICE_RUNTIME_ASSET,
  fetchFactoryId: string = HASHED_OVERLAY_VOICE_ROLES.fetchFactoryId,
): Promise<{
  client?: NativeVoiceFetch;
  bridge: NativeVoiceBridge;
  responseError: (response: Response, url: string) => Promise<unknown>;
  require?: WebpackRequire;
} | null> {
  const runtime = await importModule(`app://-/assets/${runtimeAsset}`);
  const req = runtime?.__webpack_require__;
  if (!isWebpackRequire(req)) return null;
  const roles = HASHED_OVERLAY_VOICE_ROLES;
  const client = overlayFetchFromExports(readFetchExports(req, fetchFactoryId));
  const hostBridge = safeWebpackRequire(req, roles.bridgeModuleId);
  const bridged = nativeVoiceBridge(
    object(hostBridge) ? hostBridge[roles.bridgeExport] : undefined,
  );
  const errorModule = safeWebpackRequire(req, roles.responseErrorModuleId);
  const responseError = object(errorModule) ? errorModule[roles.responseErrorExport] : undefined;
  if (!bridged || typeof responseError !== "function") return null;
  if (client)
    return {
      client,
      bridge: bridged,
      responseError: responseError as (response: Response, url: string) => Promise<unknown>,
      require: req,
    };
  if (typeof req.m?.[fetchFactoryId] !== "function") return null;
  return {
    bridge: bridged,
    responseError: responseError as (response: Response, url: string) => Promise<unknown>,
    require: req,
  };
}

/** Overlay-only hashed webpack wrap. Does not import named voice assets, preference
 * schemas, or the full overlay hook. Wait until a webpack runtime chunk is loaded,
 * then wrap the overlay WebFetch without blocking native start.
 */
export function installHashedOverlayVoiceHook(
  options: {
    target?: VoiceTarget;
    importModule?: (url: string) => Promise<RecordValue>;
  } = {},
): VoiceHook {
  const target = options.target ?? (globalThis as unknown as VoiceTarget);
  const existing = target[HOOK_GLOBAL] as VoiceHook | undefined;
  if (existing) return existing;
  const config = readCpaLiveVoiceHookConfig(target);
  if (!config) return { status: "disabled", dispose() {} };
  if (!hashedWebpackVoiceSupported(config)) return { status: "unsupported", dispose() {} };
  const wrapDesktop = hashedOverlayWrapDesktopSupported(config);
  const runtimeAsset = wrapDesktop
    ? HASHED_OVERLAY_WRAP_RUNTIME_ASSET
    : HASHED_WEBPACK_VOICE_RUNTIME_ASSET;
  const fetchFactoryId = wrapDesktop
    ? HASHED_OVERLAY_WRAP_FETCH_FACTORY_ID
    : HASHED_OVERLAY_VOICE_ROLES.fetchFactoryId;
  const importModule = options.importModule ?? ((url: string) => import(url));
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let surfaceTimer: ReturnType<typeof setTimeout> | undefined;
  let restore: (() => void) | undefined;
  let restoreFactory: (() => void) | undefined;
  const wrappedClients = new WeakSet<object>();
  const started = Date.now();
  const activation: ClientOwnedVoiceActivation = {
    assetSeen: false,
    importStarted: false,
    importResolved: false,
    factoryHooked: false,
    wrapperActive: false,
  };
  const pointerTarget = target.document as
    (ParentNode & { addEventListener?: typeof document.addEventListener }) | undefined;
  const onPointerDown = () => publishComposerLaunchExperience(target);
  const handle: VoiceHook = {
    status: "pending",
    activation,
    dispose() {
      disposed = true;
      if (timer !== undefined) target.clearTimeout(timer);
      if (surfaceTimer !== undefined) target.clearTimeout(surfaceTimer);
      pointerTarget?.removeEventListener?.("pointerdown", onPointerDown, true);
      restoreFactory?.();
      restore?.();
      if (target[HOOK_GLOBAL] === handle) Reflect.deleteProperty(target, HOOK_GLOBAL);
    },
  };
  target[HOOK_GLOBAL] = handle;
  pointerTarget?.addEventListener?.("pointerdown", onPointerDown, true);
  const publishLoop = (): void => {
    if (disposed) return;
    publishComposerLaunchExperience(target);
    surfaceTimer = target.setTimeout(publishLoop, 250);
  };
  publishLoop();
  const activate = (
    client: NativeVoiceFetch,
    bridge: NativeVoiceBridge,
    responseError: (response: Response, url: string) => Promise<unknown>,
  ): void => {
    if (wrappedClients.has(client)) {
      activation.wrapperActive = true;
      handle.status = "active";
      return;
    }
    wrappedClients.add(client);
    const disposeWrap = wrapClientOwnedVoiceFetch(
      client,
      bridge,
      () => workGatewayPreference(target),
      responseError,
      () => chatGatewayEnabled(target),
      () => !overlayCompactVoiceDocument(target) && isWorkComposerSurface(target),
      () => false,
      () => overlayCompactVoiceDocument(target),
      () => workVoiceLaneEnabled(target, "work-grok"),
      () =>
        wrapDesktop && overlayCompactVoiceDocument(target)
          ? isolatedVoicePathEnabled(config, "work-codex")
          : workVoiceLaneEnabled(target, "work-codex"),
      (kind) =>
        kind === "chat"
          ? chatVoiceUserFacingUnavailable(target)
          : workVoiceUserFacingUnavailable(
              target,
              kind === "external" ? "work-grok" : "work-codex",
            ),
      () => chatVoiceQualifiedOnOwner(target),
      () => false,
      () => nativeChatVoicePreferenceAllowsStart(target),
    );
    const previous = restore;
    restore = () => {
      disposeWrap();
      previous?.();
    };
    activation.wrapperActive = true;
    handle.status = "active";
  };
  const attempt = async (): Promise<void> => {
    if (disposed || (activation.wrapperActive && activation.factoryHooked)) return;
    publishComposerLaunchExperience(target);
    const names = loadedAssetNames(target.document, target.performance);
    const hashedAssetSeen = names.some((name) => name.split("/").pop() === runtimeAsset);
    if (hashedAssetSeen) activation.assetSeen = true;
    if (hashedAssetSeen) {
      activation.importStarted = true;
      try {
        const resolved = await resolveHashedWebpackVoice(
          importModule,
          runtimeAsset,
          fetchFactoryId,
        );
        if (disposed || !resolved) {
          if (!disposed) activation.importFailed = "hashed-exports-missing";
        } else {
          const wrapExports = (exports: unknown): void => {
            if (disposed) return;
            const client = overlayFetchFromExports(exports);
            if (!client) {
              if (resolved.require)
                unpoisonIncompleteWebpackModule(resolved.require, fetchFactoryId, (value) =>
                  Boolean(overlayFetchFromExports(value)),
                );
              return;
            }
            activate(client, resolved.bridge, resolved.responseError);
          };
          if (resolved.client) {
            activation.importResolved = true;
            delete activation.importFailed;
            activate(resolved.client, resolved.bridge, resolved.responseError);
          }
          const disposeFactory = resolved.require
            ? hookWebpackVoiceFactory(resolved.require, fetchFactoryId, wrapExports)
            : undefined;
          if (disposeFactory) {
            restoreFactory = disposeFactory;
            activation.importResolved = true;
            activation.factoryHooked = true;
            delete activation.importFailed;
          }
        }
        if (activation.wrapperActive || activation.factoryHooked) return;
        activation.importFailed = "hashed-exports-missing";
      } catch {
        activation.importFailed = "hashed-import-failed";
      }
    }
    timer = target.setTimeout(() => void attempt(), Date.now() - started >= 5_000 ? 1_000 : 250);
  };
  void attempt();
  return handle;
}

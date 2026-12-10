import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyRendererTriggerChipSqueezeRoot,
  applyRendererTriggerChipSqueezeTrigger,
  observeRendererCompactComposer,
  rendererCreditsTriggerMaxWidth,
  rendererModelTriggerMaxWidth,
  rendererPermissionModeTriggerMaxWidth,
  rendererUsageTriggerMaxWidth,
  TRIGGER_CHIP_CLASS,
  TRIGGER_CHIP_ROOT_CLASS,
  TRIGGER_CHIP_SQUEEZE_MIN_WIDTH,
} from "../src/renderer-trigger-chip-style.js";

function fakeElement(): HTMLElement {
  const classNames = new Set<string>();
  return {
    classList: {
      add: (value: string) => {
        classNames.add(value);
      },
      contains: (value: string) => classNames.has(value),
    },
    style: {},
  } as unknown as HTMLElement;
}

afterEach(() => vi.unstubAllGlobals());

describe("Renderer trigger chip squeeze layout", () => {
  let frames: Map<number, FrameRequestCallback>;
  const flushFrame = () => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((callback) => callback(0));
  };
  beforeEach(() => {
    frames = new Map();
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++next, callback);
      return next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  });

  it("follows the composer width and restores the normal layout on expansion", () => {
    let onResize: ResizeObserverCallback | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          onResize = callback;
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    const attributes = new Set<string>();
    let width = 360;
    const composer = {
      getBoundingClientRect: () => ({ width }),
      toggleAttribute: (name: string, enabled: boolean) => {
        if (enabled) attributes.add(name);
        else attributes.delete(name);
      },
      removeAttribute: (name: string) => attributes.delete(name),
    } as unknown as Element;

    const stop = observeRendererCompactComposer(composer);
    expect(attributes.has("data-codexhost-compact-composer")).toBe(true);
    width = 480;
    onResize?.([{ contentRect: { width: 480 } } as ResizeObserverEntry], {} as ResizeObserver);
    expect(attributes.has("data-codexhost-compact-composer")).toBe(true);
    flushFrame();
    expect(attributes.has("data-codexhost-compact-composer")).toBe(false);
    width = 320;
    onResize?.([{ contentRect: { width: 320 } } as ResizeObserverEntry], {} as ResizeObserver);
    flushFrame();
    expect(attributes.has("data-codexhost-compact-composer")).toBe(true);
    stop();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(attributes.has("data-codexhost-compact-composer")).toBe(false);
  });

  it.each([
    { width: 420, contentWidth: 386, compact: true },
    { width: 421, contentWidth: 387, compact: false },
    { width: 400, contentWidth: 500, compact: true },
  ])(
    "keeps the initial width decision at $width px when content width differs",
    ({ width, contentWidth, compact }) => {
      let onResize: ResizeObserverCallback | undefined;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: ResizeObserverCallback) {
            onResize = callback;
          }
          observe = vi.fn();
          disconnect = vi.fn();
        },
      );
      const attributes = new Set<string>();
      const composer = {
        getBoundingClientRect: () => ({ width }),
        toggleAttribute: (name: string, enabled: boolean) => {
          if (enabled) attributes.add(name);
          else attributes.delete(name);
        },
        removeAttribute: (name: string) => attributes.delete(name),
      } as unknown as Element;
      const stop = observeRendererCompactComposer(composer);
      expect(attributes.has("data-codexhost-compact-composer")).toBe(compact);
      onResize?.(
        [{ target: composer, contentRect: { width: contentWidth } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      flushFrame();
      expect(attributes.has("data-codexhost-compact-composer")).toBe(compact);
      stop();
    },
  );

  it("exposes max-width budgets that fit a squeezed composer footer", () => {
    expect(rendererModelTriggerMaxWidth()).toBe("min(280px, 36vw)");
    expect(rendererPermissionModeTriggerMaxWidth()).toBe("min(184px, 28vw)");
    expect(rendererUsageTriggerMaxWidth()).toBe("min(240px, 30vw)");
    expect(rendererCreditsTriggerMaxWidth()).toBe("min(96px, 22vw)");
  });

  it("makes chip roots shrinkable flex items with overflow clipping", () => {
    const root = fakeElement();
    applyRendererTriggerChipSqueezeRoot(root, rendererModelTriggerMaxWidth());
    expect(root.classList.contains(TRIGGER_CHIP_ROOT_CLASS)).toBe(true);
    expect(root.style.flex).toBe("0 1 auto");
    expect(root.style.minWidth).toBe(TRIGGER_CHIP_SQUEEZE_MIN_WIDTH);
    expect(root.style.maxWidth).toBe(rendererModelTriggerMaxWidth());
    expect(root.style.overflow).toBe("hidden");
  });

  it("sizes triggers to the squeezed root so labels can ellipsis", () => {
    const trigger = fakeElement();
    trigger.className = TRIGGER_CHIP_CLASS;
    applyRendererTriggerChipSqueezeTrigger(trigger);
    expect(trigger.style.minWidth).toBe("0");
    expect(trigger.style.width).toBe("100%");
    expect(trigger.style.maxWidth).toBe("100%");
    expect(trigger.style.overflow).toBe("hidden");
  });

  it("tolerates partial Composer control mocks without style or classList", () => {
    expect(() =>
      applyRendererTriggerChipSqueezeRoot({} as HTMLElement, rendererModelTriggerMaxWidth()),
    ).not.toThrow();
    expect(() => applyRendererTriggerChipSqueezeTrigger({} as HTMLElement)).not.toThrow();
  });
});

it("cancels pending compact writes when the Composer is disposed", () => {
  let resize: ResizeObserverCallback | undefined;
  const frames = new Map<number, FrameRequestCallback>();
  const cancel = vi.fn((id: number) => frames.delete(id));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(7, callback);
    return 7;
  });
  vi.stubGlobal("cancelAnimationFrame", cancel);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const toggle = vi.fn();
  const composer = {
    getBoundingClientRect: () => ({ width: 500 }),
    toggleAttribute: toggle,
    removeAttribute: vi.fn(),
  } as unknown as Element;
  const stop = observeRendererCompactComposer(composer);
  expect(toggle.mock.calls).toEqual([
    ["data-codexhost-compact-permission-composer", true],
    ["data-codexhost-compact-composer", false],
  ]);
  resize?.([], {} as ResizeObserver);
  resize?.([], {} as ResizeObserver);
  expect([...frames.keys()]).toEqual([7]);
  const writesBeforeDispose = toggle.mock.calls.length;
  stop();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(7);
  expect([...frames.keys()]).toEqual([]);
  // The cancelled frame must not reach update() after disposal.
  frames.forEach((callback) => callback(0));
  expect(toggle).toHaveBeenCalledTimes(writesBeforeDispose);
});

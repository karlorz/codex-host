import { assert, describe, expect, it, vi } from "vitest";

vi.mock("../../src/settings/icons.js", () => ({
  createRendererSettingsIcon: () => ({ classList: { add() {} } }),
  isRendererSettingsIconName: () => true,
}));

import { RendererSettingsPageScope } from "../../src/settings/core.js";
import { createMcpClientsSettingsPage } from "../../src/settings/mcp-clients-page.js";
import { createRendererExternalClientsClient } from "../../src/renderer-external-clients-client.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import { createDefaultRendererSettingsPages } from "../../src/settings/pages.js";

class FakeElement {
  readonly children: unknown[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  className = "";
  textContent = "";
  title = "";
  type = "";
  value = "";
  id = "";
  htmlFor = "";
  hidden = false;
  disabled = false;
  parent: FakeElement | undefined;
  readonly #listeners = new Map<string, (event: { preventDefault(): void }) => void>();

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}

  addEventListener(name: string, listener: (event: { preventDefault(): void }) => void): void {
    this.#listeners.set(name, listener);
  }

  dispatch(name: string): void {
    this.#listeners.get(name)?.({ preventDefault() {} });
  }

  append(...children: unknown[]): void {
    for (const child of children) if (child instanceof FakeElement) child.parent = this;
    this.children.push(...children);
  }

  replaceChildren(...children: unknown[]): void {
    this.children.splice(0, this.children.length, ...children);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
}

class FakeDocument {
  readonly defaultView = {
    navigator: { platform: "MacIntel", userAgent: "Macintosh" },
  } as unknown as Window;

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createElementNS(_namespace: string, tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
}

function descendants(root: FakeElement): FakeElement[] {
  return [
    root,
    ...root.children.flatMap((child) => (child instanceof FakeElement ? descendants(child) : [])),
  ];
}

function visibleText(root: FakeElement): string {
  return descendants(root)
    .map(({ textContent }) => textContent)
    .filter(Boolean)
    .join(" ");
}

describe("MCP clients settings page", () => {
  it("is registered next to Enrollment", () => {
    const ids = createDefaultRendererSettingsPages().map(({ id }) => id);
    expect(ids.indexOf("mcp-clients")).toBe(ids.indexOf("enrollment") + 1);
  });

  it("lists clients without tokens and revokes from the table", async () => {
    const view = {
      name: "grok-bot",
      createdAt: "2026-11-14T00:00:00.000Z",
      access: "all-threads" as const,
      workspaces: [],
      connectionMode: "public-relay" as const,
      dispatchGrant: "full-dispatch" as const,
      mcpUrl: "https://codexhost.karldigi.dev/mcp",
    };
    const listClients = vi
      .fn()
      .mockResolvedValueOnce({ clients: [view] })
      .mockResolvedValueOnce({ clients: [] });
    const revokeClient = vi.fn(async () => ({ name: "grok-bot", revoked: true as const }));
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => ({
      listClients,
      createClient: vi.fn(),
      updateClient: vi.fn(),
      snapshotAccess: vi.fn(),
      updateAccess: vi.fn(),
      revokeClient,
    }));
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("grok-bot"));
    expect(visibleText(content)).toContain("https://codexhost.karldigi.dev/mcp");
    expect(JSON.stringify(visibleText(content))).not.toContain("chc_");
    const revoke = descendants(content).find(
      (element) => element.tagName === "button" && visibleText(element).includes("Revoke"),
    );
    assert(revoke);
    revoke.dispatch("click");
    expect(revokeClient).not.toHaveBeenCalled();
    revoke.dispatch("click");
    await vi.waitFor(() => expect(revokeClient).toHaveBeenCalledWith("grok-bot"));
    await vi.waitFor(() =>
      expect(visibleText(content)).toContain(
        "No MCP clients. Add muse or grok-bot here before connecting OAuth.",
      ),
    );
    scope.dispose();
  });

  it("lays out labeled fields and reveals workspace and direct-url rows on demand", async () => {
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => ({
      listClients: vi.fn().mockResolvedValue({ clients: [] }),
      createClient: vi.fn(),
      updateClient: vi.fn(),
      snapshotAccess: vi.fn(),
      updateAccess: vi.fn(),
      revokeClient: vi.fn(),
    }));
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    const form = descendants(content).find((element) => element.tagName === "form");
    assert(form);
    expect(form.className).toBe("settings-mcp-clients-form");
    expect(visibleText(form)).toContain("Client name");
    expect(visibleText(form)).toContain("Thread access");
    expect(visibleText(form)).toContain("Add client");
    const workspaces = descendants(form).find((element) => element.tagName === "textarea");
    const directUrl = descendants(form).find(
      (element) => element.getAttribute("aria-label") === "Direct MCP URL",
    );
    const access = descendants(form).find(
      (element) =>
        element.tagName === "select" && element.getAttribute("aria-label") === "Thread access",
    );
    const connection = descendants(form).find(
      (element) =>
        element.tagName === "select" && element.getAttribute("aria-label") === "Connection",
    );
    assert(workspaces?.parent);
    assert(directUrl?.parent);
    assert(access);
    assert(connection);
    expect(workspaces.parent.className).toContain("settings-mcp-clients-field--wide");
    expect(workspaces.parent.hidden).toBe(true);
    expect(directUrl.parent.hidden).toBe(true);
    access.value = "selected-workspaces";
    access.dispatch("change");
    expect(workspaces.parent.hidden).toBe(false);
    expect(visibleText(workspaces.parent)).toContain(
      "One absolute path per line. Symlinks are resolved. Unresolved paths are denied.",
    );
    connection.value = "direct";
    connection.dispatch("change");
    expect(directUrl.parent.hidden).toBe(false);
    expect(visibleText(directUrl.parent)).toContain("Host does not open a listener.");
    scope.dispose();
  });

  it("edits only the chosen client's access after an explicit save", async () => {
    const view = {
      name: "muse",
      createdAt: "2026-12-05T00:00:00.000Z",
      access: "all-threads" as const,
      workspaces: [],
      connectionMode: "public-relay" as const,
      dispatchGrant: "full-dispatch" as const,
    };
    const listClients = vi
      .fn()
      .mockResolvedValueOnce({ clients: [view] })
      .mockResolvedValueOnce({
        clients: [{ ...view, access: "selected-workspaces", workspaces: ["/fixtures/research"] }],
      });
    const updateAccess = vi.fn(async () => view);
    const revokeClient = vi.fn();
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => ({
      listClients,
      createClient: vi.fn(),
      updateClient: vi.fn(),
      snapshotAccess: vi.fn(async () => ({ client: view, revision: "a".repeat(64) })),
      updateAccess,
      revokeClient,
    }));
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("muse"));
    const edit = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.getAttribute("aria-label") === "Edit access muse",
    );
    const editor = descendants(content).find(
      (element) =>
        element.tagName === "form" && element.getAttribute("aria-label") === "Edit access muse",
    );
    assert(edit && editor && editor.parent?.parent);
    expect(editor.parent.parent.hidden).toBe(true);
    edit.dispatch("click");
    expect(editor.parent.parent.hidden).toBe(false);
    expect(visibleText(editor)).toContain("Selected workspaces cannot currently start new tasks");
    const cancel = descendants(editor).find((element) => element.textContent === "Cancel");
    assert(cancel);
    cancel.dispatch("click");
    expect(editor.parent.parent.hidden).toBe(true);
    expect(updateAccess).not.toHaveBeenCalled();

    edit.dispatch("click");
    const access = descendants(editor).find((element) => element.tagName === "select");
    const workspaces = descendants(editor).find((element) => element.tagName === "textarea");
    assert(access && workspaces);
    access.value = "selected-workspaces";
    access.dispatch("change");
    editor.dispatch("submit");
    expect(updateAccess).not.toHaveBeenCalled();
    expect(visibleText(content)).toContain("Enter at least one workspace root.");
    workspaces.value = "  /fixtures/research  \n";
    editor.dispatch("submit");
    await vi.waitFor(() =>
      expect(updateAccess).toHaveBeenCalledWith({
        name: "muse",
        expectedRevision: "a".repeat(64),
        access: "selected-workspaces",
        workspaces: ["/fixtures/research"],
      }),
    );
    await vi.waitFor(() =>
      expect(visibleText(content)).toContain("Selected workspaces: /fixtures/research"),
    );
    expect(visibleText(content)).toContain("Public relay (default)");
    expect(visibleText(content)).toContain("Full Host dispatch");
    expect(revokeClient).not.toHaveBeenCalled();
    scope.dispose();
  });

  it("refuses to overwrite an access setting that changed while the editor was open", async () => {
    const view = {
      name: "muse",
      createdAt: "2026-12-05T00:00:00.000Z",
      access: "all-threads" as const,
      workspaces: [],
      connectionMode: "public-relay" as const,
      dispatchGrant: "full-dispatch" as const,
    };
    const listClients = vi.fn().mockResolvedValue({ clients: [view] });
    const updateAccess = vi.fn();
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => ({
      listClients,
      createClient: vi.fn(),
      updateClient: vi.fn(),
      snapshotAccess: vi.fn(async () => ({
        client: {
          ...view,
          access: "selected-workspaces" as const,
          workspaces: ["/fixtures/changed"],
        },
        revision: "a".repeat(64),
      })),
      updateAccess,
      revokeClient: vi.fn(),
    }));
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("muse"));
    const edit = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.getAttribute("aria-label") === "Edit access muse",
    );
    const editor = descendants(content).find(
      (element) =>
        element.tagName === "form" && element.getAttribute("aria-label") === "Edit access muse",
    );
    assert(edit && editor);
    edit.dispatch("click");
    editor.dispatch("submit");
    await vi.waitFor(() => expect(visibleText(content)).toContain("Access changed while editing."));
    expect(updateAccess).not.toHaveBeenCalled();
    scope.dispose();
  });

  it("does not save access while another client change is still in flight", async () => {
    const view = {
      name: "muse",
      createdAt: "2026-12-05T00:00:00.000Z",
      access: "all-threads" as const,
      workspaces: [],
      connectionMode: "public-relay" as const,
      dispatchGrant: "legacy-four" as const,
    };
    let finishUpdate = (): void => {};
    const pending = new Promise<void>((resolve) => {
      finishUpdate = resolve;
    });
    const updateClient = vi.fn(async () => {
      await pending;
      return view;
    });
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => ({
      listClients: vi.fn().mockResolvedValue({ clients: [view] }),
      createClient: vi.fn(),
      updateClient,
      snapshotAccess: vi.fn(async () => ({ client: view, revision: "a".repeat(64) })),
      updateAccess: vi.fn(),
      revokeClient: vi.fn(),
    }));
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("muse"));
    const edit = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.getAttribute("aria-label") === "Edit access muse",
    );
    const editor = descendants(content).find(
      (element) =>
        element.tagName === "form" && element.getAttribute("aria-label") === "Edit access muse",
    );
    const grant = descendants(content).find(
      (element) => element.tagName === "button" && element.textContent === "Full Host dispatch",
    );
    assert(edit && editor && grant);
    edit.dispatch("click");
    grant.dispatch("click");
    editor.dispatch("submit");
    expect(updateClient).toHaveBeenCalledExactlyOnceWith({
      name: "muse",
      dispatchGrant: "full-dispatch",
    });
    finishUpdate();
    await vi.waitFor(() =>
      expect(descendants(content).some((element) => element === grant)).toBe(false),
    );
    scope.dispose();
  });

  it("requires a fresh listing after an unconfirmed access update", async () => {
    const view = {
      name: "muse",
      createdAt: "2026-12-05T00:00:00.000Z",
      access: "all-threads" as const,
      workspaces: [],
      connectionMode: "public-relay" as const,
      dispatchGrant: "full-dispatch" as const,
    };
    const updateAccess = vi.fn(async () => {
      throw new Error("lost response");
    });
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => ({
      listClients: vi.fn().mockResolvedValue({ clients: [view] }),
      createClient: vi.fn(),
      updateClient: vi.fn(),
      snapshotAccess: vi.fn(async () => ({ client: view, revision: "a".repeat(64) })),
      updateAccess,
      revokeClient: vi.fn(),
    }));
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("muse"));
    const edit = descendants(content).find(
      (element) =>
        element.getAttribute("aria-label") === "Edit access muse" && element.tagName === "button",
    );
    const editor = descendants(content).find(
      (element) =>
        element.getAttribute("aria-label") === "Edit access muse" && element.tagName === "form",
    );
    assert(edit && editor);
    edit.dispatch("click");
    editor.dispatch("submit");
    await vi.waitFor(() => expect(visibleText(content)).toContain("Refresh before trying again."));
    editor.dispatch("submit");
    expect(updateAccess).toHaveBeenCalledTimes(1);
    const refresh = descendants(content).find(
      (element) => element.getAttribute("aria-label") === "Refresh",
    );
    assert(refresh);
    refresh.dispatch("click");
    await vi.waitFor(() =>
      expect(visibleText(content)).not.toContain("Refresh before trying again."),
    );
    scope.dispose();
  });

  it("does not fall back to an unsafe update when an older Host lacks snapshots", async () => {
    const view = {
      name: "muse",
      createdAt: "2026-12-05T00:00:00.000Z",
      access: "all-threads" as const,
      workspaces: [],
      connectionMode: "public-relay" as const,
      dispatchGrant: "full-dispatch" as const,
    };
    const send = vi.fn(async (method: string) => {
      if (method === "codexhost/external-clients/list") return { clients: [view] };
      throw Object.assign(new Error("method not found"), { code: -32601 });
    });
    const client = createRendererExternalClientsClient(send);
    const page = createMcpClientsSettingsPage(rendererSettingsMessages("en"), () => client);
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("muse"));
    const edit = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.getAttribute("aria-label") === "Edit access muse",
    );
    const editor = descendants(content).find(
      (element) =>
        element.tagName === "form" && element.getAttribute("aria-label") === "Edit access muse",
    );
    assert(edit && editor);
    edit.dispatch("click");
    editor.dispatch("submit");
    await vi.waitFor(() => expect(visibleText(content)).toContain("Refresh before trying again."));
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "codexhost/external-clients/list",
      "codexhost/external-clients/access-snapshot",
    ]);
    scope.dispose();
  });
});

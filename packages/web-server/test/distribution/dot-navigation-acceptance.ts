/** Isolated Linux CI navigation acceptance; no live Dot or Harness turns. */
import assert from "node:assert/strict";
import { connect } from "node:net";
import { execFile, spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, devices, type Page, type BrowserContext, type Locator } from "playwright";

const distribution = resolve(process.argv[2] ?? "packages/web-server/dist/codexhost-web");
const output = resolve(process.argv[3] ?? ".codexhost/dot-navigation-evidence");
assert.equal(process.platform, "linux");
const interfaces = networkInterfaces();
assert.deepEqual(Object.keys(interfaces), ["lo"], "Loopback-only namespace required");
assert.ok(
  Object.values(interfaces)
    .flat()
    .every((entry) => entry?.internal),
);
const networkNamespace = await readlink("/proc/self/ns/net");
const root = await mkdtemp(join(tmpdir(), "dot87-"));
const home = join(root, "home");
await mkdir(home);
await mkdir(join(root, "workspace"));
await mkdir(output, { recursive: true });
const token = randomBytes(24).toString("hex");
const synthetic = "https://chatgpt.com/dots/item87-navigation-fixture";
const storageKey = "codexhost.dot.url";
const cleanEnvironment = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_RUNTIME_DIR: join(home, "runtime"),
  TMPDIR: root,
  CODEX_HOME: join(home, "codex"),
  CI: "true",
  DO_NOT_TRACK: "1",
  CODEXHOST_TELEMETRY: "0",
};
await mkdir(cleanEnvironment.XDG_RUNTIME_DIR);
const exec = promisify(execFile);
const child = spawn(
  process.execPath,
  [
    join(distribution, "app/server.mjs"),
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--token",
    token,
    "--data",
    join(root, "web"),
    "--workspace",
    join(root, "workspace"),
    "--adapters",
    join(distribution, "adapters"),
    "--harness",
    "codex",
    "--ch-launcher",
    join(distribution, "native/codexhost"),
    "--ch-node",
    process.execPath,
    "--ch-host-runtime",
    join(distribution, "app/host-runtime.mjs"),
    "--ch-data",
    join(root, "host"),
    "--ch-codex-home",
    cleanEnvironment.CODEX_HOME,
  ],
  { cwd: root, env: cleanEnvironment, detached: true, stdio: ["ignore", "pipe", "pipe"] },
);
let startup = "";
let startupError = false;
child.stdout.on("data", (chunk: Buffer) => {
  startup = (startup + chunk.toString()).slice(-65536);
});
child.stderr.on("data", () => {
  /* Raw startup output can contain authentication links. */
});
child.on("error", () => {
  startupError = true;
});
type Check = { id: string; view: string; status: "not_run" | "passed" | "failed"; detail?: string };
const checks: Check[] = [];
const viewResults: Array<{ view: string; result: string }> = [];
const desktopChecks = [
  "desktop_one_entry",
  "settings_no_second_entry",
  "reject_query",
  "reject_fragment",
  "invalid_stored_hidden",
  "invalid_stored_not_deleted",
];
for (const theme of ["light", "dark"])
  for (const locale of ["en", "zh"]) {
    for (const id of desktopChecks)
      checks.push({ id, view: `desktop-${theme}-${locale}`, status: "not_run" });
    checks.push({
      id: "mobile_guidance_only",
      view: `mobile-${theme}-${locale}`,
      status: "not_run",
    });
  }
for (const id of ["containment_netns", "containment_popup", "containment_child", "host_cleanup"])
  checks.push({ id, view: "global", status: "not_run" });
function check(id: string, view: string, assertion: () => void): void {
  const entry = checks.find((value) => value.id === id && value.view === view);
  assert.ok(entry, `Unknown acceptance check ${id}/${view}`);
  try {
    assertion();
    entry.status = "passed";
  } catch (error) {
    entry.status = "failed";
    throw error;
  }
}
const captures: Array<Record<string, unknown>> = [];
const browserErrors: string[] = [];
const blocked: string[] = [];
const httpErrors: unknown[] = [];
const containment: unknown[] = [];
const require = createRequire(import.meta.url);
const packageVersion = (require("playwright/package.json") as { version: string }).version;
const report: Record<string, unknown> = {
  source: process.env.GITHUB_SHA,
  run: process.env.GITHUB_RUN_ID,
  automation: { package: "playwright", version: packageVersion },
  authentication: "random isolated local token; redacted",
  network: {
    isolation: "separate Linux network namespace; loopback only",
    interfaces: Object.keys(interfaces),
    namespace: networkNamespace,
  },
  repository: "karlorz/codex-host",
  ref: "refs/heads/feat/dot-entry-handoff-item87-ci",
  originalProduct: "91a57e466368b9d6f0938ff6092fde336cfe5790",
  revisionBase: "fc85b037b21c11720a5d7f379064b2fa5c088e03",
  revisedProduct: process.env.REVISED_PRODUCT,
  trialBase: "c7a8dc21a2d22a6f39664fd1c676126f0adee238",
  acceptance: "revised desktop-only launch, mobile guidance and strict URL/storage rules",
  managedSkill:
    "Separate focused unit test log; screenshots provide no skill or migration acceptance",
  committedSourceTree: process.env.SOURCE_TREE,
  executedSource:
    "Committed source plus captured remote Prettier-only normalization; report.files hashes executed bytes",
  runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  coverage: "Chromium desktop and mobile emulation; native Safari and macOS unverified",
  omitted: [
    "live Dot",
    "performance",
    "loading/reconnecting states and unexpected-failure screenshots",
    "visual clipping/overlap acceptance requires human image review",
  ],
  checks,
  viewResults,
  captures,
  browserErrors,
  blocked,
  httpErrors,
  containment,
};
const scrub = (value: string) =>
  value
    .replaceAll(token, "[REDACTED]")
    .replace(/https?:\/\/[^\s)]+\?[^\s)]*/gu, "[URL query redacted]");
const escape = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let failure = false;

async function activate(page: Page, target: Locator): Promise<void> {
  if (await page.evaluate(() => navigator.maxTouchPoints > 0)) await target.tap();
  else await target.click();
}

async function sidebar(page: Page): Promise<void> {
  const drawer = page.locator("[data-phone-drawer]");
  const phoneClosed =
    (await drawer.count()) > 0 && (await drawer.getAttribute("data-open")) === null;
  if (!phoneClosed && (await page.locator('[data-cx-region="sidebar"]').isVisible())) return;
  await activate(
    page,
    page
      .getByRole("button", { name: /^(Open sidebar|打开侧边栏)$/u })
      .filter({ visible: true })
      .first(),
  );
  if (await drawer.count())
    await page.waitForFunction(() =>
      document.querySelector("[data-phone-drawer]")?.hasAttribute("data-open"),
    );
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('[data-cx-region="sidebar"]');
    return sidebar && sidebar.closest("[inert]") === null;
  });
  await page.locator('[data-cx-region="sidebar"]').waitFor({ state: "visible" });
}

async function settings(page: Page): Promise<void> {
  if (await page.locator("[data-dot-settings]").isVisible()) return;
  await page.locator('[data-cx-region="app"]').waitFor({ state: "visible", timeout: 30000 });
  await sidebar(page);
  await activate(page, page.locator('[data-cx-region="sidebar"] button[aria-haspopup="dialog"]'));
  await page.locator("[data-shortcut-modal=settings]").waitFor({ state: "visible" });
  const section = page.getByRole("button", { name: /^(General|通用设置)$/u });
  await activate(page, section);
  await page.locator("[data-dot-settings]").waitFor({ state: "visible", timeout: 30000 });
  await page.evaluate(() =>
    Promise.race([
      document.fonts.ready,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Font readiness timeout")), 30000),
      ),
    ]),
  );
}

async function capture(page: Page, name: string, selector: string): Promise<void> {
  await page.locator(selector).first().scrollIntoViewIfNeeded();
  const metadata = await page.evaluate(() => ({
    epoch: Date.now(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    innerWidth,
    innerHeight,
    dpr: devicePixelRatio,
    userAgent: navigator.userAgent,
    language: document.documentElement.lang,
    visualViewport: visualViewport
      ? { width: visualViewport.width, height: visualViewport.height, scale: visualViewport.scale }
      : null,
    document: {
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    },
    theme: document.body.hasAttribute("data-ds-dark-theme"),
  }));
  assert.ok(metadata.document.width <= metadata.innerWidth + 1, "Horizontal overflow");
  const images: string[] = [];
  const pngDimensions: Array<{ name: string; width: number; height: number }> = [];
  for (const fullPage of [false, true]) {
    const stem = `${name}-${fullPage ? "full" : "viewport"}`;
    await page.screenshot({ path: join(output, `${stem}.png`), fullPage, scale: "css" });
    await page
      .locator(selector)
      .first()
      .evaluate((element) => {
        const box = element.getBoundingClientRect();
        const mark = document.createElement("div");
        mark.id = "dot87-mark";
        Object.assign(mark.style, {
          position: "absolute",
          left: `${box.left + scrollX}px`,
          top: `${box.top + scrollY}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
          border: "5px solid cyan",
          boxSizing: "border-box",
          zIndex: "2147483647",
          pointerEvents: "none",
        });
        document.body.append(mark);
      });
    await page.screenshot({ path: join(output, `${stem}-marked.png`), fullPage, scale: "css" });
    await page.locator("#dot87-mark").evaluate((element) => element.remove());
    images.push(`${stem}.png`, `${stem}-marked.png`);
    for (const file of [`${stem}.png`, `${stem}-marked.png`]) {
      const png = await readFile(join(output, file));
      const width = png.readUInt32BE(16),
        height = png.readUInt32BE(20);
      assert.ok(width > 0 && height > 0);
      if (!fullPage) {
        assert.equal(width, metadata.innerWidth);
        assert.equal(height, metadata.innerHeight);
      }
      pngDimensions.push({ name: file, width, height });
    }
  }
  captures.push({
    name,
    route: new URL(page.url()).pathname,
    screenshotScale: "css",
    utc: new Date(metadata.epoch).toISOString(),
    ...metadata,
    images,
    pngDimensions,
  });
}

async function openSynthetic(page: Page, target: Locator): Promise<void> {
  const popup = page.context().waitForEvent("page", { timeout: 30000 });
  await activate(page, target);
  const external = await popup;
  try {
    await external.waitForURL(synthetic, { waitUntil: "domcontentloaded", timeout: 30000 });
    assert.equal(await external.evaluate(() => window.opener === null), true);
    assert.equal(await external.title(), "Intercepted synthetic Dot");
  } finally {
    await external.close();
  }
}

const externalNavigationFailure =
  /ERR_(ADDRESS_UNREACHABLE|NETWORK_UNREACHABLE|ACCESS_DENIED|INTERNET_DISCONNECTED)/u;

async function verifyContainment(
  browser: import("playwright").Browser,
  origin: string,
): Promise<void> {
  await exec(
    join(distribution, "native/codexhost"),
    [
      "host",
      "ensure",
      "--node",
      process.execPath,
      "--host-runtime",
      join(distribution, "app/host-runtime.mjs"),
      "--data",
      join(root, "host"),
    ],
    { cwd: root, env: cleanEnvironment, timeout: 60000, maxBuffer: 65536 },
  );
  const destination = "http://192.0.2.1:81/item87-synthetic-probe";
  containment.push({
    probe: "driver_namespace",
    interfaces: Object.keys(interfaces),
    namespace: networkNamespace,
  });
  const nodeProbe = await new Promise<string>((resolve, reject) => {
    const socket = connect({ host: "192.0.2.1", port: 81 });
    socket.setTimeout(3000);
    socket.once("connect", () => {
      socket.destroy();
      reject(new Error("Unexpected external connection"));
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error("Inconclusive containment timeout"));
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error.code ?? "UNKNOWN");
    });
  });
  containment.push({ probe: "driver_socket", destination, result: nodeProbe });
  assert.ok(["ENETUNREACH", "EHOSTUNREACH", "EACCES", "EPERM"].includes(nodeProbe), nodeProbe);
  const childProbe = await exec(
    process.execPath,
    [
      "-e",
      `
    const fs = require('node:fs'), net = require('node:net');
    const socket = net.connect({host:'192.0.2.1',port:81});
    socket.setTimeout(3000);
    socket.on('connect',()=>{socket.destroy();process.exitCode=1});
    socket.on('timeout',()=>{socket.destroy();process.exitCode=2});
    socket.on('error',e=>{console.log(JSON.stringify({code:e.code,namespace:fs.readlinkSync('/proc/self/ns/net')}))});
  `,
    ],
    { cwd: root, env: cleanEnvironment, timeout: 5000, maxBuffer: 4096 },
  );
  const childResult = JSON.parse(childProbe.stdout) as { code: string; namespace: string };
  containment.push({ probe: "child_socket", destination, ...childResult });
  check("containment_child", "global", () => {
    assert.equal(childResult.namespace, networkNamespace);
    assert.ok(["ENETUNREACH", "EHOSTUNREACH", "EACCES", "EPERM"].includes(childResult.code));
  });
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const negativePage = await context.newPage();
    let requestFailure = "";
    negativePage.on("requestfailed", (request) => {
      requestFailure = request.failure()?.errorText ?? "";
    });
    await negativePage.goto(destination, { timeout: 5000, waitUntil: "domcontentloaded" }).then(
      () => assert.fail("External browser navigation succeeded"),
      (error: Error) => {
        containment.push({
          probe: "browser_navigation",
          destination,
          error: scrub(error.message),
          requestFailure,
        });
        assert.match(error.message, externalNavigationFailure);
      },
    );
    assert.match(requestFailure, externalNavigationFailure);
    await negativePage.close();
    const page = await context.newPage();
    await context.addCookies([
      { name: "codexhost_token", value: token, url: origin, httpOnly: true },
    ]);
    const response = await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30000 });
    containment.push({ probe: "loopback_http", status: response?.status() });
    assert.equal(response?.status(), 200);
    const opened = context.waitForEvent("page", { timeout: 5000 });
    await page.evaluate(() => window.open("about:blank", "_blank", "noopener,noreferrer"));
    const popup = await opened;
    let popupError = "";
    await popup.goto(destination, { timeout: 5000, waitUntil: "domcontentloaded" }).then(
      () => assert.fail("External popup navigation succeeded"),
      (error: Error) => {
        popupError = scrub(error.message);
        containment.push({ probe: "popup_navigation", destination, error: popupError });
        check("containment_popup", "global", () =>
          assert.match(error.message, externalNavigationFailure),
        );
      },
    );
    const websocketProbe = await page.evaluate(async () => {
      return new Promise<string>((resolve) => {
        const socket = new WebSocket("ws://192.0.2.1:81/item87-synthetic-probe");
        const timer = setTimeout(() => {
          socket.close();
          resolve("timeout");
        }, 3000);
        socket.onopen = () => {
          clearTimeout(timer);
          socket.close();
          resolve("connected");
        };
        socket.onerror = () => {
          clearTimeout(timer);
          socket.close();
          resolve("error");
        };
      });
    });
    containment.push({
      probe: "browser_websocket",
      destination: "ws://192.0.2.1:81/item87-synthetic-probe",
      result: websocketProbe,
    });
    assert.equal(websocketProbe, "error", "External WebSocket probe must fail");
    containment.push({
      destination,
      nodeProbe,
      childResult,
      websocketProbe,
      browser: requestFailure,
      popup: popupError,
      routing: "No Playwright request routes in probe context",
    });
    assert.ok(child.pid);
    const webNamespace = await readlink(`/proc/${child.pid}/ns/net`);
    containment.push({ probe: "web_namespace", pid: child.pid, namespace: webNamespace });
    assert.equal(webNamespace, networkNamespace);
    type ProcessObservation = {
      pid: number;
      namespace?: string;
      command?: string;
      executable?: string;
      arguments?: string[];
      state: "live" | "exited" | "zombie";
    };
    const processObservations: ProcessObservation[] = [];
    async function inspectTree(pid: number, seen = new Set<number>()): Promise<void> {
      if (seen.has(pid)) return;
      seen.add(pid);
      try {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
        if (state === "Z") {
          processObservations.push({ pid, state: "zombie" });
          return;
        }
        const namespace = await readlink(`/proc/${pid}/ns/net`);
        const command = (await readFile(`/proc/${pid}/comm`, "utf8")).trim();
        const executable = await readlink(`/proc/${pid}/exe`);
        const args = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
        const children = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
        assert.equal(namespace, networkNamespace, `Unexpected namespace for ${pid}`);
        processObservations.push({
          pid,
          state: "live",
          namespace,
          command,
          executable,
          arguments: args.map(scrub),
        });
        for (const value of children.trim().split(/\s+/u).filter(Boolean))
          await inspectTree(Number(value), seen);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        try {
          process.kill(pid, 0);
        } catch (signalError) {
          if ((signalError as NodeJS.ErrnoException).code !== "ESRCH") throw signalError;
          processObservations.push({ pid, state: "exited" });
          return;
        }
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        assert.equal(
          stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0],
          "Z",
          `Live process ${pid} lost namespace evidence`,
        );
        processObservations.push({ pid, state: "zombie" });
      }
    }
    await inspectTree(process.pid);
    containment.push({
      probe: "driver_descendant_namespaces",
      observedAt: new Date().toISOString(),
      processes: [...processObservations],
    });
    assert.ok(await readFile(`/proc/${child.pid}/cmdline`, "utf8"));
    const ready = JSON.parse(await readFile(join(root, "host/shared-host-ready.json"), "utf8")) as {
      pid: number;
      runtime: string;
    };
    assert.ok(Number.isInteger(ready.pid) && ready.pid > 0);
    assert.equal(resolve(ready.runtime), join(distribution, "app/host-runtime.mjs"));
    const hostNamespace = await readlink(`/proc/${ready.pid}/ns/net`);
    containment.push({ probe: "native_host_namespace", pid: ready.pid, namespace: hostNamespace });
    assert.equal(hostNamespace, networkNamespace);
    await inspectTree(ready.pid);
    const liveProcesses = processObservations.filter((entry) => entry.state === "live");
    assert.ok(
      liveProcesses.some(
        (entry) =>
          /\/(chrome|headless_shell|chrome-headless-shell)(?: \(deleted\))?$/u.test(
            entry.executable ?? "",
          ) && !(entry.arguments ?? []).some((argument) => /(?:^|\s)--type=/u.test(argument)),
      ),
      "Live Chromium browser-process namespace evidence missing",
    );
    assert.ok(liveProcesses.every((entry) => entry.namespace === networkNamespace));
    containment.push({
      probe: "host_descendant_namespaces",
      observedAt: new Date().toISOString(),
      processes: [...processObservations],
    });
    const routes = await readFile("/proc/net/route", "utf8");
    const noDefaultRoute = routes
      .trim()
      .split("\n")
      .slice(1)
      .every((line) => line.trim().split(/\s+/u)[1] !== "00000000");
    containment.push({ probe: "ipv4_default_route", absent: noDefaultRoute });
    assert.ok(noDefaultRoute, "Default IPv4 route found");
    containment.push({
      nativeHost: { pid: ready.pid, namespace: networkNamespace },
      defaultIpv4Route: false,
    });
    containment.push({
      processNamespaces: processObservations,
      popup: "target kept open during owned Chromium process-tree inspection",
      scope:
        "Owned live process namespaces verified; confirmed ESRCH exits and zombies recorded separately; all other missing evidence fails",
    });
    check("containment_netns", "global", () => {
      assert.deepEqual(Object.keys(interfaces), ["lo"]);
      assert.ok(liveProcesses.every((entry) => entry.namespace === networkNamespace));
      assert.ok(noDefaultRoute);
    });
    await popup.close();
  } finally {
    await context.close();
  }
}

async function network(context: BrowserContext, origin: string): Promise<void> {
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      await route.continue();
      return;
    }
    if (url.href === synthetic) {
      blocked.push("synthetic Dot navigation intercepted");
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<!doctype html><title>Intercepted synthetic Dot</title><p>Local navigation fixture</p>",
      });
      return;
    }
    blocked.push(`unexpected ${url.protocol}//${url.hostname}`);
    await route.abort();
    failure = true;
  });
  await context.routeWebSocket(/.*/u, (socket) => {
    const url = new URL(socket.url());
    if (url.hostname === "127.0.0.1" && url.port === new URL(origin).port) socket.connectToServer();
    else {
      failure = true;
      blocked.push("unexpected WebSocket blocked");
      socket.close();
    }
  });
  context.on("page", (page) => {
    page.on("response", (response) => {
      if (response.status() >= 400)
        httpErrors.push({ status: response.status(), url: scrub(response.url()) });
    });
    page.on("pageerror", (error) => browserErrors.push(scrub(error.message)));
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors.push(scrub(message.text()));
    });
  });
}

try {
  const revisedProduct = process.env.REVISED_PRODUCT ?? "";
  assert.ok(
    ![
      "91a57e46",
      "91a57e466368b9d6f0938ff6092fde336cfe5790",
      "7b8a96ec",
      "7b8a96ec7af7c4160b3286a4436c1af2f2cda9d6",
    ].includes(revisedProduct),
    "original_product_not_revision",
  );
  assert.equal(
    revisedProduct,
    "62e3ac389ce66e7384964be2c26d2b17454b2a20",
    "unexpected_revised_product",
  );
  let address: string | undefined;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    address = startup.match(/codexhost web: (http:\/\/127\.0\.0\.1:\d+)/u)?.[1];
    if (address) break;
    assert.ok(
      !startupError && child.exitCode === null && child.signalCode === null,
      "Isolated Web startup failed",
    );
    await sleep(100);
  }
  assert.ok(address, "Isolated Web readiness exceeded 30 seconds");
  report.readiness = {
    timeoutMs: 30000,
    observedAt: new Date().toISOString(),
    state: "Web address and populated Dot settings required",
  };
  report.files = await Promise.all(
    [
      ".github/workflows/ci.yml",
      "apps/web-ui/packages/client/ui-codexhost/src/client/DotEntry.module.css",
      "apps/web-ui/packages/client/ui-codexhost/src/client/DotEntry.tsx",
      "apps/web-ui/packages/client/ui-codexhost/src/client/dot-entry.ts",
      "apps/web-ui/packages/client/ui-codexhost/src/client/locales.ts",
      "apps/web-ui/packages/client/ui-codexhost/test/dot-entry.test.ts",
      "docs/product/standalone-web.md",
      "packages/host-runtime/src/delegation-skill.ts",
      "packages/host-runtime/test/delegation-skill.test.ts",
      "packages/host-runtime/test/fixtures/codexhost-delegation-v17.md",
      "packages/web-server/test/distribution/dot-navigation-acceptance.ts",
    ].map(async (file) => ({
      file,
      sha256: createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
    })),
  );
  const origin = new URL(address).origin;
  browser = await chromium.launch({
    env: { ...cleanEnvironment, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH },
  });
  report.browser = browser.version();
  await verifyContainment(browser, origin);
  for (const mobile of [false, true])
    for (const theme of ["light", "dark"] as const)
      for (const locale of ["en", "zh"] as const) {
        const descriptor = devices["iPhone 15 Pro"];
        assert.ok(descriptor, "Pinned mobile descriptor missing");
        const context = await browser.newContext({
          ...(mobile ? descriptor : {}),
          viewport: mobile ? { width: 393, height: 852 } : { width: 1920, height: 1080 },
          deviceScaleFactor: mobile ? 3 : 1,
          locale: locale === "zh" ? "zh-CN" : "en-US",
          colorScheme: theme,
          serviceWorkers: "block",
        });
        await network(context, origin);
        await context.addCookies([
          {
            name: "codexhost_token",
            value: token,
            url: origin,
            httpOnly: true,
            sameSite: "Strict",
          },
        ]);
        try {
          const page = await context.newPage();
          const response = await page.goto(origin, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          });
          assert.equal(response?.status(), 200, "Initial application document must succeed");
          await page.evaluate(
            ({ theme, locale }) => {
              localStorage.setItem(
                "codexhost.web.preferences.v1:ui-theme",
                JSON.stringify({ user: { preference: theme }, revision: 1 }),
              );
              localStorage.setItem(
                "codexhost.web.preferences.v1:locale",
                JSON.stringify({ user: { preference: locale }, revision: 1 }),
              );
            },
            { theme, locale },
          );
          await page.reload({ waitUntil: "domcontentloaded" });
          await settings(page);
          assert.equal(
            await page.locator("html").getAttribute("lang"),
            locale === "zh" ? "zh-CN" : "en",
          );
          assert.equal(
            await page
              .locator("body")
              .evaluate((element) => element.hasAttribute("data-ds-dark-theme")),
            theme === "dark",
          );
          const view = `${mobile ? "mobile" : "desktop"}-${theme}-${locale}`;
          report.mobileDescriptor = {
            name: "iPhone 15 Pro",
            ...descriptor,
            overrideViewport: { width: 393, height: 852 },
            overrideDpr: 3,
          };
          const row = page.locator("[data-dot-settings]");
          const action = page.locator('[data-sidebar-entry="codexhost-dot"]');
          assert.equal(
            await row.locator("[data-dot-open-link], a, button[data-dot-launch]").count(),
            0,
          );
          assert.equal(await action.count(), 0);
          if (mobile) {
            await row.locator("[data-dot-mobile-guidance]").waitFor({ state: "visible" });
            assert.equal(await row.locator("input,button,a").count(), 0);
            await capture(page, `${view}-guidance`, "[data-dot-settings]");
            await page.evaluate(({ key, value }) => localStorage.setItem(key, value), {
              key: storageKey,
              value: synthetic,
            });
            await page.reload({ waitUntil: "domcontentloaded" });
            await settings(page);
            assert.equal(await action.count(), 0);
            assert.equal(await row.locator("input,button,a").count(), 0);
            assert.equal(context.pages().length, 1);
            await row.locator("[data-dot-mobile-guidance]").waitFor({ state: "visible" });
            await page.setViewportSize({ width: 320, height: 852 });
            await row.locator("[data-dot-mobile-guidance]").waitFor({ state: "visible" });
            await capture(page, `${view}-reflow320`, "[data-dot-settings]");
            const mobileGuidance = await row.locator("[data-dot-mobile-guidance]").isVisible();
            const mobileControls = await row.locator("input,button,a").count();
            const mobileLaunches = await action.count();
            check("mobile_guidance_only", view, () => {
              assert.equal(mobileGuidance, true);
              assert.equal(mobileControls, 0);
              assert.equal(mobileLaunches, 0);
              assert.equal(context.pages().length, 1);
            });
            viewResults.push({
              view,
              result:
                "Guidance only; no launch/configuration controls even with saved URL; 320px reflow",
            });
            continue;
          }
          const input = row.locator("input");
          await input.fill(synthetic);
          await input.press("Enter");
          await page.waitForFunction(({ key, value }) => localStorage.getItem(key) === value, {
            key: storageKey,
            value: synthetic,
          });
          const rejected: string[] = [];
          for (const invalid of [
            "https://invalid.example/dots/fixture",
            `${synthetic}?q=fixture`,
            `${synthetic}#fixture`,
            `${synthetic}?`,
            `${synthetic}#`,
          ]) {
            await input.fill(invalid);
            await activate(page, row.locator('button[type="submit"]'));
            await row.getByRole("alert").waitFor();
            assert.equal(
              await page.evaluate((key) => localStorage.getItem(key), storageKey),
              synthetic,
            );
            assert.equal(context.pages().length, 1);
            rejected.push(invalid);
          }
          check("reject_query", view, () =>
            assert.equal(rejected.filter((value) => value.includes("?")).length, 2),
          );
          check("reject_fragment", view, () =>
            assert.equal(rejected.filter((value) => value.includes("#")).length, 2),
          );
          await capture(page, `${view}-invalid`, "[data-dot-settings]");
          await activate(page, row.locator('button[type="button"]'));
          const stale = `${synthetic}?legacy=fixture`;
          await page.evaluate(({ key, value }) => localStorage.setItem(key, value), {
            key: storageKey,
            value: stale,
          });
          await page.reload({ waitUntil: "domcontentloaded" });
          await settings(page);
          const legacyInput = await input.inputValue(),
            legacyActions = await action.count();
          check("invalid_stored_hidden", view, () => {
            assert.equal(legacyInput, "");
            assert.equal(legacyActions, 0);
          });
          const legacyStored = await page.evaluate((key) => localStorage.getItem(key), storageKey);
          check("invalid_stored_not_deleted", view, () => assert.equal(legacyStored, stale));
          await capture(page, `${view}-legacy-hidden`, "[data-dot-settings]");
          await input.fill(synthetic);
          await input.press("Enter");
          await page.waitForFunction(({ key, value }) => localStorage.getItem(key) === value, {
            key: storageKey,
            value: synthetic,
          });
          await action.waitFor({ state: "attached" });
          assert.equal(await action.count(), 1);
          const settingsLaunches = await row
            .locator("[data-dot-open-link],a,button[data-dot-launch]")
            .count();
          const settingsButtons = await row.locator("button").count();
          check("settings_no_second_entry", view, () => {
            assert.equal(settingsLaunches, 0);
            assert.equal(settingsButtons, 2);
          });
          await page.reload({ waitUntil: "domcontentloaded" });
          await settings(page);
          assert.equal(await input.inputValue(), synthetic);
          await input.focus();
          await page.keyboard.press("Tab");
          assert.equal(
            await row
              .locator('button[type="submit"]')
              .evaluate((element) => element === document.activeElement),
            true,
          );
          await capture(page, `${view}-settings`, "[data-dot-settings]");
          await page.setViewportSize({ width: 393, height: 852 });
          await row.locator("[data-dot-mobile-guidance]").waitFor({ state: "visible" });
          assert.equal(await action.count(), 0);
          assert.equal(await row.locator("input,button,a").count(), 0);
          await page.setViewportSize({ width: 1920, height: 1080 });
          await input.waitFor({ state: "visible" });
          assert.equal(await input.inputValue(), synthetic);
          await page.keyboard.press("Escape");
          await page.locator("[data-shortcut-modal=settings]").waitFor({ state: "hidden" });
          await sidebar(page);
          await action.waitFor({ state: "visible" });
          assert.equal(await action.count(), 1);
          const desktopEntries = await action.count();
          check("desktop_one_entry", view, () => assert.equal(desktopEntries, 1));
          await capture(page, `${view}-sidebar`, '[data-sidebar-entry="codexhost-dot"]');
          await openSynthetic(page, action);
          await settings(page);
          const peer = await context.newPage();
          await peer.goto(origin, { waitUntil: "domcontentloaded" });
          await peer.evaluate(({ key, value }) => localStorage.setItem(key, value), {
            key: storageKey,
            value: stale,
          });
          await page.waitForFunction(
            () =>
              (document.querySelector("[data-dot-settings] input") as HTMLInputElement | null)
                ?.value === "",
          );
          assert.equal(await page.evaluate((key) => localStorage.getItem(key), storageKey), stale);
          assert.equal(await action.count(), 0);
          await peer.evaluate((key) => localStorage.removeItem(key), storageKey);
          await page.waitForFunction(
            () =>
              (document.querySelector("[data-dot-settings] input") as HTMLInputElement | null)
                ?.value === "",
          );
          await peer.close();
          await input.fill(synthetic);
          await input.press("Enter");
          await page.waitForFunction(({ key, value }) => localStorage.getItem(key) === value, {
            key: storageKey,
            value: synthetic,
          });
          await activate(page, row.locator('button[type="button"]'));
          assert.equal(await page.evaluate((key) => localStorage.getItem(key), storageKey), null);
          await page.evaluate((key) => {
            const setItem = Storage.prototype.setItem;
            Storage.prototype.setItem = function (name, value) {
              if (name === key) throw new DOMException("Synthetic denied storage", "SecurityError");
              return setItem.call(this, name, value);
            };
          }, storageKey);
          await input.fill(synthetic);
          await activate(page, row.locator('button[type="submit"]'));
          await row.getByRole("alert").waitFor();
          assert.equal(await page.evaluate((key) => localStorage.getItem(key), storageKey), null);
          assert.equal(await action.count(), 0);
          await capture(page, `${view}-storage-denied`, "[data-dot-settings]");
          viewResults.push({
            view,
            result:
              "Single desktop launch; no Settings launch; strict URL validation; legacy preservation/hiding; persistence, keyboard, cross-tab clear, clear and denied storage",
          });
        } finally {
          await context.close();
        }
      }
  assert.ok(blocked.includes("synthetic Dot navigation intercepted"));
  assert.deepEqual(browserErrors, []);
  assert.deepEqual(httpErrors, []);
  assert.ok(captures.length > 0, "acceptance_screenshots_missing");
  assert.ok(
    checks
      .filter((entry) => entry.id !== "host_cleanup")
      .every((entry) => entry.status === "passed"),
    "required_acceptance_checks_incomplete",
  );
  assert.equal(failure, false);
} catch (error) {
  failure = true;
  report.failure = scrub(error instanceof Error ? error.message : "Acceptance failed");
} finally {
  try {
    await browser?.close();
  } catch {
    failure = true;
    report.browserCleanup = "Browser close failed";
  }
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = true;
    }
    await sleep(1500);
    try {
      process.kill(-child.pid, 0);
      process.kill(-child.pid, "SIGKILL");
      failure = true;
      report.cleanup = "owned process group required SIGKILL";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = true;
    }
  }
  try {
    await exec(
      join(distribution, "native/codexhost"),
      [
        "host",
        "stop",
        "--node",
        process.execPath,
        "--host-runtime",
        join(distribution, "app/host-runtime.mjs"),
        "--data",
        join(root, "host"),
      ],
      { cwd: root, env: cleanEnvironment, timeout: 60000, maxBuffer: 65536 },
    );
    report.hostCleanup = "Scoped native Host stop confirmed";
    check("host_cleanup", "global", () =>
      assert.equal(report.hostCleanup, "Scoped native Host stop confirmed"),
    );
  } catch {
    failure = true;
    report.hostCleanup = "Scoped native Host stop failed";
    const cleanup = checks.find((entry) => entry.id === "host_cleanup");
    if (cleanup) cleanup.status = "failed";
  }
  let evidenceBytes = 0;
  for (const name of await readdir(output))
    evidenceBytes += (await readFile(join(output, name))).length;
  if (evidenceBytes > 95 * 1024 ** 2) {
    failure = true;
    report.evidenceLimit = "Evidence exceeds 95 MiB pre-report budget";
  }
  if (!checks.every((entry) => entry.status === "passed")) failure = true;
  report.checkStatusMeaning =
    "passed: named assertions completed; failed: named assertion failed; not_run: full named assertions not completed because an earlier operation failed";
  report.status = failure ? "failed" : "passed";
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  const figures = captures
    .flatMap((capture) =>
      (capture.images as string[]).map(
        (image) =>
          `<figure><img src="${escape(image)}"><figcaption>${escape(image)}</figcaption></figure>`,
      ),
    )
    .join("\n");
  await writeFile(
    join(output, "report.html"),
    `<!doctype html><meta charset="utf-8"><title>Dot navigation acceptance</title><style>body{font-family:system-ui}img{max-width:100%}pre{white-space:pre-wrap}</style><h1>Dot navigation acceptance</h1><pre>${escape(JSON.stringify(report, null, 2))}</pre>${figures}`,
  );
  const hashes: string[] = [];
  let bytes = 0;
  for (const name of await readdir(output)) {
    const data = await readFile(join(output, name));
    bytes += data.length;
    hashes.push(`${createHash("sha256").update(data).digest("hex")}  ${name}`);
  }
  await writeFile(join(output, "SHA256SUMS"), hashes.join("\n") + "\n");
  if (bytes > 100 * 1024 ** 2) {
    failure = true;
    throw new Error("Evidence exceeds 100 MiB upload cap");
  }
}
process.exitCode = failure ? 1 : 0;

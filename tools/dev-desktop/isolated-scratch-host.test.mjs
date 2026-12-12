import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  asarDigestFromInfo,
  assertIsolatedPaths,
  ensureConsoleAssets,
  findIsolatedHost,
  parseArguments,
  parseHostServeLine,
} from "./isolated-scratch-host.mjs";
import {
  PRODUCTION_HOST_DATA,
  PRODUCTION_LAUNCHER,
  PRODUCTION_RUNTIME_DESCRIPTOR,
} from "./scratch-host-chain.mjs";

const temporary = [];
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codexhost-scratch-")));
  temporary.push(root);
  return root;
}
function file(name, content = "fixture") {
  mkdirSync(path.dirname(name), { recursive: true });
  writeFileSync(name, content);
  return name;
}
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("isolated scratch Host", () => {
  it("defaults to a read-only plan and rejects ambiguous actions", () => {
    expect(parseArguments([])).toMatchObject({ mode: "print", data: "/tmp/codexhost-try" });
    expect(parseArguments(["--attach", "--data", "/tmp/another-host"])).toMatchObject({
      mode: "attach",
      data: path.resolve("/tmp/another-host"),
    });
    expect(() => parseArguments(["--attach", "--stop"])).toThrow("choose one");
    expect(() => parseArguments(["--data"])).toThrow("requires a path");
  });

  it("uses ElectronAsarIntegrity with a sha256 prefix", () => {
    expect(
      asarDigestFromInfo({
        ElectronAsarIntegrity: {
          "Resources/app.asar": {
            algorithm: "SHA256",
            hash: "F50357BEC2AA563F5A510AE7D1A343CA245040AAE074FA79C8A22B6D39C7DF0A",
          },
        },
      }),
    ).toBe("sha256:f50357bec2aa563f5a510ae7d1a343ca245040aae074fa79c8a22b6d39c7df0a");
    expect(() => asarDigestFromInfo({})).toThrow("ElectronAsarIntegrity");
  });

  it.each([
    [{ data: PRODUCTION_HOST_DATA }, "production Host data"],
    [{ data: path.join(PRODUCTION_HOST_DATA, "scratch") }, "production Host data"],
    [{ launcher: PRODUCTION_LAUNCHER }, "production launcher"],
    [{ runtimeDescriptor: PRODUCTION_RUNTIME_DESCRIPTOR }, "production runtime descriptor"],
    [{ bundle: "/Applications/ChatGPT.app" }, "production Desktop bundle"],
  ])("refuses production identity %j", (overrides, reason) => {
    expect(() => assertIsolatedPaths({ data: "/tmp/codexhost-try", ...overrides })).toThrow(reason);
  });

  it.skipIf(process.platform === "win32")(
    "refuses aliases into production data or bundle paths",
    () => {
      const root = fixture();
      const dataAlias = path.join(root, "data");
      // A lexical production path is sufficient even when it has not been created.
      if (existsSync(PRODUCTION_HOST_DATA)) {
        symlinkSync(PRODUCTION_HOST_DATA, dataAlias);
        expect(() => assertIsolatedPaths({ data: path.join(dataAlias, "nested") })).toThrow(
          "production Host data",
        );
      }
      if (existsSync("/Applications/ChatGPT.app")) {
        const bundleAlias = path.join(root, "ChatGPT.app");
        symlinkSync("/Applications/ChatGPT.app", bundleAlias);
        expect(() => assertIsolatedPaths({ data: root, bundle: bundleAlias })).toThrow(
          "production Desktop bundle",
        );
      }
    },
  );

  it.each([
    [
      "55 /tmp/build/native/codexhost host serve --node /node --data /tmp/host --ready-file /ready",
      "/tmp/host",
    ],
    ["55 /tmp/build/native/codexhost host serve --data=/tmp/host --node /node", "/tmp/host"],
    [
      "55 /tmp/build/native/codexhost host serve --data '/tmp/isolated host' --node /node",
      "/tmp/isolated host",
    ],
    [
      "55 /tmp/build/native/codexhost host serve --data /tmp/isolated host --node /node",
      "/tmp/isolated host",
    ],
  ])("parses --data from a native host serve line", (line, data) => {
    expect(parseHostServeLine(line)).toMatchObject({
      pid: 55,
      launcher: "/tmp/build/native/codexhost",
      data,
    });
  });

  it("ignores stock, non-serve and missing-data commands", () => {
    expect(parseHostServeLine("55 /node host-runtime.mjs --data /tmp/host")).toBeUndefined();
    expect(parseHostServeLine("55 codexhost host stop --data /tmp/host")).toBeUndefined();
    expect(parseHostServeLine("55 codexhost host serve --node /node")).toBeUndefined();
  });

  it("selects the live Host build rather than a newer inactive build", () => {
    const data = fixture();
    const build = path.join(data, "host-builds", "a".repeat(64));
    const launcher = file(path.join(build, "native/codexhost"));
    const hostRuntime = file(path.join(build, "app/host-runtime.mjs"));
    const inactive = path.join(data, "host-builds", "b".repeat(64));
    file(path.join(inactive, "native/codexhost"));
    file(path.join(inactive, "app/host-runtime.mjs"));
    const lines = [
      `77 ${launcher} host serve --node /node --host-runtime ${hostRuntime} --data ${data} --plugins /plugins`,
    ];
    expect(findIsolatedHost(data, lines, () => launcher)).toEqual({
      build,
      launcher,
      hostRuntime,
      launcherPid: 77,
    });
    const home = path.join(data, "native-home");
    expect(() => findIsolatedHost(data, lines, () => launcher, home)).toThrow("found 0");
    expect(
      findIsolatedHost(data, [`${lines[0]} --codex-home ${home}`], () => launcher, home),
    ).toMatchObject({ launcherPid: 77 });
    expect(() =>
      findIsolatedHost(data, [`${lines[0]} --codex-home /other/home`], () => launcher, home),
    ).toThrow("found 0");
    expect(() => findIsolatedHost(data, lines, () => "/other/launcher")).toThrow("found 0");
    expect(() => findIsolatedHost(data, [], () => launcher)).toThrow("found 0");
    expect(() =>
      findIsolatedHost(
        data,
        [`77 ${PRODUCTION_LAUNCHER} host serve --data ${data}`],
        () => PRODUCTION_LAUNCHER,
      ),
    ).toThrow("production launcher");
    expect(() =>
      findIsolatedHost(data, [...lines, lines[0].replace(/^77/u, "88")], () => launcher),
    ).toThrow("found 2");
  });

  it("copies missing console assets beside the retained Host runtime without mutating a print plan", () => {
    const root = fixture();
    const runtime = file(path.join(root, "host/app/host-runtime.mjs"));
    const source = path.join(root, "package/app");
    file(path.join(source, "console-server.mjs"), "server");
    file(path.join(source, "console-web.js"), "web");
    expect(ensureConsoleAssets(runtime, source, { print: true })).toHaveLength(2);
    expect(existsSync(path.join(path.dirname(runtime), "console-server.mjs"))).toBe(false);
    ensureConsoleAssets(runtime, source);
    expect(readFileSync(path.join(path.dirname(runtime), "console-server.mjs"), "utf8")).toBe(
      "server",
    );
    expect(readFileSync(path.join(path.dirname(runtime), "console-web.js"), "utf8")).toBe("web");
    file(path.join(source, "console-server.mjs"), "replacement");
    expect(ensureConsoleAssets(runtime, source)).toEqual([]);
    expect(readFileSync(path.join(path.dirname(runtime), "console-server.mjs"), "utf8")).toBe(
      "server",
    );
  });

  it("requires the console server but allows a payload without the optional web asset", () => {
    const root = fixture();
    const runtime = file(path.join(root, "host/app/host-runtime.mjs"));
    const source = path.join(root, "package/app");
    expect(() => ensureConsoleAssets(runtime, source)).toThrow("missing console-server.mjs");
    file(path.join(source, "console-server.mjs"));
    expect(ensureConsoleAssets(runtime, source)).toHaveLength(1);
  });
});

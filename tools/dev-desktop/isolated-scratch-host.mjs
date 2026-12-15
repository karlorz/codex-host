#!/usr/bin/env node
/** Attach a checkout Controller to a scratch Desktop and an already-running isolated Host. */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DISCOVERY_APPS,
  isScratchMainCommand,
  launchScratch,
  layoutForBundle,
  packagedCodexCliFromBundle,
  productionDesktopPids,
  resolveBundle,
  sanitizedScratchLaunchEnvironment,
} from "./scratch-candidate.mjs";
import {
  isolatedScratchHostChainEnvironment,
  processExecutablePath,
  PRODUCTION_HOST_DATA,
  PRODUCTION_LAUNCHER,
  PRODUCTION_RUNTIME_DESCRIPTOR,
} from "./scratch-host-chain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_BUNDLE = path.join(
  os.homedir(),
  "Desktop/code/codex-host/.codexhost/update-impact/26.1106.51428/bundle/ChatGPT.app",
);
const USAGE =
  "usage: npm run scratch:host -- [--print|--attach|--stop] [--data dir] [--bundle ChatGPT.app] [--codex-home dir]";

function canonical(value) {
  const resolved = path.resolve(value);
  if (existsSync(resolved)) return realpathSync(resolved);
  const parent = path.dirname(resolved);
  return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
}

function within(value, directory) {
  const relative = path.relative(canonical(directory), canonical(value));
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export function assertIsolatedPaths({ data, bundle, launcher, runtimeDescriptor }) {
  if (within(data, PRODUCTION_HOST_DATA))
    throw new Error("refusing production Host data directory");
  if (
    runtimeDescriptor &&
    canonical(runtimeDescriptor) === canonical(PRODUCTION_RUNTIME_DESCRIPTOR)
  ) {
    throw new Error("refusing production runtime descriptor");
  }
  if (launcher && within(launcher, "/Applications/codexhost.app")) {
    throw new Error(`refusing production launcher: ${PRODUCTION_LAUNCHER}`);
  }
  if (bundle && DISCOVERY_APPS.some((app) => canonical(bundle) === canonical(app))) {
    throw new Error("refusing production Desktop bundle");
  }
}

export function parseArguments(args) {
  const options = {
    mode: "print",
    data: "/tmp/codexhost-try",
    bundle: existsSync(DEFAULT_BUNDLE) ? DEFAULT_BUNDLE : undefined,
  };
  let mode;
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (["--print", "--attach", "--stop"].includes(arg)) {
      if (mode) throw new Error("choose one of --print, --attach, or --stop");
      mode = arg.slice(2);
      options.mode = mode;
    } else if (arg === "--data" || arg === "--bundle" || arg === "--codex-home") {
      if (seen.has(arg)) throw new Error(`${arg} may only be provided once`);
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a path`);
      seen.add(arg);
      options[arg.slice(2)] = path.resolve(value);
    } else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

function processList() {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) throw new Error("cannot inspect processes");
  return result.stdout.split("\n").filter(Boolean);
}

function commandForPid(pid) {
  const line = processList().find((entry) => Number(entry.trim().split(/\s/u)[0]) === pid);
  return line?.trim().replace(/^\d+\s+/u, "");
}

function optionValue(command, name) {
  const match = command.match(
    new RegExp(`(?:^|\\s)--${name}(?:=|\\s+)(.*?)(?=\\s+--[a-z-]+(?:=|\\s|$)|$)`, "u"),
  );
  const value = match?.[1]?.trim();
  return value?.replace(/^(["'])(.*)\1$/u, "$2");
}

export function parseHostServeLine(line) {
  const match = line.trim().match(/^(\d+)\s+(.+?)\s+host\s+serve(?:\s|$)(.*)$/u);
  if (!match) return undefined;
  const data = optionValue(match[3], "data");
  if (!data || !path.isAbsolute(data)) return undefined;
  return {
    pid: Number(match[1]),
    launcher: match[2].replace(/^(["'])(.*)\1$/u, "$2"),
    data,
    hostRuntime: optionValue(match[3], "host-runtime"),
    codexHome: optionValue(match[3], "codex-home"),
  };
}

export function findIsolatedHost(data, lines, executableFor = processExecutablePath, codexHome) {
  assertIsolatedPaths({ data });
  const builds = path.join(data, "host-builds");
  const candidates = existsSync(builds)
    ? readdirSync(builds)
        .filter((name) => /^[a-f0-9]{64}$/u.test(name))
        .map((name) => ({
          build: path.join(builds, name),
          launcher: path.join(builds, name, "native/codexhost"),
          hostRuntime: path.join(builds, name, "app/host-runtime.mjs"),
        }))
        .filter((build) => existsSync(build.launcher) && existsSync(build.hostRuntime))
    : [];
  const matches = [];
  for (const line of lines) {
    const host = parseHostServeLine(line);
    if (!host || canonical(host.data) !== canonical(data)) continue;
    if (codexHome && (!host.codexHome || canonical(host.codexHome) !== codexHome)) continue;
    assertIsolatedPaths({ data, launcher: host.launcher });
    const build = candidates.find(
      (candidate) =>
        canonical(candidate.launcher) === canonical(host.launcher) &&
        host.hostRuntime &&
        canonical(candidate.hostRuntime) === canonical(host.hostRuntime),
    );
    if (!build || !within(build.build, builds)) continue;
    if (canonical(executableFor(host.pid)) !== canonical(build.launcher)) continue;
    matches.push({
      ...build,
      launcher: canonical(build.launcher),
      hostRuntime: canonical(build.hostRuntime),
      launcherPid: host.pid,
    });
  }
  if (matches.length !== 1)
    throw new Error(
      `expected one live isolated host serve with a Host build, found ${matches.length}`,
    );
  return matches[0];
}

export function consoleAssetSource(root = ROOT) {
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  return path.join(
    root,
    "build/npm",
    version,
    `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch}`,
    "package/app",
  );
}

export function ensureConsoleAssets(hostRuntime, source, { print = false } = {}) {
  const copies = [];
  for (const name of ["console-server.mjs", "console-web.js"]) {
    const destination = path.join(path.dirname(hostRuntime), name);
    if (existsSync(destination)) continue;
    const from = path.join(source, name);
    if (!existsSync(from)) {
      if (name === "console-server.mjs")
        throw new Error(
          `missing console-server.mjs; prepare this checkout's npm payload first (npm run release:npm): ${from}`,
        );
      continue;
    }
    copies.push({ from, to: destination });
    if (!print) copyFileSync(from, destination);
  }
  return copies;
}

export function asarDigestFromInfo(info) {
  const entry = info?.ElectronAsarIntegrity?.["Resources/app.asar"];
  const algorithm = typeof entry?.algorithm === "string" ? entry.algorithm : "";
  const hash = typeof entry?.hash === "string" ? entry.hash : "";
  if (
    algorithm === "SHA256" &&
    hash.length === 64 &&
    [...hash].every((byte) => /[0-9a-fA-F]/u.test(byte))
  ) {
    return `sha256:${hash.toLowerCase()}`;
  }
  throw new Error("scratch Desktop ElectronAsarIntegrity is missing");
}

export function desktopIdentity(bundle) {
  const result = spawnSync(
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", path.join(bundle, "Contents/Info.plist")],
    { encoding: "utf8", timeout: 5000 },
  );
  if (result.status !== 0) throw new Error("cannot read scratch Desktop Info.plist");
  const info = JSON.parse(result.stdout);
  if (!info.CFBundleShortVersionString || !info.CFBundleVersion)
    throw new Error("scratch Desktop identity is incomplete");
  return {
    CODEXHOST_DESKTOP_VERSION: String(info.CFBundleShortVersionString),
    CODEXHOST_DESKTOP_BUILD: String(info.CFBundleVersion),
    CODEXHOST_DESKTOP_ASAR_DIGEST: asarDigestFromInfo(info),
    CODEXHOST_DESKTOP_APP_PATH: bundle,
  };
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function verifyProduction(before) {
  const after = productionDesktopPids(processList);
  if (before.some((pid) => !after.includes(pid)))
    throw new Error("aborting: production ChatGPT PIDs disappeared");
}

async function stopPidFile(file, owns) {
  if (!existsSync(file)) return;
  const value = readFileSync(file, "utf8").trim();
  if (!/^[1-9]\d*$/u.test(value)) throw new Error(`invalid PID file: ${file}`);
  const pid = Number(value);
  const command = commandForPid(pid);
  if (command) {
    if (!owns(command)) throw new Error(`refusing to stop unowned PID ${pid} from ${file}`);
    process.kill(pid, "SIGTERM");
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const current = commandForPid(pid);
      if (!current || !owns(current)) break;
      if (attempt === 79) throw new Error(`scratch PID ${pid} did not stop after SIGTERM`);
      await sleep(100);
    }
  }
  unlinkSync(file);
}

async function stopScratch(options, bundle) {
  const before = productionDesktopPids(processList);
  const layout = layoutForBundle(bundle.app);
  await stopPidFile(layout.pidFile, (command) =>
    isScratchMainCommand(command, layout.executable, layout.userData),
  );
  verifyProduction(before);
  await stopPidFile(path.join(options.data, "scratch-controller.pid"), (command) => {
    const hostData = optionValue(command, "host-data");
    return (
      command.includes(`${path.join(ROOT, "packages/desktop-control/dist/release-main.js")} `) &&
      hostData &&
      canonical(hostData) === canonical(options.data)
    );
  });
  verifyProduction(before);
}

async function startController(plan, nonce, port, cdpPort, identity) {
  const log = path.join(plan.data, "scratch-controller.log");
  const fd = openSync(log, "w", 0o600);
  let child;
  try {
    child = spawn(
      plan.node,
      [
        plan.controller,
        "--attachment-port",
        String(port),
        "--attachment-nonce",
        nonce,
        "--host-data",
        plan.data,
        "--renderer-cdp-endpoint",
        `http://127.0.0.1:${cdpPort}`,
        "--renderer",
        plan.renderer,
      ],
      {
        cwd: ROOT,
        detached: true,
        stdio: ["ignore", fd, fd],
        env: {
          ...sanitizedScratchLaunchEnvironment(),
          ...identity,
          CODEXHOST_DATA_DIR: plan.data,
          CODEXHOST_RUNTIME_DESCRIPTOR_PATH: plan.runtimeDescriptor,
        },
      },
    );
  } finally {
    closeSync(fd);
  }
  let failure;
  child.once("error", (error) => {
    failure = error;
  });
  try {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`scratch Controller exited; see ${log}`);
      const ready = readFileSync(log, "utf8")
        .split("\n")
        .some((line) => {
          try {
            const status = JSON.parse(line);
            return (
              status.schemaVersion === 2 &&
              status.state === "compatible" &&
              status.issues?.length === 0
            );
          } catch {
            return false;
          }
        });
      if (ready) {
        writeFileSync(path.join(plan.data, "scratch-controller.pid"), `${child.pid}\n`, {
          mode: 0o600,
        });
        child.unref();
        return child;
      }
      await sleep(100);
    }
    throw new Error(`scratch Controller readiness timed out; see ${log}`);
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArguments(args);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  options.data = canonical(options.data);
  const runtimeDescriptor = path.join(options.data, "scratch-desktop-runtime-v1.json");
  assertIsolatedPaths({ ...options, runtimeDescriptor });
  const bundle = resolveBundle(options.bundle ? canonical(options.bundle) : undefined);
  const codexHome = options["codex-home"] && canonical(options["codex-home"]);
  if (
    codexHome &&
    (codexHome === options.data ||
      !within(codexHome, options.data) ||
      !existsSync(codexHome) ||
      !statSync(codexHome).isDirectory())
  ) {
    throw new Error("scratch Codex home must be a directory inside the isolated Host data");
  }
  if (options.mode === "stop") {
    await stopScratch(options, bundle);
    console.log(
      "Stopped scratch Desktop and isolated Controller; the isolated Web Host stays running.",
    );
    return;
  }
  let host;
  try {
    host = findIsolatedHost(options.data, processList(), processExecutablePath, codexHome);
  } catch (error) {
    const quoted = `'${options.data.replaceAll("'", "'\\''")}'`;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${detail}\nStart this checkout's isolated Web Host first:\nCODEXHOST_DATA_DIR=${quoted} npm start web -- --port 4401 --ch-data ${quoted}`,
      { cause: error },
    );
  }
  const plan = {
    ...host,
    data: options.data,
    bundle: bundle.app,
    runtimeDescriptor,
    hostChainFile: path.join(options.data, "host-chain.json"),
    controller: path.join(ROOT, "packages/desktop-control/dist/release-main.js"),
    renderer: path.join(ROOT, "packages/renderer-extension/dist/production.js"),
    shim: path.join(ROOT, "target/debug/codexhost-shim"),
    node: realpathSync(process.execPath),
    stockCodex: packagedCodexCliFromBundle(bundle.app),
  };
  for (const key of ["controller", "renderer", "shim"])
    if (!existsSync(plan[key]) || !statSync(plan[key]).isFile())
      throw new Error(`missing checkout artifact: ${plan[key]}; build this checkout first`);
  const copies = ensureConsoleAssets(plan.hostRuntime, consoleAssetSource(), {
    print: options.mode === "print",
  });
  const identity = desktopIdentity(bundle.app);
  if (options.mode === "print") {
    console.log(
      JSON.stringify(
        {
          ...plan,
          consoleCopies: copies,
          desktopIdentity: identity,
          productionPids: productionDesktopPids(processList),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (process.platform !== "darwin") throw new Error("scratch Host attach is macOS-only");
  const before = productionDesktopPids(processList);
  await stopScratch(options, bundle);
  verifyProduction(before);
  mkdirSync(plan.data, { recursive: true });
  const port = await freePort();
  const cdpPort = await freePort();
  const nonce = randomBytes(16).toString("hex");
  const controller = await startController(plan, nonce, port, cdpPort, identity);
  try {
    verifyProduction(before);
    writeFileSync(
      runtimeDescriptor,
      JSON.stringify({
        schema_version: 1,
        launcher_pid: host.launcherPid,
        control_port: port,
        nonce,
      }),
      { mode: 0o600 },
    );
    const chain = {
      shim: plan.shim,
      launcher: host.launcher,
      launcherPid: host.launcherPid,
      hostRuntime: host.hostRuntime,
      node: plan.node,
      stockCodex: plan.stockCodex,
      dataDirectory: plan.data,
      runtimeDescriptor,
      controlPort: port,
      controlNonce: nonce,
    };
    isolatedScratchHostChainEnvironment(chain);
    writeFileSync(plan.hostChainFile, JSON.stringify(chain, null, 2), { mode: 0o600 });
    const result = await launchScratch({
      bundle: bundle.app,
      hostChain: chain,
      cdpPort,
      codexHome,
    });
    verifyProduction(before);
    console.log(
      JSON.stringify(
        {
          scratchPid: result.scratchPid,
          controllerPid: controller.pid,
          data: plan.data,
          hostChainFile: plan.hostChainFile,
          productionPids: result.productionPidsAfter,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    controller.kill("SIGTERM");
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

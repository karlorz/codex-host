import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { openConnector } from "./connector.mjs";
import { configuration } from "./test-helpers.mjs";
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));

test("CLI disabled by default; explicit isolated CLI starts, authenticates and stops cleanly", async (t) => {
  assert.match(execFileSync(process.execPath, [cli], { encoding: "utf8" }), /disabled/u);
  const directory = await mkdtemp(join(tmpdir(), "dot-cli-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = configuration();
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  const child = spawn(
    process.execPath,
    [cli, "--enable-local", "--config", configFile, "--data-dir", join(directory, "data")],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  const line = await Promise.race([
    once(child.stdout, "data").then(([b]) => b.toString()),
    once(child, "exit").then(() => {
      throw new Error("CLI exited before ready");
    }),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("CLI startup timeout")), 5000);
      timer.unref();
    }),
  ]);
  const descriptor = JSON.parse(line);
  assert.match(descriptor.url, /^http:\/\/127\.0\.0\.1:/u);
  assert.equal(descriptor.directConversationConnected, false);
  const r = await fetch(`${descriptor.url}/local/status`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.ownerToken}`,
    },
    body: "{}",
  });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).exactRoom, "unverified");
  assert.equal((await stat(join(directory, "data"))).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, "data", "connector.sqlite"))).mode & 0o777, 0o600);
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
  await chmod(configFile, 0o644);
  const denied = spawn(process.execPath, [
    cli,
    "--enable-local",
    "--config",
    configFile,
    "--data-dir",
    join(directory, "data"),
  ]);
  let stderr = "";
  denied.stderr.on("data", (b) => {
    stderr += b;
  });
  assert.equal((await once(denied, "exit"))[0], 1);
  assert.ok(!stderr.includes(config.ownerToken));
});

test("process interruption after persisted delivery intent reopens unknown and never resends", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dot-crash-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = configuration();
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  const moduleUrl = new URL("./connector.mjs", import.meta.url).href;
  const code = `import {readFileSync} from 'node:fs';
    import {openConnector} from ${JSON.stringify(moduleUrl)};
    const config=JSON.parse(readFileSync(process.argv[1],'utf8'));
    const connector=openConnector({config,directory:process.argv[2],transport:async(s,e)=>{
      if(e.type==='verification')return {status:200,body:JSON.stringify({challenge:e.challenge})};
      process.exit(0);
    }});
    const status=connector.status(config.ownerToken);
    const sub=await connector.mcp(config.pluginToken,'events/subscribe',{name:'codexhost.dot.requested',
      arguments:{bindingId:status.bindingId},delivery:{mode:'webhook',url:'https://receiver.test',secret:'whsec_'+Buffer.alloc(32,1).toString('base64')}});
    connector.create(config.ownerToken,{requestId:'interrupted',bindingId:status.bindingId,generation:status.generation,
      subscriptionId:sub.id,text:'! Fixture interrupted request',expiresAt:config.expiresAt-1});
    await connector.dispatch(config.ownerToken,{requestId:'interrupted'});`;
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    code,
    configFile,
    join(directory, "data"),
  ]);
  const reopened = openConnector({
    config,
    directory: join(directory, "data"),
    transport: () => {
      assert.fail("recovery must not resend");
    },
  });
  t.after(() => reopened.close());
  const record = await reopened.dispatch(config.ownerToken, { requestId: "interrupted" });
  assert.equal(record.state, "delivery_unknown");
  assert.match(record.eventId, /^evt_/u);
});

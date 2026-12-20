import { runFixture } from "./entry-points.mjs";
import { runDurableFixture } from "./durable-fixture.mjs";

const args = process.argv.slice(2);
const durable =
  args[0] === "--offline-fixture" &&
  args[1] === "--synthetic-store" &&
  typeof args[2] === "string" &&
  (args.length === 3 || (args.length === 4 && args[3] === "--create-store"));
if (args.length === 1 && args[0] === "--help") {
  console.log(
    "Offline prototype only. node packages/dot-mailbox-prototype/cli.mjs --offline-fixture [--synthetic-store /absolute/private/temp/directory [--create-store]] < synthetic-actions.json",
  );
} else if (!durable && (args.length !== 1 || args[0] !== "--offline-fixture")) {
  console.error(JSON.stringify({ error: "OFFLINE_ONLY" }));
  process.exitCode = 1;
} else {
  try {
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 64 * 1024) throw new Error("Fixture exceeds 64 KiB");
    }
    const document = JSON.parse(input);
    const result = durable
      ? await runDurableFixture(document, {
          directory: args[2],
          create: args[3] === "--create-store",
        })
      : await runFixture(document);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify({ error: error.code ?? "INVALID_FIXTURE" }));
    process.exitCode = 1;
  }
}

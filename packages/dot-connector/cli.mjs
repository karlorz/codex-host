import { parseArgs } from "node:util";
import { openConnector } from "./connector.mjs";
import { listenLocal } from "./server.mjs";
import { readConfig } from "./store.mjs";

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      "enable-local": { type: "boolean" },
      config: { type: "string" },
      "data-dir": { type: "string" },
      port: { type: "string", default: "0" },
    },
  });
  if (values.help || !values["enable-local"]) {
    console.log(
      "Dot connector disabled. Local development only; same-Dot connection unverified.\n" +
        "Usage: node packages/dot-connector/cli.mjs --enable-local --config /private/config.json --data-dir /private/isolated-dir [--port 0]",
    );
    return;
  }
  let connector;
  try {
    connector = openConnector({ config: readConfig(values.config), directory: values["data-dir"] });
    const server = await listenLocal(connector, { enabled: true, port: Number(values.port) });
    console.log(
      JSON.stringify({
        url: server.url,
        mode: "local-development",
        directConversationConnected: false,
      }),
    );
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await server.close();
      connector.close();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch {
    connector?.close();
    console.error(
      "Dot connector refused startup. Check the explicit local options, private config/storage and exclusive ownership.",
    );
    process.exitCode = 1;
  }
}
await main();

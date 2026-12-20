import { openDurableFixture } from "./durable-fixture.mjs";
import { openReceiptStore } from "./receipt-store.mjs";
import { createMailbox } from "./mailbox.mjs";

const [mode, directory] = process.argv.slice(2);
const ref = { requestId: "synthetic-request", bindingId: "synthetic-binding" };
if (mode === "create" || mode === "unknown") {
  const f = openDurableFixture({
    directory,
    create: true,
    delivery: mode === "unknown" ? "unknown" : "accepted",
  });
  f.mailbox.create(f.contexts.requester, f.request());
  if (mode === "unknown") await f.mailbox.dispatch(f.contexts.requester, ref);
  process.kill(process.pid, "SIGKILL");
} else if (mode === "intent") {
  const store = openReceiptStore({ directory });
  const mailbox = createMailbox({
    mode: "offline_mock",
    store,
    clock: () => 1_000_000,
    transport: {
      kind: "mock",
      deliver() {
        process.kill(process.pid, "SIGKILL");
      },
    },
  });
  mailbox.dispatch({ principal: "synthetic-requester", role: "requester" }, ref);
} else {
  throw new Error("Unknown synthetic restart worker mode");
}

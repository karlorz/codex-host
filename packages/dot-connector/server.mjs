import { createServer } from "node:http";
import { requireValue } from "./primitives.mjs";

export async function listenLocal(
  connector,
  { enabled = false, host = "127.0.0.1", port = 0 } = {},
) {
  requireValue(enabled === true, "Connector is disabled by default");
  requireValue(host === "127.0.0.1", "Only 127.0.0.1 is permitted");
  requireValue(Number.isInteger(port) && port >= 0 && port <= 65535, "Invalid port");
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 },
    async (req, res) => {
      function send(status, value) {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(value === undefined ? undefined : JSON.stringify(value));
      }
      // No browser access/CORS. Reject rebinding and unsolicited browser requests.
      if (req.headers.host !== `127.0.0.1:${server.address().port}` || req.headers.origin) {
        send(403, { error: "Origin or Host denied" });
        return;
      }
      const auth = req.headers.authorization?.match(/^Bearer ([^\s]+)$/u)?.[1];
      const role = connector.authenticate(auth);
      if (!role) {
        send(401, { error: "Unauthorized" });
        return;
      }
      const mcp = req.url === "/mcp";
      if ((mcp && role !== "plugin") || (!mcp && role !== "owner")) {
        send(403, { error: "Role denied" });
        return;
      }
      if (req.method !== "POST") {
        send(405, { error: "POST required" });
        return;
      }
      if (!/^application\/json(?:;|$)/iu.test(req.headers["content-type"] ?? "")) {
        send(415, { error: "JSON required" });
        return;
      }
      let id = null;
      try {
        const input = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("Request timeout"));
            req.destroy();
          }, 5000);
          const chunks = [];
          let bytes = 0;
          const finish = (fn, value) => {
            clearTimeout(timer);
            fn(value);
          };
          req.on("error", (e) => finish(reject, e));
          req.on("data", (chunk) => {
            bytes += chunk.length;
            if (bytes > 16384) {
              finish(reject, new Error("Request too large"));
              req.destroy();
            } else chunks.push(chunk);
          });
          req.on("end", () => {
            try {
              finish(resolve, JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              finish(reject, new Error("Invalid JSON"));
            }
          });
        });
        requireValue(input && typeof input === "object" && !Array.isArray(input));
        if (mcp) {
          requireValue(input.jsonrpc === "2.0" && typeof input.method === "string");
          if (input.id === undefined) {
            requireValue(input.method === "notifications/initialized");
            await connector.mcp(auth, input.method, input.params);
            send(202);
            return;
          }
          requireValue(
            typeof input.id === "string" ||
              (typeof input.id === "number" && Number.isFinite(input.id)),
          );
          id = input.id;
          send(200, {
            jsonrpc: "2.0",
            id,
            result: await connector.mcp(auth, input.method, input.params),
          });
        } else {
          const operation = {
            "/local/status": connector.status,
            "/local/create": connector.create,
            "/local/inspect": connector.inspect,
            "/local/dispatch": connector.dispatch,
            "/local/revoke": (token) => connector.revoke(token),
          }[req.url];
          if (!operation) {
            send(404, { error: "Unknown local route" });
            return;
          }
          send(200, await operation(auth, input));
        }
      } catch (error) {
        // Never include callback URL, credentials, exception details or request/reply bodies.
        const message =
          error.message === "Callback verification failed" ? error.message : "Operation refused";
        send(
          mcp ? 200 : 400,
          mcp
            ? {
                jsonrpc: "2.0",
                id,
                error: {
                  code: message === "Callback verification failed" ? -32015 : -32602,
                  message,
                  ...(message === "Callback verification failed"
                    ? { data: { reason: "challenge_failed" } }
                    : {}),
                },
              }
            : { error: message },
        );
      }
    },
  );
  server.on("clientError", (_error, socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    server.close();
    throw error;
  }
  const timer = setInterval(() => {
    try {
      connector.sweep();
    } catch {
      server.closeAllConnections();
      server.close();
      clearInterval(timer);
    }
  }, 1000);
  timer.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      clearInterval(timer);
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

# Local Dot connector preparation

Standalone, disabled-by-default Phase 1 source. **It is not connected to ChatGPT or an existing Dot.**
The existing `dot-mailbox-prototype` remains a synthetic domain fixture. This package adds a real
loopback HTTP MCP entry point, separate local-owner routes, HTTPS webhook transport and private
single-writer SQLite persistence. It imports no Host, WebCodex or Muse runtime and is not included
in app startup, packaging or the installed CLI.

Run `npm run test:dot-connector` from the repository root. Tests create temporary credentials,
isolated stores and local fake TLS receivers, then close/remove them. They need Node's supported
`node:sqlite` runtime and `openssl` for a temporary test certificate. Windows tests explicitly skip:
this preparation requires POSIX ownership/modes and has only been qualified on macOS.

`node packages/dot-connector/cli.mjs` prints disabled status and exits. See
[`docs/architecture/dot-local-connector.md`](../../docs/architecture/dot-local-connector.md)
for the explicit development entry point, wire contract and remaining live gates.

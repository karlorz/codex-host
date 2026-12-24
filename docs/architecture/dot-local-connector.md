# Dot local connector (Phase 1)

This is standalone development source, off by default. It does not establish a live Dot connection,
platform identity, workspace entitlement, existing-room association or visible conversation continuity.
There are no visual changes, no changes to generic `thread_send`, no Host startup registration and
no dependency on WebCodex or the Muse relay. Navigation and the older offline mailbox retain their
separate meanings. CLI `codexhost dot status` continues to report disconnected.

## Local entry point

From the source checkout, `node packages/dot-connector/cli.mjs` exits without listening. Explicit
development startup requires:

```sh
node packages/dot-connector/cli.mjs --enable-local \
  --config /absolute/private/local-config.json \
  --data-dir /absolute/private/isolated-data --port 0
```

Configuration is an owner-owned regular file, mode 0600, with this shape (placeholders are not credentials):

```json
{
  "ownerToken": "<separate random local owner credential, at least 32 characters>",
  "pluginToken": "<separate random local plugin credential, at least 32 characters>",
  "scope": {
    "account": "fixture-account",
    "workspace": "fixture-workspace",
    "dot": "fixture-dot",
    "room": "fixture-room",
    "consentId": "fixture-consent"
  },
  "expiresAt": 0
}
```

Set `expiresAt` to a Unix timestamp in milliseconds, within one hour. Labels are local owner-provided
claims, not authenticated ChatGPT identities. Use fresh fixture credentials, never an operational
bootstrap token. The data directory must be owner-owned mode 0700. The store file is mode 0600.
No configuration, credentials or persistent development instance is created by installation.
Windows storage is refused rather than treating POSIX mode bits as an ACL guarantee.

Startup prints only the loopback URL and development/disconnected labels. Tokens are read from the
file, never command-line arguments, and failures print a generic refusal. Bind is always exactly
127.0.0.1; port 0 chooses a free port. SIGINT/SIGTERM close the listener and database. No browser
origins or CORS are allowed; Host must match the literal loopback endpoint. HTTP POST JSON only,
16 KiB body limit, 5-second body deadline. This is server-to-server local testing, not a browser API.

## Credentials and operations

All calls require `Authorization: Bearer <local credential>`. Credentials and principal roles come
from the server's selected private config, not method arguments or ChatGPT metadata. Credentials,
scope or grant deadline changes cannot silently reopen a prior store. A new owner-approved local
store is needed. Local tokens are not OAuth, OIDC, end-user identity or entitlement adapters.

The plugin credential may POST JSON-RPC 2.0 to `/mcp`:

- `initialize`, `notifications/initialized`, `ping`: stateless Streamable HTTP JSON responses.
  Versions 2025-03-26, 2025-06-18 and 2025-11-25 are accepted. Unsupported versions fail closed.
  No SSE GET stream or MCP 2.0 discovery is implemented.
- `events/list`: advertises `codexhost.dot.requested`, filtered by the configured `bindingId`.
- `events/subscribe`: `{name, arguments:{bindingId}, delivery:{mode:"webhook",url,secret}, cursor:null}`.
  The server derives the subscription ID from the principal/config, canonical callback URL, event
  name and binding. It verifies a fresh signed challenge and constant-time checks the echoed value.
  Identical refreshes reuse a verification for at most 60 seconds. A changed destination or signing
  key is refused; key rotation requires a separately approved new local binding. Grant expiry is
  fixed, never extended by subscription refresh. `refreshBefore` is that deadline.
- `events/unsubscribe`: `{id}`. Idempotently revokes the whole trial binding and purges its content
  and callback secret. It cannot reactivate or silently retarget a binding.
- `tools/list`, `tools/call`: one `dot_reply` tool, accepting
  `{requestId,eventId,bindingId,generation,subscriptionId,replyId,text}`. Every field must match the
  active server-owned scope/request; identical reply replay is acknowledged, conflicting replay
  denied. Its acknowledgement contains only metadata.

The separate owner credential may POST to:

| Route | Body/result |
| --- | --- |
| `/local/status` | `{}` → binding ID, generation, subscription ID, deadline; always disconnected/exact-room unverified |
| `/local/create` | `{requestId,bindingId,generation,subscriptionId,text,expiresAt}` → persisted pending request |
| `/local/inspect` | `{requestId}` → current receipt and live content, terminal receipts omit text |
| `/local/dispatch` | `{requestId}` → at most one attempt for that persisted request |
| `/local/revoke` | `{}` → revoke binding, cancel unsent/in-flight work where possible, purge content |

IDs are bounded, text is at most 4 KiB and a trial retains at most 100 requests. Creation requires a
verified active subscription. When writing to Dot, Karl normally uses `! text` to continue the current
main agent; the connector preserves supplied text exactly and does not add commands automatically.

## Delivery, persistence and cleanup

Callbacks require HTTPS. Each connection resolves IPv4 afresh, rejects any non-public answer, then
pins a validated address while retaining the original URL hostname for TLS certificate validation
and Host. IPv6 is conservatively unsupported. Verification and delivery reject redirects, use a
5-second overall deadline, 16 KiB response limit and Standard Webhooks HMAC-SHA256 headers. The exact
serialized bytes are signed once and sent unchanged. Signing follows the official MCP Events
Standard Webhooks format; tests independently verify received bytes and signatures. No live endpoint
was exercised. Injectable network dependencies exist only in the programmatic test harness; the
executable exposes no DNS/private-address/TLS bypass flag.

The event envelope is `{eventId,name,timestamp,data,cursor:null}`. Data contains request/binding/
generation/subscription IDs, request text and expiry. HTTP 2xx records `accepted`, not room visibility.
An authenticated matching reply records `replied` independently and wins over a late acknowledgement.
Timeout/error leaves `delivery_unknown`. Non-2xx is conservatively unknown, without automatic retry.
Calling dispatch again reuses the receipt/event ID and does not send again.

SQLite commits `delivery_unknown` before network I/O, with synchronous FULL and an exclusive database
lock. A second writer is refused. Process interruption releases that lock; reopen retains the same
binding, generation and request/event identity without resend. Unreadable SQLite/JSON, incompatible
top-level metadata, changed scope and clock rollback fail closed. Reopening checks the schema version,
configuration identity, binding ID and request-array shape; this is not an untrusted snapshot-import
interface. Process-restart tests do not prove storage-device power-loss behavior.

Each request expires no later than the one-hour binding. Expiry and revocation purge stored text and
callback secret and deny new plugin work; callback cancellation cannot retract bytes already sent.
While running, a one-second sweep also applies retention to idle stores. On a stopped instance,
cleanup occurs at next open. Content-free IDs/digests remain for duplicate refusal for seven days
past expiry, then are removed at the next sweep. An expired store cannot reactivate. `secure_delete`
and rollback-journal deletion reduce residual SQLite content; APFS snapshots, filesystem recovery,
external backups and the operator-created credential config are outside this deletion guarantee.
Storage is access-controlled plaintext, not an encrypted vault. No backups or logs of bodies/secrets
are created by this connector.

## Verification and next gate

`npm run test:dot-connector` exercises the real HTTP/CLI entry points and MCP SDK client, signed fake
TLS delivery, authentication/scope denial, callback failures, one-attempt semantics, persistence,
revocation and expiry. It is included in the repository's TypeScript CI command, without requiring
the local app build. Tests use only fixture identities and local fake receivers. No visual changes.

Live setup still needs supported identity/entitlement adapters, a private registration and approved
HTTPS endpoint, owner-confirmed existing Dot room, one attended marker/reply, refresh continuity and
revocation proof. Phase 1 supplies no production OAuth integration, room attestation, official chat
history import, voice/attachments or Desktop/Web panel.

References: [MCP Events](https://developers.openai.com/plugins/build/mcp-events),
[offline prototype](dot-mailbox-prototype.md). The canonical feasibility and approval record lives in
SkillWiki `projects/codex/work/2026-12-12-codexhost-same-dot-continuity/`.

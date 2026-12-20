# Offline MCP Events + scoped reply mailbox prototype

This unregistered source prototype exercises one request/receipt contract with an optional bounded persistent synthetic store through CLI and headless Web adapters. All identities, records and transport outcomes are synthetic. Every fixture reports `directConversationConnected: false`. Existing navigation remains a separate feature.

## Transport decision

Direct binding to an existing ChatGPT Dot conversation is **blocked**. [Sign in with ChatGPT scopes](https://developers.openai.com/siwc/quickstart#understand-scopes) exclude conversation access; [openai/codex#54864](https://github.com/openai/codex/issues/54864) remains the exact upstream request. [dot-tui's security disclosure](https://github.com/cfngc4594/dot-tui/blob/main/SECURITY.md#security-and-limitations) identifies a non-public protocol and login reuse outside a scoped Dot grant. That route is excluded.

[Official MCP Events](https://developers.openai.com/plugins/build/mcp-events#how-it-works) supports subscription notifications. The local event shape borrows its event ID, name, ISO timestamp, data and cursor fields. Mock acceptance establishes only `event_accepted`. A separately supplied, correlated plugin reply establishes `reply_received`. This code makes no claim of MCP wire compatibility, subscription authorization, visible room delivery or conversation access.

## Entry points

From the repository root:

```sh
node packages/dot-mailbox-prototype/cli.mjs --help
node packages/dot-mailbox-prototype/cli.mjs --offline-fixture < packages/dot-mailbox-prototype/synthetic-actions.json
node --test packages/dot-mailbox-prototype/*.test.mjs
```

`cli.mjs` accepts a single bounded JSON document on standard input. Without store selection, synthetic state exists for that invocation. Add `--synthetic-store /absolute/private/temp/directory --create-store` to initialize a new explicitly selected store, then omit `--create-store` on later invocations. The directory must already exist under the operating system temporary directory, be owned by the current user and have mode 0700. Damaged or incompatible snapshots fail closed. Creation refuses a directory containing other files. Persistent fixtures use fixed synthetic identities and a ten-minute authorization window beginning at synthetic time 1,000,000 ms. The source skill at `skill/SKILL.md` calls this exact CLI; installation is a separate gate.

`createEntryPoints(mailbox)` in `entry-points.mjs` exposes `cli(context, operation, input)` and `web(context, {method, path, body})`. Web accepts POST `/prototype/dot-mailbox/{create,inspect,dispatch,wait}` and returns `{status, body}`. It is an executable function adapter with shared state, without a listening HTTP server or product route. The fixture CLI exercises it using `surface: "web"`. There are no visual changes.

## Shared contract

The domain service accepts trusted internal contexts. The persistent fixture exposes it through `createAuthorizationBoundary`: a trusted adapter resolves an opaque handle from a server-owned synthetic allowlist. Each operation checks principal, allowed operation, grant lifetime and exact account/workspace/Dot/thread/subscription scope. Caller-supplied role/principal fields and forged handles cannot widen rights. Roles are `owner`, `requester` and `plugin`; authentication and entitlement lookup remain unverified.

- Owner grants `{id, requester, plugin, account, workspace, dot, thread, subscription, expiresAt}` once. The granting owner can revoke it. Bindings expire within ten minutes and cannot be replaced.
- Requester `create` takes `{requestId, bindingId, binding, message, expiresAt}`. `binding` contains the exact five account/workspace/Dot/thread/subscription fields. Request expiry is bounded by the grant. Text is limited to 4 KiB UTF-8.
- Requester `inspect`, `dispatch` and `wait` take `{requestId, bindingId}`. `wait` is an immediate state inspection. Dispatch makes at most one mock transport attempt per request, retaining the same event ID across duplicate calls and ambiguous outcomes.
- Plugin `reply` takes `{requestId, bindingId, binding, eventId, replyId, text}`. The plugin principal, all five binding fields and event ID must match the grant and request. While the grant and request remain live, an identical replay returns the same metadata-only acknowledgment; changed replay fails. Plugin acknowledgments omit request and reply content.
- Receipts expose request/binding/event/reply IDs, state, pending, creation and expiry times, and live request/reply text. `expired` and `revoked` receipts expose metadata only. Purging occurs on revoke or access after expiry. SHA-256 fingerprints retain request-id conflict detection after text purging.

States are `pending`, `dispatching`, `event_accepted`, `delivery_unknown`, `reply_received`, `expired` and `revoked`. Only explicit `{accepted: true}` from the mock establishes acceptance. Exceptions, rejected promises and other results produce `delivery_unknown`. Reconcile using the same request identity. A correlated mock reply may arrive during dispatch or resolve an unknown outcome; its receipt remains `reply_received` even if the mock acknowledgment later fails. This records the supplied reply independently of transport acceptance. Expiry/revocation override late transport completion.

Request IDs are unique per requester. Bindings supply the reply routing scope. At most 100 requests and 100 grants are retained by default, controlled by the same `maxRequests` limit; persistent terminal records remain duplicate-prevention tombstones across process restart. A bounded versioned snapshot retains grants, requests, event identities and fingerprints; snapshots exclude process-local promises. File content is flushed before atomic replacement. A single exclusive owner holds the store; live or ambiguous ownership is refused. Reclaim requires a verified absent process and an inode-pinned claim. Interrupted dispatch intent recovers as `delivery_unknown` under its original event identity and cannot resend. Expiry purges content at reopen or access, and persisted time rejects clock reversal. The optional in-memory fixture retains state only for its invocation. An unresolved mock promise leaves dispatch pending; inspection remains synchronous, and there is no automatic retry, cancellation, long-polling or durable timeout scheduler.

## Synthetic action document

`synthetic-actions.json` runs CLI create, Web dispatch, plugin reply and CLI wait. Fixed event IDs are deterministic only inside this synthetic clock. Documents require `mode: "offline_mock"`, at most 100 actions and at most 64 KiB at the CLI. Optional `now` sets a non-negative, Date-representable synthetic clock; regressing clocks are refused; `delivery: "unknown"` simulates a recorded event whose acknowledgment is lost. Supported surfaces are `cli`, `web`, `plugin`, `owner` (revoke only) and `clock` (non-negative millisecond advance). Contexts and destination are fixed by the fixture runner. The event contains request/binding metadata only; the synthetic plugin answer is supplied by the fixture.

## Gate before any live implementation

A real integration requires supported exact-room subscription evidence, owner consent, workspace entitlement, server-derived identity, scoped plugin authorization, signature validation, public callback/DNS protections, independently verified power-loss durability, production request/event/reply deduplication, bounded polling/deadlines and retention, credential handling, and independently verified visible destination. A metadata-only event also needs an authorized request-retrieval design before a real plugin can obtain the request text. The synthetic persistent store and authorization fixtures provide process-restart evidence only. Real transport, authentication, entitlement and visible destination remain unverified; power-loss durability is outside acceptance. Live account access, sends, registration, installation, CI, publication and rollout require their own approval.

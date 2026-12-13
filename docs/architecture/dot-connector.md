# Isolated Dot event connector

`@codexhost/enrolled-mcp-relay` exports `startDotConnector(options)` for an explicitly enabled, loopback-only transport trial. The existing relay CLI and Host startup do not enable it. Its routes are separate from the enrolled relay's Host Thread tools. Every receipt reports `directConversationConnected: false`.

## Authentication and placement

The caller supplies separate `authenticateMcp` and `authenticateOwner` adapters. Each must validate request credentials, resource/scopes, account entitlement and server-owned identity, returning a principal and intended session correlation value. Model arguments and room URLs cannot supply authenticated identity. This library does not implement a new OAuth issuer, discover a Dot account or infer an existing cloud-room identity. A supported adapter and exact-room pairing evidence are prerequisites for registration.

MCP tool calls and event subscription requests may include an object at `params._meta`. The trial ignores its contents, including ChatGPT session and subject hints; it cannot establish pairing or redirect a reply. Tool arguments and local owner requests still reject unexpected fields.

The server listens on `127.0.0.1` only, defaults to an ephemeral port, rejects browser Origin requests and exposes no CORS permissions. Authenticated tools and Events methods share its `/mcp` endpoint. `/local/dot/*` requires the independently authenticated owner adapter. Existing `thread_send`, arbitrary Host operations and generic Desktop controls are absent. An approved HTTPS gateway must expose only `/mcp` for a later cloud trial; local owner routes remain private. No deployment or plugin registration occurs on import.

## Protocol and owner operations

MCP discovery advertises one `codexhost.dot.requested` event and three tools:

| Tool | Purpose |
| --- | --- |
| `dot_pair` | Redeem the intended principal/session's one-use owner challenge. |
| `dot_read_request` | Retrieve request text for an exact authorized binding/request/event. |
| `dot_reply` | Store one authenticated correlated reply; identical repeats are idempotent. |

Events discovery/subscription/unsubscription use the webhook protocol. This bounded trial pins the callback and active signing secret: changing either requires fresh pairing. Same-secret refresh reuses successful verification until subscription expiry. Secret overlap rotation and a product authentication adapter remain prerequisites for a broader deployment. The connector signs outbound verification and events using the callback secret supplied during subscription. It requires the echoed fresh challenge before activating a subscription. HTTPS delivery resolves and validates addresses, preserves TLS hostname verification, refuses redirects, and limits time and payload size. Secrets stay in the private state store and are omitted from receipts and errors.

Owner POST routes are `/local/dot/pair`, `/create`, `/inspect`, `/send` and `/revoke`. Pair takes an empty object. Revoke takes `bindingId`. Create takes `bindingId`, `requestId` and `text`; inspect/send take binding and request IDs. Owner and MCP adapters must resolve the same intended association through independently validated credentials. A product UI or CLI authentication adapter requires its own implementation and review.

### Opt-in authorization hooks

`createDotConnectorAuth(policy, authorities)` supplies the two connector hooks; it does not register, expose, or enable an endpoint. Pin the actual issuer, one resource audience, trusted subject and complete whole-connector scope set from the deployment policy. No wildcards or broader grants are admitted.

- **MCP:** accepts one bearer credential. Its injected verifier must establish an active access token using pinned signature verification or authenticated introspection, as appropriate. Decoding a token, accepting an ID token or trusting request metadata is insufficient. The gate checks the verified issuer, complete audience/scope sets, subject, validity window and credential-bound session, then requires affirmative current entitlement to that exact grant.
- **Owner:** the separate verifier must authenticate the local owner independently and confirm entitlement. Neither loopback, an MCP credential alone nor a header hint establishes local-owner authority. Errors and unknowns are denials.

Both hooks return only principal and session. They establish neither a particular Dot conversation nor cloud registration, consent or visible delivery. Real authority adapters and attended destination evidence are still required; no authentication provider ships with this helper.

## CLI receipt inspection (offline)

`codexhost dot status` reports no live route. To inspect a previously obtained owner response from `/local/dot/inspect`, use identifiers retained independently from that response:

```sh
codexhost dot inspect-receipt "$binding_id" "$request_id" "$event_id" < owner-receipt.json
```

This reads one bounded JSON receipt from stdin. It rejects mismatched identifiers, reports the recorded webhook outcome separately from the presence of reply text, and prints no identifiers, message bodies or credentials. A matching file can be forged: `source: "unverified_stdin"` and `directConversationConnected: false` do not change even if a reply is present. Exit zero means the inspection succeeded, not that the CLI is connected. An expired or revoked receipt never reports reply text as present; that does not establish whether a reply once existed. The command neither reads the live state store nor contacts a service. It cannot pair, send a message, authenticate a room, or prove that anything was visible there.

### Disabled owner-send seam

The shipped launcher still has **no live send client**. `dot status` and `dot inspect-receipt` remain offline. Without a host-injected owner client, `dot send <stable-request-key>` refuses before reading stdin. An embedded, admitted caller can provide only that opaque key and up to 4 KiB of literal UTF-8 message text on stdin. No destination, endpoint, credential, consent or proof can be supplied through flags, input JSON, receipts or environment.

The source-only `createDotOwnerSendClient` takes an independently reviewed target, the existing owner service’s open store, an authoritative grant ledger, and a sender. It constructs none of these. The ledger must authenticate the current local owner and bind each preauthorized request key permanently to **one** tenant, subject/session, Dot/room, binding, subscription and generation. The ledger’s protected payload matcher checks the exact owner-approved text for the key; the CLI cannot supply the matcher or a substitute digest. It must serialize consent/revocation with each admitted operation and never reissue the key to another generation. The service compares every field to its own pinned target and requires current entitlement, exact-room attestation and single-event consent for the exact submitted text both before reserving the request and immediately before attempting delivery. If this trusted ledger and immutable request-key mapping cannot be provided, leave the client absent. A loopback port, asserted room, OAuth token alone, or CLI input is not a substitute.

One stable key and identical text reuse the store’s receipt; different text conflicts. The intent is persisted before any outbound call. A timeout or interrupted attempt remains unknown and is not retried. Caller output contains only callback status and unverified room visibility, never message text, credentials or routing identifiers. No live provider, registration, CLI installation, destination proof or attended exchange is supplied by this seam.

## Persistence and delivery

Private state retains pairing, binding, subscription, request intent and reply correlation across process restarts. A single owner holds the store; corrupt snapshots and concurrent ownership fail closed. Delivery intent is persisted before the outbound application request. Each request has one delivery attempt. Lost acknowledgement or interrupted delivery becomes unknown and never causes automatic resend. A callback acknowledgement and an authenticated reply are independent facts.

Binding/session drift, expiry and revocation deny operations and remove live text and secrets. Terminal metadata preserves duplicate/conflict detection within the bounded retention window. Cleanup occurs on access and reopen; this library runs no background retention scheduler. Filesystem persistence is covered by process-restart tests; power-loss durability and backup deletion require separate acceptance.

## Acceptance boundary

Focused tests use temporary stores and synthetic authentication/network boundaries. They establish local protocol, state and denial behavior. Cloud entitlement, supported exact-room identity, visible event delivery, reply-session continuity and revocation of remote in-flight work remain unverified. A future attended test needs approval of endpoint/registration, exact account/Dot/existing room, control traffic and one benign application message.

Shared standalone Desktop/Web presentation follows a successful transport/destination proof. A Host extension can present state through a narrow authenticated service; installing an extension grants no Dot access. Full official history, voice, attachments, account registration and release are separate capabilities.

### Admission for one attended exchange

The next implementation prerequisite is a supported source for the adapter's authenticated owner and intended binding, not a menu item or a room ID supplied by the model.

1. **Authorization.** Identify the actual workspace registration, events and reply tool available to this role. Validate the resource token's issuer, audience, expiry and scopes for each request. Separately authenticate the local owner and check entitlement; token validity alone establishes neither a selected Dot nor its room.
2. **Destination.** With separate consent, start the subscription from the owner's already-open target Dot conversation. Bind the authenticated association to that subscription, its verified callback and a short-lived, one-use owner challenge. No documented mapping here turns a room URL or `_meta["openai/session"]` into authority. Stop if the original room cannot be distinguished from another room for the same account.
3. **One message and one reply.** Only after admission, send one benign unique marker. Record webhook acknowledgement, owner-observed appearance in that original conversation, and an authenticated `dot_reply` for the same binding, request and event as three separate facts. An event-triggered task is not proof of a normal user-authored chat turn; a timeout is not permission to resend.
4. **Unsubscribe.** Use the original event, arguments and callback URL, without the delivery secret. The first matching authenticated request clears the live binding before returning `{}`; subsequent sends are refused. With a dedicated caller-supplied `unsubscribeReplayKey`, only the same authenticated principal, session and exact subscription can receive `{}` again. This needs no new delivery or callback verification. The terminal record stores one HMAC and its non-renewable deadline, at most five minutes and never beyond subscription or binding expiry. It stores no callback URL, key, secret or message. Owner revocation and expiry do not create proofs.

The prototype does not generate, load or persist a replay key. An external owner must supply the same dedicated secret key (at least 32 bytes) after a restart; with no key, a different key, or an old record without proof, repeats are refused and delivery stays stopped. The prototype does not try previous keys. No production key integration or live restart acceptance is established. Revocation does not retract in-flight or previously delivered events.

Protocol reference: [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events). Authentication reference: [plugin authentication](https://developers.openai.com/plugins/build/auth).

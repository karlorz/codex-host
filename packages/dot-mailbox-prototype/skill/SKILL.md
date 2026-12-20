---
name: dot-mailbox-offline-prototype
description: Exercise the synthetic Dot notification and scoped reply-mailbox contract through its offline CLI. Use for mock request/receipt verification only.
---

# Offline mailbox fixtures

From the repository root, read the version-matched command help:

```sh
node packages/dot-mailbox-prototype/cli.mjs --help
```

Prepare a synthetic action document using the schema and example in `../README.md`, then call the CLI:

```sh
node packages/dot-mailbox-prototype/cli.mjs --offline-fixture < /tmp/dot-mailbox-actions.json
```

Report `directConversationConnected`, request/event/reply correlation and the exact receipt state. Treat `event_accepted` as mock notification acceptance. A correlated `reply_received` is mailbox evidence. For `delivery_unknown`, inspect or wait on the same request identity; repeated dispatch must retain its original event without another transport call.

For restart fixtures, follow the README's synthetic-store setup and invoke the same CLI with its documented store-selection flags. Keep the original request/event identities and preserve refused storage for review.

The Web adapter consumes the same authorized service contract. Follow the README's authentication and persistence limitations. Process-restart fixtures establish offline receipt evidence. Power-loss durability, existing ChatGPT conversation access, plugin registration and live delivery retain separate gates.

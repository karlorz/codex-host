---
name: codexhost-isolated-testing
description: 用当前工作树的代码快速启动一个独立数据目录的 Web 或 Desktop，实际试用功能，不影响用户正在用的 Host 和数据。用于“实测这个功能”“启动测试环境试一下”；不用于单元测试或 Desktop 更新兼容审计。
---

# 快速实测

目标：用最快的方式把当前代码跑起来，实际试用功能。单测已经能证明的，不再实测。

Use a separate data directory (for example `/tmp/codexhost-try`) for Host state, session mappings and plugins. Desktop tests also require a scratch app bundle, isolated Electron user data, Controller and runtime descriptor. Run from the checkout containing the change. Follow [isolated dev testing](../../../docs/operations/isolated-dev-test.md).

## Web（首选，不影响用户的服务）

```bash
CODEXHOST_DATA_DIR=/tmp/codexhost-try npm start web -- --port 4401 --ch-data /tmp/codexhost-try
```

端口要避开用户正在用的 Web（默认 4400）。启动后打开终端输出的地址试用功能。

## Desktop (scratch instance only)

Keep production Desktop and codexhost running. Start the isolated Web Host above, then inspect and attach the scratch Desktop:

```bash
npm run scratch:host -- --print
npm run scratch:host -- --attach
```

Use the scratch window and distinct test conversations. Pass the same explicit `--data` and `--bundle` overrides throughout if needed. Stop only the owned scratch Desktop and Controller with `npm run scratch:host -- --stop`; leave production running. A stock `scratch:candidate` without the Host chain does not test codexhost changes.

## Production rollout

Production receives a tagged GitHub Release through the operator's Console in-app update. Agents may prepare builds for review, but must not install over production bundles, copy development assets into them, initiate their update, stop them or restart them. Publishing follows the release skill and requires its release approval; a test request does not authorize publication. See [fork updates](../../../docs/operations/fork-versioning.md#npm-and-in-app-updates).

## 规则

- Do not run Desktop `npm start`, `npm run install:local`, `npm stop` or `--restart-host` against production. Do not use `~/.codexhost`, the production runtime descriptor or the production launcher for tests.
- Codex 账号、各 Harness 的原生配置和登录状态与用户共用：只发少量、简短、标明测试的消息。
- 用完停掉自己启动的 Web（Ctrl+C）和测试 Host，再删除数据目录：
  `target/debug/codexhost host stop --node <node> --host-runtime <工作树绝对路径>/packages/host-runtime/dist/main.js --data /tmp/codexhost-try`
- 汇报：试了什么、结果如何、哪些没试到。

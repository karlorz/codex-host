# Isolated dev test

Keep production `/Applications/ChatGPT.app` and codexhost running, and leave their installed bundles unchanged. Run these commands from the checkout containing the patch.

Routine tests leave the installed app and services running. For a user-authorized local update, follow the local-first workflow: focused checks, a normal merge into local main, then build and install with a verified rollback backup. Local use does not wait for a PR, hosted CI or GitHub Release. Publication is a separate user-requested step; published updates use the tagged GitHub Release and operator-initiated Console upgrade. Follow [fork release and update policy](fork-versioning.md#npm-and-in-app-updates) and the [Console update procedure](codexhost-console.md#更新).

Development and test instances use separate Host data, Mapping Store, plugins, Controller, runtime descriptor and Electron user data. By default the scratch flow shares the normal native Codex home, including its authentication, configuration, sessions and writer locks. For native-home isolation, start the Web Host with `--ch-codex-home <dir>` and attach with `--codex-home <dir>`, using the same directory inside the isolated Host data. Use distinct test conversations and do not copy credentials or delete native session state.

1. Start an isolated Web Host in a separate terminal and leave it running:

   ```bash
   CODEXHOST_DATA_DIR=/tmp/codexhost-try npm start web -- --port 4401 --ch-data /tmp/codexhost-try
   ```

2. Attach this checkout's Controller, Renderer and Shim to the scratch Desktop:

   ```bash
   npm run scratch:host -- --attach
   ```

   The default bundle is `/Users/karlchow/Desktop/code/codex-host/.codexhost/update-impact/26.1106.51428/bundle/ChatGPT.app` when present. Use `--bundle /absolute/path/to/.codexhost/update-impact/<version>/bundle/ChatGPT.app` for another scratch candidate and `--data /tmp/another-isolated-host` for another isolated Host. `--print` shows the plan without copying assets or launching processes.

   The command requires a live isolated `host serve` and its retained `host-builds/<hash>` payload. New Web builds include the console assets before Host startup so the Host can serve Desktop Voice settings on first attach. For an older Web build, attach can copy missing console assets from this checkout's `build/npm/<version>/<platform>/package/app/`; restart only that isolated Host and reattach to pick up the files and refresh the runtime descriptor. Attach passes the scratch Desktop version, build and ASAR digest for voice qualification, and writes the isolated runtime descriptor and `host-chain.json` inside the data directory. If console assets are unavailable, prepare them with `npm run release:npm`. The Controller detaches after publishing readiness, records `scratch-controller.pid`, and logs to `scratch-controller.log` in that directory. Only the scratch Desktop is relaunched; production PIDs are checked throughout.

3. Use the **new ChatGPT window**. Select Reload Voice if needed. To retest duplicate user bubbles, open a **Grok or Claude External Thread in the scratch window** and speak one line. A scratch window launched with `scratch:candidate` without a Host chain runs stock Codex and does not exercise the patch.

4. Stop the scratch Desktop and its isolated Controller:

   ```bash
   npm run scratch:host -- --stop
   ```

   Pass the same `--data` and `--bundle` overrides if used during attachment. The command checks each recorded PID's ownership before stopping it. The isolated Web Host stays running; end that terminal's Web process when finished.

Do not run `npm start` without `web`, `npm run install:local`, or `npm stop` for this flow. Do not quit production ChatGPT, use `~/.codexhost` as test data, or use the production runtime descriptor or launcher. Never stop ChatGPT by application or process name.

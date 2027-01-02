import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluate,
  livePinIssue,
  loadPinsFromRepo,
  loadMonitoringBaselines,
  monitoringBaselines,
  parseAppcast,
  readPins,
  recoveredPinIssues,
  trackerMarker,
} from "./run.mjs";
import { describe, it } from "node:test";

const files = {
  clientOwned: `
export const CLIENT_OWNED_VOICE_VERSION = "26.1016.51333";
export const CLIENT_OWNED_VOICE_INITIAL_ASSET = "app-initial-f3e281fb9a71.js";
export const CLIENT_OWNED_VOICE_SHARED_ASSET = "app-shared-60f4bb85435f.js";
`,
  nativeChat: `
const NATIVE_CHAT_VOICE_VERSION = "26.1013.40934";
const NATIVE_CHAT_INITIAL_ASSET = "app-initial-90eb42395b7d.js";
const START_ASSET = "start-voice-954090654801.js";
`,
  voiceStart: `export const VOICE_START_OVERLAY_ASSET = "avatar-overlay-native-page-48cbc35fadc8.js";`,
};

describe("compat-daily pins", () => {
  it("identifies resolved pin issues without declaring live acceptance", () => {
    const pins = { ...readPins(files), chatVersion: "26.1016.61520" };
    const report = evaluate(pins, { version: "26.1016.61520", build: "21421" });
    const issues = [
      {
        number: 4,
        title: "compat-daily/chat-voice: pin 26.1013.40934 behind desktop 26.1016.61520",
      },
      {
        number: 5,
        title: "compat-daily/work-voice: pin 26.1016.51333 behind desktop 26.1016.61520",
      },
      { number: 6, title: "Chat voice fails to connect" },
      { number: 7, title: "compat-daily/chat-voice: pin old behind desktop new", pull_request: {} },
    ];
    assert.deepEqual(recoveredPinIssues(report, issues), [
      { number: 4, surface: "chat-voice", version: "26.1016.61520" },
    ]);
    assert.deepEqual(
      recoveredPinIssues(
        { ...report, latest: { version: "26.1016.62342", build: "21477" } },
        issues,
      ),
      [{ number: 4, surface: "chat-voice", version: "26.1016.61520" }],
    );
  });

  it("matches legacy trackers and ignores pull requests and unrelated bugs", () => {
    const pins = readPins(files);
    const latest = { version: "26.1016.62342", build: "21477" };
    const finding = evaluate(pins, latest).findings[0];
    const legacy = {
      number: 84,
      title: `compat-daily/work-voice: pin ${pins.workVersion} behind desktop 26.1016.61520`,
      labels: ["compat-broken", "bug", "triage"],
    };
    assert.deepEqual(livePinIssue(finding, [legacy], latest), {
      number: 84,
      title: legacy.title,
      labels: ["triage"],
      kind: "refresh",
      previous: [],
    });
    assert.equal(livePinIssue(finding, [{ ...legacy, pull_request: {} }], latest), undefined);
    assert.equal(livePinIssue(finding, [{ ...legacy, labels: ["bug"] }], latest), undefined);
    assert.equal(
      livePinIssue(finding, [{ number: 4, title: "Work voice fails", labels: ["bug"] }], latest),
      undefined,
    );
    const migrated = {
      number: 84,
      title: finding.title,
      body: trackerMarker(finding, latest),
      labels: ["qualification-needed", "triage"],
    };
    assert.equal(livePinIssue(finding, [migrated], latest).kind, "unchanged");
    assert.equal(livePinIssue(finding, [migrated], { ...latest, build: "21478" }).kind, "refresh");
  });

  it("reads Renderer voice pins from source", () => {
    assert.deepEqual(readPins(files), {
      workVersion: "26.1016.51333",
      workInitial: "app-initial-f3e281fb9a71.js",
      workShared: "app-shared-60f4bb85435f.js",
      overlayAsset: "avatar-overlay-native-page-48cbc35fadc8.js",
      chatVersion: "26.1013.40934",
      chatInitial: "app-initial-90eb42395b7d.js",
      chatStart: "start-voice-954090654801.js",
    });
  });

  it("parses the first Sparkle item", () => {
    const xml = `<?xml version="1.0"?>
<rss><channel>
<item>
  <sparkle:version>21421</sparkle:version>
  <sparkle:shortVersionString>26.1016.61520</sparkle:shortVersionString>
</item>
<item>
  <sparkle:shortVersionString>26.1016.51333</sparkle:shortVersionString>
</item>
</channel></rss>`;
    assert.deepEqual(parseAppcast(xml), { version: "26.1016.61520", build: "21421" });
  });

  it("reports Chat and Work when Sparkle is ahead of both pins", () => {
    const report = evaluate(readPins(files), { version: "26.1016.61520", build: "21421" });
    assert.equal(report.status, "QUALIFICATION_NEEDED");
    assert.equal(report.findings.length, 2);
    assert.equal(report.findings[0]?.classification, "qualification-needed");
    assert.equal(report.findings[0]?.surface, "work-voice");
    assert.equal(report.findings[1]?.surface, "chat-voice");
    assert.match(report.findings[1]?.title ?? "", /chat-voice/);
    assert.equal(report.feed.url, "https://persistent.oaistatic.com/codex-app-prod/appcast.xml");
    assert.equal(report.feed.installationAvailability, "not-checked");
    for (const finding of report.findings) {
      assert.match(finding.detail, /public macOS release feed/u);
      assert.match(finding.detail, /per-installation updater/u);
      assert.match(finding.detail, /does not test.*voice/u);
    }
  });

  it("keeps Chat drift visible when Work already matches 61520", () => {
    const pins = readPins({
      ...files,
      clientOwned: files.clientOwned.replaceAll("26.1016.51333", "26.1016.61520"),
    });
    const report = evaluate(pins, { version: "26.1016.61520", build: "21421" });
    assert.deepEqual(
      report.findings.map((finding) => finding.surface),
      ["chat-voice"],
    );
    assert.match(report.findings[0].detail, /26\.1013\.40934/);
    assert.match(report.findings[0].detail, /requires qualification/);
  });

  it("retains release eligibility metadata without claiming an installation offer", () => {
    const latest = parseAppcast(`<rss><channel><item>
      <pubDate>Wed, 28 Oct 2026 00:27:10 +0000</pubDate>
      <sparkle:version>22530</sparkle:version>
      <sparkle:shortVersionString>26.1023.51421</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>13.0</sparkle:minimumSystemVersion>
      <sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>
      <sparkle:phasedRolloutInterval>86400</sparkle:phasedRolloutInterval>
    </item></channel></rss>`);
    assert.deepEqual(latest, {
      version: "26.1023.51421",
      build: "22530",
      publishedAt: "Wed, 28 Oct 2026 00:27:10 +0000",
      minimumSystemVersion: "13.0",
      architecture: "arm64",
      phasedRolloutInterval: "86400",
    });
    const report = evaluate(readPins(files), latest);
    assert.equal(report.feed.installationAvailability, "not-checked");
  });

  it("falls back Chat pins to Work when Chat reuses CLIENT_OWNED_*", () => {
    const pins = readPins({
      ...files,
      nativeChat: `const START_ASSET = "start-voice-954090654801.js";\n`,
      voiceStart: "",
    });
    assert.equal(pins.chatVersion, "26.1016.51333");
    assert.equal(pins.chatInitial, "app-initial-f3e281fb9a71.js");
    assert.equal(pins.overlayAsset, undefined);
  });

  it("is quiet when Sparkle matches both pins", () => {
    const matched = {
      ...files,
      nativeChat: files.nativeChat.replace("26.1013.40934", "26.1016.51333"),
    };
    const report = evaluate(readPins(matched), { version: "26.1016.51333", build: "21161" });
    assert.equal(report.status, "NO_DRIFT");
    assert.equal(report.findings.length, 0);
  });

  it("does not report a rolled-back feed as newer than either pin", () => {
    assert.deepEqual(
      evaluate(readPins(files), { version: "26.1007.30912", build: "21000" }).findings,
      [],
    );
  });

  it("orders each version component numerically and evaluates surfaces independently", () => {
    const pins = { ...readPins(files), workVersion: "26.9.100", chatVersion: "26.10.10" };
    assert.deepEqual(
      evaluate(pins, { version: "26.10.9", build: "1" }).findings.map((f) => f.surface),
      ["work-voice"],
    );
    assert.deepEqual(evaluate(pins, { version: "25.9999.99999", build: "1" }).findings, []);
    assert.equal(evaluate(pins, { version: "27.1.1", build: "1" }).findings.length, 2);
    assert.equal(evaluate(pins, { version: "26.10.100", build: "1" }).findings.length, 2);
    assert.deepEqual(
      evaluate(
        { ...pins, workVersion: "26.010.009", chatVersion: "26.10.9" },
        { version: "26.10.9", build: "1" },
      ).findings,
      [],
    );
  });

  it("rejects malformed feed and pin versions even when the strings match", () => {
    for (const version of ["unknown", "26.10", "26.10.1.0", "26..1", "26.10.-1", "26.10.1x"]) {
      const pins = readPins(files);
      assert.throws(() => evaluate(pins, { version, build: "1" }), /Invalid.*version/u);
      for (const surface of ["workVersion", "chatVersion"]) {
        assert.throws(
          () => evaluate({ ...pins, [surface]: version }, { version, build: "1" }),
          /Invalid.*version/u,
        );
        assert.throws(
          () => evaluate({ ...pins, [surface]: version }, { version: "26.10.1", build: "1" }),
          /Invalid.*version/u,
        );
      }
    }
  });
});

// Exercise the actual workflow scripts so moving code across step boundaries
// cannot leave issue creation or recovery dependent on another step's locals.
async function workflowFixture(report, issues = []) {
  const workflow = readFileSync(
    new URL("../../.github/workflows/compat-daily.yml", import.meta.url),
    "utf8",
  );
  const steps = workflow.split("      - name: ");
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const created = [];
  const comments = [];
  const updated = [];
  let nextIssueNumber = 100;
  const github = {
    rest: {
      issues: {
        getLabel: async () => ({}),
        listForRepo: async () => ({ data: issues.filter((issue) => issue.state !== "closed") }),
        listComments: async (args) => ({
          data: comments.filter((comment) => comment.issue_number === args.issue_number),
        }),
        create: async (args) => {
          const number = nextIssueNumber;
          nextIssueNumber += 1;
          const issue = { ...args, number, state: "open" };
          created.push(issue);
          issues.push(issue);
          return { data: { number } };
        },
        createComment: async (args) => comments.push({ ...args, user: { type: "Bot" } }),
        update: async (args) => {
          updated.push(args);
          const issue = issues.find((candidate) => candidate.number === args.issue_number);
          if (issue) Object.assign(issue, args);
        },
      },
    },
    paginate: async (method, args) => (await method(args)).data,
  };
  const run = async (
    name,
    eventName = "push",
    ref = "refs/heads/stable",
    compareOutcome = "success",
  ) => {
    const step = steps.find((step) => step.startsWith(name + "\n"));
    assert.ok(step, name);
    const githubContext = {
      event_name: eventName,
      ref,
      event: { repository: { default_branch: "stable" } },
    };
    const condition = step.match(/^ {8}if: (.+)$/mu)?.[1];
    assert.ok(condition, name);
    const allowed = new Function(
      "github",
      "steps",
      "failure",
      "always",
      "format",
      `return (${condition});`,
    )(
      githubContext,
      { compare: { outcome: compareOutcome } },
      () => compareOutcome === "failure",
      () => true,
      (template, value) => template.replace("{0}", value),
    );
    if (!allowed) return;
    const script = step
      .split("          script: |\n")[1]
      .split(/\n(?=\S| {1,10}\S)/u)[0]
      .split("\n")
      .map((line) => line.slice(12))
      .join("\n");
    await new AsyncFunction("require", "github", "context", "process", script)(
      () => ({ readFileSync: () => JSON.stringify(report) }),
      github,
      {
        repo: { owner: "karlorz", repo: "codex-host" },
        serverUrl: "https://github.com",
        runId: 1,
        eventName,
        ref,
        sha: "checked-sha",
      },
      { env: { GITHUB_WORKSPACE: new URL("../..", import.meta.url).href } },
    );
  };
  const summaries = [];
  const runSummary = async (compareOutcome = "success") => {
    const step = steps.find((item) => item.startsWith("Summarize macOS voice monitoring\n"));
    assert.ok(step);
    const script = step
      .split("          script: |\n")[1]
      .split(/\n(?=\S| {1,10}\S)/u)[0]
      .split("\n")
      .map((line) => line.slice(12))
      .join("\n");
    const core = {
      summary: {
        addRaw: (text) => {
          summaries.push(text);
          return { write: async () => {} };
        },
      },
    };
    await new AsyncFunction("require", "core", "process", script)(
      () => ({ readFileSync: () => JSON.stringify(report) }),
      core,
      { env: { COMPARE_OUTCOME: compareOutcome } },
    );
  };
  return { run, runSummary, summaries, created, comments, updated };
}

it("summarizes advisory and unknown outcomes without a live voice claim", async () => {
  const advisory = await workflowFixture(
    evaluate(readPins(files), { version: "26.1215.41732", build: "45005" }),
  );
  await advisory.runSummary();
  assert.match(advisory.summaries[0], /QUALIFICATION_NEEDED/u);
  assert.match(advisory.summaries[0], /live voice are not checked/u);
  const unknown = await workflowFixture({
    status: "UNKNOWN",
    error: "Appcast HTTP 503",
    findings: [],
  });
  await unknown.runSummary("failure");
  assert.match(unknown.summaries[0], /UNKNOWN/u);
  assert.match(unknown.summaries[0], /Appcast HTTP 503/u);
  await advisory.runSummary("skipped");
  assert.match(advisory.summaries[1], /UNKNOWN/u);
  assert.match(advisory.summaries[1], /Comparison did not run/u);
});

it("migrates legacy trackers in place and leaves unchanged daily runs alone", async () => {
  const report = evaluate(readPins(files), {
    version: "26.1016.62342",
    build: "21477",
    publishedAt: "release date",
    architecture: "arm64",
    minimumSystemVersion: "13.0",
    phasedRolloutInterval: "86400",
  });
  const issues = [
    {
      number: 84,
      title: "compat-daily/work-voice: pin 26.1016.51333 behind desktop 26.1016.61520",
      labels: ["compat-broken", "bug", "triage"],
    },
    {
      number: 83,
      title: "compat-daily/chat-voice: pin 26.1013.40934 behind desktop 26.1016.61520",
      labels: [{ name: "compat-broken" }, { name: "bug" }],
    },
    {
      number: 4,
      title: "compat-daily/chat-voice: pin 26.1013.40934 behind desktop 26.1016.61520",
      labels: ["compat-broken", "bug"],
      body: "Functional acceptance tracker",
    },
  ];
  const fixture = await workflowFixture(report, issues);
  await fixture.run("Open or update issues on pin drift");
  assert.equal(fixture.created.length, 0);
  assert.deepEqual(
    fixture.updated.map((update) => update.issue_number),
    [84, 83],
  );
  assert.deepEqual(issues[0].labels, ["triage", "qualification-needed"]);
  assert.deepEqual(issues[1].labels, ["qualification-needed"]);
  assert.match(issues[0].body, /Public macOS feed release/u);
  assert.match(
    issues[0].body,
    /Installation-specific availability and live voice behavior: not checked/u,
  );
  assert.match(issues[0].body, /checked-sha/u);
  assert.match(issues[0].body, /refs\/heads\/stable/u);
  assert.equal(issues[0].body.includes(trackerMarker(report.findings[0], report.latest)), true);
  assert.equal(issues[2].body, "Functional acceptance tracker");
  assert.deepEqual(issues[2].labels, ["compat-broken", "bug"]);
  await fixture.run("Open or update issues on pin drift");
  assert.equal(fixture.updated.length, 2);
  assert.equal(fixture.comments.length, 2);
  assert.match(fixture.comments[0].body, /Previous monitoring tracker state/u);
});

it("retains one tracker per surface and records duplicate supersession without a fixed claim", async () => {
  const report = evaluate(readPins(files), { version: "26.1016.62342", build: "21477" });
  const finding = report.findings[0];
  const issues = [
    {
      number: 84,
      title: `compat-daily/work-voice: pin ${report.pins.workVersion} behind desktop 26.1016.61520`,
      labels: ["compat-broken", "bug"],
    },
    {
      number: 85,
      title: finding.title,
      labels: ["qualification-needed"],
      body: trackerMarker(finding, report.latest),
    },
    {
      number: 83,
      title: `compat-daily/chat-voice: pin ${report.pins.chatVersion} behind desktop 26.1016.61520`,
      labels: ["compat-broken", "bug"],
    },
  ];
  const { run, created, comments, updated } = await workflowFixture(report, issues);
  await run("Open or update issues on pin drift");
  assert.equal(created.length, 0);
  assert.equal(issues[0].state, "closed");
  assert.equal(issues[0].state_reason, "not_planned");
  assert.match(comments[0].body, /Superseded by #85/u);
  assert.match(comments[0].body, /without a live-voice acceptance claim/u);
  assert.ok(updated.some((update) => update.issue_number === 83));
  await run("Open or update issues on pin drift");
  assert.equal(comments.length, 2);
  assert.equal(updated.length, 2);
});

it("creates new qualification trackers only when the surface has no tracker", async () => {
  const report = evaluate(readPins(files), { version: "26.1016.62342", build: "21477" });
  const fixture = await workflowFixture(report, [
    { number: 4, title: "Chat and Work voice functional acceptance", labels: ["bug"] },
  ]);
  await fixture.run("Open or update issues on pin drift");
  assert.equal(fixture.created.length, 2);
  for (const issue of fixture.created) {
    assert.deepEqual(issue.labels, ["qualification-needed"]);
    assert.match(issue.title, /qualification needed/u);
  }
  await fixture.run("Open or update issues on pin drift");
  assert.equal(fixture.created.length, 2);
  assert.equal(fixture.updated.length, 0);
  assert.equal(fixture.comments.length, 0);
});

it("comments once when a legacy tracker baseline matches without claiming acceptance", async () => {
  const pins = { ...readPins(files), chatVersion: "26.1016.61520" };
  const report = evaluate(pins, { version: "26.1016.61520", build: "21421" });
  const issue = {
    number: 83,
    title: "compat-daily/chat-voice: pin 26.1013.40934 behind desktop 26.1016.61520",
    labels: ["compat-broken", "bug"],
  };
  const fixture = await workflowFixture(report, [issue]);
  await fixture.run("Comment on matching voice pins");
  await fixture.run("Comment on matching voice pins");
  assert.equal(fixture.comments.length, 1);
  assert.equal(fixture.comments[0].issue_number, 83);
  assert.match(fixture.comments[0].body, /does not verify microphone/u);
  assert.match(fixture.comments[0].body, /remains open for acceptance review/u);
  assert.equal(fixture.updated.length, 0);
});

it("does not publish drift or recovery from PRs or non-default branches", async () => {
  const report = evaluate(readPins(files), { version: "26.1016.62342", build: "21477" });
  const issue = {
    number: 4,
    title: `compat-daily/chat-voice: pin old behind desktop ${report.pins.chatVersion}`,
  };
  for (const [event, ref] of [
    ["pull_request", "refs/pull/1/merge"],
    ["pull_request", "refs/heads/stable"],
    ["workflow_dispatch", "refs/heads/unmerged-review"],
    ["workflow_dispatch", "refs/tags/stable"],
    ["push", "refs/heads/main"],
  ]) {
    const { run, created, comments, updated } = await workflowFixture(report, [issue]);
    await run("Open or update issues on pin drift", event, ref);
    await run("Comment on matching voice pins", event, ref);
    assert.deepEqual(
      { created, comments, updated },
      { created: [], comments: [], updated: [] },
      `${event}: ${ref}`,
    );
  }
});

it("skips both issue steps for structured operational errors", async () => {
  const report = { status: "UNKNOWN", error: "Appcast HTTP 503", findings: [] };
  const { run, created, comments, updated } = await workflowFixture(report);
  await run(
    "Open or update issues on pin drift",
    "workflow_dispatch",
    "refs/heads/stable",
    "failure",
  );
  await run("Comment on matching voice pins", "workflow_dispatch", "refs/heads/stable", "failure");
  assert.deepEqual({ created, comments, updated }, { created: [], comments: [], updated: [] });
});

it("exits successfully with advisory JSON for newer public feed versions", () => {
  const entry = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const xml = `<item><sparkle:shortVersionString>26.1215.41732</sparkle:shortVersionString><sparkle:version>45005</sparkle:version></item>`;
  const preload = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async () => ({ok:true,text:async()=>${JSON.stringify(xml)}});`)}`;
  const result = spawnSync(process.execPath, ["--import", preload, entry], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "QUALIFICATION_NEEDED");
  assert.deepEqual(
    report.findings.map((finding) => finding.surface),
    ["work-voice", "chat-voice"],
  );
  assert.equal(report.latest.build, "45005");
  assert.equal(report.feed.installationAvailability, "not-checked");
});

it("prints structured JSON and fails for fetch, parse and pin-loading errors", () => {
  const entry = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const assertFailure = (args, message) => {
    const result = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, "UNKNOWN");
    assert.match(report.error, message);
    assert.deepEqual(report.findings, []);
    assert.match(result.stderr, message);
    assert.equal(report.latest, undefined);
  };
  for (const [mock, message] of [
    ['throw new Error("simulated feed failure")', /simulated feed failure/u],
    ["return {ok:false,status:503}", /Appcast HTTP 503/u],
    ['return {ok:true,text:async()=>"invalid XML"}', /Appcast has no item/u],
    [
      'return {ok:true,text:async()=>"<item><sparkle:shortVersionString>invalid</sparkle:shortVersionString><sparkle:version>1</sparkle:version></item>"}',
      /Invalid.*version/u,
    ],
    [
      'return {ok:true,text:async()=>"<item><sparkle:shortVersionString>26.1215.41732</sparkle:shortVersionString><sparkle:version>bad</sparkle:version></item>"}',
      /Invalid Desktop build/u,
    ],
  ]) {
    const preload = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async () => {${mock}};`)}`;
    assertFailure(["--import", preload, entry], message);
  }
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "compat-daily-")));
  try {
    const directory = path.join(root, "tools", "compat-daily");
    mkdirSync(directory, { recursive: true });
    const copy = path.join(directory, "run.mjs");
    copyFileSync(entry, copy);
    assertFailure([copy], /ENOENT/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("tracks the independently qualified 26.1027 Work and native Chat pins", async () => {
  const pins = await loadPinsFromRepo();
  const report = evaluate(pins, { version: "26.1027.61615", build: "24141" });
  assert.equal(pins.workVersion, "26.1027.61615");
  assert.equal(pins.chatVersion, "26.1027.61615");
  assert.equal(pins.overlayAsset, "avatar-overlay-native-page-920d05377bbe.js");
  assert.equal(pins.chatStart, "start-voice-221a396d38a5.js");
  assert.deepEqual(
    report.findings.map((finding) => finding.surface),
    [],
  );
  assert.deepEqual(
    recoveredPinIssues(report, [
      {
        number: 14,
        title: "compat-daily/work-voice: pin 26.1023.51421 behind desktop 26.1027.61615",
      },
      {
        number: 15,
        title: "compat-daily/chat-voice: pin 26.1021.31345 behind desktop 26.1023.51421",
      },
    ]),
    [
      { number: 14, surface: "work-voice", version: "26.1027.61615" },
      { number: 15, surface: "chat-voice", version: "26.1027.61615" },
    ],
  );
});

const acceptedVersion = "26.1106.51428";
function reviewed(path, overrides = {}) {
  return {
    path,
    platform: "darwin",
    policy: "reviewed",
    desktopVersion: acceptedVersion,
    desktopBuild: "26605",
    ...overrides,
  };
}
function qualification(records) {
  return { implementationRevision: "validated-revision", reviewedEvidence: records };
}

it("advances independent baselines from validated macOS evidence and preserves named pins", () => {
  const pins = readPins(files);
  const baselines = monitoringBaselines(
    pins,
    qualification([
      reviewed("chat"),
      reviewed("work-codex"),
      reviewed("work-grok"),
      reviewed("chat", { platform: "win32", desktopVersion: "99.1.1" }),
      reviewed("chat", { policy: "legacy", desktopVersion: "99.1.1" }),
    ]),
  );
  assert.equal(baselines.chat.version, acceptedVersion);
  assert.equal(baselines.work.version, acceptedVersion);
  assert.equal(baselines.work.build, "26605");
  assert.deepEqual(baselines.work.paths, ["work-codex", "work-grok"]);
  assert.equal(baselines.work.source, "reviewed-evidence");
  const report = evaluate(pins, { version: "26.1111.21308", build: "27194" }, baselines);
  assert.equal(report.pins.workVersion, "26.1016.51333");
  assert.equal(report.findings.length, 2);
  assert.match(report.findings[0].detail, /Existing accepted voice activation is preserved/u);
  assert.match(report.findings[0].detail, /retained named-profile version is 26.1016.51333/u);
  assert.deepEqual(
    evaluate(pins, { version: acceptedVersion, build: "26605" }, baselines).findings,
    [],
  );
  assert.deepEqual(
    recoveredPinIssues(report, [
      {
        number: 4,
        title: `compat-daily/chat-voice: pin 26.1027.61615 behind desktop ${acceptedVersion}`,
      },
    ]),
    [{ number: 4, surface: "chat-voice", version: acceptedVersion }],
  );
});

it("requires the same accepted version and build for both Work paths", () => {
  const pins = readPins(files);
  for (const records of [
    [reviewed("work-codex")],
    [reviewed("work-grok")],
    [reviewed("work-codex"), reviewed("work-grok", { desktopBuild: "26606" })],
    [reviewed("work-codex"), reviewed("work-grok", { desktopVersion: "26.1107.1" })],
  ]) {
    const baselines = monitoringBaselines(pins, qualification([reviewed("chat"), ...records]));
    assert.equal(baselines.work.version, pins.workVersion);
    assert.equal(baselines.work.source, "named-profile");
    assert.equal(baselines.chat.version, acceptedVersion);
  }
  const baselines = monitoringBaselines(
    pins,
    qualification([
      reviewed("work-codex"),
      reviewed("work-grok"),
      reviewed("work-codex", { desktopVersion: "26.1111.21308" }),
      reviewed("chat", { desktopVersion: "26.9.1" }),
    ]),
  );
  assert.equal(baselines.work.version, acceptedVersion);
  assert.equal(baselines.chat.version, pins.chatVersion);
});

it("refreshes same-feed trackers after acceptance advances without opening duplicates", async () => {
  const pins = readPins(files);
  const latest = { version: "26.1111.21308", build: "27194" };
  const old = evaluate(pins, latest);
  const baselines = monitoringBaselines(
    pins,
    qualification([reviewed("chat"), reviewed("work-codex"), reviewed("work-grok")]),
  );
  const report = evaluate(pins, latest, baselines);
  const issues = old.findings.map((finding, index) => ({
    number: 43 + index,
    title: finding.title,
    labels: ["qualification-needed"],
    body: trackerMarker(finding, latest),
  }));
  const { run, created, updated } = await workflowFixture(report, issues);
  await run("Open or update issues on pin drift");
  assert.equal(created.length, 0);
  assert.equal(updated.length, 2);
  for (let index = 0; index < 2; index += 1) {
    assert.equal(updated[index].issue_number, 43 + index);
    assert.equal(updated[index].title, report.findings[index].title);
    assert.match(updated[index].body, /reviewed accepted evidence/u);
    assert.match(updated[index].body, /checked-sha/u);
    assert.equal(updated[index].state, undefined);
  }
});

it("loads accepted monitoring baselines from the validated current source", async () => {
  const pins = await loadPinsFromRepo();
  const baselines = await loadMonitoringBaselines(undefined, pins);
  for (const surface of ["work", "chat"]) {
    assert.equal(baselines[surface].version, acceptedVersion);
    assert.equal(baselines[surface].build, "26605");
    assert.equal(baselines[surface].source, "reviewed-evidence");
  }
  assert.equal(pins.chatVersion, "26.1027.61615");
  assert.equal(pins.workVersion, "26.1027.61615");
});

it("rejects stale reviewed evidence and an unreviewed source graph instead of falling back", async () => {
  const repository = fileURLToPath(new URL("../..", import.meta.url));
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "compat-evidence-")));
  try {
    const relative = "packages/renderer-extension";
    mkdirSync(path.join(root, "scripts/release"), { recursive: true });
    for (const name of ["voice-release-artifacts.mjs", "voice-acceptance.mjs"]) {
      copyFileSync(
        path.join(repository, "scripts/release", name),
        path.join(root, "scripts/release", name),
      );
    }
    for (const name of ["src", "scripts", "voice-reviewed-evidence.json"]) {
      cpSync(path.join(repository, relative, name), path.join(root, relative, name), {
        recursive: true,
      });
    }
    symlinkSync(path.join(repository, "node_modules"), path.join(root, "node_modules"), "dir");
    const evidencePath = path.join(root, relative, "voice-reviewed-evidence.json");
    const original = readFileSync(evidencePath, "utf8");
    const evidence = JSON.parse(original);
    evidence[0].implementationRevision = "stale-revision";
    writeFileSync(evidencePath, JSON.stringify(evidence));
    await assert.rejects(
      loadMonitoringBaselines(root),
      /matching scoped compatibility review|not qualified/u,
    );
    const entry = path.join(root, "tools/compat-daily/run.mjs");
    mkdirSync(path.dirname(entry), { recursive: true });
    copyFileSync(fileURLToPath(new URL("./run.mjs", import.meta.url)), entry);
    const result = spawnSync(process.execPath, [entry], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    const errorReport = JSON.parse(result.stdout);
    assert.equal(errorReport.status, "UNKNOWN");
    assert.match(errorReport.error, /matching scoped compatibility review|not qualified/u);
    assert.deepEqual(errorReport.findings, []);
    writeFileSync(evidencePath, original);
    const source = path.join(root, relative, "src/renderer-native-chat-voice.ts");
    writeFileSync(source, readFileSync(source, "utf8") + "\n// simulated source change\n");
    await assert.rejects(
      loadMonitoringBaselines(root),
      /does not match current implementation source graph/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

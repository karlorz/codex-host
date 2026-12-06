export function permissionsMessages(locale: string) {
  const en = {
    title: "macOS permissions",
    description:
      "Status is for the Mac running this page, not a phone or another computer. This page does not request access, capture the screen, or restart anything.",
    hostHint:
      "System Settings lists the official desktop app as ChatGPT (com.openai.codex). Matching the word Codex is not enough.",
    noPrompt:
      "Opening a settings page does not grant permission and does not guarantee a new prompt. After a denial, change the toggle in System Settings. Some grants apply only after you quit and reopen the listed app.",
    relaunchWarning:
      "This page never quits an app. Quitting ChatGPT ends voice and Desktop tasks. Quitting codexhost interrupts Host tasks and Web terminals.",
    apps: "Apps",
    chatgptName: "ChatGPT",
    chatgptHint: "Native Codex Desktop. Voice microphone and Screen Context belong to this app.",
    codexhostName: "codexhost",
    codexhostHint:
      "Host, Console, Web screenshot, and Harness tools started by Host. A Terminal or Node launch may be charged to that developer tool instead.",
    computerUseName: "Codex Computer Use",
    computerUseHint:
      "Official Computer Use / Sky. Accessibility and Screen Recording are checked in System Settings for this app, not inferred from a bridge.",
    missing: "Not found",
    running: "Running",
    notRunning: "Not running",
    runningUnknown: "Running state unknown",
    locationApplications: "Applications",
    locationEmbedded: "Inside another app",
    locationScratch: "Scratch copy",
    locationOther: "Other location",
    locationMissing: "Missing",
    features: "Features",
    voiceAudio: "Chat and Work voice audio",
    voiceScreen: "Voice screen context",
    webScreenshot: "Web desktop screenshot",
    computerUse: "Computer Use",
    harnessFiles: "Harness file access",
    hostAccessibility: "codexhost Accessibility (this process)",
    webLan: "Web LAN / remote access",
    notifications: "Desktop notifications (optional)",
    camera: "ChatGPT camera",
    automation: "Automation (Apple Events)",
    filesAndFolders: "Files and Folders",
    stateGranted: "Observed granted for this checking process",
    stateNotGranted: "Not granted for this checking process. Denied and never-asked look the same.",
    stateUnknown: "Check in System Settings",
    stateNotApplicable: "Not applicable on this operating system",
    responsibleCodexhost: "This check is attributed to codexhost.",
    responsibleOther:
      "This check is not attributed to the packaged codexhost app. Measured Screen Recording and Accessibility are hidden so another process's grant is not shown as codexhost.",
    responsibleUnknown: "The process macOS would charge for this check is unknown.",
    bridgeHint:
      "Voice screen-context bridge diagnostics stay on Voice → Advanced. A ready bridge is not a permission grant or a successful capture.",
    permissionsLink: "Open macOS permissions",
    fullDiskAccess:
      "Full Disk Access is optional and broad: it covers Host and every Harness subprocess. It is not a screen-capture fix. Leave it off unless you know a file-access feature needs it.",
    localNetwork:
      "Local Network has no verified deep link in this version. Use System Settings → Privacy & Security → Local Network.",
    fallbackPrefix: "Manual path:",
    panes: {
      "screen-recording": "System Settings → Privacy & Security → Screen & System Audio Recording",
      accessibility: "System Settings → Privacy & Security → Accessibility",
      microphone: "System Settings → Privacy & Security → Microphone",
      camera: "System Settings → Privacy & Security → Camera",
      automation: "System Settings → Privacy & Security → Automation",
      "files-and-folders": "System Settings → Privacy & Security → Files and Folders",
      "full-disk-access": "System Settings → Privacy & Security → Full Disk Access",
    },
    open: "Open in System Settings",
    opening: "Opening System Settings…",
    opened: "System Settings was asked to open. Confirm the listed app, not a similarly named one.",
    openFailed: "Could not open System Settings. Use the manual path below.",
    loading: "Loading permission summary…",
    unavailable: "Permission summary is unavailable. Check the local Host or Console connection.",
    retry: "Reload",
    refreshHint: "Reload only rereads observed state. It does not request permission.",
    lastObservation:
      "Last observed voice-bridge failure — a historical observation, not current permission state",
    lastObservationNone:
      "No sanitized last-observed voice-bridge failure is recorded in this Host data directory.",
  };
  if (locale !== "zh-CN") return en;
  return {
    ...en,
    title: "macOS 权限",
    description:
      "下列状态属于运行此页面的这台 Mac，不是手机或其他电脑。本页不会申请权限、截取屏幕或重启任何进程。",
    hostHint:
      "系统设置中的官方桌面应用显示为 ChatGPT（com.openai.codex）。不要仅凭名称中的 Codex 判断。",
    noPrompt:
      "打开设置页不会授予权限，也不保证再次弹出提示。拒绝后需在系统设置中改开关。部分授权要退出并重新打开所列应用后才生效。",
    relaunchWarning:
      "本页不会退出任何应用。退出 ChatGPT 会结束语音和 Desktop 任务。退出 codexhost 会中断 Host 任务和 Web 终端。",
    apps: "应用",
    chatgptHint: "原生 Codex Desktop。语音麦克风和 Screen Context 属于此应用。",
    codexhostHint:
      "Host、Console、Web 截图，以及由 Host 启动的 Harness 工具。从终端或 Node 启动时，系统可能记在该开发工具名下。",
    computerUseHint:
      "官方 Computer Use / Sky。辅助功能和屏幕录制请在系统设置中核对此应用，不要从桥接状态推断。",
    missing: "未找到",
    running: "正在运行",
    notRunning: "未运行",
    runningUnknown: "是否在运行未知",
    locationApplications: "应用程序文件夹",
    locationEmbedded: "位于其他应用内",
    locationScratch: "临时副本",
    locationOther: "其他位置",
    locationMissing: "缺失",
    features: "功能",
    voiceAudio: "Chat 与 Work 语音",
    voiceScreen: "语音屏幕上下文",
    webScreenshot: "Web 桌面截图",
    computerUse: "Computer Use",
    harnessFiles: "Harness 文件访问",
    hostAccessibility: "codexhost 辅助功能（当前进程）",
    webLan: "Web 局域网 / 远程访问",
    notifications: "桌面通知（可选）",
    camera: "ChatGPT 相机",
    automation: "自动化（Apple Events）",
    filesAndFolders: "文件与文件夹",
    stateGranted: "已观测到当前检查进程被授予",
    stateNotGranted: "当前检查进程未被授予。拒绝与从未询问看起来相同。",
    stateUnknown: "请在系统设置中核对",
    stateNotApplicable: "当前操作系统不适用",
    responsibleCodexhost: "此次检查归属于 codexhost。",
    responsibleOther:
      "此次检查不属于已打包的 codexhost 应用。因此不显示测到的屏幕录制和辅助功能结果，以免把其他进程的授权当成 codexhost。",
    responsibleUnknown: "无法确定系统会把此次检查记在哪个进程上。",
    bridgeHint:
      "语音屏幕上下文桥接诊断仍在「语音 → 高级」。桥接就绪不是权限授予，也不表示截取成功。",
    permissionsLink: "打开 macOS 权限",
    fullDiskAccess:
      "完全磁盘访问权限范围很广，会覆盖 Host 及其启动的每个 Harness 子进程。它不能修复屏幕捕获。除非你明确需要某项文件访问，否则保持关闭。",
    localNetwork: "本版本没有已验证的本地网络深链接。请使用 系统设置 → 隐私与安全性 → 本地网络。",
    fallbackPrefix: "手动路径：",
    panes: {
      "screen-recording": "系统设置 → 隐私与安全性 → 屏幕与系统音频录制",
      accessibility: "系统设置 → 隐私与安全性 → 辅助功能",
      microphone: "系统设置 → 隐私与安全性 → 麦克风",
      camera: "系统设置 → 隐私与安全性 → 相机",
      automation: "系统设置 → 隐私与安全性 → 自动化",
      "files-and-folders": "系统设置 → 隐私与安全性 → 文件与文件夹",
      "full-disk-access": "系统设置 → 隐私与安全性 → 完全磁盘访问权限",
    },
    open: "在系统设置中打开",
    opening: "正在打开系统设置…",
    opened: "已请求打开系统设置。请确认所列应用，而不是名称相近的其他应用。",
    openFailed: "无法打开系统设置。请使用下面的手动路径。",
    loading: "正在加载权限摘要…",
    unavailable: "权限摘要不可用。请检查本地 Host 或 Console 连接。",
    retry: "重新加载",
    refreshHint: "重新加载只读取已观测状态，不会申请权限。",
    lastObservation: "最近一次观测到的语音桥接失败 — 这是历史观测，不是当前权限状态",
    lastObservationNone: "此 Host 数据目录没有已记录的、经过脱敏的语音桥接失败观测。",
  };
}

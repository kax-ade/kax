/** connection strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const connection = {
  daemonControls: {
    startAria: "启动守护进程",
    starting: "正在启动...",
    start: "启动守护进程",
    stopAria: "停止守护进程",
    stopping: "正在停止...",
    stop: "停止守护进程",
    restartAria: "重启守护进程",
    restarting: "正在重启...",
    restart: "重启守护进程",
    logTailAria: "守护进程日志末尾",
    failureAria: "守护进程故障",
    changePortAria: "更改守护进程端口",
    changePort: "更改端口",
    openLogFolderAria: "打开守护进程日志文件夹",
    openLogFolder: "打开日志文件夹",
    showFullLogAria: "显示完整守护进程日志",
    showFullLog: "显示完整日志",
    probeAria: "守护进程探测",
    probing: "正在查找本机守护进程...",
    originAria: "守护进程来源",
    skewAria: "守护进程协议版本不一致",
    actionErrorAria: "守护进程操作错误",

    mirrorNextOn: "已开启。下一个守护进程会以只读方式显示你在自己终端里发起的对话。",
    mirrorNextOff: "已关闭。下一个守护进程只显示由 CADRE 发起的会话。",
    mirrorForeignOn: "已保存为开启。在本应用之外启动的守护进程会保持其启动时的设置，直到被重启。",
    mirrorForeignOff: "已保存为关闭。在本应用之外启动的守护进程会保持其启动时的设置，直到被重启。",
    mirrorPendingOn: "已保存。该守护进程没有在镜像 —— 它在此次更改之前就已启动。重启后生效。",
    mirrorPendingOff: "已保存。该守护进程仍在镜像；它已接管的记录会在它停止时消失。重启后生效。",
    mirrorLiveOn: "已开启。你在自己终端里发起的对话会以只读方式出现在这里。",
    mirrorLiveOff: "已关闭。这里只显示由 CADRE 发起的会话。",

    mirrorAria: "镜像在 CADRE 之外发起的会话",
    mirrorLabel: "镜像在 CADRE 之外发起的会话",
    mirrorStatusAria: "镜像状态",

    stateChecking: "检查中...",
    stateRunning: "运行中  {{url}}",
    stateRunningInfo: "运行中  {{url}}  pid {{pid}}，端口 {{port}}",
    stateStarting: "启动中  {{url}}",
    stateStopped: "已停止  {{url}}  （没有任何进程在监听）",
    stateFailed: "失败  {{url}}",

    sectionAria: "本机守护进程",
    sectionTitle: "本机守护进程",
    devEngine: "开发版引擎",
    stateAria: "守护进程状态",
    versionsAria: "守护进程版本",
  },


  keyTrust: {
    ariaLabel: "已拒绝向设备提供密钥",
    title: "本机拒绝与某台设备共享密钥",
    body: "中继列出的某台设备未经其账户恢复密钥认证，或该账户的密钥与本机记录的不一致。它不会获得任何会话密钥。如果是你自己的设备，请在其上重新登录；如果你不认识它，请将该中继视为不可信。",
    more: "另有 {{count}} 条",
    dismiss: "关闭",
  },

  staleEngine: {
    ariaLabel: "引擎版本早于本应用",
    title: "本机引擎比应用旧",
    body: "它由提交 {{engineCommit}}（{{engineDate}}）构建，而本应用由 {{appCommit}} 构建。这期间新增的功能会看起来像是不存在。重启引擎即可加载本应用附带的构建。",
    restart: "重启引擎",
    restarting: "正在重启...",
    dismiss: "知道了",
    settingsAria: "引擎构建版本落后",
    settingsNote: "该引擎由 {{engineCommit}}（{{engineDate}}）构建，本应用由 {{appCommit}} 构建。重启它即可加载本应用附带的构建。",
  },

  daemonStopped: {
    ariaLabel: "本机引擎未运行",
    title: "本机引擎未运行",
    titleFailed: "本机引擎启动失败",
    body: "在 cadre 引擎运行之前，这里无法启动或恢复任何会话。",
    start: "启动引擎",
    starting: "正在启动…",
    openSettings: "打开设置",
    dismiss: "忽略",
  },

  daemonUpdate: {
    ariaLabel: "引擎版本与本应用不一致",
    // 刻意不指明方向：引擎也可能比应用更新（例如单独升级过 CLI），此时"有更新的引擎在等待"是错的。
    title: "本机引擎与应用版本不一致",
    body: "本应用附带 cadre {{expected}}，而本机正在运行的引擎是 {{actual}}。重启引擎即可加载本应用附带的版本。",
    restart: "重启引擎",
    // 中文无复数变化，但仍需提供 _one/_other：i18next 依据 count 选择键名，缺任一个都会回退成键名本身。
    confirmSessions_one: "将停止 1 个正在运行的会话，且无法从中断处恢复。其记录会保留。",
    confirmSessions_other: "将停止 {{count}} 个正在运行的会话，且无法从中断处恢复。其记录会保留。",
    confirmUnknown: "该引擎版本过旧，无法报告正在运行的会话数量。所有正在运行的会话都将被停止，且无法从中断处恢复。",
    confirmNone: "当前没有正在运行的会话，不会丢失任何内容。",
    confirmRestart: "停止并重启",
    cancel: "取消",
    restarting: "正在重启...",
    dismiss: "暂不",
  },

  appUpdate: {
    ariaLabel: "应用更新已就绪",
    title: "CADRE {{version}} 已可安装",
    body: "不会影响正在运行的会话——应用重启期间引擎会继续运行。",
    install: "安装并重启",
    always: "以后启动时自动安装",
    installing: "正在安装...",
    failed: "该更新未能安装。下次启动应用时会再次提示。",
    dismiss: "稍后",
    checkFailedAria: "检查更新失败",
    checkFailed: "无法检查更新：{{reason}}。如果你处于离线状态，这是正常的；CADRE 会在一小时后重试。",
    checkFailedDismiss: "关闭",
  },

  engineStarting: {
    sectionAria: "引擎正在启动",
    title: "正在启动引擎",
    body: "CADRE 通过本机上的引擎驱动智能体。它会监视你的文件夹，并在这个窗口关闭后继续运行 —— 所以应用没打开时，你的工作也会继续。",
  },

  daemonUnavailable: {
    sectionAria: "守护进程不可用",
    titleNoDaemon: "找不到可用的守护进程",
    titleFailed: "无法连接到守护进程",
    noDaemonBody: "CADRE 通过本机上的引擎驱动智能体 —— 一个 <mono>cadred</mono> 守护进程，它监视你的文件夹，并在这个窗口关闭后继续运行。以下地址没有任何响应：",
    failedLead: "尝试连接的地址：",
    manageHint: "应用会在可行时自动启动一个。请在下方启动它，或在“设置”的“连接”中修改它查找的地址。",
    terminalHint: "在终端中启动一个：",
    retryAria: "重试守护进程连接",
    retry: "重试",
    openSettingsAria: "打开守护进程设置",
    openSettings: "打开设置",
  },

  relayOnlySwitch: {
    pendingOn: "下次连接时，你的地址将对对端隐藏。",
    pendingOff: "下次连接时，对端可能会看到你的地址。",
    inEffect: "已生效：此连接经由中继转发，并隐藏你的地址。",
    notInEffect: "在此连接上尚未生效 —— 你的地址对对端仍然可见。",
    stillRelayOnly: "此连接仍然是仅中继。从下次连接起将重新允许直连。",
    visible: "在此连接上，对端可以看到你的地址。",
    toggleAria: "仅中继（对对端隐藏 IP）",
    toggleLabel: "仅中继（对对端隐藏 IP）",
    statusAria: "仅中继状态",
    reconnectCta: "重新连接以生效",
  },

  reconnectForPrivacyDialog: {
    title: "立即重新连接以隐藏你的地址？",
    lead: "对端能否看到你的地址是在建立连接时决定的，因此必须替换当前这条连接。在替换之前，已连接的对端仍然能看到你的地址。",
    whatGoes: "你的会话会继续在各自的机器上运行，本窗口会重新接入它们。会失去的只有这些：",
    draftsLost_one: "CADRE 在一次拒绝之后暂存的 {{count}} 条消息会被丢弃 —— 想保留的话，请先把文本复制出来。",
    draftsLost_other: "CADRE 在一次拒绝之后暂存的 {{count}} 条消息会被丢弃 —— 想保留的话，请先把文本复制出来。",
    pendingCommand: "仍在等待守护进程回应的命令将不再在这里被跟踪。",
    cancel: "暂不",
    confirm: "重新连接并隐藏我的地址",
  },


  relayAuthRequired: {
    sectionAria: "需要登录中继",
    title: "请登录后继续",
    bodyWithRelay: "此工作区位于 {{host}}，而本设备已不再登录该服务器。",
    bodyNoRelay: "本设备尚未登录任何中继。",
    signIn: "登录",
  },

  serverMenu: {
    triggerAria: "服务器",
    triggerTitleNone: "服务器",
    noServers: "还没有服务器",
    serversLabel: "服务器",
    switchAria: "切换到 {{host}}（身份：{{who}}）",
    rowWho: "身份：{{who}}",
    joinAria: "加入服务器",
    join: "加入服务器...",
    dashboardAria: "打开 {{host}} 的网页控制台",
    dashboard: "打开网页控制台",
    signOutAria: "退出 {{host}}",
    signOut: "退出登录",
    openFailed: "无法打开 {{url}}",
  },

  relayErrors: {
    failureHead: "{{what}} 失败（{{status}}）",
    advice401: "请重新登录中继",
    advice403: "你的账号没有执行此操作的权限",
    advice404: "中继上没有它的记录",
    advice409: "它与中继上已有的内容冲突；请刷新后重试",
    advice429: "请求过于频繁；请稍候再试",
    advice5xx: "中继当前不可用；请稍后再试",
    requestId: "请求 ID：{{id}}",
    unreachable: "无法连接到中继。请检查网络连接后重试。",
    unexpected: "出了点问题：{{detail}}",
    operation: {
      deleteAccount: "删除账户",
      getRootWrap: "读取根密钥封装",
      storeRootWrap: "保存根密钥封装",
      removeRootWrap: "移除根密钥封装",
    },
  },

  enrolment: {
    deviceRegistrationFailed: "设备注册失败（{{status}}）",
    fetchDevicesFailed: "获取设备列表失败（{{status}}）",
  },

  relayOffline: {
    title: "中继网络已断开",
    asOf: "显示的是 {{when}} 的机器与会话",
    noSnapshot: "此工作区没有缓存的机器或会话",
    retry: "重试",
    retryAria: "重试连接中继网络",
    controlTooltip: "中继网络断开时此功能不可用",
    cachedMark: "缓存",
    cachedMarkTitle: "来自中继最后一次响应时（{{when}}）",
    localStillWorks: "本机仍可直接访问。",
    localUnreachable: "本机的守护进程也无法访问。",
  },
  machineKeyChanged: {
    what: "{{machine}} 使用了与之前不同的密钥",
    detail:
      "{{machine}} 的一个密钥由 {{offered}} 签发，但本应用最初信任的是 {{pinned}}。" +
      "机器的密钥不会改变，因此中继可能在替换为它自己的密钥。由新密钥签发的内容均未被接受。" +
      "如果 {{machine}} 是重新设置的，它会作为一台新机器出现。",
  },
};

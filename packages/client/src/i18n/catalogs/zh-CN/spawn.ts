/** spawn strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const spawn = {
  draft: {
    tabTitle: "新对话 · {{machine}}",
    controlsAria: "新对话设置",
    greeting: "我们来做点什么？",
    folderAria: "文件夹",
    folderPlaceholder: "文件夹",
    machineOffline: "{{machine}}（离线）",
    addFolder: "添加文件夹…",
    providerAria: "供应商",
    providerPlaceholder: "供应商",
    vendorTesting: "测试中…",
    vendorUnusable: "在这台机器上不可用",
    configureProviders: "配置供应商…",
    modelAria: "模型",
    modelPlaceholder: "模型",
    worktreeAria: "运行位置",
    newWorktree: "从 {{base}} 新建{{refKind}}",
    defaultRef: "默认",
    worktreePrimary: "{{ref}}（主）",
    messageAria: "消息",
    placeholder: "随便问",
    sendAria: "开始对话",
    attachAria: "添加附件",
    attachNoFolder: "请先选择文件夹——附件会保存在其中。",
    attachNewWorktree:
      "新工作树要等对话开始后才会创建，现在还没有地方放文件。请在“运行位置”里选择一个已有的工作树后再添加附件。",
    attachUnplaceable: "无法向这个文件夹添加附件。",
    attachWithCommand: "附件随消息发送，不能随命令发送。请移除附件或改为输入消息。",
    attachmentsAria: "附件",
    attachmentRemoveAria: "移除 {{name}}",
    recentAria: "最近的文件夹",
    recentChipAria: "使用 {{path}}",
    reasonFolder: "请选择要在其中工作的文件夹。",
    reasonProvider: "请选择供应商。",
    reasonModel: "请选择模型。",
    reasonText: "写一条消息来开始对话。",
    overflowNote:
      "已超过 {{limit}} 个字符。整条消息都会完整发出——但如果在发送前关闭 CADRE，只有前 {{limit}} 个字符会被保留。",
    rowUntitled: "新对话",
    rowAria: "打开 {{machine}} 上的新对话，{{title}}",
  },

  spawnModeChoice: {
    interfaceAria: "界面",
    optionChat: "对话",
    optionTerminal: "终端 + 对话",
    unavailableVendorAria: "终端不可用，没有适配器",
    unavailableCliAria: "终端不可用，没有可用的命令行工具",
    unavailableMachineAria: "该机器上终端不可用",
    cliMissingLead: "这台机器根本无法运行 {{vendor}}——终端里不行，对话里也不行。",
    noPtyAdapter:
      "这台机器可以运行 {{vendor}}，但无法在终端中运行：它的守护进程没有公布任何 {{vendor}} 终端适配器——通常是因为 <mono>node-pty</mono> 在那里加载失败。别的机器可能仍然提供终端。",
    terminalGated:
      "终端（pty）绑定在 CADRE 预览版中已被关闭，因此这个会话只能以对话方式运行。"
      + "终端适配器是被保留而非删除的——之所以按下不发，是因为它的审批闸门可能失效放行——"
      + "所以这是产品决策，而不是这个会话出了问题，运行同一版本的其他机器也不会有区别。",
    costsAria: "终端模式的代价",
    costBothViews: "对话和终端从一开始就都可用，在两者之间切换不需要任何代价——同一个代理进程同时驱动两者。",
    costChatLag:
      "只有在一个完整片段结束时对话才会更新——要么是一条消息，要么是一次工具调用，绝不会只更新其中一部分——所以它可能比终端慢上片段本身所需的时间。终端则是边输出边流式显示。",
    costApprovalDeadline:
      "会写入、执行命令或访问网络的工具调用会在这里等待“允许 / 拒绝”，最长十分钟。无人应答即视为拒绝，因此无人看管的会话会停下来，而不是继续运行。",
    costApprovalSettings: "审批设置来自命令行工具自己的配置，而不是来自 CADRE。",
    chatOnly: "这里是逐字流式的对话，带“允许 / 拒绝”提示，但没有终端。之后再加终端会重启代理。",
  },

  vendorCli: {
    fallback:
      "CADRE 在这台机器上没有找到可用的 <exe>{{exe}}</exe> 可执行文件：请在那里安装 {{vendor}}，或者把 <env>{{env}}</env> 指向该可执行文件。",
    pathVariable: "路径变量",
  },

  vendorUnavailableNote: {
    ariaLabel: "无法启动，没有可用的命令行工具",
    thisMachine: "这台机器",
    lead: "{{machine}}无法运行 {{vendor}}，因此这次启动会被拒绝。",
  },

  spawnFailureNotice: {
    ariaLabel: "启动失败",
    noSession: "没有启动任何会话：{{reason}}",
    notSent: "请求没有离开本应用——与该机器之间没有连接",
    dismiss: "关闭",
  },

  sendFailureNotice: {
    ariaLabel: "未发送",
    withReason: "{{what}}：{{reason}}",
    noConnection: "{{what}}——当前没有到守护进程的连接。请重新连接后再发送一次。",
    dismiss: "关闭",
  },

  sendFailure: {
    keyRefused: "{{machine}} 尚未向您下发密钥，因此发送给它的内容都无法送达。请让它的所有者授予您访问权限。",
    message: "您的消息未发送",
    questionAnswer: "您的答案未发送",
    questionSkip: "您的跳过未发送",
    rename: "您的重命名未发送",
    markDone: "您的“标记为完成”未发送",
    notDone: "您的“取消完成”未发送",
    loopStatus: "您对循环的更改未发送",
    goal: "您的目标未发送",
    goalStatus: "您对目标的更改未发送",
    loop: "您的循环未发送",
    keystrokes: "您的按键未发送",
    terminalSwitch: "您切换到终端的操作未发送",
    stop: "您的停止请求未发送",
    mcpRefresh: "您的 MCP 刷新未发送",
    restart: "您的重启未发送",
    modelSwitch: "您的模型切换未发送",
    permissionMode: "您的授权设置未发送",
    decision: "您的“{{decision}}”决定未发送",
    takeOver: "您的接管请求未发送",
    roleChange: "您对 {{userId}} 的角色变更未发送",
    keyboardRequest: "您索取键盘的请求未发送",
    keyboardRelease: "您释放键盘的操作未发送",
    refused: "守护进程拒绝了该操作",
  },

  shareDialog: {
    title: "共享机器 {{machineId}}",
    closeAria: "关闭共享",
    userLabel: "共享给用户",
    userAria: "共享给用户",
    roleLabel: "角色",
    roleAria: "共享角色",
    shareCta: "共享",
    failed: "共享失败：{{status}}",
  },

  sharePanel: {
    notOwner: "只有这台机器的所有者才能管理共享",
    loadError: "无法加载这台机器的共享列表：{{error}}",
    retry: "重试",
    loading: "加载中...",
    shareRow: "{{name}} - {{role}}",
    noOtherUsers: "没有其他已注册的用户可以共享",
    shareWithLabel: "共享给",
    userOnline: "在线 - {{name}}",
    userOffline: "离线 - {{name}}",
    roleLabel: "角色",
    shareCta: "共享",
  },

  permissionPrompt: {
    title: "权限请求",
    body: "请求权限：{{tool}}",
    approvedBy: "已由 {{name}} 批准",
    deniedBy: "已由 {{name}} 拒绝",
    withdrawn: "已撤回——{{reason}}",
    sending: "发送中…",
    allow: "允许",
    deny: "拒绝",
  },
};

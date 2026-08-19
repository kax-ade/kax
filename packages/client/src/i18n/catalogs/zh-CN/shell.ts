/** shell strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const shell = {
  panelStrip: {
    toggleAria: "终端",
    label: "终端",
    labelWithCount: "终端（{{count}}）",
    tabAria: "终端 {{name}}",
    newTerminal: "新建终端",
    newTerminalAria: "新建终端",
    killTerminal: "结束终端",
    closeTerminalAria: "关闭终端",
    refusedAria: "终端被拒绝",
    emptyState: "还没有终端。“新建终端”会在此项目目录中打开一个 shell —— 是普通的 shell，不是智能体的。",
  },
  terminalView: {
    truncatedAria: "终端输出被截断",
    truncated: "较早的输出已被丢弃 —— 此屏从守护进程仍保留的内容开始。",
    readOnlyAria: "终端只读",
    readOnly: "另一个视图正持有此终端的键盘。",
    takeKeyboard: "接管键盘",
    frameAria: "终端",
    failedAria: "终端启动失败",
    failed: "无法启动终端：{{reason}}",
  },
};

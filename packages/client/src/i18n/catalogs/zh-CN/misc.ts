/** misc strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const misc = {
  replyCommand: {
    "queuedResult": "命令结果",
    "limit": "命令历史记录已满。请重启守护进程并重新加载应用以清除记录。",
    "notSent": "请求未发送。请重新连接以检查命令状态。",
    "noAck": "守护进程尚未确认此命令。请先检查状态，再决定是否再次运行。",

    "result": "已发送给智能体的命令结果",
    "run": "运行",
    "again": "再次运行",
    "stop": "停止",
    "terminal": "打开终端",
    "check": "检查状态",
    "pending": "正在等待守护进程…",
    "running": "运行中",
    "stopped": "已停止",
    "exited": "已退出（{{code}}）",
    "output": "命令输出",
    "runHint": "使用主机默认 shell 在会话文件夹中运行此命令",
    "terminalFailed": "无法打开终端。仍可在回复下方查看命令输出。"
},
  codeBlock: {
    languageCode: "代码",
    copy: "复制",
    copyAria: "复制代码",
    copying: "正在复制…",
    copied: "已复制",
    failed: "无法复制。请选中代码自行复制。",
  },
  previewEmpty: {
    noFileOpen: "未打开文件",
    filesAppearHere: "从对话中打开的文件会显示在这里。",
    chooseFile: "选择文件...",
    needChat: "请先打开一个对话，这样才有可浏览的机器。",
  },
  diffSummary: {
    unknownAria: "文件状态未知",
    unknown: "此工作树尚无文件状态。守护进程会在工作树变化时上报；在那之前，此标签页无法判断是否存在改动。",
    clean: "没有改动 —— 工作树是干净的。",
    entryAria: "{{status}} {{path}}",
  },
  diagnostics: {
    open: "复制诊断信息",
    preface:
      "以下就是将被复制的内容，你可以直接编辑。常见形式的令牌和主目录下的路径已被遮盖，但遮盖并不完美：请通读一遍，删除你不想公开的内容。CADRE 自身从不发送这些信息。",
    previewAria: "诊断信息",
    copy: "复制",
    refresh: "刷新：有更新的信息",
    close: "关闭",
    copied: "已复制。请粘贴到你的问题报告中。",
    copyFailed: "无法复制。请选中上面的文字自行复制。",
    engineNotRunning: "未运行",
    engineUnavailable: "此平台没有本地引擎",
    logUnavailable: "不可用：请运行 `cadre daemon logs --lines 50` 并粘贴输出",
    logLoading: "加载中...",
    logFailed: "无法读取（{{reason}}）：请运行 `cadre daemon logs --lines 50` 并粘贴输出",
    engineFromBoundary: "此处未读取：请查看 设置 → 关于，或运行 `cadre --version`",
  },
  errorBoundary: {
    // See the English file: `{{label}}` arrives as English prose from the call site.
    defaultLabel: "应用",
    failedAria: "{{label}} 渲染失败",
    failed: "{{label}} 中有内容渲染失败。",
    tryAgain: "重试",
    reload: "重新加载",
  },
  dialog: {
    close: "关闭",
  },
};

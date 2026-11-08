/** misc strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const misc = {
  codeBlock: {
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

/** misc strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const misc = {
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

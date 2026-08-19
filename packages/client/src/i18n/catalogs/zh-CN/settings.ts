/** settings strings, Simplified Chinese. Shape is enforced against `en` by catalogs/zh-CN/index.ts. */
export const settings = {
  appearance: {
    theme: "主题",
    themeAria: "主题",
    mode: "模式",
    modeLight: "浅色",
    modeDark: "深色",
    modeSystem: "跟随系统",
    fonts: "字体",
    fontDisplay: "标题",
    fontBody: "正文",
    fontMono: "等宽",
    // No space before "字体": Chinese sets no space between a modifier and its noun, so this is a
    // deliberate difference from the English "{{role}} font" rather than a dropped space.
    fontAria: "{{role}}字体",
    exportTheme: "导出主题",
    language: "语言",
    languageAria: "语言",
  },
  modal: {
    title: "设置",
    navAria: "设置分区",
    closeAria: "关闭设置",
    appearance: "外观",
    connection: "连接",
    account: "账户",
    keybindings: "快捷键",
    about: "关于",
  },
  connection: {
    daemonUrl: "守护进程地址",
    daemonUrlAria: "守护进程地址",
    applyOnNextConnect: "更改将在下次连接时生效。",
    displayName: "显示名称",
    displayNameAria: "显示名称",
    // Full-width colon: Chinese punctuation, not the ASCII one the English value carries.
    status: "状态：",
    transport: "传输：",
    transportP2p: "P2P",
    transportRelay: "中继",
    transportDirect: "直连",
    transportUnknown: "-",
  },
  about: {
    tagline: "面向 Claude Code / Codex 的多智能体、多机器、多人协作控制平面。",
    version: "版本",
    connection: "连接",
  },
  keybindings: {
    navBack: "后退",
    navForward: "前进",
    rejection: "该按键会输入文本。请加上 Ctrl、Alt 或 Meta —— 单独的按键会被从所有文本框中夺走。",
    listeningAria: "为{{label}}按下按键",
    rebindAria: "重新绑定{{label}}，当前为 {{combo}}",
    pressKeys: "请按下按键...",
    resetDefaults: "恢复默认",
  },
};

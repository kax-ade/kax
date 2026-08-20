import type { Catalog } from "../en/index.js";

export const machine: Catalog["machine"] = {
  settings: {
    title: "机器设置",
    navAria: "机器设置分区",
    closeAria: "关闭机器设置",
    folders: "本地文件夹",
  },

  folders: {
    lead: "你在 {{machine}} 上使用的文件夹。",

    registeredHeading: "已登记",
    registeredEmpty: "这台机器上还没有登记任何文件夹。",
    remove: "移除",
    removeAria: "不再跟踪 {{path}}",

    discoveredHeading: "已发现",
    discoveredLead: "这些文件夹里有正在运行的会话，但还没有任何项目声明它们。",
    discoveredEmpty: "所有有会话在跑的文件夹都已登记。",
    add: "添加",
    addAria: "登记 {{path}}",
    // `_one` 在 zh-CN 永远不会被选中，但目录形状是逐键匹配的，所以两种形式都要在。
    sessionCount_one: "{{count}} 个会话",
    sessionCount_other: "{{count}} 个会话",

    browse: "浏览…",
    browseHint: "登记这台机器上的任意文件夹，无论里面是否有会话在跑。",
    alreadyRegistered: "{{path}} 已经登记在这里了。",
    addFailed: "{{path}} 未能登记：{{message}}",
  },
};

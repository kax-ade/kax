import type { Catalog } from "../en/index.js";

export const machine: Catalog["machine"] = {
  settings: {
    title: "机器设置",
    navAria: "机器设置分区",
    closeAria: "关闭机器设置",
    folders: "本地文件夹",
    models: "模型",
    permissions: "权限",
    readOnly: "你对这台机器只有只读权限，因此无法在这里修改它的设置。",
    noAccess: "你无权访问这台机器，因此这里的任何内容都无法修改。",
  },

  access: {
    write: "你可以在这台机器上运行和输入",
    read: "你只能查看这台机器，不能输入",
    none: "你无权访问这台机器",
    noneBadge: "无权访问",
  },

  permissions: {
    lead: "谁可以使用 {{machine}}，以及可以做什么。",
    loading: "正在读取这台机器的权限……",
    loadFailed: "无法读取权限：{{message}}",
    retry: "重试",
    notOwner: "只有这台机器的所有者才能查看或修改它的权限。",
    localOnly: "这台机器不在服务器上，因此没有其他人可以共享。",

    rolesHeading: "工作区角色",
    rolesLead: "这台机器所在工作区中，每个角色在这里可以做什么。",
    rolesNoWorkspace: "这台机器不属于任何工作区，因此角色在这里不授予任何权限。请在下方按人名授予访问权限。",
    roleAria: "{{role}} 角色的权限",
    roleOwner: "所有者",
    roleAdmin: "管理员",
    roleMember: "成员",
    roleViewer: "查看者",

    peopleHeading: "成员",
    peopleLead: "每个人取角色权限与个人权限中较高的一个——但“禁止访问”优先。",
    peopleEmpty: "这里没有其他人可以授予访问权限。",
    personAria: "{{name}} 的权限",
    notAMember: "不在此工作区中",
    effective: "→ {{permission}}",
    ownerNote: "这台机器的所有者始终拥有完全访问权限，不在列表中。",

    none: "禁止访问",
    read: "只读",
    write: "读写",
    inherit: "使用角色权限",

    saveFailed: "该修改未保存：{{message}}",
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
    // daemon 登记的是仓库根目录，而不是传给它的那个文件夹，所以选中一个已登记仓库的子目录其实什么都不会变。
    belongsToRegistered: "{{path}} 属于 {{name}}（{{root}}），它已经登记过了。",
    registeredRoot: "已登记 {{name}}（{{root}}），也就是包含 {{path}} 的那个仓库。",
  },

  models: {
    lead: "在 {{machine}} 上可以用来启动各个 agent 的模型。",

    loading: "正在读取这台机器的模型列表……",
    readFailed: "读取这台机器的模型列表失败：{{message}}",
    readFailedHint: "早于该功能的 daemon 不会回应这个命令，升级 daemon 可能就能解决。",
    retry: "重试",
    offline: "{{machine}} 处于离线状态，无法读取或修改它的模型列表。",

    vendorHeading: "来自 {{vendor}}",
    // “缺失”不等于“为空”：厂商列表是从真实会话的 initialize 回应里采集的，还没启动过就无话可说。
    vendorUnknown: "还没有采集到。{{vendor}} 会在会话启动时报告自己的模型，第一次启动之后这里就会填上。",
    vendorNever: "CADRE 读不到 Gemini 的模型列表：agent 确实发了，但协议库在 CADRE 看到之前就把它丢掉了。请在下面自行添加要用的 id。",
    vendorBadge: "来自 {{vendor}}",

    customHeading: "你添加的",
    customEmpty: "还没有为 {{vendor}} 添加自己的 id。",
    customLead: "你添加的 id 保存在这台机器的配置里、由它的 daemon 写入，重启后依然保留。",
    addPlaceholder: "模型 id",
    add: "添加",
    addAria: "添加一个 {{vendor}} 模型 id",
    addSubmitAria: "提交这个 {{vendor}} 模型 id",
    remove: "移除",
    removeAria: "把 {{id}} 从 {{vendor}} 中移除",
    duplicate: "{{id}} 已经在 {{vendor}} 的列表里了。",
    writeFailed: "更改未能保存：{{message}}",
  },
};

/** workspace strings, zh-CN. Shape is checked against `en` by the `: Catalog` annotation on the index. */
export const workspace = {
  nav: {
    regionAria: "工作区",
    search: "搜索",
    settings: "设置",
    members: "成员",
  },
  page: {
    searchTitle: "搜索所有对话",
    settingsTitle: "工作区设置",
    membersTitle: "成员",
    backAria: "返回对话",
    backToSettingsAria: "返回工作区设置",
  },
  section: {
    general: "常规",
    invite: "邀请",
    connection: "连接",
    machines: "机器",
  },
  members: {
    title: "{{workspace}} 的成员",
    can: "可以",
    machines: "机器",
    machinesUnknown_one: "这里不显示你不拥有的 1 台机器上的访问权限——只有机器的所有者才能查看谁可以访问它。",
    machinesUnknown_other: "这里不显示你不拥有的 {{count}} 台机器上的访问权限——只有机器的所有者才能查看谁可以访问它。",
    machinesUnreadable_one:
      "有 1 台机器暂时无法读取，因此未显示其访问权限。",
    machinesUnreadable_other:
      "有 {{count}} 台机器暂时无法读取，因此未显示其访问权限。",
    machinesNone: "你拥有的机器都无法访问",
  },
  roles: {
    everything: "此工作区内的全部操作",
    rename: "重命名工作区",
    invite: "邀请他人",
    manageMembers: "管理成员",
    startSessions: "创建并加入会话",
    readOnly: "仅可查看会话",
  },
};

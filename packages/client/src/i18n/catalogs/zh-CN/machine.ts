import type { Catalog } from "../en/index.js";

export const machine: Catalog["machine"] = {
  settings: {
    title: "机器设置",
    pageTitle: "机器设置 — {{machine}}",
    navAria: "机器设置分区",
    closeAria: "关闭机器设置",
    general: "常规",
    nameLabel: "本工作区中的名称",
    nameAria: "机器名称",
    rename: "重命名",
    renameAria: "重命名机器",
    renameSaved: "已重命名。",
    renameErrorAria: "重命名错误",
    renameDenied: "只有机器的所有者和本工作区的管理员可以重命名它。",
    renameUnsupported: "此中继版本过旧，尚不支持重命名机器。请升级中继后再试。",
    renameLocal: "机器名称保存在其注册的中继上，而当前窗口直连守护进程。",
    defaultNameLabel: "机器自身的名称",
    defaultNameAria: "默认机器名称",
    defaultNameSave: "保存",
    defaultNameSaveAria: "保存默认机器名称",
    defaultNameSaved: "已保存。",
    defaultNameErrorAria: "机器名称错误",
    defaultNameHint: "在所有尚未为这台机器改名的工作区中生效。清空后，那些名称将保持不变。",
    defaultNameDenied: "只有机器的所有者可以更改它自身的名称。",
    resetName: "恢复默认",
    resetNameAria: "将机器名称恢复为默认值",
    nameHintFollowing: "正在沿用这台机器自己的名称（{{default}}）。在此重命名只会覆盖本工作区的显示。",
    nameHintOverridden: "这是本工作区自己的名称。机器自称 {{default}}；恢复默认即可重新沿用。",
    nameHintUnknown: "在此重命名只会改变本工作区对这台机器的称呼，不影响其他任何地方。",
    view: "显示",
    providers: "供应方",
    providerCrumb: "供应方 · {{vendor}}",
    permissions: "权限",
    node: "Node.js",
    readOnly: "你对这台机器只有只读权限，因此无法在这里修改它的设置。",
    noAccess: "你无权访问这台机器，因此这里的任何内容都无法修改。",
    accessUnknown: "CADRE 还无法确认你在这台机器上可以做什么，因此在确认之前，这里的设置为只读。",
    accessRetry: "重新检查",
    accessChecking: "正在确认你在这台机器上可以做什么……",
  },

  access: {
    write: "你可以在这台机器上运行和输入",
    read: "你只能查看这台机器，不能输入",
    none: "你无权访问这台机器",
    noneBadge: "无权访问",
  },

  sharing: {
    startAria: "将这台机器共享给你的工作区",
    stopAria: "停止将这台机器共享给你的工作区",
    startTitle: "私有——只有你能看到这台机器。点击以共享给你的工作区。",
    stopTitle: "已共享给你的工作区。点击以改为私有。",

    heading: "共享",
    lead: "关闭时，除你之外没有人能看到或使用 {{machine}}——无论下面的角色如何设置。",
    label: "共享这台机器",
    off: "未共享。只有你能看到这台机器。",
    on: "已共享。下面的角色决定每个人可以做什么。",
    saveFailed: "无法保存共享设置：{{message}}",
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
    heading: "本地文件夹",
    lead: "你在 {{machine}} 上使用的文件夹。",

    registeredEmpty: "这台机器上还没有登记任何文件夹。",
    remove: "移除",
    removeAria: "不再跟踪 {{path}}",
    checkoutNotRetracted: "文件夹已从本机移除，但工作区仍在列表中保留它。下次移除时会一并清除。",

    browse: "浏览…",
    detected: "从已检测到的文件夹中选择…",
    detectedNone: "所有有会话在跑的文件夹都已登记。",
    addHint: "浏览到某个文件夹来登记它，或者从会话已经运行过的文件夹里挑一个。",

    detectedTitle: "{{machine}} 上检测到的文件夹",
    detectedLead: "这些文件夹里运行过会话，但还没有任何项目声明它们。",
    detectedNoMatch: "没有检测到的文件夹匹配“{{query}}”。",
    filterAria: "筛选检测到的文件夹",
    filterPlaceholder: "按名称或路径筛选",
    sortAria: "检测到的文件夹的排序方式",
    sortSessions: "会话数",
    sortRecent: "最近使用",
    sortName: "名称",
    groupAria: "检测到的文件夹的分组方式",
    groupNone: "不分组",
    groupLocation: "位置",
    groupParent: "上级文件夹",
    // `_one` 在 zh-CN 永远不会被选中，但目录形状是逐键匹配的，所以两种形式都要在。
    folderCount_one: "{{count}} 个文件夹",
    folderCount_other: "{{count}} 个文件夹",
    done: "完成",
    add: "添加",
    addAria: "登记 {{path}}",
    sessionCount_one: "{{count}} 个会话",
    sessionCount_other: "{{count}} 个会话",
    lastUsed: "上次使用：{{when}}",
    alreadyRegistered: "{{path}} 已经登记在这里了。",
    addFailed: "{{path}} 未能登记：{{message}}",
    // daemon 登记的是仓库根目录，而不是传给它的那个文件夹，所以选中一个已登记仓库的子目录其实什么都不会变。
    belongsToRegistered: "{{path}} 属于 {{name}}（{{root}}），它已经登记过了。",
    registeredRoot: "已登记 {{name}}（{{root}}），也就是包含 {{path}} 的那个仓库。",
  },

  providers: {
    lead: "{{machine}} 如何登录各个 agent，以及可以用哪些模型启动它们。",

    loading: "正在读取这台机器的供应方配置……",
    readFailed: "读取这台机器的供应方配置失败：{{message}}",
    readFailedHint: "早于该功能的 daemon 不会回应这个命令，升级 daemon 可能就能解决。",
    retry: "重试",
    offline: "{{machine}} 处于离线状态，无法读取或修改它的供应方配置。",

    executable: {
      heading: "命令",
      notFound: "CADRE 在这台机器上找不到 {{vendor}}。",
      version: "v{{version}}",
    },


    auth: {
      heading: "认证方式",

      // 这一块回答的问题变了：以前它写作“{{vendor}} 现有的配置”，却不管下面选了哪种模式，
      // 一律显示厂商命令行自己的登录身份——只有在“OAuth / CLI 登录”这一种模式下两者才一致。
      // 现在它跟随所选模式：CLI 登录显示 OAuth 账号，设置文件显示该文件里的接入地址和密钥有无，
      // CADRE 配置显示选中的配置档。若所选模式什么也不提供，就先说明，再显示真正会被回退到的登录。
      activeHeading: "{{vendor}} 会话将使用的凭据",
      activeAria: "{{vendor}} 会话将使用的凭据",
      activeSuppliesNothing: "这种模式在这台机器上什么也不提供，因此 {{vendor}} 会话会回退到它自己的命令行登录身份：",
      activeUnknownMode: "这台机器使用的模式是当前版本的 CADRE 不认识的，因此无法说明 {{vendor}} 会话将使用什么。升级这个应用可能就能解决。",
      activeSettingsFileUnknown: "这台机器的 daemon 不会报告 {{vendor}} 的设置文件会提供什么。",
      keyProfile: "配置档",
      // 只报告密钥是否存在，从来不是它的值——协议里根本没有能承载它的字段。
      keyCredential: "密钥",
      credentialPresent: "已保存在这台机器上，并会交给会话",
      credentialNone: "没有，因此不提供任何密钥",
      endpointDefault: "未设置，因此使用 {{vendor}} 自己的默认地址",

      referencePath: "读取自 {{path}}——CADRE 从不写入它。",
      // 中文没有单复数区分，两种形式相同；键必须同时存在，否则 i18next 找不到复数形式。
      settingsFilePath_one: "读取自 {{paths}}——CADRE 从不写入它。",
      settingsFilePath_other: "读取自 {{paths}}——CADRE 从不写入它们。",
      referenceEmpty: "在这台机器上没有找到 {{vendor}} 自己的配置。",
      referenceUnreadable: "读不到 {{vendor}} 自己的配置：{{detail}}",
      test: "测试",
      testRunning: "正在向 {{vendor}} 发送测试消息…",
      testUntested: "尚未测试。",
      testPass: "通过 {{route}} 的测试消息成功 · {{at}}",
      testFail: "通过 {{route}} 的测试消息失败 — {{reason}}",
      testUnsupported: "这台机器的 daemon 版本过旧，无法测试供应商。",
      testFailed: "无法测试 {{vendor}}：{{detail}}",
      referenceNone: "CADRE 不读取 Gemini 自己的任何配置，所以这里没有可显示的内容。",
      referenceUnknown: "这台机器的 daemon 不会报告 {{vendor}} 的现有配置。",

      keyAccountEmail: "登录账号",
      keyAccountName: "姓名",
      keyAccountOrganization: "组织",
      keyProviderName: "供应方",
      keyProviderBaseUrl: "接入地址",
      // 只是环境变量的**名字**，从来不是它的值。
      keyProviderEnvKey: "密钥读取自",

      modeHeading: "会话如何认证",
      modeAria: "{{vendor}} 会话的认证方式",
      modeSettingsFile: "设置文件",
      // 兜底文案，用于早于“设置文件报告”的 daemon：路径只有机器自己知道，客户端猜一个会说谎。
      modeSettingsFileHint: "CADRE 从 {{vendor}} 自己的设置文件里读出的凭据。只有接入地址和密钥会被传给会话，文件里的其余内容一律不生效；CADRE 也从不写入它。",
      // 同一句话，但**点明是哪个文件**——这才是能让人去核对的版本。Claude 的这个文件不是上面那块
      // 显示的 ~/.claude.json，而是 ~/.claude/settings.json；Codex 的凭据则分散在两个文件里。
      modeSettingsFileHintAt_one: "CADRE 从 {{vendor}} 自己的设置文件 {{paths}} 里读出的凭据。只有接入地址和密钥会被传给会话，文件里的其余内容一律不生效；CADRE 也从不写入它。",
      modeSettingsFileHintAt_other: "CADRE 从 {{vendor}} 自己的设置文件 {{paths}} 里读出的凭据。只有接入地址和密钥会被传给会话，这些文件里的其余内容一律不生效；CADRE 也从不写入它们。",
      modeSettingsFileNone: "CADRE 不读取 Gemini 的任何自有配置，所以没有可供取凭据的文件。",
      modeCli: "OAuth / CLI 登录",
      modeCliHint: "{{vendor}} 自己的命令行当前登录的身份，CADRE 不提供任何凭据。",
      modeProfile: "CADRE 配置",
      modeProfileHint: "由 CADRE 而不是 {{vendor}} 保存的接入地址和令牌。",
      modeProfileNeedsOne: "请先在下面添加一个配置档。",
      modeUnknown: "由更新版本的 CADRE 设定（{{mode}}）",

      profilesHeading: "CADRE 配置档",
      profilesEmpty: "还没有为 {{vendor}} 建立配置档。",
      profilesLead: "一个配置档固定一个接入地址和一个令牌。某个 id 能否使用取决于接入地址而不是这台机器，所以每个配置档都自带一份列表。",
      selectAria: "为 {{vendor}} 使用 {{name}} 配置档",
      tokenSet: "已保存令牌",
      tokenMissing: "没有令牌",
      profileModels: "模型：{{models}}",
      profileModelsNone: "未列出模型",
      remove: "移除",
      removeAria: "把 {{name}} 配置档从 {{vendor}} 中移除",

      discover: "询问接入地址",
      discoverAria: "询问 {{name}} 的接入地址提供哪些模型",
      discovering: "询问中…",
      discoverNeedsUrl: "请先为该配置档填写接入地址——现在没有可询问的对象。",
      discoverLead:
        "“询问接入地址”会让 {{machine}} 用该配置档保存的令牌，向上面那个地址索取模型列表。返回的只是该地址自己的说法：既不保证列出的 id 一定可用，也不代表没列出的 id 一定不可用。",
      discovered_one: "{{endpoint}} 报告 1 个模型 id。",
      discovered_other: "{{endpoint}} 报告 {{count}} 个模型 id。",
      discoveredTruncated: "{{endpoint}} 报告 {{reported}} 个模型 id，其中前 {{count}} 个能放进一个配置档。",
      discoverFailed: "什么都没有保存：{{message}}",

      addHeading: "添加配置档",
      openFormAria: "展开添加 {{vendor}} 配置档的表单",
      nameLabel: "名称",
      namePlaceholder: "工作代理",
      baseUrlLabel: "接入地址",
      baseUrlPlaceholder: "https://…/v1",
      tokenLabel: "令牌",
      tokenPlaceholder: "只保存在这台机器上",
      tokenHint: "保存在这台机器自己的配置里，绝不会回传给任何客户端，包括当前这个。",
      modelsLabel: "模型 id",
      modelsPlaceholder: "claude-fable-5, claude-sonnet-5",
      modelsHint: "用逗号分隔——填这个接入地址实际提供的模型。",
      add: "添加配置档",
      addAria: "添加一个 {{vendor}} 配置档",
      duplicate: "{{vendor}} 已经有一个叫 {{name}} 的配置档了。",
      nameRequired: "配置档需要一个名称。",

      settingsFileInUse: "已生效：此后启动的 {{vendor}} 会话会从 {{vendor}} 自己的设置文件取上面列出的凭据。只有它们会跨过来——文件里的权限、钩子等全部被忽略，因此它们无法改变工具被允许做什么。",
      inUse: "已生效：此后启动的 {{vendor}} 会话都会按上面所示、使用选中的配置档认证。它保存的内容只交给 {{vendor}} 自己的进程，终端永远拿不到；已在运行的会话仍沿用启动时的设置。",
      saveFailed: "这项更改未能保存：{{message}}",
    },

    models: {
      heading: "模型",
      refresh: "刷新",
      refreshing: "正在刷新……",
      refreshWhy:
        "请这台机器重新读取 {{vendor}} 的模型列表。为此会短暂启动 {{vendor}}——在更新它之后很有用，"
        + "因为更新会让 CADRE 原有的列表作废。",
      lead: "在 {{machine}} 上可以用来启动 {{vendor}} 的 id。",
      notValidated: "这里的内容都没有对上面的接入地址做过校验。即使是厂商列出的 id，也可能在真正发起一轮对话时被拒绝。",

      // 一行一个**模型**，而不是一行一个 id 字符串：`sonnet`、`sonnet[1m]` 和内置的
      // `claude-sonnet-5` 是同一个模型的三种写法，所以合成一行、按来源打标签。
      offeredHeading: "这台机器提供的模型",
      vendorBadge: "来自 {{vendor}}",
      floorBadge: "内置",
      floorLead: "标为“内置”的条目随 CADRE 一起发布，只在 {{vendor}} 还没有在这里报告自己的列表之前有效。",
      // `[1m]` 是修饰符而不是模型：CLI 为 sonnet 提供了 `sonnet[1m]`，却没有 `haiku[1m]`。
      longContextBadge: "1M",
      longContextTitle: "{{vendor}} 也提供这个模型的 100 万 token 上下文版本。",

      harvestNever: "还没有采集到。{{vendor}} 会在会话启动时报告自己的模型，第一次启动之后这里就会填上。",
      harvestTimedOut: "CADRE 向 {{vendor}} 询问过模型列表但没有及时得到回应，所以下面是回退列表，而不是 {{vendor}} 自己的列表。",
      harvestEmpty: "{{vendor}} 的回应里没有列出任何模型，所以下面是回退列表，而不是它自己的列表。",
      harvestVendorError: "{{vendor}} 返回了错误，所以下面是回退列表，而不是它自己的列表。",
      harvestOther: "上一次读取 {{vendor}} 模型列表失败（{{outcome}}），所以下面是回退列表，而不是它自己的列表。",
      harvestUnsupported: "CADRE 读不到 Gemini 的模型列表：agent 确实发了，但协议库在 CADRE 看到之前就把它丢掉了。请在下面自行添加要用的 id。",
      harvestUnknown: "这台机器的 daemon 不会说明它是否读取过 {{vendor}} 的列表。",
      harvestDetail: "它给出的说明：{{detail}}",

      /** 机器默认模型：模型选择器没选时最终落到的那一个。措辞只说“配置成什么”，不承诺“一定可用”。 */
      defaultHeading: "默认模型",
      defaultNone: "由 {{vendor}} 自己决定",
      defaultAria: "这台机器启动 {{vendor}} 时使用的模型",
      defaultOption: "{{label}} — {{id}}",
      defaultUnknown: "{{id}}（这里已不再提供）",
      defaultHintNone: "{{machine}} 会按 {{vendor}} 自己的配置来启动它。要替它选一个，就在上面挑一个模型。",
      defaultHint: "在 {{machine}} 上启动、且自己没有指定模型的每一个 {{vendor}} 会话都会用它——包括从终端启动的，以及共用这台机器的其他人启动的。没有任何环节验证过这台机器能提供该模型。",

      customHeading: "你添加的",
      customEmpty: "还没有为 {{vendor}} 添加自己的 id。",
      customLead: "你添加的 id 保存在这台机器的配置里、由它的 daemon 写入，重启后依然保留。",
      addPlaceholder: "模型 id",
      addNamePlaceholder: "名称（可选）",
      addNameAria: "为这个 {{vendor}} 模型取的名字",
      add: "添加",
      addAria: "添加一个 {{vendor}} 模型 id",
      addSubmitAria: "提交这个 {{vendor}} 模型 id",
      remove: "移除",
      removeAria: "把 {{id}} 从 {{vendor}} 中移除",
      duplicate: "{{id}} 已经在 {{vendor}} 的列表里了。",
      writeFailed: "更改未能保存：{{message}}",
    },
  },
};

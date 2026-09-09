import type { CloudGame, Reply, State } from "./contract.js";

type Bridge = { connect(): Promise<void>; call(method: string, params?: unknown): Promise<unknown>; dispose(): void };
const phases: Record<string, string> = { idle: "准备同步", snapshot: "准备源码", downloading: "下载云端修改", merging: "合并源码", conflicts: "等待解决冲突", building: "构建试玩", capturing: "截取实机画面", binding: "创建私有游戏", uploading: "上传文件", finalizing: "登记版本", applying: "写回本地", ready: "同步完成", interrupted: "需要处理", cancelled: "已取消" };
class StaleResponse extends Error {}
export class SyncView {
  private timer?: ReturnType<typeof setTimeout>;
  private authTimer?: ReturnType<typeof setTimeout>;
  private clockTimer?: ReturnType<typeof setInterval>;
  private state?: State;
  private disposed = false;
  private active = false;
  private localizing = false;
  private localizationRequest = 0;
  private accountKey?: string;
  private statusRequest = 0;
  private appliedStatusRequest = 0;
  private changesPending = false;
  private pollError = "";
  private viewGeneration = 0;
  private checked = false;
  private localChanges = 0;
  private cloudChanged = false;
  private cloudBusy = false;
  private sourcePush = false;
  private connected = false;
  private statusError?: string;
  private lastCheck = 0;
  private project = ".";
  private selecting = false;
  private directory = ".";
  private directoryRequest = 0;
  private directoryPurpose: "project" | "parent" = "project";
  private cloudRequest = 0;
  private games: CloudGame[] = [];
  private cloudIdentity?: { server: string; accountId: string };
  private root: HTMLElement;
  private bridge: Bridge;
  constructor(root: HTMLElement, bridge: Bridge) { this.root = root; this.bridge = bridge; }
  private el<T extends HTMLElement>(id: string): T { return this.root.querySelector(`#${id}`)!; }
  private notice(message: string) { this.el("notice").textContent = message; }
  private environment(server: unknown) {
    const url = String(server);
    const host = new URL(url).hostname;
    this.el("environment").textContent = host === "zero-staging.alayalab.ai" ? "Staging" : ["127.0.0.1", "localhost", "[::1]"].includes(host) ? "本地测试" : host === "zero.alayalab.ai" ? "Production" : host;
    this.el("environment").title = url;
  }
  private async call(method: string, params: Record<string, unknown> = {}): Promise<Reply> {
    const project = params.project ?? this.project;
    const generation = this.viewGeneration;
    const statusRequest = method === "status" ? ++this.statusRequest : 0;
    const response = await this.bridge.call(method, { project, ...params });
    if (this.disposed || generation !== this.viewGeneration) throw new StaleResponse();
    const binary = response as { encoding?: string; bytes?: ArrayBuffer };
    const envelope = (binary?.encoding === "json" && binary.bytes instanceof ArrayBuffer
      ? JSON.parse(new TextDecoder().decode(binary.bytes)) : response) as { ok: boolean; value?: Reply; error?: { message: string } };
    if (!envelope.ok) throw new Error(envelope.error?.message ?? "插件请求失败");
    const result = envelope.value ?? {};
    if (statusRequest > this.appliedStatusRequest && !this.disposed) {
      this.appliedStatusRequest = statusRequest;
      this.statusError = typeof result.checkError === "string" ? result.checkError : undefined;
      if (this.statusError) {
        if (this.state) this.render(this.state, this.active);
        return result;
      }
      const accountKey = JSON.stringify([result.server, result.connected ? result.accountId : null]);
      if (this.localizing && this.accountKey !== undefined && this.accountKey !== accountKey) this.invalidateLocalization(result.connected ? "账号或环境已变化，已丢弃生成请求，请重试。" : "请先连接 Gear Zero，再重试生成。");
      if (this.accountKey !== undefined && this.accountKey !== accountKey) {
        ++this.viewGeneration; this.checked = false; this.changesPending = true;
      }
      this.accountKey = accountKey;
      this.connected = result.connected === true;
      this.sourcePush = result.sourcePush === true;
      this.environment(result.server);
      this.el("account").textContent = this.connected ? `已连接：${result.name ?? "Gear Zero"}` : "尚未连接账号";
      this.el("connect").hidden = this.connected;
      this.el("logout").hidden = !this.connected;
    }
    if (!this.disposed && !this.selecting && project === this.project && result.state) this.render(result.state, result.active ?? this.active);
    return result;
  }
  private async action(run: () => Promise<unknown>) {
    try { this.notice(""); await run(); } catch (error) { if (!(error instanceof StaleResponse)) this.notice(error instanceof Error ? error.message : String(error)); }
  }
  async start() {
    this.root.innerHTML = `<main>
      <header><div class="mark">↥</div><div><p class="eyebrow">GEAR ZERO</p><h1>代码同步</h1><p class="muted">同步到本地 · 推送到云端</p></div></header>
      <section class="account"><div><strong id="environment">正在连接插件…</strong><p id="account" class="muted">尚未连接账号</p></div><button id="connect">连接 Gear Zero</button><button id="logout" class="quiet">退出</button></section>
      <p id="device-code" role="status"></p>
      <section class="binding" aria-label="当前项目的云端关联"><div class="row"><label>项目目录<input id="project" value="." placeholder=". 或 games/my-game" /></label><button id="browse" aria-expanded="false" aria-controls="directory-picker">选择项目…</button><button id="room" disabled>打开云端项目</button></div><strong id="binding-name" hidden></strong><details><summary id="binding-status">项目关联详情</summary><p id="binding-detail" class="muted"></p></details></section>
      <section><div class="toolbar"><button id="cloud-open" aria-expanded="false" aria-controls="cloud-picker">从 Gear Zero 下载</button></div>
      <div id="cloud-picker" class="directory-picker" hidden>
        <h2><span>选择云端游戏</span></h2><p class="muted">下载有编辑权限的游戏源码，在本地继续开发。</p>
        <div class="row"><label>搜索游戏<input id="cloud-search" type="search" placeholder="输入游戏名称" /></label><button id="cloud-refresh">刷新列表</button></div>
        <p id="cloud-status" class="muted" role="status"></p><label>云端游戏<select id="cloud-games" size="5" aria-label="云端游戏"></select></label>
        <p id="cloud-detail" class="muted"></p>
        <div class="row"><label>下载到工作区内的父目录<input id="cloud-parent" value="." /></label><button id="cloud-browse">选择父目录…</button></div>
        <label>新目录名称<input id="cloud-name" maxlength="100" /></label>
        <div class="toolbar"><button id="cloud-download" class="primary" disabled>下载并关联</button><button id="cloud-close" class="quiet">收起</button></div>
      </div>
      <details id="configuration"><summary class="config-title">项目设置</summary>
      <div id="directory-picker" class="directory-picker" hidden role="group" aria-label="选择项目目录">
        <div class="toolbar"><button id="directory-root" class="quiet">工作区根目录</button><button id="directory-up" class="quiet">上一级</button></div>
        <p id="directory-path"></p><p id="directory-status" class="muted" role="status"></p><div id="directory-list"></div>
        <div class="toolbar"><button id="directory-select" class="primary" disabled>选择此目录</button><button id="directory-cancel" class="quiet">取消</button></div>
      </div>
      <div class="grid"><label>正式游戏名称<input id="title" maxlength="40" /></label><label>名称语言<select id="language"><option value="zh">简体中文</option><option value="en">English</option><option value="zh-Hant">繁體中文</option><option value="ja">日本語</option><option value="ko">한국어</option><option value="es">Español</option></select></label></div>
      <label>玩法简介<textarea id="description" maxlength="2000" rows="3"></textarea></label><details><summary>已知本地化名称</summary><p class="muted">根据正式中文名生成后，仍可编辑其他语言名称。</p><div class="toolbar"><button id="localize" disabled>根据中文名生成其他语言</button></div><p id="localize-status" class="muted" role="status" aria-live="polite"></p><div id="localized" class="grid">${[["zh", "简体中文"], ["en", "English"], ["zh-Hant", "繁體中文"], ["ja", "日本語"], ["ko", "한국어"], ["es", "Español"]].map(([code, label]) => `<label>${label}<input data-language="${code}" maxlength="40" /></label>`).join("")}</div></details><p class="muted">设置需明确保存。推送会保留云端已有名称。</p>
      <button id="configure">保存项目设置</button><button id="unbind" class="quiet">解除本地绑定</button></details></section>
      <section id="sync"><p id="changes" role="status" aria-live="polite">正在检查代码状态…</p><div class="toolbar"><button id="pull">① 同步云端修改</button><button id="upload" class="primary">② 推送到云端</button></div>
      <p id="notice" role="alert" aria-live="polite"></p><p id="connection-error" role="status"></p><p id="task-error" role="alert"></p><div id="progress" hidden><span id="phase">准备同步</span><button id="cancel" class="quiet">取消</button></div>
      <div id="progress-card" hidden><p id="upload-summary"></p><p id="progress-detail"></p><progress id="sync-progress" aria-label="当前阶段进度"></progress><p id="progress-timing" class="muted"></p><p id="progress-hint" class="muted"></p></div><div id="conflicts"></div>
      <details><summary>同步详情</summary><p id="version" class="muted"></p><details><summary id="file-summary">源码文件</summary><ul id="files"></ul></details><p class="muted">源码包含代码和资源，排除依赖缓存、凭据和构建产物。</p><details id="task-log"><summary>任务日志</summary><pre id="log" aria-live="polite"></pre></details><button id="recover" class="quiet" hidden>恢复中断的本地写回</button><button id="diagnostics" class="quiet">查看诊断信息</button><pre id="diagnostic-info" tabindex="0" hidden></pre></details></section>
      <footer>试玩与发布在云端项目中操作</footer></main>`;
    const on = (id: string, run: () => Promise<unknown>) => this.el<HTMLButtonElement>(id).onclick = () => { void this.action(run); };
    this.el("cloud-picker").after(this.el("directory-picker"));
    this.root.querySelector(".binding")!.after(this.el("sync"));
    on("connect", async () => { this.invalidateLocalization(); this.clearGames("连接后刷新游戏列表。"); const result = await this.call("auth.start"); this.el("device-code").textContent = `在浏览器输入设备码：${result.userCode}`; this.pollAuth(); });
    on("logout", async () => { this.invalidateLocalization(); this.clearGames("请先连接 Gear Zero。"); await this.call("auth.logout"); await this.call("status"); this.checked = false; if (this.state) this.render(this.state, false); });
    on("localize", () => this.localize());
    this.el<HTMLInputElement>("title").oninput = () => this.localizationControls();
    this.el<HTMLSelectElement>("language").onchange = () => this.localizationControls();
    on("cloud-open", async () => { this.el("cloud-picker").hidden = false; this.el("cloud-open").setAttribute("aria-expanded", "true"); await this.loadGames(); });
    on("cloud-close", async () => { this.clearGames(""); this.el("cloud-picker").hidden = true; this.el("cloud-open").setAttribute("aria-expanded", "false"); });
    on("cloud-refresh", () => this.loadGames());
    on("cloud-browse", async () => { this.directoryPurpose = "parent"; await this.browse(this.el<HTMLInputElement>("cloud-parent").value.trim() || "."); });
    on("cloud-download", () => this.download());
    this.el<HTMLInputElement>("cloud-search").oninput = () => this.renderGames();
    this.el<HTMLSelectElement>("cloud-games").onchange = () => this.selectGame();
    this.el<HTMLInputElement>("project").onchange = () => void this.action(() => this.inspect(this.el<HTMLInputElement>("project").value.trim() || "."));
    on("browse", async () => { this.directoryPurpose = "project"; await this.browse(this.project); });
    on("directory-root", () => this.browse("."));
    on("directory-up", () => this.browse(this.directory.split("/").slice(0, -1).join("/") || "."));
    on("directory-select", async () => { if (this.directoryPurpose === "parent") { this.el<HTMLInputElement>("cloud-parent").value = this.directory; this.closeBrowser(); } else await this.inspect(this.directory); });
    on("directory-cancel", async () => this.closeBrowser());
    on("configure", async () => {
      const result = await this.call("project.configure", { title: this.el<HTMLInputElement>("title").value,
        presentation: { title: this.el<HTMLInputElement>("title").value, language: this.el<HTMLSelectElement>("language").value, description: this.el<HTMLTextAreaElement>("description").value, localizedTitles: Object.fromEntries([...this.root.querySelectorAll<HTMLInputElement>("[data-language]")].filter(el => el.value.trim()).map(el => [el.dataset.language, el.value.trim()])) } });
      this.files(result); this.notice("项目设置已保存。");
    });
    on("upload", () => this.startTask("push")); on("pull", () => this.startTask("pull"));
    on("cancel", async () => { await this.call("task.cancel"); this.active = false; this.changesPending = true; if (this.state) this.render(this.state, false); });
    on("room", () => this.call("open.room"));
    on("diagnostics", async () => {
      const s = this.state;
      this.el("diagnostic-info").hidden = false;
      this.el("diagnostic-info").textContent = JSON.stringify({ project: this.project, server: s?.server, operation: s?.operation, serverJob: s?.serverJob, phase: s?.phase, serverStatus: s?.serverStatus, progress: s?.progress, lastCheckedAt: s?.lastCheckedAt, connectionError: s?.connectionError, localApplyStatus: s?.localApplyStatus }, null, 2);
      this.el("diagnostic-info").focus();
    });
    on("recover", async () => { await this.call("recover"); await this.startTask("resume"); });
    on("unbind", async () => { await this.call("project.unbind"); this.notice("本地绑定已解除，云端游戏保留。"); });
    await this.bridge.connect();
    await this.action(async () => {
      const status = await this.call("status");
      this.environment(status.server);
      this.el("account").textContent = status.checkError ? "暂时无法检查账号，连接恢复后会重试。" : status.connected ? `已连接：${status.name ?? "Gear Zero"}` : "尚未连接账号";
      try { await this.inspect(typeof status.selectedProject === "string" ? status.selectedProject : "."); }
      catch (error) { this.notice(`检查失败：${error instanceof Error ? error.message : String(error)}`); }
    });
    if (this.disposed) return;
    this.clockTimer = setInterval(() => this.renderProgress(), 1000);
    this.poll();
  }
  private async startTask(action: "push" | "pull" | "resume") {
    if (this.active || this.localizing || this.selecting) return;
    ++this.viewGeneration;
    this.active = true;
    if (this.state) this.render(this.state, true);
    try {
      const state = this.state;
      const retry = state && !["ready", "idle"].includes(state.phase) && (state.phase !== "cancelled" || (state.action === "download" && !state.head)) && (action === "push" ? ["push", "upload"].includes(state.action ?? "") : action === "pull" ? ["pull", "download"].includes(state.action ?? "") : true);
      if (["failed", "cancelled"].includes(state?.serverStatus ?? "")) { if (state?.serverJob) await this.call("task.cancel"); }
      else if (retry) action = "resume";
      await this.call("task.start", { action });
      this.checked = false; this.changesPending = true;
    } catch (error) {
      this.active = false;
      throw error;
    } finally { if (this.state) this.render(this.state, this.active); this.poll(); }
  }
  private invalidateLocalization(message = "") {
    ++this.localizationRequest;
    this.localizing = false;
    this.el("localize-status").textContent = message;
    if (this.state) this.render(this.state, this.active);
  }
  private localizationControls() {
    const title = this.el<HTMLInputElement>("title").value.trim();
    const chinese = this.el<HTMLSelectElement>("language").value === "zh";
    const zh = this.root.querySelector<HTMLInputElement>('[data-language="zh"]')!;
    zh.readOnly = chinese;
    if (chinese) zh.value = title;
    for (const input of this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("#title, #language, #description, [data-language]")) input.disabled = this.localizing || this.active || this.selecting;
    this.el<HTMLButtonElement>("localize").disabled = this.localizing || this.active || this.selecting || !chinese || !title || [...title].length > 40;
    this.el("localize").textContent = this.localizing ? "正在生成…" : "根据中文名生成其他语言";
  }
  private async localize() {
    if (this.el<HTMLButtonElement>("localize").disabled) return;
    const request = ++this.localizationRequest, project = this.project, server = this.state?.server;
    const title = this.el<HTMLInputElement>("title").value.trim();
    const description = this.el<HTMLTextAreaElement>("description").value.trim();
    const current = () => !this.disposed && request === this.localizationRequest && project === this.project && server === this.state?.server && !this.active && !this.selecting;
    this.localizing = true;
    if (this.state) this.render(this.state, this.active);
    this.el("localize-status").textContent = "正在根据中文名生成其他语言…";
    try {
      const identity = await this.call("status");
      if (!current()) return;
      if (identity.checkError) throw new Error(`检查失败：${identity.checkError}`);
      if (!identity.connected) throw new Error("请先连接 Gear Zero，再重试生成。");
      if (!identity.accountId || identity.server !== server) throw new Error("账号或环境已变化，请重新检查项目后重试。");
      const result = await this.call("presentation.localize", { title, description });
      if (!current()) return;
      const status = await this.call("status");
      if (!current()) return;
      if (status.checkError) throw new Error(`检查失败：${status.checkError}`);
      if (!status.connected || status.accountId !== identity.accountId || status.server !== identity.server) throw new Error("账号或环境已变化，已丢弃生成结果，请重试。");
      const inputs = [...this.root.querySelectorAll<HTMLInputElement>("[data-language]")];
      const titles = result.localizedTitles;
      if (!titles || inputs.some(input => {
        const value = titles[input.dataset.language!];
        return typeof value !== "string" || !value.trim() || [...value.trim()].length > 40;
      })) throw new Error("生成的名称不完整或无效，原内容已保留，请重试。");
      for (const input of inputs) input.value = input.dataset.language === "zh" ? title : titles[input.dataset.language!].trim();
      this.el("localize-status").textContent = "已生成五种语言名称，可继续编辑；请确认配置保存。云端已有名称会保留。";
    } catch (error) {
      if (current()) this.el("localize-status").textContent = `${error instanceof Error ? error.message : String(error)} 原内容已保留，可手动重试。`;
    } finally {
      if (!this.disposed && request === this.localizationRequest) {
        this.localizing = false;
        if (this.state) this.render(this.state, this.active);
      }
    }
  }
  private clearGames(message: string) {
    ++this.cloudRequest;
    this.games = []; this.cloudIdentity = undefined;
    this.el("cloud-games").replaceChildren(); this.el("cloud-detail").textContent = "";
    this.el<HTMLButtonElement>("cloud-download").disabled = true;
    this.el("cloud-status").textContent = message;
  }
  private async checkCloudIdentity() {
    const identity = this.cloudIdentity, request = this.cloudRequest;
    if (!identity) return;
    try {
      const status = await this.call("status");
      if (request !== this.cloudRequest || this.disposed) return;
      if (status.checkError) return;
      if (!status.connected || status.server !== identity.server || status.accountId !== identity.accountId) {
        this.clearGames("账号或环境已变化，请刷新游戏列表。");
        this.environment(status.server);
        this.el("account").textContent = status.connected ? `已连接：${status.name ?? "Gear Zero"}` : "尚未连接账号";
      }
    } catch (error) { if (!(error instanceof StaleResponse) && request === this.cloudRequest && !this.disposed) this.clearGames(error instanceof Error ? error.message : String(error)); }
  }
  private async loadGames() {
    if (this.active || this.selecting) return;
    this.clearGames("正在加载当前账号的游戏…");
    const request = this.cloudRequest;
    try {
      const result = await this.call("games.list");
      if (this.disposed || request !== this.cloudRequest) return;
      const status = await this.call("status");
      if (this.disposed || request !== this.cloudRequest) return;
      if (status.checkError) throw new Error(`检查失败：${status.checkError}`);
      this.environment(status.server);
      this.el("account").textContent = status.connected ? `已连接：${status.name ?? "Gear Zero"}` : "尚未连接账号";
      if (!status.connected || !result.accountId || status.accountId !== result.accountId || status.server !== result.server) throw new Error("账号或环境已变化，请刷新游戏列表。");
      if (!result.items || !result.server) throw new Error("当前服务器尚不支持游戏列表，请更新后重试。");
      this.cloudIdentity = { server: result.server, accountId: result.accountId };
      this.games = result.items;
      this.renderGames();
    } catch (error) {
      if (!(error instanceof StaleResponse) && !this.disposed && request === this.cloudRequest) this.clearGames(error instanceof Error ? error.message : String(error));
    }
  }
  private renderGames() {
    const search = this.el<HTMLInputElement>("cloud-search").value.trim().toLocaleLowerCase();
    const games = this.games.filter(game => game.title.toLocaleLowerCase().includes(search));
    const select = this.el<HTMLSelectElement>("cloud-games");
    select.replaceChildren();
    for (const game of games) {
      const option = this.root.ownerDocument.createElement("option");
      option.value = game.gameId;
      option.textContent = `${game.title} · ${game.engine === "godot" ? "Godot" : "Web"}${game.busy ? " · 云端忙碌" : !game.hasSource ? " · 暂无源码" : ""}`;
      select.append(option);
    }
    select.selectedIndex = -1;
    this.el("cloud-status").textContent = games.length ? `${games.length} 个游戏 · 请选择要下载的游戏` : this.games.length ? "没有匹配的游戏。" : "当前环境没有可编辑的游戏。";
    this.selectGame();
  }
  private selectGame(updateName = true) {
    const game = this.games.find(game => game.gameId === this.el<HTMLSelectElement>("cloud-games").value);
    this.el<HTMLButtonElement>("cloud-download").disabled = !game || !game.hasSource || game.busy || this.active || this.selecting || this.localizing || !this.cloudIdentity;
    this.el("cloud-detail").textContent = game ? `更新于 ${new Date(game.updatedAt).toLocaleString()}${game.busy ? " · 等待云端任务结束后刷新。" : !game.hasSource ? " · 完成一次云端开发后再下载。" : " · 下载后仍关联此游戏。"}` : "";
    if (game && updateName) this.el<HTMLInputElement>("cloud-name").value = `${game.title.normalize("NFKC").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "game"}-${game.gameId.slice(-8)}`;
  }
  private async download() {
    if (this.active || this.selecting || this.localizing || !this.cloudIdentity) return;
    const game = this.games.find(game => game.gameId === this.el<HTMLSelectElement>("cloud-games").value);
    if (!game || game.busy || !game.hasSource) return;
    const name = this.el<HTMLInputElement>("cloud-name").value.trim();
    if (!name || name === "." || name === ".." || /[\/\\]/.test(name)) throw new Error("请输入单个新目录名称。");
    const parent = this.el<HTMLInputElement>("cloud-parent").value.trim() || ".";
    const project = parent === "." ? name : `${parent}/${name}`;
    this.selecting = true; clearTimeout(this.timer);
    this.el<HTMLButtonElement>("cloud-download").disabled = true;
    if (this.state) this.render(this.state, this.active);
    try {
      const result = await this.call("task.start", { action: "download", project, gameId: game.gameId, ...this.cloudIdentity });
      if (this.disposed) return;
      if (!result.state) throw new Error("无法读取下载任务，请刷新项目状态。");
      this.project = project;
      this.el<HTMLInputElement>("project").value = project;
      this.el("cloud-picker").hidden = true; this.el("cloud-open").setAttribute("aria-expanded", "false");
      this.changesPending = true;
      this.render(result.state, result.active ?? true, true);
      this.notice("正在下载源码，完成后可在本地继续开发。");
    } finally {
      this.selecting = false;
      if (!this.disposed) { if (this.state) this.render(this.state, this.active); this.selectGame(false); this.poll(); }
    }
  }
  private closeBrowser() {
    ++this.directoryRequest;
    this.el("directory-picker").hidden = true;
    this.el("browse").setAttribute("aria-expanded", "false");
    this.el(this.directoryPurpose === "parent" ? "cloud-browse" : "browse").focus();
  }
  private async browse(path: string) {
    if (this.active || this.selecting) return;
    const request = ++this.directoryRequest;
    this.el("directory-picker").hidden = false;
    this.el("browse").setAttribute("aria-expanded", "true");
    this.el("directory-path").textContent = path === "." ? "工作区根目录" : path;
    this.el("directory-status").textContent = "正在读取目录…";
    this.el("directory-list").replaceChildren();
    for (const id of ["directory-select", "directory-up", "directory-root"]) this.el<HTMLButtonElement>(id).disabled = true;
    try {
      const result = await this.call("project.directories", { path });
      if (this.disposed || request !== this.directoryRequest) return;
      if (!result.directories) throw new Error("无法浏览目录，请更新 Gear Cadre 后重试。");
      this.directory = path;
      this.el("directory-status").textContent = result.truncated ? "仅显示前 1000 个目录，可手动输入项目路径。" : result.directories.length ? "打开文件夹后，点击“选择此目录”。" : "没有子目录，可以选择当前目录。";
      for (const name of result.directories) {
        const button = this.root.ownerDocument.createElement("button");
        button.textContent = `▸ ${name}`;
        button.onclick = () => void this.browse(path === "." ? name : `${path}/${name}`);
        this.el("directory-list").append(button);
      }
      this.el<HTMLButtonElement>("directory-select").disabled = false;
      this.el<HTMLButtonElement>("directory-up").disabled = path === ".";
      (this.el("directory-list").querySelector("button") ?? this.el("directory-select")).focus();
    } catch (error) {
      if (error instanceof StaleResponse || this.disposed || request !== this.directoryRequest) return;
      this.el("directory-status").textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (!this.disposed && request === this.directoryRequest) this.el<HTMLButtonElement>("directory-root").disabled = false;
    }
  }
  private async inspect(project: string) {
    if (this.active || this.selecting) return;
    this.invalidateLocalization();
    ++this.viewGeneration;
    this.checked = false;
    this.closeBrowser();
    this.selecting = true;
    clearTimeout(this.timer);
    if (this.state) this.render(this.state, this.active);
    try {
      const selected = await this.call("task.poll", { project });
      if (this.disposed) return;
      if (!selected.state) throw new Error("无法读取项目状态。");
      this.project = project;
      this.changesPending = false;
      this.render(selected.state, selected.active ?? false);
      this.el("files").replaceChildren();
      this.el("file-summary").textContent = "正在检查项目…";
      this.el("changes").textContent = "";
      if (this.active) return;
      const result = await this.call("project.inspect");
      if (this.disposed) return;
      if (result.state) this.render(result.state, result.active ?? false, !selected.state.presentation && !!result.state.presentation);
      this.files(result);
    } catch (error) {
      if (!this.disposed) this.el("file-summary").textContent = "检查项目后查看上传清单";
      throw error;
    } finally {
      this.selecting = false;
      if (!this.disposed) {
        this.el<HTMLInputElement>("project").value = this.project;
        if (this.state) this.render(this.state, this.active);
        this.poll();
      }
    }
  }
  private files(result: Reply) {
    if (!result.files) return;
    if (typeof result.localChanges === "number") {
      this.localChanges = result.localChanges; this.cloudChanged = result.cloudChanged === true; this.cloudBusy = result.cloudBusy === true;
      this.checked = true; this.lastCheck = Date.now();
      if (!this.statusError && !this.state?.error && this.el("notice").textContent?.startsWith("检查失败：")) this.notice("");
      if (this.state) this.render(this.state, this.active);
    }
    this.el("file-summary").textContent = `${result.files.length} 个源码文件 · ${(result.files.reduce((n, f) => n + f.size, 0) / 1024 / 1024).toFixed(1)} MiB`;
    const list = this.el("files"); list.replaceChildren();
    for (const file of result.files) { const li = this.root.ownerDocument.createElement("li"); li.textContent = `${file.path}  ·  ${(file.size / 1024).toFixed(1)} KiB`; list.append(li); }
  }
  private render(state: State, active: boolean, refreshConfig = false) {
    const changed = refreshConfig || this.state?.projectId !== state.projectId || (state.action === "download" && state.phase === "ready" && this.state?.phase !== "ready");
    if (this.localizing && (changed || state.server !== this.state?.server || active)) {
      ++this.localizationRequest; this.localizing = false;
      this.el("localize-status").textContent = "项目或环境状态已变化，已丢弃生成请求。";
    }
    if (this.cloudIdentity && state.server !== this.cloudIdentity.server) this.clearGames("环境已变化，请刷新游戏列表。");
    this.state = state; this.active = active;
    const binding = this.selecting ? undefined : state.binding;
    const pendingDownload = state.action === "download" && !state.head;
    this.el("binding-status").textContent = this.selecting ? "正在读取关联状态…" : binding ? pendingDownload ? "下载未完成 · 尚未完成关联" : "已关联 Gear Zero 游戏" : "未关联 Gear Zero 游戏";
    this.el("binding-name").hidden = !binding;
    this.el("binding-name").textContent = binding?.title || (binding ? "云端游戏名称待刷新" : "");
    this.el("binding-detail").textContent = this.selecting ? "" : binding ? `游戏 ID：${binding.gameId} · 本地目录：${this.project}${pendingDownload ? " · 请继续下载，完成后即可同步。" : ""}` : `本地目录：${this.project} · 下载已有游戏，或首次上传以创建云端游戏。`;
    if (changed) { this.el<HTMLInputElement>("title").value = state.presentation?.title ?? state.title; this.el<HTMLInputElement>("title").placeholder = state.titleHint || this.project.split("/").pop() || "请输入正式名称"; this.el<HTMLSelectElement>("language").value = state.presentation?.language ?? "zh"; this.el<HTMLTextAreaElement>("description").value = state.presentation?.description ?? ""; for (const el of this.root.querySelectorAll<HTMLInputElement>("[data-language]")) el.value = state.presentation?.localizedTitles[el.dataset.language!] ?? ""; }
    const phaseLabel = active ? state.log.at(-1) || "正在准备任务…" : phases[state.phase] ?? state.phase;
    if (this.el("phase").textContent !== phaseLabel) this.el("phase").textContent = phaseLabel;
    const pushedHead = state.lastPush?.head;
    this.el("version").textContent = `同步基线：${state.head?.slice(0, 9) ?? "尚未建立"}${pushedHead ? ` · 最近确认的源码提交：${pushedHead.slice(0, 9)}` : ""}${state.lastPush?.completedAt ? ` · 上次推送：${new Date(state.lastPush.completedAt * 1000).toLocaleString()}` : ""}`;
    this.el("log").textContent = state.log.join("\n");
    if (state.error) this.notice(state.action === "push" && state.serverStatus === "ready" ? `推送已确认，本地记录需要处理：${state.error}` : `${state.action === "push" || state.action === "upload" ? "推送" : "同步"}失败：${state.error}`);
    if (active && !this.el("directory-picker").hidden) this.closeBrowser();
    for (const id of ["project", "browse", "configure", "upload", "pull", "unbind", "cloud-open", "cloud-refresh", "cloud-games", "cloud-parent", "cloud-browse", "cloud-name", "connect", "logout"]) this.el<HTMLInputElement | HTMLButtonElement>(id).disabled = active || this.selecting;
    this.el<HTMLButtonElement>("cloud-download").disabled = active || this.selecting || !this.cloudIdentity || !this.games.some(game => game.gameId === this.el<HTMLSelectElement>("cloud-games").value && game.hasSource && !game.busy);
    this.el<HTMLButtonElement>("configure").disabled ||= state.action === "download" && !state.head;
    this.el("progress").hidden = !active;
    this.el("cancel").hidden = !active || (!!state.serverStatus && !["uploading", "failed", "cancelled"].includes(state.serverStatus));
    this.el<HTMLButtonElement>("cancel").disabled = !active || this.selecting;
    const retryPush = !["ready", "idle", "cancelled"].includes(state.phase) && ["push", "upload"].includes(state.action ?? "");
    const retryPull = !["ready", "idle"].includes(state.phase) && ["pull", "download"].includes(state.action ?? "") && (state.phase !== "cancelled" || pendingDownload);
    const confirming = !!state.serverJob && (state.serverStatus ? !["uploading", "failed", "cancelled"].includes(state.serverStatus) : state.phase === "finalizing");
    this.el("upload").textContent = retryPush && !active ? state.action === "upload" ? "恢复旧版上传任务" : "重试推送" : "② 推送到云端";
    this.el("pull").textContent = retryPull && !active ? "重试同步" : "① 同步云端修改";
    this.el<HTMLButtonElement>("upload").disabled ||= !this.connected || (!retryPush && (!this.checked || this.cloudChanged || this.cloudBusy || this.localChanges === 0)) || state.conflicts.length > 0 || retryPull || (!this.sourcePush && !(retryPush && state.action === "upload"));
    this.el<HTMLButtonElement>("upload").disabled ||= this.cloudChanged && !state.serverJob;
    this.el<HTMLButtonElement>("pull").disabled ||= !state.binding || (state.action === "download" && !state.head);
    if (retryPull) this.el<HTMLButtonElement>("pull").disabled = active || this.selecting;
    this.el<HTMLButtonElement>("pull").disabled ||= !this.connected || state.conflicts.length > 0 || !!state.serverJob || (retryPush && confirming);
    this.el<HTMLButtonElement>("room").disabled = !binding;
    for (const id of ["configure", "upload", "pull", "unbind", "cloud-download"]) this.el<HTMLButtonElement>(id).disabled ||= this.localizing;
    this.el("recover").hidden = !state.recoveryRequired && !state.error?.includes("写回中断");
    this.el("pull").classList.toggle("primary", this.cloudChanged);
    this.el("upload").classList.toggle("primary", !this.cloudChanged);
    this.el("changes").textContent = state.conflicts.length ? `有 ${state.conflicts.length} 个文件需要处理。` : confirming ? "推送结果确认中，请等待；连接中断后可重试查询原任务。" : active ? (state.action === "push" ? "正在推送源码…" : "正在同步云端修改…") : !this.connected ? "请先连接 Gear Zero。" : !this.checked ? "正在检查代码状态…" : this.cloudChanged ? "云端有新修改，请先同步。" : this.cloudBusy ? "云端任务进行中，请稍后重试。" : !this.localChanges ? "代码已同步，无需操作。" : pushedHead ? `上次推送成功，另有 ${this.localChanges} 个本地修改待推送。` : "云端已是最新，可以推送本地修改。";
    if (this.statusError) this.notice(`检查失败：${this.statusError}`);
    else if (retryPush && state.action === "upload") this.notice("有旧版打包上传任务未完成，恢复将沿用原任务。完成后使用纯源码推送。");
    else if (this.connected && !this.sourcePush) this.notice("当前 Gear Zero 环境尚未支持纯源码推送，请升级服务端后重试。");
    this.localizationControls();
    this.renderProgress();
    const container = this.el("conflicts");
    if (container.dataset.paths === JSON.stringify(state.conflicts)) return;
    container.dataset.paths = JSON.stringify(state.conflicts); container.replaceChildren();
    for (const path of state.conflicts) {
      const box = this.root.ownerDocument.createElement("div"); box.className = "conflict";
      const title = this.root.ownerDocument.createElement("strong"); title.textContent = path; box.append(title);
      const editor = this.root.ownerDocument.createElement("textarea"); editor.setAttribute("aria-label", `解决 ${path}`); editor.placeholder = "查看文本差异后可在此编辑；二进制文件请选择本地或云端。";
      const diff = this.root.ownerDocument.createElement("pre");
      const button = (label: string, run: () => Promise<unknown>) => { const b = this.root.ownerDocument.createElement("button"); b.textContent = label; b.onclick = () => void this.action(run); box.append(b); return b; };
      const previous = button("保留上次解决结果", async () => {
        const result = await this.call("conflict.resolve", {path, choice:"resolved"});
        if (result.state?.conflicts.length === 0) await this.startTask("resume");
      });
      previous.hidden = true;
      button("查看差异", async () => { const data = await this.call("conflict.read", { path }); diff.textContent = `本地：\n${data.local ?? "二进制或已删除"}\n\n云端：\n${data.cloud ?? "二进制或已删除"}${data.hasResolution ? `\n\n上次解决结果：\n${data.resolved ?? "二进制或已删除"}` : ""}`; previous.hidden = !data.hasResolution; editor.value = String(data.merged ?? ""); });
      for (const [label, choice] of [["保留本地", "local"], ["使用云端", "cloud"], ["删除文件", "delete"], ["保存编辑", "manual"]]) button(label, async () => {
        const result = await this.call("conflict.resolve", { path, choice, ...(choice === "manual" ? { content: editor.value } : {}) });
        if (result.state?.conflicts.length === 0) await this.startTask("resume");
      });
      box.append(diff, editor); container.append(box);
    }
  }
  private renderProgress() {
    const s = this.state;
    if (!s || this.disposed) return;
    const confirming = !!s.serverJob && (s.serverStatus ? ["confirming", "queued", "committing", "recovering", "ready"].includes(s.serverStatus) : s.phase === "finalizing");
    const busy = this.active || confirming;
    const source = s.action === "push";
    const labels: Record<string, string> = { confirming: "正在确认推送结果", queued: "等待云端处理", validating: "正在校验文件", saving_source: "正在保存源码", registering: source ? "正在确认源码提交" : "正在登记私有版本", recovering: "正在恢复云端提交", ready: source ? "源码提交已确认" : "私有试玩已就绪" };
    const stage = s.progress?.stage ?? s.serverStatus ?? "";
    this.el("progress").hidden = !busy;
    this.el("progress-card").hidden = !busy;
    const pendingLocal = s.action === "upload" && s.serverStatus === "ready" && ["pending", "recovery_required"].includes(s.localApplyStatus ?? "");
    const paused = !this.active && !confirming && !["idle", "ready", "cancelled"].includes(s.phase);
    const phaseLabel = pendingLocal ? "私有版本已就绪 · 本地同步待完成" : confirming ? labels[stage] ?? "云端处理中" : paused ? "同步已中断 · 等待重试" : this.el("phase").textContent;
    if (this.el("phase").textContent !== phaseLabel) this.el("phase").textContent = phaseLabel;
    const upload = s.uploadProgress;
    const uploaded = !!upload && upload.totalFiles > 0 && upload.completedFiles === upload.totalFiles;
    this.el("upload-summary").textContent = uploaded ? `✓ 文件已上传 · ${upload!.completedFiles}/${upload!.totalFiles}` : s.phase === "uploading" ? "正在上传文件" : "";
    const count = s.phase === "uploading" ? upload : ["validating", "saving_source"].includes(stage) ? s.progress : undefined;
    this.el("progress-detail").textContent = `${labels[stage] ?? phases[s.phase] ?? s.phase}${count ? ` · ${count.completedFiles}/${count.totalFiles}` : ""}`;
    const bar = this.el<HTMLProgressElement>("sync-progress");
    bar.hidden = paused;
    if (count && count.totalFiles > 0) { bar.max = count.totalFiles; bar.value = Math.min(count.totalFiles, count.completedFiles); }
    else bar.removeAttribute("value");
    const now = Date.now(), seconds = (stamp: number) => Math.max(0, Math.floor((now - stamp) / 1000));
    const started = s.progress ? Date.parse(s.progress.startedAt) : s.phaseStartedAt;
    const updated = s.progress ? Date.parse(s.progress.updatedAt) : s.uploadUpdatedAt ?? s.phaseStartedAt;
    const elapsed = started && Number.isFinite(started) ? seconds(started) : 0;
    const stalled = updated && Number.isFinite(updated) ? seconds(updated) >= 300 : false;
    this.el("progress-timing").textContent = `${started ? `已用时 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : "正在获取处理状态"}${s.lastCheckedAt ? ` · ${seconds(s.lastCheckedAt)} 秒前查询成功` : ""}`;
    const connectionLabel = s.connectionError || this.pollError ? "连接暂时中断，正在重试查询；云端任务可能仍在处理。" : "";
    if (this.el("connection-error").textContent !== connectionLabel) this.el("connection-error").textContent = connectionLabel;
    this.el("progress-hint").textContent = paused ? "本机任务已中断，请点击对应操作的重试按钮。" : stalled ? "处理时间较长，尚未收到新的进度。将继续查询，可查看诊断信息。" : "可以离开此页面，完成后会在 Gear Cadre 内提醒。";
    const taskError = s.localApplyStatus === "local_changes" ? "旧版上传已完成，等待期间的本地修改已保留；请同步云端修改。" : "";
    if (this.el("task-error").textContent !== taskError) this.el("task-error").textContent = taskError;
  }
  private poll() {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const project = this.project, wasActive = this.active, previousHead = this.state?.head;
      void this.call("task.poll").then(async result => {
        this.pollError = "";
        if (this.disposed || this.selecting || project !== this.project) return;
        if (typeof result.focusProject === "string" && result.focusProject !== this.project && !result.active) {
          await this.inspect(result.focusProject); return;
        }
        if (!this.statusError || Date.now() - this.lastCheck > 10000) await this.checkCloudIdentity();
        if (this.disposed || this.selecting || project !== this.project) return;
        this.changesPending ||= wasActive || previousHead !== result.state?.head;
        if (!result.active && (this.changesPending || Date.now() - this.lastCheck > 10000)) {
          const status = await this.call("status");
          if (status.checkError) throw new Error(String(status.checkError));
          const inspected = await this.call("project.inspect");
          if (this.disposed || this.selecting || project !== this.project) return;
          this.files(inspected);
          this.changesPending = false;
        }
      }).catch(error => { if (!(error instanceof StaleResponse) && !this.disposed && project === this.project) { this.pollError = error instanceof Error ? error.message : String(error); this.checked = false; this.changesPending = false; this.lastCheck = Date.now(); if (this.state) this.render(this.state, this.active); this.notice(`${this.active ? "任务状态检查失败" : "检查失败"}：${this.pollError}`); } }).finally(() => { if (!this.selecting) this.poll(); });
    }, 1500);
  }
  private pollAuth() {
    if (this.disposed) return;
    this.authTimer = setTimeout(() => { void this.call("auth.poll").then(data => {
      if (data.status === "pending") this.pollAuth();
      else { this.clearGames("账号已连接，请刷新游戏列表。"); this.el("account").textContent = `已连接：${data.name}`; this.el("device-code").textContent = "账号已连接。"; this.changesPending = true; }
    }).catch(error => { if (error instanceof StaleResponse) this.pollAuth(); else this.notice(error instanceof Error ? error.message : String(error)); }); }, 3000);
  }
  dispose() { this.disposed = true; ++this.directoryRequest; ++this.cloudRequest; clearTimeout(this.timer); clearTimeout(this.authTimer); clearInterval(this.clockTimer); this.bridge.dispose(); }
}

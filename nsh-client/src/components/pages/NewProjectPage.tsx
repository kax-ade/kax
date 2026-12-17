import { cleanup, computed, effect, localeSettings, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Menu, MenuItem, Switch, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import { displayFamily } from "../../fonts";
import { moveConfirmation, MoveFolderConfirm } from "./MoveFolderConfirm";
import { MachineAccessMark, MachineAccessNotice } from "../MachineAccess";
import { RemoteFolderPicker, type RemoteTarget } from "./RemoteFolderPicker";
import { draftField, type KaxStore } from "../../store";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { project as projectJa } from "../../../../packages/client/src/i18n/catalogs/ja/project";
import { project as projectZh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/project";
import { project as projectEn } from "../../../../packages/client/src/i18n/catalogs/en/project";

import { basenameOf } from "../../workspace";
import { workspace as workspaceEn } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { workspace as workspaceJa } from "../../../../packages/client/src/i18n/catalogs/ja/workspace";
import { workspace as workspaceZh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/workspace";
import { pathKey, projectKey, writable } from "../../projects";
import { localFiling } from "../../localFiling";
import { localBinding } from "../../sessionView";
import { Icon } from "../../ui/icons";
import { machineCatalog, settingsLabels, setupActions } from "../../locale";
import { COMPOSER_CARD, MENU_ITEM_CLASS, MENU_POPUP_CLASS, SECTION_LABEL, TOOLTIP_CLASS } from "../../ui/tokens";

export const smallButton = "h-8 px-3 rounded-md bg-accent hover:bg-row-selected justify-center disabled:opacity-40";
export const primaryButton = "h-9 px-4 rounded-md bg-primary hover:bg-primary/90 justify-center disabled:opacity-40";
export const field = "h-8 rounded-sm border border-input px-2 bg-background text-xs text-foreground";

// Match BrowsePath: the OS can only supply paths for the loopback daemon
// or its exact relay binding. Prefer an enabled file manager over that dialog.
function nativeFolderPicker(store:KaxStore, remote?:RemoteTarget|null) {
  if (remote===null || store.connectionState()!=="connected") return false;
  const id=remote?.machine.machineId ?? store.daemonInfo()?.machineId;
  if (!id || store.filesEditor(id)) return false;
  try {
    const url=new URL(store.daemonUrl() ?? "");
    if (url.protocol!=="ws:" || !["localhost","127.0.0.1","[::1]"].includes(url.hostname)) return false;
  } catch {return false;}
  return remote===undefined || localBinding(store)===id;
}

const creation={
  en:{project:projectEn,pages:workspaceEn,here:"this workspace",workspace:"Workspace",unavailable:"Unavailable",creating:"Creating…",close:"Close",
    otherMachines:"Choose an online machine above to add or remove its folders.",
    separate:"Make {{path}} a separate project?",remove:"Unregister {{path}}? Files and chats stay on disk.",
    local:"Choose one or more local folders. Leave the name blank to use the first folder’s name.",placeholder:"Defaults to the first folder"},
  ja:{project:projectJa,pages:workspaceJa,here:"このワークスペース",workspace:"ワークスペース",unavailable:"利用不可",creating:"作成中…",close:"閉じる",
    otherMachines:"フォルダーを追加または削除するには、上でオンラインのマシンを選択してください。",
    separate:"{{path}} を独立したプロジェクトにしますか？",remove:"{{path}} の登録を解除しますか？ ファイルとチャットはディスクに残ります。",
    local:"ローカルフォルダーを 1 つ以上選択してください。名前を空欄にすると、最初のフォルダー名が使われます。",placeholder:"既定では最初のフォルダー名"},
  "zh-CN":{project:projectZh,pages:workspaceZh,here:"此工作区",workspace:"工作区",unavailable:"不可用",creating:"正在创建…",close:"关闭",
    otherMachines:"在上方选择一台在线机器，即可添加或移除其文件夹。",
    separate:"将 {{path}} 设为独立项目？",remove:"取消登记 {{path}}？文件和对话将保留在磁盘上。",
    local:"选择一个或多个本地文件夹。名称留空时将使用第一个文件夹的名称。",placeholder:"默认使用第一个文件夹的名称"},
};
export function creationLabels(store:KaxStore) {
  return creation[resolveLocale(store.settings().locale,localeSettings().languages)];
}

export function FolderAdder(props: {
  store: KaxStore; destination: string;
  value: string; change: (path: string) => void; add: (path: string) => void; busy: boolean; stage?: boolean; remote?: RemoteTarget | null;
  readOnly?:boolean;
}) {
  const copy=()=>creationLabels(props.store);
  return <View class="gap-1">
    <View class="flex-row gap-2 items-center">
      <Input testID="project-path" class={field + " flex-1 font-mono"} placeholder="/absolute/path" value={props.value}
        accessibilityLabel={copy().project.panel.pathAria} disabled={props.readOnly ?? props.busy}
        onChange={e => props.change(e.value)} onSubmit={() => { if (!props.busy && props.value.trim()) props.add(props.value.trim()); }} />
      <FolderBrowse store={props.store} destination={props.destination} remote={props.remote}
        value={props.value} add={props.add} busy={props.busy} label={copy().project.panel.browseCta}/>
      <Button testID="stage-folder" class={smallButton} disabled={props.busy || !props.value.trim()} onPress={() => props.add(props.value.trim())}>
        <Text class="text-xs text-foreground font-semibold">{props.stage ? copy().project.panel.stageCta : copy().project.panel.addFolderCta}</Text>
      </Button>
    </View>
  </View>;
}

export function FolderBrowse(props: {
  store: KaxStore; destination: string; remote?: RemoteTarget | null;
  value: string; add: (path: string) => void; busy: boolean; label: string;
}) {
  const copy=()=>creationLabels(props.store);
  const failed = signal(false);
  const picker = signal<{target:RemoteTarget;owner:string}|null>(null);
  const browsing=signal(false);
  // Native folder dialogs may outlive the field. Invalidate a pending
  // selection even if the user switches away and back before it returns.
  const scope = () => {
    const store=props.store;
    const native=nativeFolderPicker(store,props.remote);
    return JSON.stringify([props.destination,props.busy,store.daemonUrl(),store.shared.selected(),native,
      native || props.remote===undefined ? [store.connectionState(),store.daemonInfo()?.machineId,store.daemonInfo()?.pid] : null,
      props.remote===undefined ? "local" : [store.relayAccountId(),store.relayUrl(),store.relayState(),props.remote?.machine.machineId]]);
  };
  let previous=scope();
  let generation = 0;
  cleanup(()=>{generation++;});
  effect(()=>{
    const next=scope();
    if (next===previous) return;
    previous=next;
    generation++;
    failed.set(false);
    picker.set(null);
  });
  async function browse() {
    if (props.busy || browsing() || props.remote===null) return;
    const owner=scope();
    if (!nativeFolderPicker(props.store,props.remote)) {
      const store=props.store;
      const info=store.daemonInfo();
      const target:RemoteTarget=props.remote ?? {store,origin:"local",machine:{
        machineId:info?.machineId ?? "local",name:store.settings().localDisplayName || "Local",
        online:store.connectionState()==="connected",capabilities:info?.capabilities ?? [],pathStyle:info?.pathStyle,
      }};
      picker.set({target,owner});
      return;
    }
    const request=++generation;
    const initial=props.value;
    const valid=()=>request===generation && owner===scope() && props.value===initial;
    browsing.set(true);
    try {
      failed.set(false);
      const path = await props.store.browseLocal();
      if (path && valid()) props.add(path);
    } catch { if (valid()) failed.set(true); }
    finally { browsing.set(false); }
  }
  return <>
    <Button testID="project-browse" class={smallButton} disabled={props.busy || browsing()} onPress={() => void browse()}>
      <Text class="text-xs text-foreground font-semibold">{props.label}</Text>
    </Button>
    {picker() && !props.busy && picker()?.owner===scope() ?
      <RemoteFolderPicker target={picker()!.target} initial={props.value.trim()} cancel={() => picker.set(null)}
        select={p => {
          if (!props.busy && picker()?.owner===scope()) props.add(p);
          picker.set(null);
        }}/> : null}
    {failed()?<Dialog open onOpenChange={e=>{if (!e.open) failed.set(false);}}
      accessibilityLabel={copy().project.pathPicker.nativeFailed} backdropClass="bg-black/50"
      class="m-auto w-[448px] max-w-[90%] rounded-xl bg-background shadow-lg gap-2 p-5">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-sm font-semibold text-foreground">{copy().project.pathPicker.nativeFailed}</Text>
        <Button accessibilityLabel={copy().close} class="rounded p-1 hover:bg-accent" onPress={()=>failed.set(false)}>
          <Icon name="x" size={14}/>
        </Button>
      </View>
      <Text class="text-sm text-muted-foreground">{copy().project.pathPicker.nativeFailedDescription}</Text>
    </Dialog>:null}
  </>;
}

export function ProjectMachine(props: {
  store: KaxStore; workspaceId?:string; machine?: {name:string;machineId:string}; disabled: boolean; choose: (id:string) => void;
  requireWrite?:boolean; offlineName?:string; chosenId?:string;
}) {
  const copy=()=>creationLabels(props.store);
  const notice=()=>props.machine?.machineId ?? (props.chosenId &&
    props.store.shared.machineAccess(props.chosenId)==="unknown" ? props.chosenId : undefined);
  return <>
          <Text class="text-xs text-foreground font-medium">{copy().project.panel.machineLabel}</Text>
          <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS + " w-64"}
            trigger={<Button testID="project-machine" accessibilityLabel={copy().project.panel.machineAria}
              disabled={!props.workspaceId || props.disabled} class={field + " flex-row items-center justify-between"}>
              <Text class="text-xs text-foreground shrink truncate">{props.machine?.name ?? props.offlineName ?? copy().project.panel.machinePlaceholder}</Text>
              <Icon name="chevronDown" size={14} />
            </Button>}>
            {props.store.shared.projectMachines(props.workspaceId).map(m => <MenuItem testID={"project-machine-" + m.machineId}
              disabled={props.requireWrite && !props.store.shared.writableMachine(m.machineId)}
              class={MENU_ITEM_CLASS} onSelect={() => props.choose(m.machineId)}>
              <MachineAccessMark store={props.store} machineId={m.machineId}/>
              <Text class="text-xs text-popover-foreground">{m.name}</Text>
            </MenuItem>)}
          </Menu>
          {props.workspaceId && notice() ? <MachineAccessNotice store={props.store} machineId={notice()!}/> : null}
  </>;
}

export function NewProjectPage(props: {store: KaxStore}) {
  const {store} = props;
  const copy=()=>creationLabels(store);
  const panel=()=>copy().project.panel;
  const move = moveConfirmation();
  const draft = store.projectFromDraft();
  let mounted = true;
  cleanup(()=>{mounted=false;});
  const current = () => mounted && store.activeWorkspacePage() === "newProject" && store.projectFromDraft() === draft;
  const name = signal("");
  const workspaceId = signal(store.shared.selected());
  const workspace = () => store.shared.workspaces().find(w => w.workspaceId === workspaceId());
  const shared = () => !!workspaceId();
  const online = () => store.shared.projectMachines(workspaceId());
  const chosen = signal(draft?.machine ?? online()[0]?.machineId ?? "");
  // A late roster must never turn an unaddressed path into a checkout.
  const machine = () => shared() ? online().find(m => m.machineId === chosen())
    : { machineId:store.daemonInfo()?.machineId ?? "local", name:"Local" };
  const lastMachine=signal<{machineId:string;name:string}>();
  effect(()=>{
    const selected=machine();
    if (shared() && selected) lastMachine.set(selected);
  });
  const remote = () => {
    if (!shared()) return undefined;
    const selected = online().find(m => m.machineId === machine()?.machineId);
    return selected ? {store,machine:selected} : null;
  };
  type Folder = {machineId:string; name:string; path:string; key:string};
  const staged = signal<Folder[]>([]);
  const added = signal<string[]>([]);
  const notices = signal<string[]>([]);
  const failure = signal<{folder:Folder; message:string} | null>(null);
  // A typed path belongs to the machine it was entered for. Never offer it
  // as an unstaged checkout on a different host after a disconnect.
  const path = draftField(()=>JSON.stringify([workspaceId(),shared() ? chosen() : machine()?.machineId]),"");
  function chooseMachine(id:string) {
    if (busy() || !shared() || !online().some(m=>m.machineId===id)) return;
    const unassigned=!chosen()?path():"";
    if (unassigned && !store.shared.writableMachine(id)) return;
    if (unassigned) path.set("");
    chosen.set(id);
    if (unassigned) path.set(unassigned);
  }
  const suggestions = () => [...store.importableFolders()]
    .sort((a,b)=>b.lastActiveAt.localeCompare(a.lastActiveAt)).slice(0,6);
  function toggleSuggestion(candidate:string) {
    if (busy() || shared() || !canStage()) return;
    const row = staged().find(f=>f.key === pending(candidate)?.key);
    if (!row) stage(candidate,true);
    else if (!added().includes(row.key)) staged.update(rows=>rows.filter(f=>f !== row));
  }
  const busy = signal(false);
  const error = signal("");
  const rootId = signal<string | undefined>(undefined);
  const pending = (p:string): Folder | undefined => {
    const m = machine();
    if (!m || !p) return;
    return {machineId:m.machineId,name:m.name,path:p,key:JSON.stringify([m.machineId,pathKey(p)])};
  };
  const includes = (p:string) => staged().some(f => f.key === pending(p)?.key);
  const plan = () => {
    const extra = pending(path().trim());
    return extra && !includes(extra.path) ? [...staged(),extra] : staged();
  };
  const remaining = () => plan().filter(row=>!added().includes(row.key)).length;
  const finished = () => notices().length>0 && !remaining() && !path().trim();
  const canStage = () => shared() ? !!machine() && store.shared.writableMachine(machine()!.machineId)
    : !!store.daemonInfo()?.machineId;
  const blocked = () => busy() || (shared()
    ? !workspace() || !writable(workspace()!) || !name().trim() || (!!path().trim() && !canStage())
    : !store.daemonInfo()?.machineId || !plan().length);
  function stage(p: string,suggestion=false) {
    const row = pending(p);
    if (!row || busy() || !canStage()) return;
    if (includes(p)) { error.set(panel().alreadyListed.replace("{{path}}",()=>p)); return; }
    error.set("");
    staged.update(prev => [...prev, row]);
    if (!suggestion || pathKey(p) === pathKey(path().trim())) path.set("");
  }
  function finish() {
    if (!current()) return;
    if (draft && rootId()) {
      store.finishDraftProject(draft,rootId()!);
    } else {
      store.switchWorkspace(shared() ? "all" : "local", workspaceId());
      store.openWorkspacePage("projects");
    }
  }
  async function addLocal(row:Folder) {
    const valid = () => current() && row.machineId === store.daemonInfo()?.machineId && row.machineId===staged()[0]?.machineId;
    if (!valid()) throw new Error("Local machine changed. Reopen this panel.");
    const root = await store.previewFolder(row.path);
    if (!current()) return;
    if (!valid()) throw new Error("Local machine changed. Reopen this panel.");
    const parent=rootId();
    const filing=localFiling(store,row.machineId,root,parent,valid);
    if(filing.already) {
      // A registered child seeds its existing project. Never file the
      // next folder under a child or overwrite the existing name.
      if(!parent && name().trim() && name().trim()!==filing.label)
        throw new Error("This folder belongs to "+filing.label+". Clear the name to add folders to that project.");
      rootId.set(filing.already);
      return root;
    } else {
      if(filing.moveFrom!==undefined) {
        if(!await move.ask(root,filing.moveFrom))return;
        if (!current()) return;
        if (!valid()) throw new Error("Local machine changed. Reopen this panel.");
      }
      const result = await filing.submit(row.path);
      if (!current()) return;
      if (!valid()) throw new Error("Local machine changed. Reopen this panel.");
      if (!parent) {
        if (!result.projectId || result.parentProjectId) throw new Error("This folder already belongs to another project.");
        const key=projectKey(result);
        const names=store.settings().projectNames;
        if (name().trim() && ((names[key] && names[key]!==name().trim()) ||
            (result.path && pathKey(result.path)!==pathKey(root))))
          throw new Error("The registered project changed. Review its name and folders before continuing.");
        rootId.set(result.projectId);
        if (name().trim() && !names[key]) store.updateSettings({projectNames:{...names,[key]:name().trim()}});
      }
      return result.path??root;
    }
  }
  async function create() {
    if (!current() || blocked() || finished()) return;
    const paths = plan();
    staged.set(paths);
    path.set("");
    busy.set(true);
    error.set("");
    failure.set(null);
    notices.set([]);
    let adding:Folder | undefined;
    try {
      if (shared() && !rootId()) rootId.set(await store.shared.create(workspaceId(),name().trim()));
      for (const row of paths) {
        if (added().includes(row.key)) continue;
        if (!current()) return;
        adding=row;
        const known=store.fileProjects(shared()?"relay":"local",row.machineId);
        let resolved:string|undefined;
        if (shared()) {
          if (!online().some(m=>m.machineId===row.machineId)) {
            throw new Error(panel().machineGone.replace("{{machine}}",()=>row.name));
          }
          const target=workspace();
          if (target && !writable(target)) {
            throw new Error(panel().noLongerWritable.replace("{{workspace}}",()=>target.name));
          }
          const completed = await store.shared.add(workspaceId(),rootId()!,row.machineId,row.path,holder => move.ask(row.path,holder));
          if (completed === false || !current()) return;
          if (typeof completed==="string") resolved=completed;
        } else {
          resolved=await addLocal(row);
          if (!resolved || !current()) return;
        }
        if (resolved && pathKey(resolved)!==pathKey(row.path)) {
          const held=known.find(p=>p.path && pathKey(p.path)===pathKey(resolved));
          const labels=machineCatalog(store.settings().locale).folders;
          const message=held?labels.belongsToRegistered:labels.registeredRoot;
          const values:Record<string,string>={path:row.path,root:resolved,name:held?.name?.trim()||basenameOf(resolved)};
          notices.update(rows=>[...rows,message.replace(/{{(path|root|name)}}/g,(_,key)=>values[key])]);
        }
        added.update(prev => [...prev,row.key]);
        adding=undefined;
      }
      if (!notices().length) finish();
    } catch (err) {
      if (!current()) return;
      const message=err instanceof Error ? err.message : String(err);
      if (adding) failure.set({folder:adding,message});
      else error.set(message);
    } finally { busy.set(false); }
  }
  return <Scroll class="flex-1 bg-background" contentClass="grow justify-center items-center px-6 py-10 gap-5">
    <View class="w-full max-w-2xl items-center gap-1">
      <Text style={{fontFamily:displayFamily()}} class="text-2xl font-semibold tracking-tight text-foreground">{panel().newTitle}</Text>
      <Text class="text-sm text-center text-muted-foreground">{shared() ? panel().newLeadOrg.replace("{{workspace}}",()=>workspace()?.name ?? copy().here) : copy().local}</Text>
    </View>
    <View class={COMPOSER_CARD + " w-full max-w-2xl gap-4 p-4"} role="group" accessibilityLabel={panel().newFormAria}>
      {(shared() || store.shared.workspaces().length) ? <View class="gap-1.5">
        <Text class="text-xs text-foreground font-medium">{copy().workspace}</Text>
        <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS + " w-64"}
          trigger={<Button testID="project-workspace" disabled={!!draft || busy() || !!rootId() || !!staged().length || !!path()} class={field + " flex-row items-center justify-between disabled:opacity-50"}>
            <Text class="text-xs text-foreground">{workspace()?.name || (shared() ? copy().unavailable : copy().project.workspaceRail.localTitle)}</Text><Icon name="chevronDown" size={14}/>
          </Button>}>
          <MenuItem class={MENU_ITEM_CLASS} onSelect={() => workspaceId.set("")}><Text class="text-xs text-popover-foreground">{copy().project.workspaceRail.localTitle}</Text></MenuItem>
          {store.shared.workspaces().filter(writable).map(w => <MenuItem class={MENU_ITEM_CLASS} onSelect={() => workspaceId.set(w.workspaceId)}>
            <Text class="text-xs text-popover-foreground">{w.name}</Text>
          </MenuItem>)}
        </Menu>
      </View> : null}
      {store.shared.error() ? <Text class="text-xs text-destructive">{store.shared.error()}</Text> : null}
      <View class="gap-1.5">
        <Text class="text-xs text-foreground font-medium">{panel().nameLabel}</Text>
        <Input testID="new-project-name" autoFocus={shared()} accessibilityLabel={panel().nameAria} class={field}
          value={name()} disabled={busy() || !!rootId()} onSubmit={()=>void create()}
          placeholder={shared() ? undefined : copy().placeholder} onChange={e => name.set(e.value)} />
      </View>
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class={SECTION_LABEL}>{panel().foldersLabel}</Text>
          <Text class="text-muted-foreground text-xs">{shared() ? panel().foldersHintOrg : panel().foldersHintLocal}</Text>
        </View>
        {staged().length ? <View class="gap-1" accessibilityLabel={panel().stagedAria}>{staged().map((p,i) =>
          <View class="gap-1">
          <View class="h-8 rounded-md bg-accent flex-row items-center gap-2 px-2">
            {added().includes(p.key) ? <View accessible accessibilityLabel={panel().addedAria}>
              <Icon name="check" size={14}/>
            </View> : <Icon name="folder" size={14}/>}
            <View class="flex-1 min-w-0" tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{p.path}</Text></Tooltip>}>
              <Text class="text-foreground text-xs truncate font-mono">{p.path}</Text>
            </View>
            {shared() ? <Text class="text-xs text-muted-foreground">{p.name}</Text> : !i && !name().trim() ? <Text class="text-xs text-muted-foreground">{panel().rootFolder}</Text> : null}
            {!added().includes(p.key) ? <Button testID={"unstage-" + i} class="w-5 h-5 rounded items-center justify-center hover:bg-background"
              tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{panel().unstageAria.replace("{{path}}",()=>p.path)}</Text></Tooltip>}
              accessibilityLabel={panel().unstageAria.replace("{{path}}",()=>p.path)}
              disabled={busy()} onPress={() => staged.update(rows => rows.filter(row => row !== p))}>
              <Icon name="x" size={14} />
            </Button> : null}
          </View>
          {failure()?.folder===p && failure()?.message ? <Text role="alert" accessibilityLabel={panel().errorAria} class="text-xs text-destructive">
            {panel().folderFailed.replace(/{{(path|message)}}/g,(_,key)=>key==="path"?p.path:failure()?.message??"")}
          </Text> : null}
          </View>
        )}</View> : null}
        <View class="gap-1.5">
          <ProjectMachine store={store} workspaceId={workspaceId()} machine={machine()} chosenId={chosen()} disabled={busy()} choose={chooseMachine}
            requireWrite={!chosen() && !!path()} />
          {shared() && !machine() && (chosen() || !online().length) ?
            <Text class={"text-xs "+(path().trim() || chosen()?"text-destructive":"text-muted-foreground")}>{chosen() ?
            panel().machineGone.replace("{{machine}}",()=>lastMachine()?.machineId===chosen() ?
              lastMachine()!.name:store.machineDisplayName(chosen(),"relay")) :
            panel().noMachine}</Text> : null}
          {!shared() && staged().length ? <Text class="text-xs text-muted-foreground">{panel().machineLocked}</Text> : null}
        </View>
        <View class="gap-1.5">
          <Text class="text-xs text-foreground font-medium">{panel().pathLabel}</Text>
          <FolderAdder store={store} destination={path.key()} stage remote={remote()} value={path()}
            change={p => {
              error.set("");
              path.set(p);
            }} readOnly={busy()} busy={busy() || !canStage()} add={stage} />
        </View>
        {!shared() && store.importableFolders().length ? <View class="gap-1">
          <Text class="text-xs text-muted-foreground">{panel().suggestionsLabel}</Text>
          <View class="flex-row flex-wrap gap-1.5">{suggestions().map((f,i) =>
            <Button testID={"folder-" + i} tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{f.path}</Text></Tooltip>}
              class={"flex-row items-center gap-1 rounded-full border px-2 h-[22px] hover:bg-accent disabled:opacity-50 " +
                (includes(f.path) ? "border-foreground/40 bg-accent" : "border-input")}
              accessibilityLabel={panel().suggestionAria.replace("{{path}}",()=>f.path)}
              accessibilityState={{pressed:includes(f.path)}}
              disabled={busy() || !canStage() || added().includes(pending(f.path)?.key ?? "")} onPress={() => toggleSuggestion(f.path)}>
              <Icon name={includes(f.path) ? "check" : "plus"} size={12} />
              <Text class="text-xs text-muted-foreground">{f.name}</Text>
            </Button>
          )}</View>
        </View> : null}
      </View>
      {error() ? <Text role="alert" class="text-xs text-destructive">{error()}</Text> : null}
      {notices().map(message=><Text class="text-xs text-muted-foreground">{message}</Text>)}
      <View class="flex-row items-center justify-end gap-2">
        <Button testID="projects-finish" class="px-4 h-9 rounded-md justify-center hover:bg-accent" disabled={busy()} onPress={() => {
          if (!finished()) return store.closeWorkspacePage();
          try { finish(); } catch(err) { error.set(err instanceof Error?err.message:String(err)); }
        }}>
          <Text class="text-sm font-medium text-foreground">{finished()?panel().done:panel().cancel}</Text>
        </Button>
        <Button testID="projects-submit" class={primaryButton} disabled={blocked() || finished()} onPress={() => void create()}>
          <Text class="text-sm font-semibold text-primary-foreground">{busy() ? copy().creating : remaining() > 1 ?
            panel().createWithFolders.replace("{{count}}",String(remaining())) : panel().createCta}</Text>
        </Button>
      </View>
    </View>
    {move.pending() ? <MoveFolderConfirm labels={copy().project.moveFolder} move={move}/> : null}
  </Scroll>;
}

export function ImportProjectsPage(props: {store: KaxStore}) {
  return <View class="flex-1 bg-background">
    {props.store.shared.selected()
      ? <Text class="p-6 text-sm text-muted-foreground">{creationLabels(props.store).pages.page.importProjectsLocalOnly}</Text>
      : <LocalImport store={props.store}/>}
  </View>;
}

export function LocalImport(props: {store: KaxStore;setup?:boolean;locked?:()=>boolean}) {
  const {store} = props;
  let mounted = true;
  effect(()=>()=>{mounted=false;});
  // Select all follows new discoveries on this machine. Individual choices
  // override it even when a refresh changes the spelling of a Windows path.
  const selectAll = signal<boolean|undefined>(undefined);
  const overrides = signal(new Map<string,boolean>());
  const machineKey=()=>store.daemonInfo()?.machineId;
  const error = signal("");
  const added = signal(0);
  let owner=machineKey();
  effect(()=>{
    const machine=machineKey();
    if (owner===machine) return;
    owner=machine;
    selectAll.set(undefined);
    overrides.set(new Map());
    error.set("");
    added.set(0);
  });
  const busy = store.importing;
  const labels = ()=>settingsLabels(store.settings().locale).quickSetup;
  const workspaceLabels=()=>creationLabels(store).pages;
  const auto = () => store.settings().autoRegisterFolders;
  const hint = () => props.setup
    ? auto() ? labels().autoRegisterOnHint : labels().autoRegisterOffHint
    : auto() ? workspaceLabels().page.importAutoOnHint : workspaceLabels().home.autoRegisterOffHint;
  // Hiding remote features does not revoke an earlier enrollment.
  const mayShare = () => store.settings().remoteFeaturesExperiment || !!store.daemonInfo()?.bindings?.length;
  let revision = 0;
  let context = "";
  effect(()=>{
    const next = JSON.stringify([store.connectionState(),store.daemonInfo()?.machineId,auto()]);
    if (context !== next) {
      context = next;
      revision++;
    }
  });
  const paths = () => store.importableFolders().map(f => f.path);
  const key = (path:string) => JSON.stringify([store.daemonInfo()?.machineId,pathKey(path)]);
  const ticked = (path:string) => overrides().get(key(path)) ?? selectAll() ??
    (!!props.setup && !store.importableFolders().find(f=>f.path===path)?.caution);
  const setTick=(id:string,value:boolean)=>overrides.update(prev=>new Map(prev).set(id,value));
  const chosen = () => paths().filter(ticked);
  const all = () => paths().length > 0 && chosen().length === paths().length;
  const cautions = computed(()=>new Map([["missing",labels().cautionMissing],["temp",labels().cautionTemp],
    ["install",labels().cautionInstall],["system",labels().cautionSystem],["scratch",labels().cautionScratch]]));
  const refusals = computed(()=>new Map([["home",labels().refusedHome],["contains-home",labels().refusedContainsHome],
    ["filesystem-root",labels().refusedRoot],["system",labels().refusedSystem]]));
  function caution(code:string) {
    const reason = code==="unchecked" ? setupActions(store.settings().locale).unchecked : cautions().get(code) ?? labels().cautionOther;
    return auto() ? labels().autoSkipped.replace("{{reason}}",reason) : reason;
  }
  async function submit() {
    if (props.locked?.() || busy() || auto() || store.shared.selected() || !machineKey()) return;
    const machine = store.daemonInfo()?.machineId;
    const started = revision;
    const current = () => mounted && revision === started && !auto() && !store.shared.selected() &&
      (props.setup?store.setupOpen():store.activeWorkspacePage() === "importProjects") &&
      store.daemonInfo()?.machineId === machine;
    busy.set(true);
    error.set("");
    try {
      added.set(0);
      const registered=new Map<string,string>();
      for (const path of chosen()) {
        await store.awaitVetting();
        if (!current()) return;
        const id = key(path);
        let withdrawn=false;
        try {
          const allowed = () => {
            withdrawn=!store.vetting() && !paths().some(p => key(p) === id);
            return current() && !store.vetting() && !withdrawn;
          };
          if (!allowed()) throw new Error("This folder is no longer available to import.");
          const result=await store.changeProject({path},allowed);
          if (!current()) return;
          setTick(id,false);
          const root=pathKey(result.path || result.repoRoot || path);
          registered.set(result.projectId || result.id || root,root);
          added.set(registered.size);
        } catch (e) {
          if (!current()) return;
          // Only a daemon-confirmed root can identify an already covered
          // checkout. Nested repos and linked worktrees defeat prefix tests.
          if (withdrawn && registered.size && !store.refusedFolders().some(f=>key(f.path)===id)) {
            const root=await store.previewFolder(path).catch(()=>"");
            if (!current()) return;
            if (root && [...registered.values()].includes(pathKey(root)) &&
                !store.vetting() && !store.refusedFolders().some(f=>key(f.path)===id)) {
              setTick(id,false);
              continue;
            }
          }
          const failure = workspaceLabels().home.importFailed.replace("{{message}}",()=>e instanceof Error ? e.message : String(e))
            .replace("{{path}}",()=>path);
          error.update(prev=>prev ? prev+"\n"+failure : failure);
        }
      }
    } catch (err) { if (current()) error.set(String(err)); }
    finally { busy.set(false); }
  }
  const action = () => <Button testID="import-selected" class={smallButton+" self-center border border-divider"}
    disabled={busy() || auto() || !machineKey() || !chosen().length || props.locked?.()} onPress={() => void submit()}>
    <Text class="text-sm text-foreground">{busy() ? workspaceLabels().home.importing :
      labels().importSelected.replace("{{count}}",String(chosen().length))}</Text>
  </Button>;
  const status = () => busy() ? workspaceLabels().home.importing : added()
    ? (added()===1 ? workspaceLabels().home.importDone_one : workspaceLabels().home.importDone_other).replace("{{count}}",String(added())) : "";
  return <View class="flex-1 bg-background">
    <Text accessibilityLiveRegion="polite" class="absolute w-px h-px overflow-hidden">{status()}</Text>
    <Scroll class="flex-1" contentClass="items-center p-6">
      <View class="w-full max-w-[528px] gap-4">
        <View class="flex-row items-center gap-3">
          <View class="flex-1 gap-1">
            <Text class="text-sm text-foreground font-medium">{labels().autoRegister}</Text>
            <Text class="text-xs text-muted-foreground">{hint()}</Text>
          </View>
          <Switch testID="import-auto" disabled={busy() || props.locked?.()} accessibilityLabel={labels().autoRegister} checked={auto()} trackClass="w-9 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
            thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-4" onChange={e => store.updateSettings({autoRegisterFolders: e.checked})} />
        </View>
        {mayShare() ? <Text class="text-xs text-muted-foreground pt-4 border-t border-divider">{labels().importNotice}</Text> : null}
        {store.vetting() ? <Text class="text-xs text-muted-foreground">{labels().vetting}</Text> : null}
        {!paths().length && !store.vetting() ? <Text class="text-sm text-muted-foreground">{workspaceLabels().home.importNone}</Text> : null}
        {!auto() && paths().length ? <Button class="flex-row items-center gap-3" disabled={busy() || !machineKey() || props.locked?.()}
          role="checkbox" testID="import-all" accessibilityState={{checked:all() || (chosen().length ? "mixed" : false)}}
          onPress={() => {selectAll.set(!all());overrides.set(new Map());}}>
          <Tick checked={all()} mixed={chosen().length>0 && !all()} /><Text class="text-foreground text-sm">{labels().selectAll}</Text>
        </Button> : null}
        <View>{store.importableFolders().map((f,i) =>
          <Button testID={"import-folder-"+i} class="flex-row gap-3 items-start border-t border-divider py-3"
            disabled={busy() || auto() || !machineKey() || props.locked?.()} accessibilityLabel={f.path}
            role={auto()?"button":"checkbox"} accessibilityState={auto()?{}:{checked:ticked(f.path)}}
            onPress={() => setTick(key(f.path),!ticked(f.path))}>
            {!auto() ? <Tick checked={ticked(f.path)} /> : null}
            <View class="flex-1 gap-1">
              <Text class="text-sm font-medium text-foreground">{f.name}</Text>
              <Text class="font-mono text-xs text-muted-foreground">{f.path}</Text>
              {f.caution ? <Text class="text-xs text-warn">{caution(f.caution)}</Text> : null}
            </View>
            <Text class="text-muted-foreground text-xs">{labels().sessions.replace("{{count}}",String(f.sessionCount))}</Text>
          </Button>
        )}</View>
        {props.setup && !auto() && paths().length ? action() : null}
        {store.refusedFolders().length ? <View class="gap-2 border-t border-divider pt-3">
          <Text class="text-xs text-muted-foreground font-medium">{labels().refusedHeading}</Text>
          {store.refusedFolders().map(f=><View>
            <Text class="text-xs text-muted-foreground">{f.path}</Text>
            <Text class="text-xs text-muted-foreground">{refusals().get(f.refusal) ?? labels().refusedOther}</Text>
          </View>)}
        </View> : null}
        {!busy() && added() ? <Text class="text-sm text-ok">{labels().imported.replace("{{count}}",String(added()))}</Text> : null}
        {error() ? <Text role="alert" class="text-destructive text-xs">{error()}</Text> : null}
      </View>
    </Scroll>
    {!props.setup ? <View class="items-center p-4 border-t border-divider">{action()}</View> : null}
  </View>;
}

function Tick(props: {checked: boolean;mixed?:boolean}) {
  return <View class="w-3.5 h-3.5 rounded-sm border border-input items-center justify-center">
    {props.checked ? <Icon name="check" size={12} /> : props.mixed?<Icon name="minus" size={12}/>:null}
  </View>;
}

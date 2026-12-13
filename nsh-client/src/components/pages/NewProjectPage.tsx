import { effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, Switch, Tooltip } from "nsh/base";
import { moveConfirmation, MoveFolderConfirm } from "./MoveFolderConfirm";
import { MachineAccessNotice, MachinePermissionIcon } from "../MachineAccess";
import { RemoteFolderPicker, type RemoteTarget } from "./RemoteFolderPicker";
import { LocalDaemon } from "kax-native";
import type { KaxStore } from "../../store";
import { workspace as workspaceLabels } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { pathKey, projectKey, writable } from "../../projects";
import { Icon } from "../../ui/icons";
import { COMPOSER_CARD, MENU_ITEM_CLASS, MENU_POPUP_CLASS, SECTION_LABEL, TOOLTIP_CLASS } from "../../ui/tokens";

export const smallButton = "h-8 px-3 rounded-md bg-accent hover:bg-row-selected justify-center disabled:opacity-40";
export const primaryButton = "h-9 px-4 rounded-md bg-primary hover:bg-primary/90 justify-center disabled:opacity-40";
export const field = "h-8 rounded-sm border border-input px-2 bg-background text-xs text-foreground";

export function FolderAdder(props: {
  value: string; change: (path: string) => void; add: (path: string) => void; busy: boolean; stage?: boolean; remote?: RemoteTarget | null;
}) {
  const error = signal("");
  const picker = signal("");
  effect(() => {
    if (picker() && (props.busy || picker() !== props.remote?.machine.machineId)) picker.set("");
  });
  async function browse() {
    if (props.busy) return;
    if (props.remote !== undefined) {
      if (props.remote) picker.set(props.remote.machine.machineId);
      return;
    }
    try {
      error.set("");
      const path = await LocalDaemon.browseFolder();
      if (path) props.add(path);
    } catch (err) { error.set(String(err)); }
  }
  return <View class="gap-1">
    <View class="flex-row gap-2 items-center">
      <Input testID="project-path" class={field + " flex-1 font-mono"} placeholder="/absolute/path" value={props.value}
        onChange={e => props.change(e.value)} onSubmit={() => { if (!props.busy && props.value.trim()) props.add(props.value.trim()); }} />
      <Button testID="project-browse" class={smallButton} disabled={props.busy} onPress={() => void browse()}>
        <Text class="text-xs text-foreground font-semibold">Browse…</Text>
      </Button>
      <Button testID="stage-folder" class={smallButton} disabled={props.busy || !props.value.trim()} onPress={() => props.add(props.value.trim())}>
        <Text class="text-xs text-foreground font-semibold">{props.stage ? "Add to list" : "Add folder"}</Text>
      </Button>
    </View>
    {picker() && !props.busy && picker() === props.remote?.machine.machineId ?
      <RemoteFolderPicker target={props.remote!} initial={props.value.trim()} cancel={() => picker.set("")}
        select={p => {
          if (!props.busy && picker() === props.remote?.machine.machineId) props.add(p);
          picker.set("");
        }}/> : null}
    {error() ? <Text class="text-xs text-destructive">{error()}</Text> : null}
  </View>;
}

export function ProjectMachine(props: {
  store: KaxStore; shared: boolean; machine?: {name:string;machineId:string}; disabled: boolean; choose: (id:string) => void;
}) {
  return <>
          <Text class="text-xs text-foreground font-medium">Machine</Text>
          <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS + " w-64"}
            trigger={<Button testID="project-machine" disabled={!props.shared || props.disabled} class={field + " flex-row items-center justify-between"}>
              <Text class="text-xs text-foreground">{props.machine?.name ?? "Choose an online machine"}</Text>
              <Icon name="chevronDown" size={14} />
            </Button>}>
            {props.store.remoteMachines().filter(m => m.online).map(m => <MenuItem testID={"project-machine-" + m.machineId} class={MENU_ITEM_CLASS} onSelect={() => props.choose(m.machineId)}>
              <MachinePermissionIcon store={props.store} machineId={m.machineId}/>
              <Text class="text-xs text-popover-foreground">{m.name}</Text>
            </MenuItem>)}
          </Menu>
          {props.shared && props.machine ? <MachineAccessNotice store={props.store} machineId={props.machine.machineId}/> : null}
  </>;
}

export function NewProjectPage(props: {store: KaxStore}) {
  const {store} = props;
  const move = moveConfirmation();
  const draft = store.projectFromDraft();
  const name = signal("");
  const workspaceId = signal(store.shared.selected());
  const workspace = () => store.shared.workspaces().find(w => w.workspaceId === workspaceId());
  const shared = () => !!workspaceId();
  const online = () => store.remoteMachines().filter(m => m.online);
  const chosen = signal(draft?.machine ?? online()[0]?.machineId ?? "");
  const machine = () => shared() ? online().find(m => m.machineId === chosen()) ?? (!chosen() ? online()[0] : undefined)
    : { machineId:store.daemonInfo()?.machineId ?? "local", name:"Local" };
  const remote = () => {
    if (!shared()) return undefined;
    const selected = online().find(m => m.machineId === machine()?.machineId);
    return selected ? {store,machine:selected} : null;
  };
  type Folder = {machineId:string; name:string; path:string; key:string};
  const staged = signal<Folder[]>([]);
  const added = signal<string[]>([]);
  const path = signal("");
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
  const canStage = () => !!machine() && (!shared() || store.shared.writableMachine(machine()!.machineId));
  const blocked = () => busy() || (shared()
    ? !workspace() || !writable(workspace()!) || !name().trim() || (!!path().trim() && !canStage())
    : !store.daemonInfo()?.machineId || !plan().length);
  function stage(p: string) {
    const row = pending(p);
    if (!row || busy() || !canStage()) return;
    if (includes(p)) { error.set("Already in the list: " + p); return; }
    error.set("");
    staged.update(prev => [...prev, row]);
    if (p === path().trim()) path.set("");
  }
  async function create() {
    if (blocked()) return;
    const paths = plan();
    staged.set(paths);
    path.set("");
    busy.set(true);
    error.set("");
    try {
      if (shared() && !rootId()) rootId.set(await store.shared.create(workspaceId(),name().trim()));
      for (const row of paths) {
        if (added().includes(row.key)) continue;
        if (store.activeWorkspacePage() !== "newProject" || store.projectFromDraft() !== draft) return;
        if (shared()) {
          const completed = await store.shared.add(workspaceId(),rootId()!,row.machineId,row.path,holder => move.ask(row.path,holder));
          if (completed === false) return;
        } else {
          if (row.machineId !== "local" && row.machineId !== store.daemonInfo()?.machineId) throw new Error("Local machine changed. Reopen this panel.");
          const root = await store.previewFolder(row.path);
          const existing = store.localProjects().find(p => p.machineId === store.daemonInfo()?.machineId && pathKey(p.path || "") === pathKey(root));
          if (existing) throw new Error("Already registered. Use Edit project → Folders to move this folder.");
          const result = await store.changeProject({path: row.path, parent: rootId()});
          if (!rootId()) {
            if (!result.projectId || result.parentProjectId) throw new Error("This folder already belongs to another project.");
            rootId.set(result.projectId);
            if (name().trim()) store.updateSettings({projectNames:{...store.settings().projectNames,[projectKey(result)]:name().trim()}});
          }
        }
        added.update(prev => [...prev,row.key]);
      }
      if (draft && rootId()) {
        store.finishDraftProject(draft,rootId()!);
      } else if (store.activeWorkspacePage() === "newProject" && !store.projectFromDraft()) {
        store.switchWorkspace(shared() ? "all" : "local", workspaceId());
        store.openWorkspacePage("projects");
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally { busy.set(false); }
  }
  return <Scroll class="flex-1 bg-background" contentClass="grow justify-center items-center px-6 py-10 gap-5">
    <View class="w-full max-w-2xl items-center gap-1">
      <Text class="text-2xl font-semibold tracking-tight text-foreground">New project</Text>
      <Text class="text-sm text-center text-muted-foreground">{shared() ? "A project in " + (workspace()?.name ?? "this workspace") + ": a name, and the folders it is checked out in, on any machine." : "Choose one or more local folders. Leave the name blank to use the first folder’s name."}</Text>
    </View>
    <View class={COMPOSER_CARD + " w-full max-w-2xl gap-4 p-4"}>
      {(shared() || store.shared.workspaces().length) ? <View class="gap-1.5">
        <Text class="text-xs text-foreground font-medium">Workspace</Text>
        <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS + " w-64"}
          trigger={<Button testID="project-workspace" disabled={!!draft || busy() || !!rootId() || !!staged().length || !!path()} class={field + " flex-row items-center justify-between disabled:opacity-50"}>
            <Text class="text-xs text-foreground">{workspace()?.name || (shared() ? "Unavailable" : "Local")}</Text><Icon name="chevronDown" size={14}/>
          </Button>}>
          <MenuItem class={MENU_ITEM_CLASS} onSelect={() => workspaceId.set("")}><Text class="text-xs text-popover-foreground">Local</Text></MenuItem>
          {store.shared.workspaces().filter(writable).map(w => <MenuItem class={MENU_ITEM_CLASS} onSelect={() => workspaceId.set(w.workspaceId)}>
            <Text class="text-xs text-popover-foreground">{w.name}</Text>
          </MenuItem>)}
        </Menu>
      </View> : null}
      {store.shared.error() ? <Text class="text-xs text-destructive">{store.shared.error()}</Text> : null}
      <View class="gap-1.5">
        <Text class="text-xs text-foreground font-medium">Name</Text>
        <Input testID="new-project-name" accessibilityLabel="Project name" class={field} value={name()} disabled={busy() || !!rootId()}
          placeholder={shared() ? "Project name" : "Defaults to the first folder"} onChange={e => name.set(e.value)} />
      </View>
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class={SECTION_LABEL}>Folders</Text>
          <Text class="text-muted-foreground text-xs">{shared() ? "Optional — add them now or later" : "One machine, as many folders as you like"}</Text>
        </View>
        {staged().length ? <View class="gap-1">{staged().map((p,i) =>
          <View class="h-8 rounded-md bg-accent flex-row items-center gap-2 px-2">
            <Icon name={added().includes(p.key) ? "check" : "folder"} size={14} />
            <Text class="text-foreground text-xs flex-1 truncate font-mono">{p.path}</Text>
            {shared() ? <Text class="text-xs text-muted-foreground">{p.name}</Text> : !i && !name().trim() ? <Text class="text-xs text-muted-foreground">names the project</Text> : null}
            {!added().includes(p.key) ? <Button testID={"unstage-" + i} class="w-5 h-5 rounded items-center justify-center hover:bg-background"
              accessibilityLabel={"Remove " + p.path + " from list"} disabled={busy()} onPress={() => staged.update(rows => rows.filter(row => row !== p))}>
              <Icon name="x" size={14} />
            </Button> : null}
          </View>
        )}</View> : null}
        <View class="gap-1.5">
          <ProjectMachine store={store} shared={shared()} machine={machine()} disabled={busy() || (!!machine() && !!path().trim())} choose={id => chosen.set(id)} />
          {!shared() && staged().length ? <Text class="text-xs text-muted-foreground">A project's folders are on one machine in this workspace. Remove the folders above to pick another.</Text> : null}
        </View>
        <View class="gap-1.5">
          <Text class="text-xs text-foreground font-medium">Folder</Text>
          <FolderAdder stage remote={remote()} value={path()} change={p => { if (!chosen() && shared() && machine()) chosen.set(machine()!.machineId); path.set(p); }} busy={busy() || !canStage()} add={stage} />
        </View>
        {!shared() && store.importableFolders().length ? <View class="gap-1">
          <Text class="text-xs text-muted-foreground">Folders sessions have run in</Text>
          <View class="flex-row flex-wrap gap-1.5">{store.importableFolders().map((f,i) =>
            <Button testID={"folder-" + i} tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{f.path}</Text></Tooltip>}
              class="flex-row items-center gap-1 rounded-full border border-input px-2 h-[22px] hover:bg-accent disabled:opacity-50"
              disabled={busy() || includes(f.path)} onPress={() => stage(f.path)}>
              <Icon name={includes(f.path) ? "check" : "plus"} size={12} />
              <Text class="text-xs text-muted-foreground">{f.name}</Text>
            </Button>
          )}</View>
        </View> : null}
      </View>
      {error() ? <Text class="text-xs text-destructive">{error()}</Text> : null}
      <View class="flex-row items-center justify-end gap-2">
        <Button class="px-4 h-9 rounded-md justify-center hover:bg-accent" disabled={busy()} onPress={() => store.closeWorkspacePage()}>
          <Text class="text-sm font-medium text-foreground">Cancel</Text>
        </Button>
        <Button testID="projects-submit" class={primaryButton} disabled={blocked()} onPress={() => void create()}>
          <Text class="text-sm font-semibold text-primary-foreground">{busy() ? "Creating…" : plan().length > 1 ? "Create with " + plan().length + " folders" : "Create"}</Text>
        </Button>
      </View>
    </View>
    {move.pending() ? <MoveFolderConfirm move={move}/> : null}
  </Scroll>;
}

export function ImportProjectsPage(props: {store: KaxStore}) {
  return <View class="flex-1 bg-background">
    {props.store.shared.selected()
      ? <Text class="p-6 text-sm text-muted-foreground">{workspaceLabels.page.importProjectsLocalOnly}</Text>
      : <LocalImport store={props.store}/>}
  </View>;
}

function LocalImport(props: {store: KaxStore}) {
  const {store} = props;
  let mounted = true;
  effect(()=>()=>{mounted=false;});
  const selected = signal<string[]>([]);
  const busy = signal(false);
  const error = signal("");
  const paths = () => store.importableFolders().map(f => f.path);
  const chosen = () => paths().filter(p => selected().includes(p));
  const all = () => paths().length > 0 && chosen().length === paths().length;
  async function submit() {
    if (busy() || store.shared.selected()) return;
    const machine = store.daemonInfo()?.machineId;
    const current = () => mounted && !store.shared.selected() && store.activeWorkspacePage() === "importProjects" &&
      store.daemonInfo()?.machineId === machine;
    busy.set(true);
    error.set("");
    try {
      for (const path of chosen()) {
        if (!current()) return;
        await store.changeProject({path});
        selected.update(rows => rows.filter(p => p !== path));
      }
      if (current()) store.openWorkspacePage("projects");
    } catch (err) { error.set(String(err)); }
    finally { busy.set(false); }
  }
  return <View class="flex-1 bg-background">
    <Scroll class="flex-1" contentClass="items-center p-6">
      <View class="w-full max-w-[528px] gap-4">
        <View class="flex-row items-center gap-3">
          <View class="flex-1 gap-1">
            <Text class="text-sm text-foreground font-medium">Auto register</Text>
            <Text class="text-xs text-muted-foreground">{store.settings().autoRegisterFolders ? "Detected folders will be registered after you leave this page." : "Detected folders stay out of the workspace until you import them."}</Text>
          </View>
          <Switch checked={store.settings().autoRegisterFolders} trackClass="w-9 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
            thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-4" onChange={e => store.updateSettings({autoRegisterFolders: e.checked})} />
        </View>
        <Text class="text-xs text-muted-foreground pt-4 border-t border-divider">If this machine is shared with a workspace, chats in imported folders can be seen there.</Text>
        <Button class="flex-row items-center gap-3" disabled={busy()} onPress={() => selected.set(all() ? [] : paths())}>
          <Tick checked={all()} /><Text class="text-foreground text-sm">Select all folders</Text>
        </Button>
        <View>{store.importableFolders().map(f =>
          <Button class="flex-row gap-3 items-start border-t border-divider py-3" disabled={busy()}
            onPress={() => selected.update(prev => prev.includes(f.path) ? prev.filter(p => p !== f.path) : [...prev, f.path])}>
            <Tick checked={selected().includes(f.path)} />
            <View class="flex-1 gap-1">
              <Text class="text-foreground text-sm font-medium">{f.name}</Text>
              <Text class="font-mono text-muted-foreground text-xs">{f.path}</Text>
              {f.caution ? <Text class="text-xs text-muted-foreground">{"Review before importing: " + f.caution}</Text> : null}
            </View>
            <Text class="text-muted-foreground text-xs">{"Sessions: " + f.sessionCount}</Text>
          </Button>
        )}</View>
      </View>
    </Scroll>
    <View class="items-center p-4 border-t border-divider gap-2">
      {error() ? <Text class="text-destructive text-xs">{error()}</Text> : null}
      <Button class={primaryButton} disabled={busy() || !chosen().length} onPress={() => void submit()}>
        <Text class="text-sm text-primary-foreground">Import selected folders</Text>
      </Button>
    </View>
  </View>;
}

function Tick(props: {checked: boolean}) {
  return <View class="w-3.5 h-3.5 rounded-sm border border-input items-center justify-center">{props.checked ? <Icon name="check" size={12} /> : null}</View>;
}

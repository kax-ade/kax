import { Scroll, signal, Text, View } from "nsh";
import { Button, Input, Switch, Tooltip } from "nsh/base";
import { LocalDaemon } from "kax-native";
import type { KaxStore } from "../../store";
import { pathKey } from "../../projects";
import { Icon } from "../../ui/icons";
import { COMPOSER_CARD, SECTION_LABEL, TOOLTIP_CLASS } from "../../ui/tokens";

export const smallButton = "h-8 px-3 rounded-md bg-accent hover:bg-row-selected justify-center disabled:opacity-40";
export const primaryButton = "h-9 px-4 rounded-md bg-primary hover:bg-primary/90 justify-center disabled:opacity-40";
export const field = "h-8 rounded-sm border border-input px-2 bg-background text-xs text-foreground";

export function FolderAdder(props: {
  value: string; change: (path: string) => void; add: (path: string) => void; busy: boolean; stage?: boolean;
}) {
  const error = signal("");
  async function browse() {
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
      <Button class={smallButton} disabled={props.busy} onPress={() => void browse()}>
        <Text class="text-xs text-foreground font-semibold">Browse…</Text>
      </Button>
      <Button testID="stage-folder" class={smallButton} disabled={props.busy || !props.value.trim()} onPress={() => props.add(props.value.trim())}>
        <Text class="text-xs text-foreground font-semibold">{props.stage ? "Add to list" : "Add folder"}</Text>
      </Button>
    </View>
    {error() ? <Text class="text-xs text-destructive">{error()}</Text> : null}
  </View>;
}

export function NewProjectPage(props: {store: KaxStore}) {
  const {store} = props;
  const staged = signal<string[]>([]);
  const added = signal<string[]>([]);
  const path = signal("");
  const busy = signal(false);
  const error = signal("");
  const rootId = signal<string | undefined>(undefined);
  const includes = (p: string) => staged().some(row => pathKey(row) === pathKey(p));
  const plan = () => path().trim() && !includes(path().trim()) ? [...staged(), path().trim()] : staged();
  function stage(p: string) {
    if (!p || busy()) return;
    if (includes(p)) { error.set("Already in the list: " + p); return; }
    error.set("");
    staged.update(prev => [...prev, p]);
    if (p === path().trim()) path.set("");
  }
  async function create() {
    if (!plan().length || busy()) return;
    const paths = plan();
    staged.set(paths);
    path.set("");
    busy.set(true);
    error.set("");
    for (const folder of paths) {
      if (added().includes(folder)) continue;
      try {
        const root = await store.previewFolder(folder);
        const existing = store.projects().find(p => p.machineId === store.daemonInfo()?.machineId && pathKey(p.path || "") === pathKey(root));
        if (existing) throw new Error("Already registered. Use Edit project → Folders to move this folder.");
        const result = await store.changeProject({path: folder, parent: rootId()});
        if (!rootId()) {
          if (!result.projectId || result.parentProjectId) throw new Error("This folder already belongs to another project.");
          rootId.set(result.projectId);
        }
        added.update(prev => [...prev, folder]);
      } catch (err) {
        error.set(folder + ": " + (err instanceof Error ? err.message : String(err)));
        busy.set(false);
        return;
      }
    }
    busy.set(false);
    if (store.activeWorkspacePage() === "newProject") store.openWorkspacePage("projects");
  }
  return <Scroll class="flex-1 bg-background" contentClass="grow justify-center items-center px-6 py-10 gap-5">
    <View class="w-full max-w-2xl items-center gap-1">
      <Text class="text-2xl font-semibold tracking-tight text-foreground">New project</Text>
      <Text class="text-sm text-center text-muted-foreground">A project is one or more folders on a machine. The first folder names it; the rest are filed under it.</Text>
    </View>
    <View class={COMPOSER_CARD + " w-full max-w-2xl gap-4 p-4"}>
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class={SECTION_LABEL}>Folders</Text>
          <Text class="text-muted-foreground text-xs">One machine, as many folders as you like</Text>
        </View>
        {staged().length ? <View class="gap-1">{staged().map((p,i) =>
          <View class="h-8 rounded-md bg-accent flex-row items-center gap-2 px-2">
            <Icon name={added().includes(p) ? "check" : "folder"} size={14} />
            <Text class="text-foreground text-xs flex-1 truncate font-mono">{p}</Text>
            {!i ? <Text class="text-xs text-muted-foreground">names the project</Text> : null}
            {!added().includes(p) ? <Button testID={"unstage-" + i} class="w-5 h-5 rounded items-center justify-center hover:bg-background"
              accessibilityLabel={"Remove " + p + " from list"} disabled={busy()} onPress={() => staged.update(rows => rows.filter(row => row !== p))}>
              <Icon name="x" size={14} />
            </Button> : null}
          </View>
        )}</View> : null}
        <View class="gap-1.5">
          <Text class="text-xs text-foreground font-medium">Machine</Text>
          <View class={field + " flex-row items-center justify-between " + (staged().length ? "opacity-50" : "")}>
            <Text class="text-xs text-foreground">{store.machineDisplayName(store.daemonInfo()?.machineId ?? "local", "local")}</Text>
            <Icon name="chevronDown" size={14} />
          </View>
          {staged().length ? <Text class="text-xs text-muted-foreground">A project's folders are on one machine in this workspace. Remove the folders above to pick another.</Text> : null}
        </View>
        <View class="gap-1.5">
          <Text class="text-xs text-foreground font-medium">Folder</Text>
          <FolderAdder stage value={path()} change={p => path.set(p)} busy={busy()} add={stage} />
        </View>
        {store.importableFolders().length ? <View class="gap-1">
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
        <Button testID="projects-submit" class={primaryButton} disabled={busy() || !plan().length} onPress={() => void create()}>
          <Text class="text-sm font-semibold text-primary-foreground">{busy() ? "Creating…" : plan().length > 1 ? "Create with " + plan().length + " folders" : "Create"}</Text>
        </Button>
      </View>
    </View>
  </Scroll>;
}

export function ImportProjectsPage(props: {store: KaxStore}) {
  const {store} = props;
  const selected = signal<string[]>([]);
  const busy = signal(false);
  const error = signal("");
  const paths = () => store.importableFolders().map(f => f.path);
  const chosen = () => paths().filter(p => selected().includes(p));
  const all = () => paths().length > 0 && chosen().length === paths().length;
  async function submit() {
    busy.set(true);
    error.set("");
    try {
      for (const path of chosen()) {
        await store.changeProject({path});
        selected.update(rows => rows.filter(p => p !== path));
      }
      if (store.activeWorkspacePage() === "importProjects") store.openWorkspacePage("projects");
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

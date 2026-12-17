import { cleanup, effect, signal, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { pathKey, projectMachines, writable } from "../../projects";
import { localFiling } from "../../localFiling";
import type { KaxStore } from "../../store";
import { creationLabels, FolderAdder } from "../pages/NewProjectPage";
import { moveConfirmation, MoveFolderConfirm } from "../pages/MoveFolderConfirm";

export function DraftAddFolderDialog(props: { store: KaxStore; close: (picked: boolean) => void }) {
  const {store} = props;
  const project = store.draftProject()!;
  const origin = store.spawnOrigin();
  const machine = store.draftMachine();
  const workspace = store.shared.selected();
  const move = moveConfirmation();
  const path = signal("");
  const busy = signal(false);
  const error = signal("");
  let alive = true;
  cleanup(() => { alive = false; });
  const sameDraft = () => alive && workspace === store.shared.selected() && machine === store.draftMachine() &&
    store.draftProject()?.key === project.key && origin === store.spawnOrigin();
  effect(() => {
    if (!sameDraft()) props.close(true);
  });
  const remote = () => {
    if (!workspace) return undefined;
    const host = projectMachines(store.remoteMachines(),workspace).find(m => m.machineId === machine);
    return host ? {store,machine:host} : null;
  };
  function check() {
    if (!sameDraft() || store.draftWriteBlock() ||
        (workspace && !store.shared.workspaces().some(w => w.workspaceId === workspace && writable(w)))) {
      throw new Error("This project is no longer writable on the selected machine.");
    }
  }
  async function add(candidate: string) {
    candidate = candidate.trim();
    if (busy() || !candidate || !sameDraft()) return;
    busy.set(true);
    error.set("");
    try {
      check();
      let registered = candidate;
      if (workspace && project.root.sharedId) {
        const result = await store.shared.add(workspace,project.root.sharedId,machine,candidate,async holder => {
          check();
          const accepted = await move.ask(candidate,holder);
          check();
          return accepted;
        });
        if (result === false) return;
        if (typeof result === "string" && result.trim()) registered = result;
      } else {
        if (workspace || store.spawnOrigin() !== "local" || !project.root.projectId) throw new Error("Choose a local project.");
        registered = await store.previewFolder(candidate);
        check();
        const filing=localFiling(store,machine,registered,project.root.projectId,()=>sameDraft() && !store.draftWriteBlock());
        if (filing.moveFrom!==undefined && !await move.ask(registered,filing.moveFrom)) return;
        check();
        if (!filing.already) {
          const row = await filing.submit(registered);
          registered = row.path || registered;
        }
      }
      if (!sameDraft()) return;
      const folder = store.draftProject()?.folders.find(f => f.path && pathKey(f.path) === pathKey(registered));
      if (!folder?.path) throw new Error("Refresh the project to check its registered folders.");
      store.chooseDraftLocation(store.draftProject(),folder.path);
      props.close(true);
    } catch (err) {
      if (alive) error.set(copy().addFolder.failed.replace(/{{(path|message)}}/g,(_,key)=>
        key==="path"?candidate:err instanceof Error ? err.message : String(err)));
    } finally {
      if (alive) busy.set(false);
    }
  }
  const copy=()=>creationLabels(store).project;
  const title = () => copy().addFolder.title.replace("{{project}}",()=>project.root.name);
  return <>
    <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50"
      class="m-auto w-[512px] max-w-[95%] p-5 rounded-xl bg-background gap-3"
      onOpenChange={e => { if (!e.open && !busy()) props.close(false); }}>
      <Text class="text-base font-semibold text-foreground">{title()}</Text>
      <Text class="text-sm text-muted-foreground">{store.machineDisplayName(machine,origin)}</Text>
      <FolderAdder store={store} destination={project.key} value={path()} change={v => path.set(v)} busy={busy()} remote={remote()} add={p => void add(p)} />
      {error() ? <Text accessibilityLiveRegion="assertive" class="text-sm text-destructive">{error()}</Text> : null}
      <View class="flex-row justify-end">
        <Button testID="draft-cancel-add" class="px-3 h-8 rounded-md hover:bg-accent" disabled={busy()} onPress={() => props.close(false)}>
          <Text class="text-sm text-foreground">{copy().panel.cancel}</Text>
        </Button>
      </View>
    </Dialog>
    {move.pending() ? <MoveFolderConfirm labels={copy().moveFolder} move={move} /> : null}
  </>;
}

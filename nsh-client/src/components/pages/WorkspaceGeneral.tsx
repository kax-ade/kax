import { effect, signal, Text, untracked, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import type { KaxStore } from "../../store";
import { canManageWorkspace, discoveryLocked } from "../../workspaceTrust";
import { field, smallButton } from "./NewProjectPage";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const roles = {
  owner:"You created this workspace. You can rename it, manage members and invite people.",
  admin:"You can rename this workspace, manage members and invite people.",
  member:"You can work in this workspace. Renaming and inviting are the owner's and admins'.",
  viewer:"You can watch sessions in this workspace but not drive them.",
};

export function WorkspaceGeneral(props:{store:KaxStore}) {
  const store = props.store;
  const initial = untracked(()=>store.shared.workspaces().find(w=>w.workspaceId===store.workspaceTarget().workspace)!);
  const workspace = () => store.shared.workspaces().find(w=>w.workspaceId===initial.workspaceId) ?? initial;
  const editor = untracked(()=>store.shared.workspaceEditor(initial.workspaceId));
  const name = signal(initial.name);
  const visibility = signal(initial.visibility ?? "private");
  const description = signal(initial.description ?? "");
  const busy = signal(false);
  const feedback = signal("");
  const error = signal("");
  const locked = () => discoveryLocked(workspace());
  const visible = () => workspace().trustUnknown ? workspace().visibility ?? "private" : locked() ? "private" : visibility();
  const disabled = () => busy() || !canManageWorkspace(workspace()) ||
    store.relayState() !== "connected" || initial.workspaceId !== store.shared.selected();
  const changedName = () => !!name().trim() && name().trim() !== workspace().name;
  const changedDiscovery = () => visible() !== (workspace().visibility ?? "private") ||
    description().trim() !== (workspace().description ?? "").trim();
  function reset() {
    feedback.set("");
    error.set("");
  }
  let seed = initial;
  effect(() => {
    const next = workspace();
    if (next === seed) return;
    if (untracked(name) === seed.name) name.set(next.name);
    if (untracked(description) === (seed.description ?? "")) description.set(next.description ?? "");
    // Never restore public visibility accidentally when a peer made it private.
    if (seed.visibility !== next.visibility || discoveryLocked(next)) {
      visibility.set(discoveryLocked(next) ? "private" : next.visibility ?? "private");
    }
    if (seed.role !== next.role || seed.name !== next.name || seed.visibility !== next.visibility ||
        seed.description !== next.description) reset();
    seed = next;
  });
  async function submit(rename:boolean) {
    if (disabled() || (rename ? !changedName() : workspace().trustUnknown || !changedDiscovery())) return;
    reset();
    busy.set(true);
    try {
      await editor.update(rename ? {name:name().trim()} : {visibility:visible(),description:description().trim()});
      if (rename) name.set(workspace().name);
      else description.set(workspace().description ?? "");
      feedback.set(rename ? "Renamed." : "Saved.");
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  }
  const date = () => workspace().createdAt ?? "";
  const privateMode = () => workspace().pinnedPrivate || workspace().trustMode === "private";
  return <View class="gap-4">
    <View class="gap-2">
      <Text class="text-xs font-medium text-foreground">Name</Text>
      <View class="flex-row items-center gap-2">
        <Input testID="workspace-name" accessibilityLabel="Workspace name" class={field+" flex-1 max-w-xs"}
          value={name()} disabled={disabled()} onChange={e=>{reset(); name.set(e.value);}} onSubmit={()=>void submit(true)}/>
        <Button testID="workspace-rename" class={smallButton} disabled={disabled() || !changedName()}
          tooltip={canManageWorkspace(workspace()) ? undefined : <Tooltip class={TOOLTIP_CLASS}>
            <Text class="text-xs text-popover-foreground">Only the workspace owner and admins can rename it.</Text>
          </Tooltip>} onPress={()=>void submit(true)}>
          <Text class="text-xs text-foreground">Rename</Text>
        </Button>
      </View>
      {feedback()==="Renamed." ? <Text class="text-xs text-muted-foreground">{feedback()}</Text> : null}
    </View>
    <View class="gap-1">
      <Text class="text-xs font-medium text-foreground">Your role</Text>
      <Text class="text-sm text-foreground">{workspace().role}</Text>
      <Text class="text-xs text-muted-foreground">{roles[workspace().role]}</Text>
    </View>
    <View class="gap-1">
      <Text class="text-xs font-medium text-foreground">Trust mode</Text>
      <Text class="text-sm text-foreground">{privateMode() ? "Private (end-to-end encrypted)" :
        workspace().trustUnknown ? "Unknown" : "Trusted relay"}</Text>
      <Text class="text-xs text-muted-foreground">{privateMode()
        ? "Only members' devices can read this workspace's sessions. The server sees ciphertext, holds no keys, and sharees require your root signature."
        : workspace().trustUnknown ? "Could not read this device's private workspace settings."
        : "This server is trusted with the workspace's sessions: traffic is encrypted in transit, and the server decides who may reach what."}</Text>
      {workspace().pinnedPrivate && workspace().trustMode !== "private" ?
        <Text class="text-xs text-destructive">This workspace is pinned private on this device, even though the server now reports it as trusted.</Text> : null}
    </View>
    <View class="gap-2 border-t border-divider pt-4">
      <Text class="text-xs font-medium text-foreground">Visibility</Text>
      <View class="flex-row gap-1">
        {(["private","public"] as const).map(mode=><Button testID={"workspace-"+mode}
          class={"h-8 px-3 rounded-md justify-center disabled:opacity-60 "+(visible()===mode?"bg-primary":"bg-muted")} disabled={disabled() || locked()}
          onPress={()=>{reset(); visibility.set(mode);}}>
          <Text class={"text-xs "+(visible()===mode?"text-primary-foreground":"text-foreground")}>{mode==="public"?"Public":"Private"}</Text>
        </Button>)}
      </View>
      <Text class="text-xs text-muted-foreground">{workspace().trustUnknown ? "Visibility and description cannot be edited until this device's trust settings are available."
        : privateMode() ? "Private (end-to-end encrypted) workspaces cannot be made public."
        : visible()==="public" ? "Signed-in users on this server can find this workspace and request to join. Approved requests always land as viewer."
        : "Only invited members can see or join this workspace."}</Text>
      <Text class="text-xs font-medium text-foreground">Description</Text>
      <View class="flex-row items-center gap-2">
        <Input testID="workspace-description" accessibilityLabel="Workspace description" class={field+" flex-1 max-w-md"}
          placeholder="Optional summary shown to people discovering this workspace" disabled={disabled() || !!workspace().trustUnknown}
          value={description()} onChange={e=>{reset(); description.set(e.value.slice(0,500));}} onSubmit={()=>void submit(false)}/>
        <Button testID="workspace-save-discovery" class={smallButton} disabled={disabled() || !!workspace().trustUnknown || !changedDiscovery()} onPress={()=>void submit(false)}>
          <Text class="text-xs text-foreground">Save</Text>
        </Button>
      </View>
      {feedback()==="Saved." ? <Text class="text-xs text-muted-foreground">{feedback()}</Text> : null}
    </View>
    {error() ? <Text class="text-xs text-destructive">{error()}</Text> : null}
    {date() ? <View class="gap-1">
      <Text class="text-xs font-medium text-foreground">Created</Text>
      <Text class="text-sm text-foreground">{Number.isFinite(Date.parse(date())) ? new Date(date()).toISOString().slice(0,10) : date()}</Text>
    </View> : null}
  </View>;
}

import { effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import { formatBytes } from "../../../../packages/client/src/components/project/idleWorktrees";
import type { KaxStore } from "../../store";
import { formatRelativeTime, TOOLTIP_CLASS } from "../../ui/tokens";
import { Icon } from "../../ui/icons";

type Inventory = KaxStore["worktrees"];
type Row = ReturnType<Inventory["idle"]>[number];
const button = "h-8 px-3 rounded-md justify-center disabled:opacity-40";

function size(rows: Row[]) {
  if (rows.some(r => r.worktree.diskBytes === undefined)) return "";
  return formatBytes(rows.reduce((n,r) => n + (r.worktree.diskBytes ?? 0),0));
}

export function IdleWorktrees({inventory}:{inventory:Inventory}) {
  const open = signal(false);
  const dialog = () => {
    inventory.list(true);
    open.set(true);
  };
  return <>
    {inventory.idle().length ? <View class="gap-2 border-t border-divider pt-3">
      <Text class="text-xs text-foreground">{"Idle worktrees on this machine: " + inventory.idle().length +
        (size(inventory.idle()) ? ", about " + size(inventory.idle()) : "") +
        ". Their chats have ended and nothing in them is uncommitted or unpushed, so they can be removed."}</Text>
      <Button testID="review-idle" class={button + " self-start border border-input hover:bg-accent"} onPress={dialog}>
        <Text class="text-xs text-foreground">Review idle worktrees…</Text>
      </Button>
    </View> : null}
    {open() ? <Cleanup inventory={inventory} close={() => open.set(false)}/> : null}
  </>;
}

function Cleanup({inventory,close}:{inventory:Inventory;close:()=>void}) {
  const skipped = signal<string[]>([]);
  const deleteRefs = signal(true);
  const confirming = signal<{ids:string[];deleteRefs:boolean} | null>(null);
  const running = signal(false);
  const results = signal<{row:Row;error?:string}[]>([]);
  const result = (id:string) => results().find(r => r.row.worktree.worktreeId === id);
  const pending = () => inventory.idle().filter(r => !result(r.worktree.worktreeId));
  const chosen = () => pending().filter(({worktree:w}) => confirming()?.ids.includes(w.worktreeId) ?? !skipped().includes(w.worktreeId));
  const removed = () => results().filter(r => !r.error).length;
  effect(() => {
    if (confirming() && !running() && !chosen().length) confirming.set(null);
  });
  function review() {
    confirming.set({ids:chosen().map(r=>r.worktree.worktreeId),deleteRefs:deleteRefs()});
  }
  async function remove() {
    const batch = confirming();
    if (running() || !batch) return;
    running.set(true);
    try {
      for (const id of batch.ids) {
        const row = chosen().find(r => r.worktree.worktreeId === id);
        if (!row) continue;
        try {
          await inventory.remove(id,batch.deleteRefs && row.worktree.ref !== "HEAD");
          results.update(rows => [...rows,{row}]);
        } catch (err) {
          results.update(rows => [...rows,{row,error:err instanceof Error ? err.message : String(err)}]);
        }
      }
    } finally {
      confirming.set(null);
      running.set(false);
    }
  }
  return <Dialog open accessibilityLabel="Clean up idle worktrees" backdropClass="bg-black/50"
    class="m-auto w-[512px] max-w-[90%] max-h-[90%] rounded-xl bg-background p-5 gap-4 shadow-lg"
    onOpenChange={e => {if (!e.open && !running()) close();}}>
    <View class="flex-row items-center gap-2">
      <Text class="text-base text-foreground font-semibold flex-1">Clean up idle worktrees</Text>
      <Button accessibilityLabel="Close" class="w-6 h-6 rounded hover:bg-accent justify-center items-center" disabled={running()} onPress={close}>
        <Icon name="x" size={14}/>
      </Button>
    </View>
    <Text class="text-sm text-muted-foreground">These worktrees have no chat running, nothing uncommitted and no commit that is not also on the main branch or a remote — submodules included. Each one is checked again just before it is removed.</Text>
    {inventory.error() ? <Text class="text-xs text-destructive">{inventory.error()}</Text> : null}
    {!pending().length && !results().length ? <Text class="text-xs text-muted-foreground">No idle worktrees right now.</Text> : null}
    <Scroll class="max-h-80 shrink" contentClass="gap-1">
      {[...pending(),...results().map(r => r.row)].map(({project,worktree:w}) => {
        const id = w.worktreeId;
        const outcome = result(id);
        return <Button testID={"idle-"+id} accessibilityLabel={"Remove the worktree "+w.ref}
          class="flex-row gap-2 rounded-md border border-divider px-2 py-1.5"
          disabled={!!confirming() || !!outcome}
          onPress={() => skipped.update(ids => ids.includes(id) ? ids.filter(i=>i!==id) : [...ids,id])}>
          {outcome ? <Icon name={outcome.error?"circleX":"circleCheck"} tone={outcome.error?"destructive":"ok"}/> :
            <Tick checked={chosen().some(r=>r.worktree.worktreeId===id)}/>}
          <View class="flex-1 gap-1">
            <View class="flex-row items-center gap-1.5">
              <Icon name="gitBranch" size={12}/>
              <Text class="text-xs text-foreground font-medium truncate">{w.ref}</Text>
              <Text class="text-xs text-muted-foreground truncate">{project.name}</Text>
            </View>
            <View tooltip={<Tooltip class={TOOLTIP_CLASS}><Text selectable class="text-xs text-popover-foreground">{w.path}</Text></Tooltip>}>
              <Text class="text-[10px] font-mono text-muted-foreground truncate">{w.path}</Text>
            </View>
            <Text class="text-[10px] text-muted-foreground">{w.lastActivityAt?"Last worked in "+formatRelativeTime(w.lastActivityAt):"No chat has run here yet"}</Text>
            {outcome?.error ? <Text class="text-xs text-destructive">{outcome.error}</Text> : null}
          </View>
          <Text class="text-xs text-muted-foreground">{w.diskBytes===undefined?"measuring…":formatBytes(w.diskBytes)}</Text>
        </Button>;
      })}
    </Scroll>
    {pending().length ? <Button class="flex-row gap-2" disabled={!!confirming()} onPress={()=>deleteRefs.set(!deleteRefs())}>
      <Tick checked={deleteRefs()}/>
      <View class="flex-1 gap-1">
        <Text class="text-xs text-foreground">Also delete their branches</Text>
        <Text class="text-xs text-muted-foreground">Safe here: every commit on them is also on the main branch or a remote.</Text>
      </View>
    </Button> : null}
    {confirming() ? <Text class="text-xs text-destructive">{"Delete "+chosen().length+" worktree folders, freeing "+
      (size(chosen()) || "an unknown amount of disk space")+"? A worktree that has changed since it was listed is skipped, not removed."}</Text> : null}
    {removed() && !running() ? <Text class="text-xs text-muted-foreground">{"Removed "+removed()+"."}</Text> : null}
    <View class="flex-row justify-end gap-2">
      <Button testID="idle-close" class={button+" hover:bg-accent"} disabled={running()} onPress={()=>confirming()?confirming.set(null):close()}>
        <Text class="text-xs text-foreground">{confirming()?"Cancel":"Close"}</Text>
      </Button>
      {chosen().length ? <Button testID={confirming()?"idle-submit":"idle-review"} class={button+" bg-destructive"} disabled={running()}
        onPress={()=>confirming()?void remove():review()}>
        <Text class="text-xs text-white font-medium">{confirming()?"Delete "+chosen().length:"Remove "+chosen().length+(size(chosen())?" ("+size(chosen())+")":"")+"…"}</Text>
      </Button> : null}
    </View>
  </Dialog>;
}

function Tick(props:{checked:boolean}) {
  return <View class="w-4 h-4 rounded-sm border border-input items-center justify-center">{props.checked?<Icon name="check" size={13}/>:null}</View>;
}

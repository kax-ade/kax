import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import { formatBytes } from "../../../../packages/client/src/components/project/idleWorktrees";
import type { KaxStore } from "../../store";
import { activityLabel, sidebarCatalog } from "../../locale";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { Icon } from "../../ui/icons";

type Inventory = KaxStore["worktrees"];
type Row = ReturnType<Inventory["idle"]>[number];
const button = "h-8 px-3 rounded-md justify-center disabled:opacity-40";

export function idleSize(rows: Row[]) {
  if (!rows.length || rows.some(r => r.worktree.diskBytes === undefined)) return "";
  return formatBytes(rows.reduce((n,r) => n + (r.worktree.diskBytes ?? 0),0));
}

export function IdleWorktrees(props:{store:KaxStore;close:()=>void}) {
  const inventory=()=>props.store.worktrees;
  let disposed=false;
  cleanup(()=>{disposed=true;});
  const copy=()=>sidebarCatalog(props.store.settings().locale);
  const tree=()=>copy().project.worktrees;
  const t=()=>tree().idle;
  const skipped = signal<string[]>([]);
  const deleteRefs = signal(true);
  const confirming = signal<{ids:string[];deleteRefs:boolean} | null>(null);
  const running = signal(false);
  const results = signal<{row:Row;error?:string}[]>([]);
  const result = (id:string) => results().find(r => r.row.worktree.worktreeId === id);
  const pending = () => inventory().idle().filter(r => !result(r.worktree.worktreeId));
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
    const selected = chosen();
    running.set(true);
    try {
      for (const row of selected) {
        if (disposed) break;
        const id = row.worktree.worktreeId;
        try {
          await inventory().remove(id,batch.deleteRefs && row.worktree.ref !== "HEAD");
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
  return <Dialog open accessibilityLabel={t().title} backdropClass="bg-black/50"
    class="m-auto w-[512px] max-w-[90%] max-h-[90%] rounded-xl bg-background p-5 gap-4 shadow-lg"
    onOpenChange={e => {if (!e.open && !running()) props.close();}}>
    <View class="flex-row items-center gap-2">
      <Text class="text-base text-foreground font-semibold flex-1">{t().title}</Text>
      <Button accessibilityLabel={t().close} class="w-6 h-6 rounded hover:bg-accent justify-center items-center" disabled={running()} onPress={props.close}>
        <Icon name="x" size={14}/>
      </Button>
    </View>
    <Text class="text-sm text-muted-foreground">{t().lead}</Text>
    {inventory().error() ? <Text class="text-xs text-destructive">{inventory().error()}</Text> : null}
    {!pending().length && !results().length ? <Text class="text-xs text-muted-foreground">{t().none}</Text> : null}
    <Scroll class="max-h-80 shrink" contentClass="gap-1">
      {[...pending(),...results().map(r => r.row)].map(({project,worktree:w}) => {
        const id = w.worktreeId;
        const outcome = result(id);
        return <Button testID={"idle-"+id} accessibilityLabel={outcome?w.ref+" "+(outcome.error?t().refusedAria:t().removedAria):t().selectAria.replace("{{ref}}",()=>w.ref)}
          accessibilityState={outcome?undefined:{checked:chosen().some(r=>r.worktree.worktreeId===id)}}
          class="flex-row gap-2 rounded-md border border-divider px-2 py-1.5"
          disabled={running() || !!confirming() || !!outcome}
          onPress={() => skipped.update(ids => ids.includes(id) ? ids.filter(i=>i!==id) : [...ids,id])}>
          {outcome ? <Icon name={outcome.error?"circleX":"circleCheck"} tone={outcome.error?"destructive":"ok"}/> :
            <Tick checked={chosen().some(r=>r.worktree.worktreeId===id)}/>}
          <View class="flex-1 gap-1">
            <View class="flex-row items-center gap-1.5">
              <Icon name="gitBranch" size={12}/>
              <Text class="text-xs text-foreground font-medium truncate">{w.ref}</Text>
              <Text class="text-xs text-muted-foreground truncate">{project.name}</Text>
            </View>
            <View tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{w.path}</Text></Tooltip>}>
              <Text class="text-[10px] font-mono text-muted-foreground truncate">{w.path}</Text>
            </View>
            <Text class="text-[10px] text-muted-foreground">{w.lastActivityAt?tree().lastActivity.replace("{{when}}",()=>activityLabel(Date.parse(w.lastActivityAt!),copy().session.sessionList)):tree().neverUsed}</Text>
            {outcome?.error ? <Text class="text-xs text-destructive">{outcome.error}</Text> : null}
          </View>
          <Text class="text-xs text-muted-foreground">{w.diskBytes===undefined?t().measuring:formatBytes(w.diskBytes)}</Text>
        </Button>;
      })}
    </Scroll>
    {pending().length ? <Button class="flex-row gap-2" accessibilityState={{checked:deleteRefs()}} disabled={running() || !!confirming()} onPress={()=>deleteRefs.set(!deleteRefs())}>
      <Tick checked={deleteRefs()}/>
      <View class="flex-1 gap-1">
        <Text class="text-xs text-foreground">{t().deleteRefs}</Text>
        <Text class="text-xs text-muted-foreground">{t().deleteRefsHint}</Text>
      </View>
    </Button> : null}
    {confirming() ? <Text class="text-xs text-destructive">{t().confirm.replace("{{count}}",String(chosen().length)).replace("{{size}}",idleSize(chosen())||t().sizeUnknown)}</Text> : null}
    {removed() && !running() ? <Text class="text-xs text-muted-foreground">{t().done.replace("{{count}}",String(removed()))}</Text> : null}
    <View class="flex-row justify-end gap-2">
      <Button testID="idle-close" class={button+" hover:bg-accent"} disabled={running()} onPress={()=>confirming()?confirming.set(null):props.close()}>
        <Text class="text-xs text-foreground">{confirming()?tree().cancel:t().close}</Text>
      </Button>
      {chosen().length ? <Button testID={confirming()?"idle-submit":"idle-review"} class={button+" bg-destructive"} disabled={running()}
        onPress={()=>confirming()?void remove():review()}>
        <Text class="text-xs text-white font-medium">{(confirming()?t().removeCta:idleSize(chosen())?t().reviewCtaSized:t().reviewCta).replace("{{count}}",String(chosen().length)).replace("{{size}}",idleSize(chosen()))}</Text>
      </Button> : null}
    </View>
  </Dialog>;
}

function Tick(props:{checked:boolean}) {
  return <View class="w-4 h-4 rounded-sm border border-input items-center justify-center">{props.checked?<Icon name="check" size={13}/>:null}</View>;
}

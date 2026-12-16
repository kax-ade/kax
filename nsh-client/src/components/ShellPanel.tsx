import { computed, effect, Scroll, signal, Text, untracked, View, type ScrollRef } from "nsh";
import { Button } from "nsh/base";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../store";
import type { TaskTab } from "../taskOutput";
import { formatRelativeTime } from "../ui/tokens";
import { monoFamily } from "../fonts";
import { providerLabel } from "../ui/ProviderIcon";
import { Icon } from "../ui/icons";

const t = session.shells;

export function ShellPanel(props:{store:KaxStore;tab:TaskTab}) {
  const {store,tab} = props;
  const current = computed(()=>store.taskOutput.current(tab));
  const chat = computed(()=>current()?store.activeSession():null);
  const row = computed(()=>current()?store.activeTranscriptDisplay().board().shells.find(r=>r.taskId===tab.taskId):undefined);
  const running = computed(()=>row()?.status==="running");
  const log = signal("");
  const error = signal("");
  const retry = signal(0);
  const offline = computed(()=>store.taskOutput.offline(tab.origin,tab.machineId));
  let offset:number|undefined;
  let scroll:ScrollRef|null = null;
  let follow = true;
  // Re-arm only when the task stops, never on a fresh log or roster snapshot.
  effect(()=>{
    if (!current()) {
      log.set("");
      error.set("");
      offset=undefined;
      follow=true;
      return;
    }
    retry();
    const reason = offline();
    if (reason) {
      error.set(reason);
      return;
    }
    const repeat = running();
    let timer:ReturnType<typeof setTimeout>|undefined;
    let cancel:(()=>void)|void;
    function read() {
      cancel = store.taskOutput.read(tab,offset,(window,reason)=>{
        error.set(reason ?? "");
        if (window) {
          const before = offset ?? 0;
          offset = window.offset;
          if (window.text) log.update(old=>{
            const next = (old+window.text).slice(-2*1024*1024);
            return /^[\uDC00-\uDFFF]/u.test(next) ? next.slice(1) : next;
          });
          // A final burst can exceed one read. Drain it without polling
          // forever if a file stops growing or an incomplete UTF-8 tail stalls.
          if (!repeat && window.offset>before && window.offset<window.size) {
            timer=setTimeout(read,0);
            return;
          }
        }
        if (repeat) timer=setTimeout(read,1000);
      });
    }
    untracked(read);
    return ()=>{
      if (timer!==undefined) clearTimeout(timer);
      cancel?.();
    };
  });

  const status = computed(()=>{
    const shell = row();
    if (!shell) return "";
    const when = formatRelativeTime(shell.startedAt);
    if (running()) return t.statusRunning+(when?" · "+t.startedAgo.replace("{{when}}",when):"");
    return (shell.status==="failed"?t.statusFailed:t.statusDone)+
      (shell.exitCode===undefined?"":" · "+t.exitCode.replace("{{code}}",String(shell.exitCode)));
  });
  return <View class="flex-1 bg-background" testID="shell-panel">
    <View class="gap-1 border-b border-divider px-3 py-2">
      <View class="flex-row items-center gap-2">
        <Icon name="terminal" size={16} tone="muted"/>
        <Text class="flex-1 text-sm font-medium text-foreground truncate">{row()?.label ?? tab.taskId}</Text>
        <Text class={row()?.status==="failed"?"text-xs text-destructive":"text-xs text-muted-foreground"}>{status()}</Text>
      </View>
      <Text class="text-muted-foreground text-xs line-clamp-3" style={{fontFamily:monoFamily()}}>{row()?.command ?? t.unknown}</Text>
    </View>
    <Scroll ref={node=>{scroll=node;}} class="flex-1" contentClass="px-3 py-2"
      onScroll={e=>{follow=e.contentSize.height-e.offset.y-e.size.height<8;}}>
      <View onLayout={()=>{if(follow) scroll?.scrollToEnd({animated:false});}}>
        <Text testID="shell-log" accessibilityLiveRegion="polite" class="text-xs text-foreground" style={{fontFamily:monoFamily()}}>
          {log() || (error()?"":t.empty)}
        </Text>
      </View>
    </Scroll>
    {error()?<Text testID="shell-unavailable" role="alert" class="text-xs text-destructive p-2">
      {t.unavailable.replace("{{reason}}",()=>error())}</Text>:null}
    {error() && !running() && !offline()?<Button class="p-2" onPress={()=>retry.update(n=>n+1)}>
      <Text class="text-xs text-foreground">Retry</Text>
    </Button>:null}
    {chat()?<View class="rounded-md bg-accent m-2 px-3 py-2 gap-1">
      <Text class="text-xs text-muted-foreground">{t.readOnly.replace("{{vendor}}",providerLabel(chat()?.vendor ?? "claude"))}</Text>
      <Button testID="shell-parent" onPress={()=>{
        if (!current()) return;
        store.closeTab(tab.id);
        store.focusChat.update(n=>n+1);
      }}>
        <Text class="text-xs text-foreground underline truncate">{session.subagents.openParent.replace("{{title}}",()=>
          chat()?.title || chat()?.name || tab.sessionId)}</Text>
      </Button>
    </View>:null}
  </View>;
}

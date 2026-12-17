import { holdWorkspaceShortcuts } from "../../keybindings";
import { computed, effect, signal, Text, View } from "nsh";
import { Button, Dialog, Terminal, Tooltip, type TerminalRef } from "nsh/base";
import { plainCommandOutput } from "../../../../packages/client/src/replyCommands/text";
import { misc } from "../../../../packages/client/src/i18n/catalogs/en/misc";
import type { KaxStore } from "../../store";
import type { TranscriptEntry } from "../../types";

const t=misc.replyCommand;
const button="px-2 py-1.5 rounded hover:bg-accent disabled:opacity-40";
const small="text-xs text-foreground";

export function ReplyActions(props:{store:KaxStore;entry:TranscriptEntry;block:number;code:string}) {
  const store=props.store;
  const {client,revision}=store.replies;
  const source=JSON.stringify([props.entry.id,0,props.block]);
  const chat=store.activeSession();
  const session=chat?.sessionId??"";
  const visible=computed(()=>{
    const now=store.activeSession();
    if(!now || now.sessionId!==session || now.origin!=="local" || now.machineId!==chat?.machineId ||
      now.state!=="alive" || now.mode==="pty" || store.keyboard.observer())return false;
    const display=store.activeTranscriptDisplay();
    const index=display.items.findIndex(row=>row.kind==="entry" && row.entry.id===props.entry.id && row.entry.text===props.entry.text);
    return index>=0 && (!display.roundOpen || display.items.slice(index+1).some(row=>row.kind==="entry" && row.entry.kind==="user"));
  });
  const run=computed(()=>{revision();return client.get(session,source);});
  const current=computed(()=>run()?.command===props.code?run():undefined);
  const busy=computed(()=>!!run()?.uncertain || run()?.info?.status==="running");
  const started=computed(()=>!!current());
  const hasOutput=computed(()=>!!current()?.output);
  const uncertain=computed(()=>!!current()?.uncertain);
  const capacity=()=>{revision();return client.hasCapacity();};
  const enabled=()=>visible() && client.connected();
  const expanded=signal(false);
  const terminal=signal(false);
  effect(()=>{if(terminal() && started() && visible())return holdWorkspaceShortcuts(store);});
  const node=signal<TerminalRef|null>(null);
  const size=signal<{cols:number;rows:number}|null>(null);
  let last="";
  let prior:TerminalRef|null=null;
  effect(()=>{
    const sink=node();
    const text=current()?.output??"";
    if (!sink || !terminal()) {prior=null;return;}
    if (prior!==sink || !text.startsWith(last)) {sink.reset();last="";}
    if(text.length>last.length) sink.write(text.slice(last.length));
    prior=sink;
    last=text;
  });
  function status(){
    const r=current();
    if (r?.uncertain) return t.pending;
    if (r?.info?.status==="running") return t.running;
    if (r?.info?.status==="stopped") return t.stopped;
    return r?.info?t.exited.replace("{{code}}",String(r.info.exitCode??"")):"";
  }
  const live=computed(()=>{
    const r=current();
    return enabled() && r?.info?.status==="running"?r.runId:null;
  });
  effect(()=>{
    const id=live();
    const frame=size();
    if (id && frame && terminal()) client.resize(id,frame.cols,frame.rows);
  });
  return <View>
    {visible()?<View class="gap-1">
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="reply-run" class={button} disabled={!enabled() || !!busy() || !capacity()}
          tooltip={<Tooltip><Text class="text-xs text-popover-foreground">{t.runHint}</Text></Tooltip>}
          onPress={()=>{if(enabled() && !busy() && capacity()) client.start(session,source,props.code);}}>
          <Text class={small}>{current()?t.again:t.run}</Text>
        </Button>
        {busy() && started()?<Button testID="reply-stop" class={button} disabled={!enabled()}
          onPress={()=>{const r=current();if(r && enabled() && busy())client.stop(r.runId);}}>
          <Text class={small}>{t.stop}</Text></Button>:null}
        {started()?<Button testID="reply-terminal" class={button} onPress={()=>terminal.set(true)}>
          <Text class={small}>{t.terminal}</Text></Button>:null}
        {uncertain()?<Button testID="reply-check" class={button} disabled={!enabled()}
          onPress={()=>{const r=current();if(r && enabled())client.check(r.runId);}}>
          <Text class={small}>{t.check}</Text></Button>:null}
        <Text class="text-xs text-muted-foreground">{status()}</Text>
      </View>
      {!capacity()?<Text class="text-xs text-destructive">{t.limit}</Text>:null}
      {current()?.problem?<Text class="text-xs text-destructive">{t[current()?.problem??"notSent"]}</Text>:null}
      {current()?.error?<Text class="text-xs text-destructive">{current()?.error}</Text>:null}
      {hasOutput()?<Button class={button+" self-start"} testID="reply-output" onPress={()=>expanded.update(v=>!v)}>
        <Text class={small}>{t.output}</Text></Button>:null}
      {expanded() && hasOutput()?<Text class="text-xs font-mono text-foreground">{plainCommandOutput(current()?.output??"")}</Text>:null}
      {terminal() && started()?<Dialog open onOpenChange={e=>terminal.set(e.open)} accessibilityLabel={t.terminal}
        backdropClass="bg-black/60" class="w-[90%] h-[80%] m-auto rounded-lg bg-background p-3 gap-2">
        <View class="flex-row items-center">
          <Text class="text-xs text-muted-foreground flex-1 truncate">{props.code}</Text>
          <Button testID="reply-close" class={button} onPress={()=>terminal.set(false)}><Text class={small}>Close</Text></Button>
        </View>
        <Terminal testID="reply-pty" class="flex-1 bg-background" ref={sink=>{node.set(sink);sink?.focus();}}
          scrollback={2000} fontSize={store.settings().editorFontSize}
          onResize={e=>{if(e.cols>0 && e.rows>0)size.set({cols:Math.min(1000,e.cols),rows:Math.min(1000,e.rows)});}}
          onData={e=>{const id=live();if(id)client.input(id,e.data);}}/>
      </Dialog>:null}
    </View>:null}
  </View>;
}

import { effect, keymap, Scroll, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../../ui/Input";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { MenuCheck } from "../../ui/icons";

const t = session.rewind;
const button = "rounded-md px-3 py-2 hover:bg-accent disabled:opacity-40";
const primary = "rounded-md px-3 py-2 bg-primary disabled:opacity-40";
const hint = "text-xs text-muted-foreground";
type Control = KaxStore["rewind"];

function Preview(props:{r:Control}) {
  const r=props.r;
  const recovery=()=>r.preview()?.recovery;
  const files=()=>recovery()?.filePreview;
  const note=()=>t.recoveredCount.replace("{{media}}",String(recovery()?.prompt.attachments.length))
    .replace("{{followUps}}",String(recovery()?.followUps.length))
    .replace("{{retained}}",String(recovery()?.retainedQueueCount));
  return <View class="gap-3">
    <Text class="text-sm text-muted-foreground">{t.warning}</Text>
    {recovery()?<View class="gap-2">
      <Text class={hint}>{files()?.state==="available"?t.filesOptional:t.filesUnavailable}</Text>
      {files()?.state==="available"?<View class="border border-border rounded-md gap-1 p-2">
        <Text class="text-sm text-foreground">{t.restoreFiles}</Text>
        {!files()?.files.length?<Text class={hint}>{t.noFiles}</Text>:null}
        <Scroll class="max-h-[160px]">
          {files()?.files.map((f,i)=><Button testID={"rewind-file-"+i}
            class="flex-row gap-1 p-1 items-center rounded hover:bg-accent disabled:opacity-50"
            selected={r.selection().includes(f.path)} disabled={r.busy() || !!r.draft() || f.conflict!==undefined}
            onPress={()=>r.toggle(f.path)}>
            <View class="rounded border border-muted-foreground">
              <MenuCheck selected={r.selection().includes(f.path)}/>
            </View>
            <View class="flex-1">
              <Text class="text-xs text-foreground">{f.path+" · "+(f.change==="remove"?t.removeFile:t.restoreFile)}</Text>
              {f.conflict?<Text class="text-xs text-destructive">{f.conflict}</Text>:null}
            </View>
          </Button>)}
        </Scroll>
        <Text class={hint}>{t.filesProtected.replace("{{count}}",String(files()?.omitted ?? 0))}</Text>
      </View>:files()?.reason?<Text class={hint}>{files()?.reason}</Text>:null}
      <View class="border border-border rounded-md p-3 gap-2">
        <Scroll class="max-h-[128px]"><Text class="text-sm text-foreground">{recovery()?.prompt.text || t.mediaOnly}</Text></Scroll>
        <Text class={hint}>{note()}</Text>
      </View>
    </View>:null}
    {r.draft()?<View class="gap-1">
      <Text class={hint}>{t.filesUncertain}</Text>
      {r.draft()?.paths.map(path=><Text class={hint}>{path}</Text>)}
      {!recovery()?<Text class="text-sm text-foreground">{r.draft()?.text || t.mediaOnly}</Text>:null}
    </View>:null}
  </View>;
}

function Recovery(props:{store:KaxStore}) {
  const r=props.store.rewind;
  const recovery=()=>r.draft()?.recovery;
  const count=()=>recovery()?.restoredFiles?.length ?? 0;
  const item=r.input;
  const locked=()=>r.busy() || !!r.draft()?.pending;
  effect(()=>{
    if (!locked() && item()) return keymap.bind("mod+enter",()=>void r.send(),{when:"always",overFocused:true});
  });
  return <View class="gap-2">
    <Scroll class="max-h-[148px]"><Text class="text-sm text-muted-foreground">{recovery()?.seed.text}</Text></Scroll>
    <Text class={hint}>{count()?t.filesRestored.replace("{{count}}",String(count())):t.filesKept}</Text>
    <Text class={hint}>{item()?t.unsent:t.completed}</Text>
    {item()?<View class="gap-2">
      <Text class={hint}>{t.attribution.replace("{{name}}",()=>item()?.name || item()?.userId || "")
        .replace("{{media}}",String(item()?.attachments.length))}</Text>
      {item()?.attachments.map(a=><Text class={hint}>{a.name || a.mediaType}</Text>)}
      <Input testID="rewind-text" accessibilityLabel={t.draftTitle} multiline disabled={locked()}
        class="p-2 rounded-md bg-background text-foreground border border-border h-[96px] text-sm"
        value={r.draft()?.text || ""} onChange={e=>r.edit(e.value)}/>
    </View>:null}
    {recovery()?.followUps.length?<View class="gap-1">
      <Text class={hint}>{t.followUps.replace("{{count}}",String(recovery()?.followUps.length))}</Text>
      {recovery()?.followUps.map((f,i)=><Text class={hint}>{(i+1)+". "+(f.text||t.mediaOnly)+(f.name?" — "+f.name:"")}</Text>)}
    </View>:null}
    {recovery()?.retainedQueueCount?<Text class={hint}>{t.retained.replace("{{count}}",String(recovery()?.retainedQueueCount))}</Text>:null}
    {r.draft()?.target && !r.busy()?<Button class={button} onPress={()=>{
      const d=r.draft();
      const row=props.store.sessions().find(s=>s.sessionId===d?.target);
      if (!d || !row || row.machineId!==d.source.machineId || row.origin!==d.source.origin) {
        r.error.set(t.unavailable);
        return;
      }
      r.close();
      props.store.selectSession(row.sessionId);
    }}><Text class="text-xs text-primary-ink">{session.providerFork.inspect}</Text></Button>:null}
    {r.draft()?.pending && !r.busy()?<View class="gap-1">
      <Text class={hint}>{t.reconcile}</Text>
      <View class="flex-row flex-wrap">
        <Button class={button} onPress={()=>r.reconcile(true)}><Text class="text-xs text-foreground">{t.markDelivered}</Text></Button>
        <Button class={button} onPress={()=>r.reconcile(false)}><Text class="text-xs text-foreground">{t.prepareResend}</Text></Button>
      </View>
    </View>:null}
  </View>;
}

export function RewindDialog(props:{store:KaxStore}) {
  const r=props.store.rewind;
  const recovered=()=>!!r.draft()?.recovery;
  const title=()=>recovered()?t.draftTitle:t.title;
  const inputDisabled=()=>!r.writable() || r.busy() || !!r.draft()?.pending || (!r.draft()?.text.trim() && !r.input()?.attachments.length);
  return <View>
    {r.operation()?<Dialog open accessibilityLabel={title()} onOpenChange={e=>{if(!e.open) r.close();}}
      backdropClass="bg-black/50" class="m-auto w-[520px] max-w-[94%] max-h-[92%] bg-background rounded-xl border border-border p-4 gap-3">
      <Text class="text-lg font-semibold text-foreground">{title()}</Text>
      <Scroll class="shrink max-h-[460px]">
        {recovered()?<Recovery store={props.store}/>:<Preview r={r}/>}
      </Scroll>
      {r.error()?<Text class="text-sm text-destructive">{r.error()}</Text>:null}
      <View class="flex-row flex-wrap items-center justify-end gap-1">
        {r.draft()?<Button testID="rewind-discard" class={button} disabled={r.busy() || !r.writable()} onPress={r.discard}>
          <Text class="text-xs text-destructive">{recovered() && !r.input()?t.finish:t.discard}</Text>
        </Button>:null}
        <Button class={button} disabled={r.busy()} onPress={r.close}><Text class="text-sm text-foreground">
          {r.draft()?"Close":session.providerFork.cancel}
        </Text></Button>
        {recovered()?r.input()?<Button testID="rewind-send" class={primary} disabled={inputDisabled()} onPress={()=>void r.send()}>
          <Text class="text-sm text-primary-foreground">Send</Text>
        </Button>:null:<Button testID="rewind-apply" class={primary}
          disabled={!r.writable() || r.busy() || (!r.preview() && !r.draft())} onPress={()=>void r.apply()}>
          <Text class="text-sm text-primary-foreground">{r.busy()?t.preparing:r.draft()?t.retry:t.confirm}</Text>
        </Button>}
      </View>
    </Dialog>:null}
  </View>;
}

import { cleanup, Clipboard, computed, platform, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { buildDiagnostics } from "../../../packages/client/src/diagnostics/bundle";
import { misc } from "../../../packages/client/src/i18n/catalogs/en/misc";
import type { KaxStore } from "../store";

const t=misc.diagnostics;
const button="h-8 px-3 justify-center rounded-md bg-accent hover:bg-row-selected";
const stripTime=(text:string)=>text.replace(/^generated: .*$/m,"");

export type Log={home:string;lines:string[]};
export function reportSnapshot(store:KaxStore,version:string,data:Log|null,failed:boolean) {
  const info=store.connectionState()==="connected"?store.daemonInfo():null;
  return buildDiagnostics({
    appVersion:version,platform:platform.os+" "+platform.version,
    engine:info?.kaxVersion?{kaxVersion:info.kaxVersion,protocolVersion:info.protocolVersion??"unknown",build:info.build}:null,
    engineNote:t.engineNotRunning,relayUrls:store.relayAccounts().map(a=>a.relayUrl),
    transportMode:store.relayState()==="connected"?"relay":info?"direct":undefined,transportLog:[],
    daemonLog:data?.lines,homeDir:data?.home,
    daemonLogNote:failed?t.logUnavailable:data?"No recent log lines.":t.logLoading,now:new Date(),
  });
}

export function CopyDiagnostics(props:{store:KaxStore;version:string;build?:never}|{store?:never;version?:never;build:()=>string}) {
  const store=props.store;
  const log=signal<Log|null>(null);
  const text=signal<string|null>(null);
  const applied=signal("");
  const visible=signal(false);
  const status=signal("");
  const failure=signal(false);
  let generation=0;
  let copyId=0;
  cleanup(()=>{generation++;copyId++;});
  const latest=computed(()=>{
    if (!visible()) return "";
    return store?reportSnapshot(store,props.version!,log(),failure()):props.build!();
  });
  function edit(value:string|null) {
    copyId++;
    status.set("");
    text.set(value);
  }
  function refresh() {
    const value=latest();
    applied.set(stripTime(value));
    edit(value);
  }
  async function open() {
    const request=++generation;
    log.set(null);
    failure.set(false);
    visible.set(true);
    refresh();
    if (!store) return;
    try {
      const data=JSON.parse(await store.diagnosticsSnapshot()) as Log;
      if (request===generation) log.set(data);
    } catch { if (request===generation) failure.set(true); }
  }
  async function copy() {
    const value=text();
    if (value===null) return;
    const id=++copyId;
    try {
      const result=await Clipboard.writeText(value);
      if (id===copyId) status.set(result==="failed"?t.copyFailed:t.copied);
    } catch { if (id===copyId) status.set(t.copyFailed); }
  }
  return <View class="gap-2">
    {text()===null?<Button testID="diagnostics-open" class={button+" self-start"} onPress={()=>void open()}>
      <Text class="text-xs text-foreground">{t.open}</Text>
    </Button>:<>
      <Text class="text-xs text-muted-foreground">{t.preface}</Text>
      <Input testID="diagnostics-preview" accessibilityLabel={t.previewAria} multiline
        class="h-64 px-2 py-1 rounded border border-input font-mono text-xs text-foreground bg-background"
        value={text()??""} onChange={e=>edit(e.value)}/>
      <View class="flex-row flex-wrap gap-2">
        <Button testID="diagnostics-copy" class={button} onPress={()=>void copy()}>
          <Text class="text-xs text-foreground">{t.copy}</Text>
        </Button>
        {stripTime(latest())!==applied()?<Button testID="diagnostics-refresh" class={button} onPress={refresh}>
          <Text class="text-xs text-foreground">{t.refresh}</Text>
        </Button>:null}
        <Button testID="diagnostics-close" class={button} onPress={()=>{generation++;visible.set(false);applied.set("");edit(null);log.set(null);}}>
          <Text class="text-xs text-foreground">{t.close}</Text>
        </Button>
      </View>
      {status()?<Text accessibilityLiveRegion="polite" class={status()===t.copyFailed?"text-xs text-destructive":"text-xs text-muted-foreground"}>{status()}</Text>:null}
    </>}
  </View>;
}

import {cleanup,List,Scroll,signal,Text,View} from "nsh";
import {Button,Dialog} from "nsh/base";
import {session} from "../../../../packages/client/src/i18n/catalogs/en/session";
import {readPortableTranscript,type PortableTranscriptInfo} from "../../../../packages/client/src/crypto/portable-transcript";
import {emptyTranscriptState,reduceSessionEvent} from "../../transcript";
import type {RawSessionEvent,TranscriptEntry} from "../../types";
import type {workspaceArchives} from "../../workspaceArchives";
import {field,smallButton} from "./NewProjectPage";
import {Input} from "../../ui/Input";
import {signin} from "../../../../packages/client/src/i18n/catalogs/en/signin";

const t=session.archivedSessionView;
type Page={mode:"raw"|"mixed"|"encrypted";portable?:string;more?:boolean;cut?:boolean;orgRecovery?:boolean;
  events?:Array<RawSessionEvent["event"] & {occurredAt?:string}>};

// Archived prose must not probe or open paths on the current live machine.
export function ArchiveViewer(props:{policy:ReturnType<typeof workspaceArchives>}) {
  const policy=props.policy;
  const row=policy.viewing()!;
  const entries=signal<TranscriptEntry[]>([]),error=signal(""),busy=signal(false);
  const info=signal<PortableTranscriptInfo|null>(null);
  const document=signal(""),saving=signal(false),saveFailed=signal(false);
  async function save() {
    if(!active() || !document() || saving()) return;
    saving.set(true);
    saveFailed.set(false);
    try {await policy.saveAtif(row,document());}
    catch {if(active()) saveFailed.set(true);}
    finally {if(active()) saving.set(false);}
  }
  const more=signal(false),cut=signal(false);
  const ceremony=signal(false),recoverable=signal(false);
  const ceremonyError=signal("");
  const r=signin.recoveryCeremony;
  const blank=()=>[signal(""),signal(""),signal("")];
  const shares=signal(blank());
  const entered=()=>shares().map(s=>s().trim()).filter(Boolean);
  function reset(){
    ceremonyError.set("");
    shares().forEach(s=>s.set(""));
    shares.set(blank());
    ceremony.set(false);
  }
  const mode=signal(row.hasRawChunks?(row.hasSealedChunks?"mixed":"raw"):"encrypted");
  let step=0,closed=false;
  const active=()=>!closed && policy.live() && policy.viewing()===row;
  function close(){closed=true;policy.viewing.set(null);}
  cleanup(()=>{closed=true;shares().forEach(s=>s.set(""));});
  async function load() {
    if(!active() || busy()) return;
    busy.set(true);
    if(ceremony()) ceremonyError.set("");
    else error.set("");
    try{
      const quorum=entered();
      let page:Page=JSON.parse(await policy.read(row,step+1,step===0,quorum));
      if(!active()) return;
      if(page.orgRecovery){
        recoverable.set(true);
        error.set(t.failureNoUnwrapSecret);
        return;
      }
      if(page.portable!==undefined){
        try {
          const projection=readPortableTranscript(page.portable);
          document.set(projection.document??"");
          page.events=projection.events as Page["events"];
          info.set(projection.info);
        } catch {
          page=JSON.parse(await policy.read(row,step+1,false,quorum));
        }
      }
      if(!active()) return;
      if(!page.events) throw Error("Invalid archive.");
      let state=emptyTranscriptState();
      for(const [index,event] of page.events.entries()){
        state=reduceSessionEvent(state,{type:"session.event",sessionId:row.sessionId,seq:index+1,ts:event.occurredAt??"",event});
      }
      step++;
      mode.set(page.mode);
      error.set("");
      if(!page.more) reset();
      else ceremony.set(false);
      recoverable.set(false);
      entries.set(state.entries);
      more.set(!!page.more);
      cut.set(!!page.cut);
    }catch(err){if(active()) (ceremony()?ceremonyError:error).set(err instanceof Error?err.message:String(err));}
    finally{if(active()) busy.set(false);}
  }
  void load();
  return <Dialog open class="m-auto w-[90%] max-w-[920px] h-[86%] p-5 gap-3 bg-background rounded-xl"
    backdropClass="bg-black/50" accessibilityLabel={"Archive "+row.sessionId} onOpenChange={e=>{if(!e.open) close();}}>
    <View class="flex-row gap-2 items-center">
      <Text class="flex-1 text-base text-foreground font-semibold truncate">{"Archive "+row.sessionId}</Text>
      {policy.eligible(row).length?<Button class={smallButton} onPress={()=>{close();policy.requestFork(row);}}>
        <Text class="text-xs text-foreground">{t.forkArchive}</Text></Button>:null}
      {policy.owns(row)?<Button class={smallButton} onPress={()=>{close();policy.requestDelete(row);}}>
        <Text class="text-xs text-destructive">{t.deleteArchive}</Text></Button>:null}
      <Button testID="close-archive" class={smallButton} onPress={close}><Text class="text-xs text-foreground">Close</Text></Button>
    </View>
    <Text class={mode()==="encrypted"?"text-xs text-muted-foreground":"text-xs text-warn"}>
      {mode()==="raw"?t.modeRawBanner:mode()==="mixed"?t.modeMixedBanner:t.modeEncryptedBadge}
    </Text>
    {row.status==="partial"?<Text class="text-xs text-warn">{t.statusPartialBanner}</Text>:null}
    {document() && policy.canExport?<View class="flex-row items-center gap-2">
      <Text class="flex-1 text-xs text-muted-foreground">{t.exportAtifNote}</Text>
      <Button testID="export-atif" disabled={saving()} class={smallButton} onPress={()=>void save()}>
        <Text class="text-xs text-foreground">{t.exportAtif}</Text>
      </Button>
    </View>:null}
    {saveFailed()?<Text role="alert" class="text-xs text-destructive">{t.exportAtifFailed}</Text>:null}
    {info() && !info()!.complete?<Text class="text-xs text-warn">{t.failureProjectionPartial.replace("{{omitted}}",String(info()!.omittedEvents))}</Text>:null}
    {info()?.missingMedia?<Text class="text-xs text-warn">{(info()!.missingMedia===1?t.mediaMissing_one:t.mediaMissing_other)
      .replace("{{count}}",String(info()!.missingMedia))}</Text>:null}
    {error() && !ceremony()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
    {recoverable()?<Button testID="recover-org" class={smallButton} disabled={busy()} onPress={()=>ceremony.set(true)}>
      <Text class="text-xs text-foreground">{t.recoverWithOrgKey}</Text>
    </Button>:null}
    {ceremony()?<Dialog open class="m-auto max-w-[90%] w-[480px] p-5 gap-3 bg-background rounded-xl"
      backdropClass="bg-black/50" accessibilityLabel={r.titleOrgKey} onOpenChange={e=>{if(!e.open && !busy()) reset();}}>
      <View class="flex-row items-center justify-between">
        <Text class="text-base text-foreground font-semibold">{r.titleOrgKey}</Text>
        <Button testID="close-org" class={smallButton} disabled={busy()} accessibilityLabel={r.closeAria} onPress={reset}><Text class="text-xs text-foreground">Close</Text></Button>
      </View>
      <Scroll class="h-64" contentClass="gap-2">
        {shares().map((s,i)=><View class="gap-1">
          <Text class="text-xs text-foreground">{r.shareLabel.replace("{{n}}",String(i+1))}</Text>
          <Input testID={"org-share-"+(i+1)} class={field} masked autoComplete="off"
            disabled={busy()} accessibilityLabel={r.shareAria.replace("{{n}}",String(i+1))}
            value={s()} onChange={e=>s.set(e.value)}/>
        </View>)}
      </Scroll>
      {ceremonyError()?<Text role="alert" class="text-xs text-destructive">{ceremonyError()}</Text>:null}
      <View class="flex-row gap-2 justify-end">
        <Button class={smallButton} testID="add-org-share" disabled={busy() || shares().length>=255} onPress={()=>shares.update(prev=>[...prev,signal("")])}>
          <Text class="text-xs text-foreground">{r.addShare}</Text>
        </Button>
        <Button class={smallButton} testID="org-reconstruct" disabled={busy() || entered().length<3} onPress={()=>void load()}>
          <Text class="text-xs text-foreground">{busy()?r.reconstructing:r.reconstructCta}</Text>
        </Button>
      </View>
    </Dialog>:null}
    {ceremony()?null:busy()?<Text class="text-xs text-muted-foreground">Loading archive…</Text>:more() || error()?
      <Button class={smallButton} onPress={()=>void load()}><Text class="text-xs text-foreground">{error()?"Retry":"Load earlier messages"}</Text></Button>:
      cut()?<Text class="text-xs text-muted-foreground">Earlier messages exceed the 32 MiB viewing limit.</Text>:null}
    <List class="flex-1" contentClass="py-2 gap-2" each={entries()} keyExtractor={item=>item.id} initialScrollAtEnd>
      {item=><View class={"p-3 gap-1 rounded-lg "+(item().kind==="user"?"bg-accent":"")}>
        <Text class="text-xs font-medium text-muted-foreground">{[item().title || item().toolName || item().kind,item().ts].filter(Boolean).join(" · ")}</Text>
        <Text class="text-sm text-foreground">{item().text}</Text>
      </View>}
    </List>
  </Dialog>;
}

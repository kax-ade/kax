import { cleanup, Clipboard, effect, signal, Text, View } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import { FsOpenNativeResult } from "../../../../packages/protocol/src/fs";
import { parseFileTarget } from "../../links";
import { copyRequested, fileActionTimeout, sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const button="rounded h-6 w-6 items-center justify-center hover:bg-accent disabled:opacity-50";
const tip=(message:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-popover-foreground text-xs max-w-64">{message}</Text></Tooltip>;

export interface FileReveal {busy:boolean;run:()=>void;failure:string}

export function FileActions(props:{store:KaxStore;id:string;file:string;bindReveal?:(reveal?:FileReveal)=>void;openInKax?:()=>void;hold?:(active:boolean)=>void;focus?:()=>void;blur?:()=>void}) {
  const store=props.store;
  const t=()=>sessionCatalog(store.settings().locale).transcript;
  const chat=store.activeSession();
  const path=props.openInKax?props.file:parseFileTarget(props.file,chat?.cwd)?.path;
  if (!chat?.origin || !chat.machineId || !path) return null;
  const origin=chat.origin;
  let context=store.pluginContext(origin);
  const name=path.split(/[\\/]/).pop() || path;
  const current=()=>{
    const s=store.activeSession();
    return s?.origin===origin && s.sessionId===chat.sessionId && s.machineId===chat.machineId &&
      s.cwd===chat.cwd && !store.draftMode();
  };
  const reason=()=>origin==="relay" || store.shared.selected()?t().fileActionViaServer:
    store.daemonInfo()?.machineId?.toLowerCase()!==chat.machineId.toLowerCase() || store.connectionState()!=="connected"?
      t().fileActionNotLocal.replace("{{machine}}",()=>store.machineDisplayName(chat.machineId,origin)):"";
  const failure=signal(""),confirm=signal(false),busy=signal(false),copied=signal<"written"|"requested"|undefined>(undefined);
  const copyLabel=()=>copied()==="written"?t().fileActionCopied:copied()==="requested"?
    copyRequested(store.settings().locale):t().fileActionCopyPath;
  let request="",mayConfirm=false;
  let copyId=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let reset:ReturnType<typeof setTimeout>|undefined;
  function finish() {
    clearTimeout(timer);
    request="";
    busy.set(false);
  }
  effect(()=>{
    const next=store.pluginContext(origin);
    if (!current() || next!==context || reason()) {
      context=next;
      finish();
      copyId++;
      clearTimeout(reset);
      copied.set(undefined);
      confirm.set(false);
      failure.set("");
    }
  });
  cleanup(()=>{copyId++;clearTimeout(timer);clearTimeout(reset);});
  cleanup(store.onFileAction((_,msg)=>{
    if (!request || msg.requestId!==request || !current() || context!==store.pluginContext(origin) || reason()) return;
    const parsed=FsOpenNativeResult.safeParse(msg);
    if (!parsed.success || parsed.data.machineId!==chat.machineId || parsed.data.path!==path) return;
    finish();
    const {error,errorDetail}=parsed.data;
    if (mayConfirm && errorDetail?.denied==="executable") confirm.set(true);
    else failure.set(error || errorDetail?.message || "");
  }));
  function send(action:"open"|"reveal",approved=false) {
    if (!current() || context!==store.pluginContext(origin) || reason() || busy() || (approved && !confirm())) return;
    confirm.set(false);
    failure.set("");
    busy.set(true);
    mayConfirm=action==="open" && !approved;
    try {
      request=store.openNative(chat!.sessionId,chat!.machineId,path!,action,approved);
      timer=setTimeout(()=>{finish();failure.set(fileActionTimeout(store.settings().locale));},15000);
    } catch(e) {finish();failure.set(e instanceof Error?e.message:String(e));}
  }
  if (props.bindReveal) {
    effect(()=>{
      props.bindReveal?.(current() && !reason()?{run:()=>send("reveal"),busy:busy(),failure:failure()}:undefined);
    });
    cleanup(()=>props.bindReveal?.());
  }
  async function copy() {
    if (!current()) return;
    const ticket=++copyId;
    failure.set("");
    copied.set(undefined);
    clearTimeout(reset);
    try {
      const result=await Clipboard.writeText(path!);
      if (result==="failed") throw Error();
      if (ticket!==copyId) return;
      copied.set(result);
      reset=setTimeout(()=>copied.set(undefined),1500);
    } catch {if (ticket===copyId) failure.set(t().fileActionCopyFailed);}
  }
  effect(()=>props.hold?.(busy() || confirm()));
  cleanup(()=>props.hold?.(false));
  effect(()=>{
    if(failure()) props.focus?.();
  });
  return <View class={props.openInKax || failure() || confirm() || busy()?"gap-1":"gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}>
    {current()?<View role="toolbar" accessibilityLabel={t().fileActions.replace("{{name}}",()=>name)} class="flex-row items-center rounded bg-background gap-0.5">
      {props.openInKax?<View focusable role="button" onFocus={props.focus} onBlur={props.blur} class={button} testID={"file-kax-"+props.id}
        accessibilityLabel={t().fileActionOpenInKax} tooltip={tip(t().fileActionOpenInKax)}
        onPress={props.openInKax}><Icon name="fileCode" size={14}/></View>:null}
      {(["reveal","open"] as const).map(action=>{
        const label=()=>action==="open"?t().fileActionOpenDefault:t().fileActionReveal;
        return <View tooltip={tip(reason() || label())}>
          <View focusable role="button" onFocus={props.focus} onBlur={props.blur} class={button} testID={"file-"+action+"-"+props.id} disabled={!!reason() || busy()}
            accessibilityLabel={label()} accessibilityHint={reason() || undefined} onPress={()=>send(action)}>
            <Icon name={action==="open"?"split":"folderOpen"} size={14}/>
          </View>
        </View>;
      })}
      <View focusable role="button" onFocus={props.focus} onBlur={props.blur} class={button} testID={"file-copy-"+props.id} accessibilityLabel={copyLabel()} accessibilityLiveRegion={copied()?"polite":undefined}
        tooltip={tip(copyLabel())} onPress={()=>void copy()}>
        {copied()==="written"?<Icon name="check" size={14}/>:<Icon name="copy" size={14}/>}
      </View>
    </View>:null}
    {current() && failure()?<Text role="alert" class="text-xs text-destructive bg-background max-w-32" tooltip={tip(failure())}>{failure()}</Text>:null}
    {confirm() && current() && !reason()?<Dialog open onOpenChange={e=>{if (!e.open) confirm.set(false);}}
      accessibilityLabel={t().fileRunTitle.replace("{{name}}",()=>name)} backdropClass="bg-black/50"
      class="m-auto w-[460px] max-w-[94%] p-4 bg-background border border-border rounded-lg gap-3">
      <Text class="font-semibold text-foreground">{t().fileRunTitle.replace("{{name}}",()=>name)}</Text>
      <Text class="text-xs text-muted-foreground">{path}</Text>
      <Text class="text-sm text-foreground">{t().fileRunBody.replace("{{name}}",()=>name)}</Text>
      <View class="flex-row flex-wrap justify-end gap-2">
        <Button class="p-2 rounded hover:bg-muted" onPress={()=>confirm.set(false)}><Text class="text-xs text-foreground">{t().fileRunCancel}</Text></Button>
        <Button testID="file-show-instead" class="p-2 rounded border border-border" onPress={()=>send("reveal")}><Text class="text-xs text-foreground">{t().fileRunReveal}</Text></Button>
        <Button testID="file-run" class="p-2 rounded border border-destructive" onPress={()=>send("open",true)}><Text class="text-xs text-destructive">{t().fileRunConfirm}</Text></Button>
      </View>
    </Dialog>:null}
  </View>;
}

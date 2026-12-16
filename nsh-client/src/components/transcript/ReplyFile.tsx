import { cleanup, Overlay, signal, Text, View, type ViewRef } from "nsh";
import { monoFamily } from "../../fonts";
import type { KaxStore } from "../../store";
import { Button } from "nsh/base";
import { classifyPath, containingFolder, resolveCandidates, type ScopeContext } from "../../../../packages/client/src/components/transcript/pathScope";
import { FileActions } from "./FileActions";

export const FILE_LINK="kax-reply-file";

export function fileScope(store:KaxStore,chat:NonNullable<ReturnType<KaxStore["activeSession"]>>) {
  const {origin,machineId:machine}=chat;
  return function scope() {
    const projects=store.fileProjects(origin!,machine);
    const roots=projects.flatMap(p=>p.path?[{kind:"project" as const,path:p.path}]:[]);
    const worktrees=projects.flatMap(p=>{
      const id=p.projectId??"";
      const paths=origin==="local"?(store.worktrees.rows()[id]??[]).map(w=>w.path):store.headerTree.paths(machine,id);
      return paths.map(path=>({kind:"worktree" as const,path}));
    });
    const style=origin==="local"?store.daemonInfo()?.pathStyle:store.remoteMachines().find(m=>m.machineId===machine)?.pathStyle;
    const pathStyle:"windows"|"posix"|undefined=style==="windows" || style==="posix"?style:undefined;
    return {cwd:chat.cwd,roots:[...roots,...worktrees],pathStyle};
  }
}

export function ReplyFile(props:{store:KaxStore;label:string;path:string;line?:number;scope:()=>ScopeContext;
  current:()=>boolean;context:string;origin:"local"|"relay";machine:string;code:boolean;tool?:boolean}) {
  const store=props.store;
  const target=signal("");
  const anchor=signal<ViewRef|null>(null);
  const visible=signal(false);
  const held=signal(false);
  let close:ReturnType<typeof setTimeout>|undefined;
  let retry:ReturnType<typeof setTimeout>|undefined;
  let live=true;
  const active=()=>live && props.current();
  const failure=signal(""),offer=signal(false),busy=signal(false);
  const outside=()=>!!target() && classifyPath(target(),props.scope())==="outside";
  let revision=0;
  function select(path:string) {
    if(target()===path) return;
    revision++;
    visible.set(false);
    held.set(false);
    failure.set("");
    offer.set(false);
    busy.set(false);
    target.set(path);
  }
  async function probe() {
    const tilde=/^~[\\/]/.test(props.path);
    const home=tilde?await store.machineHome(props.origin,props.context,props.machine):undefined;
    if(!active()) return;
    const paths=resolveCandidates({path:props.path},{...props.scope(),home});
    let keep=false;
    for(const path of paths) {
      if(!active()) return;
      const result=await store.checkFile(props.origin,props.context,props.machine,path,active);
      if(result===undefined && target()===path) keep=true;
      if(result) {
        if(active()) {
          select(path);
          retry=setTimeout(()=>void probe(),300010);
        }
        return;
      }
    }
    if(active() && (tilde || paths.length)) {
      if(!keep) select("");
      retry=setTimeout(()=>void probe(),15010);
    }
  }
  cleanup(()=>{live=false;clearTimeout(retry);clearTimeout(close);});
  void probe();
  const show=()=>{clearTimeout(close);visible.set(true);};
  const leave=()=>{clearTimeout(close);close=setTimeout(()=>visible.set(false),220);};
  function open() {
    if(!active() || !target() || busy()) return;
    const token=++revision;
    visible.set(false);
    failure.set("");
    offer.set(false);
    void store.openFileInReference(target(),props.line,props.origin,props.machine,reason=>{
      if(!active() || token!==revision) return;
      failure.set(reason);
      if (props.tool) show();
      const folder=containingFolder(target());
      offer.set(outside() && !!folder && !/^(?:[a-z]:)?\/$/i.test(folder) &&
        /^(?:EACCES )?path is not inside any root granted to this caller$/i.test(reason));
    });
  }
  const canRegister=()=>offer() && outside() && store.ownsFileMachine(props.origin,props.machine);
  async function register() {
    if(!active() || !canRegister() || busy()) return;
    const token=++revision;
    const current=()=>active() && token===revision;
    busy.set(true);
    try {
      await store.registerFileFolder(props.origin,props.machine,containingFolder(target()),()=>current() && outside());
      if(!current()) return;
      busy.set(false);
      if(store.ownsFileMachine(props.origin,props.machine)) open();
    } catch(err) {
      if(!current()) return;
      busy.set(false);
      failure.set(err instanceof Error?err.message:String(err));
    }
  }
  const problem=()=>active() && failure()?<View class="max-w-80 gap-1">
      <Text role="alert" class="text-xs text-destructive">{failure()}</Text>
      {canRegister()?<View>
        <Text class="text-xs text-foreground">{containingFolder(target())}</Text>
        <Button class="rounded border border-border px-2 py-1 hover:bg-accent" testID={"register-file-"+props.label} disabled={busy()} onPress={register}>
          <Text class="text-xs text-foreground">{busy()?"Registering…":"Register folder as project"}</Text>
        </Button>
      </View>:null}
    </View>:null;
  const font=props.tool?" font-mono text-xs leading-4":props.code?" font-mono text-sm":" text-[15px]";
  const style=props.tool?{fontFamily:monoFamily()}:undefined;
  return <View class={props.tool?"max-w-full min-w-0 shrink":""} ref={node=>anchor.set(node)}>
    {target() && active()?<View role="link" focusable testID={"reply-file-"+props.label}
      onMouseEnter={show} onMouseLeave={leave} onFocus={show} onBlur={leave}
      onContextMenu={show} onPress={open} accessibilityHint={target()}>
      <Text style={style} class={"text-primary underline"+font}>{props.label}{outside()?" ↗":""}</Text>
    </View>:<Text style={style} class={(props.tool?"text-muted-foreground":"text-foreground")+font}>{props.label}</Text>}
    {!props.tool?problem():null}
    {target() && active() && (visible() || held())?<Overlay anchor={anchor()} placement="top" margin={6} offset={3}
      onMouseEnter={show} onMouseLeave={leave} onPressOutside={()=>visible.set(false)} onCancel={()=>visible.set(false)}
      class="rounded-md bg-background border border-border shadow-md p-1">
      {outside()?<Text class="text-xs text-foreground max-w-80">Outside this project - {containingFolder(target())} on {store.machineDisplayName(props.machine,props.origin)}</Text>:null}
      {props.tool?problem():null}
      <FileActions store={store} file={target()} id={props.label} openInKax={open} hold={v=>held.set(v)}
        focus={show} blur={leave}/>
    </Overlay>:null}
  </View>;
}

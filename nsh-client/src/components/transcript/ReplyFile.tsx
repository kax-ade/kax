import { cleanup, Overlay, signal, Text, View, type ViewRef } from "nsh";
import type { KaxStore } from "../../store";
import { mediaPath } from "../../videoMentions";
import { FileActions } from "./FileActions";

export const FILE_LINK="kax-reply-file";

export function ReplyFile(props:{store:KaxStore;label:string;path:string;line?:number;roots:string[];
  current:()=>boolean;context:string;origin:"local"|"relay";machine:string;code:boolean}) {
  const store=props.store;
  const target=signal("");
  const anchor=signal<ViewRef|null>(null);
  const visible=signal(false);
  const held=signal(false);
  let close:ReturnType<typeof setTimeout>|undefined;
  let retry:ReturnType<typeof setTimeout>|undefined;
  let live=true;
  const active=()=>live && props.current();
  const paths=[...new Set(props.roots.flatMap(base=>mediaPath(props.path,base)??[]))];
  async function probe() {
    let keep=false;
    for(const path of paths) {
      if(!active()) return;
      const result=await store.checkFile(props.origin,props.context,props.machine,path,active);
      if(result===undefined && target()===path) keep=true;
      if(result) {
        if(active()) {
          if(target()!==path) visible.set(false);
          target.set(path);
          retry=setTimeout(()=>void probe(),300010);
        }
        return;
      }
    }
    if(active() && paths.length) {
      if(!keep) target.set("");
      retry=setTimeout(()=>void probe(),15010);
    }
  }
  cleanup(()=>{live=false;clearTimeout(retry);clearTimeout(close);});
  void probe();
  const show=()=>{clearTimeout(close);visible.set(true);};
  const leave=()=>{clearTimeout(close);close=setTimeout(()=>visible.set(false),220);};
  function open() {
    if(!active() || !target()) return;
    visible.set(false);
    void store.openFileInReference(target(),props.line,props.origin,props.machine);
  }
  const font=props.code?" font-mono text-sm":" text-[15px]";
  return <View ref={node=>anchor.set(node)}>
    {target() && active()?<View role="link" focusable testID={"reply-file-"+props.label}
      onMouseEnter={show} onMouseLeave={leave} onFocus={show} onBlur={leave}
      onContextMenu={show} onPress={open} accessibilityHint={target()}>
      <Text class={"text-primary underline"+font}>{props.label}</Text>
    </View>:<Text class={"text-foreground"+font}>{props.label}</Text>}
    {target() && active() && (visible() || held())?<Overlay anchor={anchor()} placement="top" margin={6} offset={3}
      onMouseEnter={show} onMouseLeave={leave} onPressOutside={()=>visible.set(false)} onCancel={()=>visible.set(false)}
      class="rounded-md bg-background border border-border shadow-md p-1">
      <FileActions store={store} file={target()} id={props.label} openInKax={open} hold={v=>held.set(v)}
        focus={show} blur={leave}/>
    </Overlay>:null}
  </View>;
}

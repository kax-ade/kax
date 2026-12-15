import { computed, effect, Image, signal, Text, View, windowSize } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { movedWidgetPrefs, widgetFits, widgetPlacement, type PluginWidgetPrefs } from "../../../packages/client/src/workbench/pluginWidgets";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { describe } from "./transcript/RunningPlan";

export const petId="kax.desktop-pet";
const widgetId=petId+".widget";
const key=JSON.stringify([petId,widgetId]);
const prefs=(store:KaxStore)=>store.settings().pluginWidgets[key]??{hidden:false,dx:0,dy:0};
export const petShown=(store:KaxStore)=>!prefs(store).hidden;
export const petInstalled=(store:KaxStore)=>store.settings().installedPlugins?.includes(petId) &&
  !store.settings().disabledAppPlugins?.includes(petId);
function save(store:KaxStore,value:PluginWidgetPrefs) {
  store.updateSettings({pluginWidgets:{...store.settings().pluginWidgets,[key]:value}});
}
export function togglePet(store:KaxStore) {
  save(store,{...prefs(store),hidden:petShown(store)});
}

// The reporting machine supplies only the artwork. An already loaded app
// widget keeps working through disconnects and follows the focused chat.
export function DesktopPet(props:{store:KaxStore}) {
  const store=props.store;
  const sheet=signal("");
  let loaded="";
  const wanted=computed(()=>!!petInstalled(store) && petShown(store) && !store.setupOpen());
  const source=computed(()=>{
    if (!wanted()) return "";
    const local=store.daemonInfo()?.machineId || "local";
    const active=store.activeOrigin()==="local"?local:store.activeMachineId();
    const rows=store.machinePlugins();
    for (const machine of new Set([active,...Object.keys(rows)])) {
      const origin=machine===local?"local":"relay";
      if (!Object.hasOwn(rows,machine) || store.searchOffline(origin,machine)) continue;
      const plugin=rows[machine].find(p=>p.manifest.id===petId);
      if (plugin?.blocked?.length || !plugin?.manifest.contributions?.some(c=>c.kind==="widget" &&
        c.id===widgetId && c.scope?.min==="app" && c.scope.max==="app")) continue;
      return JSON.stringify([origin,machine,plugin.manifest.version,store.pluginContext(origin)]);
    }
    return "";
  });
  effect(()=>{
    const id=source();
    if (!id && loaded && wanted()) {
      const [origin,machine,,context]=JSON.parse(loaded);
      if (store.pluginContext(origin)===context && store.searchOffline(origin,machine)) return;
    }
    if (!id || (loaded && !loadedStillAvailable())) {
      sheet.set("");
      loaded="";
    }
    if (!id || id===loaded) return;
    const [origin,machine]=JSON.parse(id);
    let current=true;
    void store.petSheet(origin,machine).then(value=>{
      if (current && source()===id && value?.startsWith("data:image/png;base64,")) {
        loaded=id;
        sheet.set(value);
      }
    }).catch(()=>{ /* An unavailable package must not cover the workspace. */ });
    return ()=>{current=false;};
  });
  function loadedStillAvailable() {
    const [origin,machine,version,context]=JSON.parse(loaded);
    const rows=store.machinePlugins()[machine];
    return store.pluginContext(origin)===context && Array.isArray(rows) &&
      rows.some(p=>p.manifest.id===petId && p.manifest.version===version && !p.blocked?.length);
  }
  const visible=computed(()=>!!sheet() && wanted() && widgetFits(windowSize()));
  return <>{visible()?<Stage store={store} sheet={sheet()}/>:null}</>;
}

function Stage(props:{store:KaxStore;sheet:string}) {
  const store=props.store;
  const drag=signal<PluginWidgetPrefs|null>(null);
  const position=computed(()=>widgetPlacement(drag()??prefs(store),windowSize()));
  const message=computed(()=>{
    const chat=store.activeSession();
    if (!chat?.origin || chat.state==="dead" || chat.status==="ended" ||
      store.searchOffline(chat.origin,chat.machineId)) return session.pet.sleeping;
    if (chat.status==="error") return session.pet.error;
    const permission=store.permission();
    if (permission.pending && !permission.resolution && !permission.withdrawal) return session.pet.waiting;
    const activity=store.activeTranscriptDisplay().activity;
    return activity.kind==="requires_action"?session.pet.waiting:describe(activity);
  });
  const done=signal(false);
  const running=computed(()=>store.activeTranscriptDisplay().activity.kind==="running");
  let lastChat="",wasRunning=false;
  effect(()=>{
    const chat=store.composerDraft.key();
    const finished=wasRunning && chat===lastChat && !running();
    lastChat=chat;
    wasRunning=running();
    done.set(finished);
    if (finished) {
      const timer=setTimeout(()=>done.set(false),5000);
      return ()=>clearTimeout(timer);
    }
  });
  const bubble=()=>message() || (done()?session.pet.done:"");
  const typing=signal(false);
  const input=computed(()=>store.draftMode()?store.draftText():store.composerDraft());
  let previous:string|undefined,lastInput="";
  effect(()=>{
    const text=input();
    const owner=store.draftMode()?"draft:"+store.draftMachine():store.composerDraft.key();
    const changed=owner===lastInput && text!==previous;
    lastInput=owner;
    previous=text;
    typing.set(changed);
    if (!changed) return;
    const timer=setTimeout(()=>typing.set(false),2000);
    return ()=>clearTimeout(timer);
  });
  const poke=signal(0);
  effect(()=>{
    if (!poke()) return;
    const timer=setTimeout(()=>poke.set(0),1800);
    return ()=>clearTimeout(timer);
  });
  // desktop-pet/contract.ts: six columns, four rows, 264×256 per cell at 5/8 scale.
  const pose=computed(()=>poke() || (typing()?7:bubble()===session.pet.done?17:bubble()===session.pet.sleeping?18:
    bubble()===session.pet.waiting?22:bubble()===session.pet.error?14:bubble()?7:8));
  let start={x:0,y:0};
  let pokes:number[]=[];
  return <View class="absolute group items-center w-[200px]" style={{right:position().right,bottom:position().bottom}}>
    {bubble()?<View class="max-w-[180px] rounded-lg px-2 py-1 mb-1 bg-popover border border-border">
      <Text class="text-xs text-popover-foreground line-clamp-3">{bubble()}</Text>
    </View>:null}
    <View testID="pet-stage" class="w-[165px] h-[160px] overflow-hidden cursor-grab"
      onTouchStart={e=>{start={x:e.pageX,y:e.pageY};}}
      onTouchMove={e=>{
        const dx=e.pageX-start.x,dy=e.pageY-start.y;
        if (drag() || Math.hypot(dx,dy)>=4) drag.set(movedWidgetPrefs(prefs(store),dx,dy,windowSize()));
      }}
      onTouchEnd={()=>{
        const value=drag();
        if (value) save(store,value);
        else {
          const now=Date.now();
          pokes=pokes.filter(t=>now-t<4000);
          pokes.push(now);
          if (pokes.length===4) {poke.set(15);pokes=[];}
          else poke.set(poke()===2?3:2);
        }
        drag.set(null);
      }} onTouchCancel={()=>drag.set(null)}>
      <Image class="absolute pointer-events-none" src={props.sheet}
        style={{width:990,height:640,left:-(pose()%6)*165,top:-Math.floor(pose()/6)*160}}/>
    </View>
    <Button testID="pet-hide" class="absolute right-0 top-0 w-5 h-5 rounded-full items-center justify-center bg-card opacity-0 group-hover:opacity-100 focus:opacity-100"
      accessibilityLabel={session.pet.hide} onPress={()=>togglePet(store)}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{session.pet.hide}</Text></Tooltip>}>
      <Icon name="x" size={14}/>
    </Button>
  </View>;
}

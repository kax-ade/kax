import {clampSessionSidebarWidth, SESSION_SIDEBAR_DEFAULT_WIDTH, SESSION_SIDEBAR_MIN_WIDTH, SESSION_SIDEBAR_MAX_WIDTH} from "../../../packages/client/src/store/sessionSidebar";
import {effect,keymap,signal,View} from "nsh";
import {sidebarCatalog} from "../locale";
import type {KaxStore} from "../store";

export function SessionSidebarFrame(props:{store:KaxStore;sidebar:()=>ReturnType<typeof View>;workspace:()=>ReturnType<typeof View>}){
  const store=props.store;
  const width=()=>store.settings().sidebarWidth;
  const available=signal(Infinity);
  const ceiling=()=>Math.min(SESSION_SIDEBAR_MAX_WIDTH,Math.max(0,Math.floor(available())-360-6));
  const fit=(value:number)=>Math.min(ceiling(),clampSessionSidebarWidth(value));
  const drawn=()=>fit(width());
  function resize(value:number){
    const next=fit(value);
    if(next!==drawn())store.updateSettings({sidebarWidth:next});
  }
  const label=()=>sidebarCatalog(store.settings().locale).project.sessionSidebar.resizeAria;
  const focused=signal(false);
  effect(()=>{
    if(!focused() || store.sidebarHidden())return;
    return keymap.bind({
      left:()=>resize(drawn()-16),right:()=>resize(drawn()+16),
      "shift+left":()=>resize(drawn()-64),"shift+right":()=>resize(drawn()+64),
      home:()=>resize(SESSION_SIDEBAR_MIN_WIDTH),end:()=>resize(SESSION_SIDEBAR_MAX_WIDTH),
    },{when:"notEditing",forFocus:true});
  });
  const drag=signal<number|null>(null);
  let start:{x:number;width:number}|undefined;
  function end(){
    const next=drag();
    start=undefined;
    drag.set(null);
    if(next!==null)resize(next);
  }
  effect(()=>{
    if(store.sidebarHidden()){
      focused.set(false);
      start=undefined;
      drag.set(null);
    }
  });
  // Keep both children mounted. Narrow windows can reduce the drawn width
  // without overwriting the user's preference.
  return <View class="flex-1 flex-row" onLayout={e=>available.set(e.bounds.size.width)}>
    <View class="overflow-hidden" style={{width:fit(drag()??width()),display:store.sidebarHidden()?"none":"flex"}}>
      {props.sidebar()}
    </View>
    {store.sidebarHidden()?null:<View testID="sidebar-edge" role="adjustable" focusable accessibilityLabel={label()}
      accessibilityValue={{min:fit(SESSION_SIDEBAR_MIN_WIDTH),max:ceiling(),now:fit(drag()??width())}}
      class="w-1.5 shrink-0 items-center group" style={{cursor:"col-resize"}}
      onTouchStart={e=>{start={x:e.pageX,width:drawn()};}}
      onTouchMove={e=>{if(start)drag.set(clampSessionSidebarWidth(start.width+e.pageX-start.x));}}
      onTouchEnd={end} onTouchCancel={end}
      onPress={e=>{if(e.clickCount===2)store.updateSettings({sidebarWidth:SESSION_SIDEBAR_DEFAULT_WIDTH});}}
      onFocus={()=>focused.set(true)} onBlur={()=>focused.set(false)}>
      <View class={drag()!==null || focused()?"w-0.5 h-full bg-primary":"w-0.5 h-full group-hover:bg-primary/60"}/>
    </View>}
    <View class="flex-1">{props.workspace()}</View>
  </View>;
}

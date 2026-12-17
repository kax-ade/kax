import { Animated, batch, Canvas, cleanup, colorScheme, computed, createMotion, effect, inputModality, keymap, localeSettings, LayoutAnimation, reduceMotion, Scroll, signal, Text, token, untracked, View, windowSize, type ViewRef } from "nsh";
import { Button, Popover, Tooltip } from "nsh/base";
import { createSparks, glowOf, RINGING_GLOW, SPARKING_GLOW, type SparkSource } from "../../../../packages/client/src/components/effortSparks";
import { effortLabel } from "../../../../packages/client/src/components/effort";
import { contextRows, LONG_CONTEXT_SUFFIX, nameModel, splitModifier } from "../../../../packages/client/src/components/modelIdentity";
import type { EndpointModels } from "../../../../packages/client/src/components/machine/modelEntries";
import { groupModelOptions } from "../../../../packages/client/src/components/modelFamily";
import { modelOptionFor, modelOptionsFor } from "../../../../packages/client/src/components/modelOptions";
import { visibleModelOptions } from "../../models";
import { machine } from "../../../../packages/client/src/i18n/catalogs/en/machine";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { machine as machineJa } from "../../../../packages/client/src/i18n/catalogs/ja/machine";
import { session as sessionJa } from "../../../../packages/client/src/i18n/catalogs/ja/session";
import { spawn as spawnJa } from "../../../../packages/client/src/i18n/catalogs/ja/spawn";
import { machine as machineZh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/machine";
import { session as sessionZh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/session";
import { spawn as spawnZh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/spawn";
import type { KaxStore } from "../../store";
import type { MachineModel, VendorName } from "../../types";
import { vendors } from "../../providerFork";
import { Icon, MenuCheck } from "../../ui/icons";
import { ProviderIcon, providerLabel } from "../../ui/ProviderIcon";
import { COMPOSER_PILL, MENU_ITEM_CLASS, TOOLTIP_CLASS } from "../../ui/tokens";

const catalogs={
  en:{machine,session,spawn},
  ja:{machine:machineJa,session:sessionJa,spawn:spawnJa},
  "zh-CN":{machine:machineZh,session:sessionZh,spawn:spawnZh},
};
export function pickerCatalog(store:KaxStore) {
  return catalogs[resolveLocale(store.settings().locale,localeSettings().languages)];
}

export function ModelEffortPicker(props:{store:KaxStore;draft?:boolean;label:string;
  rows:MachineModel[];working?:boolean}) {
  const store = props.store;
  const copy=()=>pickerCatalog(store);
  const t=()=>copy().spawn.effort;
  const label=(level:string)=>effortLabel(level,key=>t().levels[key.slice("spawn.effort.levels.".length) as keyof typeof spawn.effort.levels]);
  const draft = !!props.draft;
  const draftLocked=()=>store.spawning() || store.assistance.planLocked();
  const prefix = draft?"draft-model":"composer-model";
  const local = signal(false);
  const browsing = signal(false);
  const available=signal(456);
  const trigger=signal<ViewRef|undefined>(undefined);
  const room=signal(456);
  const side=signal<"top"|"bottom">("top");
  const placement=signal("");
  const menuHeight=()=>Math.max(0,Math.min(available(),room()));
  let configure:ViewRef|undefined;
  const returnToModel=signal<(()=>void)|undefined>(undefined);
  const listFocus=signal(false);
  const configureFocus=signal(false);
  const fork = store.providerFork;
  const other = signal<VendorName|null>(null);
  const canFork = ()=>!draft && fork.available();
  const unchosen=()=>draft && !store.draftHasProvider();
  const listVendor=()=>other()??(unchosen()?undefined:vendor());
  const listDisabled = ()=>draft?draftLocked() || !listVendor() || !!store.draftVendorProblem(listVendor() as VendorName):
    other() ? !fork.canChoose(other()!) : modelDisabled();
  const mirrored = () => !draft && store.activeSession()?.state==="occupied";
  const modelDisabled = ()=>draft?draftLocked():store.modelPickerDisabled();
  const why=()=>draft?undefined:store.modelPickerReason();
  const hint=()=>why() ?? (options()?.offered===false?t().notOffered:undefined);
  const locked = ()=>draft?draftLocked() || !!store.draftBlock():!!store.composerBlock();
  const vendor = ()=>draft?store.spawnVendor():store.activeSession()?.vendor || "claude";
  const origin=()=>draft?store.spawnOrigin():store.activeSession()?.origin??"local";
  const machineId = ()=>draft?store.modelSettingsKey(store.spawnOrigin(),store.spawnMachineId()):
    store.modelSettingsKey(store.activeSession()?.origin ?? "local",store.activeSession()?.machineId ?? "local");
  const modelId = ()=>(draft?store.resolvedDraftModel():store.selectedModel()) ?? "";
  const options = computed(()=>store.effortOptions(store.activeSession(),draft,modelId()));
  const present = computed(()=>!!options()?.levels.length || (options()?.choice ?? "default")!=="default");
  const open = ()=>local() || (!draft && store.modelPickerOpen());
  // /model opens through the store, bypassing the trigger. Refresh once per
  // opening from either path, without subscribing to the response itself.
  effect(()=>{
    if (!open()) return;
    untracked(()=>{
      if (!draft) fork.read();
      else {
        try { store.readModelProfiles(origin(),machineId(),draft); }
        catch { /* Without a profile read the menu still has the CLI advertisement. */ }
      }
    });
  });
  // Desktop overlay surfaces may extend outside the root view. Constrain
  // the list to the larger side of the trigger inside the window as well.
  effect(()=>{
    if(!open())return;
    placement();
    const size=windowSize();
    const button=trigger();
    if(!button)return;
    let current=true;
    void button.measure().catch(()=>null).then(pos=>{
      if(!current || !pos)return;
      const above=Math.min(size.height,Math.max(0,pos.pagePosition.y));
      const below=Math.min(size.height,Math.max(0,size.height-pos.pagePosition.y-pos.bounds.size.height));
      const top=above>=below || above>=472;
      side.set(top?"top":"bottom");
      room.set((top?above:below)-16);
    });
    return ()=>{current=false;};
  });
  // Native traversal follows the animated provider rail before the settings
  // action. Keep the list a single stop in both directions, as on desktop.
  effect(()=>{
    if(!browsing() || !open()){
      listFocus.set(false);
      configureFocus.set(false);
      return;
    }
    if(!draft || listDisabled())return;
    if(listFocus())return keymap.bind({tab:()=>configure?.focus()},{when:"notEditing",forFocus:true});
    const restore=returnToModel();
    if(configureFocus() && restore)return keymap.bind({"shift+tab":restore},{when:"notEditing",forFocus:true});
  });
  effect(()=>{
    if (!draft || !store.draftMode() || !store.draftOnline() || !store.draftMachine()) return;
    try { store.readModelProfiles(origin(),store.draftMachine(),true); }
    catch { /* The CLI advertisement still works on older daemons. */ }
  });
  const current = ()=>options()?.current ?? "default";
  const atDefault = ()=>!options()?.choice || options()?.choice==="default" || current()===options()?.defaultLevel;
  const levels = ()=>options()?.levels ?? [];
  // As on the Tauri dial, an implicit default is reachable with Home, but
  // doesn't take up a separate stop on the visible track.
  const keyStops = ()=>options()?.defaultLevel ? levels() : ["default",...levels()];
  const showSlider = computed(()=>levels().length>0);
  const dialFocused=signal(false);
  const dial=signal<ViewRef|undefined>(undefined);
  const modelButton=signal<ViewRef|undefined>(undefined);
  effect(()=>{
    if (!browsing() && open()) return;
    dial.set(undefined);
    modelButton.set(undefined);
    dialFocused.set(false);
  });
  effect(()=>{
    if (!open() || browsing()) return;
    const adjustable=showSlider() && !locked();
    (adjustable?dial():modelButton())?.focus();
  });
  const disabled = ()=>!canFork() && modelDisabled() && (!present() || locked());
  const detail = ()=>{
    if (atDefault()) return options()?.defaultLevel?t().modelDefault.replace("{{level}}",label(current())):t().defaultDetail;
    return Object.hasOwn(t().details,current())?t().details[current() as keyof typeof spawn.effort.details]:t().unknownDetail;
  };
  function close() {
    local.set(false);
    if (!draft) store.modelPickerOpen.set(false);
    browsing.set(false);
  }
  let owner:string|undefined;
  effect(()=>{
    if (!open()) {
      owner = undefined;
      other.set(null);
      browsing.set(false);
      return;
    }
    const chat = store.activeSession();
    const target = JSON.stringify(draft?[store.spawnOrigin(),store.spawnMachineId(),unchosen()?null:vendor()]:
      [chat?.origin,chat?.machineId,chat?.sessionId,vendor()]);
    if ((owner && owner!==target) || disabled()) close();
    else owner = target;
  });
  effect(()=>{
    if (!open() || browsing() || !dialFocused() || !levels().length || locked()) return;
    const move = (delta:number)=>{
      const items = keyStops();
      const at = items.indexOf(current());
      choose(items[Math.max(0,Math.min(items.length-1,at+delta))]);
    };
    return keymap.bind({
      left:()=>move(-1), down:()=>move(-1), right:()=>move(1), up:()=>move(1),
      home:()=>move(-Infinity), end:()=>move(Infinity),
    },{when:"always",forFocus:true});
  });
  function choose(level:string) {
    // Tapping the model's default pins that level across model changes.
    // Compare the saved choice, not the resolved position of the thumb.
    if (!locked() && level!==(options()?.choice ?? "default")) {
      if (level!==current() && !reduceMotion()) LayoutAnimation.configureNext({duration:450,update:{type:"bezier",bezier:[0.3,1.4,0.5,1]}});
      store.chooseEffort(level,draft);
    }
  }
  function select(row:Row,id:string) {
    if (!open() || listDisabled()) return;
    const target=other();
    close();
    if (draft) batch(()=>{
      store.spawnVendor.set(row.vendor as VendorName);
      store.draftModel.set(id);
      if (store.draftError()===spawn.draft.reasonProvider || store.draftError()===spawn.draft.reasonModel) store.draftError.set(null);
    });
    else if (target) fork.prepare(target,id);
    else store.setSessionModel(id);
  }
  return <Popover placement={side()} align="end" offset={8} margin={8} open={open()}
    onOpenChange={e=>{
      if (!e.open) return close();
      browsing.set(unchosen());
      if (draft || modelDisabled()) local.set(true);
      else store.openModelPicker();
    }}
    onPosition={e=>{
      available.set(e.available.height);
      placement.set(JSON.stringify([e.placement,e.bounds,e.available.height]));
    }}
    popupStyle={{maxWidth:Math.max(0,windowSize().width-16)}}
    popupClass="w-[300px] p-1.5 rounded-lg bg-popover border border-border shadow-md"
    trigger={<Button ref={node=>trigger.set(node)} testID={prefix+"-btn"} disabled={disabled()} accessibilityLabel={copy().session.transcript.modelAria}
      accessibilityDescription={hint()}
      tooltip={hint()?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{hint()}</Text></Tooltip>:undefined}
      class={COMPOSER_PILL+" shrink min-w-0"}>
      <ProviderIcon vendor={unchosen()?undefined:vendor()} working={props.working}/>
      <Text class="text-foreground text-xs shrink truncate max-w-[140px]">{props.label}</Text>
      {mirrored() || present()?<View class="shrink-0">
        {/* Size to the widest localized label without announcing the alternatives. */}
        <View class="h-0 overflow-hidden" accessibilityElementsHidden>
          <Text class="text-xs">{["default",...levels()].map(label).join("\n")}</Text>
        </View>
        <Text class="text-muted-foreground text-xs">{label(mirrored()?
          store.activeTranscriptDisplay().recorded.reasoningEffort ?? "default":current())}</Text>
      </View>:null}
      <Icon name="chevronUp" size={12} tone="muted"/>
    </Button>}>
    {/* Keep the Popover's root mounted while its two views switch. */}
    <View>
    {!browsing()?<View class="px-2 py-1 gap-1">
      {current()==="ultra"?<UltraEdge/>:null}
      {glowOf(current())>=SPARKING_GLOW && !reduceMotion()?
        <EffortSparks glow={glowOf(current())} reach={Math.max(0,levels().indexOf(current()))/Math.max(1,levels().length-1)}/>:null}
      <View class="flex-row justify-end">
        <View tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t().reset}</Text></Tooltip>}>
          <Button testID="effort-reset" accessibilityLabel={t().reset} class="flex-row items-center gap-1 px-2 py-1 rounded hover:bg-accent disabled:opacity-40"
            disabled={locked() || atDefault()} onPress={()=>choose(options()?.defaultLevel ?? "default")}>
            <Icon name="rotateCcw" size={12}/><Text class="text-muted-foreground text-[11px]">{t().reset}</Text>
          </Button>
        </View>
      </View>
      <View class="flex-row items-center justify-center gap-1.5">
        <EffortLabel level={current()} text={label(current())}/>
        {current()===options()?.defaultLevel?<Text class="text-[10px] text-muted-foreground">{"("+label("default").toLocaleLowerCase()+")"}</Text>:null}
      </View>
      <Button testID="effort-models" ref={node=>modelButton.set(node)} class="flex-row justify-center items-center rounded hover:bg-accent p-1 gap-1"
        accessibilityLabel={props.label}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{props.label}</Text></Tooltip>}
        onPress={()=>browsing.set(true)}>
        <ProviderIcon vendor={unchosen()?undefined:vendor()}/><Text class="shrink truncate text-xs text-muted-foreground">{props.label}</Text>
        <Icon name="chevronRight" size={12} tone="muted"/>
      </Button>
      <Text class="text-center text-[11px] min-h-8 text-muted-foreground">{detail()}</Text>
      {showSlider()?<EffortDial aria={t().aria} description={detail()} text={label(current())} levels={levels()} stops={keyStops()} current={current()} disabled={locked()} choose={choose}
        setDial={node=>dial.set(node)} focus={value=>dialFocused.set(value)}/>:null}
      {options()?.offered===false?<Text class="text-center text-xs text-muted-foreground">{t().notOffered}</Text>:null}
    </View>:<Scroll style={{maxHeight:Math.max(0,menuHeight()-14)}}>
      <Button testID="models-back" class={MENU_ITEM_CLASS} onPress={()=>browsing.set(false)}>
        <Icon name="chevronLeft" size={12}/><Text class="text-xs text-muted-foreground">{t().aria}</Text>
      </Button>
      {listDisabled() && why()?<Text class="px-2 py-1 text-xs text-muted-foreground">{why()}</Text>:null}
      <View class="flex-row items-start gap-1.5">
        <View class="w-9 pr-1 z-10" accessibilityLabel={copy().session.transcript.providerAria}>
          <View class="absolute right-0 inset-y-0 w-px bg-border pointer-events-none"/>
          {vendors.map(v=><View>
            <ProviderChoice vendor={v} selected={listVendor()===v}
              reason={draft?store.draftVendorProblem(v,"menu"):null}
              disabled={draft?draftLocked() || !!store.draftVendorProblem(v):v!==vendor() && !fork.canChoose(v)}
              onSelect={()=>other.set(!unchosen() && v===vendor()?null:v)}/>
            {!draft && v===vendor()?fork.profiles().map(p=>
              <ProviderChoice vendor={v} profile={p} disabled={!canFork()} reason={null}
                selected={p.id===store.activeSession()?.profileId} onSelect={()=>fork.profile(p.id)}/>
            ):null}
          </View>)}
        </View>
        <View class="flex-1 min-w-0" onFocusIn={()=>listFocus.set(true)} onFocusOut={()=>listFocus.set(false)}>
          <ModelRows rows={draft?props.rows.filter(row=>row.vendor===listVendor()):other()?fork.models(other()!):props.rows} prefix={prefix} draft={draft} open={open()} disabled={listDisabled()}
            available={menuHeight()} focused={listFocus()} setReturn={fn=>returnToModel.set(fn)}
            store={store} origin={origin()} machineId={machineId()} fork={!!other()} vendor={unchosen()?"":vendor()} modelId={modelId()} select={select}/>
        </View>
      </View>
      {draft?<View onFocusIn={()=>configureFocus.set(true)} onFocusOut={()=>configureFocus.set(false)}>
        <Button ref={node=>{configure=node;}} testID="configure-providers" class={MENU_ITEM_CLASS+" mt-1"} onPress={()=>{
        close();
        store.openMachineSettings(machineId(),"providers",origin());
      }}><Text class="text-xs text-muted-foreground">{copy().spawn.draft.configureProviders}</Text></Button></View>:null}
    </Scroll>}
    </View>
  </Popover>;
}

const violet="#b8a2ff",pink="#ef9fdc";

// Clip the rotating light behind an inset panel, leaving just its 1.5px
// edge exposed. It follows the measured menu size without moving the dial.
function UltraEdge(){
  const orbit=createMotion();
  const diameter=signal(0);
  effect(()=>{
    if(reduceMotion())return;
    void orbit.play({keyframes:{rotate:[0,360]},duration:3200,easing:"linear",iterations:"infinite"});
    return ()=>orbit.reset();
  });
  return <View testID="effort-edge" accessibilityElementsHidden
    class="absolute -inset-1.5 rounded-[9px] overflow-hidden items-center justify-center pointer-events-none bg-primary/20"
    onLayout={e=>diameter.set(Math.ceil(Math.hypot(e.bounds.size.width,e.bounds.size.height)))}>
    <View testID={reduceMotion()?undefined:"effort-orbit"} class="absolute"
      style={{width:diameter(),height:diameter(),transform:orbit.transform,
        backgroundImage:"conic-gradient(transparent 0deg, transparent 150deg, "+token("primary")+" 260deg, #ede8ff 345deg, transparent 360deg)"}}/>
    <View class="absolute inset-[1.5px] rounded-[7.5px] bg-popover"/>
  </View>;
}

function EffortLabel(props:{level:string;text:string}) {
  const pop=createMotion();
  const sweep=createMotion();
  const width=signal(0);
  const glow=()=>colorScheme()==="dark"?glowOf(props.level):0;
  const highlight=()=>glow()>0 && !reduceMotion();
  // Move the mask while keeping its text registered with the original.
  // Both transforms share a single native clock, including during a resize.
  const offset=computed(()=>Animated.multiply(sweep.translateX,width()));
  const counter=computed(()=>Animated.multiply(offset(),-1));
  effect(()=>{
    if(!highlight())return;
    void sweep.play({keyframes:{translateX:[-1,1]},duration:5000-2500*glow(),
      easing:"easeInOut",iterations:"infinite"});
    return ()=>sweep.reset();
  });
  effect(()=>{
    const level=props.level;
    if (!reduceMotion() && level) void pop.play({keyframes:{scale:[0.7,1],opacity:[0,1]},
      duration:450,easing:[0.2,1.6,0.4,1]});
    return ()=>pop.reset();
  });
  const ink=()=>props.level==="default"?token("foreground"):
    colorScheme()==="dark" && props.level==="ultra"?"#f5c5ea":
    colorScheme()==="dark" && props.level==="max"?"#d8ccff":token("primary-ink");
  return <View style={pop.style} onLayout={e=>width.set(e.bounds.size.width)}>
    <Text class="text-center text-xl font-medium" style={{color:ink()}}>{props.text}</Text>
    {highlight() && width()>0?<View testID="effort-highlight" class="absolute inset-0 overflow-hidden pointer-events-none"
      accessibilityElementsHidden style={{opacity:0.85*glow(),transform:[{translateX:offset()}],
        maskImage:"linear-gradient(100deg, transparent 14%, white 50%, transparent 86%)"}}>
      <View style={{transform:[{translateX:counter()}]}}>
        <Text class="text-center text-xl font-medium text-white">{props.text}</Text>
      </View>
    </View>:null}
  </View>;
}

function EffortSparks(props:SparkSource) {
  const draw=createSparks();
  const time=signal(0);
  let last=0;
  function tick(now:number) {
    time.set(now);
    frame=requestAnimationFrame(tick);
  }
  let frame=requestAnimationFrame(tick);
  cleanup(()=>cancelAnimationFrame(frame));
  return <Canvas testID="effort-sparks" class="absolute -inset-1.5 pointer-events-none" accessibilityElementsHidden
    draw={(context,size)=>{
      const now=time();
      draw(context,last?(now-last)/1000:0,props,size.width,size.height-32,[token("primary"),violet,pink,"white"]);
      last=now;
    }}/>;
}

function EffortDial(props:{aria:string;description:string;text:string;levels:readonly string[];stops:readonly string[];current:string;disabled:boolean;choose:(level:string)=>void;
  setDial:(node:ViewRef|undefined)=>void;focus:(value:boolean)=>void}) {
  let node:ViewRef|undefined;
  cleanup(()=>{props.focus(false);props.setDial(undefined);});
  const at=()=>props.levels.indexOf(props.current);
  const stop=()=>props.stops.indexOf(props.current);
  const unset=()=>stop()<0;
  const glow=()=>glowOf(props.current);
  const hot=()=>glow()>=RINGING_GLOW;
  const mid=()=>hot()?violet:token("primary");
  const end=()=>props.current==="ultra"?pink:mid();
  const pulse=createMotion(),ring=createMotion(),shine=createMotion();
  effect(()=>{
    if(reduceMotion() || unset())return;
    const amount=glow();
    if(amount)void pulse.play({keyframes:{scale:[1,1+0.08*amount,1]},duration:2600-1700*amount,
      easing:"easeInOut",iterations:"infinite"});
    if(hot())void ring.play({keyframes:{opacity:[0.8,0],scale:[0.7,1.6]},duration:1100,
      easing:"easeOut",iterations:"infinite"});
    void shine.play({keyframes:{translateX:[-96,width()]},duration:4200-3200*amount,
      easing:"linear",iterations:"infinite"});
    return ()=>{pulse.reset();ring.reset();shine.reset();};
  });
  const width=signal(0);
  const track=()=>Math.max(1,width()-28);
  const position=()=>14+track()*Math.max(0,at())/Math.max(1,props.levels.length-1);
  function pick(x:number) {
    if (!props.disabled && width()>0) {
      const share=Math.max(0,Math.min(1,(x-14)/track()));
      props.choose(props.levels[Math.round(share*(props.levels.length-1))]);
    }
  }
  return <View class="my-3 h-7 justify-center rounded-full bg-muted focus-visible:ring-1 focus-visible:ring-primary" testID="effort-slider"
    onLayout={e=>width.set(e.bounds.size.width)} role="adjustable" focusable={!props.disabled}
    accessibilityLabel={props.aria} accessibilityDescription={props.description} accessibilityState={{disabled:props.disabled}}
    accessibilityValue={{min:0,max:props.stops.length-1,now:Math.max(0,stop()),text:props.text}}
    accessibilityActions={[{name:"increment"},{name:"decrement"}]}
    onAccessibilityAction={e=>{
      const index=Math.max(0,stop()+(e.actionName==="increment"?1:-1));
      if (!props.disabled && props.stops[index]) props.choose(props.stops[index]);
    }}
    ref={ref=>{node=ref;props.setDial(ref);}} onFocusIn={()=>props.focus(true)} onFocusOut={()=>props.focus(false)}
    onTouchStart={e=>{if(!props.disabled)node?.focus();pick(e.locationX);}} onTouchMove={e=>pick(e.locationX)}>
    {!unset()?<View class="absolute left-0 h-7 rounded-full bg-primary overflow-hidden pointer-events-none"
      style={{width:position()+14,backgroundImage:"linear-gradient(90deg, "+token("primary")+" 25%, "+mid()+" 70%, "+end()+")"}}>
      {!reduceMotion()?<View class="absolute h-7 w-24" style={{transform:shine.transform,opacity:0.25+0.75*glow(),
        backgroundImage:"linear-gradient(100deg, transparent 20%, #ffffffb3 45%, transparent 60%)"}}/>:null}
    </View>:null}
    {!unset()?<View class="absolute size-[30px] rounded-full bg-white pointer-events-none"
      style={{left:position()-15,transform:pulse.transform,
        boxShadow:"0 1px 4px #00000059, 0 0 "+(2+22*glow())+"px "+(6*glow())+"px color-mix(in srgb, "+end()+" "+100*glow()+"%, transparent)"}}>
      {hot() && !reduceMotion()?<View class="absolute -inset-1.5 rounded-full"
        style={{...ring.style,borderWidth:2,borderColor:end()}}/>:null}
    </View>:null}
    <View class="absolute inset-x-[11px] top-[11px] h-1.5 flex-row justify-between pointer-events-none">
      {props.levels.map((level,i)=><View testID={"effort-stop-"+level}
        class={"size-1.5 rounded-full "+(i===Math.max(0,at()) && !unset()?"opacity-0":i<at()?"bg-popover/60":"bg-muted-foreground")}/>)}
    </View>
  </View>;
}

function ProviderChoice(props:{vendor:VendorName;profile?:{name:string;id:string};disabled:boolean;reason:string|null;selected:boolean;onSelect:()=>void}) {
  const expanded=signal(false);
  const name=()=>props.profile?(props.profile.name.trim() || props.profile.id):providerLabel(props.vendor);
  let hover=false,focus=false;
  function refresh() {
    if (expanded()===(hover || focus)) return;
    if (!reduceMotion()) LayoutAnimation.configureNext({duration:200,update:{type:"bezier",bezier:[0.2,0.8,0.2,1]}});
    expanded.set(hover || focus);
  }
  // A disabled native button suppresses its own tooltip. Keep the reason
  // anchored to the rail cell so it also survives the width animation.
  return <View class="w-[30px] h-[34px]" onFocusIn={()=>{focus=inputModality()==="keyboard";refresh();}} onFocusOut={()=>{focus=false;refresh();}}
    tooltip={props.reason?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{props.reason}</Text></Tooltip>:undefined}>
    <Button testID={props.profile?"provider-profile-"+props.profile.id:"provider-"+props.vendor} accessibilityLabel={name()}
      accessibilityDescription={props.reason??undefined}
      class="group absolute top-0 left-0 h-[30px] overflow-hidden rounded bg-popover hover:shadow-md focus-visible:shadow-md"
      style={{width:expanded()?132:30}}
      onMouseEnter={()=>{hover=true;refresh();}} onMouseLeave={()=>{hover=false;refresh();}}
      disabled={props.disabled} selected={props.selected} onPress={props.onSelect}>
      <View class={"h-full flex-row items-center gap-2.5 px-2 group-hover:bg-accent group-focus-visible:bg-accent"+
        (props.selected?" bg-accent":"")+(props.disabled?" opacity-40":"")}>
        {props.profile?<Text class="text-[11px] text-muted-foreground w-3.5 text-center">{Array.from(name())[0]}</Text>:
          <ProviderIcon vendor={props.vendor}/>}
        <Text class="text-xs text-foreground font-medium shrink truncate"
          style={{opacity:expanded()?1:0,transitionProperty:"opacity",transitionDuration:reduceMotion()?0:140}}>{name()}</Text>
      </View>
    </Button>
  </View>;
}

type Row = Pick<MachineModel,"vendor"|"id"|"label"|"description"|"resolvedModel"> & {
  longContextId?:string;longContextOnly?:boolean;heading?:string;divider?:boolean;
};
function menuRows(models:MachineModel[],props:ModelRowsProps):Row[] {
  const families=pickerCatalog(props.store).machine.providers.models;
  const headings={claude:families.familyClaude,codex:families.familyCodex,gemini:families.familyGemini,other:families.familyOther};
  return [...new Set(models.map(m=>m.vendor))].flatMap<Row>((v,providerIndex)=>{
    const rows=models.filter(m=>m.vendor===v);
    const vendor=vendors.find(item=>item===v);
    if (!vendor) return contextRows(rows);
    const visible=visibleModelOptions(rows,vendor,props.store.settings(),props.machineId,
      vendor===props.vendor?props.modelId:undefined,!props.draft || props.fork,
      props.store.endpointFor(props.origin,props.machineId,vendor).served);
    // A running model can outlive its advertisement. Fold it separately:
    // adding a missing 1M id to the raw catalog would invent a toggle.
    const missing=!!props.modelId && !props.draft && !props.fork && vendor===props.vendor && !modelOptionFor(visible,props.modelId);
    const own=missing?modelOptionsFor([{vendor,id:props.modelId,label:props.modelId,source:"custom"}],vendor):[];
    const groups=groupModelOptions([...own,...visible],vendor);
    return groups.flatMap((group,groupIndex)=>group.options.map((option,index)=>({
      ...option,vendor,
      label:option.id==="default" && (option.label==="Default" || option.label==="default")?pickerCatalog(props.store).spawn.effort.levels.default:option.label,
      divider:index===0 && (providerIndex>0 || groupIndex>0),
      heading:groups.length>1 && !index?headings[group.family??"other"]:undefined,
    })));
  });
}

function modelAside(row:Row,long:boolean,endpoint:EndpointModels,text:ReturnType<typeof pickerCatalog>["session"]["transcript"]) {
  const sent=long?(row.longContextId??row.id):row.id;
  const resolved=long && row.resolvedModel && !row.resolvedModel.endsWith(LONG_CONTEXT_SUFFIX)
    ?row.resolvedModel+LONG_CONTEXT_SUFFIX:row.resolvedModel;
  const alias=splitModifier(sent).base;
  if (sent==="default") return;
  const vendor=vendors.find(v=>v===row.vendor);
  const naming=vendor?nameModel(vendor,sent,endpoint.served,resolved):undefined;
  const note=naming?.confirmed ? (naming.confirmed===sent?text.modelIdListed:text.modelIdListedAs)
    :naming?.unlisted?text.modelIdUnlisted:undefined;
  if (!note && alias===row.label) return;
  const runs=naming?.confirmed??resolved?.replace(/-\d{8}(?=\[|$)/,"");
  const full=runs && runs!==sent && runs!==alias?sent+" → "+runs:sent;
  return {alias,full:note?full+" · "+note.replace("{{endpoint}}",()=>endpoint.endpoint??text.modelIdEndpoint)
    .replace("{{sent}}",()=>sent):full};
}

type ModelRowsProps={rows:MachineModel[];prefix:string;draft:boolean;open:boolean;disabled:boolean;
  available:number;focused:boolean;setReturn:(fn:(()=>void)|undefined)=>void;
  store:KaxStore;origin:"local"|"relay";machineId:string;fork:boolean;vendor:string;modelId:string;select:(row:Row,id:string)=>void};
function ModelRows(props:ModelRowsProps) {
  const rows = computed(()=>menuRows(props.rows,props));
  const transcript=()=>pickerCatalog(props.store).session.transcript;
  const long=(row:Row)=>!!row.longContextOnly || (selected(row) && props.modelId===row.longContextId);
  const aside=(row:Row)=>modelAside(row,long(row),
    props.store.endpointFor(props.origin,props.machineId,row.vendor as VendorName),transcript());
  const id = (row:Row)=>props.prefix+"-"+(props.draft?row.vendor+"-":"")+row.id;
  const selected = (row:Row)=>props.vendor===row.vendor && (props.modelId===row.id || props.modelId===row.longContextId);
  const contextHint=(row:Row)=>row.longContextOnly?transcript().longContextOnly:
    row.longContextId?(long(row)?transcript().longContextOnHint:transcript().longContextOffHint):undefined;
  const chipLabel=(row:Row)=>transcript().longContextFor.replace("{{model}}",()=>row.label||row.id);
  const active = signal("");
  const refs = new Map<string,ViewRef>();
  function highlight(row:Row) {
    active.set(id(row));
    const node = refs.get(id(row));
    node?.focus();
    node?.reveal({vertical:"nearest",animated:false});
  }
  // Rebinding keys when rows arrive must not start a new typeahead.
  let selection="", search="", searchAt=0;
  // NSH shortcuts cover the unshifted keys. Use the logical character for
  // any others instead of assuming e.g. Shift+; means colon on every layout.
  const bound="abcdefghijklmnopqrstuvwxyz0123456789.-/[]";
  function type(letter:string) {
    if (!props.open || !props.focused || props.disabled) return;
    const now=Date.now();
    search=(now-searchAt<700?search:"")+letter;
    searchAt=now;
    const prefix=[...search].every(c=>c===letter)?letter:search;
    const items=rows();
    const start=items.findIndex(item=>id(item)===active())+1;
    const match=[...items.slice(start),...items.slice(0,start)]
      .find(item=>(item.label||item.id).toLowerCase().startsWith(prefix));
    if (match) highlight(match);
  }
  effect(()=>{
    if (!props.open || props.disabled) {selection="";search="";return;}
    const items = rows();
    if (!items.length) {selection="";search="";return;}
    // A late catalog or endpoint reply may rebuild all the row nodes.
    // Preserve the highlighted option within this provider, without
    // pulling focus back from Configure providers.
    const target=JSON.stringify([props.origin,props.machineId,props.vendor,items[0].vendor,props.modelId]);
    const refresh=selection===target;
    if (!refresh) search="";
    selection=target;
    const prior=untracked(active);
    const row=(refresh?items.find(item=>id(item)===prior):undefined) ?? items.find(selected) ?? items[0];
    if (!refresh || untracked(()=>props.focused)) highlight(row);
    else active.set(id(row));
    const index = ()=>Math.max(0,items.findIndex(row=>id(row)===active()));
    props.setReturn(()=>highlight(items[index()]));
    cleanup(()=>props.setReturn(undefined));
  });
  effect(()=>{
    if(!props.open || props.disabled || !props.focused)return;
    const items=rows();
    if(!items.length)return;
    const index=()=>Math.max(0,items.findIndex(row=>id(row)===active()));
    const move = (n:number)=>highlight(items[(n+items.length)%items.length]);
    const context = (long:boolean)=>{
      const row = items[index()];
      if (row.longContextId && !row.longContextOnly) props.select(row,long?row.longContextId:row.id);
    };
    const keys:Record<string,()=>void> = {
      up:()=>move(index()-1), down:()=>move(index()+1), home:()=>move(0), end:()=>move(-1),
      left:()=>context(false),right:()=>context(true),
    };
    for (const char of bound) {
      keys[char]=()=>type(char);
      if (/[a-z]/.test(char)) keys["shift+"+char]=()=>type(char);
    }
    return keymap.bind(keys,{when:"notEditing",forFocus:true});
  });
  // Leave room for Back, padding and Configure providers, as in effort-panel.css.
  return <Scroll style={{maxHeight:Math.min(360,Math.max(0,props.available-96))}} role="listbox" accessibilityLabel={transcript().modelPlaceholder}>
    {rows().map(row=><View class={row.divider?"mt-1 pt-1 border-t border-border":""}>
      {row.heading?<Text class="text-muted-foreground text-xs px-2 py-1">{row.heading}</Text>:null}
      <View class={"flex-row items-center"+(row.longContextOnly || row.longContextId?" gap-2 pr-2":"")}
        onKeyDown={({key,modifiers,defaultPrevented})=>{
          if (!defaultPrevented && key.length===1 && key!==" " && !modifiers.platform &&
            (modifiers.altGraph || (!modifiers.control && !modifiers.alt)) && !bound.includes(key.toLowerCase())) {
            type(key.toLowerCase());
          }
        }}
        onMouseMove={()=>{if(!props.disabled && (!props.focused || active()!==id(row))) highlight(row);}}>
      <Button testID={id(row)} ref={node=>{if(node)refs.set(id(row),node);else refs.delete(id(row));}}
        role="option" accessibilityLabel={row.label||row.id} focusable={!props.disabled && active()===id(row)}
        accessibilityDescription={[aside(row)?.full,contextHint(row),row.description].filter(Boolean).join(" · ")||undefined}
        class={MENU_ITEM_CLASS+" flex-1 min-w-0"+(active()===id(row)?" bg-accent":"")}
        disabled={props.disabled} selected={selected(row)} onPress={()=>props.select(row,row.id)}>
        <View class="flex-1 min-w-0">
          <View class="flex-row items-center gap-2">
            <Text class="text-popover-foreground text-xs flex-1 truncate">{row.label||row.id}</Text>
            {aside(row)?<View testID={id(row)+"-id"} class="max-w-[45%]" accessibilityLabel={aside(row)?.full}
              tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-popover-foreground text-xs">{aside(row)?.full}</Text></Tooltip>}>
              <Text class="text-muted-foreground text-[10px] truncate">{aside(row)?.alias}</Text>
            </View>:null}
          </View>
          {row.description?<View tooltip={<Tooltip class={TOOLTIP_CLASS}>
            <Text class="text-popover-foreground text-xs">{row.description}</Text>
          </Tooltip>}><Text class="text-muted-foreground text-xs truncate">{row.description}</Text></View>:null}
        </View>
        {selected(row)?<MenuCheck selected/>:null}
      </Button>
      {row.longContextOnly?<View accessibilityElementsHidden class="px-1 rounded-sm border border-primary-ink/50" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <Text class="text-popover-foreground text-xs">{transcript().longContextOnly}</Text>
      </Tooltip>}><Text class="text-primary-ink text-[11px] leading-4">1M</Text></View>:
        row.longContextId?<View accessibilityElementsHidden tooltip={<Tooltip class={TOOLTIP_CLASS}>
          <Text class="text-popover-foreground text-xs">{chipLabel(row)}</Text>
        </Tooltip>}>
          <Button testID={id(row)+"-1m"} focusable={false}
            class={"group px-1 rounded-sm border "+(long(row)?"border-primary bg-primary":"border-border")}
            disabled={props.disabled} selected={long(row)} accessibilityLabel={chipLabel(row)}
            onPress={()=>props.select(row,long(row)?row.id:row.longContextId!)}>
            <Text class={"text-[11px] leading-4 "+(long(row)?"text-primary-foreground":"text-muted-foreground group-hover:text-foreground")}>1M</Text>
          </Button>
        </View>:null}
      </View>
    </View>)}
  </Scroll>;
}

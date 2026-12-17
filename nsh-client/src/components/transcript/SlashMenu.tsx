import { Scroll, signal, Text, View, type ScrollRef, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import type { SlashRow } from "../../../../packages/client/src/components/transcript/slashQuery";
import { monoFamily } from "../../fonts";
import type { sessionCatalog } from "../../locale";

// Keep this mounted while the popover is closed. Highlight changes are
// announced by the input's active descendant, independently of the count.
export function SuggestionStatus(props:{count:number;labels:ReturnType<typeof sessionCatalog>["commands"|"mentions"]}) {
  return <Text accessibilityLiveRegion="polite" style={{pointerEvents:"none"}} class="absolute w-px h-px overflow-hidden text-transparent">
    {props.count ? (props.count===1?props.labels.pickerAvailable_one:props.labels.pickerAvailable_other)
      .replace("{{count}}",String(props.count)) : ""}
  </Text>;
}

export function suggestionNavigation() {
  const options=new Map<number,ViewRef>();
  const controls=signal<ScrollRef|null>(null);
  const revision=signal(0);
  return {
    controls,
    list:(node:ScrollRef|null)=>{controls.set(node);},
    active:(index:number)=>{
      revision();
      return options.get(index)??null;
    },
    option:(index:number)=>{
      let attached:ViewRef|undefined;
      return (node:ViewRef|null)=>{
        if (node) {
          attached=node;
          if (options.get(index)===node) return;
          options.set(index,node);
        } else {
          if (!attached || options.get(index)!==attached) return;
          options.delete(index);
          attached=undefined;
        }
        revision.update(n=>n+1);
      };
    },
    reset:()=>controls()?.scrollTo({y:0,animated:false}),
    reveal:(index:number)=>options.get(index)?.reveal({vertical:"nearest",animated:false}),
  };
}

export function SlashMenu(props:{
  rows: readonly SlashRow[];
  labels: ReturnType<typeof sessionCatalog>["commands"];
  vendor:string;
  available:number;
  selected:number;
  navigation:ReturnType<typeof suggestionNavigation>;
  highlight:(index:number)=>void;
  choose:(index:number)=>void;
  refusal:(name:string)=>string;
  fallback?:(name:string)=>string|undefined;
}) {
  const height=signal(288);
  return <Scroll testID="slash-command-menu" role="listbox" accessibilityLabel={props.labels.pickerAria}
    ref={props.navigation.list} style={{height:Math.min(288,props.available,height())}}
    class="rounded-md bg-popover border border-border shadow-md" contentClass="p-1">
    <View class="shrink-0" onLayout={e=>height.set(e.bounds.size.height+10)}>
      {props.rows.map((row,index)=>{
        const t=props.labels;
        const previous=props.rows[index-1];
        const prior=previous?.kind==="command"?previous.command:undefined;
        const c=row.kind==="command"?row.command:undefined;
        const name=row.kind==="command"?row.command.name:row.value;
        const heading=c?.plugin?c.plugin.id!==prior?.plugin?.id?c.plugin.name:"":
          c?.source==="vendor" && (prior?.source!=="vendor" || prior.plugin)?t.vendorSection.replace("{{vendor}}",()=>props.vendor):"";
        const refused=c?.refusal==="vendorLacksCapability"?t.refusal.vendorLacksCapability.replace("{{vendor}}",()=>props.vendor):
          c?.refusal?t.unavailable:c?.source==="kax"?props.refusal(name):"";
        const hint=row.kind==="argument"?row.label:c?.source==="vendor"?c.argumentHint:
          Object.hasOwn(t.hint,name)?t.hint[name as keyof typeof t.hint]:"";
        const description=(row.kind==="argument"?"":c?.source==="vendor"?c.description:
          Object.hasOwn(t.label,name)?t.label[name as keyof typeof t.label]:props.fallback?.(name));
        return <Button testID={"slash-cmd-"+name} role="option" focusable={false}
          ref={props.navigation.option(index)}
          // NSH blocks clicks on accessibility-disabled rows. Refused commands still complete.
          accessibilityState={{selected:props.selected===index}}
          accessibilityHint={refused||undefined}
          class={"w-full px-2 py-1.5 rounded-sm flex-col items-stretch "+(props.selected===index?"bg-accent":"hover:bg-accent")}
          onPress={()=>props.choose(index)} onMouseEnter={()=>props.highlight(index)}>
          {heading?<Text accessibilityElementsHidden class="border-t border-border pt-1 my-1 text-muted-foreground text-[11px] truncate">{heading}</Text>:null}
          <View class="flex-row flex-wrap items-baseline gap-x-2">
            <Text style={{fontFamily:monoFamily()}} class="max-w-full text-popover-foreground text-sm">{c?"/"+name:name}</Text>
            {hint?<Text class="max-w-full text-muted-foreground text-xs truncate">{hint}</Text>:null}
          </View>
          {description?<Text class="mt-0.5 text-xs text-muted-foreground truncate">{description}</Text>:null}
          {refused?<Text class="mt-0.5 text-xs text-warn">{refused}</Text>:null}
        </Button>;
      })}
    </View>
  </Scroll>;
}

import { signal, Text, View } from "nsh";
import { Button, TextView, Tooltip } from "nsh/base";
import type { KaxLogData, LogLine } from "../../../../packages/client/src/components/transcript/convert";
import { sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { fenceRenderer } from "./FenceCopy";

function sentence(session:ReturnType<typeof sessionCatalog>,line:LogLine) {
  const translate=(key:string,values?:Record<string,string>)=>{
    let label:unknown={session};
    for (const part of key.split(".")) {
      if (!label || typeof label!=="object" || !Object.hasOwn(label,part))return key;
      label=(label as Record<string,unknown>)[part];
    }
    return typeof label==="string"?label.replace(/{{(\w+)}}/g,(_,name)=>values?.[name]??""):key;
  };
  const resolved={...line.values};
  for (const [key,v] of Object.entries(line.keyValues??{}))
    resolved[key]=typeof v==="string"?translate(v):translate(v.key,v.values);
  return translate(line.key,resolved);
}

const expanded=new WeakMap<object,ReturnType<typeof signal<boolean>>>();
export function TranscriptLog(props:{store:KaxStore;log:KaxLogData;identity:object;id:string}) {
  const t=()=>sessionCatalog(props.store.settings().locale);
  const log=props.log;
  const heading=()=>log.lines.map(line=>sentence(t(),line)).join(" ") || log.phase || log.kind;
  const severity=()=>t().transcript.log.level[log.level];
  const important=log.level==="error" || log.level==="warn";
  const tone=log.level==="error"?"destructive":log.level==="warn"?"warn":"muted";
  const label=(includeSeverity=important)=>[includeSeverity?severity()+":":"",heading(),log.note].filter(Boolean).join(" ");
  if(log.body!==undefined && log.lines.some(line=>[
    "session.transcript.log.awaySummary","session.transcript.log.compactSummary","session.transcript.log.compacted",
  ].includes(line.key)))return <TextView selectable accessibilityLabel={heading()} markdown={log.body}
    renderCodeBlock={fenceRenderer(props.store,props.id)}
    renderImage={image=><Text class="text-muted-foreground text-xs">{image.alt || image.src}</Text>}/>;
  const header=<View class="flex-row items-start gap-1.5 flex-1">
    <Icon name={important?"warning":log.level==="debug"?"terminal":"info"} size={14} tone={tone}/>
    <Text class={"flex-1 text-xs "+(important?log.level==="warn"?"text-warn":"text-destructive":"text-muted-foreground")+
      (!important && log.body!==undefined && !log.note?" truncate":"")}>{label()}</Text>
  </View>;
  if(log.body===undefined)return <View class="flex-row px-1 py-0.5" accessibilityLabel={label(true)}
    tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{severity()}</Text></Tooltip>}>{header}</View>;
  const open=expanded.get(props.identity)??signal(false);
  expanded.set(props.identity,open);
  return <View class="gap-1">
    <Button testID={props.id} accessibilityLabel={label(true)} accessibilityState={{expanded:open()}}
      class="px-1 py-0.5 flex-row gap-1 rounded hover:bg-accent" onPress={()=>open.update(v=>!v)}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label(true)}</Text></Tooltip>}>
      {header}<Icon name={open()?"chevronDown":"chevronRight"} size={14} tone="muted"/>
    </Button>
    {open()?<View selectable class="bg-muted rounded p-2"><Text class="font-mono text-xs text-muted-foreground">{log.body}</Text></View>:null}
  </View>;
}

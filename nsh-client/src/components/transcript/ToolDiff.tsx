import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { buildRows } from "../../../../packages/client/src/diff/diffRows";
import type { DiffLine } from "../../../../packages/client/src/diff/lineDiff";
import { aggregateEdits, displayPath, type FileDiff, type ToolFileEdit } from "../../../../packages/client/src/diff/fileEdits";
import type { sessionCatalog } from "../../locale";
import { Icon } from "../../ui/icons";
import { monoFamily } from "../../fonts";
import { TOOLTIP_CLASS } from "../../ui/tokens";

type ReviewLabels = () => ReturnType<typeof sessionCatalog>["review"];
function unmodified(t: ReviewLabels, count: number) {
  return (count === 1 ? t().unmodified_one : t().unmodified_other).replace("{{count}}", String(count));
}

export function DiffCounts(props:{added:number;removed:number}) {
  return <View class="flex-row items-center gap-1">
    <Text class="text-[11px] text-ok">{"+"+props.added}</Text>
    <Text class="text-[11px] text-destructive">{"−"+props.removed}</Text>
  </View>;
}

function Line(props:{line:DiffLine; positioned:boolean; preview?:boolean}) {
  const line = props.line;
  const tint = line.kind==="add"?"bg-ok/10":line.kind==="del"?"bg-destructive/10":"";
  const wide = !props.preview;
  const sign = line.kind==="add"?"+":line.kind==="del"?"-":" ";
  return <View class={"flex-row gap-1 "+tint}>
    {props.positioned ? <View class={wide?"sticky left-0 z-10 bg-background shrink-0":"shrink-0"}>
      <View class={"grow flex-row gap-1 px-1 border-l-2 "+(line.kind==="add"?"border-ok bg-ok/20":line.kind==="del"?"border-destructive bg-destructive/20":"border-transparent")}>
        <Text style={{fontFamily:monoFamily()}} class="text-muted-foreground text-xs text-right w-9 leading-5">{String(line.oldNo ?? "")}</Text>
        <Text style={{fontFamily:monoFamily()}} class="text-muted-foreground text-xs text-right w-9 leading-5">{String(line.newNo ?? "")}</Text>
      </View>
    </View> : null}
    <Text style={{fontFamily:monoFamily()}} class="text-muted-foreground text-xs text-center w-4 leading-5 shrink-0">{sign}</Text>
    <Text class={wide?"shrink-0 pr-4 text-foreground text-xs leading-5":"flex-1 text-foreground text-xs leading-5"} style={{fontFamily:monoFamily()}}>{line.text || " "}</Text>
  </View>;
}

export function FilePreview(props:{file:FileDiff; labels:ReviewLabels}) {
  const file = props.file;
  return <View selectable class="max-w-[420px] gap-1">
    {buildRows(file.edits,2).rows.slice(0,12).map(row =>
      row.type === "line" ? <Line line={row.line} preview positioned={row.line.oldNo !== undefined || row.line.newNo !== undefined}/> :
        row.type === "break" ? <View class="border-t border-divider"/> :
        <Text class="text-xs text-muted-foreground">{unmodified(props.labels,row.type === "gap" ? row.count : row.lines.length)}</Text>)}
  </View>;
}

export function FileBlock(props:{edit:FileDiff; labels:ReviewLabels; cwd?:string; review?:boolean; locate?:(path:string,y:number)=>void}) {
  const edit = props.edit;
  const t = props.labels;
  const folded=signal(false);
  const batch = props.review ? 400 : 60;
  const limit = signal(batch);
  const revealed = signal(new Set<string>());
  const positioned = edit.edits.some(e => e.hunks.some(h => h.lines.some(l => l.oldNo !== undefined || l.newNo !== undefined)));
  const source = buildRows(edit.edits, props.review ? 3 : 2).rows;
  const rows = computed(() => source.flatMap<(typeof source)[number]>(row =>
    row.type === "fold" && revealed().has(row.id)
      ? row.lines.map(entry => ({type: "line" as const, ...entry})) : [row]));
  const remaining = () => rows().length-limit();
  const suffix = () => edit.rewritten ? t().rewritten : edit.change==="renamed" ?
    t().renamedFrom.replace("{{path}}",()=>displayPath(edit.oldPath ?? "", props.cwd)) : edit.change==="modified" ? "" : t()[edit.change];
  const heading=()=> <>
      {props.review?<Icon name={folded()?"chevronRight":"chevronDown"} size={14}/>:null}
      <View class="flex-1" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <View selectable><Text class="text-xs text-popover-foreground">{edit.path}</Text></View></Tooltip>}>
        <Text class="text-xs text-foreground truncate" style={{fontFamily: monoFamily()}}>{displayPath(edit.path, props.cwd)}</Text>
      </View>
      {suffix() ? <Text class="text-xs text-muted-foreground shrink truncate">{suffix()}</Text> : null}
      <DiffCounts added={edit.added} removed={edit.removed}/>
    </>;
  return <View class={props.review?"border-b border-divider bg-background":"rounded-md border border-divider bg-background overflow-hidden"}
    onLayout={e=>props.locate?.(edit.path,e.bounds.origin.y)}>
    {props.review ? <Button testID={"review-file-"+edit.path} accessibilityLabel={edit.path} expanded={!folded()}
      class="sticky top-0 z-20 bg-background group" onPress={()=>folded.update(value=>!value)}>
      <View class="flex-row items-center px-3 py-1.5 gap-1.5 group-hover:bg-accent">{heading()}</View>
    </Button> : <View class="flex-row items-center px-2 py-1 gap-1 border-b border-divider">{heading()}</View>}
    {folded() ? null : <>
    {edit.binary || !rows().length ? <Text class="text-xs text-muted-foreground px-2 py-1">{edit.binary?t().binary:t().noLines}</Text> :
      <Scroll horizontal focusable testID={"diff-"+edit.path} accessibilityLabel={edit.path} class="w-full">
        <View class="min-w-full">
          {rows().slice(0,limit()).map(row => {
            if (row.type === "break") return <View class="h-2 border-t border-divider"/>;
            if (row.type === "gap") return <View class="bg-muted"><Text class="sticky left-0 self-start text-xs text-muted-foreground px-2">{unmodified(t,row.count)}</Text></View>;
            if (row.type === "line") return <Line line={row.line} positioned={positioned}/>;
            return <Button testID={"diff-fold-"+row.id} class="py-1 bg-muted hover:bg-accent" onPress={()=>revealed.update(prev=>new Set([...prev,row.id]))}>
              <Text class="sticky left-0 self-start px-2 text-xs text-muted-foreground">{unmodified(t,row.lines.length)}</Text>
            </Button>;
          })}
        </View>
      </Scroll>}
    {remaining()>0 ? <Button class="px-2 py-1 bg-muted hover:bg-accent" onPress={()=>limit.update(n=>n+batch)}>
      <Text class="text-xs text-muted-foreground">{(remaining()===1?t().showMore_one:t().showMore_other).replace("{{count}}",String(remaining()))}</Text>
    </Button> : null}
    </>}
  </View>;
}

export function ToolDiff(props:{edits:readonly ToolFileEdit[]; labels:ReviewLabels; cwd?:string; review?:boolean; locate?:(path:string,y:number)=>void}) {
  const t = props.labels;
  const unapplied = props.edits.find(e=>e.status!=="applied");
  const files = aggregateEdits(props.edits);
  if (!files.length) return <Text class={props.review?"p-4 text-sm text-muted-foreground":"text-sm text-muted-foreground"}>{t().empty}</Text>;
  return <View class="gap-2">
    {unapplied ? <Text class={props.review?"px-3 py-1 text-xs text-warn":"text-xs text-warn"}>{unapplied.status==="failed"?t().toolFailed:t().toolPending}</Text> : null}
    {files.map(edit=><FileBlock locate={props.locate} labels={t} edit={edit} cwd={props.cwd} review={props.review}/>)}
  </View>;
}

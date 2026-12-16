import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, TextView, Tooltip } from "nsh/base";
import { languageOfPath } from "../../../../packages/client/src/diff/language";
import { buildRows } from "../../../../packages/client/src/diff/diffRows";
import type { DiffLine } from "../../../../packages/client/src/diff/lineDiff";
import { aggregateEdits, displayPath, splitDisplayPath, type FileDiff, type ToolFileEdit } from "../../../../packages/client/src/diff/fileEdits";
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

function Line(props:{line:DiffLine; labels:ReviewLabels; language?:string; positioned:boolean; preview?:boolean}) {
  const line = props.line;
  const tint = line.kind==="add"?"bg-ok/15":line.kind==="del"?"bg-destructive/15":"";
  const bar = line.kind==="add"?"border-ok":line.kind==="del"?"border-destructive":"border-transparent";
  const numbers = "text-xs text-right w-10 pr-2 leading-5 "+(line.kind==="add"?"text-ok":line.kind==="del"?"text-destructive":"text-muted-foreground");
  const wide = !props.preview;
  const gutter = wide?"sticky left-0 z-10 bg-background shrink-0":"bg-popover shrink-0";
  const sign = line.kind==="add"?"+":line.kind==="del"?"-":" ";
  const label=()=>line.kind==="context"?undefined:(line.kind==="add"?props.labels().addedLine:props.labels().removedLine)+" "+line.text;
  // A non-shrinking row in the horizontal scroller gives the code its full width.
  // Use wrap to avoid nesting an independent native scroll view in every row.
  return <View class={"flex-row "+tint}>
    {props.positioned ? <View class={gutter}>
      <View class={"grow flex-row border-l-2 "+bar+(line.kind==="add"?" bg-ok/20":line.kind==="del"?" bg-destructive/20":"")}>
        <Text style={{fontFamily:monoFamily()}} class={numbers}>{String(line.oldNo ?? "")}</Text>
        <Text style={{fontFamily:monoFamily()}} class={numbers}>{String(line.newNo ?? "")}</Text>
      </View>
    </View> : <View class={gutter+" border-l-2 "+bar}/>}
    <Text accessibilityElementsHidden style={{fontFamily:monoFamily()}} class="text-muted-foreground text-xs text-center w-4 leading-5 shrink-0">{sign}</Text>
    {props.language && line.text ? <TextView accessibilityLabel={label()} class={wide?"shrink-0 pr-4":"flex-1 min-w-0"}
      codeBlockLanguageLabel={false} classes={{codeBlock:"bg-transparent border-0 rounded-none",codeBlockCode:"p-0 text-xs text-foreground leading-5"}}
      styles={{codeBlockCode:{fontFamily:monoFamily()}}}
      document={{blocks:[{type:"codeBlock",language:props.language,code:line.text,wrap:true}]}}/> :
    <Text accessibilityLabel={label()} class={wide?"shrink-0 pr-4 text-foreground text-xs leading-5":"flex-1 text-foreground text-xs leading-5"} style={{fontFamily:monoFamily()}}>{line.text || " "}</Text>}
  </View>;
}

function hasLineNumbers(file:FileDiff) {
  return file.edits.some(e => e.hunks.some(h => h.lines.some(l => l.oldNo !== undefined || l.newNo !== undefined)));
}

export function FilePreview(props:{file:FileDiff; labels:ReviewLabels}) {
  const file = props.file;
  const language = languageOfPath(file.path);
  const positioned = hasLineNumbers(file);
  return <View selectable class="max-w-[420px]">
    {buildRows(file.edits,2).rows.slice(0,12).map(row =>
      row.type === "line" ? <Line language={language} labels={props.labels} line={row.line} preview positioned={positioned}/> :
        row.type === "break" ? <View class="border-t border-divider"/> :
        <Text class="text-xs text-muted-foreground">{unmodified(props.labels,row.type === "gap" ? row.count : row.lines.length)}</Text>)}
  </View>;
}

export function FileBlock(props:{edit:FileDiff; labels:ReviewLabels; cwd?:string; review?:boolean; locate?:(path:string,y:number)=>void}) {
  const edit = props.edit;
  const language = languageOfPath(edit.path);
  const t = props.labels;
  const folded=signal(false);
  const batch = props.review ? 400 : 60;
  const limit = signal(batch);
  const revealed = signal(new Set<string>());
  const positioned = hasLineNumbers(edit);
  const source = buildRows(edit.edits, props.review ? 3 : 2).rows;
  const rows = computed(() => source.flatMap<(typeof source)[number]>(row =>
    row.type === "fold" && revealed().has(row.id)
      ? row.lines.map(entry => ({type: "line" as const, ...entry})) : [row]));
  const remaining = () => rows().length-limit();
  const pathParts=computed(()=>splitDisplayPath(displayPath(edit.path,props.cwd)));
  const tone=edit.change==="added"?"text-ok":edit.change==="deleted"?"text-destructive":"text-warn";
  const suffix = () => edit.change==="renamed" ?
    t().renamedFrom.replace("{{path}}",()=>displayPath(edit.oldPath ?? "", props.cwd)) : edit.change==="modified" ? "" : t()[edit.change];
  const heading=()=> <>
      {props.review?<Icon name={folded()?"chevronRight":"chevronDown"} size={14}/>:null}
      <View class="min-w-0 shrink" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <View selectable><Text class="text-xs text-popover-foreground">{edit.path}</Text></View></Tooltip>}>
        <Text class="text-xs text-muted-foreground truncate" style={{fontFamily:monoFamily()}}>{pathParts().dir}<Text class="font-medium text-foreground">{pathParts().name}</Text></Text>
      </View>
      {suffix() ? <View class="min-w-0 max-w-40 shrink" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <View selectable><Text class="text-xs text-popover-foreground">{suffix()}</Text></View></Tooltip>}>
        <Text class={"text-xs truncate "+tone}>{suffix()}</Text>
      </View> : null}
      {edit.rewritten ? <Text class="min-w-0 max-w-40 shrink truncate text-xs text-warn">{t().rewritten}</Text> : null}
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
            if (row.type === "line") return <Line language={language} labels={props.labels} line={row.line} positioned={positioned}/>;
            return <Button expanded={false} testID={"diff-fold-"+row.id} class="py-1 bg-muted hover:bg-accent" onPress={()=>revealed.update(prev=>new Set([...prev,row.id]))}>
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

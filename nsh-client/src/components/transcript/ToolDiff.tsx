import { computed, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { buildRows } from "../../../../packages/client/src/diff/diffRows";
import type { DiffLine } from "../../../../packages/client/src/diff/lineDiff";
import { displayPath, type ToolFileEdit } from "../../../../packages/client/src/diff/fileEdits";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { FONT_MONO } from "../../fonts";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const t = session.review;
function unmodified(count: number) {
  return (count === 1 ? t.unmodified_one : t.unmodified_other).replace("{{count}}", String(count));
}

export function DiffCounts(props:{added:number;removed:number}) {
  return <View class="flex-row items-center gap-1">
    <Text class="text-[11px] text-ok">{"+"+props.added}</Text>
    <Text class="text-[11px] text-destructive">{"−"+props.removed}</Text>
  </View>;
}

function Line(props:{line:DiffLine; positioned:boolean}) {
  const line = props.line;
  const tint = line.kind==="add"?"bg-ok/10":line.kind==="del"?"bg-destructive/10":"";
  const sign = line.kind==="add"?"+":line.kind==="del"?"-":" ";
  return <View class={"flex-row gap-1 px-1 "+tint}>
    {props.positioned ? <View class="flex-row gap-1">
      <Text style={{fontFamily:FONT_MONO}} class="text-muted-foreground text-xs text-right w-9">{String(line.oldNo ?? "")}</Text>
      <Text style={{fontFamily:FONT_MONO}} class="text-muted-foreground text-xs text-right w-9">{String(line.newNo ?? "")}</Text>
    </View> : null}
    <Text style={{fontFamily:FONT_MONO}} class="text-muted-foreground text-xs">{sign}</Text>
    <Text class="flex-1 text-foreground text-xs leading-4" style={{fontFamily:FONT_MONO}}>{line.text || " "}</Text>
  </View>;
}

function FileDiff(props:{edit:ToolFileEdit; cwd?:string; review?:boolean}) {
  const edit = props.edit;
  const batch = props.review ? 400 : 60;
  const limit = signal(batch);
  const revealed = signal(new Set<string>());
  const positioned = edit.hunks.some(h => h.lines.some(l => l.oldNo !== undefined || l.newNo !== undefined));
  const source = buildRows([edit], props.review ? 3 : 2).rows;
  const rows = computed(() => source.flatMap<(typeof source)[number]>(row =>
    row.type === "fold" && revealed().has(row.id)
      ? row.lines.map(entry => ({type: "line" as const, ...entry})) : [row]));
  const remaining = () => rows().length-limit();
  const suffix = edit.rewritten ? t.rewritten : edit.change==="renamed" ?
    t.renamedFrom.replace("{{path}}",displayPath(edit.oldPath ?? "", props.cwd)) : edit.change==="modified" ? "" : t[edit.change];
  return <View class="rounded-md border border-divider bg-background overflow-hidden">
    <View class="flex-row items-center px-2 py-1 gap-1 border-b border-divider">
      <View class="flex-1" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <View selectable><Text class="text-xs text-popover-foreground">{edit.path}</Text></View></Tooltip>}>
        <Text class="text-xs text-foreground truncate" style={{fontFamily: FONT_MONO}}>{displayPath(edit.path, props.cwd)}</Text>
      </View>
      {suffix ? <Text class="text-xs text-muted-foreground shrink truncate">{suffix}</Text> : null}
      <DiffCounts added={edit.stats.added} removed={edit.stats.removed}/>
    </View>
    {edit.binary || !rows().length ? <Text class="text-xs text-muted-foreground px-2 py-1">{edit.binary?t.binary:t.noLines}</Text> :
      rows().slice(0,limit()).map(row => {
        if (row.type === "break") return <View class="h-2 border-t border-divider"/>;
        if (row.type === "gap") return <Text class="text-xs text-muted-foreground px-2 bg-muted">{unmodified(row.count)}</Text>;
        if (row.type === "line") return <Line line={row.line} positioned={positioned}/>;
        return <Button testID={"diff-fold-"+row.id} class="px-2 py-1 bg-muted hover:bg-accent" onPress={()=>revealed.update(prev=>new Set([...prev,row.id]))}>
          <Text class="text-xs text-muted-foreground">{unmodified(row.lines.length)}</Text>
        </Button>;
      })}
    {remaining()>0 ? <Button class="px-2 py-1 bg-muted hover:bg-accent" onPress={()=>limit.update(n=>n+batch)}>
      <Text class="text-xs text-muted-foreground">{(remaining()===1?t.showMore_one:t.showMore_other).replace("{{count}}",String(remaining()))}</Text>
    </Button> : null}
  </View>;
}

export function ToolDiff(props:{edits:readonly ToolFileEdit[]; cwd?:string; review?:boolean}) {
  const unapplied = props.edits.find(e=>e.status!=="applied");
  return <View class="gap-2">
    {unapplied ? <Text class="text-xs text-warn">{unapplied.status==="failed"?t.toolFailed:t.toolPending}</Text> : null}
    {props.edits.map(edit=><FileDiff edit={edit} cwd={props.cwd} review={props.review}/>)}
  </View>;
}

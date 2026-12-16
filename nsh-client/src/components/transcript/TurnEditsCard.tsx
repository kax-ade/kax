import { signal, Text, View } from "nsh";
import { Button, HoverCard } from "nsh/base";
import { scopeTurnFiles, type ScopedFile } from "../../../../packages/client/src/diff/editScope";
import { splitDisplayPath, totals, type TurnEdits } from "../../../../packages/client/src/diff/fileEdits";
import { sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import type { TranscriptEntry } from "../../types";
import { monoFamily } from "../../fonts";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { DiffCounts, FilePreview } from "./ToolDiff";

const choices = new WeakMap<TranscriptEntry, ReturnType<typeof disclosure>>();
function disclosure() {
  return { more: signal(false), outside: signal(false) };
}
function order(files: ScopedFile[]) {
  return [...files].sort((a,b) => a.display.localeCompare(b.display, "en", {sensitivity:"base"}));
}
function plural(n: number, one: string, other: string) {
  return (n === 1 ? one : other).replace("{{count}}", String(n));
}

export function TurnEditsCard(props: {store: KaxStore; turn: TurnEdits; anchor: TranscriptEntry}) {
  const {store, turn, anchor} = props;
  const choice = choices.get(anchor) ?? disclosure();
  choices.set(anchor, choice);
  return <View>{(() => {
    const t = sessionCatalog(store.settings().locale).review;
    const chat = store.activeSession();
    const local = chat?.origin === "local";
    const projects = (local ? store.localProjects() : store.projects()).flatMap(p =>
      p.machineId && p.machineId === chat?.machineId && p.path && p.projectId && p.vcs
        ? [{name:p.name, machineId:p.machineId, projectId:p.projectId, path:p.path, vcs:p.vcs, health:"ok" as const}] : []);
    const scope = scopeTurnFiles(turn.files, {
      cwd: chat?.cwd, projectId: chat?.projectId, projects,
      worktrees: new Map(local ? Object.entries(store.worktrees.rows()) : []),
    });
    const grouped = scope.checkouts.length > 1;
    const files = grouped ? scope.checkouts.flatMap(c => order(scope.workspace.filter(e => e.checkout === c))) :
      order(scope.workspace.length ? scope.workspace : scope.outside);
    const outside = scope.workspace.length ? order(scope.outside) : [];
    const counts = totals(files.map(e => e.file));
    const open = (path?: string) => store.openReview({kind:"turn",key:turn.key},path);
    const row = (entry: ScopedFile) => {
      const {file} = entry;
      const {dir,name} = splitDisplayPath(entry.display);
      const color = file.change === "added" ? "text-ok" : file.change === "deleted" ? "text-destructive" : "text-warn";
      return <HoverCard placement="top" openDelay={180} closeDelay={130} popupClass={TOOLTIP_CLASS}
        trigger={<Button testID={"turn-file-"+turn.key+"-"+file.path} accessibilityLabel={file.path}
        onPress={() => open(file.path)} class="flex-row items-center gap-2 px-3 py-1 hover:bg-accent">
        <Text class="flex-1 text-xs truncate text-muted-foreground" style={{fontFamily:monoFamily()}}>{dir}<Text class={color}>{name}</Text></Text>
        {entry.temp ? <Text class="text-xs text-muted-foreground">{t.card.temp}</Text> : null}
        {file.change === "added" || file.change === "deleted" ? <Text class={"text-xs "+color}>{t[file.change]}</Text> : null}
        {file.binary ? <Text class="text-xs text-muted-foreground">{t.card.binary}</Text> :
          <DiffCounts added={file.added} removed={file.removed}/>}
      </Button>}><FilePreview file={file} labels={()=>t}/></HoverCard>;
    };
    return <View class="rounded-md border border-border bg-card overflow-hidden">
      <View class="flex-row items-center gap-3 px-3 py-2 border-b border-divider">
        <Icon name="fileEdit" size={16}/>
        <View class="flex-1">
          <Text class="text-sm text-foreground font-medium">{plural(files.length,t.card.title_one,t.card.title_other)}</Text>
          <DiffCounts added={counts.added} removed={counts.removed}/>
        </View>
        <Button testID={"turn-review-"+turn.key} onPress={() => open()} class="rounded border border-border px-2 py-1 hover:bg-accent">
          <Text class="text-xs text-foreground">{t.card.review}</Text>
        </Button>
      </View>
      {files.slice(0,choice.more() ? files.length : 3).map((entry,i) => <View>
        {grouped && entry.checkout !== files[i-1]?.checkout ?
          <Text class="text-xs px-3 text-muted-foreground">{entry.checkout?.name}</Text> : null}
        {row(entry)}
      </View>)}
      {files.length > 3 ? <Button testID={"turn-more-"+turn.key} onPress={() => choice.more.update(v=>!v)}
        class="flex-row items-center gap-1 border-t border-divider px-3 py-1.5 hover:bg-accent">
        <Text class="text-xs text-muted-foreground">{choice.more() ? t.card.collapse : plural(files.length-3,t.card.expand_one,t.card.expand_other)}</Text>
        <Icon name={choice.more() ? "chevronUp" : "chevronDown"} size={14}/>
      </Button> : null}
      {outside.length ? <Button testID={"turn-outside-"+turn.key} onPress={() => choice.outside.update(v=>!v)}
        class="flex-row items-center gap-1 border-t border-divider px-3 py-1.5 hover:bg-accent">
        <Icon name={choice.outside() ? "chevronDown" : "chevronRight"} size={14}/>
        <Text class="text-xs text-muted-foreground">{plural(outside.length,t.card.outside_one,t.card.outside_other)}</Text>
      </Button> : null}
      {choice.outside() ? outside.map(row) : null}
    </View>;
  })()}</View>;
}

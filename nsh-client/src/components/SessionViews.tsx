import { List, Text, View } from "nsh";
import { Button } from "nsh/base";
import { misc } from "../../../packages/client/src/i18n/catalogs/en/misc";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { FileEntryStatus } from "../../../packages/protocol/src/vcs";
import type { KaxStore } from "../store";

type Pane = { view: KaxStore["sessionView"] };

export function SessionViewSwitch(props: Pane) {
  const view = props.view;
  const labels = session.sessionViewSwitch;
  return <View>{view.canDiff() || view.kind()==="diff" ?
    <View class="flex-row gap-1 px-3 py-1" accessibilityLabel={labels.groupAria}>
      {(["chat","diff"] as const).map(kind=>
        <Button testID={"view-"+kind} accessibilityState={{selected:view.kind()===kind}}
          class={view.kind()===kind?"px-2 py-1 rounded bg-accent":"px-2 py-1 rounded hover:bg-accent"}
          onPress={()=>view.open(kind)}>
          <Text class={view.kind()===kind?"text-xs font-medium text-accent-foreground":"text-xs text-muted-foreground"}>
            {labels[kind]}
          </Text>
        </Button>)}
    </View> : null}</View>;
}

const badge:Record<FileEntryStatus,[string,string]>={
  modified:["M","text-warn"],added:["A","text-ok"],untracked:["U","text-muted-foreground"],
  deleted:["D","text-destructive"],renamed:["R","text-ok"],conflicted:["!","text-destructive"],
  ignored:["I","text-muted-foreground"],clean:[" ","text-foreground"],
};

export function DiffSummary(props: Pane) {
  const view = props.view;
  const labels = misc.diffSummary;
  const p = session.sessionPanel;
  return <View class="flex-1">
    {!view.canDiff() ?
      <View class="flex-1 items-center justify-center gap-2 px-6" accessibilityLabel={p.diffUnavailableAria}>
        <Text class="text-sm text-foreground">{p.diffUnavailableTitle}</Text>
        <Text class="text-xs text-muted-foreground">{p.diffUnavailableBody}</Text>
      </View> :
      !view.files()?.length ?
        <Text class="text-xs p-3 text-muted-foreground" accessibilityLabel={view.files()?labels.clean:labels.unknownAria}>
          {view.files()?labels.clean:labels.unknown}
        </Text> :
        <List class="flex-1" contentClass="p-2" each={view.files() ?? []} keyExtractor={file=>file.path}>
          {file=><View class="flex-row items-center gap-2 px-1 py-1">
            <Text class={"w-4 text-xs font-mono "+badge[file().status][1]}
              accessibilityLabel={labels.entryAria.replace("{{status}}",file().status).replace("{{path}}",()=>file().path)}>
              {badge[file().status][0]}
            </Text>
            <Text class="flex-1 text-xs font-mono text-foreground">{file().path}</Text>
          </View>}
        </List>}
  </View>;
}

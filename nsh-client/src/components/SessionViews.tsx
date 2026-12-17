import { terminalFocus } from "../keybindings";
import { cleanup, List, signal, Text, View } from "nsh";
import { Button, Terminal } from "nsh/base";
import { providerLabel } from "../ui/ProviderIcon";
import { misc } from "../../../packages/client/src/i18n/catalogs/en/misc";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { FileEntryStatus } from "../../../packages/protocol/src/vcs";
import type { KaxStore } from "../store";

type Pane = { view: KaxStore["sessionView"] };

export function SessionViewSwitch(props: Pane) {
  const view = props.view;
  const labels = session.sessionViewSwitch;
  return <View>{view.canDiff() || view.canTerminal() || view.kind()!=="chat" ?
    <View class="flex-row gap-1 px-3 py-1" accessibilityLabel={labels.groupAria}>
      {(["chat","terminal","diff"] as const).filter(kind=>kind==="chat" || kind===view.kind() ||
        (kind==="diff"?view.canDiff():view.canTerminal())).map(kind=>
        <Button testID={"view-"+kind} accessibilityState={{selected:view.kind()===kind}}
          class={view.kind()===kind?"px-2 py-1 rounded bg-accent":"px-2 py-1 rounded hover:bg-accent"}
          onPress={()=>view.open(kind)}>
          <Text class={view.kind()===kind?"text-xs font-medium text-accent-foreground":"text-xs text-muted-foreground"}>
            {labels[kind]}
          </Text>
        </Button>)}
    </View> : null}</View>;
}

export function AgentTerminal(props:{store:KaxStore}) {
  const store=props.store;
  const terminal=store.sessionView.terminal;
  const available=signal(0);
  const line=()=>Math.ceil((store.settings().editorFontSize+5)/4)*4;
  const p=session.sessionPanel;
  let close:(()=>void)|undefined;
  cleanup(()=>close?.());
  return <View class="flex-1">
    {store.activeSession()?.mode==="pty"?
      <Text class="px-3 py-1 text-xs text-muted-foreground" accessibilityLabel={p.terminalModeAria}>
        {p.terminalModeNote.replace("{{vendor}}",providerLabel(store.activeSession()?.vendor ?? ""))}
      </Text>:null}
    {terminal.error()?<Text class="px-3 py-1 text-xs text-destructive">{terminal.error()}</Text>:null}
    {terminal.truncated()?<Text class="px-3 py-1 text-xs text-warn">Earlier output was truncated.</Text>:null}
    <View {...terminalFocus(store)} class="flex-1 mx-2 my-2 bg-background" onLayout={e=>available.set(e.bounds.size.height)}>
      <Terminal testID="agent-terminal" class="bg-background" accessibilityLabel="Agent terminal"
        style={{height:Math.floor(available()/line())*line()}}
        ref={node=>{close?.();close=terminal.mount(node);}}
        fontSize={store.settings().editorFontSize} lineHeight={line()}
        scrollback={2000} onData={e=>terminal.input(e.data)} onResize={e=>terminal.resize(e.cols,e.rows)}/>
      {!terminal.error() && !terminal.ready()?<Text class="absolute top-0 left-0 text-xs text-muted-foreground">
        {terminal.pending() || store.activeSession()?.mode==="pty"?"Waiting for the terminal…":
          "This session has no active terminal. Return to Chat to continue."}
      </Text>:null}
    </View>
  </View>;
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

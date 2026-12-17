import { terminalFocus } from "../keybindings";
import { cleanup, computed, effect, List, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import {
  Button,
  DiffView,
  Menu,
  MenuItem,
  MenuSeparator,
  Submenu,
  Tooltip,
  Editor,
  Terminal,
  TextView,
  type EditorRef,
  type TerminalRef,
} from "nsh/base";
import { fileTabDescription, fileTabTitle, VERBOSITY } from "../../../packages/client/src/workbench/tabDescription";
import { CommandCode } from "./transcript/ToolRun";
import { sessionCatalog } from "../locale";
import { monoFamily } from "../fonts";
import type { KaxStore } from "../store";
import { SubagentHeader, SubagentComposer } from "./SubagentHeader";
import { emptyTranscriptState } from "../transcript";
import type { TranscriptEntry } from "../types";
import { Icon } from "../ui/icons";
import { ICON_BTN_24, MENU_ITEM_CLASS, MENU_POPUP_CLASS, MENU_SEP_CLASS } from "../ui/tokens";
import { DragSpacer, WindowControls } from "./chrome/WindowControls";
import { reviewGit } from "./ReviewGit";
import { summaryCatalog } from "./summary/panel";
import { aggregateEdits, totals } from "../../../packages/client/src/diff/fileEdits";
import { DiffCounts, FileBlock, ToolDiff } from "./transcript/ToolDiff";
import { ImagePane } from "./transcript/ToolImages";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { misc } from "../../../packages/client/src/i18n/catalogs/en/misc";
import { search } from "../../../packages/client/src/i18n/catalogs/en/search";
import { joinSubagents } from "../../../packages/client/src/components/transcript/board";
import { providerLabel } from "../ui/ProviderIcon";
import { chatTitle } from "../sessionView";
import { RemoteFolderPicker, type RemoteTarget } from "./pages/RemoteFolderPicker";
import { SessionFiles } from "./SessionFiles";
import { StudioPane } from "./StudioPane";
import { SyncPane } from "./SyncPane";
import { outputLines } from "../../../packages/client/src/components/transcript/tool-line";
import {
  isTabDirty,
  isMarkdown,
  type DiffReferenceTab,
  type FileReferenceTab,
  type ReviewReferenceTab,
  type SubagentReferenceTab,
  type TerminalReferenceTab,
} from "../workspace";

import { McpPanel } from "./McpPanel";
import { ShellPanel } from "./ShellPanel";
import { MarkdownDocument, MarkdownModes } from "./MarkdownDocument";

function CommandPreview(props: {store:KaxStore; details: Extract<ReviewReferenceTab["scope"], {kind:"command"}>["details"]}) {
  const d = props.details;
  const t = () => sessionCatalog(props.store.settings().locale).tool;
  const output = (label:()=>string, text:string) => <View class="gap-1.5 pt-3 border-t border-divider">
    <Text class="text-[11px] text-muted-foreground font-medium">{label()}</Text>
    {text ? <Scroll horizontal focusable accessibilityLabel={label()} class="w-full">
      <Text class="text-xs text-foreground" style={{fontFamily: monoFamily()}}>{outputLines(text).join("\n")}</Text>
    </Scroll> : <Text class="text-xs text-muted-foreground italic">{d.sharedOutput && !d.combinedOutput ? t().sharedOutput : t().noOutput}</Text>}
  </View>;
  return <View class="flex-1 bg-background">
    <Text class="px-3 py-1.5 border-b border-divider text-xs text-foreground font-medium">{t().shell}</Text>
    <Scroll class="flex-1" contentClass="p-3">
      <View selectable class="gap-3">
        <View class="gap-1.5">
          <Text class="text-[11px] text-muted-foreground font-medium">{t().agentInput}</Text>
          <CommandCode id="preview" command={d.command} language={d.language}/>
        </View>
        {output(()=>t().cliOutput,d.output)}
        {d.combinedOutput || d.batchFailed ? <View class="gap-1">
          {output(()=>t().combinedOutput,d.combinedOutput ?? "")}
          {d.batchFailed ? <Text class="text-xs text-destructive">{t().failed}</Text> : null}
        </View> : null}
        {d.failed || d.exitCode !== undefined ?
          <Text class={"border-t border-divider pt-2 text-[11px] "+(d.failed?"text-destructive":"text-muted-foreground")}>
            {d.exitCode === undefined ? t().failed : t().exitCode.replace("{{code}}",String(d.exitCode))}
          </Text> : null}
      </View>
    </Scroll>
  </View>;
}

function ReviewTabView(props: { store: KaxStore; tab: ReviewReferenceTab }) {
  const store = props.store;
  const tab = props.tab;
  const scope = tab.scope;
  if (scope.kind === "command") {
    const visible = signal(false);
    effect(() => visible.set(store.reviewIsCurrent(tab)));
    return <View class="flex-1">{visible() ? <CommandPreview store={store} details={scope.details}/> : null}</View>;
  }
  const t = () => sessionCatalog(store.settings().locale).review;
  const cwd = store.activeSession()?.cwd;
  type Edits = NonNullable<ReturnType<KaxStore["reviewEdits"]>>;
  const turns = signal<Edits["turns"]>([]);
  const current = signal<Edits["turns"][number]["edits"] | undefined>(undefined);
  const turnName = (n: number) => t().turn.replace("{{number}}",String(n));
  const label = signal("");
  let list:ScrollRef|undefined;
  let pending=tab.focus;
  function locate(path:string,y:number){
    if (list && path===pending) {
      pending=undefined;
      list.scrollTo({y});
    }
  }
  const git=reviewGit(store,tab,t);
  const status=()=>summaryCatalog(store.settings().locale).git;
  const files=computed(()=>git.target ? git.files() : aggregateEdits(current()??[]));
  const counts=computed(()=>totals(files()));
  effect(() => {
    const data = store.reviewEdits(tab);
    turns.set(data?.turns ?? []);
    if (scope.kind==="diff") {label.set(git.label());return;}
    if (!data) {
      current.set(undefined);
      label.set(scope.kind==="tool"?t().toolCall:scope.kind==="last"?t().lastTurn:t().wholeSession);
      return;
    }
    if (scope.kind === "tool") {
      label.set(t().toolCall);
      current.set(data.byToolCall.get(scope.callId) ?? []);
      return;
    }
    const last=data.turns.at(-1);
    const turn = scope.kind === "turn" ? data.turns.find(turn => turn.key === scope.key) ?? last :
      scope.kind==="last" ? last : undefined;
    label.set(scope.kind==="last" || (turn && turn===last) ? t().lastTurn : turn ? turnName(turn.number) : t().wholeSession);
    // Keep disclosure and scroll while unrelated activity comes in.
    const next = turn?.edits ?? data.turns.flatMap(turn => turn.edits);
    current.update(prev => prev && prev.length === next.length && prev.every((e,i)=>e===next[i]) ? prev : next);
  });
  return <View class="flex-1 bg-background">
    <View class="px-3 py-2 border-b border-divider flex-row flex-wrap items-center gap-2">
      <View class="flex-row items-center rounded-full border border-divider p-0.5 pr-2 gap-1">
      <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS+" w-64"} onOpenChange={e=>{if(e.open)git.activate();}}
        trigger={<Button testID="review-scope" accessibilityLabel={t().scopeAria}
          class="flex-row items-center gap-2 px-2 py-1 rounded-full bg-accent/60 hover:bg-accent">
          <Text class="text-xs text-foreground">{label()}</Text><Icon name="chevronDown" size={14}/>
        </Button>}>
        <MenuItem testID="review-last" class={MENU_ITEM_CLASS} onSelect={()=>store.openReview({kind:"last"})}>
          <Text class="text-xs flex-1 text-popover-foreground">{t().lastTurn}</Text>
          {label()===t().lastTurn ? <Icon name="check" size={14}/> : null}
        </MenuItem>
        <Submenu trigger={<View testID="review-turns" class={MENU_ITEM_CLASS}>
          <Text class="text-xs flex-1 text-popover-foreground">{t().turns}</Text>
          <Icon name="chevronRight" size={14}/>
        </View>}>
          {turns().slice().reverse().map(turn =>
            <MenuItem testID={"review-turn-"+turn.key} class={MENU_ITEM_CLASS}
              onSelect={()=>store.openReview({kind:"turn",key:turn.key})}>
              <Text class="text-xs text-popover-foreground font-medium">{turnName(turn.number)}</Text>
              <Text class="text-xs text-muted-foreground flex-1 truncate">{turn.prompt}</Text>
              <DiffCounts added={turn.added} removed={turn.removed}/>
              {scope.kind==="turn" && scope.key===turn.key && label()!==t().lastTurn ? <Icon name="check" size={14}/> : null}
            </MenuItem>)}
          {turns().length ? <MenuSeparator class={MENU_SEP_CLASS}/> : null}
          <MenuItem testID="review-session" class={MENU_ITEM_CLASS} onSelect={()=>store.openReview({kind:"session"})}>
            <Text class="text-xs flex-1 text-popover-foreground">{t().wholeSession}</Text>
            {scope.kind==="session" ? <Icon name="check" size={14}/> : null}
          </MenuItem>
        </Submenu>
        {git.menu()}
      </Menu>
      <DiffCounts added={counts().added} removed={counts().removed}/>
      </View>
      {git.branches()}
      <Text class="ml-auto text-xs text-muted-foreground">{(files().length===1?t().fileCount_one:t().fileCount_other).replace("{{count}}",String(files().length))}</Text>
    </View>
    {git.result()?.truncated?<Text class="text-xs text-warn px-3 py-1">{t().partialDiff}</Text>:null}
    <Scroll testID="review-files" ref={node=>{list=node;}} class="flex-1">
      <View selectable class="gap-2">
        {(() => {
          if (git.target) {
            if (!git.owner()) return <Text class="p-4 text-sm text-muted-foreground">{t().noGitChanges}</Text>;
            if (git.error()) return <Text class="p-4 text-xs text-destructive">{status().failed.replace("{{reason}}",()=>git.error())}</Text>;
            if (!git.result()) return <Text class="p-4 text-xs text-muted-foreground">{status().loading}</Text>;
            if (!files().length) return <Text class="p-4 text-xs text-muted-foreground">{t().noGitChanges}</Text>;
            return files().map(file=><FileBlock labels={t} edit={file} cwd={cwd} review/>);
          }
          const edits = current();
          if (!edits) return null;
          if (!edits.length) return <Text class="p-4 text-sm text-muted-foreground">{t().empty}</Text>;
          return <ToolDiff labels={t} edits={edits} cwd={cwd} review locate={locate}/>;
        })()}
      </View>
    </Scroll>
  </View>;
}

function FileTabView(props: { store: KaxStore; tab: () => FileReferenceTab }) {
  const { store, tab } = props;
  const dirty = () => isTabDirty(tab());
  const saving = () => store.savingFileId() === tab().id;
  let editorRef: EditorRef | undefined;

  effect(() => {
    const line = tab().targetLine;
    const loaded = !tab().loading && !tab().error;
    if (loaded && editorRef && typeof line === "number" && line > 0) {
      editorRef.goToLine(line - 1);
    }
  });

  return (
    <View class="flex-1 flex-col bg-background">
      <View class="px-3 py-1.5 border-b border-border bg-card/60 flex-row items-center justify-between gap-2">
        <Text class="text-muted-foreground text-xs truncate flex-1">
          {tab().targetLine ? `${tab().path}:${tab().targetLine}` : tab().path}
        </Text>
        <View class="flex-row items-center gap-1.5">
          {isMarkdown(tab())?<MarkdownModes store={store} tab={tab()}/>:null}
          {tab().origin === "relay" ? (
            <View class="px-1.5 py-0.5 rounded bg-accent">
              <Text class="text-primary-ink text-[11px] font-medium">E2E Remote</Text>
            </View>
          ) : null}
          {!isMarkdown(tab())?<View class="px-1.5 py-0.5 rounded bg-muted">
            <Text class="text-muted-foreground text-[11px] font-mono">{tab().language}</Text>
          </View>:null}
          {store.fileStatusMessage() ? (
            <Text class="text-muted-foreground text-xs">{store.fileStatusMessage()}</Text>
          ) : null}
          {!tab().isBinary ? (
            <Button
              testID="save-file-btn"
              class={
                dirty()
                  ? "px-2.5 py-1 rounded-md bg-primary hover:bg-primary/90"
                  : "px-2.5 py-1 rounded-md bg-muted"
              }
              disabled={!dirty() || saving()}
              onPress={() => void store.saveFileTab(tab().id)}
            >
              <Text
                class={
                  dirty()
                    ? "text-primary-foreground text-xs font-medium"
                    : "text-muted-foreground text-xs"
                }
              >
                {saving() ? "Saving..." : dirty() ? "Save *" : "Saved"}
              </Text>
            </Button>
          ) : null}
        </View>
      </View>

      {tab().loading ? (
        <View class="flex-1 items-center justify-center">
          <Text class="text-muted-foreground text-xs">Reading file via CDR1...</Text>
        </View>
      ) : tab().error ? (
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-destructive text-xs">{tab().error}</Text>
        </View>
      ) : isMarkdown(tab()) && tab().markdownMode!=="source" ? (
        <MarkdownDocument store={store} tab={tab()}/>
      ) : (
        <Editor
          testID="reference-code-editor"
          ref={(r) => {
            editorRef = r;
          }}
          class="flex-1"
          value={tab().content}
          language={tab().language}
          readOnly={tab().isBinary}
          lineNumbers
          folding
          activeLine
          indentGuides
          softWrap={store.settings().editorSoftWrap}
          fontFamily={monoFamily()}
          fontSize={store.settings().editorFontSize}
          lineHeight={store.settings().editorFontSize + 7}
          onChange={(e) => store.updateFileTabContent(tab().id, e.value)}
        />
      )}
    </View>
  );
}

function DiffTabView(props: { store: KaxStore; tab: () => DiffReferenceTab }) {
  const { store, tab } = props;

  return (
    <View class="flex-1 flex-col bg-background">
      <View class="px-3 py-1.5 border-b border-border bg-card/60 flex-row items-center justify-between gap-2">
        <Text class="text-muted-foreground text-xs truncate flex-1">
          {tab().path ? `${tab().path} (${tab().cwd})` : `All changes in ${tab().cwd}`}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="diff-layout-toggle-btn"
            class="px-2 py-1 rounded bg-muted hover:bg-muted/80"
            onPress={() => store.toggleDiffLayout(tab().id)}
          >
            <Text class="text-foreground text-xs">
              {tab().layout === "split" ? "Split" : "Unified"}
            </Text>
          </Button>
          <Button
            testID="diff-refresh-btn"
            class="px-2 py-1 rounded bg-muted hover:bg-muted/80"
            onPress={() => store.refreshDiffTab(tab().id)}
          >
            <Text class="text-foreground text-xs">Refresh</Text>
          </Button>
        </View>
      </View>

      {tab().partial?<Text class="px-3 py-1 text-xs text-muted-foreground">Only part of this diff is shown.</Text>:null}
      {tab().loading ? (
        <View class="flex-1 items-center justify-center">
          <Text class="text-muted-foreground text-xs">Loading diff...</Text>
        </View>
      ) : tab().error ? (
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-destructive text-xs">{tab().error}</Text>
        </View>
      ) : !tab().patch.trim() ? (
        <View class="flex-1 items-center justify-center p-6 gap-1">
          <Text class="text-foreground text-sm font-medium">{tab().binary?"Binary changes":tab().commit || tab().partial || tab().path?"No text patch":"Working tree clean"}</Text>
          <Text class="text-muted-foreground text-xs">No diff hunks to display.</Text>
        </View>
      ) : (
        <DiffView
          testID="reference-diff-view"
          class="flex-1"
          patch={tab().patch}
          language={tab().language}
          layout={tab().layout}
          lineNumbers
          background
          fontSize={store.settings().editorFontSize}
          lineHeight={store.settings().editorFontSize + 7}
        />
      )}
    </View>
  );
}

function TerminalTabView(props: { store: KaxStore; tab: () => TerminalReferenceTab }) {
  const { store, tab } = props;
  let termRef: TerminalRef | undefined;

  effect(() => {
    const tid = tab().terminalId;
    const unsub = store.subscribeTerminal(tid, (data, isSnapshot) => {
      if (!termRef) return;
      if (isSnapshot) {
        termRef.reset();
      }
      termRef.write(data);
    });
    cleanup(unsub);
  });

  return (
    <View {...terminalFocus(store)} class="flex-1 flex-col bg-background">
      <View class="px-3 py-1.5 border-b border-border bg-card/60 flex-row items-center justify-between gap-2">
        <Text class="text-muted-foreground text-xs truncate flex-1">
          {`${tab().shell || "shell"} · ${tab().cwd}`}
        </Text>
        {tab().closed ? (
          <View class="px-1.5 py-0.5 rounded bg-destructive/15">
            <Text class="text-destructive text-[11px]">
              {tab().exitCode !== null && tab().exitCode !== undefined
                ? `Exited (${tab().exitCode})`
                : "Closed"}
            </Text>
          </View>
        ) : (
          <View class="px-1.5 py-0.5 rounded bg-ok/15">
            <Text class="text-ok text-[11px]">
              {tab().origin === "relay" ? "Remote PTY" : "Live PTY"}
            </Text>
          </View>
        )}
      </View>

      <Terminal
        testID="reference-terminal"
        ref={(r) => {
          termRef = r;
        }}
        class="flex-1 p-2 bg-background"
        fontSize={store.settings().editorFontSize}
        lineHeight={store.settings().editorFontSize + 5}
        scrollback={2000}
        onData={(e) => store.sendTerminalInput(tab().origin, tab().terminalId, e.data)}
        onResize={(e) => store.resizeTerminal(tab().origin, tab().terminalId, e.cols, e.rows)}
      />
    </View>
  );
}

function SubagentEntryRow(props: { store: KaxStore; entry: () => TranscriptEntry }) {
  const { store, entry } = props;
  return (
    <View class="px-3 py-1">
      {entry().kind === "assistant" ? (
        <View class="p-2.5 rounded bg-card border border-border">
          <TextView
            markdown={entry().text}
            options={{ streaming: true }}
            selectable
            onLinkPress={(e) => store.openLinkInReference(e.url)}
          />
        </View>
      ) : entry().kind === "tool_call" ? (
        <View class="p-2 rounded bg-muted/60 border border-border gap-1">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-xs font-mono font-semibold">
              {`Tool: ${entry().toolName || "call"}`}
            </Text>
            {entry().filePath ? (
              <Button
                class="px-2 py-0.5 rounded bg-primary/15"
                onPress={() => void store.openFileInReference(entry().filePath!, entry().fileLine)}
              >
                <Text class="text-primary text-[10px]">Open File</Text>
              </Button>
            ) : null}
          </View>
          <Text class="text-muted-foreground text-xs font-mono line-clamp-8">{entry().text}</Text>
        </View>
      ) : (
        <View class="p-2 rounded bg-muted/30">
          <Text class="text-foreground/90 text-xs">{entry().text}</Text>
        </View>
      )}
    </View>
  );
}

function SubagentTabView(props: { store: KaxStore; tab: () => SubagentReferenceTab }) {
  const { store, tab } = props;
  const valid=computed(()=>store.inspectedChild()?.child.sessionId===tab().sessionId);
  const entries = () => valid()?
    (store.transcripts()[tab().sessionId] ?? emptyTranscriptState()).entries:[];

  return (
    <View testID="reference-subagent-view" class="flex-1 flex-col bg-background">
      {valid()?<SubagentHeader store={store}/>:null}

      <List
        class="flex-1"
        contentClass="py-2"
        each={entries()}
        keyExtractor={(item) => item.id}
        initialScrollAtEnd
        empty={
          <View class="flex-1 items-center justify-center p-6">
            <Text class="text-muted-foreground text-xs">
              {valid()?"Attached to subagent — waiting for output...":session.subagents.notFound}
            </Text>
          </View>
        }
      >
        {(item) => <SubagentEntryRow store={store} entry={item} />}
      </List>
      {valid()?<SubagentComposer store={store}/>:null}
    </View>
  );
}

function PlaceholderTabView(props: { store: KaxStore }) {
  const store=props.store;
  const t=misc.previewEmpty;
  const active=()=>store.draftMode() || store.activeWorkspacePage()?null:store.activeSession();
  const heading=()=>session.subagents.allTitle.replace("{{title}}",()=>active()?chatTitle(active()!):"");
  const children=()=>joinSubagents(store.activeTranscriptDisplay().board(),store.activeSessionSubagents()).reverse();
  const picker=signal<(RemoteTarget & {scope:string;initial:string})|null>(null);
  function scope() {
    const chat=active();
    return chat?.origin?JSON.stringify([store.pluginContext(chat.origin),chat.origin,chat.machineId,chat.sessionId]):"";
  }
  function browse() {
    const chat=active();
    if (!chat?.origin || !chat.machineId) return;
    const machine=chat.origin==="relay"?store.remoteMachines().find(m=>m.machineId===chat.machineId):
      {machineId:chat.machineId,name:"This machine",online:true,capabilities:[]};
    if (machine) picker.set({store,machine,origin:chat.origin,scope:scope(),initial:chat.cwd});
  }
  const unavailable=()=>{
    const chat=active();
    return chat?.origin && chat.machineId?store.searchOffline(chat.origin,chat.machineId):t.needChat;
  };
  effect(()=>{
    const target=picker();
    if (target && (target.scope!==scope() || unavailable())) picker.set(null);
  });
  function choose(path:string) {
    const target=picker();
    picker.set(null);
    if (target && target.scope===scope() && !unavailable())
      void store.openFileInReference(path,undefined,target.origin,target.machine.machineId);
  }
  return <Scroll testID="reference-placeholder-pane" class="flex-1 bg-background" contentClass="grow items-center p-6 gap-3">
    <View class="grow"/>
    {active() && store.activeSessionSubagents().length?<View class="w-full max-w-md border border-border rounded-md mb-2">
      <Text class="px-2 py-1 text-xs text-muted-foreground truncate border-b border-border">{heading()}</Text>
      <View class="px-2 py-1">
        {children().map(({child,running})=><Button testID={"preview-child-"+child.sessionId}
          class="flex-row items-center min-h-6 px-1 gap-2 rounded-sm hover:bg-accent"
          onPress={()=>store.openSubagentInReference(child.sessionId,chatTitle(child),child.vendor)}>
          <Text class="text-xs text-muted-foreground">{providerLabel(child.vendor)}</Text>
          <Text class="flex-1 text-xs text-foreground truncate">{chatTitle(child)}</Text>
          <Text class="text-xs text-muted-foreground">{running?session.subagents.statusRunning:session.subagents.statusEnded}</Text>
        </Button>)}
      </View>
    </View>:null}
    <Text class="text-sm text-foreground">{t.noFileOpen}</Text>
    <Text class="text-xs text-muted-foreground">{t.filesAppearHere}</Text>
    <Button testID="placeholder-browse-files-btn" disabled={!!unavailable()} onPress={browse}
      class="h-8 px-3 rounded-md border border-border justify-center hover:bg-accent disabled:opacity-50">
      <Text class="text-xs font-medium text-foreground">{t.chooseFile}</Text>
    </Button>
    {unavailable()?<Text class="text-xs text-muted-foreground">{unavailable()}</Text>:null}
    <Button testID="preview-search" class="h-8 px-3 rounded-md justify-center hover:bg-accent" onPress={()=>store.openWorkspacePage("search")}>
      <Text class="text-xs font-medium text-foreground">{search.panel.title}</Text>
    </Button>
    <View class="grow"/>
    {picker()?<RemoteFolderPicker file target={picker()!} initial={picker()!.initial}
      select={choose} cancel={()=>picker.set(null)}/>:null}
  </Scroll>;
}

/**
 * Reference Column (I2):
 * Holds all non-session reference tabs (files in `Editor`, diffs in `DiffView`,
 * live shells in `Terminal`, subagent transcript inspections, or the transient
 * placeholder). Collapses completely when the last tab closes (I3).
 */
export function ReferenceColumn(props: { store: KaxStore }) {
  const { store } = props;

  return (
    <View
      testID="workspace-reference-column"
      class="flex-1 bg-card rounded-lg flex-col overflow-hidden"
    >
      {/* Reference Tab Bar (40px tall, matching SessionHeader + right-hand WindowControls) */}
      <View class="h-10 pl-2 border-b border-divider bg-card flex-row items-center gap-1">
        <Scroll horizontal class="flex-1 h-full" contentClass="flex-row items-end gap-1 h-full">
          {store.referenceState().tabs.map((tab) => {
            const active = () => store.activeReferenceTab()?.id === tab.id;
            const dirty = () => isTabDirty(tab);
            const imagePath=()=>tab.kind==="image" && tab.owner===store.imageOwner() && tab.path?
              fileTabTitle(tab.title,tab.path,VERBOSITY.LONG):"";
            const folder=()=>{
              const path=imagePath();
              if (!path) return "";
              const peers=store.referenceState().tabs.filter(other=>other!==tab && other.title===tab.title &&
                other.kind==="image" && other.owner===store.imageOwner());
              if (!peers.length) return "";
              const sameFolder=peers.some(other=>other.kind==="image" && other.path &&
                fileTabDescription(other.path)===fileTabDescription(path));
              return fileTabDescription(path,sameFolder?VERBOSITY.MEDIUM:VERBOSITY.SHORT);
            };
            return (
              <View
                class={
                  active()
                    ? "h-9 px-2.5 rounded-t-md bg-background flex-row items-center gap-1.5"
                    : "h-8 px-2.5 rounded-t-md hover:bg-accent/60 flex-row items-center gap-1.5"
                }
              >
                <Button
                  testID={`ref-tab-${tab.id}`}
                  class="flex-row items-center gap-1.5"
                  tooltip={imagePath()?<Tooltip><Text class="text-xs text-popover-foreground max-w-[420px]">{imagePath()}</Text></Tooltip>:undefined}
                  onPress={() => store.selectReferenceTab(tab.id)}
                >
                  <Icon
                    name={
                      tab.kind === "files" ? "folderOpen" : tab.kind === "image" ? "eye" : tab.kind === "file"
                        ? "fileCode"
                        : tab.kind === "diff"
                          ? "gitBranch"
                          : tab.kind === "terminal" || tab.kind === "task"
                            ? "terminal"
                            : tab.kind === "subagent"
                              ? "cpu"
                              : tab.kind === "mcp" ? "plug" : "split"
                    }
                    size={12}
                    tone={active() ? "foreground" : "muted"}
                  />
                  <Text
                    class={
                      active()
                        ? "text-foreground text-xs font-medium max-w-[180px] truncate"
                        : "text-muted-foreground text-xs max-w-[160px] truncate"
                    }
                  >
                    {tab.kind==="image" && tab.owner!==store.imageOwner() ? sessionCatalog(store.settings().locale).images.unavailable :
                      tab.kind==="review" ? sessionCatalog(store.settings().locale).review.tabTitle :
                      dirty() ? `${tab.title} *` : tab.title}
                  </Text>
                  {folder()?<Text class="text-xs text-muted-foreground max-w-40 truncate">{folder()}</Text>:null}
                </Button>
                <Button
                  testID={`ref-close-${tab.id}`}
                  accessibilityLabel="Close tab"
                  class="w-5 h-5 rounded items-center justify-center hover:bg-accent"
                  onPress={() => store.closeTab(tab.id)}
                >
                  <Icon name="x" size={11} tone="muted" />
                </Button>
              </View>
            );
          })}
        </Scroll>

        {/* Window DragSpacer in tab strip */}
        <DragSpacer id="reference-drag" fixed/>

        <View class="pr-2 flex-row items-center gap-1">
          <Button
            testID="ref-new-terminal-btn"
            accessibilityLabel="New terminal"
            class={ICON_BTN_24}
            disabled={store.connectionState() !== "connected" && store.relayState() !== "connected"}
            onPress={() => void store.openTerminalInReference()}
          >
            <Icon name="terminal" size={14} tone="muted" />
          </Button>
        </View>

        <WindowControls store={store}/>
      </View>

      {/* Active Reference Body */}
      <View class="flex-1">
        {(() => {
          const active = store.activeReferenceTab();
          if (!active) return null;
          if (active.kind==="studio") return <StudioPane store={store} tab={active}/>;
          if (active.kind==="sync" || active.kind==="assets") return <SyncPane store={store} tab={active}/>;
          if (active.kind==="files") return <SessionFiles store={store} tab={active}/>;
          if (active.kind==="image") return active.owner===store.imageOwner()?<ImagePane tab={active} store={store}/>:
            <Text class="text-sm text-muted-foreground">{sessionCatalog(store.settings().locale).images.unavailable}</Text>;
          if (active.kind === "placeholder") {
            return <PlaceholderTabView store={store} />;
          }
          if (active.kind === "file") {
            return <FileTabView store={store} tab={() => active} />;
          }
          if (active.kind === "diff") {
            return <DiffTabView store={store} tab={() => active} />;
          }
          if (active.kind === "review") {
            return <ReviewTabView store={store} tab={active}/>;
          }
          if (active.kind === "mcp") return <McpPanel store={store}/>;
          if (active.kind === "task") return <ShellPanel store={store} tab={active}/>;
          if (active.kind === "subagent") {
            return <SubagentTabView store={store} tab={() => active} />;
          }
          return <TerminalTabView store={store} tab={() => active} />;
        })()}
      </View>
    </View>
  );
}

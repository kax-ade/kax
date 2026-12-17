import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, TextView, Tooltip } from "nsh/base";
import {
  describeTool, formatDuration, headerTarget, isLongOutput,
  runGroups, shellParameters, summarizeRun, toolOutcome, type ToolKind, type ToolDescription,
} from "../../../../packages/client/src/components/transcript/tool-kind";
import { outputLines } from "../../../../packages/client/src/components/transcript/tool-line";
import { ReplyFile, fileScope } from "./ReplyFile";
import { segmentPaths, trustedFileRef } from "../../../../packages/client/src/components/transcript/filePaths";
import { sessionCatalog, showFullInput } from "../../locale";
import { truncateForTooltip } from "../../../../packages/client/src/lib/tooltip";
import { monoFamily } from "../../fonts";
import { toolSteps } from "../../toolSteps";
import type { KaxStore } from "../../store";
import type { ToolResultDetail, TranscriptDisplayItem } from "../../transcript";
import type { TranscriptEntry } from "../../types";
import { Icon, type IconName } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { editsOfToolCall, isEditToolName, splitDisplayPath } from "../../../../packages/client/src/diff/fileEdits";
import { DiffCounts, ToolDiff } from "./ToolDiff";
import { ToolImages, imageOutput } from "./ToolImages";

type ToolLabels = ReturnType<typeof sessionCatalog>["tool"];
const icons: Record<ToolKind, IconName> = {
  shell: "squareTerminal", read: "fileCode", edit: "fileEdit", search: "search",
  web: "globe", mcp: "plug", agent: "user", other: "wrench",
};

function parseArgs(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}

function part(entry: TranscriptEntry, result?: ToolResultDetail) {
  return {
    toolName: entry.toolName || entry.title || "tool",
    argsText: entry.text,
    result: result?.text,
    isError: result?.isError,
    providerMetadata: entry.providerMetadata ?? { kax: { exitCode: result?.exitCode, durationMs: result?.durationMs } },
  };
}

export function describeToolCall(entry: TranscriptEntry, result?: ToolResultDetail, labels:ToolLabels=sessionCatalog("en").tool) {
  const raw = part(entry, result);
  const desc = describeTool(raw.toolName, parseArgs(entry.text), raw.providerMetadata, raw.result);
  return { ...desc, verb: labels.verb[desc.verb] };
}

export function toolRunLabel(summary: ReturnType<typeof summarizeRun>, running: boolean, labels:ToolLabels=sessionCatalog("en").tool) {
  const { groups, more } = runGroups(summary);
  const phrases = groups.map(({verb, count}, index) => {
    const forms = running
      ? index ? labels.summaryRunningClause : labels.summaryRunning
      : index ? labels.summaryClause : labels.summary;
    const key = `${verb}_${count === 1 ? "one" : "other"}` as const;
    return forms[key].replace("{{count}}", String(count));
  });
  return phrases.join(labels.summarySeparator) + (more ? labels.summaryMore.replace("{{count}}", String(more)) : "");
}

// Output is literal text, never Markdown. Only verified paths become
// interactive; preserve the cheap single text node for ordinary output.
function OutputText(props:{store:KaxStore;text:string;historical?:boolean;top?:()=>number;full?:()=>boolean}) {
  const {store}=props;
  const font="text-muted-foreground text-xs leading-4";
  const plain=(text:string)=><Text style={{fontFamily:monoFamily()}} class={props.top?font:font+" max-w-full min-w-0 shrink"}>{text}</Text>;
  if (props.historical) return plain(props.text);
  const lines=props.text.split("\n");
  const parts=lines.map(segmentPaths);
  if (!parts.some(row=>row.some(p=>p.kind==="path"))) return plain(props.text);

  const key=store.chatKey();
  const binding=computed(()=>{
    const chat=store.activeSession();
    return chat?.origin && store.chatKey()===key && !store.draftMode() && !store.searchOffline(chat.origin,chat.machineId)
      ?JSON.stringify([chat.cwd,store.pluginContext(chat.origin)]):"";
  });
  function render(bound:string) {
    const chat=store.activeSession();
    const origin=chat?.origin;
    if (!bound || !chat || !origin) return plain(props.text);
    const context=store.pluginContext(origin);
    const current=()=>binding()===bound;
    const scope=fileScope(store,chat);
    const rows=[];
    let start=0;
    for (const [i,row] of parts.entries()) {
      if (!row.some(p=>p.kind==="path")) continue;
      if (start<i) rows.push(<View style={{minHeight:16*(i-start)}}>{plain(lines.slice(start,i).join("\n"))}</View>);
      start=i+1;
      // CLI rows are 16px tall. Mount link probes only for the window plus
      // two spare lines; the rest stay selectable at their original height.
      const visible=computed(()=>props.top ? i>=props.top()-2 && i<props.top()+12 : i<16 || props.full?.());
      rows.push(<View class="min-h-4">{visible()?
        <View class={props.top?"flex-row":"flex-row flex-wrap min-w-0"}>
          {row.map(p=>p.kind==="text"?plain(p.text):
            <ReplyFile store={store} tool code label={p.text} path={p.ref.path} line={p.ref.line}
              origin={origin} machine={chat.machineId} context={context} current={current} scope={scope}/>)}
        </View>:plain(lines[i]!)}</View>);
    }
    if (start<lines.length) rows.push(plain(lines.slice(start).join("\n")));
    return <View>{rows}</View>;
  }
  return <>{render(binding())}</>;
}

function CliOutput(props:{store:KaxStore;entry:TranscriptEntry; text:string; historical?:boolean; label:string}) {
  const top=signal(0);
  return <Scroll onScroll={e=>top.set(Math.floor(e.offset.y/16))} testID={"tool-cli-"+props.entry.id} focusable accessibilityLabel={props.label} class="w-full max-h-40">
    <Scroll horizontal class="w-full">
      <OutputText historical={props.historical} top={top} store={props.store} text={outputLines(props.text).join("\n")}/>
    </Scroll>
  </Scroll>;
}

function CappedText(props: { store:KaxStore; entry: TranscriptEntry; text: string; historical?:boolean; output?: boolean }) {
  const labels=()=>sessionCatalog(props.store.settings().locale).tool;
  const state = disclosureFor(props.entry);
  const full = props.output ? state.output : state.input;
  const text = computed(() => outputLines(props.text).join("\n"));
  const overflow = signal(false);
  const long = () => overflow() || isLongOutput(text());
  return (
    <View class="gap-1">
      <View class="overflow-hidden" style={full()?{}:{maxHeight:256}}>
        <View class="shrink-0" onLayout={e=>overflow.set(e.bounds.size.height>256)}>
          {props.output?<OutputText historical={props.historical} full={full} store={props.store} text={text()}/>:<Text style={{fontFamily:monoFamily()}} class="text-muted-foreground text-xs leading-4">{text()}</Text>}
        </View>
      </View>
      {long() ? (
        <Button testID={`tool-${props.output ? "output" : "input"}-${props.entry.id}`} accessibilityState={{expanded:full()}} class="self-start" onPress={() => full.update(v => !v)}>
          <Text class="text-muted-foreground text-[11px] hover:text-foreground">{full() ? labels().showLessOutput : props.output ? labels().showFullOutput : showFullInput(props.store.settings().locale)}</Text>
        </Button>
      ) : null}
    </View>
  );
}

export function OrphanOutput(props:{store:KaxStore;entry:TranscriptEntry}) {
  const {entry,store}=props;
  const {details}=disclosureFor(entry);
  return <QuietToolCallRow store={store} entry={entry} result={{text:entry.text,isError:!!entry.isError}}
    active={()=>false} expanded={details} toggle={()=>details.update(v=>!v)}/>;
}

// Pass literal code to the native highlighter, never through Markdown or HTML.
export function CommandCode(props:{id:string;command:string;language:string}) {
  return <View testID={"command-code-"+props.id} class="flex-row items-start gap-1">
    <Text style={{fontFamily:monoFamily()}} class="text-xs text-foreground leading-4">$</Text>
    <TextView class="flex-1 min-w-0" selectable codeBlockLanguageLabel={false}
    classes={{codeBlock:"bg-transparent border-0 rounded-none",codeBlockCode:"p-0 text-xs text-foreground leading-4"}}
    styles={{codeBlockCode:{fontFamily:monoFamily()}}}
    document={{blocks:[{type:"codeBlock",language:props.language,code:props.command,wrap:true}]}}/>
  </View>;
}

function QuietToolCallRow(props: {
  store: KaxStore; entry: TranscriptEntry; result?: ToolResultDetail; historical?:boolean; active: () => boolean; expanded: () => boolean; toggle: () => void;
}) {
  const { store, entry, result } = props;
  const session=()=>sessionCatalog(store.settings().locale);
  const labels=()=>session().tool;
  const { expanded } = props;
  const raw = part(entry, result);
  const orphan = entry.kind === "tool_result";
  const args = orphan ? undefined : parseArgs(entry.text);
  const desc = describeTool(orphan ? "unknown" : raw.toolName, args, raw.providerMetadata, raw.result);
  const outcome = toolOutcome(desc.activities ? "other" : desc.kind, raw.result, raw.isError, raw.providerMetadata, raw.toolName);
  const running = () => props.active() && outcome.running;
  const duration = formatDuration(outcome.durationMs);
  const footerDuration = desc.verb==="ran" ? undefined : duration;
  const verdict = () => outcome.exitCode !== undefined ? labels().exitCode.replace("{{code}}",String(outcome.exitCode)) : outcome.failed ? labels().failed : "";
  const fields = args && typeof args === "object" ? args as Record<string,unknown> : undefined;
  const params = desc.command !== undefined ? shellParameters(args) :
    desc.activities && fields && Object.keys(fields).length===1 && typeof fields.input==="string" ? fields.input : args;
  const input = params == null || (typeof params==="object" && !Object.keys(params).length) ? undefined :
    typeof params==="string" ? params : JSON.stringify(params,null,2);
  const hasBody = () => desc.command !== undefined || !!input || !!result || !running();
  const shell = desc.kind === "shell";
  const file = orphan || props.historical ? undefined : entry.filePath ?? desc.filePath;
  const target = !props.historical && desc.filePath && (desc.activities?.length??0)<=1 ? trustedFileRef(desc.filePath) : undefined;
  const {command}=desc;
  const cli = command !== undefined && !desc.script && !desc.activities;
  const language = raw.toolName === "PowerShell" ? "powershell" : "shellscript";
  const preview = !props.historical && cli && !outcome.running ? {
    command,
    language,
    output: result?.batch ? "" : outcome.output,
    sharedOutput: result?.batch === "shared",
    batchFailed: result?.batch === "combined" && result.isError,
    combinedOutput: result?.batch === "combined" ? result.text : undefined,
    failed: !result?.batch && outcome.failed,
    exitCode: result?.batch ? undefined : outcome.exitCode,
  } : undefined;
  const keepInput = ["Write","write_file","write_to_file"].includes(raw.toolName);
  const output=()=>props.historical || outcome.failed ? outcome.output : imageOutput(outcome.output,result?.raw);
  const images=()=>!props.historical && result && !result.batch?<ToolImages store={store} id={entry.id} metadata={raw.providerMetadata}
    call={{toolName:raw.toolName,toolCallId:entry.toolCallId,input:args,output:result.text,result:result.raw,
      running:outcome.running,failed:outcome.failed}}/>:null;
  if (!orphan && entry.toolCallId && isEditToolName(raw.toolName)) {
    const callId = entry.toolCallId;
    const fromSession = props.historical ? undefined : store.activeTranscriptDisplay().edits().byToolCall.get(callId);
    const edits = fromSession ?? editsOfToolCall(callId, raw.toolName, args,
      result && !result.batch ? {output: result.text, isError: result.isError} : undefined);
    if (edits.length) {
      const files = disclosureFor(entry).files;
      return <View testID={"tool-row-" + entry.id} class="w-full">
        {edits.map((edit, index) => {
          const key = JSON.stringify([index, edit.path]);
          const id = entry.id + (index ? "-" + index : "");
          const open = () => files().has(key);
          const verb = edit.change === "added" ? "created" : edit.change === "deleted" ? "deleted" : "edited";
          return <View>
            <View class="flex-row items-center gap-1">
              <Button testID={"tool-toggle-" + id} accessibilityState={{expanded:open()}}
                class="group flex-1 flex-row items-center gap-1.5 h-6 px-1 rounded-sm hover:bg-accent/60"
                onPress={() => files.update(prev => {
                  const next = new Set(prev);
                  if (!next.delete(key)) next.add(key);
                  return next;
                })}>
                <Icon name={running() ? "loader" : verb === "created" ? "filePlus" : verb === "deleted" ? "fileMinus" : "fileEdit"} size={14}/>
                <Text class="text-foreground/80 text-xs">{(result?.batch ? labels().verbAttempted : running() ? labels().verbRunning : labels().verb)[verb]}</Text>
                <View class="min-w-0 shrink" tooltip={<Tooltip placement="top" class={TOOLTIP_CLASS}>
                  <View selectable><Text class="text-xs text-popover-foreground max-w-[420px]">{edit.path}</Text></View>
                </Tooltip>}>
                  <Text class="text-muted-foreground text-xs truncate group-hover:text-foreground">{splitDisplayPath(edit.path).name}</Text>
                </View>
                {outcome.failed ? <Text class="text-xs text-destructive opacity-0 group-hover:opacity-100">{labels().failed}</Text> : null}
                <View class="opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
                  <Icon name={open() ? "chevronDown" : "chevronRight"} size={14}/>
                </View>
              </Button>
              {!open() && edit.status === "applied" && !result?.batch ?
                <DiffCounts added={edit.stats.added} removed={edit.stats.removed}/> : null}
              {fromSession ? <Button testID={"tool-review-" + id} accessibilityLabel={session().review.openDiff}
                tooltip={<Tooltip placement="top" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{session().review.openDiff}</Text></Tooltip>}
                class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                onPress={() => store.openToolReview(callId, index)}><Icon name="split" size={14}/></Button> : null}
            </View>
            {open() ? <View selectable class="mt-1 mb-1.5 gap-2">
              <ToolDiff labels={()=>session().review} edits={[edit]} cwd={props.historical?undefined:store.activeSession()?.cwd}/>
              {index===0?images():null}
              {keepInput && input ? <CappedText historical={props.historical} store={store} entry={entry} text={input}/> : null}
              {(props.historical ? index===0 : outcome.failed) && !result?.batch && outcome.output ? <CappedText historical={props.historical} store={store} entry={entry} text={outcome.output} output/> : null}
            </View> : null}
          </View>;
        })}
        {result?.batch === "combined" && result.text ? <View selectable>
          <Text class="text-xs text-muted-foreground">{labels().combinedOutput}</Text>
          <CliOutput historical={props.historical} store={store} entry={entry} text={result.text} label={labels().output}/>
        </View> : null}
      </View>;
    }
  }
  const header = (activity: ToolDescription) => {
    if (orphan) return labels().output;
    if (activity.title) return activity.title;
    if (expanded() && activity.verb === "ran" && !activity.script) {
      return running() ? labels().runningCommand : duration ? labels().ranCommandIn.replace("{{duration}}", duration) : labels().ranCommand;
    }
    return (running() ? labels().verbRunning : labels().verb)[activity.verb];
  };
  const status = () => running() ? session().transcript.toolRunning :
    result?.batch==="shared" || outcome.running ? labels().finished :
    outcome.failed ? session().transcript.toolFailed : session().transcript.toolOk;
  const activityLabel = (a:ToolDescription) => {
    if (orphan || (expanded() && a.verb==="ran" && !a.script)) return header(a);
    return [header(a),headerTarget(a)].filter(Boolean).join(" ");
  };
  const content = () => (desc.activities ?? [desc]).map((activity, i) => (
    <View class="flex-row items-center gap-1.5 h-5">
      <Icon name={running() && !i ? "loader" : icons[activity.kind]} size={14} />
      <Text class="text-foreground/80 text-xs min-w-0 shrink truncate">{header(activity)}</Text>
      {!orphan && headerTarget(activity) && !(expanded() && activity.verb === "ran" && !activity.script) ? (
        <View class="min-w-0 shrink" tooltip={activity.filePath ? (
          <Tooltip placement="top" class={TOOLTIP_CLASS}>
            <View selectable><Text class="text-popover-foreground text-xs max-w-[420px]">{activity.filePath}</Text></View>
          </Tooltip>
        ) : undefined}>
          <Text class="text-muted-foreground text-xs truncate group-hover:text-foreground">{headerTarget(activity)}</Text>
        </View>
      ) : null}
      {!i && outcome.failed ? (
        <Text testID={"tool-failure-"+entry.id} class="text-destructive text-xs hidden group-hover:flex group-focus-visible:flex">{verdict()}</Text>
      ) : null}
      {!i && duration && !(expanded() && activity.verb==="ran" && !activity.script) ? (
        <Text class="text-muted-foreground text-[11px] opacity-70">{duration}</Text>
      ) : null}
      {!i && hasBody() ? (
        <View class="hidden group-hover:flex group-focus-visible:flex">
          <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={14} />
        </View>
      ) : null}
    </View>
  ));
  return (
    <View testID={"tool-row-"+entry.id} class="w-full">
      <View class="flex-row items-center gap-1">
        {hasBody() ? <Button testID={"tool-toggle-"+entry.id} accessibilityState={{expanded:expanded()}}
          accessibilityLabel={status()+": "+(desc.activities??[desc]).map(activityLabel).join(", ")}
          class="group flex-1 py-0.5 px-1 rounded-sm hover:bg-accent/60"
          onPress={props.toggle}>{content()}</Button> : <View class="flex-1 py-0.5 px-1">{content()}</View>}
        {!props.historical && desc.kind==="agent" && entry.toolCallId?
          <SubagentOpenAction store={store} entryId={entry.id} callId={entry.toolCallId}/>:null}
        {preview ? (
          <Button testID={"command-preview-" + entry.id} accessibilityLabel={labels().openCommandPreview}
            tooltip={<Tooltip placement="top" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().openCommandPreview}</Text></Tooltip>}
            class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
            onPress={() => store.openReview({kind:"command",details:preview})}>
            <Icon name="split" size={14}/>
          </Button>
        ) : null}
        {file ? (
          <Button testID={`tool-open-file-${entry.id}`} accessibilityLabel={session().transcript.fileOpen.replace("{{path}}",()=>file)}
            tooltip={<Tooltip placement="top" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{file}</Text></Tooltip>}
            class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
            onPress={() => void store.openFileInReference(file, entry.fileLine)}>
            <Icon name="split" size={14} />
          </Button>
        ) : null}
      </View>
      {hasBody() && expanded() ? (
        <View selectable class="group mt-1 mb-1.5 px-3 py-2 rounded-md bg-muted/40 border border-border gap-2">
          <View class="flex-row gap-2 items-baseline">
            <Text class="text-muted-foreground text-[11px] font-medium">{orphan ? labels().output : shell && !desc.script && !desc.activities ? labels().shell : raw.toolName}</Text>
            {target ? <Button class="min-w-0 shrink" onPress={()=>void store.openFileInReference(target.path,target.line)}>
              <Text style={{fontFamily:monoFamily()}} class="text-primary-ink text-[11px] hover:underline">{desc.filePath}</Text>
            </Button> : null}
          </View>
          {desc.command !== undefined || input ? <Text class="text-muted-foreground text-[11px] font-medium">{shell ? labels().agentInput : labels().input}</Text> : null}
          {desc.command !== undefined ? <CommandCode id={entry.id} command={desc.command} language={language}/> : null}
          {desc.command !== undefined && input ? <Text class="text-muted-foreground text-[11px]">{labels().arguments}</Text> : null}
          {input ? <CappedText historical={props.historical} store={store} entry={entry} text={input} /> : null}
          {result ? (
            <View class="pt-2 border-t border-border/60 gap-2">
              <Text class="text-muted-foreground text-[11px] font-medium">{shell && !desc.script ? labels().cliOutput : labels().output}</Text>
              {result.batch === "combined" ? <Text class="text-muted-foreground text-xs italic">{labels().combinedOutput}</Text> : null}
              {(cli || result.batch==="combined") && output() && result.batch!=="shared" ?
                <CliOutput historical={props.historical} store={store} entry={entry} text={output()} label={result.batch==="combined"?labels().output:labels().cliOutput}/> :
                <CappedText historical={props.historical} store={store} entry={entry} text={result.batch === "shared" ? labels().sharedOutput :
                outcome.output ? output() : labels().noOutput} output />}
              {images()}
            </View>
          ) : null}
          {footerDuration || verdict() || running() ? (
            <View class="flex-row items-center justify-end gap-2">
              {footerDuration ? <Text class="text-muted-foreground text-[11px]">{footerDuration}</Text> : null}
              <Text class={outcome.failed ? "text-destructive text-[11px] opacity-0 group-hover:opacity-100" : "text-muted-foreground text-[11px]"}>{running() ? labels().running : verdict()}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// The virtual list recreates a row when a result arrives. Entries are immutable
// across reducer updates; a weak key keeps the reader's choice for exactly the
// lifetime of that transcript, even when two sessions have the same sequence.
function disclosure() {
  return { open: signal<boolean | null>(null), details: signal(false), files: signal(new Set<string>()), input: signal(false), output: signal(false) };
}
const disclosures = new WeakMap<object, ReturnType<typeof disclosure>>();

function disclosureFor(entry: TranscriptEntry) {
  const key = entry.disclosureKey ?? entry;
  const state = disclosures.get(key) ?? disclosure();
  disclosures.set(key, state);
  return state;
}

function SubagentOpenAction(props:{store:KaxStore;entryId:string;callId:string}) {
  const run=()=>props.store.delegationTargets().get(props.callId);
  const available=computed(()=>!!run()?.sessionId);
  const label=computed(()=>truncateForTooltip(sessionCatalog(props.store.settings().locale).subagents.openInPanelAria.replace("{{title}}",()=>run()?.description??"")));
  return <>{available()?<Button testID={"tool-subagent-open-"+props.entryId}
    accessibilityLabel={label()} class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
    tooltip={<Tooltip placement="top" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label()}</Text></Tooltip>}
    onPress={()=>{
      const target=run();
      if (target?.sessionId) props.store.openSubagentInReference(target.sessionId,target.name,target.vendor);
    }}><Icon name="split" size={14}/></Button>:null}</>;
}

export function ToolRunBlock(props: {
  // History shares disclosure and formatting, but never resolves IDs or paths against live work.
  historical?:boolean;
  store: KaxStore; run: Extract<TranscriptDisplayItem, {kind:"tool_run"}>;
}) {
  const { store, run } = props;
  const first = run.calls[0];
  const summary = computed(() => summarizeRun(run.calls.map(c => part(c, run.results[c.toolCallId || c.id]))));
  const grouped = () => summary().count > 1;
  const { open } = disclosureFor(first);
  const active = () => !props.historical && run.turn !== "settled";
  const inFlight = () => active() && summary().inFlight;
  const expanded = () => open() ?? (active() && run.latest && (run.turn === "running" || inFlight()));
  const heading = () => toolRunLabel(summary(), inFlight(),sessionCatalog(store.settings().locale).tool);
  return (
    <View testID={`tool-run-group-${first.id}`} class="w-full">
      {grouped() ? (
        <Button testID={`tool-run-toggle-${first.id}`} accessibilityLabel={heading()} accessibilityState={{expanded:expanded()}}
          class="group w-full h-6 px-1 rounded-sm hover:bg-accent/60 flex-row items-center gap-1.5"
          onPress={() => open.set(!expanded())}>
          <Icon name={inFlight() ? "loader" : summary().allShell ? "squareTerminal" : "layers"} size={14} />
          <Text class="text-muted-foreground text-xs min-w-0 shrink truncate group-hover:text-foreground">
            {heading().split(/(\d+)/).map(p => /^\d+$/.test(p) ? <Text class="text-primary-ink font-medium">{p}</Text> : p)}
          </Text>
          {summary().failed ? <Text class="text-destructive text-xs hidden group-hover:flex group-focus-visible:flex">· {sessionCatalog(store.settings().locale).round.someFailed}</Text> : null}
          <View class={summary().allShell ? "opacity-60 group-hover:opacity-100" : "hidden group-hover:flex group-focus-visible:flex"}>
            <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={14} />
          </View>
        </Button>
      ) : null}
      {!grouped() || expanded() ? run.calls.flatMap(call => toolSteps(call, run.results[call.toolCallId || call.id])).map(({entry: c, result}) => (
        <QuietToolCallRow historical={props.historical} store={store} entry={c} result={result} active={active}
          expanded={disclosureFor(c).details}
          toggle={() => disclosureFor(c).details.update(prev => !prev)} />
      )) : null}
    </View>
  );
}

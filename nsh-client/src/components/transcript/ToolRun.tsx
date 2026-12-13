import { computed, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import {
  describeTool, formatDuration, headerTarget, isLongOutput, OUTPUT_CAP_CHARS, OUTPUT_CAP_LINES,
  runGroups, shellParameters, summarizeRun, toolOutcome, type ToolKind, type ToolDescription,
} from "../../../../packages/client/src/components/transcript/tool-kind";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { FONT_MONO } from "../../fonts";
import { toolSteps } from "../../toolSteps";
import type { KaxStore } from "../../store";
import type { ToolResultDetail } from "../../transcript";
import type { TranscriptEntry } from "../../types";
import { Icon, type IconName } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const labels = session.tool;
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

export function describeToolCall(entry: TranscriptEntry, result?: ToolResultDetail) {
  const raw = part(entry, result);
  const desc = describeTool(raw.toolName, parseArgs(entry.text), raw.providerMetadata, raw.result);
  return { ...desc, verb: labels.verb[desc.verb] };
}

export function toolRunLabel(summary: ReturnType<typeof summarizeRun>, running: boolean) {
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

function CappedText(props: { entry: TranscriptEntry; text: string; output?: boolean }) {
  const state = disclosureFor(props.entry);
  const full = props.output ? state.output : state.input;
  const long = () => isLongOutput(props.text);
  return (
    <View class="gap-1">
      <Text style={{ fontFamily: FONT_MONO }} class="text-muted-foreground text-xs leading-4">
        {long() && !full() ? props.text.slice(0, OUTPUT_CAP_CHARS).split("\n").slice(0, OUTPUT_CAP_LINES).join("\n") + "…" : props.text}
      </Text>
      {long() ? (
        <Button testID={`tool-${props.output ? "output" : "input"}-${props.entry.id}`} class="self-start" onPress={() => full.update(v => !v)}>
          <Text class="text-muted-foreground text-[11px] hover:text-foreground">{full() ? labels.showLessOutput : props.output ? labels.showFullOutput : "Show full input"}</Text>
        </Button>
      ) : null}
    </View>
  );
}

function QuietToolCallRow(props: {
  store: KaxStore; entry: TranscriptEntry; result?: ToolResultDetail; active: () => boolean; expanded: () => boolean; toggle: () => void;
}) {
  const { store, entry, result } = props;
  const { expanded } = props;
  const raw = part(entry, result);
  const args = parseArgs(entry.text);
  const desc = describeTool(raw.toolName, args, raw.providerMetadata, raw.result);
  const outcome = toolOutcome(desc.kind, raw.result, raw.isError, raw.providerMetadata, raw.toolName);
  const running = () => props.active() && outcome.running;
  const duration = formatDuration(outcome.durationMs);
  const verdict = outcome.exitCode !== undefined ? `Exit code ${outcome.exitCode}` : outcome.failed ? labels.failed : "";
  const params = desc.command ? shellParameters(args) : args;
  const input = typeof params === "string" ? params : JSON.stringify(params, null, 2);
  const shell = desc.kind === "shell";
  const file = entry.filePath ?? desc.filePath;
  const header = (activity: ToolDescription) => {
    if (activity.title) return activity.title;
    if (expanded() && activity.verb === "ran" && !activity.script) {
      return running() ? labels.runningCommand : duration ? labels.ranCommandIn.replace("{{duration}}", duration) : labels.ranCommand;
    }
    return (running() ? labels.verbRunning : labels.verb)[activity.verb];
  };
  return (
    <View testID={`tool-row-${entry.id}`} class="w-full">
      <View class="flex-row items-center gap-1">
        <Button testID={`tool-toggle-${entry.id}`}
          class="group flex-1 py-0.5 px-1 rounded-sm hover:bg-accent/60"
          onPress={props.toggle}>
          {(desc.activities ?? [desc]).map((activity, i) => (
            <View class="flex-row items-center gap-1.5 h-5">
              <Icon name={running() && !i ? "loader" : icons[activity.kind]} size={14} />
              <Text class="text-foreground/80 text-xs min-w-0 shrink truncate">{header(activity)}</Text>
              {headerTarget(activity) && !(expanded() && activity.verb === "ran" && !activity.script) ? (
                <View class="min-w-0 shrink" tooltip={activity.filePath ? (
                  <Tooltip placement="top" class={TOOLTIP_CLASS}>
                    <View selectable><Text class="text-popover-foreground text-xs max-w-[420px]">{activity.filePath}</Text></View>
                  </Tooltip>
                ) : undefined}>
                  <Text class="text-muted-foreground text-xs truncate group-hover:text-foreground">{headerTarget(activity)}</Text>
                </View>
              ) : null}
              {!i && outcome.failed ? (
                <Text class="text-destructive text-[11px] opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">{verdict}</Text>
              ) : null}
              {!i && duration && !(expanded() && shell) ? (
                <Text class="text-muted-foreground text-[11px] opacity-70">{duration}</Text>
              ) : null}
              {!i ? (
                <View class="opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
                  <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={14} />
                </View>
              ) : null}
            </View>
          ))}
        </Button>
        {file ? (
          <Button testID={`tool-open-file-${entry.id}`} accessibilityLabel={`Open ${file}`}
            tooltip={<Tooltip placement="top" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{file}</Text></Tooltip>}
            class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
            onPress={() => void store.openFileInReference(file, entry.fileLine)}>
            <Icon name="split" size={14} />
          </Button>
        ) : null}
      </View>
      {expanded() ? (
        <View selectable class="group mt-1 mb-1.5 px-3 py-2 rounded-md bg-muted/40 border border-border gap-2">
          <Text class="text-muted-foreground text-[11px] font-medium">{shell && !desc.script && !desc.activities ? labels.shell : raw.toolName}</Text>
          <Text class="text-muted-foreground text-[11px] font-medium">{shell ? labels.agentInput : labels.input}</Text>
          {desc.command ? <Text style={{fontFamily: FONT_MONO}} class="text-foreground text-xs leading-4">{`$ ${desc.command}`}</Text> : null}
          {input ? <CappedText entry={entry} text={input} /> : null}
          {result ? (
            <View class="pt-2 border-t border-border/60 gap-2">
              <Text class="text-muted-foreground text-[11px] font-medium">{shell && !desc.script ? labels.cliOutput : labels.output}</Text>
              {result.batch === "combined" ? <Text class="text-muted-foreground text-xs italic">{labels.combinedOutput}</Text> : null}
              <CappedText entry={entry} text={result.batch === "shared" ? labels.sharedOutput : outcome.output || labels.noOutput} output />
            </View>
          ) : null}
          {duration || verdict || running() ? (
            <View class="flex-row items-center justify-end gap-2">
              {duration ? <Text class="text-muted-foreground text-[11px]">{duration}</Text> : null}
              <Text class={outcome.failed ? "text-destructive text-[11px] opacity-0 group-hover:opacity-100" : "text-muted-foreground text-[11px]"}>{running() ? labels.running : verdict}</Text>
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
  return { open: signal<boolean | null>(null), details: signal(false), input: signal(false), output: signal(false) };
}
const disclosures = new WeakMap<object, ReturnType<typeof disclosure>>();

function disclosureFor(entry: TranscriptEntry) {
  const key = entry.disclosureKey ?? entry;
  const state = disclosures.get(key) ?? disclosure();
  disclosures.set(key, state);
  return state;
}

export function ToolRunBlock(props: {
  store: KaxStore; calls: () => TranscriptEntry[]; results: () => Record<string, ToolResultDetail>;
}) {
  const { store, calls, results } = props;
  const first = calls()[0];
  const summary = computed(() => summarizeRun(calls().map(c => part(c, results()[c.toolCallId || c.id]))));
  const grouped = () => summary().count > 1;
  const { open } = disclosureFor(first);
  const latest = () => store.activeTranscriptDisplay().items.findLast(row =>
    row.kind === "tool_run" || (row.kind === "entry" && (row.entry.kind === "assistant" || row.entry.kind === "user"))
  )?.id === `run-${first.id}`;
  const active = () => latest() && !!store.activeTranscript().activity;
  const expanded = () => open() ?? active();
  const heading = () => toolRunLabel(summary(), active() && summary().inFlight);
  return (
    <View testID={`tool-run-group-${first.id}`} class="w-full">
      {grouped() ? (
        <Button testID={`tool-run-toggle-${first.id}`} accessibilityLabel={heading()}
          class="group w-full h-6 px-1 rounded-sm hover:bg-accent/60 flex-row items-center gap-1.5"
          onPress={() => open.set(!expanded())}>
          <Icon name={active() && summary().inFlight ? "loader" : summary().allShell ? "squareTerminal" : "layers"} size={14} />
          <Text class="text-muted-foreground text-xs truncate group-hover:text-foreground">
            {heading().split(/(\d+)/).map(p => /^\d+$/.test(p) ? <Text class="text-primary-ink font-medium">{p}</Text> : p)}
          </Text>
          {summary().failed ? <Text class="text-destructive text-xs opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">· some failed</Text> : null}
          <View class={summary().allShell ? "opacity-60 group-hover:opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"}>
            <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={14} />
          </View>
        </Button>
      ) : null}
      {!grouped() || expanded() ? calls().flatMap(call => toolSteps(call, results()[call.toolCallId || call.id])).map(({entry: c, result}) => (
        <QuietToolCallRow store={store} entry={c} result={result} active={active}
          expanded={disclosureFor(c).details}
          toggle={() => disclosureFor(c).details.update(prev => !prev)} />
      )) : null}
    </View>
  );
}

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  FilePenLine,
  FileText,
  Globe,
  LoaderCircle,
  Plug,
  Search,
  SquareTerminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "../ui/focus.js";
import { UNKNOWN_TOOL_NAME } from "./convert.js";
import { FileLink, LinkedPaths } from "./fileLinks.js";
import { trustedFileRef } from "./filePaths.js";
import {
  describeTool,
  formatDuration,
  headerTarget,
  isLongOutput,
  shellParameters,
  toolOutcome,
  type ToolKind,
} from "./tool-kind.js";
import { outputLines } from "./tool-line.js";
import { codexExecCalls, codexExecResults, mergeCodexPollResults } from "./codexExec.js";
import { codexExecOperations, commandMetadata } from "./codexCommands.js";
import { useToolRowExtensions, type ToolCallView } from "./toolRowSlots.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { useRoundState } from "./Round.js";
import { partAttachments } from "./turnImages.js";
import { FileToolCall } from "../diff/FileToolCall.js";
import { editsOfToolCall, isEditToolName } from "../../diff/fileEdits.js";
import { FilePathTooltip } from "../ui/tooltip.js";
import { CommandCode } from "../diff/CommandCode.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";

/**
 * One tool call: a quiet header line, and a card underneath it when opened (#1029).
 *
 * # The shape, and where it departs from the reference
 *
 * Codex's desktop app draws each call as one muted line — a terminal icon, `Ran <command>…`, a
 * chevron — and opens it into a "Shell" card holding `$ command`, the output, and `Exit code N`.
 * That is the shape here, with the one change the owner asked for: **nothing scrolls sideways.**
 * Codex cuts long output lines at the card's edge and hangs a horizontal scrollbar under them, so the
 * end of a stderr line — usually the part that says what went wrong — is off screen. Every block in
 * this card wraps (`pre-wrap` keeps the indentation, `overflow-wrap: anywhere` breaks an unbroken
 * token such as a path or base64). CLI output scrolls vertically within a compact region.
 *
 * # Colour and type (#1064)
 *
 * A failure is red **only in its exit code** (the header's "Exit code 1" and the footer's verdict).
 * The verb, the command, the icon and the card keep their success styling, so a failed row reads as a
 * row with a red verdict, not as a red row. The whole header line is one font, the UI's sans: the
 * target is not `font-mono` there. Monospace is for the card's contents only.
 *
 * Truncation happens in exactly one place, the **collapsed header**, where a line is one line by
 * design. File names have a path tooltip; the opened card shows the full command.
 *
 * # Two slots
 *
 * Other features draw on a call through `toolRowSlots.tsx` rather than by editing this file: a
 * `Body` inside the open card, between the input and the output, and `HeaderActions` on the header
 * line, outside the toggle. See that file.
 *
 * # What is kept from the version this replaces
 *
 * - `data-tool-call={toolName}` is still the handle tests find a call by, absent on an orphan.
 * - An **orphan** (a result whose call never arrived) still collapses behind its own header row
 *   ("Output") without inventing a tool name; no tool detail card ever expands automatically.
 * - The card is **unmounted** when closed, so a closed call costs one row of DOM.
 * - `useAnchoredToggle` holds the header still while a kilobyte of output unfolds beneath it.
 */
interface ToolCallProps {
  toolName: string;
  toolCallId?: string;
  argsText: string;
  result?: unknown;
  isError?: boolean;
  providerMetadata?: unknown;
}

export function TranscriptToolCall(props: ToolCallProps) {
  const args = useMemo(() => parseArgs(props.argsText), [props.argsText]);
  const parsedCalls = useMemo(() => props.toolName === "exec" || props.toolName === "functions.exec"
    ? codexExecCalls(args) : [], [props.toolName, args]);
  const calls = useMemo(() => props.toolName === "exec" || props.toolName === "functions.exec"
    ? codexExecOperations(args, props.providerMetadata).filter((call) => call.name.replace(/^functions\./u, "") !== "write_stdin")
    : [], [props.toolName, args, props.providerMetadata]);
  const results = useMemo(() => {
    if (parsedCalls.length < 2) return [];
    const decoded = codexExecResults(props.result, parsedCalls.length, parsedCalls.every((call, index) => call.outputIndex === index));
    return mergeCodexPollResults(parsedCalls, decoded);
  }, [props.result, parsedCalls]);
  const single = calls.length === 1 ? calls[0] : undefined;
  if (single && parsedCalls.length === 1 && /^(?:functions\.)?view_image$/u.test(single.name)) {
    return <ToolCallRow {...props} toolName="view_image" argsText={JSON.stringify(single.input) ?? ""} />;
  }
  if (single && parsedCalls.length === 1 && isEditToolName(single.name.replace(/^functions\./u, ""))
    && editsOfToolCall(props.toolCallId ?? "", single.name.replace(/^functions\./u, ""), single.input).length > 0) return <ToolCallRow {...props}
    toolName={single.name.replace(/^functions\./u, "")} argsText={JSON.stringify(single.input) ?? ""} batchInput={inputText(args) ?? props.argsText} />;
  if (calls.length === 0 || (calls.length === 1 && parsedCalls.length < 2 && !single?.execution)) return <ToolCallRow {...props} />;
  const rawInput = typeof args === "object" && args !== null && "input" in args ? args.input : args;
  const needsOutput = (call: typeof calls[number]) => call.execution === undefined && results[call.resultIndex] === undefined;
  const nonEditIndex = calls.findIndex((call) => needsOutput(call) && !isEditToolName(call.name.replace(/^functions\./u, "")));
  const fallbackIndex = nonEditIndex >= 0 ? nonEditIndex : calls.findIndex(needsOutput);
  return <div data-tool-call={props.toolName} data-codex-batch className="w-full min-w-0">
    {calls.map((call, index) => <ToolCallRow key={call.execution?.id ?? call.resultIndex} toolName={call.name}
      argsText={JSON.stringify(call.input) ?? ""}
      toolCallId={call.execution?.id ?? (props.toolCallId ? `${props.toolCallId}:${call.resultIndex}` : undefined)}
      result={call.execution?.output ?? results[call.resultIndex]?.result ?? (props.result === undefined ? undefined : "")}
      isError={call.execution?.isError ?? results[call.resultIndex]?.isError}
      providerMetadata={call.execution ? commandMetadata(call.execution) : undefined}
      sharedOutput={!call.execution && results[call.resultIndex] === undefined && props.result !== undefined}
      batchInput={index === fallbackIndex ? inputText(rawInput) ?? props.argsText : undefined}
      batchOutput={index === fallbackIndex && props.result !== undefined
        ? toolOutcome("other", props.result, props.isError, props.providerMetadata) : undefined} />)}
  </div>;
}

function ToolCallRow({
  toolName,
  toolCallId,
  argsText,
  result,
  isError,
  providerMetadata,
  sharedOutput = false,
  batchInput,
  batchOutput,
}: ToolCallProps & { sharedOutput?: boolean; batchInput?: string; batchOutput?: ReturnType<typeof toolOutcome> }) {
  const t = useT();
  const round = useRoundState();
  const [open, setOpen] = useState(false);
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  const orphan = isOrphan(providerMetadata) && toolName === UNKNOWN_TOOL_NAME;

  const args = useMemo(() => parseArgs(argsText), [argsText]);
  const description = useMemo(() => describeTool(toolName, args, providerMetadata, result), [toolName, args, providerMetadata, result]);
  const outcome = useMemo(
    () => toolOutcome(description.activities ? "other" : description.kind, result, isError, providerMetadata, toolName),
    [description, result, isError, providerMetadata, toolName],
  );
  const { failed, exitCode, durationMs, output } = outcome;
  const unresolved = outcome.running && round.settled === true && !round.running;
  const running = outcome.running && !unresolved;
  const command = description.command;
  const cli = command !== undefined && !description.script && !description.activities;
  const language = toolName === "PowerShell" ? "powershell" : "shellscript";

  const attachments = useMemo(() => partAttachments(providerMetadata), [providerMetadata]);
  const view: ToolCallView = useMemo(
    () => ({
      ...(toolCallId ? { toolCallId } : {}),
      toolName,
      kind: description.activities ? "other" : description.kind,
      input: args,
      result,
      sharedOutput,
      ...(!description.activities && description.filePath ? { filePath: description.filePath } : {}),
      output,
      running,
      failed,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(cli && !running && !unresolved ? { commandPreview: {
        command, language, output, failed, sharedOutput,
        ...(batchOutput?.output ? { combinedOutput: batchOutput.output } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      } } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    }),
    [toolCallId, toolName, description, args, result, sharedOutput, output, running, failed, exitCode, attachments, cli, unresolved, command, language, batchOutput],
  );
  const extensions = useToolRowExtensions(view);
  // A link only where the vendor's schema says the value is a path; `trustedFileRef` refuses one it
  // cannot resolve, and then the card names no file rather than linking to a guess.
  const fileRef = useMemo(
    () => (description.filePath === undefined || (description.activities?.length ?? 0) > 1 ? undefined : trustedFileRef(description.filePath)),
    [description],
  );

  // The command *is* a shell call's input, drawn as `$ command`; the JSON under it carries only the
  // other parameters (`workdir`, `timeout`, …), so nothing the old block showed is lost.
  const inputFields = typeof args === "object" && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
  const rawInput = description.activities && inputFields && Object.keys(inputFields).length === 1 && typeof inputFields.input === "string" ? inputFields.input : args;
  const input = description.command !== undefined ? inputText(shellParameters(args)) : inputText(rawInput);
  const hidesInput = !description.activities && extensions.some((extension) => extension.Body !== undefined && extension.replacesInput === true);
  const hasBody =
    description.command !== undefined ||
    input !== undefined ||
    output.length > 0 ||
    extensions.some((extension) => extension.Body !== undefined) ||
    !running;
  // Tool detail frames never auto-expand; the reader always opens a call explicitly.
  const shown = open;

  const activities = description.activities ?? [description];
  const duration = running ? undefined : formatDuration(durationMs);
  const status = running
    ? t("session.transcript.toolRunning")
    : sharedOutput || unresolved ? t("session.tool.finished") : failed
      ? t("session.transcript.toolFailed")
      : t("session.transcript.toolOk");
  const failure = failed ? (exitCode !== undefined ? t("session.tool.exitCode", { code: exitCode }) : t("session.tool.failed")) : undefined;
  const state = running ? "running" : sharedOutput || unresolved ? "finished" : failed ? "failed" : "ok";

  const headerActions = extensions.filter((extension) => extension.HeaderActions !== undefined);

  const headerContent = orphan ? (
    <>
      <span className="sr-only">{`${status}: `}</span>
      <span data-tool-activity-row className="flex w-full min-w-0 items-center gap-1.5">
        <KindIcon kind="other" running={false} />
        <span data-tool-activity="other" className="shrink-0 text-foreground/80">
          {t("session.tool.output")}
        </span>
        {failure === undefined ? null : (
          <span data-tool-failed className="hidden shrink-0 text-destructive group-hover/tool-toggle:inline group-focus-visible/tool-toggle:inline">{failure}</span>
        )}
        {duration === undefined ? null : (
          <span className="shrink-0 text-2xs tabular-nums opacity-70">{duration}</span>
        )}
        {!hasBody ? null : <ChevronDown role="presentation" data-tool-chevron className={cn("hidden h-3.5 w-3.5 shrink-0 opacity-60 group-hover/tool-toggle:block group-focus-visible/tool-toggle:block", open ? undefined : "-rotate-90")} />}
      </span>
    </>
  ) : (
    <>
      <span className="sr-only">{`${status}: `}</span>
      {activities.map((activity, index) => (
        <span key={index} data-tool-activity-row className="flex w-full min-w-0 items-center gap-1.5">
          <KindIcon kind={activity.kind} running={running && index === 0} />
          <span data-tool-activity={activity.kind} className={cn("text-foreground/80", activity.title ? "min-w-0 truncate" : "shrink-0")}>
            {activity.title ?? (open && activity.verb === "ran" && !activity.script
              ? t(running ? "session.tool.runningCommand" : duration ? "session.tool.ranCommandIn" : "session.tool.ranCommand", { duration })
              : t(`session.tool.${running ? "verbRunning" : "verb"}.${activity.verb}` as MessageKey))}
          </span>
          {headerTarget(activity) === undefined || (open && activity.verb === "ran" && !activity.script) ? null : (
            activity.filePath === undefined ? <span data-tool-target className="min-w-0 truncate">{headerTarget(activity)}</span>
              : <FilePathTooltip label={activity.filePath} anchorClassName="min-w-0"><span data-tool-target className="truncate">{headerTarget(activity)}</span></FilePathTooltip>
          )}
          {index !== 0 ? null : <>
            {/* Keep the wrapper's verdict outside the truncated target. */}
            {failure === undefined ? null : (
              <span data-tool-failed className="hidden shrink-0 text-destructive group-hover/tool-toggle:inline group-focus-visible/tool-toggle:inline">{failure}</span>
            )}
            {duration === undefined || (open && activity.verb === "ran" && !activity.script) ? null : (
              <span className="shrink-0 text-2xs tabular-nums opacity-70">{duration}</span>
            )}
            {!hasBody ? null : <ChevronDown role="presentation" data-tool-chevron className={cn("hidden h-3.5 w-3.5 shrink-0 opacity-60 group-hover/tool-toggle:block group-focus-visible/tool-toggle:block", open ? undefined : "-rotate-90")} />}
          </>}
        </span>
      ))}
    </>
  );

  const row = (
    <div
      data-tool-call={orphan ? undefined : toolName}
      data-tool-kind={description.kind}
      data-tool-state={state}
      // No indent of its own: every call is drawn inside a `ToolRun`, which carries the measure, so a
      // lone call and a grouped one share one left edge — and that edge is the agent's prose since
      // #1094. The four pixels to the icon come from the button's own `px-1` below. `min-w-0` so a
      // flex parent is never widened by a long unbroken target.
      className="w-full min-w-0 text-xs leading-relaxed"
    >
      <div className="flex w-full min-w-0 items-center gap-1">
        {hasBody ? (
          <button
            type="button"
            data-tool-toggle={open}
            aria-expanded={open}
            ref={anchor.ref}
            onClick={() => anchor.hold(() => setOpen((was) => !was))}
            className={cn(
              "group/tool-toggle flex min-w-0 flex-1 flex-col items-start rounded-sm px-1 py-0.5 text-left text-muted-foreground",
              "hover:bg-accent/60 hover:text-foreground",
              FOCUS_RING_ROW,
            )}
          >
            {headerContent}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col items-start px-1 py-0.5 text-muted-foreground">{headerContent}</div>
        )}
        {headerActions.length === 0 ? null : (
          <div data-tool-header-actions className="flex shrink-0 items-center gap-0.5">
            {headerActions.map((extension) => {
              const Actions = extension.HeaderActions!;
              return <Actions key={extension.id} call={view} />;
            })}
          </div>
        )}
      </div>
      {hasBody ? <DisclosureBody open={shown}>
        <div
          data-tool-card
          className="group/tool-card mb-1.5 mt-1 min-w-0 overflow-hidden rounded-md border border-border bg-muted/40"
        >
          <div className="flex min-w-0 items-baseline gap-2 px-3 pt-2 text-2xs text-muted-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere] font-medium">{orphan ? t("session.tool.output") : description.kind === "shell" && !description.activities && !description.script ? t("session.tool.shell") : toolName}</span>
            {fileRef === undefined ? null : (
              <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
                {/* The tool's own `file_path`, so this is the file the call acted on and not a
                    reading of prose — `unverified` records why it links without a stat. */}
                <FileLink target={fileRef} unverified>
                  {description.filePath}
                </FileLink>
              </span>
            )}
          </div>
          <div className="min-w-0 space-y-2 px-3 py-2 font-mono text-xs">
            {description.command === undefined && (input === undefined || hidesInput) ? null : <section data-tool-input className="space-y-2">
              <h4 className="font-sans text-2xs font-medium text-muted-foreground">{t(description.kind === "shell" ? "session.tool.agentInput" : "session.tool.input")}</h4>
              {command === undefined ? null : <CommandCode command={command} language={language} className="text-foreground" />}
              {input === undefined || hidesInput ? null : <>
                {description.command === undefined ? null : <h5 className="font-sans text-2xs text-muted-foreground">{t("session.tool.arguments")}</h5>}
                <CappedBlock text={input} className="text-muted-foreground" />
              </>}
            </section>}
            {extensions.map((extension) => {
              const Body = extension.Body;
              return Body === undefined ? null : <Body key={extension.id} call={view} />;
            })}
            {batchInput === undefined ? null : <CappedBlock text={batchInput} className="text-muted-foreground" />}
            {batchOutput === undefined ? null : <div data-tool-combined-output className="space-y-2">
              <p className="font-sans italic text-muted-foreground">{t("session.tool.combinedOutput")}</p>
              {batchOutput.output.length === 0 ? null : <CappedBlock text={batchOutput.output} linked scrollable className="text-muted-foreground" />}
              {batchOutput.failed ? <span className="text-destructive opacity-0 group-hover/tool-card:opacity-100">{t("session.tool.failed")}</span> : null}
            </div>}
            {output.length === 0 && (running || unresolved || batchOutput !== undefined) ? null : <section data-tool-result className="space-y-2 border-t border-border/60 pt-2">
              <h4 className="font-sans text-2xs font-medium text-muted-foreground">{t(description.kind === "shell" && !description.script ? "session.tool.cliOutput" : "session.tool.output")}</h4>
              {output.length > 0 ? <CappedBlock text={output} linked scrollable={cli} label={cli ? t("session.tool.cliOutput") : undefined} className="text-muted-foreground" />
                : <p className="font-sans italic text-muted-foreground">{t(sharedOutput ? "session.tool.sharedOutput" : "session.tool.noOutput")}</p>}
            </section>}
          </div>
          <CardFooter running={running} failure={failure} exitCode={exitCode} duration={description.verb === "ran" ? undefined : duration} />
        </div>
      </DisclosureBody> : null}
    </div>
  );
  return !orphan && extensions.some((extension) => extension.id === "diff" || extension.id === "diff-write")
    ? <FileToolCall call={view} fallback={row}
      extras={extensions.filter((extension) => extension.id !== "diff" && extension.id !== "diff-write")}
      batchFailure={batchOutput?.failed ? batchOutput.output || t("session.tool.failed") : undefined} /> : row;
}

/**
 * The fade over a clipped block's last lines, so a fold reads as a fold and not as the end. Only ever
 * applied to a box that is measured as cut; the token word goes through `black` rather than a design
 * token because a mask is an alpha channel, not a colour - it must be opaque where the text is.
 */
const MASK_FADE = "[mask-image:linear-gradient(to_bottom,black_75%,transparent)]";

/** The card's last line: the verdict and the time, right-aligned as Codex draws "Exit code 1". */
function CardFooter({
  running,
  failure,
  exitCode,
  duration,
}: {
  running: boolean;
  failure: string | undefined;
  exitCode: number | undefined;
  duration: string | undefined;
}) {
  const t = useT();
  const verdict = running
    ? t("session.tool.running")
    : failure ?? (exitCode !== undefined ? t("session.tool.exitCode", { code: exitCode }) : undefined);
  if (verdict === undefined && duration === undefined) return null;
  return (
    <div data-tool-footer className="flex items-center justify-end gap-2 px-3 pb-2 text-2xs text-muted-foreground">
      {duration === undefined ? null : <span className="tabular-nums">{duration}</span>}
      {verdict === undefined ? null : (
        <span data-tool-exit className={cn(failure !== undefined && "font-medium text-destructive opacity-0 group-hover/tool-card:opacity-100")}>
          {verdict}
        </span>
      )}
    </div>
  );
}

/**
 * Wrapped output. CLI output stays bounded and scrollable; other output retains the older fold.
 *
 * CLI output is capped at a compact height so a large command cannot dominate an expanded row. The
 * output itself owns the scroll, while input and non-CLI payloads keep their existing fold behavior.
 *
 * The fold is applied in CSS, because a dozen short lines can still wrap into forty on a narrow pane;
 * the *control* appears when the text is long by count (what jsdom can check) or when the clipped box
 * measurably overflows. Unfolded the block takes `overflow-clip`, not `hidden`: it carries no height
 * cap, so there is nothing to clip, and `clip` - unlike `hidden` - neither creates a scroll container
 * nor makes the element a focus target for a screen reader wandering its overflow. Both states are
 * therefore "not a scroll box", which is what the wheel test asserts.
 */
export function CappedBlock({
  text,
  label,
  linked = false,
  scrollable = false,
  className,
}: {
  text: string;
  label?: string;
  linked?: boolean;
  scrollable?: boolean;
  className?: string;
}) {
  const t = useT();
  const [full, setFull] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  /*
    Whether the folded box really overflows, measured. The count below is what jsdom can see, but a
    single 1,500-character line wraps past the fold in a narrow pane without being "long" by count,
    and a fold with no control to lift it would hide the rest outright.

    The effect below returns early while the block is unfolded, and that is load-bearing rather than
    an optimisation: measuring again there would measure the box we just uncapped, read back as
    "fits", and take the control out from under the pointer that just used it - stranding a block that
    is only "long" by measurement. The last *folded* reading is the one that stands.
  */
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const node = box.current;
    if (!node || full || scrollable) return undefined;
    const measure = (): void => setOverflows(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [full, text, scrollable]);
  const long = !scrollable && (isLongOutput(text) || overflows);
  const folded = long && !full;
  const lines = useMemo(() => outputLines(text), [text]);
  return (
    <div className="min-w-0">
      <div
        ref={box}
        data-tool-output
        data-tool-output-folded={folded ? "" : undefined}
        role={label === undefined && !scrollable ? undefined : "region"}
        aria-label={label ?? (scrollable ? t("session.tool.output") : undefined)}
        tabIndex={scrollable ? 0 : undefined}
        data-cli-output={scrollable ? "" : undefined}
        className={cn(
          scrollable ? "min-w-0 max-w-full whitespace-pre rounded-sm overflow-x-auto overflow-y-auto scrollbar-monaco" : "min-w-0 whitespace-pre-wrap rounded-sm [overflow-wrap:anywhere]",
          // CLI output is deliberately a small inner scroll region; other blocks retain the
          // fade-and-toggle behavior and do not steal the transcript's wheel.
          scrollable ? "max-h-40" : full ? "overflow-clip" : cn("max-h-64 overflow-hidden", overflows && MASK_FADE),
          className,
        )}
      >
        {/* Line by line so each gets `LinkedPaths`, the grammar the prose uses: grep hits and `ls`
            output are where most of a transcript's paths are. `outputLines` drops a trailing newline
            and a stray `\r`. */}
        {linked
          ? lines.map((line, index) => (
              <Fragment key={index}>
                {index > 0 ? "\n" : null}
                <LinkedPaths text={line} />
              </Fragment>
            ))
          : lines.join("\n")}
      </div>
      {long ? (
        <button
          type="button"
          data-tool-output-toggle
          data-tool-toggle={full}
          aria-expanded={label === undefined ? undefined : full}
          onClick={() => setFull((was) => !was)}
          className={cn("mt-1 rounded-sm font-sans text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline", FOCUS_RING)}
        >
          {full ? t("session.tool.showLessOutput") : t("session.tool.showFullOutput")}
        </button>
      ) : null}
    </div>
  );
}

const KIND_ICONS: Record<ToolKind, LucideIcon> = {
  shell: SquareTerminal,
  read: FileText,
  edit: FilePenLine,
  search: Search,
  web: Globe,
  mcp: Plug,
  agent: Bot,
  other: Wrench,
};

/**
 * The kind's icon, or a spinner while the call is in flight. Decorative: the status is in words, and
 * a failure's colour is the exit code's alone (#1064), so the icon looks the same either way.
 */
export function KindIcon({ kind, running }: { kind: ToolKind; running: boolean }) {
  if (running) {
    return (
      <LoaderCircle
        role="presentation"
        data-tool-spinner
        className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
      />
    );
  }
  const Icon = KIND_ICONS[kind];
  return <Icon role="presentation" className="h-3.5 w-3.5 shrink-0 opacity-80" />;
}

function isOrphan(providerMetadata: unknown): boolean {
  const cadre = (providerMetadata as { cadre?: { orphanResult?: unknown } } | undefined)?.cadre;
  return cadre?.orphanResult === true;
}

/**
 * `argsText` rather than `args`: the converter writes the raw input verbatim, while `args` is a
 * *partial* parse the library coerces to `{}` for a non-object input.
 */
function parseArgs(argsText: string): unknown {
  if (argsText.length === 0) return undefined;
  try {
    return JSON.parse(argsText) as unknown;
  } catch {
    return argsText;
  }
}

/** The input as text to show: a string verbatim (an `apply_patch` body), anything else as JSON. */
function inputText(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value.length === 0 ? undefined : value;
  if (Array.isArray(value) ? value.length === 0 : typeof value === "object" && Object.keys(value).length === 0) {
    return undefined;
  }
  const json = JSON.stringify(value, null, 2);
  return typeof json === "string" ? json : undefined;
}

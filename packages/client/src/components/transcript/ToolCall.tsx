import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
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
import { useToolRowExtensions, type ToolCallView } from "./toolRowSlots.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";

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
 * token such as a path or base64), and long output is bounded *vertically* instead: a height cap
 * with its own scroll, and a "Show full output" control that lifts it.
 *
 * Truncation happens in exactly one place, the **collapsed header**, where a line is one line by
 * design. The whole target is on the header's `title` (hover) and in the card (open).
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
 * - An **orphan** (a result whose call never arrived) has no header, because drawing one would invent
 *   a call; its card is always open, or its output would be unreachable.
 * - The card is **unmounted** when closed, so a closed call costs one row of DOM, and
 *   `aria-controls` is set only while its referent exists.
 * - `useAnchoredToggle` holds the header still while a kilobyte of output unfolds beneath it.
 */
export function TranscriptToolCall({
  toolName,
  toolCallId,
  argsText,
  result,
  isError,
  providerMetadata,
}: {
  toolName: string;
  toolCallId?: string;
  argsText: string;
  result?: unknown;
  isError?: boolean;
  providerMetadata?: unknown;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  const orphan = isOrphan(providerMetadata) && toolName === UNKNOWN_TOOL_NAME;

  const args = useMemo(() => parseArgs(argsText), [argsText]);
  const description = useMemo(() => describeTool(toolName, args), [toolName, args]);
  const outcome = useMemo(
    () => toolOutcome(description.kind, result, isError, providerMetadata),
    [description.kind, result, isError, providerMetadata],
  );
  const { running, failed, exitCode, durationMs, output } = outcome;

  const view: ToolCallView = useMemo(
    () => ({
      ...(toolCallId ? { toolCallId } : {}),
      toolName,
      kind: description.kind,
      input: args,
      ...(description.filePath ? { filePath: description.filePath } : {}),
      output,
      running,
      failed,
      ...(exitCode !== undefined ? { exitCode } : {}),
    }),
    [toolCallId, toolName, description, args, output, running, failed, exitCode],
  );
  const extensions = useToolRowExtensions(view);
  // A link only where the vendor's schema says the value is a path; `trustedFileRef` refuses one it
  // cannot resolve, and then the card names no file rather than linking to a guess.
  const fileRef = useMemo(
    () => (description.filePath === undefined ? undefined : trustedFileRef(description.filePath)),
    [description.filePath],
  );

  // The command *is* a shell call's input, drawn as `$ command`; the JSON under it carries only the
  // other parameters (`workdir`, `timeout`, …), so nothing the old block showed is lost.
  const input = description.command !== undefined ? inputText(shellParameters(args)) : inputText(args);
  const hidesInput = extensions.some((extension) => extension.Body !== undefined && extension.replacesInput === true);
  const hasBody =
    description.command !== undefined ||
    input !== undefined ||
    output.length > 0 ||
    extensions.some((extension) => extension.Body !== undefined) ||
    !running;
  const shown = open || orphan;

  const verb = t(`session.tool.${running ? "verbRunning" : "verb"}.${description.verb}` as MessageKey);
  const target = headerTarget(description);
  const duration = running ? undefined : formatDuration(durationMs);
  const status = running
    ? t("session.transcript.toolRunning")
    : failed
      ? t("session.transcript.toolFailed")
      : t("session.transcript.toolOk");
  const failure = failed ? (exitCode !== undefined ? t("session.tool.exitCode", { code: exitCode }) : t("session.tool.failed")) : undefined;
  const state = running ? "running" : failed ? "failed" : "ok";

  const headerActions = extensions.filter((extension) => extension.HeaderActions !== undefined);

  const headerContent = (
    <>
      <KindIcon kind={description.kind} running={running} failed={failed} />
      <span className="sr-only">{`${status}: `}</span>
      <span className="shrink-0 text-foreground/80">{verb}</span>
      {target === undefined ? null : (
        <span data-tool-target className="min-w-0 truncate font-mono">
          {target}
        </span>
      )}
      {/* The failure in words, outside the truncated target, so a narrow pane cuts the command first
          and never leaves the colour as the only sign. `aria-hidden`: the `sr-only` status says it. */}
      {failure === undefined ? null : (
        <span aria-hidden data-tool-failed className="shrink-0 text-destructive">
          {failure}
        </span>
      )}
      {duration === undefined ? null : (
        <span aria-hidden className="shrink-0 text-2xs tabular-nums opacity-70">
          {duration}
        </span>
      )}
    </>
  );

  return (
    <div
      data-tool-call={orphan ? undefined : toolName}
      data-tool-kind={description.kind}
      data-tool-state={state}
      // No indent of its own: every call is drawn inside a `ToolRun`, which carries the `ml-2` and the
      // measure, so a lone call and a grouped one share one left edge. `min-w-0` so a flex parent is
      // never widened by a long unbroken target.
      className="w-full min-w-0 text-xs leading-relaxed"
    >
      {orphan ? null : (
        <div className="flex w-full min-w-0 items-center gap-1">
          {hasBody ? (
            <button
              type="button"
              aria-expanded={open}
              {...(open ? { "aria-controls": bodyId } : {})}
              ref={anchor.ref}
              // The whole line, untruncated, for the pointer. The card has it too, for everyone else.
              title={description.target === undefined ? verb : `${verb} ${description.target}`}
              onClick={() => anchor.hold(() => setOpen((was) => !was))}
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left text-muted-foreground",
                "hover:bg-accent/60 hover:text-foreground",
                failed && "text-destructive/90",
                FOCUS_RING_ROW,
              )}
            >
              {headerContent}
              {/* Right after the text, as Codex draws it, and the spacer after it keeps the whole line
                  the click target. */}
              <ChevronDown
                aria-hidden
                className={cn("h-3.5 w-3.5 shrink-0 opacity-60 transition-transform motion-reduce:transition-none", open ? undefined : "-rotate-90")}
              />
              <span aria-hidden className="flex-1" />
            </button>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-0.5 text-muted-foreground">{headerContent}</div>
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
      )}
      {hasBody && shown ? (
        <div
          id={bodyId}
          data-tool-card
          className={cn(
            "mb-1.5 mt-1 min-w-0 overflow-hidden rounded-md border bg-muted/40",
            failed ? "border-destructive/40" : "border-border",
          )}
        >
          <div className="flex min-w-0 items-baseline gap-2 px-3 pt-2 text-2xs text-muted-foreground">
            <span className="shrink-0 font-medium">{description.kind === "shell" ? t("session.tool.shell") : toolName}</span>
            {fileRef === undefined ? null : (
              <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
                <FileLink target={fileRef}>{description.filePath}</FileLink>
              </span>
            )}
          </div>
          <div className="min-w-0 space-y-2 px-3 py-2 font-mono text-xs">
            {description.command === undefined ? null : (
              <Wrapped className="text-foreground">{`$ ${description.command}`}</Wrapped>
            )}
            {input === undefined || hidesInput ? null : (
              <CappedBlock text={input} label={t("session.tool.input")} className="text-muted-foreground" />
            )}
            {extensions.map((extension) => {
              const Body = extension.Body;
              return Body === undefined ? null : <Body key={extension.id} call={view} />;
            })}
            {output.length > 0 ? (
              <CappedBlock
                text={output}
                label={t("session.tool.output")}
                linked
                className={failed ? "text-destructive" : "text-muted-foreground"}
              />
            ) : running ? null : (
              <p className="font-sans italic text-muted-foreground">{t("session.tool.noOutput")}</p>
            )}
          </div>
          <CardFooter running={running} failure={failure} exitCode={exitCode} duration={duration} />
        </div>
      ) : null}
    </div>
  );
}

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
        <span data-tool-exit className={cn(failure !== undefined && "font-medium text-destructive")}>
          {verdict}
        </span>
      )}
    </div>
  );
}

/**
 * A block that wraps rather than scrolling sideways. `pre-wrap` keeps a payload's indentation;
 * `overflow-wrap: anywhere` breaks an unbroken token (a path, a hash, base64) at the edge — the
 * `break-word` value would not, because it does not count toward a min-content width in a flex item.
 */
function Wrapped({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn("min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]", className)}>{children}</div>
  );
}

/**
 * Wrapped output under a height cap, with its own vertical scroll and a control that lifts the cap.
 *
 * The cap is always applied in CSS (`max-h-64`), because a dozen short lines can still wrap into
 * forty on a narrow pane; the *control* appears only when the text is long by count, which is the
 * part jsdom can check. `overflow-x-hidden` is belt and braces: with everything wrapping there is
 * nothing to scroll sideways, and the e2e wrap spec asserts it.
 *
 * Focusable while capped, because a scroll region a keyboard cannot reach is one it cannot read
 * (axe `scrollable-region-focusable`).
 */
function CappedBlock({
  text,
  label,
  linked = false,
  className,
}: {
  text: string;
  label: string;
  linked?: boolean;
  className?: string;
}) {
  const t = useT();
  const [full, setFull] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  /*
    Whether the capped box really overflows, measured. The count below is what jsdom can see, but a
    single 1,500-character line wraps past the cap in a narrow pane without being "long" by count, and
    a capped box with no control to lift the cap would leave only the inner scroll.
  */
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const node = box.current;
    if (!node || full) return undefined;
    const measure = (): void => setOverflows(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [full, text]);
  const long = isLongOutput(text) || overflows;
  const lines = useMemo(() => outputLines(text), [text]);
  return (
    <div className="min-w-0">
      <div
        ref={box}
        data-tool-output
        role="region"
        aria-label={label}
        tabIndex={full ? undefined : 0}
        className={cn(
          "min-w-0 overflow-x-hidden whitespace-pre-wrap rounded-sm [overflow-wrap:anywhere]",
          full ? undefined : "max-h-64 overflow-y-auto",
          FOCUS_RING,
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
          aria-expanded={full}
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

/** The kind's icon, or a spinner while the call is in flight. Decorative: the status is in words. */
export function KindIcon({ kind, running, failed = false }: { kind: ToolKind; running: boolean; failed?: boolean }) {
  if (running) {
    return (
      <LoaderCircle
        aria-hidden
        data-tool-spinner
        className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
      />
    );
  }
  const Icon = KIND_ICONS[kind];
  return <Icon aria-hidden className={cn("h-3.5 w-3.5 shrink-0", failed ? "text-destructive" : "opacity-80")} />;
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

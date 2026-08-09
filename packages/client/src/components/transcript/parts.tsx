import type { ReactNode } from "react";
import { useAuiState } from "@assistant-ui/react";
import type {
  DataMessagePartComponent,
  TextMessagePartComponent,
  ToolCallMessagePartProps,
} from "@assistant-ui/react";
import {
  DATA_PART,
  UNKNOWN_TOOL_NAME,
  type CadreApprovalResolvedData,
  type CadreAuthor,
  type CadreErrorData,
  type CadrePermissionRequestData,
  type CadreStatusData,
  type CadreTranscriptLineData,
  type CadreUnknownData,
} from "./convert.js";

/**
 * Renderers for every part the converter emits (spec §8.1).
 *
 * assistant-ui renders `text` and `tool-call` through slots and **everything else through
 * nothing at all**: a `data-*` part with no entry in `components.data.by_name` is silently
 * dropped, as is `metadata.custom.author`. So this file is not decoration - it is the other half
 * of `convert.ts`, and `DATA_COMPONENTS` is derived from `DATA_PART` rather than hand-keyed so a
 * new converter part type fails the build instead of vanishing from the transcript.
 *
 * The look is deliberately the old flat terminal log: one row per event, monospace, coloured by
 * kind, no bubbles or avatars. `@assistant-ui/react` ships no CSS, so nothing here fights a
 * stylesheet we do not use.
 */

/** `fromThreadMessageLike` strips the `data-` prefix; `by_name` matches the remainder. */
function partName(type: `data-${string}`): string {
  return type.slice("data-".length);
}

/** Longer payloads start collapsed. Same threshold the hand-written transcript used. */
const DETAIL_THRESHOLD = 200;

function isEmptyValue(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function prettyJson(value: unknown): string | undefined {
  if (isEmptyValue(value)) return undefined;
  const json = JSON.stringify(value, null, 2);
  return typeof json === "string" ? json : undefined;
}

/**
 * `argsText` rather than `args`: the converter writes the raw input verbatim, while `args` is a
 * *partial* parse the library derives from it and coerces to `{}` for a non-object input (a bare
 * string, an array), which would silently blank the call's payload.
 */
function parseArgs(argsText: string): unknown {
  if (argsText.length === 0) return undefined;
  try {
    return JSON.parse(argsText) as unknown;
  } catch {
    return argsText;
  }
}

function ToolDetails({ summary, body, open }: { summary: string; body: string; open: boolean }) {
  return (
    <details open={open}>
      <summary className="cursor-pointer break-words">{summary}</summary>
      <pre className="mt-1 whitespace-pre-wrap break-words rounded border border-border bg-muted/30 p-2 font-mono text-xs leading-relaxed">
        {body}
      </pre>
    </details>
  );
}

function Line({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={className ?? "text-foreground"}>{children}</div>;
}

/** `assistant_text`. A `<div>` per part keeps one event on one row, as the flat log did. */
export const TranscriptText: TextMessagePartComponent = ({ text }) => <Line>{text}</Line>;

function selectAuthor(state: { message: { metadata: { custom: Record<string, unknown> } } }): CadreAuthor | undefined {
  const author = state.message.metadata.custom.author;
  return typeof author === "object" && author !== null ? (author as CadreAuthor) : undefined;
}

/**
 * `user_message` text. Multi-human attribution has no first-class concept, so the converter parks
 * the author in `metadata.custom` and this reads it back - the label is part of the line
 * (`name: text`), not a separate chat header, so a busy session stays one row per turn.
 */
export const TranscriptUserText: TextMessagePartComponent = ({ text }) => {
  const author = useAuiState(selectAuthor);
  const name = author?.name || author?.userId || "?";
  return <span>{`${name}: ${text}`}</span>;
};

/**
 * `tool_call`, with its result folded in by the converter.
 *
 * Folding is relocation: `[call, text, result]` renders as `[call-with-result, text]`. That is the
 * price of assistant-ui's chunking (a `{role:"tool"}` message crossing a user turn is *discarded*
 * by `joinExternalMessages`), and it is why the result is drawn as its own sibling row rather than
 * nested inside the call's `<details>` - the two lines still read as two lines.
 */
export function TranscriptToolCall({
  toolCallId,
  toolName,
  argsText,
  result,
  isError,
  providerMetadata,
}: ToolCallMessagePartProps) {
  // A synthesized call carrying an orphaned result: there was no `tool_call` event, so drawing a
  // `[tool] unknown` header would invent one.
  const orphan = providerMetadata?.["cadre"]?.["orphanResult"] === true && toolName === UNKNOWN_TOOL_NAME;

  return (
    <>
      {orphan ? null : <Line className="text-muted-foreground">{callBody(toolName, argsText)}</Line>}
      {result === undefined ? null : (
        <Line className={isError === true ? "text-destructive" : "text-ok"}>{resultBody(toolCallId, result)}</Line>
      )}
    </>
  );
}

function callBody(toolName: string, argsText: string): ReactNode {
  const summary = `[tool] ${toolName}`;
  const input = prettyJson(parseArgs(argsText));
  if (!input) return summary;
  return <ToolDetails summary={summary} body={input} open={input.length <= DETAIL_THRESHOLD} />;
}

function resultBody(toolCallId: string, output: unknown): ReactNode {
  const summary = `[ok] ${toolCallId}`;

  if (typeof output === "string") {
    if (output.length === 0) return summary;
    if (output.length <= DETAIL_THRESHOLD) return `[ok] ${output}`;
    return <ToolDetails summary={summary} body={output} open={false} />;
  }

  const json = prettyJson(output);
  if (!json) return summary;
  return <ToolDetails summary={summary} body={json} open={json.length <= DETAIL_THRESHOLD} />;
}

/**
 * A status line, and its detail when it carries one.
 *
 * The detail is where the mirror normalizers put content that has no better home: a model's
 * thinking text, a compaction summary, the stdout of a local command. Rendering only `phase`
 * dropped all of it on the floor - present on the wire, invisible on screen - which reads as the
 * transcript having lost the reasoning rather than the renderer having ignored it.
 *
 * Long detail folds into the same disclosure the tool parts use, so a thinking block does not
 * bury the conversation it belongs to.
 */
const StatusPart: DataMessagePartComponent<CadreStatusData> = ({ data }) => {
  const summary = `[status] ${data.phase}`;
  if (data.detail === undefined || data.detail === null) {
    return <Line className="text-muted-foreground">{summary}</Line>;
  }
  const text = typeof data.detail === "string" ? data.detail : prettyJson(data.detail);
  if (!text) return <Line className="text-muted-foreground">{summary}</Line>;
  if (typeof data.detail === "string" && text.length <= DETAIL_THRESHOLD) {
    return <Line className="text-muted-foreground">{`${summary} ${text}`}</Line>;
  }
  return <ToolDetails summary={summary} body={text} open={text.length <= DETAIL_THRESHOLD} />;
};

const TranscriptLinePart: DataMessagePartComponent<CadreTranscriptLineData> = ({ data }) => <Line>{data.text}</Line>;

const ErrorPart: DataMessagePartComponent<CadreErrorData> = ({ data }) => (
  <Line className="text-destructive">{`[error] ${data.message}`}</Line>
);

/**
 * Informational only. The decision is made in the pinned `PermissionPrompt` bar at the bottom of
 * `SessionPanel` (spec §8.2); an inline approval control here would be a second channel to the
 * same decision, with different role rules.
 */
const PermissionRequestPart: DataMessagePartComponent<CadrePermissionRequestData> = ({ data }) => (
  <Line className="text-warn">{`[permission] ${data.tool}`}</Line>
);

const ApprovalResolvedPart: DataMessagePartComponent<CadreApprovalResolvedData> = ({ data }) => (
  <Line className="text-ok">
    {`${data.name || data.userId || "?"} ${data.decision === "allow" ? "approved" : "denied"}: ${data.requestId}`}
  </Line>
);

/** An event kind off the wire this build does not know. Prints the kind, as the old log did. */
const UnknownPart: DataMessagePartComponent<CadreUnknownData> = ({ data }) => <Line>{data.kind}</Line>;

/**
 * Every `DATA_PART` entry, keyed by the name assistant-ui will look up. Spelling the map out of
 * `DATA_PART` (rather than string literals) means adding a converter part type without a renderer
 * is a type error here, not an invisible transcript line at runtime.
 */
export const DATA_COMPONENTS: Record<string, DataMessagePartComponent> = {
  [partName(DATA_PART.status)]: StatusPart as DataMessagePartComponent,
  [partName(DATA_PART.transcriptLine)]: TranscriptLinePart as DataMessagePartComponent,
  [partName(DATA_PART.error)]: ErrorPart as DataMessagePartComponent,
  [partName(DATA_PART.permissionRequest)]: PermissionRequestPart as DataMessagePartComponent,
  [partName(DATA_PART.approvalResolved)]: ApprovalResolvedPart as DataMessagePartComponent,
  [partName(DATA_PART.unknown)]: UnknownPart as DataMessagePartComponent,
};

/** A part type we emit but forgot to register would otherwise render nothing; say so instead. */
const DataFallback: DataMessagePartComponent = ({ name }) => <Line className="text-muted-foreground">{`[${name}]`}</Line>;

export const ASSISTANT_PART_COMPONENTS = {
  Text: TranscriptText,
  tools: { Override: TranscriptToolCall },
  data: { by_name: DATA_COMPONENTS, Fallback: DataFallback },
} as const;

export const USER_PART_COMPONENTS = {
  Text: TranscriptUserText,
  data: { by_name: DATA_COMPONENTS, Fallback: DataFallback },
} as const;

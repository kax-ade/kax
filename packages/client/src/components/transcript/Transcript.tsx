import { useCallback, useMemo, type ReactNode } from "react";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalMessageConverter,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import type { AppendMessage } from "@assistant-ui/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { eventsToMessages, type ConverterMessage } from "./convert.js";
import { ASSISTANT_PART_COMPONENTS, USER_PART_COMPONENTS } from "./parts.js";

/**
 * The transcript, mounted on assistant-ui (spec §8).
 *
 * Three things about the seam are load-bearing and easy to undo by accident:
 *
 * 1. **Conversion is whole-array.** `useExternalMessageConverter`'s per-message callback cannot see
 *    its neighbours, which makes orphan results, duplicate ids and cross-run tool pairing
 *    undetectable. `eventsToMessages` takes the whole array; the callback below is the identity.
 * 2. **The callback must be referentially stable** or the library throws away its `WeakMap`
 *    conversion cache on every render - hence a module-level constant, and a `useMemo` keyed on the
 *    event array so the converted objects the cache is keyed on keep their identity too.
 * 3. **`isRunning` is deliberately not passed.** Our sessions are *sendable* precisely while they
 *    run, and assistant-ui's composer refuses Enter while `thread.isRunning` is true
 *    (`ComposerInput`: `if (threadState.isRunning && !hasQueue) return`). Wiring session status to
 *    `isRunning` would therefore disable the composer for exactly the sessions that accept input.
 *    Send-ability is expressed with `isDisabled` instead.
 *
 * Approvals do not route through the runtime at all: no `onRespondToToolApproval`, no approval
 * part. `PermissionPrompt` stays a pinned bar in `SessionPanel` (§8.2).
 */

/**
 * Module-level, not `useCallback`: the library keys its conversion cache off callback identity and
 * drops the whole `WeakMap` when the reference changes, so a constant is strictly safer than a
 * memoized closure that a future dependency could invalidate.
 */
const IDENTITY = (message: ConverterMessage): ConverterMessage => message;

function firstText(message: AppendMessage): string {
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

/**
 * `onNew` is a *required* adapter field, so a transcript with no controller behind it (the archive
 * reader) still has to supply one. It rejects rather than silently swallowing: with no composer
 * rendered it is unreachable, and if a later change does render one, the failure is visible.
 */
const READ_ONLY_ON_NEW = async (): Promise<never> => {
  throw new Error("This transcript is read-only.");
};

export function TranscriptRuntimeProvider({
  events,
  sessionId,
  onSend,
  disabled = false,
  children,
}: {
  events: readonly SessionEventMsg[];
  sessionId: string;
  /** Omitted for a read-only transcript (archives, and any view with no controller). */
  onSend?: ((text: string) => void) | undefined;
  disabled?: boolean;
  children: ReactNode;
}) {
  const converted = useMemo(() => eventsToMessages(events, sessionId), [events, sessionId]);
  const messages = useExternalMessageConverter<ConverterMessage>({
    callback: IDENTITY,
    messages: converted,
    isRunning: false,
  });

  const onNew = useCallback(
    async (message: AppendMessage) => {
      if (!onSend) return READ_ONLY_ON_NEW();
      const text = firstText(message);
      if (text.length > 0) onSend(text);
    },
    [onSend],
  );

  const adapter = useMemo(
    () => ({ messages, onNew, isDisabled: disabled || onSend === undefined }),
    [messages, onNew, disabled, onSend],
  );
  const runtime = useExternalStoreRuntime(adapter);

  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

function AssistantMessage() {
  return (
    <MessagePrimitive.Root>
      <MessagePrimitive.Parts components={ASSISTANT_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
}

function UserMessage() {
  return (
    <MessagePrimitive.Root className="text-primary">
      <MessagePrimitive.Parts components={USER_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
}

const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage } as const;

/**
 * The scrolling log. `Viewport` owns auto-scroll; the container classes are the ones the
 * hand-written transcript used, because the dense monospace log is the product, not a placeholder.
 */
export function TranscriptThread() {
  return (
    <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
      <ThreadPrimitive.Viewport
        aria-label="transcript"
        className="scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words p-3 font-mono text-sm leading-relaxed"
      >
        <ThreadPrimitive.Messages components={MESSAGE_COMPONENTS} />
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}

/**
 * `ComposerPrimitive.Input` is a `<textarea>`, not an `<input>`. The placeholder text is load
 * bearing - `e2e/interactions.spec.ts` and `e2e/workbench.spec.ts` both find the composer by it.
 */
export function TranscriptComposer({ readOnly = false }: { readOnly?: boolean }) {
  return (
    <ComposerPrimitive.Root className="p-2">
      <ComposerPrimitive.Input
        rows={1}
        placeholder="Type a message..."
        submitMode="enter"
        className="h-control w-full resize-none rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
      />
      {readOnly ? (
        <p className="px-1 pt-1 text-xs text-muted-foreground">
          Read-only mirror - this session was started outside CADRE.
        </p>
      ) : null}
    </ComposerPrimitive.Root>
  );
}

/** Transcript with no controller behind it: the archive reader, and anything else read-only. */
export function ReadOnlyTranscript({ events, sessionId }: { events: readonly SessionEventMsg[]; sessionId: string }) {
  return (
    <TranscriptRuntimeProvider events={events} sessionId={sessionId}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>
  );
}

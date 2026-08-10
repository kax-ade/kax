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
import { cn } from "../../lib/utils.js";
import { eventsToMessages, type ConverterMessage } from "./convert.js";
import { ASSISTANT_PART_COMPONENTS, USER_PART_COMPONENTS, useUserTurn } from "./parts.js";
import { ViewerProvider } from "./viewer.js";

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
  viewerUserId,
  ownsUnattributed = false,
  children,
}: {
  events: readonly SessionEventMsg[];
  sessionId: string;
  /** Omitted for a read-only transcript (archives, and any view with no controller). */
  onSend?: ((text: string) => void) | undefined;
  disabled?: boolean;
  /**
   * The reader, so their own turns can be told from the other humans' in a shared session. See
   * `viewer.tsx` for how an absent id is treated; `selectViewerUserId` is where callers get it.
   */
  viewerUserId?: string | undefined;
  /**
   * Whether turns that name no author are the reader's. True for a `human-started` session on
   * this machine, where the unnamed human at the keyboard is the reader; see `viewer.tsx`.
   */
  ownsUnattributed?: boolean;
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

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ViewerProvider userId={viewerUserId} ownsUnattributed={ownsUnattributed}>
        {children}
      </ViewerProvider>
    </AssistantRuntimeProvider>
  );
}

/**
 * Everything that is not a human turn: the agent's speech, its tool calls, and the `data-*` asides.
 *
 * All of it hangs off the left edge. The parts draw their own boxes (see `parts.tsx`) because one
 * chunked assistant message routinely mixes all three kinds, so there is no single bubble to draw
 * here. Consecutive agent output needs no grouping rule: `joinExternalMessages` has already merged
 * a contiguous run into this one message.
 */
function AssistantMessage() {
  return (
    <MessagePrimitive.Root className="mt-4 flex w-full flex-col items-start gap-1.5">
      <MessagePrimitive.Parts components={ASSISTANT_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
}

/**
 * A human turn - the reader's own on the right, anybody else's on the left under their name.
 *
 * The name is deliberately *not* shown for the reader's own turns (the side already says so) nor
 * on a continuation of the same person's previous turn, which is what keeps a back-and-forth from
 * turning into a column of repeated labels.
 */
function UserMessage() {
  const { name, mine, grouped } = useUserTurn();
  return (
    <MessagePrimitive.Root
      className={cn(
        "flex w-full flex-col gap-1",
        mine ? "items-end" : "items-start",
        grouped ? "mt-1" : "mt-4",
      )}
    >
      {mine || grouped || name.length === 0 ? null : (
        <span className="px-1 text-xs font-medium text-primary">{name}</span>
      )}
      <MessagePrimitive.Parts components={USER_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
}

const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage } as const;

/**
 * The scrolling conversation. `Viewport` owns auto-scroll.
 *
 * The viewport itself carries no type styling any more: a bubble is prose in the UI font, a tool
 * block is monospace, and an aside is smaller than both, so each part picks its own. What is left
 * here is the scroll box and the gutter the alignment needs.
 */
export function TranscriptThread() {
  return (
    <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
      <ThreadPrimitive.Viewport
        aria-label="transcript"
        className="scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden px-4 py-2 text-sm"
      >
        <ThreadPrimitive.Messages components={MESSAGE_COMPONENTS} />
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}

/**
 * The attribute a session pane focuses when its tab is activated.
 *
 * A pane cannot reach into React for a ref, and it must not guess: a CSS selector list matches in
 * **document order**, so `"textarea, input"` inside a `SessionPanel` returns `SessionHeader`'s
 * rename box (the panel's first child) rather than the composer (its last). Typing then renamed the
 * session and the message was committed as its name. See `workbench/panes.tsx`.
 */
export const COMPOSER_FOCUS_ATTR = "data-cadre-composer";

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
        {...{ [COMPOSER_FOCUS_ATTR]: "" }}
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
export function ReadOnlyTranscript({
  events,
  sessionId,
  viewerUserId,
}: {
  events: readonly SessionEventMsg[];
  sessionId: string;
  viewerUserId?: string | undefined;
}) {
  return (
    <TranscriptRuntimeProvider events={events} sessionId={sessionId} viewerUserId={viewerUserId}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>
  );
}

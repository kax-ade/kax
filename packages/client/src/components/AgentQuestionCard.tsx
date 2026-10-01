import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Ban, Check, HelpCircle, SkipForward } from "lucide-react";
import { isTypingTarget } from "../hooks/useKeybindings.js";
import { useT } from "../i18n/index.js";
import { attributedName } from "./attribution.js";
import { PROMPT_SCOPE_ATTR } from "./PermissionPrompt.js";
import type { AgentQuestionState, AgentQuestionView } from "./agentQuestions.js";
import { Input } from "./ui/input.js";
import { Textarea } from "./ui/textarea.js";
import { Button } from "./ui/button.js";

/**
 * How long **Skip** stays inert after a question appears.
 *
 * The mirror image of `PermissionPrompt`'s `ALLOW_ARM_MS`, aimed at the other button. There the
 * danger is a queued click *granting* a command nobody read; here it is a queued click **skipping**
 * a question nobody read, which tells the agent to proceed without the person and cannot be undone.
 * Send needs no delay of its own: it is disabled until this card has a selection or notes, so a
 * click aimed at a question that has just been replaced lands on an inert button.
 */
const SKIP_ARM_MS = 400;

/**
 * How long the card stays inert after a send before it offers to try again.
 *
 * The card disables itself between the click and the `question_answered` that acknowledges it, so a
 * slow link cannot produce two answers. But **a refused answer produces no event at all** — a stale
 * id, an unauthorized sender, an adapter that could not deliver — and a latch cleared only by the
 * acknowledgement would then disable every control on a question that is still open, with the
 * composer disabled behind it and no way out of the session. (The card's own comment claimed a
 * refusal left it answerable; an outside review pointed out that it did not.)
 *
 * So the latch expires. Long enough that a normal round trip resolves first and nobody sees it,
 * short enough that a person is not stuck staring at a dead card. The refusal itself arrives in the
 * transcript as an `error`, which is where the reason is.
 */
const SEND_LATCH_MS = 10_000;

/** The user's in-progress answer, per question. */
interface Draft {
  /** `questionId` → chosen option ids. */
  picks: Map<string, Set<string>>;
  /** `questionId` → the custom answer typed into "Other". */
  other: Map<string, string>;
  notes: string;
}

const EMPTY_DRAFT: Draft = { picks: new Map(), other: new Map(), notes: "" };

/** `select` and `multi_select` are v1; anything else came from a newer agent. */
function renderable(question: AgentQuestionView): boolean {
  return question.kind === "select" || question.kind === "multi_select";
}

export interface AgentQuestionCardProps {
  state: AgentQuestionState;
  /** `undefined` when this viewer may not answer — the card then renders as a record. */
  onAnswer?: (answer: {
    outcome: "answered" | "skipped";
    answers: { questionId: string; optionIds: string[]; other?: string }[];
    notes?: string;
  }) => void;
  /** Why answering is not offered, when it is not. Rendered instead of the controls. */
  readOnlyReason?: string;
}

/**
 * The agent is asking its human something allow/deny cannot answer.
 *
 * Sits in `PermissionPrompt`'s slot and inherits its accessibility contract deliberately, because
 * that contract was expensive to get right and the two surfaces have the same job:
 *
 * 1. **It announces itself** — `role="alertdialog"`, named by its heading and described by the
 *    question, so it is spoken when it appears rather than sitting silently in the page.
 * 2. **Focus moves to it**, but never out of a field somebody is typing in and never out of another
 *    pane. A background session can have a pending question too, and yanking focus out of the
 *    composer someone is mid-sentence in is the same defect as being unreachable, in the other
 *    direction.
 * 3. **Focus comes back** once the question resolves, and only if it is still in here.
 *
 * `aria-modal` is deliberately absent, exactly as in `PermissionPrompt`: this is an inline card in
 * the transcript column, and claiming modality would tell assistive tech the rest of the pane is
 * inert when it is not — which matters more here, because the composer below it really is disabled
 * and the reason must be readable.
 */
export function AgentQuestionCard({ state, onAnswer, readOnlyReason }: AgentQuestionCardProps) {
  const t = useT();
  const container = useRef<HTMLDivElement>(null);
  const skipButton = useRef<HTMLButtonElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  const { requestId, questions, allowNotes, resolution, withdrawal, blocking } = state;
  const answerable = blocking && onAnswer !== undefined && readOnlyReason === undefined;

  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  /** The question a send has been dispatched for; cleared when a new one arrives. */
  const [sentFor, setSentFor] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    setDraft({ picks: new Map(), other: new Map(), notes: "" });
    setSentFor(null);
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), SKIP_ARM_MS);
    return () => clearTimeout(timer);
  }, [requestId]);

  const idBase = useId();
  const titleId = `${idBase}-title`;
  const bodyId = `${idBase}-body`;

  useEffect(() => {
    if (!answerable) return undefined;
    const previous = document.activeElement;
    const typing = isTypingTarget(previous);
    const scope = container.current?.closest(`[${PROMPT_SCOPE_ATTR}]`);
    const mayTake =
      !typing &&
      (previous === null ||
        previous === document.body ||
        scope === null ||
        scope === undefined ||
        scope.contains(previous));
    cameFrom.current = previous instanceof HTMLElement ? previous : null;
    // The card itself, not a button: unlike an approval there is no safe default to land on — Skip
    // is the irreversible direction and Send is inert until something is chosen — so focus goes to
    // the region and a reader arrives at the question rather than at a control.
    if (mayTake) container.current?.focus();
    return () => {
      const active = document.activeElement;
      const heldFocus =
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read at cleanup time on purpose: the question is whether this still holds focus *now*
        active === null || active === document.body || container.current?.contains(active) === true;
      const target = cameFrom.current;
      cameFrom.current = null;
      if (heldFocus && target?.isConnected === true) target.focus();
    };
  }, [answerable, requestId]);

  /** Whether there is anything to send: a pick, a custom answer, or notes. */
  const hasContent = useMemo(() => {
    for (const picks of draft.picks.values()) if (picks.size > 0) return true;
    for (const other of draft.other.values()) if (other.trim() !== "") return true;
    return draft.notes.trim() !== "";
  }, [draft]);

  const dispatched = sentFor === requestId;

  /**
   * Re-arm if the acknowledgement never comes. Keyed on `sentFor` so the timer starts at the click
   * and is cleared by any resolution — which unmounts these controls anyway.
   */
  useEffect(() => {
    if (sentFor === null) return undefined;
    const timer = setTimeout(() => setSentFor(null), SEND_LATCH_MS);
    return () => clearTimeout(timer);
  }, [sentFor]);

  const toggle = (question: AgentQuestionView, optionId: string): void => {
    setDraft((current) => {
      const picks = new Map(current.picks);
      const existing = new Set(picks.get(question.id) ?? []);
      if (question.kind === "multi_select") {
        if (existing.has(optionId)) existing.delete(optionId);
        else existing.add(optionId);
      } else {
        // A single-select replaces rather than accumulates. The daemon refuses two options for one
        // `select`, so a card that let both be held would build an answer it knows will be refused.
        existing.clear();
        existing.add(optionId);
      }
      picks.set(question.id, existing);
      return { ...current, picks };
    });
  };

  const send = (outcome: "answered" | "skipped"): void => {
    if (onAnswer === undefined) return;
    setSentFor(requestId);
    if (outcome === "skipped") {
      onAnswer({ outcome, answers: [] });
      return;
    }
    const answers = questions.flatMap((question) => {
      const optionIds = [...(draft.picks.get(question.id) ?? [])];
      const other = (draft.other.get(question.id) ?? "").trim();
      // Questions the person left alone are **omitted**, not sent empty: a partial answer is
      // accepted, and an empty entry would claim they considered this one and chose nothing.
      if (optionIds.length === 0 && other === "") return [];
      return [{ questionId: question.id, optionIds, ...(other === "" ? {} : { other }) }];
    });
    const notes = draft.notes.trim();
    onAnswer({ outcome, answers, ...(notes === "" ? {} : { notes }) });
  };

  return (
    <div
      ref={container}
      tabIndex={answerable ? -1 : undefined}
      {...(answerable
        ? { role: "alertdialog", "aria-labelledby": titleId, "aria-describedby": bodyId }
        : { role: "status" })}
      /*
        **A border and a surface, not `PermissionPrompt`'s translucent wash.** That bar tints itself
        with `--color-warn` at 18%, which reads because the hue is nowhere else on the pane. The
        equivalent in the accent hue does not: measured at 12% and again at 18%, the card was
        indistinguishable from the transcript behind it on the dark theme, because `--color-primary`
        there is a muted blue a few points off the background. So this borrows the treatment of the
        element directly below it instead — the composer — which is the other surface in this column
        that holds controls rather than prose, and which is legible in both themes by construction.
      */
      // Bounded to half the window, with the questions scrolling inside it: the card sits outside the
      // transcript's own scroll area, so a long request used to push Send and Skip off the screen.
      className="my-2 flex max-h-[50dvh] flex-col gap-3 rounded-md border bg-card px-3 py-3 text-sm"
    >
      <div className="flex items-center gap-2">
        <HelpCircle className="h-4 w-4 shrink-0" aria-hidden />
        <span className="font-medium" id={titleId}>
          {t("session.question.title", { tool: state.vendorTool })}
        </span>
      </div>

      <div className="-mx-1 -mb-1 flex min-h-0 scroll-pb-2 flex-col gap-3 overflow-y-auto px-1 pb-1 scrollbar-monaco" id={bodyId}>
        {questions.map((question) => (
          <fieldset key={question.id} className="flex min-w-0 flex-col gap-1.5 [overflow-wrap:anywhere]">
            <legend className="mb-1 flex items-baseline gap-2">
              {question.header === undefined ? null : (
                <span className="rounded bg-accent px-1.5 py-0.5 text-xs text-accent-foreground">
                  {question.header}
                </span>
              )}
              <span>{question.prompt}</span>
            </legend>

            {renderable(question) ? (
              question.options.map((option) => {
                const chosen = draft.picks.get(question.id)?.has(option.id) === true;
                return (
                  <label key={option.id} className="flex min-w-0 items-start gap-2">
                    <input
                      type={question.kind === "multi_select" ? "checkbox" : "radio"}
                      name={`${idBase}-${question.id}`}
                      className="mt-1"
                      checked={chosen}
                      disabled={!answerable || dispatched}
                      onChange={() => toggle(question, option.id)}
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span>{option.label}</span>
                      {option.description === undefined ? null : (
                        <span className="text-xs text-muted-foreground">{option.description}</span>
                      )}
                      {/* Optional, and measured absent on every option of a real ask — so this
                          renders nothing rather than an empty box. */}
                      {option.preview === undefined ? null : (
                        <pre className="mt-1 overflow-x-auto rounded bg-muted p-2 font-mono text-xs">
                          {option.preview}
                        </pre>
                      )}
                    </span>
                  </label>
                );
              })
            ) : (
              // A kind this build cannot render. Degraded rather than dropped: the person is told
              // what happened and still has both ways out.
              <span className="text-xs text-muted-foreground">
                {t("session.question.unknownKind")}
              </span>
            )}

            {question.allowOther && renderable(question) ? (
              <label className="mt-1 flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">{t("session.question.other")}</span>
                <Input
                  type="text"
                  // Prose, unlike the ids and paths `Input` turns spell check off for.
                  spellCheck
                  value={draft.other.get(question.id) ?? ""}
                  disabled={!answerable || dispatched}
                  onChange={(e) => {
                    const value = e.target.value;
                    setDraft((current) => {
                      const other = new Map(current.other);
                      other.set(question.id, value);
                      return { ...current, other };
                    });
                  }}
                />
              </label>
            ) : null}
          </fieldset>
        ))}

        {allowNotes ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t("session.question.notes")}</span>
            <Textarea
              className="min-h-[3rem]"
              value={draft.notes}
              disabled={!answerable || dispatched}
              onChange={(e) => {
                const value = e.target.value;
                setDraft((current) => ({ ...current, notes: value }));
              }}
            />
          </label>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {resolution ? (
          <span className="min-w-0 max-w-full text-muted-foreground [overflow-wrap:anywhere]">
            {resolution.outcome === "skipped" ? (
              <>
                <SkipForward className="inline h-3 w-3" aria-hidden />{" "}
                {t("session.question.skippedBy", { name: attributedName(t, resolution) })}
              </>
            ) : (
              <>
                <Check className="inline h-3 w-3" aria-hidden />{" "}
                {t("session.question.answeredBy", { name: attributedName(t, resolution) })}
              </>
            )}
          </span>
        ) : withdrawal ? (
          // Never phrased as an answer: the reason travels verbatim from whoever withdrew it, and
          // no name goes on a line nobody signed.
          <span className="min-w-0 max-w-full text-muted-foreground [overflow-wrap:anywhere]">
            <Ban className="inline h-3 w-3" aria-hidden />{" "}
            {t("session.question.withdrawn", { reason: withdrawal.reason })}
          </span>
        ) : readOnlyReason !== undefined ? (
          <span className="min-w-0 max-w-full text-muted-foreground [overflow-wrap:anywhere]">{readOnlyReason}</span>
        ) : (
          <>
            <Button
              ref={skipButton}
              size="sm" variant="ghost"
              disabled={!answerable || dispatched || !armed}
              onClick={() => send("skipped")}
            >
              {t("session.question.skip")}
            </Button>
            <Button
              size="sm" variant="default"
              disabled={!answerable || dispatched || !hasContent}
              onClick={() => send("answered")}
            >
              {dispatched ? t("session.question.sending") : t("session.question.send")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

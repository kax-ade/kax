import { useEffect, useRef, useState } from "react";
import { Lightbulb } from "lucide-react";
import { providerLabel } from "@cadre/protocol";
import { useController } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { usePromptEnhancement } from "./usePromptEnhancement.js";
import { useMachineAccessState } from "./MachinePermissionIcon.js";
import { MarkdownContent } from "./markdown/Markdown.js";
import { COMPOSER_ICON_BUTTON } from "./composer-chrome.js";
import { FOCUS_RING } from "./ui/focus.js";
import { cn } from "../lib/utils.js";
import { Tooltip } from "./ui/tooltip.js";

type Reviewed = { request: string; identity: string; plan: string; revision: number; provider: string; model: string | undefined };
type ReviewState = { phase: "planning"; request: string; identity: string; revision: number }
  | ({ phase: "review" } & Reviewed)
  | { phase: "error"; message: string; retry?: { previous: Reviewed | undefined; feedback: string | undefined } };

/** The review is local to this composer. Only an explicit approval calls dispatch. */
export function usePlanReview({ machineId, request, identity, context, disabled, dispatch }: {
  machineId: string;
  request: string;
  /** Session/draft destination, permissions, model and held attachment identities. */
  identity: string;
  context?: string;
  disabled: boolean;
  dispatch: (approved: string) => void;
}) {
  const t = useT();
  const controller = useController();
  const capability = usePromptEnhancement(machineId);
  const access = useMachineAccessState(machineId);
  const mayRun = access === "local" || access === "write";
  const [armed, setArmed] = useState(false);
  const [state, setState] = useState<ReviewState>();
  const [notice, setNotice] = useState<string>();
  const abort = useRef<AbortController | undefined>(undefined);
  const generation = useRef(0);
  const dispatching = useRef(false);
  const destinationIdentity = JSON.stringify([machineId, identity, capability?.version]);
  const latest = useRef({ request, identity: destinationIdentity, disabled, mayRun });
  latest.current = { request, identity: destinationIdentity, disabled, mayRun };
  const unavailable = !mayRun || disabled ? t("session.planReview.cannotSend")
    : capability?.planReview !== true ? t("session.planReview.unavailable") : undefined;

  useEffect(() => () => { generation.current++; abort.current?.abort(); }, [machineId]);
  useEffect(() => {
    if (state?.phase !== "planning" && state?.phase !== "review") return;
    if (request === state.request && destinationIdentity === state.identity && !disabled && mayRun && capability?.planReview === true) return;
    generation.current++;
    abort.current?.abort();
    setState({ phase: "error", message: t("session.planReview.changed") });
  }, [request, destinationIdentity, disabled, mayRun, capability?.planReview, state, t]);

  function cancel() {
    generation.current++;
    abort.current?.abort();
    abort.current = undefined;
    setState(undefined);
    setArmed(false);
    setNotice(undefined);
  }

  async function generate(previous?: Reviewed, feedback?: string) {
    if (unavailable !== undefined || capability?.planReview !== true) { setNotice(unavailable ?? t("session.planReview.unavailable")); return; }
    if (request.trim() === "" || request.trimStart().startsWith("/")) {
      setNotice(t("session.planReview.needsTask"));
      return;
    }
    abort.current?.abort();
    const controllerAbort = new AbortController();
    abort.current = controllerAbort;
    const turn = ++generation.current;
    const retained = previous?.request === request && previous.identity === destinationIdentity ? previous : undefined;
    const original = retained?.request ?? request;
    const destination = retained?.identity ?? destinationIdentity;
    const revision = (retained?.revision ?? 0) + 1;
    const assistance = capability.settings;
    setNotice(undefined);
    setState({ phase: "planning", request: original, identity: destination, revision });
    const input = retained === undefined ? original
      : `${original}\n\nPrevious unapproved plan:\n${retained.plan}\n\nRequested revision:\n${feedback ?? ""}`;
    try {
      const result = await controller.enhancePrompt(machineId, input, {
        purpose: "plan", expectedSettingsVersion: capability.version, signal: controllerAbort.signal, ...(context === undefined ? {} : { context }),
      });
      if (turn !== generation.current) return;
      if (result.outcome === "cancelled") { cancel(); return; }
      const actualProvider = result.vendor;
      if (result.outcome !== "ok" || result.purpose !== "plan" || result.truncated === true || !result.text?.trim() || actualProvider === undefined || actualProvider !== assistance.vendor || result.model !== assistance.model) {
        // Refresh after a refusal or a mismatched response so Retry cannot stay on stale settings.
        void controller.readPromptEnhancement(machineId).catch(() => undefined);
        throw new Error(result.error?.message ?? t("session.planReview.noPlan"));
      }
      setState({ phase: "review", request: original, identity: destination, plan: result.text, revision, provider: providerLabel(actualProvider) ?? actualProvider, model: result.model });
    } catch (error) {
      if (turn !== generation.current) return;
      setState({ phase: "error", message: error instanceof Error ? error.message : String(error), retry: { previous: retained, feedback } });
    }
  }

  function approve() {
    if (state?.phase !== "review" || dispatching.current) return;
    const current = latest.current;
    if (current.disabled || !current.mayRun || current.request !== state.request || current.identity !== state.identity || capability?.planReview !== true) {
      setState({ phase: "error", message: t("session.planReview.changed") });
      return;
    }
    dispatching.current = true;
    cancel();
    try {
      dispatch(`${state.request}\n\nApproved plan (revision ${state.revision}):\n${state.plan}`);
    } finally {
      // A second click in the same event/frame must not dispatch the work twice.
      queueMicrotask(() => { dispatching.current = false; });
    }
  }

  const provider = capability?.settings.vendor === undefined ? "" : providerLabel(capability.settings.vendor) ?? capability.settings.vendor;
  const action = (
    <Tooltip label={unavailable ?? t("session.planReview.toggleHint")}><button
      type="button"
      aria-label={t("session.planReview.toggle")}
      aria-pressed={armed}
      className={cn(COMPOSER_ICON_BUTTON, armed && "text-primary-ink")}
      onClick={() => {
        if (armed) { cancel(); return; }
        setArmed(true);
        if (unavailable !== undefined) { setNotice(unavailable); return; }
        setNotice(t("session.planReview.armed"));
      }}
    ><Lightbulb className="size-3.5" aria-hidden /></button></Tooltip>
  );

  const card = <>
    {state !== undefined ? (
    <PlanReviewCard state={state} provider={state.phase === "review" ? state.provider : provider} model={state.phase === "review" ? state.model : capability?.settings.model} onApprove={approve}
      onRevise={(feedback) => { if (state.phase === "review") void generate(state, feedback); }}
      onCancel={cancel} onRetry={() => { void generate(state.phase === "error" ? state.retry?.previous : undefined, state.phase === "error" ? state.retry?.feedback : undefined); }} />
    ) : null}
    {notice !== undefined ? <p role="status" className="px-3 pt-2 text-xs text-muted-foreground">{notice}</p> : null}
  </>;

  return {
    action, card, locked: state?.phase === "planning" || state?.phase === "review",
    /** false consumes Send without staging attachments or dispatching work. */
    requestSend(): boolean {
      if (!armed && state === undefined) return true;
      if (state?.phase !== "planning" && state?.phase !== "review") {
        void generate(state?.retry?.previous, state?.retry?.feedback);
      }
      return false;
    },
  };
}

function PlanReviewCard({ state, provider, model, onApprove, onRevise, onCancel, onRetry }: {
  state: ReviewState; provider: string; model: string | undefined;
  onApprove: () => void; onRevise: (feedback: string) => void; onCancel: () => void; onRetry: () => void;
}) {
  const t = useT();
  const [feedback, setFeedback] = useState("");
  const [revising, setRevising] = useState(false);
  useEffect(() => { setFeedback(""); setRevising(false); }, [state]);
  const button = cn("rounded border border-border px-2 py-1 text-xs hover:bg-accent", FOCUS_RING);
  return <section aria-label={t("session.planReview.title")} className="mx-3 mt-2 min-w-0 rounded-lg border border-border bg-background text-sm" data-plan-review>
    <div className="px-3 pt-3 font-medium">{t("session.planReview.title")}</div>
    <p className="px-3 pt-1 text-xs text-muted-foreground">{t("session.planReview.scope", { provider, model: model ?? t("session.planReview.defaultModel") })}</p>
    {state.phase === "planning" ? <p role="status" className="p-3">{t("session.planReview.planning")}</p>
      : state.phase === "error" ? <p role="alert" className="break-words p-3 text-destructive">{state.message}</p>
      : <div className="max-h-64 overflow-y-auto break-words p-3" data-plan-body><MarkdownContent text={state.plan} /></div>}
    {revising && state.phase === "review" ? <label className="block px-3 pb-2 text-xs">{t("session.planReview.revisionLabel")}
      <textarea value={feedback} autoFocus onChange={(event) => setFeedback(event.target.value)} className={cn("mt-1 block w-full rounded border border-border bg-background p-2", FOCUS_RING)} />
    </label> : null}
    <div className="flex flex-wrap gap-2 border-t border-border p-3" data-plan-actions>
      {state.phase === "review" ? <>
        <button type="button" className={button} onClick={onApprove} disabled={revising}>{t("session.planReview.approve")}</button>
        {revising ? <button type="button" className={button} disabled={!feedback.trim()} onClick={() => onRevise(feedback)}>{t("session.planReview.requestRevision")}</button>
          : <button type="button" className={button} onClick={() => setRevising(true)}>{t("session.planReview.revise")}</button>}
      </> : state.phase === "error" ? <button type="button" className={button} onClick={onRetry}>{t("session.planReview.retry")}</button> : null}
      <button type="button" className={button} onClick={onCancel}>{t("session.planReview.cancel")}</button>
    </div>
  </section>;
}

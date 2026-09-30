import { useEffect, useSyncExternalStore } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { onPluginConfirm, pluginConfirmPending } from "../plugins/pluginConfirm.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";

/**
 * The host's own confirmation for a gated plugin action (D4).
 *
 * **This component is the gesture.** A plugin's action that types into a session, writes to the
 * machine or sends data off it runs only once somebody answers here — and it is drawn in the host
 * document, in the app's own components and tokens, so the frame can neither draw it, suppress it,
 * nor tell whether it appeared. A plugin-rendered button would be the plugin asking itself for
 * permission.
 *
 * Four things the sentence must carry, and each is why:
 *
 * - **the plugin, by name and id** — a person is deciding about one installed package, and the name
 *   they installed is the one they recognise;
 * - **the machine**, because a plugin acting on somebody else's machine is a different sentence from
 *   one acting on yours;
 * - **the effect, from a closed set of templates** — never a string the frame supplied, or the frame
 *   would be writing the description of its own effect;
 * - **the payload, verbatim, where it is short enough to read** — for a typed send this is the whole
 *   point: the person sees the text that is about to go into their agent's conversation.
 *
 * The payload is rendered as **text**, never as markup: it is attacker-influenced by construction
 * (it came from the frame), and it is displayed in the host document.
 */
export function PluginConfirmDialog() {
  const t = useT();
  const request = useSyncExternalStore(onPluginConfirm, pluginConfirmPending);
  const state = useSessionState((s) => s);

  /*
    A confirmation outlives its authority only by accident, and each of these is an accident that
    actually happens: the context switched (the machine is no longer the one this was asked about),
    and the component unmounted (the whole window went away). Both resolve **no** — the handler must
    not run on the strength of a question nobody could still answer.
  */
  useEffect(() => {
    if (request?.machineId !== undefined && !state.machines.has(request.machineId)) request.finish(false);
  }, [request, state.machines]);
  useEffect(() => () => request?.finish(false), [request]);

  const payload = payloadOf(request?.params);
  const session = request?.sessionId === undefined ? undefined : state.sessions.get(request.sessionId);
  /*
    The effect sentence, from the closed set of templates. A `switch` on the key rather than a
    computed key, because the i18n layer wants the key as a literal — and because a `switch` that
    stops covering a template is a compile error, where a lookup would be a missing string at runtime.
  */
  const effect = request === undefined ? "" : t(
    request.effectLabel === "plugin.confirm.effectSendInput" ? "workspace.pluginConfirm.effectSendInput"
      : request.effectLabel === "plugin.confirm.effectWriteFile" ? "workspace.pluginConfirm.effectWriteFile"
      : "workspace.pluginConfirm.effectOffMachine",
    { machine: machineName(state, request.machineId), chat: session?.name ?? request.sessionId ?? "" },
  );
  return (
    <Dialog open={request !== undefined} onOpenChange={(open) => { if (!open) request?.finish(false); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("workspace.pluginConfirm.title", { plugin: request?.pluginName ?? "" })}</DialogTitle>
          <DialogDescription>{effect}</DialogDescription>
        </DialogHeader>
        {/* The id, always: a display name can be anything, and the id is what an install screen and a
            machine's roster both key on. */}
        <p className="font-mono text-2xs text-muted-foreground [overflow-wrap:anywhere]">{request?.pluginId}</p>
        {payload === undefined ? null : (
          <p className="max-h-32 overflow-y-auto rounded-md bg-accent px-3 py-2 whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{payload}</p>
        )}
        {/* The limit, stated where the decision is made rather than only in the docs: this answer is
            about this call, and turning it down is always available. */}
        <p role="note" className="text-2xs text-muted-foreground">{t("workspace.pluginConfirm.limit")}</p>
        <DialogFooter>
          <Button variant="ghost" onClick={() => request?.finish(false)}>{t("workspace.pluginConfirm.deny")}</Button>
          {/*
            The second choice, and it is offered only where it can mean something: a chat-bound call
            has a chat to say "in this chat" about, and an `app`- or machine-level frame does not — so
            offering it there would be a button that grants nothing, or worse, a grant recorded
            against no scope at all.
          */}
          {request?.sessionId === undefined ? null : (
            <Button variant="outline" onClick={() => request.finish(true, true)}>{t("workspace.pluginConfirm.allowForChat")}</Button>
          )}
          <Button onClick={() => request?.finish(true)}>{t("workspace.pluginConfirm.allow")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The machine's display name, or its id, or nothing — never a guess. */
function machineName(state: { machines: Map<string, { name?: string }> }, machineId: string | undefined): string {
  if (machineId === undefined) return "";
  return state.machines.get(machineId)?.name ?? machineId;
}

/**
 * The payload, shown verbatim when it is short enough to read and summarised when it is not.
 *
 * A cap rather than no cap: a confirmation that renders two megabytes of text is a dialog nobody
 * reads, which is the same failure as not asking. The truncation is *marked*, so a person is never
 * told they are looking at the whole thing when they are not.
 */
export function payloadOf(params: unknown): string | undefined {
  if (params === null || params === undefined) return undefined;
  const text = typeof params === "string" ? params : textFieldOf(params) ?? JSON.stringify(params);
  if (text === undefined) return undefined;
  return text.length > PAYLOAD_DISPLAY_LIMIT ? `${text.slice(0, PAYLOAD_DISPLAY_LIMIT)}\n… (truncated)` : text;
}

/** The one field worth showing whole when a params object has it: the text about to be sent. */
function textFieldOf(params: object): string | undefined {
  const value = (params as { text?: unknown }).text;
  return typeof value === "string" ? value : undefined;
}

/** How much of a payload the dialog renders before marking it truncated. */
export const PAYLOAD_DISPLAY_LIMIT = 2_000;

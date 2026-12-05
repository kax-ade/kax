import { useEffect, useSyncExternalStore } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { onPluginConfirm, pluginConfirmPending, BUILD_CONFIRM_EFFECT, BUILD_QUOTE_LIMIT, BUILD_WARNING, VISION_CONFIRM_EFFECT, MESSAGE_COINS_EFFECT, AUTOMATIC_SPENDING_EFFECT, TRIPO_CONFIRM_EFFECT } from "../plugins/pluginConfirm.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { pluginExternalUrl } from "../plugins/pluginBridgeOpen.js";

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

  /*
    An address to open is a different question from an action to allow, and is drawn as one: the
    destination is the payload, shown whole and split so the host -- the part a look-alike attack
    plays with -- is read first. The URL is the bridge's normalised `href` (ASCII by construction),
    rendered as text.
  */
  const opensUrl = request?.effectLabel === "plugin.confirm.effectOpenUrl";
  const tripo = request?.effectLabel === TRIPO_CONFIRM_EFFECT;
  const automaticSpending = request?.effectLabel === AUTOMATIC_SPENDING_EFFECT;
  const allowance = request?.effectLabel === "plugin.confirm.effectAllowance";
  const messageCoins = request?.effectLabel === MESSAGE_COINS_EFFECT;
  const purchase = request?.effectLabel === "plugin.confirm.effectPurchase";
  const buildsPreview = request?.effectLabel === BUILD_CONFIRM_EFFECT;
  const vision = request?.effectLabel === VISION_CONFIRM_EFFECT ? request.vision : undefined;
  const destination = opensUrl ? destinationOf(request.params) : undefined;
  const payload = vision ? vision.text : opensUrl ? undefined : tripo || automaticSpending ? buildPayloadOf(request?.params) : messageCoins ? messageCoinsPayloadOf(request?.params) : buildsPreview ? buildPayloadOf(request?.params) : payloadOf(request?.params);
  const session = request?.sessionId === undefined ? undefined : state.sessions.get(request.sessionId);
  /*
    The effect sentence, from the closed set of templates. A `switch` on the key rather than a
    computed key, because the i18n layer wants the key as a literal — and because a `switch` that
    stops covering a template is a compile error, where a lookup would be a missing string at runtime.
  */
  const effect = tripo ? "Review this exact account, request, visibility and credit route before approving once." : automaticSpending ? "Enable generation spending without a total coin limit for the account and environment shown below." : messageCoins ? "Review the exact message, destination, account and finite total below. Message coins can pay for generation after native acceptance." : vision ? "Send these two exact native images and the complete prompt below to one paid Claude vision turn. Model scores are appraisals of the captured evidence." : buildsPreview ? `${BUILD_WARNING} Machine: ${machineName(state, request?.machineId)}.` : request === undefined ? "" : t(
    request.effectLabel === "plugin.confirm.effectSendInput" ? "workspace.pluginConfirm.effectSendInput"
      : request.effectLabel === "plugin.confirm.effectWriteFile" ? "workspace.pluginConfirm.effectWriteFile"
      : request.effectLabel === "plugin.confirm.effectOpenUrl" ? "workspace.pluginConfirm.effectOpenUrl"
      : request.effectLabel === "plugin.confirm.effectAllowance" ? "workspace.pluginConfirm.effectAllowance"
      : request.effectLabel === "plugin.confirm.effectPurchase" ? "workspace.pluginConfirm.effectPurchase"
      : request.effectLabel === "plugin.confirm.effectArcade" ? "workspace.pluginConfirm.effectArcade"
      : "workspace.pluginConfirm.effectOffMachine",
    { machine: machineName(state, request.machineId), chat: session?.name ?? request.sessionId ?? "" },
  );
  return (
    <Dialog open={request !== undefined} onOpenChange={(open) => { if (!open) request?.finish(false); }}>
      <DialogContent className={tripo || vision || messageCoins || automaticSpending ? "max-h-[90vh] overflow-y-auto font-sans" : undefined}>
        <DialogHeader>
          <DialogTitle>{tripo ? "Review Tripo account work" : automaticSpending ? "Enable unlimited Gear Zero spending?" : messageCoins ? "Review message coins" : vision ? "Run this exact vision appraisal?" : buildsPreview ? "Build and preview this project?" : t(allowance ? "workspace.pluginConfirm.titleAllowance" : purchase ? "workspace.pluginConfirm.titlePurchase" : opensUrl ? "workspace.pluginConfirm.titleOpenUrl" : "workspace.pluginConfirm.title", { plugin: request?.pluginName ?? "" })}</DialogTitle>
          <DialogDescription>{effect}</DialogDescription>
        </DialogHeader>
        {/* The id, always: a display name can be anything, and the id is what an install screen and a
            machine's roster both key on. */}
        <p className="font-mono text-2xs text-muted-foreground [overflow-wrap:anywhere]">{request?.pluginId}</p>
        {destination === undefined ? null : (
          <div data-testid="plugin-confirm-destination" className="rounded-md bg-accent px-3 py-2">
            <p data-testid="plugin-confirm-destination-host" className="max-h-16 overflow-y-auto text-sm font-medium [overflow-wrap:anywhere]">{destination.host}</p>
            <p data-testid="plugin-confirm-destination-url" className="mt-1 max-h-32 overflow-y-auto font-mono text-xs [overflow-wrap:anywhere]">{destination.url}</p>
          </div>
        )}
        {vision?.images.map(image => <figure key={image.label}><figcaption>{image.label}</figcaption><img alt={image.label} src={`data:image/png;base64,${image.png}`} className="max-h-48 max-w-full object-contain" /></figure>)}
        {payload === undefined ? null : (
          <p className={`${tripo || messageCoins || automaticSpending ? "max-h-[45vh]" : "max-h-32"} overflow-y-auto rounded-md bg-accent px-3 py-2 whitespace-pre-wrap text-xs [overflow-wrap:anywhere]`}>{payload}</p>
        )}
        {/* The limit, stated where the decision is made rather than only in the docs: this answer is
            about this call, and turning it down is always available. */}
        <p role="note" className="text-2xs text-muted-foreground">{tripo ? "This approval applies once to the complete request shown above. Standing plugin consent and automatic Gear Zero spending cannot approve Tripo credits or coin-route exceptions." : automaticSpending ? "Future generation requests on this machine can use this account without another coin-budget review. Disable automatic spending in Settings to stop new dispatch; admitted requests may still charge. Agent tool approvals still apply." : messageCoins ? "This approval applies only to this message and finite total. A saved proposal or standing plugin consent does not skip this review." : vision ? "Cadre asks before every paid vision turn. This approval applies only to these images, provider configuration, requested model and complete prompt." : buildsPreview ? "Cadre asks before every build. This approval applies only to the project, command and script shown above." : t(allowance ? "workspace.pluginConfirm.limitAllowance" : purchase ? "workspace.pluginConfirm.limitPurchase" : request?.effect === "gesture" ? request.effectLabel === "plugin.confirm.effectArcade" ? "workspace.pluginConfirm.limitEveryArcade" : "workspace.pluginConfirm.limitEveryTime" : "workspace.pluginConfirm.limit")}</p>
        <DialogFooter>
          <Button variant="ghost" onClick={() => request?.finish(false)}>{t("workspace.pluginConfirm.deny")}</Button>
          {/*
            The second choice, and it is offered only where it can mean something: a chat-bound call
            has a chat to say "in this chat" about, and an `app`- or machine-level frame does not — so
            offering it there would be a button that grants nothing, or worse, a grant recorded
            against no scope at all.
          */}
          {request?.sessionId === undefined || request.effect === "gesture" ? null : (
            <Button variant="outline" onClick={() => request.finish(true, true)}>{t("workspace.pluginConfirm.allowForChat")}</Button>
          )}
          {/* An address this dialog cannot describe is an address it does not offer to open. */}
          <Button
            disabled={automaticSpending && (payload === undefined || request?.effect !== "gesture") || messageCoins && (payload === undefined || request?.effect !== "gesture") || request?.effectLabel === VISION_CONFIRM_EFFECT && (!vision || vision.images.length !== 2 || vision.text.length > 65536 || request.effect !== "gesture") || opensUrl && destination === undefined || buildsPreview && (payload === undefined || request?.effect !== "gesture")}
            onClick={() => request?.finish(true)}
          >{automaticSpending ? "Enable unlimited automatic spending" : messageCoins ? request?.method === "message.send" ? "Send with message allowance" : "Set message allowance" : vision ? "Send one paid vision turn" : buildsPreview ? "Build and preview" : t(allowance ? "workspace.pluginConfirm.setAllowance" : opensUrl ? "workspace.pluginConfirm.openUrl" : "workspace.pluginConfirm.allow")}</Button>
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

/** Only the host's bounded complete build quote may use the expanded review surface. */
export function buildPayloadOf(params: unknown): string | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).join() !== "text") return undefined;
  const value = (params as {text?: unknown}).text;
  return typeof value === "string" && value.length > 0 && value.length <= BUILD_QUOTE_LIMIT && !value.includes("\0") ? value : undefined;
}

/** Complete bounded native message review, including its account and scope disclosure. */
export function messageCoinsPayloadOf(params: unknown): string | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).join() !== "text") return undefined;
  const text = (params as { text?: unknown }).text;
  return typeof text === "string" && text.length > 0 && text.length <= 40_000 ? text : undefined;
}

/** The one field worth showing whole when a params object has it: the text about to be sent. */
function textFieldOf(params: object): string | undefined {
  const value = (params as { text?: unknown }).text;
  return typeof value === "string" ? value : undefined;
}

/**
 * The address an `openExternal` confirmation is about, split for display, or `undefined` when the
 * params do not hold one this dialog would open.
 *
 * Re-parsed rather than trusted, although the bridge already normalised it: this component renders
 * whatever `params` it is handed, and the one thing it must never do is show a destination other
 * than the one that opens. The bridge's value is already the parser's own `href`, so re-parsing it
 * is the identity -- and an address that does not survive the bridge's rule is not drawn at all.
 */
export function destinationOf(params: unknown): { host: string; url: string } | undefined {
  const url = pluginExternalUrl((params as { url?: unknown } | null | undefined)?.url);
  return url === undefined ? undefined : { host: new URL(url).host, url };
}

/** How much of a payload the dialog renders before marking it truncated. */
export const PAYLOAD_DISPLAY_LIMIT = 2_000;

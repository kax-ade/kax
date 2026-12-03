/**
 * Machine settings › Daemon — the daemon on this box, and the fields that address it.
 *
 * # What this replaced
 *
 * `ConnectionSettings`, which was one scrolling column holding seven unrelated things under a word
 * that described at most two of them: a daemon URL, a **person's** display name, this machine's
 * default name, the running daemon's origin/versions/Stop, the whole Node runtime with its
 * three-way resolution and a download button, the relay-only switch, and a status line.
 *
 * Three changes beyond the split (design 2026-09-06, then 2026-09-07):
 *
 * - **Node.js left** for a page of its own (§4), because "which Node runs plugin services" is a
 *   setting rather than a footnote to the daemon's address.
 * - **The display-name field is gone** (§D4). It wrote `state.name`, the identity a local
 *   `client.hello` carries — and on a relay the *username* is what identifies you, so the box
 *   appeared to set your name and did not. The value survives, default and all; nothing edits it.
 * - **This machine's name left too** (2026-09-07 §D3). It is the daemon's configuration, so it is
 *   edited where every machine's is: General, which This machine now lists beside this page.
 *
 * What stays is what the *app* owns: where it looks for a daemon, and the process it may have started.
 *
 * # The order
 *
 * Daemon controls first, followed by process details and connection settings. Setup reveals the
 * address editor through a secondary button without moving the controls above it.
 */

import { Dot, Settings2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSessionState } from "../../react/context.js";
import { LocalDaemonSettings } from "../DaemonControls.js";
import { RelayOnlySwitch } from "../RelayOnlySwitch.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Button } from "../ui/button.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { parseRegistryUrl, type RegistryUrlRefusal } from "../../plugins/registryUrl.js";
import { useRemoteFeatures } from "../use-remote-features.js";
import { Tooltip } from "../ui/tooltip.js";

/**
 * How long the Registry URL field holds an admissible value before committing it.
 *
 * Long enough that typing a hostname does not commit each prefix, short enough that a person who
 * types and immediately clicks a catalog row sees the new registry. Blur and unmount commit at
 * once, so this bounds nothing but the keystroke path.
 */
export const REGISTRY_URL_COMMIT_DELAY_MS = 500;

/** Keys, not labels: resolving at module scope would freeze these in the launch language. */
const TRANSPORT_LABEL_KEYS = {
  p2p: "settings.connection.transportP2p",
  relay: "settings.connection.transportRelay",
  direct: "settings.connection.transportDirect",
} as const satisfies Record<string, MessageKey>;

/** Why a typed registry base was refused, in the reader's words. Drawn beside the box, never stored. */
const REGISTRY_REFUSAL_KEYS = {
  empty: "settings.connection.registryUrlEmpty",
  unparsable: "settings.connection.registryUrlUnparsable",
  scheme: "settings.connection.registryUrlScheme",
  tooLong: "settings.connection.registryUrlTooLong",
} as const satisfies Record<RegistryUrlRefusal, MessageKey>;

/**
 * Where the Plugin Store looks for packages — one registry, never a list (spec §3.5).
 *
 * A **draft** rather than a write-through box, unlike the daemon URL above it. A daemon URL that is
 * nonsense costs a failed connection the status line reports; a registry base that is nonsense makes
 * the catalog quietly empty, with the reason buried inside a client nothing draws. So an inadmissible
 * value is refused beside the field and never reaches the config document: the last good value keeps
 * working while the person edits.
 *
 * The draft is seeded from the stored value and dropped on blur, which is what makes an abandoned
 * half-typed URL disappear rather than sit there looking saved.
 */
function RegistryUrlField() {
  const t = useT();
  const registryUrl = useSessionState((s) => s.registryUrl);
  const setRegistryUrl = useSessionState((s) => s.setRegistryUrl);
  /** `undefined` means "showing what is stored"; a string is what is being typed. */
  const [draft, setDraft] = useState<string>();
  const [problem, setProblem] = useState<RegistryUrlRefusal>();
  /** The last admissible value typed and not yet committed, with the timer that will commit it. */
  const pending = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const commit = useCallback(() => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    const next = pending.current;
    pending.current = undefined;
    if (next !== undefined) setRegistryUrl(next);
  }, [setRegistryUrl]);

  // Committed on the way out, so leaving the field or closing the dialog loses nothing — which is
  // what lets the keystroke path wait.
  useEffect(() => commit, [commit]);

  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor="settings-registry-url" className="text-xs font-medium text-muted-foreground">
        {t("settings.connection.registryUrl")}
      </Label>
      <Input
        id="settings-registry-url"
        aria-label={t("settings.connection.registryUrlAria")}
        aria-invalid={problem !== undefined || undefined}
        value={draft ?? registryUrl}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          const parsed = parseRegistryUrl(next);
          setProblem(parsed.ok ? undefined : parsed.reason);
          if (timer.current !== undefined) clearTimeout(timer.current);
          timer.current = undefined;
          pending.current = parsed.ok ? parsed.url : undefined;
          if (!parsed.ok) return;
          /*
            Held for a moment rather than committed on the keystroke, which is what the daemon URL
            field beside it does.

            The difference is what a commit *costs* here. `setRegistryUrl` clears the catalog and
            the badge, which makes the Store's read eligible again — and the Store page stays
            mounted behind this modal, so it re-reads. Typing `https://registry.example` a character
            at a time therefore fired one catalog request per prefix that parses as a URL (from
            `https://r` on), to a dozen hostnames the person had not finished naming, each with a
            ten-second deadline, plus one config-document write per keystroke. Found by an
            independent review pass; `catalogCheck.ts` was already written to prevent exactly this
            shape of request storm from the search box, and this route walked around it.

            `commit` runs on blur and on unmount, so the wait costs no edit.
          */
          timer.current = setTimeout(commit, REGISTRY_URL_COMMIT_DELAY_MS);
        }}
        onBlur={() => {
          commit();
          setDraft(undefined);
          setProblem(undefined);
        }}
      />
      {problem === undefined
        ? <span className="text-2xs text-muted-foreground">{t("settings.connection.registryUrlHint")}</span>
        : <span role="alert" className="text-2xs text-destructive">{t(REGISTRY_REFUSAL_KEYS[problem])}</span>}
    </div>
  );
}

export function EngineSettings({ setup = false }: { setup?: boolean } = {}) {
  const t = useT();
  const remote = useRemoteFeatures();
  const [showAddress, setShowAddress] = useState(false);
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const setDaemonUrl = useSessionState((s) => s.setDaemonUrl);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode
    ? t(TRANSPORT_LABEL_KEYS[transportMode.mode as keyof typeof TRANSPORT_LABEL_KEYS] ?? "settings.connection.transportDirect")
    : t("settings.connection.transportUnknown");

  return (
    <div className="flex flex-col gap-4 text-sm">
      {!setup ? <p className="text-xs text-muted-foreground">{t("settings.connection.engineLead")}</p> : null}



      {/* The bundled-daemon spec's running-daemon surface: origin, versions and the Stop it only
          offers for a daemon this session started. Renders nothing where there is no local daemon
          to manage (the web build, and any caller that did not mount `LocalDaemonProvider`). */}
      <LocalDaemonSettings connectionControl={setup ? <Tooltip label={t("settings.quickSetup.engineAddress")}><Button variant="ghost" size="icon" aria-label={t("settings.quickSetup.engineAddress")} aria-expanded={showAddress} onClick={() => setShowAddress((value) => !value)}><Settings2 className="text-muted-foreground" aria-hidden /></Button></Tooltip> : undefined} />

      {!setup || showAddress ? <div className="flex flex-col gap-1">
        <Label htmlFor="settings-daemon-url" className="text-xs font-medium text-muted-foreground">{t("settings.connection.daemonUrl")}</Label>
        <Input id="settings-daemon-url" aria-label={t("settings.connection.daemonUrlAria")} value={daemonUrl} onChange={(e) => setDaemonUrl(e.target.value)} />
        {connection === "connected" ? <span className="text-xs text-muted-foreground">{t("settings.connection.applyOnNextConnect")}</span> : null}
      </div> : null}

      {!setup ? <RegistryUrlField /> : null}

      {/*
        §4.3: the switch mutates one specific server, so it renders nothing when there is none
        and nothing while a local context is active. That gate lives inside `RelayOnlySwitch` (it
        returns null without an active server) rather than being restated here, so the two
        surfaces that mount it cannot come to disagree about when it applies. The daemon URL and
        the status line are local mode's own settings and stay unconditional.
      */}
      <RelayOnlySwitch id="settings-relay-only" />

      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{t("settings.connection.status")} <span className="text-foreground">{connection}</span> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {t("settings.connection.transport")} <span className="text-foreground">{transportLabel}</span></span>
      </div>

      {/*
        #752 / #169 §0: the alpha is `distributed` only - no workspace archives, so a session's
        content lives on the machine that ran it and nowhere else. Said here, on the page about this
        machine's engine, because that is the thing whose loss costs the session - and said in plain
        words, including what *does* still reach the relay, because "nothing leaves your machine"
        would be false.
      */}
      {!setup ? <section aria-labelledby="settings-storage-heading" className="flex flex-col gap-1">
        <h3 id="settings-storage-heading" className="text-xs font-medium text-muted-foreground">
          {t("settings.connection.storageHeading")}
        </h3>
        {/* Remote workspaces off: there is no relay in this person's app, so neither sentence names one. */}
        <p className="text-xs text-muted-foreground">{t(remote ? "settings.connection.storageLocal" : "settings.connection.storageLocalOnly")}</p>
        {remote ? <p className="text-xs text-muted-foreground">{t("settings.connection.storageRelay")}</p> : null}
      </section> : null}
    </div>
  );
}

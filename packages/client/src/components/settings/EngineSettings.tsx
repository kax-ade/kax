/**
 * Settings › This machine › Engine — the daemon on this box, and the two fields that address it.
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
 * The field first, then what the engine reports. A reader here is either editing an address or
 * reading a diagnosis, and the editable line is short against the block's fifteen — under it, it
 * was below the fold on a 560px dialog.
 */

import { Dot } from "lucide-react";
import { useState } from "react";
import { useSessionState } from "../../react/context.js";
import { LocalDaemonSettings } from "../DaemonControls.js";
import { RelayOnlySwitch } from "../RelayOnlySwitch.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { parseRegistryUrl, type RegistryUrlRefusal } from "../../plugins/registryUrl.js";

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
          // Committed on every admissible keystroke, exactly as the daemon URL is: there is no Save
          // on this page, so waiting for blur would lose the edit of anyone who closes the dialog.
          if (parsed.ok) setRegistryUrl(parsed.url);
        }}
        onBlur={() => {
          setDraft(undefined);
          setProblem(undefined);
        }}
      />
      {problem === undefined
        ? <span className="text-[10px] text-muted-foreground">{t("settings.connection.registryUrlHint")}</span>
        : <span role="alert" className="text-[10px] text-destructive">{t(REGISTRY_REFUSAL_KEYS[problem])}</span>}
    </div>
  );
}

export function EngineSettings() {
  const t = useT();
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const setDaemonUrl = useSessionState((s) => s.setDaemonUrl);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode
    ? t(TRANSPORT_LABEL_KEYS[transportMode.mode as keyof typeof TRANSPORT_LABEL_KEYS] ?? "settings.connection.transportDirect")
    : t("settings.connection.transportUnknown");

  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="text-xs text-muted-foreground">{t("settings.connection.engineLead")}</p>

      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-daemon-url" className="text-xs font-medium text-muted-foreground">{t("settings.connection.daemonUrl")}</Label>
        <Input id="settings-daemon-url" aria-label={t("settings.connection.daemonUrlAria")} value={daemonUrl} onChange={(e) => setDaemonUrl(e.target.value)} />
        {connection === "connected" ? <span className="text-[10px] text-muted-foreground">{t("settings.connection.applyOnNextConnect")}</span> : null}
      </div>

      <RegistryUrlField />

      {/* The bundled-daemon spec's running-daemon surface: origin, versions and the Stop it only
          offers for a daemon this session started. Renders nothing where there is no local daemon
          to manage (the web build, and any caller that did not mount `LocalDaemonProvider`). */}
      <LocalDaemonSettings />

      {/*
        §4.3: the switch mutates one specific server, so it renders nothing when there is none
        and nothing while a local context is active. That gate lives inside `RelayOnlySwitch` (it
        returns null without an active server) rather than being restated here, so the two
        surfaces that mount it cannot come to disagree about when it applies. The daemon URL and
        the status line are local mode's own settings and stay unconditional.
      */}
      <RelayOnlySwitch id="settings-relay-only" />

      <div className="text-xs text-muted-foreground">
        {t("settings.connection.status")} <span className="text-foreground">{connection}</span> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {t("settings.connection.transport")} <span className="text-foreground">{transportLabel}</span>
      </div>
    </div>
  );
}

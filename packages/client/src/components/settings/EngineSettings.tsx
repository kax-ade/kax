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
import { useSessionState } from "../../react/context.js";
import { LocalDaemonSettings } from "../DaemonControls.js";
import { RelayOnlySwitch } from "../RelayOnlySwitch.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { useT, type MessageKey } from "../../i18n/index.js";

/** Keys, not labels: resolving at module scope would freeze these in the launch language. */
const TRANSPORT_LABEL_KEYS = {
  p2p: "settings.connection.transportP2p",
  relay: "settings.connection.transportRelay",
  direct: "settings.connection.transportDirect",
} as const satisfies Record<string, MessageKey>;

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

      {/*
        #752 / #169 §0: the alpha is `distributed` only - no workspace archives, so a session's
        content lives on the machine that ran it and nowhere else. Said here, on the page about this
        machine's engine, because that is the thing whose loss costs the session - and said in plain
        words, including what *does* still reach the relay, because "nothing leaves your machine"
        would be false.
      */}
      <section aria-labelledby="settings-storage-heading" className="flex flex-col gap-1">
        <h3 id="settings-storage-heading" className="text-xs font-medium text-muted-foreground">
          {t("settings.connection.storageHeading")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("settings.connection.storageLocal")}</p>
        <p className="text-xs text-muted-foreground">{t("settings.connection.storageRelay")}</p>
      </section>
    </div>
  );
}

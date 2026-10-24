/**
 * The one thing between a person and a package that will run with the daemon's authority.
 *
 * # Why it confirms a *source* and not a plugin
 *
 * There is no manifest to show. A package's `manifest.json` is inside an archive nobody in this
 * window opens — the daemon unpacks and validates it (`crates/cadred/src/plugins/install.rs`), for
 * the reasons `src/tauri/pluginArchive.ts` sets out — so before an install there is no name, no
 * version, and no declared permission list to put in front of the reader. A dialog that showed a
 * plugin's name here could only have got it by trusting a file name, which is exactly the string an
 * attacker controls.
 *
 * So this dialog confirms the two things that *are* known: **where the package is coming from**, in
 * full and untruncated, and **what installing one means in this release** — which is the fixed
 * sentence below. That sentence is the whole security disclosure at this point in the product's life:
 * there is no per-permission prompt yet, a manifest's `permissions` are granted as declared, and a
 * `service` contribution runs as a child of the daemon with the daemon's own access. Nobody can
 * consent to that if it is not said, so it is said here, every time, unconditionally — a caller
 * cannot suppress it and there is no branch that omits it.
 */

import { Button } from "../ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import type { PluginInstallRequestMsg, PluginPermission } from "@cadre/protocol";
import { describeSource } from "./pluginInstallSources.js";

/**
 * The label a permission is drawn with, in one place for both surfaces that draw one.
 *
 * The Store's details drawer and this dialog's delta list are the two, and they must not disagree:
 * a permission that reads "Session data" on a plugin's card and something else in the confirmation
 * is a reader having to work out whether the two are the same thing, in the one dialog whose job is
 * to say plainly what is being granted.
 *
 * `satisfies` rather than a bare `Record`, so a permission added to the enum stops this compiling
 * until it has a label -- a chip with no key would render the key itself, and the removal of a value
 * from the enum is caught the same way.
 */
export const PERMISSION_KEYS = {
  network: "workspace.pluginStore.permissionNetwork",
  storage: "workspace.pluginStore.permissionStorage",
  downloads: "workspace.pluginStore.permissionDownloads",
  panel: "workspace.pluginStore.permissionPanel",
  "data:sessions": "workspace.pluginStore.permissionDataSessions",
  "data:git": "workspace.pluginStore.permissionDataGit",
  "data:files": "workspace.pluginStore.permissionDataFiles",
} as const satisfies Record<PluginPermission, MessageKey>;

/**
 * What a **registry** source adds, and what a file or a URL cannot.
 *
 * The paragraph above holds for a path and a URL: nobody in this window has opened the archive, so
 * there is nothing to name. A registry install is the exception, and only because the registry
 * *answered a version document* before this dialog opened — so the name, publisher and version here
 * are a service's claims about the id that is about to be fetched, not a file name.
 *
 * They do not replace the source line or the permission sentence; they sit above them. A person
 * still needs to see which registry, because a name a stranger's registry chose is not evidence of
 * anything.
 *
 * `permissions` is the registry's copy of the manifest's declared list (#1103), and is drawn as the
 * registry's claim rather than the package's: the archive has not been opened, so the dialog says
 * whose list it is and that the installed package's own list is on its Store row afterwards.
 *
 * `sha256` is present only when the release ships **one** archive. A version with a per-platform
 * asset each has several digests and the daemon picks by platform, so naming one here would be a
 * digest for bytes that may not be the ones installed — worse than saying nothing, because it looks
 * checkable.
 */
export interface PluginInstallDetails {
  name: string;
  publisher: string;
  version: string;
  /** What the registry's copy of the manifest declares. */
  permissions: readonly PluginPermission[];
  sha256?: string;
}

/**
 * The widening confirmation's payload — what the install screen has to say when the incoming
 * declaration is not the one the person agreed to (spec 2026-09-30 §5.3).
 *
 * # Why this is a second mode and not a variant of `details`
 *
 * `details` is the *registry's* account of a package, and it is absent for a file and a URL because
 * nobody in this window has opened the archive. This is the opposite kind of fact: it comes from the
 * daemon, after the archive was unpacked and the two declarations were compared. A dialog cannot
 * show it *before* an install, because before an install there is nothing to compare — which is
 * exactly why the rule raises a **second** screen rather than a richer first one.
 */
export interface PluginPermissionChange {
  /** The incoming version, so the sentence can name what is being installed. */
  version: string;
  /**
   * What this declaration has and the installed one did not.
   *
   * **Three states, and they are not the same fact.** A non-empty list names the additions. An
   * **empty** list is the daemon saying the set changed with nothing added — a withdrawal, and the
   * screen says so. `undefined` is a daemon that raised the question without supplying a delta,
   * which says nothing about the direction; the screen then uses neutral wording rather than
   * asserting a removal nobody reported. Collapsing the last two into one is the defect an
   * independent review caught in the first version of this.
   */
  added: readonly PluginPermission[] | undefined;
}

export function PluginInstallDialog({
  source,
  machineName,
  details,
  change,
  onConfirm,
  onCancel,
}: {
  /**
   * Where the package is coming from, or **absent on a re-raised screen** — that screen is about a
   * package already on the machine, and naming a source for it would be inventing one.
   */
  source?: PluginInstallRequestMsg;
  /** The machine the package is going onto; named because "this machine" is ambiguous over a relay. */
  machineName: string;
  details?: PluginInstallDetails;
  /**
   * Present when this install **changes what the package declares**, which is the case the screen is
   * raised for a second time and the plugin is left disabled until this dialog is answered.
   */
  change?: PluginPermissionChange;
  onConfirm: (source: PluginInstallRequestMsg | undefined) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const described = source === undefined ? undefined : describeSource(source);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t(
              change === undefined
                ? "workspace.pluginStore.packageConfirmTitle"
                : "workspace.pluginStore.packageConfirmChangedTitle",
            )}
          </DialogTitle>
          <DialogDescription>
            {/*
              Per source, because only one of the two is true: a `path` names a file already on that
              machine's disk and nothing is fetched, while a URL is downloaded over the daemon's own
              link. Saying "download" for a local file would be inaccurate in the one dialog whose
              whole job is to state accurately what is about to happen.

              A re-raised screen says **what changed** instead, and says it first: the source line
              below is unchanged from the first time and is not what the person is being asked about.
              "This version is already installed and turned off until you answer" is the fact that
              makes the re-raise a confirmation rather than a re-prompt.
            */}
            {change === undefined
              ? t(
                  source?.kind === "path"
                    ? "workspace.pluginStore.packageConfirmLeadFile"
                    : "workspace.pluginStore.packageConfirmLead",
                  { machine: machineName },
                )
              : t(
                  change.added === undefined
                    ? "workspace.pluginStore.packageConfirmChanged"
                    : change.added.length === 0
                      ? "workspace.pluginStore.packageConfirmChangedRemoved"
                      : "workspace.pluginStore.packageConfirmChangedAdded",
                  { machine: machineName, version: change.version },
                )}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          {change !== undefined && change.added !== undefined && change.added.length > 0 ? (
            /*
              **The delta, and only the delta.** Not the incoming set: a list that showed every
              permission the new version declares would make the person diff two lists by eye to find
              the one line that is new, in the one dialog where the new line is the whole question.
              Each row is the same label the Store's own card uses, so a permission reads the same in
              both places.
            */
            <ul data-testid="plugin-install-added" className="grid gap-1">
              {change.added.map((permission) => (
                <li key={permission} className="rounded-md bg-accent px-3 py-2 text-xs font-medium">
                  {t(PERMISSION_KEYS[permission])}
                </li>
              ))}
            </ul>
          ) : null}
          {details ? (

            <dl data-testid="plugin-install-details" className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted-foreground">{t("workspace.pluginStore.catalogConfirmPlugin")}</dt>
              <dd className="min-w-0 font-medium [overflow-wrap:anywhere]">{details.name}</dd>
              <dt className="text-muted-foreground">{t("workspace.pluginStore.catalogConfirmPublisher")}</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">{details.publisher}</dd>
              <dt className="text-muted-foreground">{t("workspace.pluginStore.catalogConfirmVersion")}</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">{details.version}</dd>
              <dt className="text-muted-foreground">{t("workspace.pluginStore.catalogConfirmPermissions")}</dt>
              <dd className="min-w-0" data-testid="plugin-install-permissions">
                {details.permissions.length === 0 ? (
                  <span className="text-muted-foreground">{t("workspace.pluginStore.permissionsNone")}</span>
                ) : (
                  <ul className="flex flex-wrap gap-1">
                    {/* The same labels as the Store's details drawer, so a permission reads the same in both. */}
                    {details.permissions.map((permission) => (
                      <li key={permission} className="rounded bg-accent px-2 py-0.5 text-xs text-muted-foreground">
                        {t(PERMISSION_KEYS[permission])}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-1 text-muted-foreground">{t("workspace.pluginStore.catalogConfirmPermissionsNote")}</p>
              </dd>
              {details.sha256 === undefined ? null : (
                <>
                  <dt className="text-muted-foreground">{t("workspace.pluginStore.catalogConfirmDigest")}</dt>
                  <dd className="min-w-0 break-all font-mono text-muted-foreground">{details.sha256}</dd>
                </>
              )}
            </dl>
          ) : null}
          {described === undefined ? null : (
          <div className="grid gap-1">
            <span className="text-xs text-muted-foreground">{t("workspace.pluginStore.packageConfirmSource")}</span>
            <span className="font-medium [overflow-wrap:anywhere]">{described.label}</span>
            {/*
              The whole path or URL, verbatim and in monospace. Not truncated and not elided: this
              line is the only chance the reader has to notice that the host is not the one they
              meant, and a middle ellipsis is precisely where a lookalike hostname hides.
            */}
            {described.detail === described.label ? null : (
              <code className="break-all font-mono text-xs text-muted-foreground">{described.detail}</code>
            )}
          </div>
          )}
          <p role="note" className="rounded-md bg-accent px-3 py-2 text-xs text-muted-foreground">
            {t("workspace.pluginStore.packageConfirmPermissions")}
          </p>
        </div>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onCancel}>
            {t(
              change === undefined
                ? "workspace.pluginStore.packageConfirmCancel"
                : "workspace.pluginStore.packageConfirmChangedDecline",
            )}
          </Button>
          <Button size="sm" onClick={() => onConfirm(source)}>
            {t(
              change === undefined
                ? "workspace.pluginStore.packageConfirmAdd"
                : "workspace.pluginStore.packageConfirmChangedAccept",
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

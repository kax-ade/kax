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
import { useT } from "../../i18n/index.js";
import type { PluginInstallRequestMsg } from "@cadre/protocol";
import { describeSource } from "./pluginInstallSources.js";

export function PluginInstallDialog({
  source,
  machineName,
  onConfirm,
  onCancel,
}: {
  source: PluginInstallRequestMsg;
  /** The machine the package is going onto; named because "this machine" is ambiguous over a relay. */
  machineName: string;
  onConfirm: (source: PluginInstallRequestMsg) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const { label, detail } = describeSource(source);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("workspace.pluginStore.packageConfirmTitle")}</DialogTitle>
          <DialogDescription>
            {/*
              Per source, because only one of the two is true: a `path` names a file already on that
              machine's disk and nothing is fetched, while a URL is downloaded over the daemon's own
              link. Saying "download" for a local file would be inaccurate in the one dialog whose
              whole job is to state accurately what is about to happen.
            */}
            {t(
              source.kind === "path"
                ? "workspace.pluginStore.packageConfirmLeadFile"
                : "workspace.pluginStore.packageConfirmLead",
              { machine: machineName },
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          <div className="grid gap-1">
            <span className="text-xs text-muted-foreground">{t("workspace.pluginStore.packageConfirmSource")}</span>
            <span className="font-medium [overflow-wrap:anywhere]">{label}</span>
            {/*
              The whole path or URL, verbatim and in monospace. Not truncated and not elided: this
              line is the only chance the reader has to notice that the host is not the one they
              meant, and a middle ellipsis is precisely where a lookalike hostname hides.
            */}
            {detail === label ? null : (
              <code className="break-all font-mono text-xs text-muted-foreground">{detail}</code>
            )}
          </div>
          <p role="note" className="rounded-md bg-accent px-3 py-2 text-xs text-muted-foreground">
            {t("workspace.pluginStore.packageConfirmPermissions")}
          </p>
        </div>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onCancel}>
            {t("workspace.pluginStore.packageConfirmCancel")}
          </Button>
          <Button size="sm" onClick={() => onConfirm(source)}>
            {t("workspace.pluginStore.packageConfirmAdd")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

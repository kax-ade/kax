import { useState } from "react";
import { KeyRound, Plus, X } from "lucide-react";
import { reconstructFromOpenedShares, type ReconstructionCheck } from "../crypto/shamir.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { Textarea } from "./ui/textarea.js";
import { Tooltip } from "./ui/tooltip.js";

export interface RecoveryCeremonyDialogProps {
  flow: "guardians" | "org-key";
  /**
   * Authenticates what the quorum reconstructs — `matchesPublicKey(...)` for guardians,
   * `orgSecretOpensArchive(contents, ...)` for an archive's org key. Required, because it is what
   * turns a mistyped share from silent garbage into a stated error (issue #143): the shares
   * themselves carry nothing to check against.
   */
  check: ReconstructionCheck;
  threshold?: number;
  onRecovered: (secretB64: string) => void;
  onClose: () => void;
}

export function RecoveryCeremonyDialog({
  flow,
  check,
  threshold = flow === "org-key" ? 3 : 2,
  onRecovered,
  onClose,
}: RecoveryCeremonyDialogProps) {
  const t = useT();
  const [shares, setShares] = useState<string[]>(() => Array.from({ length: threshold }, () => ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  function updateShare(index: number, value: string): void {
    setShares((current) => current.map((share, i) => (i === index ? value : share)));
  }

  async function reconstruct(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      const secret = await reconstructFromOpenedShares(
        shares.map((share) => share.trim()).filter(Boolean),
        check,
      );
      onRecovered(secret);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-lg">
        <DialogHeader className="flex-row items-center justify-between space-y-0 text-left">
          <DialogTitle>
            {flow === "org-key"
              ? t("signin.recoveryCeremony.titleOrgKey")
              : t("signin.recoveryCeremony.titleGuardians")}
          </DialogTitle>
          <Tooltip label={t("signin.recoveryCeremony.closeAria")}><Button variant="ghost" size="icon" aria-label={t("signin.recoveryCeremony.closeAria")} onClick={onClose}>
            <X aria-hidden className="h-4 w-4" />
          </Button></Tooltip>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {shares.map((share, index) => (
            <div key={index} className="flex flex-col gap-1.5">
              <Label htmlFor={`recovery-share-${index}`} className="text-xs">{t("signin.recoveryCeremony.shareLabel", { n: index + 1 })}</Label>
              <Textarea
                id={`recovery-share-${index}`}
                aria-label={t("signin.recoveryCeremony.shareAria", { n: index + 1 })}
                className="resize-y font-mono text-xs"
                value={share}
                onChange={(event) => updateShare(index, event.target.value)}
              />
            </div>
          ))}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => setShares((current) => [...current, ""])}>
              <Plus aria-hidden />
              {t("signin.recoveryCeremony.addShare")}
            </Button>
            <Button type="button" onClick={() => void reconstruct()} disabled={busy || shares.filter((share) => share.trim()).length < threshold}>
              <KeyRound aria-hidden />
              {busy
                ? t("signin.recoveryCeremony.reconstructing")
                : t("signin.recoveryCeremony.reconstructCta")}
            </Button>
          </div>

          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

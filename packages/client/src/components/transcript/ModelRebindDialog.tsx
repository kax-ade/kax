import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";

/**
 * Confirmation dialog for a T1 model rebind (`session.rebind { to: { model }, acceptTier: "T1" }`)
 * on vendors that cannot change model in place (Codex and Gemini) (#998 §2).
 *
 * Shared by both `/model <id>` and `ComposerModelPicker` so the command and the picker beside it
 * offer identical confirmation semantics before restarting the agent process.
 */
export function ModelRebindDialog({
  open,
  vendorName,
  modelLabel,
  onConfirm,
  onClose,
}: {
  open: boolean;
  vendorName: string;
  modelLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-md" data-testid="model-rebind-dialog">
        <DialogHeader>
          <DialogTitle>{t("session.modelRebind.title")}</DialogTitle>
          <DialogDescription>
            {t("session.modelRebind.description", { vendor: vendorName, model: modelLabel })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("session.modelRebind.cancel")}
          </Button>
          <Button
            type="button"
            data-testid="model-rebind-confirm"
            onClick={onConfirm}
          >
            {t("session.modelRebind.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

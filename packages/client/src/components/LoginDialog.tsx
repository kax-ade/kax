import type { ReactElement } from "react";
import { useSessionState } from "../react/context.js";
import { LoginPanel } from "./LoginPanel.js";
import { Dialog, DialogContent } from "./ui/dialog.js";

/**
 * Modal host for the shared `LoginPanel` (§4.4). `LoginPanel` itself is unchanged; `onLogin`
 * here reproduces its default `completeLogin` behaviour and then closes the dialog. One
 * implementation, three hosts (the `AppShell` gate overlay, `AddWorkspaceDialog`, and this),
 * no duplicated sign-in logic.
 */
export function LoginDialog({ onClose }: { onClose: () => void }): ReactElement {
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);
  const setActiveScope = useSessionState((s) => s.setActiveScope);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* p-0: LoginPanel brings its own padding and card, so the dialog supplies only the frame. */}
      <DialogContent aria-label="sign in" className="max-h-[90vh] max-w-xl overflow-y-auto p-0">
        <LoginPanel
          onLogin={(account) => {
            addRelayAccount(account);
            ensureContextForAccount(account);
            setActiveScope({ contextId: account.relayUrl });
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

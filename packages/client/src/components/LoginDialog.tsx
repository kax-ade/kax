import { useEffect, useRef, type ReactElement } from "react";
import { useController, useSessionState } from "../react/context.js";
import { LoginPanel } from "./LoginPanel.js";
import { Dialog, DialogContent } from "./ui/dialog.js";

/**
 * Modal host for the shared `LoginPanel` (§4.4). `LoginPanel` itself is unchanged. One
 * implementation, three hosts (the `AppShell` gate overlay, `AddWorkspaceDialog`, and this),
 * no duplicated sign-in logic.
 */
export function LoginDialog({ onClose }: { onClose: () => void }): ReactElement {
  const controller = useController();
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);

  /**
   * `LoginPanel` drives a device flow it cannot be told to abandon: unmounting this dialog does
   * not stop its poll, so an approval granted after the user dismissed the modal would still
   * arrive here and sign them in against their wishes. Completion is therefore ignored once the
   * host is gone.
   */
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* p-0: LoginPanel brings its own padding and card, so the dialog supplies only the frame. */}
      <DialogContent aria-label="sign in" className="max-h-[90vh] max-w-xl overflow-y-auto p-0">
        <LoginPanel
          onLogin={(account) => {
            if (!live.current) return;
            addRelayAccount(account);
            // Not `setActiveScope`: signing in from the rail happens while the engine is already
            // connected to the local daemon, so merely re-pointing the active context would leave
            // that socket live and file its events under the new relay context. `switchContext`
            // disconnects, bootstraps the account's context and dials the relay fan-out.
            void controller.switchContext({ contextId: account.relayUrl });
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

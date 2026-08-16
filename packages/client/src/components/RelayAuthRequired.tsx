import { useState } from "react";
import { useSessionState } from "../react/context.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { Button } from "./ui/button.js";
import { SignInDialog } from "./SignInDialog.js";

/**
 * The gate over the editor when the active relay context has no usable account.
 *
 * # Why this still exists
 *
 * The sign-in redesign moves the entry point to the rail's `+`, and the first draft of it
 * deleted this overlay outright on the argument that you cannot select a relay you are not
 * signed in to. That argument is wrong, and a review caught it: an account can be *persisted*
 * and no longer valid. Tokens expire, a device gets revoked, an account is removed on the relay,
 * settings are restored onto a new machine. In every one of those the app boots straight into a
 * relay context whose credentials do not work.
 *
 * Deleting the gate would leave that state with a blank editor and nothing to press, so the
 * gate stays. What changed is what it offers: it used to *be* the sign-in form, and now it is a
 * short explanation plus a button that opens the same dialog the rail opens, pre-filled with
 * the relay in question. One implementation of sign-in, reached from two places, rather than
 * two implementations.
 */
export function RelayAuthRequired({ relayUrl }: { relayUrl?: string }) {
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);
  const [open, setOpen] = useState(false);

  function signedIn(account: PersistedRelayAccount): void {
    addRelayAccount(account);
    ensureContextForAccount(account);
    setOpen(false);
  }

  return (
    <section
      aria-label="relay sign-in required"
      className="mx-auto flex h-full max-w-md flex-col justify-center px-6 py-10 text-center"
    >
      <h1 className="font-display text-xl font-semibold tracking-tight">Sign in to continue</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {relayUrl
          ? `This workspace is on ${hostOf(relayUrl)}, and this device isn't signed in to it any more.`
          : "This device isn't signed in to a relay."}
      </p>
      <div className="mt-5">
        <Button type="button" onClick={() => setOpen(true)}>
          Sign in
        </Button>
      </div>
      {open ? (
        <SignInDialog
          initialRelayUrl={relayUrl}
          onClose={() => setOpen(false)}
          onSignedIn={signedIn}
          onPersist={(account) => {
            addRelayAccount(account);
            ensureContextForAccount(account);
          }}
        />
      ) : null}
    </section>
  );
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

import { useState } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import type { JoinedServer } from "../store/context.js";
import { Button } from "./ui/button.js";
import { SignInDialog } from "./SignInDialog.js";

/**
 * The gate over the editor when the active relay context has no usable membership.
 *
 * # Why this still exists
 *
 * The sign-in redesign moves the entry point to the rail's `+`, and the first draft of it
 * deleted this overlay outright on the argument that you cannot select a relay you are not
 * signed in to. That argument is wrong, and a review caught it: a membership can be *persisted*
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
  const t = useT();
  const addServer = useSessionState((s) => s.addServer);
  const ensureContextForServer = useSessionState((s) => s.ensureContextForServer);
  const [open, setOpen] = useState(false);

  function signedIn(server: JoinedServer): void {
    addServer(server);
    ensureContextForServer(server);
    setOpen(false);
  }

  return (
    <section
      aria-label={t("connection.relayAuthRequired.sectionAria")}
      className="mx-auto flex h-full max-w-md flex-col overflow-y-auto px-6 py-10 [&>*:first-child]:mt-auto [&>*:last-child]:mb-auto text-center"
    >
      <h1 className="font-display text-xl font-semibold tracking-tight">{t("connection.relayAuthRequired.title")}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {relayUrl
          ? t("connection.relayAuthRequired.bodyWithRelay", { host: hostOf(relayUrl) })
          : t("connection.relayAuthRequired.bodyNoRelay")}
      </p>
      <div className="mt-5">
        <Button type="button" onClick={() => setOpen(true)}>
          {t("connection.relayAuthRequired.signIn")}
        </Button>
      </div>
      {open ? (
        <SignInDialog
          initialRelayUrl={relayUrl}
          onClose={() => setOpen(false)}
          onSignedIn={signedIn}
          onPersist={(server) => {
            addServer(server);
            ensureContextForServer(server);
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

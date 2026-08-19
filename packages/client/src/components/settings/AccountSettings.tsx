import { useEffect, useState } from "react";
import { useSessionState } from "../../react/context.js";
import { getRecoveryStatus } from "../../relay/recovery.js";
import type { JoinedServer } from "../../store/context.js";
import { RegenerateRecoveryCode, type RegenerateRecoveryCodeProps } from "./RegenerateRecoveryCode.js";

/**
 * Recovery, per joined server.
 *
 * # Why this section exists rather than an item in the server menu
 *
 * `ServerMenu` is the closest thing this product has to an account corner, and its own header
 * explains why it is the wrong home: per-row actions made the menu N x 3 items and put a destructive
 * one a keystroke from a row you meant to select. The Connection section is the other candidate and
 * is about reaching the daemon and the relay, not about keys. So: a section, one row per membership,
 * where a destructive-ish action can be read before it is pressed.
 *
 * # Why the status needs two sources
 *
 * Neither side knows the whole answer. The relay knows whether the *account* has a recovery key
 * (`GET /auth/recovery/status`); only this client knows whether *this device* holds the USK, because
 * a device that took "Continue without recovery" at sign-in is fully registered and holds none. Asking
 * one and not the other produces a button that either lies or errors, so both are consulted and the
 * three resulting states are named on screen.
 */
type RowState =
  | { kind: "loading" }
  | { kind: "unreachable"; detail: string }
  | { kind: "unprovisioned" }
  | { kind: "provisioned-elsewhere" }
  | { kind: "rotatable" };

/**
 * The seams the tests and the screenshot scenarios drive, in one bag rather than five drilled props.
 *
 * `statusImpl` is injected rather than driven through `fetchImpl` because `getRecoveryStatus` opens
 * with the relay's challenge/verify handshake, which signs with tweetnacl -- and under jsdom that is
 * the same foreign-realm `Uint8Array` refusal that keeps the crypto tests in node. Injecting the
 * probe keeps this component's own tests about what it does with the two facts, which is its job;
 * the probe itself is already covered by `relay/recovery.test.ts`.
 */
export type AccountSettingsProps = Pick<
  RegenerateRecoveryCodeProps,
  "fetchImpl" | "rotateImpl" | "saveImpl" | "now"
> & {
  statusImpl?: typeof getRecoveryStatus;
};

export function AccountSettings(injected: AccountSettingsProps = {}) {
  const servers = useSessionState((s) => s.servers);

  if (servers.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No servers joined. Recovery is set up when you sign in to a relay.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      {servers.map((server) => (
        <ServerRecoveryRow key={server.serverId} server={server} injected={injected} />
      ))}
    </div>
  );
}

function ServerRecoveryRow({ server, injected }: { server: JoinedServer; injected: AccountSettingsProps }) {
  const [state, setState] = useState<RowState>({ kind: "loading" });
  const holdsUsk = Boolean(server.usk ?? server.recoverySecretKey);
  const { fetchImpl, statusImpl = getRecoveryStatus } = injected;

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        const status = await statusImpl(server.relayUrl, server, fetchImpl);
        if (cancelled) return;
        if (!status.provisioned) {
          setState({ kind: "unprovisioned" });
          return;
        }
        setState(holdsUsk ? { kind: "rotatable" } : { kind: "provisioned-elsewhere" });
      } catch (err) {
        if (cancelled) return;
        // A relay that cannot be reached is reported as such rather than as "not set up", which would
        // invite a user to provision a second key over a first one they still have.
        setState({ kind: "unreachable", detail: err instanceof Error ? err.message : String(err) });
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [server, fetchImpl, statusImpl, holdsUsk]);

  return (
    <div className="grid gap-2 border-b border-border pb-4 last:border-b-0 last:pb-0">
      <div>
        <div className="font-medium">{hostLabel(server.relayUrl)}</div>
        <div className="text-xs text-muted-foreground">as {server.displayName}</div>
      </div>
      <RowBody state={state} server={server} injected={injected} />
    </div>
  );
}

function RowBody({ state, server, injected }: { state: RowState; server: JoinedServer; injected: AccountSettingsProps }) {
  switch (state.kind) {
    case "loading":
      return <p className="text-xs text-muted-foreground">Recovery code: checking...</p>;
    case "unreachable":
      return (
        <div className="grid gap-1">
          <p className="text-xs text-muted-foreground">Recovery code: could not be checked</p>
          <p className="text-xs text-destructive">{state.detail}</p>
        </div>
      );
    case "unprovisioned":
      return (
        <div className="grid gap-1">
          <p className="text-xs text-muted-foreground">Recovery code: never set up</p>
          <p className="text-xs text-muted-foreground">Sign in again on this server to set one up.</p>
        </div>
      );
    case "provisioned-elsewhere":
      return (
        <div className="grid gap-1">
          <p className="text-xs text-muted-foreground">Recovery code: configured, but not on this device</p>
          <p className="text-xs text-muted-foreground">
            This device skipped recovery, so it holds no key to re-wrap. Use a device that has it, or
            your guardians.
          </p>
        </div>
      );
    case "rotatable":
      return (
        <div className="grid gap-2">
          <p className="text-xs text-muted-foreground">Recovery code: configured</p>
          <RegenerateRecoveryCode server={server} {...injected} />
        </div>
      );
  }
}

/** Host and port, since two memberships can differ only by port in dev. */
function hostLabel(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

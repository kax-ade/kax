import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { signingKeyMatchesPublicKey } from "@cadre/crypto";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { getRecoveryStatus } from "../../relay/recovery.js";
import { deleteAvatar, fetchCurrentAvatarUrl, forgetAvatars, putAvatar } from "../../relay/avatar.js";
import { toAvatarPng } from "../../lib/avatar-image.js";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import type { JoinedServer } from "../../store/context.js";
import { Avatar } from "../Avatar.js";
import { RegenerateRecoveryCode, type RegenerateRecoveryCodeProps } from "./RegenerateRecoveryCode.js";
import { DeviceApprovals, type DeviceApprovalsProps } from "./DeviceApprovals.js";
import { ApproveSignInDialog } from "../signin/ApproveSignInDialog.js";
import { ExportRecoveryKey, type ExportRecoveryKeyProps } from "./ExportRecoveryKey.js";
import { ResetRecoveryIdentity, type ResetRecoveryIdentityProps } from "./ResetRecoveryIdentity.js";
import { DeleteAccount, type DeleteAccountProps } from "./DeleteAccount.js";
import { DownloadMyData, type DownloadMyDataProps } from "./DownloadMyData.js";
import { Button } from "../ui/button.js";
import { LocalProfileSettings } from "./LocalProfileSettings.js";
import { useRemoteFeatures } from "../use-remote-features.js";

/**
 * Your account on each server you have joined: the picture people see you as, and recovery.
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
 * one and not the other produces a button that either lies or errors, so both are consulted and every
 * resulting state is named on screen.
 *
 * The status also carries `recoveryPublicKey`, and that third fact is what decides whether the key
 * held here is the *right* key. Raised in review: without it, a device holding a stale or unrelated
 * secret looks rotatable, and rotating replaces a working wrap with one sealed to a secret that opens
 * none of the account's archives -- a failure with no symptom until someone needs to recover.
 */
type RowState =
  | { kind: "loading" }
  | { kind: "unreachable"; detail: string }
  | { kind: "unprovisioned" }
  | { kind: "provisioned-elsewhere" }
  /** Provisioned, a key is held here, and it is the *wrong* key -- see `expectedRecoveryPublicKey`. */
  | { kind: "key-mismatch" }
  /**
   * `secure` is `undefined` when the relay did not report a tier, which is a relay predating root
   * wraps. Carried as a third value rather than defaulted, because defaulting it either way would
   * state a security property nobody asserted. Kept for the account-status summary; the tier
   * switch itself was retired with #980.
   */
  | {
      kind: "rotatable";
      recoveryPublicKey: string | null;
      secure: boolean | undefined;
      /**
       * Device ids the relay says hold no wrap of the account root -- the machines waiting to be
       * approved. Carried on this arm alone because approving means sealing the root, so it is only
       * actionable where the root is held and is the right one.
       */
      devicesMissingWrap: string[];
    };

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
  /**
   * The resize, injected for the same reason the recovery probe is: jsdom has neither
   * `createImageBitmap` nor `OffscreenCanvas`, so the real one is a no-op under test and a case
   * about *what gets uploaded* could not tell a working resize from a skipped one. `avatar-image.ts`
   * owns whether the resize is correct; this seam owns whether its output is what leaves.
   */
  toAvatarPngImpl?: typeof toAvatarPng;
  /** The approval list and the approval itself — see `DeviceApprovals`. */
  listImpl?: DeviceApprovalsProps["listImpl"];
  approveImpl?: DeviceApprovalsProps["approveImpl"];
  /** The recovery-key export and whether it is available here — see `ExportRecoveryKey`. */
  exportKeyImpl?: ExportRecoveryKeyProps["exportImpl"];
  exportKeyAvailable?: ExportRecoveryKeyProps["available"];
  /** Rung-4 recovery identity reset — see `ResetRecoveryIdentity` (#996 §4). */
  resetImpl?: ResetRecoveryIdentityProps["resetImpl"];
  /** The account deletion request -- see `DeleteAccount`. */
  deleteImpl?: DeleteAccountProps["deleteImpl"];
  /** The data export request and the save -- see `DownloadMyData`. */
  exportDataImpl?: DownloadMyDataProps["exportImpl"];
  saveDataImpl?: DownloadMyDataProps["saveImpl"];
};

export function AccountSettings(injected: AccountSettingsProps = {}) {
  const t = useT();
  const servers = useSessionState((s) => s.servers);
  /*
    Held here rather than in the row, because a successful deletion removes the row: the one
    sentence that says the account is gone has to outlive the thing it is about.
  */
  const [deletedFrom, setDeletedFrom] = useState<string>();
  const notice = deletedFrom === undefined ? null : (
    <p className="text-sm" role="status">
      {t("settings.deleteAccount.deleted", { host: deletedFrom })}
    </p>
  );
  const onDeleted = useCallback((server: JoinedServer) => setDeletedFrom(hostLabel(server.relayUrl)), []);
  const remote = useRemoteFeatures();

  // Remote features off (Settings › Experiments): the servers below are hidden, so the page is the
  // one profile this machine has and nothing about signing in to anything.
  if (!remote) return <LocalProfileSettings />;

  if (servers.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        <LocalProfileSettings />
        {notice}
        <p className="text-sm text-muted-foreground">
          No servers joined. Recovery is set up when you sign in to a relay.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <LocalProfileSettings />
      {notice}
      {servers.map((server) => (
        <ServerRow key={server.serverId} server={server} injected={injected} onDeleted={onDeleted} />
      ))}
    </div>
  );
}

function ServerRow({
  server,
  injected,
  onDeleted,
}: {
  server: JoinedServer;
  injected: AccountSettingsProps;
  onDeleted: (server: JoinedServer) => void;
}) {
  const [state, setState] = useState<RowState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [secureMode, setSecureMode] = useState(false);
  const [approvingSignIn, setApprovingSignIn] = useState(false);
  const t = useT();
  const holdsUsk = Boolean(server.usk ?? server.recoverySecretKey);
  // From *this membership's* own context, never the active one — see `AvatarControl`'s note.
  const token = useSessionState((s) => s.contexts.get(server.serverId)?.identity?.accessToken);
  const { fetchImpl, statusImpl = getRecoveryStatus } = injected;

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    async function load(): Promise<void> {
      try {
        const status = await statusImpl(server.relayUrl, server, fetchImpl);
        if (cancelled) return;
        setSecureMode(choseSecureMode(status));
        if (!status.provisioned) {
          setState({ kind: "unprovisioned" });
          return;
        }
        if (!holdsUsk) {
          setState({ kind: "provisioned-elsewhere" });
          return;
        }
        // Checked here as well as inside `rotateRecoveryCode`, so a device holding the wrong key is
        // never offered a button whose only outcome is a refusal.
        const held = server.usk ?? server.recoverySecretKey ?? "";
        if (status.recoveryPublicKey !== null && !signingKeyMatchesPublicKey(held, status.recoveryPublicKey)) {
          setState({ kind: "key-mismatch" });
          return;
        }
        setState({
          kind: "rotatable",
          recoveryPublicKey: status.recoveryPublicKey,
          secure: status.secure,
          devicesMissingWrap: status.devicesMissingWrap ?? [],
        });
      } catch (err) {
        if (cancelled) return;
        setSecureMode(false);
        // A relay that cannot be reached is reported as such rather than as "not set up", which would
        // invite a user to provision a second key over a first one they still have.
        setState({ kind: "unreachable", detail: err instanceof Error ? err.message : String(err) });
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [server, fetchImpl, statusImpl, holdsUsk, attempt]);

  return (
    <div className="grid gap-2 border-b border-border pb-4 last:border-b-0 last:pb-0">
      <div className="min-w-0">
        <div className="font-medium">{hostLabel(server.relayUrl)}</div>
        <div className="text-xs text-muted-foreground">as {server.displayName}</div>
      </div>
      <AvatarControl server={server} injected={injected} />
      {/*
        Beside RowBody rather than in one of its arms: the mode belongs to the account, so it is said
        whether or not this device holds the root -- a device without it is exactly the one whose
        user most needs to know the password will not be enough.
      */}
      {secureMode ? <SecureModeNote /> : null}
      <RowBody
        state={state}
        server={server}
        token={token}
        injected={injected}
        onRetry={() => setAttempt((n) => n + 1)}
      />
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setApprovingSignIn(true)}
        >
          {t("signin.approve.trigger")}
        </Button>
      </div>
      {approvingSignIn ? (
        <ApproveSignInDialog
          server={server}
          accessToken={token}
          fetchImpl={fetchImpl}
          onClose={() => setApprovingSignIn(false)}
        />
      ) : null}
      {/*
        Outside RowBody on purpose: deleting the account does not depend on the recovery state, and
        a relay whose status cannot be checked must still let a person leave it.
      */}
      {/* Outside RowBody for the deletion's reason: it does not depend on the recovery state. */}
      <DownloadMyData
        server={server}
        token={token}
        fetchImpl={fetchImpl}
        exportImpl={injected.exportDataImpl}
        saveImpl={injected.saveDataImpl}
      />
      <DeleteAccount
        server={server}
        token={token}
        fetchImpl={fetchImpl}
        deleteImpl={injected.deleteImpl}
        onDeleted={onDeleted}
      />
    </div>
  );
}

/**
 * Whether this account chose Secure tier on purpose, so its password cannot reach the root.
 *
 * Read from the relay's own two fields (`GET /auth/recovery/status`) rather than re-derived from
 * `rootWrapKinds`: `secureTierChosen` is the deliberate choice (#872, `User.secureTierChosenAt`),
 * and `secure` is the relay's single definition of "no password wrap". Both are required.
 *
 * - `secure` alone is not the choice. An account with no password wrap that never chose the tier is
 *   healed to password unlock on its next password sign-in (`adoptNormalTier`), so telling it the
 *   password will never be enough would be wrong. Since #1487 that state is transient.
 * - `secureTierChosen` alone is checked against `secure` anyway, so the note never claims the
 *   password cannot unlock an account the relay says it can. The relay refuses a password wrap on a
 *   chosen account, so the two should not disagree; if they ever do, saying nothing is the honest
 *   reading. An absent field (an older relay) is "not known", never `true`.
 */
export function choseSecureMode(status: RecoveryStatusResponse): boolean {
  return status.provisioned && status.secureTierChosen === true && status.secure === true;
}

/**
 * The read-only note for an account in Secure mode (#980, owner decision 2026-10-26).
 *
 * Deliberately no control: the switch was retired with #1487, the choice is kept as the user made
 * it, and nothing here changes it. A `note` landmark rather than an alert -- it is a standing fact
 * about the account, not something that just went wrong.
 */
function SecureModeNote() {
  const t = useT();
  return (
    <div role="note" aria-label={t("settings.secureMode.heading")} className="grid gap-1 rounded-md border border-border p-3">
      <p className="text-xs font-medium">{t("settings.secureMode.heading")}</p>
      <p className="text-xs text-muted-foreground">{t("settings.secureMode.body")}</p>
      <p className="text-xs text-muted-foreground">{t("settings.secureMode.recovery")}</p>
      <p className="text-xs text-muted-foreground">{t("settings.secureMode.docs")}</p>
    </div>
  );
}

function RowBody({
  state,
  server,
  token,
  injected,
  onRetry,
}: {
  state: RowState;
  server: JoinedServer;
  /** This membership's own bearer token — see `AvatarControl`, which reads it the same way. */
  token: string | undefined;
  injected: AccountSettingsProps;
  onRetry: () => void;
}) {
  const t = useT();
  switch (state.kind) {
    case "loading":
      return <p className="text-xs text-muted-foreground">Recovery code: checking...</p>;
    case "unreachable":
      return (
        <div className="grid justify-items-start gap-2">
          <p className="text-xs text-muted-foreground">Recovery code: could not be checked</p>
          <p role="alert" className="text-xs text-destructive">{state.detail}</p>
          <Button type="button" size="xs" variant="outline" onClick={onRetry}>
            {t("settings.account.retry")}
          </Button>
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
        <div className="grid gap-2">
          <p className="text-xs text-muted-foreground">Recovery code: configured, but not on this device</p>
          <p className="text-xs text-muted-foreground">
            This device skipped recovery, so it holds no key to re-wrap. Use a device that has it, or
            your guardians. If no copy of your recovery key survives, you can reset your recovery
            identity below (existing encrypted archives cannot be recovered).
          </p>
          <ResetRecoveryIdentity
            server={server}
            fetchImpl={injected.fetchImpl}
            resetImpl={injected.resetImpl}
          />
        </div>
      );
    case "key-mismatch":
      return (
        <div className="grid gap-2">
          <p className="text-xs text-muted-foreground">Recovery code: configured, with a different key</p>
          <p className="text-xs text-muted-foreground">
            The recovery key stored on this device is not the one this account uses, so regenerating
            here would replace a working code with one that opens nothing. Sign in again on this
            server, or use a device that holds the right key. If no copy survives, reset your
            recovery identity below.
          </p>
          <ResetRecoveryIdentity
            server={server}
            fetchImpl={injected.fetchImpl}
            resetImpl={injected.resetImpl}
          />
        </div>
      );
    case "rotatable":
      return (
        <div className="grid gap-3">
          <div className="grid gap-2">
            <p className="text-xs text-muted-foreground">Recovery code: configured</p>
            <RegenerateRecoveryCode
              server={server}
              expectedRecoveryPublicKey={state.recoveryPublicKey ?? undefined}
              {...injected}
            />
            {/*
              In this arm only, like every control beside it, and for the sharpest version of their
              reason: exporting a key that is missing or is the wrong one would hand the user a file
              that recovers nothing, and they would find out on the one day they needed it. The CLI
              refuses a mismatched key too (`recovery_key_of`), but a button whose only outcome is
              that refusal should not be offered.
            */}
            <ExportRecoveryKey
              server={server}
              exportImpl={injected.exportKeyImpl}
              available={injected.exportKeyAvailable}
              now={injected.now}
            />
            <ResetRecoveryIdentity
              server={server}
              fetchImpl={injected.fetchImpl}
              resetImpl={injected.resetImpl}
            />
          </div>
          {/*
            In this arm for the same reason, and one more: approving a machine seals *this account's*
            root to it, so a device holding the wrong key would produce a wrap that opens nothing --
            which is exactly the successful-looking failure `key-mismatch` exists to catch. The
            approver has to be a device that holds the right root, and this is the only arm that is.
          */}
          <DeviceApprovals
            server={server}
            token={token}
            devicesMissingWrap={state.devicesMissingWrap}
            selfDeviceId={server.deviceId}
            fetchImpl={injected.fetchImpl}
            listImpl={injected.listImpl}
            approveImpl={injected.approveImpl}
          />
        </div>
      );
  }
}

/**
 * This membership's profile picture, with the two buttons that change it.
 *
 * # Why the token is read per row and not from the active context
 *
 * `Avatar` elsewhere reads the *active* server, because everywhere else it is drawn is a roster of
 * the session you are looking at. This list is every membership, including ones on relays this
 * client is not currently connected to, so the bearer has to come from that membership\'s own
 * context. A row with no token is a membership that has never signed in on this device; it shows
 * the initial and offers nothing, which is honest - there is no request it could make.
 */
function AvatarControl({ server, injected }: { server: JoinedServer; injected: AccountSettingsProps }) {
  const token = useSessionState((s) => s.contexts.get(server.serverId)?.identity?.accessToken);
  const { fetchImpl, toAvatarPngImpl = toAvatarPng } = injected;
  const [url, setUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const picker = useRef<HTMLInputElement>(null);

  const lifetime = useRef<{ read: number; reload: (() => Promise<void>) | undefined } | undefined>(undefined);
  // ServerRow is keyed by membership. A pending write stays with it through token rotation.
  const writing = useRef(false);
  const owned = useRef<string | undefined>(undefined);

  const refresh = useCallback(async (bearer: string) => {
    const current = lifetime.current;
    if (current === undefined) return;
    const read = ++current.read;
    const next = await fetchCurrentAvatarUrl(server.relayUrl, bearer, server.userId, fetchImpl);
    // Each uncached read owns its new URL until the row adopts or releases it.
    if (lifetime.current !== current || current.read !== read) {
      if (next !== undefined) URL.revokeObjectURL(next);
      return;
    }
    if (owned.current !== undefined) URL.revokeObjectURL(owned.current);
    owned.current = next;
    setUrl(next);
  }, [server.relayUrl, server.userId, fetchImpl]);

  useLayoutEffect(() => {
    const reload = token === undefined ? undefined : () => refresh(token);
    lifetime.current = { read: 0, reload };
    setUrl(undefined);
    setError(undefined);
    void reload?.();
    return () => {
      lifetime.current = undefined;
      if (owned.current !== undefined) URL.revokeObjectURL(owned.current);
      owned.current = undefined;
    };
  }, [token, refresh]);

  // Both buttons do the same three things around a different call, so the write is one function:
  // clear the last error, run it, and re-read what the server now holds. Re-reading rather than
  // trusting the returned version is what keeps the preview honest about a write that half-applied.
  async function run(write: (bearer: string) => Promise<void>): Promise<void> {
    if (token === undefined || lifetime.current === undefined || writing.current) return;
    writing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await write(token);
      // Every cached version of *this* person is now wrong, on this relay. Dropped before the
      // re-read so the roster picks the new picture up too, rather than serving the old bytes from
      // a key nothing has invalidated.
      forgetAvatars(server.relayUrl, server.userId);
      await lifetime.current?.reload?.();
    } catch (err) {
      if (lifetime.current !== undefined) setError(err instanceof Error ? err.message : String(err));
    } finally {
      writing.current = false;
      if (lifetime.current !== undefined) setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <Avatar
        userId={server.userId}
        name={server.displayName}
        size={40}
        letters={2}
        {...(url === undefined ? {} : { imageUrl: url })}
      />
      <div className="grid gap-1">
        <div className="flex items-center gap-2">
          <input
            ref={picker}
            type="file"
            // Out of the tab order: the visible Button below is the picker, and this one was an
            // invisible stop just before it.
            tabIndex={-1}
            className="sr-only"
            // The declared list is a hint to the file dialog, not a check: the server sniffs the
            // leading bytes, and `toAvatarPng` re-encodes anything the browser can decode. Both of
            // those outrank an extension.
            accept="image/png,image/jpeg,image/webp"
            aria-label={`Profile picture for ${server.displayName}`}
            onChange={(e) => {
              const file = e.target.files?.[0];
              // Reset first, so choosing the *same* file again after a failure still fires a change
              // event - the input compares values, and a re-pick of an identical path is silent.
              e.target.value = "";
              if (file === undefined) return;
              void run(async (bearer) => {
                await putAvatar(server.relayUrl, bearer, await toAvatarPngImpl(file), fetchImpl);
              });
            }}
          />
          <Button
            type="button"
            disabled={token === undefined || busy}
            size="xs" variant="outline"
            onClick={() => picker.current?.click()}
          >
            {url === undefined ? "Upload a picture" : "Replace"}
          </Button>
          {url === undefined ? null : (
            <Button
              type="button"
              disabled={busy}
              size="xs" variant="ghost" className="text-muted-foreground hover:text-foreground"
              onClick={() => void run((bearer) => deleteAvatar(server.relayUrl, bearer, fetchImpl))}
            >
              Remove
            </Button>
          )}
        </div>
        {error === undefined ? (
          <p className="text-xs text-muted-foreground">
            {token === undefined
              ? "Sign in on this server to set a picture."
              : "Shown to everyone who shares a session with you."}
          </p>
        ) : (
          <p role="alert" className="text-xs text-destructive">{error}</p>
        )}
      </div>
    </div>
  );
}

/** Host and port, since two memberships can differ only by port in dev. */
function hostLabel(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

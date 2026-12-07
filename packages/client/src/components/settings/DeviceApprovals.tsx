import { useCallback, useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { deviceSas } from "../../crypto/device-sas.js";
import { approveDevice, defaultDeps } from "../../relay/enrolment.js";
import { listDevices, type DeviceInfoResponse } from "../../relay/recovery.js";
import { useT } from "../../i18n/index.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";

/**
 * The approver's half of adding a machine: which devices are waiting, and the code to check them by.
 *
 * # What the user is actually being asked
 *
 * Not "do you want another machine" -- they already know that, they are the one holding it. The
 * question is **"is the key I am about to seal your account root to the key of the machine in front
 * of you"**, and it has to be asked that way because the key arrives from the relay. A relay that
 * inserts a device row produces a request indistinguishable from a real one, and a user who is
 * expecting to add a laptop will approve whatever appears. So the row leads with the six-digit code
 * this client computed *from the key it is about to seal to*, and the instruction is to compare it
 * against the digits on the other screen.
 *
 * That is why the code is not sent, requested or confirmed over the wire anywhere: a code that
 * crossed the network would be a code the relay chose. Both machines derive it independently from
 * the key each holds, and the only channel it may cross is the user's eyes.
 *
 * # Why this replaces something that asked nothing at all
 *
 * Until slice 4 the client sealed the root to every device the relay listed as missing a wrap, on
 * every sign-in, with no consent anywhere -- `fulfilMissingWraps`. It read as fleet hygiene and was
 * an auto-escrow. This screen is the consent that was missing, and `approveDevice` is the same
 * sealing operation with a person in front of it.
 *
 * # Why the list is not a list of "requests"
 *
 * There is no pending-request table on the relay, and this deliberately does not add one. A device
 * that has registered its key and holds no wrap *is* the request -- the relay already reports
 * exactly that, in `devicesMissingWrap` -- and inventing a second piece of server state to say the
 * same thing would give the two a way to disagree. The cost is that the list cannot show "requested
 * at 14:32"; the benefit is that it cannot show a request for a device that does not exist.
 */
export interface DeviceApprovalsProps {
  server: JoinedServer;
  /**
   * A bearer token for **this membership**, from its own relay context. Absent when the row is a
   * server this client has key material for but is not currently signed in to, in which case there
   * is nothing to list.
   */
  token?: string;
  /** Device ids the relay says hold no wrap of the account root. From `GET /auth/recovery/status`. */
  devicesMissingWrap: string[];
  /** This device's own id, so the machine you are sitting at is not offered for approval. */
  selfDeviceId?: string;
  fetchImpl?: typeof fetch;
  /** Injected for the reason the rest of this folder injects: argon2id and tweetnacl do not run under jsdom. */
  listImpl?: typeof listDevices;
  approveImpl?: typeof approveDevice;
}

type Listing =
  | { kind: "loading" }
  | { kind: "unreachable"; detail: string }
  | { kind: "listed"; devices: DeviceInfoResponse[] };

export function DeviceApprovals({
  server,
  token,
  devicesMissingWrap,
  selfDeviceId,
  fetchImpl,
  listImpl = listDevices,
  approveImpl = approveDevice,
}: DeviceApprovalsProps) {
  const t = useT();
  const [listing, setListing] = useState<Listing>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  /** Ids approved in this session, so a row does not sit there inviting a second approval. */
  const [approved, setApproved] = useState<string[]>([]);

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  /*
   * A per-request cancellation flag, not only the unmount guard.
   *
   * Raised in review. `live` alone answers "is this tree still mounted", which is not the same
   * question as "is this answer still the current one": a listing for one token can resolve after a
   * listing for the next, and the older set would win. The rows carry the keys this panel is about
   * to seal the account root to, so the stale-response case is not a cosmetic flicker -- it is a
   * device from a previous membership shown beside an Approve button wired to the current one.
   */
  const load = useCallback((cancelled: { current: boolean }) => {
    if (token === undefined) return;
    void (async () => {
      try {
        const devices = await listImpl(server.relayUrl, token, fetchImpl);
        if (cancelled.current || !live.current) return;
        setListing({ kind: "listed", devices });
      } catch (err) {
        if (cancelled.current || !live.current) return;
        setListing({ kind: "unreachable", detail: err instanceof Error ? err.message : String(err) });
      }
    })();
  }, [server.relayUrl, token, fetchImpl, listImpl]);

  useEffect(() => {
    const cancelled = { current: false };
    // Back to loading, so a listing for the previous token is never on screen beside the new one's
    // controls -- the state has to move with the identity it describes.
    setListing({ kind: "loading" });
    load(cancelled);
    return () => {
      cancelled.current = true;
    };
  }, [load, attempt]);

  if (token === undefined) {
    return <p className="text-xs text-muted-foreground">{t("settings.deviceApprovals.signedOut")}</p>;
  }
  if (listing.kind === "loading") {
    return <p className="text-xs text-muted-foreground">{t("settings.deviceApprovals.loading")}</p>;
  }
  if (listing.kind === "unreachable") {
    return (
      // Background loading, not a failed action: a status, so opening the page does not interrupt.
      <div className="grid justify-items-start gap-2">
        <p role="status" className="text-xs text-destructive">
          {t("settings.deviceApprovals.unreachable", { detail: listing.detail })}
        </p>
        <Button type="button" size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
          {t("settings.deviceApprovals.retry")}
        </Button>
      </div>
    );
  }

  /*
   * A device is waiting when the relay says it holds no wrap, it has not been revoked, and it is not
   * this machine. The self exclusion is not cosmetic: this row only renders because this device
   * holds the root, so it cannot be missing a wrap for any reason worth acting on, and offering it
   * would invite the user to approve the machine they are already using.
   */
  const waiting = listing.devices.filter(
    (device) =>
      devicesMissingWrap.includes(device.deviceId) &&
      !device.revokedAt &&
      device.deviceId !== selfDeviceId &&
      !approved.includes(device.deviceId),
  );

  async function approve(device: DeviceInfoResponse): Promise<void> {
    setBusy(device.deviceId);
    setProblem("");
    try {
      await approveImpl(server, device, defaultDeps(), fetchImpl);
      if (!live.current) return;
      setApproved((ids) => [...ids, device.deviceId]);
    } catch (err) {
      if (!live.current) return;
      // No optimistic row removal: a failed approval leaves the device waiting, and hiding it would
      // tell the user a machine was let in that cannot decrypt anything.
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      if (live.current) setBusy("");
    }
  }

  return (
    <div className="grid gap-2">
      <div className="text-xs font-medium">{t("settings.deviceApprovals.heading")}</div>
      {waiting.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {approved.length > 0
            ? t("settings.deviceApprovals.noneLeft")
            : t("settings.deviceApprovals.none")}
        </p>
      ) : (
        <>
          <p className="flex items-start gap-1 text-xs">
            <TriangleAlert className="mt-0.5 size-3 shrink-0 text-destructive" aria-hidden />
            <span>{t("settings.deviceApprovals.compare")}</span>
          </p>
          <div className="grid gap-2">
            {waiting.map((device) => (
              <div
                key={device.deviceId}
                className="flex items-center justify-between gap-3 rounded-md border border-border p-2"
              >
                <div className="grid min-w-0 gap-0.5">
                  <div className="truncate text-xs">
                    {device.name?.trim() || device.kind?.trim() || t("settings.deviceApprovals.unnamed")}
                  </div>
                  {/* Tabular figures and wide tracking: the whole job of this string is to be read
                      digit by digit against another screen. */}
                  <div className="font-mono text-sm tabular-nums tracking-widest">
                    {deviceSas(server.userId, device.publicKey)}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== ""}
                  // Spelled as the idle label, so the accessible name does not become "Approving..."
                  // mid-request -- the reason every button in this folder carries one.
                  aria-label={t("settings.deviceApprovals.approveAria")}
                  onClick={() => void approve(device)}
                >
                  {busy === device.deviceId
                    ? t("settings.deviceApprovals.approvingCta")
                    : t("settings.deviceApprovals.approveCta")}
                </Button>
              </div>
            ))}
          </div>
        </>
      )}
      {problem !== "" && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { buildProvisioning } from "../../crypto/recovery.js";
import { resetRecoveryIdentity, type ResetRecoveryResponse } from "../../relay/recovery.js";
import { useOptionalStoreApi } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";

export interface ResetRecoveryIdentityProps {
  server: JoinedServer;
  fetchImpl?: typeof fetch;
  resetImpl?: typeof resetRecoveryIdentity;
}

/**
 * Rung-4 account reset ("Reset recovery identity", #996 §4).
 *
 * Offered when no copy of the account's root key survives (Case C) or the user explicitly needs to
 * mint a fresh recovery root. Requires an explicit destructive confirmation step: revokes all other
 * devices, de-registers enrolled machines, and tombstones existing encrypted archives with
 * "encrypted with a key that no longer exists".
 */
export function ResetRecoveryIdentity({
  server,
  fetchImpl = fetch,
  resetImpl = resetRecoveryIdentity,
}: ResetRecoveryIdentityProps) {
  const storeApi = useOptionalStoreApi();
  const [stage, setStage] = useState<"idle" | "confirm" | "done">("idle");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [newCode, setNewCode] = useState("");
  const [summary, setSummary] = useState<ResetRecoveryResponse | undefined>();

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  async function runReset(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const material = await buildProvisioning({
        deviceId: server.deviceId ?? "",
        devicePublicKey: server.publicKey,
        deviceSecretKey: server.secretKey,
      });
      const result = await resetImpl(
        server.relayUrl,
        { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
        {
          recoveryPublicKey: material.recoveryPublicKey,
          recoveryCodeWrap: material.recoveryCodeWrap,
          confirmReset: true,
          ...(server.deviceId ? { keepCurrentDeviceId: server.deviceId } : {}),
          ...(server.deviceId ? { deviceWraps: [material.deviceWrap] } : {}),
        },
        fetchImpl,
      );
      if (!live.current) return;
      storeApi?.getState().addServer({
        ...server,
        usk: material.usk,
        recoveryPublicKey: material.recoveryPublicKey,
        recoverySecretKey: material.recoverySecretKey,
      });
      if (!live.current) return;
      setNewCode(material.recoveryCode);
      setSummary(result);
      setStage("done");
    } catch (err) {
      if (!live.current) return;
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  if (stage === "done") {
    return (
      <div className="grid gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs">
        <p className="font-medium text-foreground">Recovery identity reset.</p>
        <p className="text-muted-foreground">
          Save this new recovery code now. Revoked {summary?.revokedDevices ?? 0} other device(s),
          de-registered {summary?.deregisteredMachines ?? 0} machine(s), and tombstoned{" "}
          {summary?.tombstonedArchives ?? 0} archive(s) as encrypted with a key that no longer exists.
        </p>
        <code className="select-all rounded bg-background px-2 py-1 font-mono text-xs text-foreground">
          {newCode}
        </code>
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={() => setStage("idle")}>
            Done
          </Button>
        </div>
      </div>
    );
  }

  if (stage === "confirm") {
    return (
      <div className="grid gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs">
        <p className="flex gap-2 text-muted-foreground">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <span>
            <span className="font-medium text-foreground">
              Resetting your recovery identity cannot recover lost encrypted archives.
            </span>{" "}
            Existing encrypted archives will be permanently tombstoned as encrypted with a key that
            no longer exists, all other devices will be revoked, and enrolled machines will need to
            be re-enrolled under the new root key. Check backups and other devices first.
          </span>
        </p>
        {problem ? (
          <p role="alert" className="text-xs text-destructive">
            {problem}
          </p>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setStage("idle");
              setProblem("");
            }}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            aria-label="Confirm recovery identity reset"
            onClick={() => void runReset()}
          >
            {busy ? "Resetting..." : "Reset recovery identity"}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-1">
      <Button
        variant="outline"
        className="justify-self-start"
        aria-label="Reset recovery identity"
        onClick={() => {
          setStage("confirm");
          setProblem("");
        }}
      >
        Reset recovery identity
      </Button>
    </div>
  );
}

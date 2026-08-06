import { useMemo, useState } from "react";
import { KeyRound, RotateCcw, ShieldCheck } from "lucide-react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { buildGuardianShares, buildOrgShares } from "../crypto/shamir.js";
import { provisionGuardianShares, deleteGuardianShares } from "../relay/recovery-shares.js";
import { provisionOrgRecovery, deleteOrgRecovery } from "../relay/org-recovery.js";
import { updateWorkspaceArchiveSettings } from "../relay/archive-settings.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";

export type RecoveryMode = "none" | "guardians" | "org-key";

export interface RecoveryDeviceOption {
  deviceId: string;
  name: string;
  publicKey: string;
}

export interface RecoveryConfigPanelProps {
  relayUrl: string;
  token: string;
  userId: string;
  workspaceId: string;
  uskB64: string;
  guardianDevices: RecoveryDeviceOption[];
  adminDevices: RecoveryDeviceOption[];
  initialMode?: RecoveryMode;
  fetchImpl?: typeof fetch;
  onSaved?: (mode: RecoveryMode) => void;
}

function clampThreshold(value: number, selected: number, fallback: number): number {
  if (selected <= 0) return fallback;
  return Math.max(2, Math.min(value, selected));
}

export function RecoveryConfigPanel({
  relayUrl,
  token,
  userId,
  workspaceId,
  uskB64,
  guardianDevices,
  adminDevices,
  initialMode = "none",
  fetchImpl = fetch,
  onSaved,
}: RecoveryConfigPanelProps) {
  const [mode, setMode] = useState<RecoveryMode>(initialMode);
  const [selectedGuardianIds, setSelectedGuardianIds] = useState(() => guardianDevices.slice(0, 3).map((device) => device.deviceId));
  const [selectedAdminIds, setSelectedAdminIds] = useState(() => adminDevices.slice(0, 5).map((device) => device.deviceId));
  const [guardianThreshold, setGuardianThreshold] = useState(2);
  const [orgThreshold, setOrgThreshold] = useState(3);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();

  const selectedGuardians = useMemo(
    () => guardianDevices.filter((device) => selectedGuardianIds.includes(device.deviceId)),
    [guardianDevices, selectedGuardianIds],
  );
  const selectedAdmins = useMemo(
    () => adminDevices.filter((device) => selectedAdminIds.includes(device.deviceId)),
    [adminDevices, selectedAdminIds],
  );

  function toggle(setter: (value: string[]) => void, current: string[], deviceId: string): void {
    setter(current.includes(deviceId) ? current.filter((id) => id !== deviceId) : [...current, deviceId]);
  }

  async function submit(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setStatus(undefined);
    try {
      if (mode === "none") {
        await deleteGuardianShares(relayUrl, token, fetchImpl);
        await deleteOrgRecovery(relayUrl, token, workspaceId, fetchImpl);
      } else if (mode === "guardians") {
        const threshold = clampThreshold(guardianThreshold, selectedGuardians.length, 2);
        const body = await buildGuardianShares(userId, uskB64, selectedGuardians, threshold);
        await provisionGuardianShares(relayUrl, token, body, fetchImpl);
        // Guardian shares live on the account, so without this the workspace kept its
        // previous recoveryMode: new archives would still be wrapped to a stale org
        // key (or to nothing) while this panel reported guardians as saved.
        //
        // Deliberately not deleteOrgRecovery here: that drops every org share
        // generation, and archives written under a previous org key stay wrapped to it,
        // so break-glass recovery for them would be destroyed. Clearing the active key
        // through archive-settings switches the mode and leaves those generations intact.
        await updateWorkspaceArchiveSettings(relayUrl, token, workspaceId, {
          recoveryMode: "guardians",
          orgRecoveryPublicKey: null,
        }, fetchImpl);
      } else {
        const orgKey = generateSigningKeyPair();
        const threshold = clampThreshold(orgThreshold, selectedAdmins.length, 3);
        const shares = await buildOrgShares(orgKey.secretKey, selectedAdmins, threshold);
        await provisionOrgRecovery(relayUrl, token, workspaceId, {
          orgRecoveryPublicKey: orgKey.publicKey,
          threshold,
          totalShares: selectedAdmins.length,
          shares,
        }, fetchImpl);
      }
      setStatus("Saved");
      onSaved?.(mode);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex w-full max-w-2xl flex-col gap-4 p-4 text-sm">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Workspace recovery</h2>
        <select
          aria-label="recovery mode"
          className="h-9 rounded-md border border-input bg-background px-3 text-sm"
          value={mode}
          onChange={(event) => setMode(event.target.value as RecoveryMode)}
        >
          <option value="none">none</option>
          <option value="guardians">guardians</option>
          <option value="org-key">org-key</option>
        </select>
      </div>

      {mode === "guardians" ? (
        <DeviceChooser
          label="Guardian devices"
          devices={guardianDevices}
          selectedIds={selectedGuardianIds}
          threshold={guardianThreshold}
          defaultThreshold={2}
          onToggle={(deviceId) => toggle(setSelectedGuardianIds, selectedGuardianIds, deviceId)}
          onThreshold={setGuardianThreshold}
        />
      ) : null}

      {mode === "org-key" ? (
        <DeviceChooser
          label="Admin devices"
          devices={adminDevices}
          selectedIds={selectedAdminIds}
          threshold={orgThreshold}
          defaultThreshold={3}
          onToggle={(deviceId) => toggle(setSelectedAdminIds, selectedAdminIds, deviceId)}
          onThreshold={setOrgThreshold}
        />
      ) : null}

      <div className="flex items-center gap-2">
        <Button type="button" onClick={() => void submit()} disabled={busy || (mode === "guardians" && selectedGuardians.length < 2) || (mode === "org-key" && selectedAdmins.length < 2)}>
          {mode === "none" ? <RotateCcw aria-hidden /> : mode === "guardians" ? <ShieldCheck aria-hidden /> : <KeyRound aria-hidden />}
          {busy ? "Saving" : "Save"}
        </Button>
        {status ? <span className="text-xs text-muted-foreground">{status}</span> : null}
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </div>
    </section>
  );
}

function DeviceChooser({
  label,
  devices,
  selectedIds,
  threshold,
  defaultThreshold,
  onToggle,
  onThreshold,
}: {
  label: string;
  devices: RecoveryDeviceOption[];
  selectedIds: string[];
  threshold: number;
  defaultThreshold: number;
  onToggle: (deviceId: string) => void;
  onThreshold: (value: number) => void;
}) {
  const max = Math.max(2, selectedIds.length);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {devices.map((device) => (
          <label key={device.deviceId} className="flex min-h-12 items-center gap-2 rounded-md border border-border px-3 py-2">
            <input
              aria-label={`${label} ${device.name}`}
              type="checkbox"
              checked={selectedIds.includes(device.deviceId)}
              onChange={() => onToggle(device.deviceId)}
            />
            <span className="min-w-0 truncate text-sm">{device.name}</span>
          </label>
        ))}
      </div>
      <div className="flex max-w-xs flex-col gap-1.5">
        <Label htmlFor={`${label}-threshold`} className="text-xs">Threshold</Label>
        <Input
          id={`${label}-threshold`}
          aria-label={`${label} threshold`}
          type="number"
          min={2}
          max={max}
          value={clampThreshold(threshold, selectedIds.length, defaultThreshold)}
          onChange={(event) => onThreshold(Number(event.target.value))}
        />
      </div>
    </div>
  );
}

import { useMemo, useState } from "react";
import { KeyRound, RotateCcw, ShieldCheck } from "lucide-react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { buildGuardianShares, buildOrgShares } from "../crypto/shamir.js";
import { provisionGuardianShares, deleteGuardianShares } from "../relay/recovery-shares.js";
import { provisionOrgRecovery, deleteOrgRecovery } from "../relay/org-recovery.js";
import { updateWorkspaceArchiveSettings } from "../relay/archive-settings.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { EYEBROW } from "./ui/typography.js";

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
  const t = useT();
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
        // Guardian shares live on the relay account, so without this the workspace kept its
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
      setStatus(t("signin.recoveryConfig.saved"));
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
        <h2 className="font-display text-base font-semibold tracking-tight">{t("signin.recoveryConfig.title")}</h2>
        <Select value={mode} onValueChange={(next) => setMode(next as RecoveryMode)}>
          <SelectTrigger className="w-auto" aria-label={t("signin.recoveryConfig.modeAria")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {/* The `value` is the wire mode and never moves; only the label is translated. */}
            <SelectItem value="none">{t("signin.recoveryConfig.modeNone")}</SelectItem>
            <SelectItem value="guardians">{t("signin.recoveryConfig.modeGuardians")}</SelectItem>
            <SelectItem value="org-key">{t("signin.recoveryConfig.modeOrgKey")}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {mode === "guardians" ? (
        <DeviceChooser
          idPrefix="guardian"
          label={t("signin.recoveryConfig.guardianDevices")}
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
          idPrefix="admin"
          label={t("signin.recoveryConfig.adminDevices")}
          devices={adminDevices}
          selectedIds={selectedAdminIds}
          threshold={orgThreshold}
          defaultThreshold={3}
          onToggle={(deviceId) => toggle(setSelectedAdminIds, selectedAdminIds, deviceId)}
          onThreshold={setOrgThreshold}
        />
      ) : null}

      {(mode === "guardians" && selectedGuardians.length < 2) || (mode === "org-key" && selectedAdmins.length < 2) ? (
        // Why Save is off, said rather than left to a disabled button.
        <p className="text-xs text-muted-foreground">{t("signin.recoveryConfig.needTwo")}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={() => void submit()} disabled={busy || (mode === "guardians" && selectedGuardians.length < 2) || (mode === "org-key" && selectedAdmins.length < 2)}>
          {mode === "none" ? <RotateCcw aria-hidden /> : mode === "guardians" ? <ShieldCheck aria-hidden /> : <KeyRound aria-hidden />}
          {busy ? t("signin.recoveryConfig.savingCta") : t("signin.recoveryConfig.saveCta")}
        </Button>
        {/* Always mounted: a status region that arrives together with its text is often not read. */}
        <span role="status" className="text-xs text-muted-foreground empty:hidden">{status}</span>
        {error ? <span role="alert" className="min-w-0 break-words text-xs text-destructive">{error}</span> : null}
      </div>
    </section>
  );
}

function DeviceChooser({
  idPrefix,
  label,
  devices,
  selectedIds,
  threshold,
  defaultThreshold,
  onToggle,
  onThreshold,
}: {
  /** DOM ids, kept ASCII and stable: `label` is translated, and an id is not a place for prose. */
  idPrefix: string;
  label: string;
  devices: RecoveryDeviceOption[];
  selectedIds: string[];
  threshold: number;
  defaultThreshold: number;
  onToggle: (deviceId: string) => void;
  onThreshold: (value: number) => void;
}) {
  const t = useT();
  const max = Math.max(2, selectedIds.length);
  // An empty grid, a threshold and a Save that can never enable said nothing about why.
  if (devices.length === 0) {
    return <p role="status" className="text-xs text-muted-foreground">{t("signin.recoveryConfig.noDevices")}</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {/* The group's name, drawn: guardian and admin lists looked identical without it. */}
      <p className={EYEBROW}>{label}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {devices.map((device) => (
          <label key={device.deviceId} className="flex min-h-12 items-center gap-2 rounded-md bg-accent px-3 py-2">
            <input
              aria-label={t("signin.recoveryConfig.deviceAria", { label, name: device.name })}
              type="checkbox"
              checked={selectedIds.includes(device.deviceId)}
              onChange={() => onToggle(device.deviceId)}
            />
            <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{device.name}</span>
          </label>
        ))}
      </div>
      <div className="flex max-w-xs flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-threshold`} className="text-xs">{t("signin.recoveryConfig.thresholdLabel")}</Label>
        <Input
          id={`${idPrefix}-threshold`}
          aria-label={t("signin.recoveryConfig.thresholdAria", { label })}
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

/**
 * Machine settings › **Computer use**: whether the agents this machine runs may see its screen and
 * use its mouse and keyboard, through trycua's open-source `cua-driver` (`crates/cadred/src/
 * computer_use.rs`).
 *
 * The shape of the Node runtime page, for its reason: CADRE ships no driver, so the page says what
 * is installed, offers a download -- nothing is fetched until it is clicked -- and on macOS asks the
 * operating system for the driver's two permissions. **On by default**: the switch is there to turn
 * it off, and a machine whose owner never opens this page gives its chats computer use as soon as a
 * driver is installed (and, on macOS, access has been requested once).
 *
 * Owner only, like every machine setting the daemon stores: the daemon refuses anyone else, and here
 * the controls are disabled with the sentence that says so.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ComputerUsePermissionState } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import type { MachineComputerUseSnapshot } from "../../store/controller.js";
import { useMachineManageable } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";
import { Switch } from "../ui/switch.js";
import { FilePathTooltip } from "../ui/tooltip.js";

const PERMISSION_KEYS = {
  granted: "machine.computerUse.permissionGranted",
  denied: "machine.computerUse.permissionDenied",
  unknown: "machine.computerUse.permissionUnknown",
} as const satisfies Record<ComputerUsePermissionState, MessageKey>;

/** What the status line says, from the snapshot alone. */
export function computerUseStatus(snapshot: MachineComputerUseSnapshot): MessageKey {
  const { resolution } = snapshot;
  if (resolution.unsupported !== null) return "machine.computerUse.statusUnsupported";
  if (snapshot.installing) return "machine.computerUse.statusInstalling";
  if (resolution.driver === null) return "machine.computerUse.statusNotInstalled";
  if (!snapshot.enabled) return "machine.computerUse.statusOff";
  if (!snapshot.active) return "machine.computerUse.statusNeedsAccess";
  return "machine.computerUse.statusReady";
}

export function ComputerUseSection({ machineId }: { machineId: string; machineName: string }) {
  const t = useT();
  const deniedId = useId();
  const controller = useController();
  const localMachineId = useLocalMachineId();
  const manageable = useMachineManageable(machineId);
  const mayChange = machineId === localMachineId ? true : manageable;
  const [snapshot, setSnapshot] = useState<MachineComputerUseSnapshot | undefined>(undefined);
  const [busy, setBusy] = useState<"switch" | "install" | "grant" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  /** Why the read failed: an old daemon (it never answers) or anything else, which can be retried. */
  const [readFailure, setReadFailure] = useState<{ tooOld: boolean; message: string } | undefined>(undefined);
  const [readNonce, setReadNonce] = useState(0);
  /** Which read or mutation is the live one; a superseded answer is dropped. */
  const generation = useRef(0);
  const writeInFlight = useRef(false);
  /*
    What the machine last said, from any window: the controller files every result on the machine's
    row, broadcasts included, so another window's switch or install shows here too.
  */
  const filed = useSessionState((s) => s.machines.get(machineId)?.computerUse);
  useEffect(() => {
    if (filed !== undefined) setSnapshot(filed);
  }, [filed]);

  useEffect(() => {
    const mine = ++generation.current;
    setReadFailure(undefined);
    controller.readMachineComputerUse(machineId).then(
      (next) => {
        if (generation.current === mine) setSnapshot(next);
      },
      (err: unknown) => {
        if (generation.current !== mine) return;
        const message = err instanceof Error ? err.message : String(err);
        // A daemon that predates computer use drops the command, so the read times out.
        setReadFailure({ tooOld: /timeout/.test(message), message });
      },
    );
    return () => {
      generation.current += 1;
    };
  }, [controller, machineId, readNonce]);

  const run = useCallback(
    async (kind: "switch" | "install" | "grant", ask: () => Promise<MachineComputerUseSnapshot>) => {
      if (writeInFlight.current) return;
      writeInFlight.current = true;
      const mine = ++generation.current;
      setBusy(kind);
      setError(undefined);
      try {
        const next = await ask();
        if (generation.current === mine) setSnapshot(next);
      } catch (err: unknown) {
        if (generation.current === mine) setError(err instanceof Error ? err.message : String(err));
      } finally {
        writeInFlight.current = false;
        setBusy(undefined);
      }
    },
    [],
  );

  const heading = <p className="text-xs text-muted-foreground">{t("machine.computerUse.hint")}</p>;

  if (snapshot === undefined) {
    return (
      <div className="flex flex-col gap-3 text-sm" data-testid="computer-use-settings">
        {heading}
        {readFailure === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">{t("machine.computerUse.checking")}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-xs text-destructive">
              {readFailure.tooOld
                ? t("machine.computerUse.unsupportedDaemon")
                : t("machine.computerUse.readFailed", { message: readFailure.message })}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setReadNonce((n) => n + 1)}>
              {t("machine.computerUse.retry")}
            </Button>
          </div>
        )}
      </div>
    );
  }

  const { resolution } = snapshot;
  const locked = busy !== undefined || !mayChange;
  const installing = busy === "install" || snapshot.installing;
  const driver = resolution.driver;
  const outdated = driver !== null && driver.version !== resolution.managedVersion;
  const status = computerUseStatus({ ...snapshot, installing });
  const ready = status === "machine.computerUse.statusReady";

  return (
    <div className="flex min-w-0 flex-col gap-4 text-sm" data-testid="computer-use-settings">
      {heading}
      {!mayChange ? (
        <p id={deniedId} className="text-xs text-muted-foreground">{t("machine.computerUse.denied")}</p>
      ) : null}

      <dl
        className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs leading-4 [&>dd]:truncate"
        data-testid="computer-use-status"
      >
        <dt className="text-muted-foreground">{t("machine.computerUse.status")}</dt>
        <dd role="status" className={ready ? undefined : "text-warn"}>{t(status)}</dd>
        <dt className="text-muted-foreground">{t("machine.computerUse.driver")}</dt>
        <dd className="font-mono">{driver ? `cua-driver ${driver.version}` : "—"}</dd>
        <dt className="text-muted-foreground">{t("machine.computerUse.location")}</dt>
        <dd className="font-mono">
          <FilePathTooltip label={driver?.path ?? resolution.installPath ?? undefined} anchorClassName="block min-w-0">
            <span className="block truncate">{driver?.path ?? resolution.installPath ?? "—"}</span>
          </FilePathTooltip>
        </dd>
      </dl>

      {resolution.unsupported !== null ? (
        <p className="text-xs text-muted-foreground">{resolution.unsupported}</p>
      ) : (
        <>
          <label className="flex items-center gap-3 text-xs">
            <Switch
              checked={snapshot.enabled}
              disabled={locked}
              aria-label={t("machine.computerUse.enabledAria")}
              aria-describedby={mayChange ? undefined : deniedId}
              onCheckedChange={(enabled) => void run("switch", () => controller.writeMachineComputerUse(machineId, enabled))}
            />
            <span className="font-medium">{t("machine.computerUse.enabled")}</span>
          </label>

          {driver === null || outdated ? (
            <div className="flex flex-col gap-1.5">
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={locked || installing}
                  onClick={() => void run("install", () => controller.installMachineComputerUse(machineId))}
                >
                  {installing
                    ? t("machine.computerUse.downloading")
                    : t(outdated ? "machine.computerUse.update" : "machine.computerUse.download", { version: resolution.managedVersion })}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t("machine.computerUse.downloadHint", { path: resolution.installPath ?? "" })}
              </p>
            </div>
          ) : null}

          {driver !== null && resolution.permissions !== null ? (
            <section className="flex flex-col gap-2" data-testid="computer-use-permissions">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs leading-4">
                <dt className="text-muted-foreground">{t("machine.computerUse.accessibility")}</dt>
                <dd>{t(PERMISSION_KEYS[resolution.permissions.accessibility])}</dd>
                <dt className="text-muted-foreground">{t("machine.computerUse.screenRecording")}</dt>
                <dd>{t(PERMISSION_KEYS[resolution.permissions.screenRecording])}</dd>
              </dl>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={locked}
                  onClick={() => void run("grant", () => controller.grantMachineComputerUse(machineId))}
                >
                  {t("machine.computerUse.grant")}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy !== undefined} onClick={() => setReadNonce((n) => n + 1)}>
                  {t("machine.computerUse.recheck")}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{t("machine.computerUse.grantHint")}</p>
            </section>
          ) : null}
        </>
      )}

      {error !== undefined ? (
        <p role="alert" className="text-xs text-destructive">{error}</p>
      ) : resolution.error !== null && driver === null && resolution.error !== "not installed" ? (
        <p className="text-xs text-destructive">{resolution.error}</p>
      ) : null}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { useController, useSessionState } from "../../react/context.js";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { useT } from "../../i18n/index.js";
import { LOCAL_CONTEXT_ID } from "../../store/store.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

/**
 * **What this box calls itself** — the name its daemon advertises to every relay it is bound to.
 *
 * # Why this is an app setting and machine settings is not enough
 *
 * A machine's name is per workspace on the relay, so Machine Settings can only ever rename it *here*
 * — and a box in four workspaces would need renaming four times, once more for every workspace it
 * later joins. This is the other half: one value on the box, which every workspace that has not
 * renamed it follows. That is why the two fields say different things and live in different places.
 *
 * It edits **this** machine only, and nothing else could be right: the value lives in the local
 * daemon's `config.json`, and a remote box's is edited on that box.
 *
 * # Clearing it does not rename anything back
 *
 * An unconfigured daemon advertises no name at all, which leaves every relay's stored name exactly
 * where it is. The alternative — treating "unset" as "advertise my hostname" — would rename every
 * machine that was enrolled with `cadre login --name` the moment its daemon was upgraded. The help
 * text says so, because a Clear that quietly means "stop steering" is otherwise indistinguishable
 * from one that means "undo".
 *
 * # Rendered only where there is a local daemon
 *
 * `LocalDaemonSettings` beside it makes the same check for the same reason: the web build and any
 * caller that did not mount `LocalDaemonProvider` have no daemon whose config this could write.
 */
export function DefaultMachineName() {
  const t = useT();
  const controller = useController();
  const daemon = useLocalDaemonControls();
  /*
    The local roster's single row, which is this box.

    `daemon.info.result.machineId` is what puts a real id there, and `"local"` is the seed the row
    carries until that result lands. Either is addressable: the daemon does not check the id against
    its own -- it can only answer for itself -- so the command is correctly routed under both.
  */
  const machineId = useSessionState(
    (s) => [...(s.contexts.get(LOCAL_CONTEXT_ID)?.machines.keys() ?? [])][0],
  );

  const [value, setValue] = useState("");
  const [hostname, setHostname] = useState("");
  const [version, setVersion] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (machineId === undefined) return;
    let live = true;
    void controller
      .readMachineName(machineId)
      .then((snapshot) => {
        if (!live) return;
        setValue(snapshot.name ?? "");
        setHostname(snapshot.hostname);
        setVersion(snapshot.version);
        setLoaded(true);
      })
      /*
        A daemon too old to answer times out, and the field simply never appears. Silence is the
        right rendering: the setting genuinely does not exist on that daemon, and an enabled box
        that saved nothing would be worse than no box.
      */
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [controller, machineId]);

  const save = useCallback(
    async (next: string | null) => {
      if (machineId === undefined) return;
      setBusy(true);
      setError(undefined);
      setSaved(false);
      try {
        const snapshot = await controller.writeMachineName(machineId, next, version);
        setValue(snapshot.name ?? "");
        setHostname(snapshot.hostname);
        // The token from the answer describes the state the answer describes, which is what lets a
        // second edit happen without a second read.
        setVersion(snapshot.version);
        setSaved(true);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [controller, machineId, version],
  );

  if (!daemon.available || machineId === undefined || !loaded) return null;

  const trimmed = value.trim();

  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor="settings-machine-name" className="text-xs font-medium text-muted-foreground">
        {t("settings.connection.machineName")}
      </Label>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          // A cleared box is the clear, spelled as `null` on the wire: the daemon refuses `""`
          // rather than reading it as a reset, so the two intents stay different requests.
          void save(trimmed === "" ? null : trimmed);
        }}
      >
        <Input
          id="settings-machine-name"
          aria-label={t("settings.connection.machineNameAria")}
          // The machine's own fallback, not this window's: on a remote box the reader's hostname
          // would be somebody else's entirely, and the daemon reports its own for that reason.
          placeholder={hostname}
          value={value}
          disabled={busy}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" variant="outline" aria-label={t("settings.connection.machineNameSaveAria")} disabled={busy}>
          {t("settings.connection.machineNameSave")}
        </Button>
      </form>
      <span className="text-[10px] text-muted-foreground">{t("settings.connection.machineNameHint")}</span>
      {error === undefined ? null : (
        <p aria-label={t("settings.connection.machineNameErrorAria")} className="text-xs text-destructive">
          {error}
        </p>
      )}
      {saved && error === undefined ? (
        <p role="status" className="text-[10px] text-muted-foreground">
          {t("settings.connection.machineNameSaved")}
        </p>
      ) : null}
    </div>
  );
}

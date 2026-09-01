import { useCallback, useEffect, useState } from "react";
import { useController } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { useMachineManageable } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

/**
 * **What this workspace calls a machine** — the one field, and the reset beside it.
 *
 * # Two names, and this section edits the outer one
 *
 * A machine has a *default* name, which its daemon advertises to every relay it is bound to, and it
 * may have an *override* per workspace. This section writes the override; the daemon's default is
 * edited in the app's own settings, on the box it belongs to, because that is the only place it is
 * this machine.
 *
 * The distinction is the whole feature and the reason both are on screen here: a workspace that has
 * not renamed the machine **follows** the default and moves when it moves, which is a promise the
 * reader can only be held to if the page says what it is following. So the helper line always names
 * the default, and Reset appears exactly when there is an override to drop.
 *
 * # Why the gate is `useMachineManageable` rather than `useMachineWritable`
 *
 * Every other writable section here asks "may I write to this machine", which is the relay's
 * `CanWrite` and is true for a plain workspace member. Renaming is `CanManage` — the owner and the
 * workspace's managers. Reusing the writable gate would light the button up for a member and then
 * have the relay refuse them, which reads as a broken product rather than as a permission.
 *
 * It also fails **closed** while the access fetch is in flight, unlike the writable gate. See the
 * hook for why the asymmetry is deliberate.
 *
 * # The input is seeded on the machine, not on the name
 *
 * `workspace/GeneralSection` keys its re-seed on the workspace id for a reason that applies here
 * twice over: a rename broadcast now arrives by push (`registry.machine.updated`), so keying on the
 * name would let somebody else's rename wipe what this reader is halfway through typing.
 */
export function GeneralSection({ machineId, machineName }: { machineId: string; machineName: string }) {
  const t = useT();
  const controller = useController();
  const manageable = useMachineManageable(machineId);
  /*
    The roster row rather than the route's `machineName`, so the field and the helper line update
    when a rename lands — including one this reader just made, which comes back as a broadcast. The
    route's copy is a snapshot taken when the page opened and `route.ts` says so in as many words.
  */
  const machine = useSessionState((s) => s.machines.get(machineId));
  const current = machine?.name ?? machineName;
  const defaultName = machine?.defaultName;
  const overridden = machine?.nameOverridden ?? false;

  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setName(current);
    setError(undefined);
    setSaved(false);
    // `current` is deliberately absent: see the header. A push that renames this machine must not
    // discard a half-typed edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId]);

  const trimmed = name.trim();
  const changed = trimmed !== "" && trimmed !== current;

  const submit = useCallback(
    async (next: string | null) => {
      setBusy(true);
      setError(undefined);
      setSaved(false);
      try {
        await controller.renameMachine(machineId, next);
        setSaved(true);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [controller, machineId],
  );

  return (
    <div className="grid gap-4">
      <div className="flex flex-col gap-1">
        <Label htmlFor="machine-name" className="text-xs font-medium text-muted-foreground">
          {t("machine.settings.nameLabel")}
        </Label>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(trimmed);
          }}
        >
          <Input
            id="machine-name"
            aria-label={t("machine.settings.nameAria")}
            className="max-w-xs"
            value={name}
            disabled={!manageable || busy}
            onChange={(event) => setName(event.target.value)}
          />
          <Button
            type="submit"
            variant="outline"
            aria-label={t("machine.settings.renameAria")}
            disabled={!manageable || busy || !changed}
            title={manageable ? undefined : t("machine.settings.renameDenied")}
          >
            {t("machine.settings.rename")}
          </Button>
          {/*
            Shown only when there is an override to drop. A permanently visible Reset on a machine
            that is already following its default would be a control whose only effect is to say
            "nothing changed", and the helper line below already says which state you are in.
          */}
          {overridden ? (
            <Button
              type="button"
              variant="ghost"
              aria-label={t("machine.settings.resetNameAria")}
              disabled={!manageable || busy}
              onClick={() => void submit(null)}
            >
              {t("machine.settings.resetName")}
            </Button>
          ) : null}
        </form>
        <p className="text-xs text-muted-foreground">
          {defaultName === undefined
            // A relay too old to send `defaultName`, which is also one with no rename route. Say the
            // general rule rather than invent a default this build cannot know.
            ? t("machine.settings.nameHintUnknown")
            : overridden
              ? t("machine.settings.nameHintOverridden", { default: defaultName })
              : t("machine.settings.nameHintFollowing", { default: defaultName })}
        </p>
        {/*
          Said on the page, not only in the button's `title`.

          `MachineAccessNotice` cannot carry this one: it explains the machine's *permission*, which
          for the reader this line is for is `write` -- so it renders nothing, and they would be left
          with a greyed-out field and no reason at all. A disabled control with no addressee reads as
          a broken page rather than as a permission, which is the argument that notice itself makes.
        */}
        {manageable ? null : (
          <p role="status" className="text-xs text-muted-foreground">
            {t("machine.settings.renameDenied")}
          </p>
        )}
        {error === undefined ? null : (
          <p aria-label={t("machine.settings.renameErrorAria")} className="text-xs text-destructive">
            {error}
          </p>
        )}
        {saved && error === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("machine.settings.renameSaved")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

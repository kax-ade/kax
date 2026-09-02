import { useCallback, useEffect, useRef, useState } from "react";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { Switch } from "../ui/switch.js";

/**
 * Every plugin this build bundles, and a switch that turns each one on or off for this machine.
 *
 * Mirrors {@link ProvidersSection}'s read-on-mount shape rather than inventing a second one: a
 * `readMachinePlugins` on mount, a generation guard against a stale answer landing after the
 * component has moved on, and a re-read of the daemon's own answer after every write so a refused
 * toggle snaps back rather than lying on screen.
 *
 * **Disabled by default, and visible either way.** A plugin never disappears from this list for
 * being off -- only its switch does -- because turning it back on is the whole reason the row is
 * here. What *does* disappear when a plugin is disabled is everywhere else in the product: the
 * session header stops offering its actions, and any editor tab it had open is closed (see
 * `pluginPane.ts`'s disable handling).
 */
export function PluginsSection({ machineId, machineName }: { machineId: string; machineName: string }) {
  const t = useT();
  const controller = useController();
  /** See `ProvidersSection`'s note on the same field: reading is always offered, editing is not. */
  const writable = useMachineWritable(machineId);
  const online = useSessionState((s) => s.machines.get(machineId)?.online);
  // The controller revision-orders every response and cross-window broadcast before writing this
  // roster. Rendering a promise's returned snapshot here would bypass that ordering and let an old
  // request roll a newer switch back.
  const plugins = useSessionState((s) => s.machines.get(machineId)?.plugins);
  const offline = online === false;

  const [error, setError] = useState<string>();
  /** Every row whose switch is mid-flight; one write must not make another row clickable again. */
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  /** Guards a `setState` after unmount and, more importantly, a *stale* one. */
  const generation = useRef(0);

  const read = useCallback(() => {
    // A reconnect is a new request generation. No switch operation from the departed connection
    // remains in flight here, even if its rejected promise settles after this render.
    setBusyIds(new Set());
    if (offline) return;
    const mine = ++generation.current;
    setError(undefined);
    void controller
      .readMachinePlugins(machineId)
      // The controller commits an accepted snapshot to the store before this promise resolves.
      .catch((err: unknown) => {
        if (generation.current !== mine) return;
        setError(err instanceof Error ? err.message : String(err));
      });
  }, [controller, machineId, offline]);

  useEffect(() => {
    read();
    return () => {
      generation.current += 1;
    };
  }, [read]);

  async function toggle(pluginId: string, enabled: boolean) {
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(pluginId));
    setError(undefined);
    try {
      await controller.setMachinePluginEnabled(machineId, pluginId, enabled);
    } catch (err) {
      /*
        No optimistic write above, so `plugins` still holds the last snapshot the daemon actually
        sent -- the switch is already showing that state and there is nothing to snap back. A
        re-read here would only race the message: a fresh `readMachinePlugins` clears `error`
        the instant it starts, which would erase the very sentence this catch just set.
      */
      if (generation.current === mine) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation.current === mine) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(pluginId);
          return next;
        });
      }
    }
  }

  if (offline) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("machine.plugins.offline", { machine: machineName })}
      </p>
    );
  }
  if (error !== undefined && plugins === undefined) {
    return (
      <div className="flex flex-col items-start gap-2 text-sm">
        <p className="text-destructive">{t("machine.plugins.loadFailed", { message: error })}</p>
        <button
          type="button"
          className="rounded-md bg-accent px-2 py-1 text-xs hover:opacity-90"
          onClick={() => read()}
        >
          {t("machine.plugins.retry")}
        </button>
      </div>
    );
  }
  if (plugins === undefined) {
    return <p className="text-sm text-muted-foreground">{t("machine.plugins.loading")}</p>;
  }

  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">{t("machine.plugins.lead", { machine: machineName })}</p>
      {error ? (
        <p aria-label="plugins error" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {plugins.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("machine.plugins.empty")}</p>
      ) : (
        <ul aria-label="plugin roster" className="grid gap-1">
          {plugins.map((plugin) => (
            <li
              key={plugin.manifest.id}
              className="flex items-center gap-2 rounded-md bg-background px-2 py-1.5"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{plugin.manifest.name}</div>
                {plugin.manifest.description ? (
                  <div className="truncate text-xs text-muted-foreground">
                    {plugin.manifest.description}
                  </div>
                ) : null}
              </div>
              <Switch
                id={`plugin-enabled-${plugin.manifest.id}`}
                checked={plugin.enabled}
                disabled={!writable || busyIds.has(plugin.manifest.id)}
                onCheckedChange={(checked) => void toggle(plugin.manifest.id, checked)}
                aria-label={t("machine.plugins.toggleAria", { plugin: plugin.manifest.name })}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
